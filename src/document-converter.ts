/**
 * Document Converter
 *
 * Full pipeline from reMarkable ZIP archive to PDF:
 * 1. Extract .rm files and metadata from ZIP
 * 2. Parse .rm files to get strokes and text
 * 3. Render to PDF with optional background
 */

import { PDFDocument } from "pdf-lib";
import { parseRmFile, DEFAULT_PAPER_WIDTH, DEFAULT_PAPER_HEIGHT, type Page } from "./rm-parser";
import {
	renderPageToPdf,
	renderNotebookToPdf,
	computeTextBlocksBottomRawY,
	DETERMINISTIC,
} from "./pdf-renderer";

// --- Data structures ---

export interface PageInfo {
	pageId: string;
	rmData: Uint8Array | null;
	template: string | null;
	verticalScroll: number | null;
}

/** The archive's `.metadata` JSON; only `visibleName` is read, the rest is kept as-is. */
export interface ArchiveMetadata {
	visibleName?: string;
	[key: string]: unknown;
}

/** A `cPages.pages` entry: an object on newer firmware, a bare page ID on older. */
type CPageEntry =
	| string
	| { id?: string; verticalScroll?: { value?: number | null }; template?: { value?: string | null } };

/** The fields read from the archive's `.content` JSON. */
interface ContentInfo {
	fileType?: string;
	pages?: string[];
	cPages?: { pages?: CPageEntry[] };
}

export interface DocumentContent {
	docId: string;
	docType: "notebook" | "pdf" | "epub";
	name: string;
	pages: PageInfo[];
	originalPdf: Uint8Array | null;
	originalEpub: Uint8Array | null;
	metadata: ArchiveMetadata;
}

// --- Converter ---

export class DocumentConverter {
	private docId: string;
	private files: Map<string, Uint8Array>;
	private content: DocumentContent | null = null;
	private contentInfo: ContentInfo = {};

	constructor(docId: string, files: Map<string, Uint8Array>) {
		this.docId = docId;
		this.files = files;
	}

	private textOf(name: string): string {
		const data = this.files.get(name);
		if (!data) return "";
		return new TextDecoder().decode(data);
	}

	async parse(): Promise<DocumentContent> {
		if (this.content) return this.content;

		const fileList = Array.from(this.files.keys());

		const metadata = this.readMetadata(fileList);
		this.contentInfo = this.readContentInfo(fileList);
		const docType = this.determineDocType(this.contentInfo, fileList);
		const pages = this.extractPages(fileList, this.contentInfo);
		const originalPdf = this.extractOriginalPdf(fileList);
		const originalEpub = this.extractOriginalEpub(fileList);

		this.content = {
			docId: this.docId,
			docType,
			name: metadata.visibleName ?? "Untitled",
			pages,
			originalPdf,
			originalEpub,
			metadata,
		};

		return this.content;
	}

	async convertToPdf(): Promise<Uint8Array> {
		const content = await this.parse();

		if (content.pages.length === 0) {
			throw new Error(
				`No pages found in document (type: ${content.docType}). ` +
					`Documents with no rendered pages cannot be converted to PDF.`
			);
		}

		const parsedPages: Page[] = [];
		const backgroundPdfs: (Uint8Array | null)[] = [];
		const blankPages = new Set<number>(); // pages with no (readable) .rm file

		for (let i = 0; i < content.pages.length; i++) {
			const pageInfo = content.pages[i];

			if (pageInfo.rmData) {
				try {
					const page = parseRmFile(new Uint8Array(pageInfo.rmData).buffer.slice(
						pageInfo.rmData.byteOffset,
						pageInfo.rmData.byteOffset + pageInfo.rmData.byteLength
					));
					page.pageId = pageInfo.pageId;
					page.template = pageInfo.template;

					// Extend the page height when stroke OR typed-text content
					// runs past the bottom of the paper (long / vertically
					// scrolled pages) so it is not clipped. See
					// extendPageHeightForContent.
					extendPageHeightForContent(page);

					parsedPages.push(page);
				} catch {
					parsedPages.push(emptyPage(pageInfo.pageId, pageInfo.template));
					blankPages.add(i);
				}
			} else {
				parsedPages.push(emptyPage(pageInfo.pageId, pageInfo.template));
				blankPages.add(i);
			}

			if (content.originalPdf) {
				try {
					const bgPage = await this.extractPdfPage(content.originalPdf, i);
					backgroundPdfs.push(bgPage);
				} catch {
					backgroundPdfs.push(null);
				}
			} else {
				backgroundPdfs.push(null);
			}
		}

		matchBlankPagesToNeighbours(parsedPages, blankPages);

		if (parsedPages.length === 1) {
			return renderPageToPdf(parsedPages[0], backgroundPdfs[0] ?? undefined);
		}
		return renderNotebookToPdf(parsedPages, backgroundPdfs);
	}

