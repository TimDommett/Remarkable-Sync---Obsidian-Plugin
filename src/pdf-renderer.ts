/**
 * PDF Renderer for reMarkable Documents
 *
 * Converts parsed Page objects (with strokes and text) into PDF files
 * using pdf-lib. Handles pen types, colors, pressure sensitivity, and text.
 */

import {
	PDFDocument,
	PDFPage,
	rgb,
	StandardFonts,
	PDFFont,
	LineCapStyle,
	LineJoinStyle,
	setLineJoin,
	pushGraphicsState,
	popGraphicsState,
	concatTransformationMatrix,
} from "pdf-lib";

import type { Page, Stroke, Point } from "./rm-parser";
import { drawTemplate } from "./template-renderer";
import { PenType } from "./rm-parser";
import {
	layoutTextBlock,
	standardFaceFor,
	BULLET_CENTER_X,
	BULLET_CENTER_DY,
	BULLET_RADIUS,
	CHECKBOX_LEFT,
	CHECKBOX_TOP_DY,
	NUMBER_LEFT,
	type FontFace,
	type ListMarker,
	type TextLayout,
} from "./text-layout";

// --- Constants ---

export const RM_DEFAULT_WIDTH_PX = 1404;
export const RM_DEFAULT_HEIGHT_PX = 1872;

// Scale factor for stroke widths: maps .rm raw widths to PDF points.
// Calibrated: 1404px → 514pt.
export const SCALE = 514 / RM_DEFAULT_WIDTH_PX;

// Coordinate scale for position mapping: screen pixels to PDF points. The .rm
// coordinates are screen pixels, centred horizontally on the page; reMarkable
// exports at 227 px per inch, so its PDFs use the CTM 0.317180616 = 72/227.
export const COORD_SCALE = 72 / 227;

// pdf-lib stamps new and re-saved PDFs with the current time, so the same page
// would render to different bytes every second. Leaving the metadata alone
// makes output a pure function of the document, which lets the sync skip
// rewriting PDFs that haven't changed (and keeps an original PDF's own metadata).
export const DETERMINISTIC = { updateMetadata: false } as const;

// Color map: index → {r, g, b} in 0–1 range
// Values calibrated against reMarkable's own PDF export (reference_sheets/)
const COLOR_MAP: Record<number, { r: number; g: number; b: number }> = {
	0: { r: 0, g: 0, b: 0 },                          // BLACK
	1: { r: 0.5647, g: 0.5647, b: 0.5647 },            // GRAY
	2: { r: 1, g: 1, b: 1 },                           // WHITE
	3: { r: 0.9804, g: 0.9059, b: 0.0980 },            // YELLOW
	4: { r: 0.5686, g: 0.8549, b: 0.4431 },            // GREEN
	5: { r: 0.7529, g: 0.4980, b: 0.8235 },            // MAGENTA (labeled "Pink" in UI)
	6: { r: 0.1882, g: 0.2902, b: 0.8784 },            // BLUE
	7: { r: 0.7608, g: 0.1922, b: 0.1961 },            // RED
	8: { r: 0.5647, g: 0.5647, b: 0.5647 },            // GRAY_OVERLAP
	9: { r: 0.9804, g: 0.9059, b: 0.0980 },            // HIGHLIGHT (Yellow — used by highlighter pen)
	10: { r: 0.5686, g: 0.8549, b: 0.4431 },           // GREEN_2
	11: { r: 0.4549, g: 0.8235, b: 0.9098 },           // CYAN
	12: { r: 0.7529, g: 0.4980, b: 0.8235 },           // MAGENTA
	13: { r: 0.9804, g: 0.9059, b: 0.0980 },           // YELLOW_2
};

interface PenStyle {
	opacity: number;
	isHighlighter: boolean;
}

