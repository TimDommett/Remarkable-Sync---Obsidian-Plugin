/**
 * Tests for typed-text layout and text-anchored strokes.
 *
 * Expected positions were read from reMarkable's own PDF exports of the files in
 * reference_sheets/ (the desktop app draws every glyph at an exact pen position,
 * so each line's baseline and left edge can be measured to 1/64 px). Before this
 * layout, typed text drifted further down the page line by line and drawings
 * anchored to text landed in the wrong place.
 *
 * Units are reMarkable screen px (227 per inch), measured from the page's top
 * left corner.
 *
 * Run: npx tsx --test src/text-layout.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { PDFDocument } from "pdf-lib";
import { parseRmFile, type Page, type TextBlock } from "./rm-parser";
import { layoutTextBlock, STYLE_HEADING } from "./text-layout";
import { renderPageToPdf } from "./pdf-renderer";

const REFERENCE_SHEETS = path.resolve(__dirname, "..", "reference_sheets");

function parseSheetPage(sheet: string, pageFilePrefix = "page_0_"): Page {
	const dir = path.join(REFERENCE_SHEETS, sheet);
	const file = fs.readdirSync(dir).find((f) => f.startsWith(pageFilePrefix) && f.endsWith(".rm"));
	assert.ok(file, `missing ${pageFilePrefix}*.rm in reference_sheets/${sheet}`);
	const data = fs.readFileSync(path.join(dir, file));
	return parseRmFile(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
}

function near(actual: number, expected: number, tolerance: number, what: string): void {
	assert.ok(
		Math.abs(actual - expected) <= tolerance,
		`${what}: expected ${expected} ± ${tolerance}, got ${actual}`
	);
}

function block(text: string, styles: [number, number][] = []): TextBlock {
	return { text, posX: -576, posY: 234, width: 1152, paragraphStyles: new Map(styles) };
}

// --- reference_sheets/Text: every paragraph style ---

test("Text sheet: every line sits where reMarkable's export puts it", () => {
	const page = parseSheetPage("Text");
	assert.equal(page.width, 1620, "Paper Pro paper width from the scene info");
	assert.equal(page.height, 2160, "Paper Pro paper height from the scene info");

	const layout = layoutTextBlock(page.textBlocks[0], page.width);
	const drawn = layout.lines.filter((l) => l.runs.length > 0);
	// [text, baseline, left edge] from reference_sheets/Text.pdf
	const expected: [string, number, number][] = [
		["Title", 297.203, 238],
		["Sub Title", 387.297, 238],
		["Text", 450.594, 238],
		["Bulletpoints", 520.141, 286],
		["Checkbox", 589.688, 286],
		["Numbered point", 659.234, 286],
		["Bold", 798.328, 238],
		["Italic", 867.875, 238],
	];
	assert.deepEqual(drawn.map((l) => l.runs.map((r) => r.text).join("")), expected.map((e) => e[0]));
	drawn.forEach((line, i) => {
		const [text, baseline, left] = expected[i];
		near(line.baseline, baseline, 0.02, `${text} baseline`);
		near(line.runs[0].x, left, 0.001, `${text} left edge`);
	});
});

test("Text sheet: styles pick reMarkable's fonts and sizes", () => {
	const page = parseSheetPage("Text");
	const layout = layoutTextBlock(page.textBlocks[0], page.width);
	const faceOf = (text: string) => layout.lines.find((l) => l.runs.map((r) => r.text).join("") === text)?.runs[0].face;

	assert.deepEqual(faceOf("Title"), { family: "serif", weight: "regular", italic: false, size: 64 });
	assert.deepEqual(faceOf("Sub Title"), { family: "sans", weight: "medium", italic: false, size: 36 });
	assert.deepEqual(faceOf("Text"), { family: "sans", weight: "regular", italic: false, size: 32 });
	// "Bold" and "Italic" are inline formatting inside plain paragraphs.
	assert.deepEqual(faceOf("Bold"), { family: "sans", weight: "bold", italic: false, size: 32 });
	assert.deepEqual(faceOf("Italic"), { family: "sans", weight: "regular", italic: true, size: 32 });
});

test("Text sheet: list markers line up with reMarkable's bullet, checkbox and number", () => {
	const page = parseSheetPage("Text");
	const layout = layoutTextBlock(page.textBlocks[0], page.width);
	const kinds = layout.markers.map((m) => m.kind);
	assert.deepEqual(kinds, ["bullet", "checkbox", "number"]);

	const [bullet, checkbox, number] = layout.markers;
	// Bullet dot centre (263.808, 509.523) in the reference.
	near(bullet.x + 25.808, 263.808, 0.001, "bullet centre x");
	near(bullet.baseline - 10.617, 509.523, 0.02, "bullet centre y");
	// Checkbox outline top-left corner (242, 562.094).
	near(checkbox.x + 4, 242, 0.001, "checkbox left");
	near(checkbox.baseline - 27.59375, 562.094, 0.02, "checkbox top");
	// "1." starts at x 251.
	assert.equal(number.label, "1.");
	near(number.x + 13, 251, 0.001, "number left");
});

// --- Line and paragraph spacing ---

test("wrapped lines are 45.55px apart and a new paragraph adds 24px", () => {
	const long = "word ".repeat(120).trim();
	const layout = layoutTextBlock(block(`${long}\n${long}`), 1620);
	const first = layout.lines.filter((l) => l.paragraph === 0);
	const second = layout.lines.filter((l) => l.paragraph === 1);
	assert.ok(first.length > 2, "fixture must wrap");
	for (let i = 1; i < first.length; i++) {
		near(first[i].baseline - first[i - 1].baseline, 45.546875, 1e-9, "line pitch");
	}
	near(second[0].baseline - first[first.length - 1].baseline, 69.546875, 1e-9, "paragraph pitch");
	// Wrapped lines never run past the text frame (1152 - 2 x 4 px).
	for (const line of layout.lines) {
		const right = line.runs.reduce((x, r) => Math.max(x, r.x + r.width), 0);
		assert.ok(right <= 238 + 1144 + 1e-6, `line ends at ${right}`);
	}
});

test("a word longer than the line is broken without running past the margin", () => {
	// A short word, then one too long for any line: it moves to the next line
	// and is broken wherever it fills it, in every style.
	for (const style of [STYLE_HEADING, 1]) {
		const layout = layoutTextBlock(block(`Hi  ${"a".repeat(300)} end`, [[0, style]]), 1620);
		for (const line of layout.lines) {
			const right = line.runs.reduce((x, r) => Math.max(x, r.x + r.width), 0);
			assert.ok(right <= 238 + 1144 + 1e-6, `style ${style}: line ends at ${right}`);
		}
		assert.equal(layout.lines[0].runs.map((r) => r.text).join(""), "Hi");
	}
});

test("a heading after body text gets 88px above it and 76px lines", () => {
	const heading = "Heading ".repeat(30).trim();
	const layout = layoutTextBlock(block(`Body\n${heading}`, [[5, STYLE_HEADING]]), 1620);
	const body = layout.lines[0];
	const headingLines = layout.lines.filter((l) => l.paragraph === 1);
	assert.ok(headingLines.length > 1, "fixture must wrap");
	// Body line box ends 45.546875 below its top; the heading's top is 88 lower,
	// and its baseline 0.925 x 64 below that.
	near(headingLines[0].top - (body.top + 45.546875), 88, 1e-9, "space before heading");
	near(headingLines[0].baseline - headingLines[0].top, 59.2, 1e-9, "heading ascent");
	near(headingLines[1].baseline - headingLines[0].baseline, 76, 1e-9, "heading line pitch");
});

test("Shift+Enter (U+2028) breaks the line without paragraph spacing", () => {
	const layout = layoutTextBlock(block("first\u2028second\nthird"), 1620);
	assert.deepEqual(layout.lines.map((l) => l.runs.map((r) => r.text).join("")), ["first", "second", "third"]);
	near(layout.lines[1].baseline - layout.lines[0].baseline, 45.546875, 1e-9, "soft break pitch");
	near(layout.lines[2].baseline - layout.lines[1].baseline, 69.546875, 1e-9, "paragraph pitch");
});

test("empty paragraphs keep their height and anchor to their own line", () => {
	// Pressing Enter on an empty line pushes text down; drawings are often
	// anchored to those empty paragraphs.
	const layout = layoutTextBlock(block("\n\n\nText"), 1620);
	const textLine = layout.lines[3];
	near(textLine.baseline, 238 + 3 * 69.546875 + 29.6, 1e-9, "text after three empty paragraphs");
	near(layout.anchorBaseline(2) ?? NaN, 238 + 2 * 69.546875 + 29.6, 1e-9, "anchor on the third newline");
	assert.equal(layout.anchorBaseline(99), undefined);
});

// --- Strokes anchored to text ---

test("the end-of-text anchor is the last line with text, after wrapping", () => {
	// Drawings anchored to the end of the text move down as the text grows;
	// empty paragraphs after the text don't count.
	const long = "word ".repeat(120).trim();
	const layout = layoutTextBlock(block(`Title\n${long}\n\n`, [[0, STYLE_HEADING]]), 1620);
	const textLines = layout.lines.filter((l) => l.runs.length > 0);
	assert.ok(textLines.length > 3, "fixture must wrap");
	assert.equal(layout.lastTextBaseline, textLines[textLines.length - 1].baseline);
	assert.ok(layout.lastTextBaseline! < layout.lines[layout.lines.length - 1].baseline);
});

test("Pages sheet: strokes anchored to text land where reMarkable draws them", () => {
	// One page of the Pages sheet (page_1_*.rm, the 4th page of Pages.pdf) has
	// typed text "Page}" crossed out with an X anchored to its characters, and
	// handwriting anchored to the reserved end-of-text id (2^48 - 1), which
	// used to overflow and be dropped. The text is "Page}\n": the trailing
	// empty line doesn't count, so the handwriting follows the "Page}" line.
	const page = parseSheetPage("Pages", "page_1_");
	const strokes = page.layers.flatMap((l) => l.strokes);
	const minY = (pred: (x: number) => boolean) =>
		Math.min(...strokes.filter((s) => pred(s.points[0].x)).flatMap((s) => s.points.map((p) => p.y)));

	// Measured by registering each stroke group against reMarkable's export
	// (Pages.pdf, page 4), to within about half a pixel.
	// The handwriting's top is at y 633.4 (raw 366.1 plus the first line's
	// baseline); dropping the anchor left it at 366.1.
	near(minY((x) => x > -300), 633.4, 1, "handwriting top");
	// The X over "Page}" is anchored to its characters; its top is at y 201.3.
	near(minY((x) => x < -300), 201.3, 1, "X top");
});

// --- Page box ---

test("a Paper Pro page renders at reMarkable's page size (514 x 685 pt)", async () => {
	const page = parseSheetPage("Text");
	const pdf = await PDFDocument.load(await renderPageToPdf(page));
	const { width, height } = pdf.getPage(0).getSize();
	assert.equal(width, 514);
	assert.equal(height, 685);
});

test("rendering is deterministic: no timestamps, so unchanged pages give identical bytes", async () => {
	// pdf-lib stamps new PDFs with the current time unless told not to; that
	// made every re-render differ and defeated the sync's skip-identical-write.
	const page = parseSheetPage("Text");
	const pdf = await renderPageToPdf(page);
	const doc = await PDFDocument.load(pdf, { updateMetadata: false });
	assert.equal(doc.getCreationDate(), undefined, "no creation date");
	assert.equal(doc.getModificationDate(), undefined, "no modification date");
	assert.deepEqual(await renderPageToPdf(page), pdf);
});

test("files without a recorded paper size use the reMarkable 2 page (1404 x 1872)", () => {
	// Header only: no blocks at all, so no scene info.
	const header = new TextEncoder().encode("reMarkable .lines file, version=6          ");
	const data = new Uint8Array(header.length + 8);
	data.set(header);
	const page = parseRmFile(data.buffer);
	assert.equal(page.width, 1404);
	assert.equal(page.height, 1872);
});
