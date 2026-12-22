/**
 * Tests for the document converter.
 *
 * Covers two regression areas:
 *   - Content-driven page-height extension (long / vertically-scrolled pages
 *     were clipped because extension was gated behind optional metadata and
 *     ignored typed text). A long page now ends where reMarkable's export does.
 *   - Conversion of un-annotated imported PDFs (issue #16), which used to fail
 *     the whole document with "Can't embed page with missing Contents".
 *
 * Run: npx tsx --test src/document-converter.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";
import {
	convertDocument,
	extendPageHeightForContent,
	matchBlankPagesToNeighbours,
	CONTENT_BOTTOM_MARGIN_PX,
} from "./document-converter";
import { computeTextBlocksBottomRawY } from "./pdf-renderer";
import { plausiblePaperSize } from "./rm-parser";
import type { Page, Stroke, TextBlock } from "./rm-parser";

const DEFAULT_HEIGHT = 1872;
// A long page ends this far below its lowest content (reMarkable's export).
const MARGIN = CONTENT_BOTTOM_MARGIN_PX;

function strokeReachingY(maxY: number): Stroke {
	return {
		penType: 0,
		color: 0,
		colorArgb: null,
		thicknessScale: 1,
		points: [
			{ x: 0, y: 0, speed: 0, direction: 0, width: 1, pressure: 1 },
			{ x: 0, y: maxY, speed: 0, direction: 0, width: 1, pressure: 1 },
		],
	};
}

// A text block of `lines` single-word paragraphs (no wrapping, so the rendered
// line count is deterministic regardless of glyph widths) anchored at `posY`.
function textBlockAt(posY: number, lines: number, text?: string): TextBlock {
	return {
		text: text ?? Array.from({ length: lines }, () => "x").join("\n"),
		posX: -576,
		posY,
		width: 1152,
		paragraphStyles: new Map<number, number>(),
	};
}

function makePage(opts: { strokeMaxY?: number; textBlocks?: TextBlock[] }): Page {
	return {
		pageId: "page",
		layers: opts.strokeMaxY
			? [{ name: "", strokes: [strokeReachingY(opts.strokeMaxY)] }]
			: [],
		textSpans: [],
		textBlocks: opts.textBlocks ?? [],
		width: 1404,
		height: DEFAULT_HEIGHT,
	};
}

// --- Stroke-driven extension ---

test("content on the paper leaves the page height unchanged", () => {
	const page = makePage({ strokeMaxY: 1500 });
	extendPageHeightForContent(page);
	assert.equal(page.height, DEFAULT_HEIGHT);
});

test("long page (no verticalScroll metadata) is extended so content isn't clipped", () => {
	const page = makePage({ strokeMaxY: 3000 });
	extendPageHeightForContent(page);
	assert.equal(page.height, Math.ceil(3000 + MARGIN));
});

test("content just inside the paper's bottom edge is not extended", () => {
	const page = makePage({ strokeMaxY: DEFAULT_HEIGHT - 1 });
	extendPageHeightForContent(page);
	assert.equal(page.height, DEFAULT_HEIGHT);
});

test("a page with no strokes or text keeps the default height", () => {
	const page = makePage({});
	extendPageHeightForContent(page);
	assert.equal(page.height, DEFAULT_HEIGHT);
});

// --- Typed-text-driven extension ---

test("typed text below the strokes extends the page so it isn't clipped", () => {
	// Strokes end well within a normal page; a long text block sits below them.
	const tb = textBlockAt(1800, 12);
	const page = makePage({ strokeMaxY: 1500, textBlocks: [tb] });

	const textBottom = computeTextBlocksBottomRawY(page);
	assert.ok(textBottom > DEFAULT_HEIGHT, "fixture: text must run past the paper");
	assert.ok(textBottom > 1500, "fixture: text must extend below the strokes");

	extendPageHeightForContent(page);
	// Height is driven by the (lower) text bottom, not the strokes.
	assert.equal(page.height, Math.ceil(textBottom + MARGIN));
});

test("text extent is honoured even when strokes already extend the page", () => {
	// Strokes already run past the paper, but the text reaches even lower — the
	// page must grow to the text, proving text isn't dropped once strokes alone
	// would extend the page.
	const tb = textBlockAt(2600, 4);
	const page = makePage({ strokeMaxY: 2300, textBlocks: [tb] });

	const textBottom = computeTextBlocksBottomRawY(page);
	assert.ok(textBottom > 2300, "fixture: text must reach below the strokes");

	extendPageHeightForContent(page);
	assert.equal(page.height, Math.ceil(textBottom + MARGIN));
});

test("short typed text near the top neither shrinks nor extends a normal page", () => {
	const tb = textBlockAt(234, 3); // a few lines at the default text position
	const page = makePage({ textBlocks: [tb] });

	const textBottom = computeTextBlocksBottomRawY(page);
	assert.ok(textBottom < DEFAULT_HEIGHT, "fixture: short text must stay on the paper");

	extendPageHeightForContent(page);
	assert.equal(page.height, DEFAULT_HEIGHT);
});

test("empty / whitespace-only text blocks are ignored", () => {
	// Placed very low, but with no visible content — must contribute nothing.
	const tb = textBlockAt(3000, 0, "   \n  ");
	const page = makePage({ textBlocks: [tb] });

	assert.equal(computeTextBlocksBottomRawY(page), 0);

	extendPageHeightForContent(page);
	assert.equal(page.height, DEFAULT_HEIGHT);
});

// --- Pages without a .rm file ---

test("a blank page takes the paper size of its neighbours", () => {
	const paperPro = (): Page => ({ ...makePage({}), width: 1620, height: 2160, paperHeight: 2160 });
	const rm2 = (): Page => ({ ...makePage({}), width: 1404, height: 1872, paperHeight: 1872 });
	const long = (): Page => ({ ...makePage({}), width: 1620, height: 3000, paperHeight: 2160 });
	const blank = (): Page => makePage({}); // what the converter makes for a page with no .rm

	// Before it wins; a long neighbour lends its paper, not its extended height.
	const pages = [long(), blank(), rm2(), blank()];
	matchBlankPagesToNeighbours(pages, new Set([1, 3]));
	assert.deepEqual([pages[1].width, pages[1].height], [1620, 2160]);
	assert.deepEqual([pages[3].width, pages[3].height], [1404, 1872]);

	// A leading blank page looks after itself.
	const leading = [blank(), paperPro()];
	matchBlankPagesToNeighbours(leading, new Set([0]));
	assert.deepEqual([leading[0].width, leading[0].height], [1620, 2160]);

	// No drawn page at all: Paper Pro paper, as these pages rendered before.
	const none = [blank(), blank()];
	matchBlankPagesToNeighbours(none, new Set([0, 1]));
	assert.deepEqual([none[1].width, none[1].height], [1620, 2160]);
});

// --- Un-annotated imported PDFs (issue #16) ---
//
// A PDF imported to the reMarkable but never drawn on has pages with no .rm
// stroke data, so each page renders to a blank overlay with no /Contents
// stream. Merging that overlay onto the original PDF page used to throw pdf-lib's
// "Can't embed page with missing Contents" (the check runs lazily during save),
// and a missing `await` in mergeWithBackground let that rejection escape its
// try/catch and fail the whole document — every un-annotated PDF errored out.
// convertDocument must now produce the original PDF unchanged for these.

// A minimal reMarkable archive for an imported PDF with `pageCount` pages and no
// annotations, mirroring what the sync downloads: a .content listing the pages,
// a .metadata, and the original .pdf — but no per-page .rm files.
async function unannotatedPdfArchive(
	docId: string,
	pageSizes: [number, number][]
): Promise<Map<string, Uint8Array>> {
	const original = await PDFDocument.create();
	for (const [w, h] of pageSizes) {
		// Draw real content so the *background* has a /Contents stream; the bug is
		// about the blank annotation overlay, not the page being merged onto.
		original.addPage([w, h]).drawText("original page content", { x: 40, y: h - 60 });
	}
	const pdfBytes = new Uint8Array(await original.save());

	const pageIds = pageSizes.map((_, i) => `page-${i}`);
	const enc = (s: string) => new TextEncoder().encode(s);

	const files = new Map<string, Uint8Array>();
	files.set(`${docId}.pdf`, pdfBytes);
	files.set(`${docId}.metadata`, enc(JSON.stringify({ visibleName: "Imported PDF", type: "DocumentType" })));
	files.set(`${docId}.content`, enc(JSON.stringify({ fileType: "pdf", pages: pageIds })));
	// Deliberately NO `${docId}/<pageId>.rm` files — the pages are un-annotated.
	return files;
}

test("un-annotated single-page PDF converts and preserves the original page", async () => {
	const files = await unannotatedPdfArchive("doc1", [[612, 792]]);

	// Before the fix this rejected with "Can't embed page with missing Contents".
	const out = await convertDocument("doc1", files);

	const doc = await PDFDocument.load(out);
	assert.equal(doc.getPageCount(), 1);
	// The output keeps the original PDF page size, proving the background was kept
	// rather than replaced by the 1404x1872 blank-annotation default.
	const { width, height } = doc.getPage(0).getSize();
	assert.equal(Math.round(width), 612);
	assert.equal(Math.round(height), 792);
});

test("un-annotated multi-page PDF converts every page", async () => {
	const files = await unannotatedPdfArchive("doc2", [
		[612, 792],
		[595, 842],
		[612, 792],
	]);

	const out = await convertDocument("doc2", files);

	const doc = await PDFDocument.load(out);
	assert.equal(doc.getPageCount(), 3);
	// Each background page is preserved at its own size (incl. the A4 middle page).
	const sizes = doc.getPages().map((p) => {
		const s = p.getSize();
		return [Math.round(s.width), Math.round(s.height)];
	});
	assert.deepEqual(sizes, [
		[612, 792],
		[595, 842],
		[612, 792],
	]);
});

test("only believable paper sizes are read from a file", () => {
	assert.equal(plausiblePaperSize(1620, 2160), true, "Paper Pro");
	assert.equal(plausiblePaperSize(1404, 1872), true, "reMarkable 2");
	assert.equal(plausiblePaperSize(954, 1696), true, "Paper Pro Move");
	assert.equal(plausiblePaperSize(11_150_000, 2160), false, "a corrupt width");
	assert.equal(plausiblePaperSize(1620, 4_000_000_000), false, "a corrupt height");
	assert.equal(plausiblePaperSize(0, 2160), false);
});
