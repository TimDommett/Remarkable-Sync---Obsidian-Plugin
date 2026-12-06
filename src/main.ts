import { FileSystemAdapter, Notice, Plugin, TFile, normalizePath, requestUrl } from "obsidian";
import { homedir } from "os";
import { RemarkableSyncSettings, DEFAULT_SETTINGS, RemarkableSyncSettingTab } from "./settings";
import { RemarkableCloudClient, type FileOps, type FetchFn } from "./cloud-client";
import { SyncManager, parseFolderList, firstAutoSyncDelay, autoSyncDue, AUTO_SYNC_CHECK_MS, AUTO_SYNC_RETRY_MS } from "./sync-manager";
import { SYNC_INTERVALS, SYNC_LOG_FILENAME } from "./constants";
import { RECONNECT_NOTICE_KEY, TOKEN_STORAGE_KEY, deviceTokenOf, migrateLegacyToken } from "./token-migration";

// Saving the sign-in to Obsidian's local storage failed (see storeToken).
class TokenSaveError extends Error {}

export default class RemarkableSyncPlugin extends Plugin {
	settings: RemarkableSyncSettings = DEFAULT_SETTINGS;
	private client!: RemarkableCloudClient;
	private syncIntervalId: number | null = null;
	private nextAutoSyncAt = 0;
	// Whether the auto-sync due now is the retry of one that failed.
	private autoSyncRetried = false;
	private statusBarItem: HTMLElement | null = null;
	private ribbonIconEl: HTMLElement | null = null;
	private isSyncing = false;

	async onload(): Promise<void> {
		await this.loadSettings();

		// Auth tokens live in this vault's local storage: outside the vault's
		// files, so they are never synced or committed along with a vault.
		// Upgrading from 1.0.9 or earlier keeps the user signed in: the first
		// load copies the token from the old ~/.remarkable-sync file.
		await this.migrateLegacyToken();
		this.client = new RemarkableCloudClient(TOKEN_STORAGE_KEY, this.getTokenStorageOps(), this.getObsidianFetch());
		await this.client.init();

		// Update auth status from token store
		this.settings.isAuthenticated = this.client.isAuthenticated;

		// Ribbon icon for manual sync (spins while a sync is in progress)
		this.ribbonIconEl = this.addRibbonIcon("refresh-cw", "Sync reMarkable", async () => {
			await this.runSync();
		});

		// Status bar
		this.statusBarItem = this.addStatusBarItem();
		this.updateStatusBar();

		// Commands
		this.addCommand({
			id: "sync-now",
			name: "Sync documents now",
			callback: () => this.runSync(),
		});

		this.addCommand({
			id: "force-sync",
			name: "Force re-sync all documents",
			callback: () => this.runSync(true),
		});

		this.addCommand({
			id: "check-status",
			name: "Check sync status",
			callback: () => this.refreshAuthStatus(),
		});

		this.addCommand({
			id: "open-sync-log",
			name: "Open sync log",
			callback: () => this.openSyncLog(),
		});

		// Settings tab
		this.addSettingTab(new RemarkableSyncSettingTab(this.app, this));

		// Start auto-sync if configured
		this.restartAutoSync();
	}

	onunload(): void {
		this.stopAutoSync();
	}