const PEN_STYLES: Record<number, PenStyle> = {
	[PenType.BALLPOINT_1]: { opacity: 1.0, isHighlighter: false },
	[PenType.BALLPOINT_2]: { opacity: 1.0, isHighlighter: false },
	[PenType.MARKER_1]: { opacity: 1.0, isHighlighter: false },
	[PenType.MARKER_2]: { opacity: 1.0, isHighlighter: false },
	[PenType.FINELINER_1]: { opacity: 1.0, isHighlighter: false },
	[PenType.FINELINER_2]: { opacity: 1.0, isHighlighter: false },
	[PenType.PENCIL_1]: { opacity: 0.35, isHighlighter: false },
	[PenType.PENCIL_2]: { opacity: 0.35, isHighlighter: false },
	[PenType.MECHANICAL_PENCIL_1]: { opacity: 0.7, isHighlighter: false },
	[PenType.MECHANICAL_PENCIL_2]: { opacity: 0.7, isHighlighter: false },
	[PenType.BRUSH]: { opacity: 1.0, isHighlighter: false },
	[PenType.HIGHLIGHTER_1]: { opacity: 0.45, isHighlighter: true },
	[PenType.HIGHLIGHTER_2]: { opacity: 0.45, isHighlighter: true },
	[PenType.PAINTBRUSH_2]: { opacity: 1.0, isHighlighter: false },
	[PenType.CALLIGRAPHY]: { opacity: 1.0, isHighlighter: false },
	[PenType.SHADER]: { opacity: 0.3, isHighlighter: true },
};

// --- Helpers ---

function getPenStyle(penType: number): PenStyle {
	return PEN_STYLES[penType] ?? { opacity: 1.0, isHighlighter: false };
}

function getColor(colorIndex: number): { r: number; g: number; b: number } {
	return COLOR_MAP[colorIndex] ?? COLOR_MAP[0];
}

function getArgbColor(argb: number): { r: number; g: number; b: number; a: number } {
	return {
		a: ((argb >>> 24) & 0xFF) / 255,
		r: ((argb >>> 16) & 0xFF) / 255,
		g: ((argb >>> 8) & 0xFF) / 255,
		b: (argb & 0xFF) / 255,
	};
}

// Width factor calibrated against reMarkable's own PDF export.
// Reference uses: widthPt = rawWidth * 0.079 (in content stream coordinate space).
// In our 1:1 PDF point space: widthPt = rawWidth * SCALE * WIDTH_FACTOR.
const WIDTH_FACTOR = 0.216;

function pointWidthPt(point: Point, penType: PenType): number {
	const base = point.width * SCALE * WIDTH_FACTOR;
	switch (penType) {
		case PenType.BALLPOINT_1:
		case PenType.BALLPOINT_2:
			return Math.max(0.3, Math.min(base, 3.0));
		case PenType.FINELINER_1:
		case PenType.FINELINER_2:
			return Math.max(0.3, Math.min(base, 4.0));
		case PenType.PENCIL_1:
		case PenType.PENCIL_2:
			return Math.max(0.2, Math.min(base, 4.0));
		case PenType.MECHANICAL_PENCIL_1:
		case PenType.MECHANICAL_PENCIL_2:
			return Math.max(0.2, Math.min(base, 3.0));
		case PenType.MARKER_1:
		case PenType.MARKER_2:
			return Math.max(1.0, Math.min(base, 15.0));
		case PenType.CALLIGRAPHY:
			return Math.max(0.2, Math.min(base, 10.0));
		case PenType.PAINTBRUSH_2:
			return Math.max(0.3, Math.min(base, 8.0));
		case PenType.BRUSH:
			return Math.max(0.2, Math.min(base, 10.0));
		default:
			return Math.max(0.2, Math.min(base, 20.0));
	}
}

/**
 * Lowest point reached by this page's typed text, in the same raw-Y units as
 * stroke points (screen px from the page top), so it can be compared with the
 * strokes' maxY when deciding how tall the page must be. Returns 0 when there
 * is no visible text, so it can never shrink a page.
 */
export function computeTextBlocksBottomRawY(page: Page): number {
	let bottom = 0;
	for (const tb of page.textBlocks) {
		if (!tb.text.trim()) continue;
		bottom = Math.max(bottom, layoutTextBlock(tb, page.width).bottom);
	}
	return bottom;
}

// --- Page geometry ---

interface PageGeometry {
	xOffset: number;
	pageWidthPt: number;
	pageHeightPt: number;
}

function computePageGeometry(page: Page): PageGeometry {
	// .rm X coordinates are centre-origin; the page is page.width px wide.
	// reMarkable rounds the page box to whole points (514 x 685 on Paper Pro).
	return {
		xOffset: page.width / 2,
		pageWidthPt: Math.round(page.width * COORD_SCALE),
		pageHeightPt: Math.round(page.height * COORD_SCALE),
	};
}