	// --- Archive processing ---

	private readMetadata(fileList: string[]): ArchiveMetadata {
		for (const name of fileList) {
			if (name.endsWith(".metadata")) {
				try {
					return JSON.parse(this.textOf(name)) as ArchiveMetadata;
				} catch {
					// ignore
				}
			}
		}
		return {};
	}

	private readContentInfo(fileList: string[]): ContentInfo {
		for (const name of fileList) {
			if (name.endsWith(".content")) {
				try {
					return JSON.parse(this.textOf(name)) as ContentInfo;
				} catch {
					// ignore
				}
			}
		}
		return {};
	}

	private determineDocType(
		contentInfo: ContentInfo,
		fileList: string[]
	): "notebook" | "pdf" | "epub" {
		for (const name of fileList) {
			if (name.endsWith(".pdf")) return "pdf";
			if (name.endsWith(".epub")) return "epub";
		}
		const fileType = contentInfo.fileType ?? "";
		if (fileType === "pdf") return "pdf";
		if (fileType === "epub") return "epub";
		return "notebook";
	}

	private extractPages(
		fileList: string[],
		contentInfo: ContentInfo
	): PageInfo[] {
		let pageIds: string[] = contentInfo.pages ?? [];

		// Check cPages (newer format) and extract per-page metadata
		const cPages = contentInfo.cPages;
		const pageVerticalScroll = new Map<string, number>();
		const pageTemplate = new Map<string, string>();
		if (cPages && cPages.pages) {
			pageIds = cPages.pages.map((p) => {
				const id = (typeof p === "object" ? p.id ?? p : p) as string;
				if (typeof p === "object" && p.verticalScroll?.value != null) {
					pageVerticalScroll.set(id, p.verticalScroll.value);
				}
				if (typeof p === "object" && p.template?.value) {
					pageTemplate.set(id, p.template.value);
				}
				return id;
			});
		}

		// Fallback: scan for .rm files
		if (pageIds.length === 0) {
			for (const name of fileList) {
				if (name.endsWith(".rm")) {
					const stem = name.replace(/^.*\//, "").replace(/\.rm$/, "");
					if (!pageIds.includes(stem)) {
						pageIds.push(stem);
					}
				}
			}
		}

		const pages: PageInfo[] = [];

		for (const pageId of pageIds) {
			const pageInfo: PageInfo = {
				pageId,
				rmData: null,
				template: pageTemplate.get(pageId) ?? null,
				verticalScroll: pageVerticalScroll.get(pageId) ?? null,
			};

			// Find .rm file
			for (const name of fileList) {
				if (name.endsWith(`${pageId}.rm`)) {
					pageInfo.rmData = this.files.get(name) ?? null;
					break;
				}
			}

			// Find page metadata
			for (const name of fileList) {
				if (name.includes(`${pageId}-metadata.json`)) {
					try {
						const meta = JSON.parse(this.textOf(name)) as { template?: string | null };
						pageInfo.template = pageInfo.template ?? meta.template ?? null;
					} catch {
						// ignore
					}
				}
			}

			pages.push(pageInfo);
		}

		// Final fallback: grab any .rm files
		if (pages.length === 0) {
			for (const name of fileList) {
				if (name.endsWith(".rm")) {
					const stem = name.replace(/^.*\//, "").replace(/\.rm$/, "");
					const rmData = this.files.get(name) ?? null;
					pages.push({ pageId: stem, rmData, template: null, verticalScroll: null });
				}
			}
		}

		return pages;
	}

	private extractOriginalPdf(fileList: string[]): Uint8Array | null {
		for (const name of fileList) {
			if (name.endsWith(".pdf") && !name.endsWith("-metadata.pdf")) {
				return this.files.get(name) ?? null;
			}
		}
		return null;
	}

	private extractOriginalEpub(fileList: string[]): Uint8Array | null {
		for (const name of fileList) {
			if (name.endsWith(".epub")) {
				return this.files.get(name) ?? null;
			}
		}
		return null;
	}

	private async extractPdfPage(
		pdfData: Uint8Array,
		pageNum: number
	): Promise<Uint8Array | null> {
		try {
			const srcDoc = await PDFDocument.load(pdfData, DETERMINISTIC);
			if (pageNum >= srcDoc.getPageCount()) return null;

			const newDoc = await PDFDocument.create(DETERMINISTIC);
			const [copiedPage] = await newDoc.copyPages(srcDoc, [pageNum]);
			newDoc.addPage(copiedPage);
			return new Uint8Array(await newDoc.save());
		} catch {
			return null;
		}
	}
}

// When strokes or typed text run past the bottom of the paper (a long,
// scrolled page), reMarkable exports a taller page that ends a margin below the
// content. Measured on reMarkable's own exports, that margin is about 56px below
// the last text line's descent or the lowest stroke point. Content that stays on
// the paper (even text whose line box overlaps the edge) leaves it unchanged.
//
// Strokes contribute their lowest point; typed text its lowest visible line
// (see computeTextBlocksBottomRawY), so text below the drawings is never cut
// off. Shared with the re-render.ts reference tool so both paths stay in sync.
export const CONTENT_BOTTOM_MARGIN_PX = 56;

export function extendPageHeightForContent(page: Page): void {
	let maxY = 0;
	for (const layer of page.layers) {
		for (const stroke of layer.strokes) {
			for (const pt of stroke.points) {
				if (pt.y > maxY) maxY = pt.y;
			}
		}
	}
	maxY = Math.max(maxY, computeTextBlocksBottomRawY(page));
	if (maxY > page.height) {
		page.height = Math.ceil(maxY + CONTENT_BOTTOM_MARGIN_PX);
	}
}

// A page without a .rm file records no paper size. Give it the paper of the
// nearest page before it that has one (else after it), so a blank page in a
// Paper Pro notebook isn't drawn at the reMarkable 2 size. With no drawn page
// at all, use the Paper Pro paper, which is what such pages rendered at before.
export function matchBlankPagesToNeighbours(pages: Page[], blank: Set<number>): void {
	for (const i of blank) {
		let source: Page | undefined;
		for (let j = i - 1; j >= 0 && !source; j--) if (!blank.has(j)) source = pages[j];
		for (let j = i + 1; j < pages.length && !source; j++) if (!blank.has(j)) source = pages[j];
		const width = source?.width ?? PAPER_PRO_WIDTH;
		const height = source?.paperHeight ?? source?.height ?? PAPER_PRO_HEIGHT;
		pages[i].width = width;
		pages[i].height = height;
		pages[i].paperHeight = height;
	}
}

const PAPER_PRO_WIDTH = 1620;
const PAPER_PRO_HEIGHT = 2160;

function emptyPage(pageId: string, template: string | null = null): Page {
	return {
		pageId,
		layers: [],
		textSpans: [],
		textBlocks: [],
		width: DEFAULT_PAPER_WIDTH,
		height: DEFAULT_PAPER_HEIGHT,
		paperHeight: DEFAULT_PAPER_HEIGHT,
		template,
	};
}

export async function convertDocument(
	docId: string,
	files: Map<string, Uint8Array>
): Promise<Uint8Array> {
	const converter = new DocumentConverter(docId, files);
	return converter.convertToPdf();
}
