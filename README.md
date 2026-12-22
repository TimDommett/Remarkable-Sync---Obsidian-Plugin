# reMarkable Sync for Obsidian

Sync your reMarkable Paper Pro documents to your Obsidian vault as high-fidelity PDFs.

📦 Available on the [Obsidian Community Plugins directory](https://community.obsidian.md/plugins/remarkable-sync).

> **Disclaimer:** This is an unofficial, community-built plugin. It is not affiliated with, endorsed by, or supported by reMarkable AS. "reMarkable" is a trademark of reMarkable AS, used here only to describe compatibility.

If you find this plugin useful, please consider [supporting its development](https://timdom.gumroad.com/l/remarkkable-to-obsidian-sync-plugin) or buying me a coffee:

<a href="https://buymeacoffee.com/keystone.studios" target="_blank">
  <img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" height="60">
</a>

**Have an idea for a new feature?** [Vote on upcoming features or suggest your own!](https://feature-voting.keystone-studios.com/remarkable-sync)

## Features

- **Direct Cloud Sync** - connects to reMarkable Cloud API
- **High-fidelity PDF rendering** - all 9 pen types with calibrated colors, widths, and opacity
- **Full color support** - 14 colors including shader and highlighter
- **Text rendering** - typed text laid out like reMarkable's own export: paragraph styles (headings, subheadings, bullets, checkboxes, numbered lists), bold and italic, and drawings that stay attached to the text
- **Page templates** - Lines, Grid and Checklist backgrounds drawn where reMarkable draws them
- **Layered drawing support** - preserves layer ordering
- **Extended pages** - vertically scrolled pages rendered correctly
- **Incremental sync** - only downloads changed documents
- **Auto-sync** - configurable sync interval
- **Annotated PDFs** - merges your annotations with the original PDF background

### Supported pen types

Ballpoint, Fineliner, Marker, Pencil, Mechanical Pencil, Calligraphy Pen, Paintbrush, Highlighter, Shader

## Installation

### From Community plugins (recommended)

1. Open Obsidian Settings > Community plugins > Browse.
2. Search for "reMarkable Sync", install it, and enable it.
3. Open the plugin settings and authenticate with your reMarkable account.

### Manual install

1. Download `main.js`, `manifest.json`, and `styles.css` from the [latest release](https://github.com/TimDommett/Remarkable-Sync---Obsidian-Plugin/releases/latest).
2. Place them in `<vault>/.obsidian/plugins/remarkable-sync/`.
3. Enable "reMarkable Sync" under Settings > Community plugins, then authenticate in the plugin settings.

**Note:** This is a desktop-only plugin (requires Obsidian desktop app).

## Privacy & data

- This plugin connects to the **reMarkable Cloud API** (`*.remarkable.com`) to download your documents. No data is sent to any other service.
- Authentication tokens are stored locally on your machine in Obsidian's storage for the vault, outside the vault's files, so they are never synced or committed along with your notes. (Up to 1.0.9 they lived in `~/.remarkable-sync/token.json`; 1.1.0 copies them across on first launch, so you stay signed in, and leaves that file in place.)
- No telemetry or analytics are collected.

## Authentication

1. Get a one-time code at https://my.remarkable.com/device/desktop/connect. The plugin settings link to it too, with a **Copy link** button.
2. Enter the code in the plugin settings (Obsidian Settings > reMarkable Sync)
3. Auth tokens are stored locally, outside your vault's files (see "Privacy & data" above)

## Usage

- Click the tablet icon in the Obsidian ribbon to sync
- Or use the command palette: **reMarkable Sync: Sync now**
- Documents are saved as PDFs in your configured vault subfolder
- After a plugin update that improves rendering, **Re-sync everything** in settings (or **Force re-sync all documents** in the command palette) replaces every PDF so older ones pick up the change. It rewrites them all, so Obsidian Sync and other sync tools upload them all again; documents also update on their own the next time they change on your reMarkable
- Enable auto-sync in settings for hands-free operation

## Configuration

| Setting | Default | Description |
|---------|---------|-------------|
| Sync folder | `reMarkable/` | Subfolder in your vault for synced documents |
| Excluded folders | (none) | Comma-separated reMarkable folders (and their subfolders) to skip, e.g. `Archive, Work/Old` |
| Auto-sync interval | Manual only | Every 5, 15, 30 or 60 minutes, or daily. Timed from the last sync, so a daily sync still runs if Obsidian was closed when it fell due |
| Open links in your default browser | On | Opens the one-time code page in your default browser instead of Obsidian's web viewer |

## Development

### Project structure

```
src/                          # TypeScript source code
  cloud-client.ts             # reMarkable Cloud API (sync15/v3 protocol)
  rm-parser.ts                # v6 binary .rm format parser
  pdf-renderer.ts             # PDF generation via pdf-lib
  document-converter.ts       # reMarkable archive → PDF pipeline (pdf-lib)
  sync-manager.ts             # Sync orchestration with incremental state tracking
  main.ts                     # Obsidian plugin entry point
  settings.ts                 # Settings tab UI
  constants.ts                # Shared constants

reference_sheets/             # Ground truth: PDFs exported from reMarkable + raw .rm files
compare-reference-sheets.ts   # Metadata comparison tool
compare-pixels.mjs            # Pixel-to-pixel rasterized comparison (MuPDF WASM)
compare-pdfs.ts               # PDF comparison utility
re-render.ts                  # Re-renders .rm files to PDFs for comparison
verify-coords.mjs             # Coordinate mapping verification

run-sync.ts                   # Standalone CLI sync (no Obsidian dependency)
node-fetch.ts                 # Native-fetch adapter used by the CLI tools
release/remarkable-sync/      # Build output (git-ignored, regenerated by `npm run build`)
```

### Prerequisites

- Node.js 18+
- npm

### Setup

```bash
git clone https://github.com/TimDommett/Remarkable-Sync---Obsidian-Plugin.git
cd Remarkable-Sync---Obsidian-Plugin
npm install
```

### Build

```bash
npm run build    # Type-check + production build
npm run dev      # Watch mode (rebuilds on changes)
```

The build writes the plugin assets to `release/remarkable-sync/` (`main.js`,
`manifest.json`, `styles.css`). That folder is git-ignored and regenerated on
every build.

### Run a development build in Obsidian

Because the build folder is named after the plugin id, the simplest workflow is
to symlink it straight into a test vault's plugins directory:

```bash
npm run build
ln -s "$(pwd)/release/remarkable-sync" "<vault>/.obsidian/plugins/remarkable-sync"
```

On Windows, use `mklink /D` from an elevated prompt, or copy the folder instead
of symlinking. Then enable **reMarkable Sync** under Settings > Community
plugins. Run `npm run dev` while developing and reload Obsidian (`Ctrl/Cmd + R`)
to pick up each rebuild.

### Test the sync engine without Obsidian

The core modules have no Obsidian dependency, so you can exercise them from the
command line:

```bash
npm run test:unit      # Unit tests (cloud client)
npx tsx run-sync.ts    # Full sync of all documents into ./reMarkable
```

Register the CLI once before syncing with
`npx tsx run-sync.ts --register <one-time code>` (get a code from
https://my.remarkable.com/device/desktop/connect). The CLI keeps its own token in
`~/.remarkable-sync/token.json`, separate from the plugin's.

### Reference sheets

The `reference_sheets/` directory contains PDFs exported directly from reMarkable alongside their raw `.rm` source files. These are the ground truth for validating rendering accuracy.

Each subdirectory covers a specific pen tool or feature with every color and thickness:
- **Pen tools:** Ballpoint, Calligraphy Pen, Fineliner, Highlighter, Marker, Mechanical Pencil, Paintbrush, Pencil, Shader
- **Features:** Text, Checklist, Layers, Pages
- **Templates:** Blank, Grid medium, Lined

Use the comparison tools to validate rendering:

```bash
npx tsx compare-reference-sheets.ts   # Compare metadata (colors, widths, dimensions)
node compare-pixels.mjs               # Pixel comparison against reference PDFs
npx tsx re-render.ts                   # Re-render .rm files and compare output
```

### Architecture notes

- **`FileOps` interface** abstracts file I/O so the same core code works in both Node.js (CLI) and Obsidian (plugin)
- **reMarkable v6 .rm format** is parsed from binary — see `rm-parser.ts`
- **Coordinate mapping** converts .rm screen coordinates (centred X) to PDF points at reMarkable's 227 px per inch, on the paper size the file records: 1620x2160 px on Paper Pro (514x685 pt), 1404x1872 px on reMarkable 1/2
- **Typed text** is laid out in `text-layout.ts` with reMarkable's line and paragraph spacing, measured from its own PDF exports. reMarkable's fonts are proprietary, so text is drawn in Helvetica and Times, stretched to the same average width
- **CRDT text** is decoded with topological sorting for correct character ordering
- Runtime dependency: `pdf-lib` (PDF creation), bundled into the plugin; reMarkable archives are read directly without a ZIP library

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) first. It covers
setup, the checks to run before opening a pull request, and the rules of Obsidian's
automated plugin review, which you can run locally with `npm run scan:community`.

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/my-feature`)
3. Run the checks in [CONTRIBUTING.md](CONTRIBUTING.md#before-you-open-a-pull-request)
4. Test in Obsidian (see "Testing in Obsidian" above)
5. Commit your changes (`git commit -m "Add my feature"`)
6. Push to your branch (`git push origin feature/my-feature`)
7. Open a Pull Request

### Bug reports

Please open an issue with:
- A description of the problem
- Steps to reproduce
- Your Obsidian version and OS
- **The sync log** — for any sync-related problem, attach the relevant section
  of `<sync folder>/_reMarkable Sync Log.md` (open it via the **Open log** button
  in settings or the **reMarkable Sync: Open sync log** command). The log contains
  the specific per-document error messages needed to diagnose failures. If the log
  is missing, enable **Write sync log** in settings and reproduce the issue.
- Any relevant error messages from the developer console (Ctrl+Shift+I)

## Acknowledgments

The `.rm` file parsing implementation in this plugin is based on / inspired by
[rmscene](https://github.com/ricklupton/rmscene) by Rick Lupton, originally
written in Python. Licensed under the MIT License.

## License

Copyright (c) 2026 Tim Dommett

This project is licensed under the [GNU General Public License v3.0](LICENSE). You are free to use, modify, and distribute this software, but derivative works must also be open source under the same license.

### Third-party licenses

This project bundles the following MIT-licensed library:
- [pdf-lib](https://github.com/Hopding/pdf-lib) by Andrew Dillon (and its dependencies)

The `.rm` file parser is derived from:
- [rmscene](https://github.com/ricklupton/rmscene) by Rick Lupton — MIT License

See [THIRD-PARTY-NOTICES](THIRD-PARTY-NOTICES) for full license texts.