function toPdf(
	x: number,
	y: number,
	geo: PageGeometry
): { px: number; py: number } {
	return {
		px: (x + geo.xOffset) * COORD_SCALE,
		py: geo.pageHeightPt - y * COORD_SCALE,
	};
}

// --- Rendering ---

async function renderStroke(
	pdfPage: PDFPage,
	stroke: Stroke,
	geo: PageGeometry,
	extGStates: Map<number, string>
): Promise<void> {
	if (!stroke.points || stroke.points.length < 2) return;

	// Skip eraser strokes
	if (stroke.penType === PenType.ERASER || stroke.penType === PenType.ERASER_AREA) return;

	const style = getPenStyle(stroke.penType);

	// Use ARGB color (tag 8) when available, otherwise fall back to color enum
	let color: { r: number; g: number; b: number };
	let opacity = style.opacity;
	if (stroke.colorArgb !== null) {
		const argb = getArgbColor(stroke.colorArgb);
		color = { r: argb.r, g: argb.g, b: argb.b };
		// For shader, the alpha channel encodes per-stroke opacity
		if (style.isHighlighter && stroke.penType === PenType.SHADER) {
			opacity = argb.a;
		}
	} else {
		color = getColor(stroke.color);
	}

	if (style.isHighlighter) {
		await renderHighlighterStroke(pdfPage, stroke, color, opacity, geo, extGStates);
		return;
	}

	// Normal strokes: draw segments
	for (let i = 1; i < stroke.points.length; i++) {
		const prev = stroke.points[i - 1];
		const curr = stroke.points[i];
		const w = pointWidthPt(curr, stroke.penType);
		const { px: x0, py: y0 } = toPdf(prev.x, prev.y, geo);
		const { px: x1, py: y1 } = toPdf(curr.x, curr.y, geo);

		pdfPage.drawLine({
			start: { x: x0, y: y0 },
			end: { x: x1, y: y1 },
			thickness: w,
			color: rgb(color.r, color.g, color.b),
			opacity,
			lineCap: LineCapStyle.Round,
		});
	}
}

async function renderHighlighterStroke(
	pdfPage: PDFPage,
	stroke: Stroke,
	color: { r: number; g: number; b: number },
	opacity: number,
	geo: PageGeometry,
	_extGStates: Map<number, string>
): Promise<void> {
	if (!stroke.points || stroke.points.length < 2) return;

	// Calculate median width using calibrated factor
	const widths = stroke.points.map((p) => p.width).sort((a, b) => a - b);
	const medianRaw = widths[Math.floor(widths.length / 2)] * SCALE * WIDTH_FACTOR;
	const medianW = Math.max(1.0, Math.min(medianRaw, 15.0));

	const effectiveOpacity = opacity;

	// Build a single SVG path to avoid opacity overlap at segment joints.
	// pdf-lib's drawSvgPath applies scale(1,-1) to convert SVG (Y-down) to PDF (Y-up).
	// We must pass SVG-space Y coords: svgY = pageHeight - pdfY.
	const first = toPdf(stroke.points[0].x, stroke.points[0].y, geo);
	let d = `M ${first.px.toFixed(2)} ${(geo.pageHeightPt - first.py).toFixed(2)}`;
	for (let i = 1; i < stroke.points.length; i++) {
		const pt = toPdf(stroke.points[i].x, stroke.points[i].y, geo);
		d += ` L ${pt.px.toFixed(2)} ${(geo.pageHeightPt - pt.py).toFixed(2)}`;
	}

	// Set round line join so segment joints aren't pointed
	pdfPage.pushOperators(setLineJoin(LineJoinStyle.Round));

	pdfPage.drawSvgPath(d, {
		borderColor: rgb(color.r, color.g, color.b),
		borderWidth: medianW,
		borderOpacity: effectiveOpacity,
		borderLineCap: LineCapStyle.Round,
		y: geo.pageHeightPt,
	});
}

type FontCache = Map<StandardFonts, PDFFont>;

async function embedLayoutFonts(doc: PDFDocument, layouts: TextLayout[], fonts: FontCache): Promise<void> {
	const faces: FontFace[] = [];
	for (const layout of layouts) {
		for (const line of layout.lines) for (const run of line.runs) faces.push(run.face);
		for (const marker of layout.markers) faces.push(marker.face);
	}
	for (const face of faces) {
		const name = standardFaceFor(face).font;
		if (!fonts.has(name)) fonts.set(name, await doc.embedFont(name));
	}
}

