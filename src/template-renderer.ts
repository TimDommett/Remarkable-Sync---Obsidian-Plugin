/**
 * Page templates (the printed background of a notebook page).
 *
 * A notebook page records its template's name in the document's `.content`
 * (`cPages.pages[].template.value`, e.g. "P Lines medium"). The templates
 * themselves ship with reMarkable's software, not with the document, so the
 * common ones are reproduced here as vector lines. The geometry below was read
 * from reMarkable's own template definitions and checked against its PDF
 * exports in reference_sheets/ (Lined, Grid medium, Checklist): rules are 0.5px
 * wide in grey #C0C0C0, positions in screen px from the page's top-left corner.
 *
 * Templates not listed here are left blank, as before.
 */

import { PDFPage, rgb, LineCapStyle, StandardFonts, type PDFFont } from "pdf-lib";

const RULE_COLOR = rgb(0.752941, 0.752941, 0.752941);
const RULE_WIDTH_PX = 0.5;

export interface Segment {
	x0: number;
	y0: number;
	x1: number;
	y1: number;
}

export interface TemplateLabel {
	text: string;
	x: number; // left edge, px
	baseline: number; // px from the top
	size: number; // font size, px
}

export interface TemplateDrawing {
	rules: Segment[];
	boxes: Segment[]; // rectangles as (left, top, right, bottom)
	labels: TemplateLabel[];
}

// "Lines" templates: full-width rules repeated down the page from a first rule.
const LINES: Record<string, { first: number; pitch: number }> = {
	"P Lines small": { first: 0, pitch: 52 },
	"P Lines medium": { first: 177.8, pitch: 78.7 },
	"P Lines large": { first: 162, pitch: 97 },
};

// "Grid" templates: horizontal rules every `size` from the top, vertical rules
// every `size` through x = width/2 - height/2 + offset (of the paper).
const GRIDS: Record<string, { size: number; offset: number }> = {
	"P Grid small": { size: 52, offset: -25 },
	"P Grid medium": { size: 78.3, offset: 0 },
	"P Grid large": { size: 104, offset: -78 },
};

/**
 * Whether a page's paper takes the templates above. Their geometry is the
 * Paper Pro's (1620x2160 px paper); pages on other paper (reMarkable 1 and 2,
 * Paper Pro Move) get no template, as before templates were drawn, rather than
 * rules that wouldn't line up with what was written on them.
 */
export function templateFitsPaper(paperWidth: number, paperHeight: number): boolean {
	return paperWidth === 1620 && paperHeight === 2160;
}

// Long pages repeat the pattern for at most this many papers' height. A corrupt
// coordinate (Infinity, or a garbage float) can make a page's height absurd,
// and the loops below must still end.
const MAX_PAPERS = 100;

/** Whether this template draws anything (blank and unknown templates don't). */
export function hasTemplate(name: string | null | undefined): boolean {
	return !!name && (name in LINES || name in GRIDS || name === "P Checklist");
}

/**
 * The lines, boxes and labels of a template on a page.
 *
 * @param paperWidth  paper width in px (the template's width)
 * @param paperHeight paper height in px (the template's height)
 * @param pageHeight  rendered page height in px; long pages keep repeating the pattern
 */
export function templateDrawing(
	name: string | null | undefined,
	paperWidth: number,
	paperHeight: number,
	pageHeight: number
): TemplateDrawing {
	const out: TemplateDrawing = { rules: [], boxes: [], labels: [] };
	if (!name || !Number.isFinite(paperWidth) || !Number.isFinite(paperHeight) || paperHeight <= 0) return out;
	pageHeight = Number.isFinite(pageHeight) ? Math.min(Math.max(pageHeight, 0), paperHeight * MAX_PAPERS) : paperHeight;

	// Positions are computed as first + k * pitch so long pages don't drift.
	const lines = LINES[name];
	if (lines) {
		for (let k = 0; lines.first + k * lines.pitch < pageHeight; k++) {
			const y = lines.first + k * lines.pitch;
			out.rules.push({ x0: 0, y0: y, x1: paperWidth, y1: y });
		}
		return out;
	}

	const grid = GRIDS[name];
	if (grid) {
		for (let k = 0; k * grid.size < pageHeight; k++) {
			const y = k * grid.size;
			out.rules.push({ x0: 0, y0: y, x1: paperWidth, y1: y });
		}
		const origin = paperWidth / 2 - paperHeight / 2 + grid.offset;
		for (let k = Math.ceil(-origin / grid.size); origin + k * grid.size <= paperWidth; k++) {
			const x = origin + k * grid.size;
			out.rules.push({ x0: x, y0: 0, x1: x, y1: pageHeight });
		}
		return out;
	}

	if (name === "P Checklist") {
		// A "Deadline" field top right, a rule under it, then a box and a rule
		// for each item every 97.4px.
		out.labels.push({ text: "Deadline", x: paperWidth / 2 + 522, baseline: 152, size: 24 });
		out.rules.push({ x0: 0, y0: 192, x1: paperWidth, y1: 192 });
		for (let k = 0; 270 + k * 97.4 < pageHeight; k++) {
			const top = 270 + k * 97.4;
			out.boxes.push({ x0: 50, y0: top, x1: 105, y1: top + 55 });
			out.rules.push({ x0: 175, y0: top + 55, x1: paperWidth, y1: top + 55 });
		}
	}
	return out;
}

/** Draw a page's template behind everything else on it. */
export async function drawTemplate(
	pdfPage: PDFPage,
	name: string | null | undefined,
	paper: { width: number; height: number },
	pageHeightPx: number,
	pageHeightPt: number,
	ptPerPx: number,
	embedFont: (font: StandardFonts) => Promise<PDFFont>
): Promise<void> {
	if (!hasTemplate(name) || !templateFitsPaper(paper.width, paper.height)) return;
	const drawing = templateDrawing(name, paper.width, paper.height, pageHeightPx);
	const x = (px: number) => px * ptPerPx;
	const y = (px: number) => pageHeightPt - px * ptPerPx;
	const thickness = RULE_WIDTH_PX * ptPerPx;

	for (const s of drawing.rules) {
		pdfPage.drawLine({
			start: { x: x(s.x0), y: y(s.y0) },
			end: { x: x(s.x1), y: y(s.y1) },
			thickness,
			color: RULE_COLOR,
			lineCap: LineCapStyle.Projecting,
		});
	}
	for (const b of drawing.boxes) {
		pdfPage.drawRectangle({
			x: x(b.x0),
			y: y(b.y1),
			width: x(b.x1) - x(b.x0),
			height: (b.y1 - b.y0) * ptPerPx,
			borderColor: RULE_COLOR,
			borderWidth: thickness,
		});
	}
	if (drawing.labels.length > 0) {
		const font = await embedFont(StandardFonts.Helvetica);
		for (const l of drawing.labels) {
			pdfPage.drawText(l.text, { x: x(l.x), y: y(l.baseline), size: l.size * ptPerPx, font, color: rgb(0, 0, 0) });
		}
	}
}