	async loadSettings(): Promise<void> {
		const saved = (await this.loadData()) as Partial<RemarkableSyncSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	/** The token JSON stored in this vault's local storage, or null. */
	private readStoredToken(): string | null {
		const value: unknown = this.app.loadLocalStorage(TOKEN_STORAGE_KEY);
		return typeof value === "string" && value !== "" ? value : null;
	}

	// Saves the token and checks it's there: Obsidian ignores a failed save (its
	// local storage full, say), which would otherwise sign the user out unseen.
	// A token refresh only renews the short-lived user token: if this device's
	// own sign-in is already stored, nothing is lost, as the session keeps the
	// new user token in memory and gets another after the next start.
	private storeToken(json: string): void {
		this.app.saveLocalStorage(TOKEN_STORAGE_KEY, json);
		const stored = this.readStoredToken();
		if (stored === json) return;
		const device = deviceTokenOf(json);
		if (stored !== null && device !== null && deviceTokenOf(stored) === device) return;
		throw new TokenSaveError("Obsidian couldn't save the reMarkable sign-in: its local storage may be full.");
	}

	// Copy a token saved by 1.0.9 or earlier into local storage (see
	// token-migration.ts). Never blocks loading; if a previously signed-in user's
	// token cannot be found, say so instead of silently appearing signed out.
	private async migrateLegacyToken(): Promise<void> {
		const adapter = this.app.vault.adapter;
		let outcome: string;
		let saveFailed = false;
		try {
			const result = await migrateLegacyToken({
				readStored: () => this.readStoredToken(),
				writeStored: (json) => this.storeToken(json),
				readText: async (p) => new TextDecoder().decode(await FileSystemAdapter.readLocalFile(p)),
				homeDir: homeDirectory(),
				vaultBasePath: adapter instanceof FileSystemAdapter ? adapter.getBasePath() : null,
			});
			outcome = result.outcome;
		} catch (err) {
			outcome = "failed";
			saveFailed = err instanceof TokenSaveError;
		}
		// Once per device: data.json, and so isAuthenticated, can come from another
		// device through Obsidian Sync, and a device that never signed in has no
		// sign-in to find.
		if (
			(outcome === "not-found" || outcome === "failed") &&
			this.settings.isAuthenticated &&
			this.app.loadLocalStorage(RECONNECT_NOTICE_KEY) === null
		) {
			this.app.saveLocalStorage(RECONNECT_NOTICE_KEY, true);
			new Notice(
				saveFailed
					? "reMarkable Sync found your reMarkable sign-in after updating but couldn't save it: " +
						"Obsidian's local storage may be full. Please reconnect in Settings > reMarkable Sync."
					: "reMarkable Sync could not find your existing reMarkable sign-in after updating. " +
						"Please reconnect once in Settings > reMarkable Sync.",
				0
			);
		}
	}

	private getObsidianFetch(): FetchFn {
		return async (url, options) => {
			const result = await requestUrl({
				url,
				method: options?.method ?? "GET",
				headers: options?.headers,
				body: options?.body,
				throw: false, // Don't throw on non-2xx — we handle status ourselves
			});
			return {
				ok: result.status >= 200 && result.status < 300,
				status: result.status,
				text: async () => typeof result.text === "string" ? result.text : new TextDecoder().decode(result.arrayBuffer),
				json: async () => result.json as unknown,
				arrayBuffer: async () => result.arrayBuffer,
			};
		};
	}

	// FileOps for TokenStore, whose single "file" is the TOKEN_STORAGE_KEY entry
	// in this vault's local storage (paths are ignored). Secrets must never be
	// written into the vault's files.
	private getTokenStorageOps(): FileOps {
		const app = this.app;
		const read = (): string | null => this.readStoredToken();
		return {
			readFile: async () => read(),
			writeFile: async (_path: string, data: string) => {
				this.storeToken(data);
			},
			writeBinaryFile: async () => {
				throw new Error("The token store holds text only.");
			},
			mkdir: async () => {},
			exists: async () => read() !== null,
			deleteFile: async () => {
				app.saveLocalStorage(TOKEN_STORAGE_KEY, null);
			},
		};
	}

	// File ops backed by Obsidian's vault adapter, operating on VAULT-RELATIVE
	// paths. Used for everything written inside the vault (synced PDFs, the sync
	// log, and the sync-state dotfile) so Obsidian's file cache, search, and
	// Sync pick the files up immediately — unlike raw fs writes, which bypass
	// the indexer. The sync-state file is a dotfile, which the high-level Vault
	// API does not track, so the adapter (which handles dotfiles transparently)
	// is used uniformly for all three.
	private getVaultFileOps(): FileOps {
		const adapter = this.app.vault.adapter;

		// adapter.mkdir is not reliably recursive across platforms and can throw
		// if the folder already exists, so create each missing ancestor.
		const ensureDir = async (dir: string): Promise<void> => {
			if (!dir || dir === "/" || dir === ".") return;
			if (await adapter.exists(dir)) return;
			const slash = dir.lastIndexOf("/");
			if (slash > 0) await ensureDir(dir.substring(0, slash));
			if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
		};
		const ensureParent = async (filePath: string): Promise<void> => {
			const slash = filePath.lastIndexOf("/");
			if (slash > 0) await ensureDir(filePath.substring(0, slash));
		};

		return {
			async readFile(filePath: string): Promise<string | null> {
				const p = normalizePath(filePath);
				// adapter.read throws when the file is missing; fs returned null,
				// and callers (SyncState.load, writeRunLog) rely on null/empty.
				return (await adapter.exists(p)) ? adapter.read(p) : null;
			},
			async writeFile(filePath: string, data: string): Promise<void> {
				const p = normalizePath(filePath);
				await ensureParent(p);
				await adapter.write(p, data);
			},
			async writeBinaryFile(filePath: string, data: Uint8Array): Promise<void> {
				const p = normalizePath(filePath);
				await ensureParent(p);
				await adapter.writeBinary(p, toArrayBuffer(data));
			},
			async mkdir(dirPath: string): Promise<void> {
				await ensureDir(normalizePath(dirPath));
			},
			async exists(filePath: string): Promise<boolean> {
				return adapter.exists(normalizePath(filePath));
			},
			async deleteFile(filePath: string): Promise<void> {
				const p = normalizePath(filePath);
				if (await adapter.exists(p)) await adapter.remove(p);
			},
		};
	}

	async registerDevice(code: string): Promise<boolean> {
		const success = await this.client.registerDevice(code);
		if (success) {
			await this.client.refreshUserToken();
		}
		return success;
	}

	async refreshAuthStatus(): Promise<void> {
		await this.client.init(); // Reload tokens from disk
		this.settings.isAuthenticated = this.client.isAuthenticated;

		if (this.client.isAuthenticated && !this.client.tokens.isUserTokenValid()) {
			try {
				const refreshed = await this.client.refreshUserToken();
				if (refreshed) {
					new Notice("reMarkable: Connected. Token refreshed.", 5000);
				} else {
					this.settings.isAuthenticated = false;
					new Notice("reMarkable: Token refresh failed. Please re-register.", 5000);
				}
			} catch {
				this.settings.isAuthenticated = false;
				new Notice("reMarkable: Token refresh failed. Please re-register.", 5000);
			}
		} else if (this.client.isAuthenticated) {
			new Notice("reMarkable: Connected.", 5000);
		} else {
			new Notice("reMarkable: Not authenticated. Please register in settings.");
		}

		await this.saveSettings();
	}

	// Runs a sync; resolves false when it failed outright (not for errors in
	// single documents), so an auto-sync can be tried again soon.
	async runSync(force = false): Promise<boolean> {
		if (this.isSyncing) {
			new Notice("reMarkable sync is already running.");
			return true;
		}

		if (!this.settings.isAuthenticated) {
			new Notice("Please authenticate with reMarkable first. Open plugin settings.");
			return false;
		}

		this.isSyncing = true;
		this.setRibbonSpinning(true);
		this.updateStatusBar("syncing...");
		new Notice(force ? "reMarkable: Re-syncing all documents..." : "reMarkable: Starting sync...");

		try {
			// Write through the vault adapter using vault-relative paths (empty
			// base = the vault root), so synced files are visible to Obsidian
			// immediately.
			const manager = await SyncManager.create(
				"",
				this.settings.subfolder,
				this.getVaultFileOps()
			);

			const results = await manager.sync(this.client, {
				folderFilter: this.settings.folderFilter || undefined,
				excludedFolders: parseFolderList(this.settings.excludedFolders),
				force,
				writeLog: this.settings.writeSyncLog,
				logFileName: SYNC_LOG_FILENAME,
			});

			this.settings.lastSyncTime = new Date().toISOString();
			await this.saveSettings();

			if (results.errors.length > 0) {
				// Surface the first few error messages directly so users get
				// immediate, actionable detail without opening the log.
				const preview = results.errors
					.slice(0, 3)
					.map((e) => `• ${e}`)
					.join("\n");
				const more =
					results.errors.length > 3
						? `\n…and ${results.errors.length - 3} more.`
						: "";
				const logHint = this.settings.writeSyncLog
					? `\nSee "${SYNC_LOG_FILENAME}" for full details.`
					: "";
				new Notice(
					`reMarkable sync completed with errors.\n` +
					`Synced: ${results.synced.length}, Skipped: ${results.skipped.length}, Errors: ${results.errors.length}\n` +
					`${preview}${more}${logHint}`,
					15000
				);
			} else if (results.synced.length > 0) {
				new Notice(
					`reMarkable: Synced ${results.synced.length} document(s). ${results.skipped.length} unchanged.`
				);
			} else {
				new Notice("reMarkable: Everything up to date.");
			}
			return true;
		} catch (err) {
			const message = (err as Error).message;
			if (message.includes("Not authenticated")) {
				this.settings.isAuthenticated = false;
				await this.saveSettings();
			}
			new Notice(`reMarkable sync failed: ${message}`, 10000);
			return false;
		} finally {
			this.isSyncing = false;
			this.setRibbonSpinning(false);
			this.updateStatusBar();
		}
	}

	async openSyncLog(): Promise<void> {
		// normalizePath guards against a malformed subfolder (empty -> leading
		// slash, trailing slash, backslashes) that would break the lookup.
		const relPath = normalizePath(`${this.settings.subfolder}/${SYNC_LOG_FILENAME}`);

		// Fast path: the log is already in Obsidian's file cache.
		let file = this.app.vault.getAbstractFileByPath(relPath);

		// Slow path: the log was just written through the vault adapter and
		// Obsidian may not have indexed it yet (the file watcher registers it a
		// tick later). Confirm it exists on disk, then wait briefly for the cache
		// to catch up. We deliberately avoid workspace.openLinkText here: it
		// resolves via the metadata cache and would CREATE a stray note if the
		// file isn't indexed yet.
		if (!(file instanceof TFile) && (await this.app.vault.adapter.exists(relPath))) {
			for (let i = 0; i < 20 && !(file instanceof TFile); i++) {
				await delay(25);
				file = this.app.vault.getAbstractFileByPath(relPath);
			}
		}

		if (file instanceof TFile) {
			await this.app.workspace.getLeaf(true).openFile(file);
			return;
		}

		new Notice(
			"No sync log found yet. Run a sync first (with 'Write sync log' enabled)."
		);
	}

	private setRibbonSpinning(active: boolean): void {
		this.ribbonIconEl?.toggleClass("remarkable-sync-spinning", active);
	}

	private updateStatusBar(override?: string): void {
		if (!this.statusBarItem) return;

		if (override) {
			this.statusBarItem.setText(`reMarkable: ${override}`);
			return;
		}

		if (this.settings.lastSyncTime) {
			const date = new Date(this.settings.lastSyncTime);
			const timeStr = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
			this.statusBarItem.setText(`reMarkable: ${timeStr}`);
		} else {
			this.statusBarItem.setText("reMarkable: Not synced");
		}
	}

	restartAutoSync(): void {
		this.stopAutoSync();
		const intervalMs = SYNC_INTERVALS[this.settings.syncIntervalLabel];
		if (!intervalMs || intervalMs <= 0) return;
		// The first run is timed from the last sync, then every interval after.
		// Due times are checked against the wall clock every minute: timers pause
		// while the computer sleeps, so a plain 24-hour timer could slip by days.
		this.nextAutoSyncAt = Date.now() + firstAutoSyncDelay(intervalMs, this.settings.lastSyncTime, Date.now());
		this.syncIntervalId = window.setInterval(() => {
			// A device that isn't signed in has nothing to sync (its data.json can come
			// from one that is, through Obsidian Sync), so no "please sign in" notices.
			if (!this.settings.isAuthenticated) return;
			// Just after waking the network can still be down: wait a while for it
			// rather than fail and skip a whole interval (see autoSyncDue).
			if (!autoSyncDue(Date.now(), this.nextAutoSyncAt, navigator.onLine)) return;
			this.nextAutoSyncAt = Date.now() + intervalMs;
			// runSync reports its own failures via Notice. One that failed outright
			// is tried once more a few minutes later, not a whole interval later.
			void this.runSync().then((ok) => {
				if (!ok && !this.autoSyncRetried) {
					this.autoSyncRetried = true;
					this.nextAutoSyncAt = Date.now() + AUTO_SYNC_RETRY_MS;
				} else {
					this.autoSyncRetried = false;
				}
			});
		}, AUTO_SYNC_CHECK_MS);
		this.registerInterval(this.syncIntervalId);
	}

	private stopAutoSync(): void {
		if (this.syncIntervalId !== null) {
			window.clearInterval(this.syncIntervalId);
			this.syncIntervalId = null;
		}
	}
}

// Where 1.0.9 and earlier wrote the token file; only used to migrate it.
function homeDirectory(): string | null {
	try {
		return homedir();
	} catch {
		return null;
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => window.setTimeout(resolve, ms));
}

// Copy a Uint8Array view into a standalone ArrayBuffer for adapter.writeBinary.
// Using `data.buffer` directly would write the view's entire backing buffer,
// which may be larger than the view (corrupting/padding the output).
function toArrayBuffer(data: Uint8Array): ArrayBuffer {
	return data.buffer.slice(
		data.byteOffset,
		data.byteOffset + data.byteLength
	);
}