// Draw `text` with its left edge at x, stretched horizontally by the face's
// width scale so it takes the width reMarkable's own font would.
function drawScaledText(
	pdfPage: PDFPage,
	text: string,
	face: FontFace,
	xPx: number,
	baselinePx: number,
	geo: PageGeometry,
	fonts: FontCache
): void {
	if (!text.trim()) return;
	const std = standardFaceFor(face);
	const font = fonts.get(std.font);
	if (!font) return;
	const x = xPx * COORD_SCALE;
	pdfPage.pushOperators(pushGraphicsState(), concatTransformationMatrix(std.widthScale, 0, 0, 1, x * (1 - std.widthScale), 0));
	pdfPage.drawText(text, {
		x,
		y: geo.pageHeightPt - baselinePx * COORD_SCALE,
		size: face.size * COORD_SCALE,
		font,
		color: rgb(0, 0, 0),
	});
	pdfPage.pushOperators(popGraphicsState());
}

function renderListMarker(pdfPage: PDFPage, marker: ListMarker, geo: PageGeometry, fonts: FontCache): void {
	const black = rgb(0, 0, 0);
	if (marker.kind === "bullet") {
		pdfPage.drawCircle({
			x: (marker.x + BULLET_CENTER_X) * COORD_SCALE,
			y: geo.pageHeightPt - (marker.baseline + BULLET_CENTER_DY) * COORD_SCALE,
			size: BULLET_RADIUS * COORD_SCALE,
			color: black,
		});
		return;
	}
	if (marker.kind === "number") {
		drawScaledText(pdfPage, marker.label ?? "", marker.face, marker.x + NUMBER_LEFT, marker.baseline, geo, fonts);
		return;
	}
	// reMarkable's checkbox: a 32px square with its top-right and bottom-left
	// corners cut, a 2px border on the left and top and 6px on the right and
	// bottom. Points are in px from the box's top-left corner; the hole is
	// listed in the opposite direction so the nonzero fill leaves it empty.
	const left = marker.x + CHECKBOX_LEFT;
	const top = marker.baseline + CHECKBOX_TOP_DY;
	const svgPath = (pts: number[][], close: boolean) =>
		pts
			.map(([dx, dy], i) => `${i === 0 ? "M" : "L"} ${((left + dx) * COORD_SCALE).toFixed(3)} ${((top + dy) * COORD_SCALE).toFixed(3)}`)
			.join(" ") + (close ? " Z" : "");
	const outer = [[28, 0], [32, 4], [32, 32], [4, 32], [0, 28], [0, 0]];
	const hole = [[2, 2], [2, 26], [26, 26], [26, 2]];
	pdfPage.drawSvgPath(`${svgPath(outer, true)} ${svgPath(hole, true)}`, { x: 0, y: geo.pageHeightPt, color: black, borderWidth: 0 });
	if (marker.kind === "checkbox-checked") {
		// No reference export has a ticked box yet, so the tick is approximate.
		pdfPage.drawSvgPath(svgPath([[7, 15], [12, 21], [23, 8]], false), {
			x: 0,
			y: geo.pageHeightPt,
			borderColor: black,
			borderWidth: 3 * COORD_SCALE,
			borderLineCap: LineCapStyle.Round,
		});
	}
}

function renderTextLayout(pdfPage: PDFPage, layout: TextLayout, geo: PageGeometry, fonts: FontCache): void {
	for (const line of layout.lines) {
		for (const run of line.runs) {
			drawScaledText(pdfPage, run.text, run.face, run.x, line.baseline, geo, fonts);
		}
	}
	for (const marker of layout.markers) {
		renderListMarker(pdfPage, marker, geo, fonts);
	}
}

// --- Public API ---

export async function renderPageToPdf(
	page: Page,
	backgroundPdf?: Uint8Array
): Promise<Uint8Array> {
	const doc = await PDFDocument.create(DETERMINISTIC);

	const geo = computePageGeometry(page);
	const pdfPage = doc.addPage([geo.pageWidthPt, geo.pageHeightPt]);

	// Notebook pages get their template behind everything; annotated PDF pages
	// already have the original page as their background.
	if (!backgroundPdf && page.template) {
		const paper = { width: page.width, height: page.paperHeight ?? page.height };
		await drawTemplate(pdfPage, page.template, paper, page.height, geo.pageHeightPt, COORD_SCALE, (f) => doc.embedFont(f));
	}

	const extGStates = new Map<number, string>();

	// Render highlighter/shader strokes FIRST (behind regular strokes)
	for (const layer of page.layers) {
		for (const stroke of layer.strokes) {
			const ps = getPenStyle(stroke.penType);
			if (ps.isHighlighter) {
				await renderStroke(pdfPage, stroke, geo, extGStates);
			}
		}
	}
	// Then render regular strokes on top
	for (const layer of page.layers) {
		for (const stroke of layer.strokes) {
			const ps = getPenStyle(stroke.penType);
			if (!ps.isHighlighter) {
				await renderStroke(pdfPage, stroke, geo, extGStates);
			}
		}
	}

	// Render typed text, laid out the way reMarkable's export does
	const layouts = page.textBlocks.filter((tb) => tb.text.trim()).map((tb) => layoutTextBlock(tb, page.width));
	const fonts: FontCache = new Map();
	await embedLayoutFonts(doc, layouts, fonts);
	for (const layout of layouts) {
		renderTextLayout(pdfPage, layout, geo, fonts);
	}

	const annotationBytes = await doc.save();

	// Merge with background if provided
	if (backgroundPdf) {
		return mergeWithBackground(annotationBytes, backgroundPdf);
	}

	return annotationBytes;
}

export async function renderNotebookToPdf(
	pages: Page[],
	backgroundPdfs?: (Uint8Array | null)[]
): Promise<Uint8Array> {
	const outputDoc = await PDFDocument.create(DETERMINISTIC);

	for (let i = 0; i < pages.length; i++) {
		const background = backgroundPdfs && i < backgroundPdfs.length ? backgroundPdfs[i] : null;
		const pagePdfBytes = await renderPageToPdf(pages[i], background ?? undefined);

		const pageDoc = await PDFDocument.load(pagePdfBytes, DETERMINISTIC);
		const copiedPages = await outputDoc.copyPages(pageDoc, pageDoc.getPageIndices());
		for (const p of copiedPages) {
			outputDoc.addPage(p);
		}
	}

	return outputDoc.save();
}

async function mergeWithBackground(
	annotationPdf: Uint8Array,
	backgroundPdf: Uint8Array
): Promise<Uint8Array> {
	try {
		const bgDoc = await PDFDocument.load(backgroundPdf, DETERMINISTIC);
		const annotDoc = await PDFDocument.load(annotationPdf, DETERMINISTIC);

		if (bgDoc.getPageCount() === 0) return backgroundPdf;

		const bgPage = bgDoc.getPages()[0];

		// Only embed the annotation overlay when it actually has drawn content.
		// Un-annotated reMarkable pages (e.g. unread imported PDF pages, default
		// "Go further" docs) render to a blank page with no /Contents stream;
		// pdf-lib throws "Can't embed page with missing Contents" when embedding
		// such a page (the check runs lazily during save). For those pages there
		// is nothing to overlay, so we keep the background untouched.
		if (annotDoc.getPageCount() > 0 && annotationPageHasContents(annotDoc)) {
			const [embeddedPage] = await bgDoc.embedPdf(annotDoc, [0]);
			const { width, height } = bgPage.getSize();
			bgPage.drawPage(embeddedPage, {
				x: 0,
				y: 0,
				width,
				height,
			});
		}

		// NOTE: must be `return await` — a bare `return bgDoc.save()` lets a
		// rejection escape this try/catch (the promise is returned before it
		// settles), which is what previously failed entire documents.
		return await bgDoc.save();
	} catch {
		// Fall back to the original background so the PDF's own page content is
		// preserved; the blank annotation overlay would otherwise be lost.
		return backgroundPdf;
	}
}

// True when the first page of the annotation document carries a /Contents
// stream, i.e. something was actually drawn on it. Blank overlays have none and
// cannot be embedded by pdf-lib.
function annotationPageHasContents(annotDoc: PDFDocument): boolean {
	try {
		const node = annotDoc.getPage(0).node;
		return node.normalizedEntries().Contents != null;
	} catch {
		return false;
	}
}
