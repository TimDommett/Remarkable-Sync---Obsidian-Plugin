/**
 * Typed-text layout matching reMarkable's own PDF export.
 *
 * reMarkable lays typed text out like a Qt text document: paragraphs stacked
 * from the text block's top-left corner, each with a style that fixes its font,
 * size, line pitch, the gap above it and (for lists) an indent and a marker.
 * The numbers below were measured from PDFs exported by the reMarkable desktop
 * app (reference_sheets/Text.pdf plus real notebooks), where every line's
 * baseline and left edge can be read exactly. All values are in reMarkable
 * screen pixels (227 per inch), the unit of .rm coordinates.
 *
 * reMarkable's own fonts (reMarkable Sans and reMarkable Serif) are proprietary,
 * so text is drawn with the PDF standard fonts Helvetica and Times instead.
 * Each substitute is stretched horizontally so its average width matches the
 * reMarkable font it stands in for: lines then break in nearly the same places
 * and every line keeps reMarkable's exact baseline and left edge.
 *
 * Strokes drawn next to typed text are anchored to a character of it; such a
 * stroke's Y offset is measured from the baseline of the line holding that
 * character, so `anchorBaseline` is what keeps drawings attached to the text.
 */

import { StandardFontEmbedder, StandardFonts } from "pdf-lib";
import type { TextBlock } from "./rm-parser";

// --- Paragraph styles (the format codes stored in the .rm text block) ---

export const STYLE_BASIC = 0;
export const STYLE_PLAIN = 1;
export const STYLE_HEADING = 2;
export const STYLE_BOLD = 3; // "Subheading" in reMarkable's menu
export const STYLE_BULLET = 4;
export const STYLE_BULLET2 = 5;
export const STYLE_CHECKBOX = 6;
export const STYLE_CHECKBOX_CHECKED = 7;
export const STYLE_NUMBERED = 10;

export type FontFamily = "sans" | "serif";
export type FontWeight = "regular" | "medium" | "bold";

export interface FontFace {
	family: FontFamily;
	weight: FontWeight;
	italic: boolean;
	size: number; // px
}

export type MarkerKind = "bullet" | "checkbox" | "checkbox-checked" | "number";

interface ParagraphStyleSpec {
	family: FontFamily;
	weight: FontWeight;
	size: number; // font size, px
	linePitch: number; // baseline-to-baseline distance of wrapped lines, px
	spaceBefore: number; // gap above the paragraph (not applied to the first), px
	indent: number; // text indent from the block's content edge, px
	marker?: MarkerKind;
}

const BODY: ParagraphStyleSpec = { family: "sans", weight: "regular", size: 32, linePitch: 45.546875, spaceBefore: 24, indent: 0 };
const LIST_INDENT = 48;

const PARAGRAPH_STYLES: Record<number, ParagraphStyleSpec> = {
	[STYLE_BASIC]: BODY,
	[STYLE_PLAIN]: BODY,
	[STYLE_HEADING]: { family: "serif", weight: "regular", size: 64, linePitch: 76, spaceBefore: 88, indent: 0 },
	[STYLE_BOLD]: { family: "sans", weight: "medium", size: 36, linePitch: 43, spaceBefore: 40, indent: 0 },
	[STYLE_BULLET]: { ...BODY, indent: LIST_INDENT, marker: "bullet" },
	[STYLE_BULLET2]: { ...BODY, indent: 2 * LIST_INDENT, marker: "bullet" },
	[STYLE_CHECKBOX]: { ...BODY, indent: LIST_INDENT, marker: "checkbox" },
	[STYLE_CHECKBOX_CHECKED]: { ...BODY, indent: LIST_INDENT, marker: "checkbox-checked" },
	[STYLE_NUMBERED]: { ...BODY, indent: LIST_INDENT, marker: "number" },
};

export function paragraphStyleSpec(style: number): ParagraphStyleSpec {
	return PARAGRAPH_STYLES[style] ?? BODY;
}

// reMarkable's fonts share these vertical metrics (hhea ascender 925 and
// descender 255 per 1000 units), which place the baseline within a line.
const ASCENT = 0.925;
const DESCENT = 0.255;

// The text frame keeps a 4px margin inside the block on every side (Qt's
// default document margin), so text starts 4px right of and below (posX, posY).
export const TEXT_FRAME_MARGIN = 4;

// List markers, relative to the paragraph's unindented left edge and baseline.
export const BULLET_CENTER_X = 25.808;
export const BULLET_CENTER_DY = -10.617; // above the baseline
export const BULLET_RADIUS = 3.936;
export const CHECKBOX_LEFT = 4;
export const CHECKBOX_TOP_DY = -27.59375;
export const NUMBER_LEFT = 13;

// --- Substitute fonts ---

interface StandardFace {
	font: StandardFonts;
	// reMarkable font width ÷ standard font width over typical English text.
	widthScale: number;
}

export function standardFaceFor(face: FontFace): StandardFace {
	const bold = face.weight !== "regular";
	if (face.family === "serif") {
		if (bold && face.italic) return { font: StandardFonts.TimesRomanBoldItalic, widthScale: 1.06 };
		if (bold) return { font: StandardFonts.TimesRomanBold, widthScale: 1.07 };
		if (face.italic) return { font: StandardFonts.TimesRomanItalic, widthScale: 1.015 };
		return { font: StandardFonts.TimesRoman, widthScale: 1.086 };
	}
	// An italic subheading comes out in reMarkable Sans Regular Italic.
	if (face.italic && face.weight === "bold") return { font: StandardFonts.HelveticaBoldOblique, widthScale: 0.983 };
	if (face.italic) return { font: StandardFonts.HelveticaOblique, widthScale: 1.02 };
	if (face.weight === "bold") return { font: StandardFonts.HelveticaBold, widthScale: 0.978 };
	if (face.weight === "medium") return { font: StandardFonts.HelveticaBold, widthScale: 0.962 };
	return { font: StandardFonts.Helvetica, widthScale: 1.014 };
}

const embedders = new Map<StandardFonts, StandardFontEmbedder>();
const glyphWidths = new Map<string, number>();

// pdf-lib's StandardFonts and the embedder's FontNames are the same strings.
type EmbedderFontName = Parameters<typeof StandardFontEmbedder.for>[0];

function embedderFor(font: StandardFonts): StandardFontEmbedder {
	let e = embedders.get(font);
	if (!e) {
		e = StandardFontEmbedder.for(font as unknown as EmbedderFontName);
		embedders.set(font, e);
	}
	return e;
}

/** True when the standard font can draw this character (WinAnsi encoding). */
export function canDraw(font: StandardFonts, ch: string): boolean {
	const cp = ch.codePointAt(0);
	return cp !== undefined && cp >= 0x20 && embedderFor(font).encoding.canEncodeUnicodeCodePoint(cp);
}

/** Width of one character in px, as it will be drawn (unkerned, horizontally scaled). */
function charWidth(face: FontFace, ch: string): number {
	const std = standardFaceFor(face);
	const key = `${std.font}\u0000${ch}`;
	let w1000 = glyphWidths.get(key);
	if (w1000 === undefined) {
		w1000 = canDraw(std.font, ch) ? embedderFor(std.font).widthOfTextAtSize(ch, 1000) : 0;
		glyphWidths.set(key, w1000);
	}
	return (w1000 / 1000) * face.size * std.widthScale;
}

// --- Layout output ---

export interface LaidOutRun {
	text: string;
	face: FontFace;
	x: number; // px from the page's left edge
	width: number; // px
}

export interface LaidOutLine {
	paragraph: number;
	style: number;
	top: number; // px from the page top
	baseline: number; // px from the page top
	start: number; // char offset of the first character on the line
	end: number; // char offset just past the line (including its break)
	runs: LaidOutRun[];
}

export interface ListMarker {
	kind: MarkerKind;
	x: number; // the paragraph's unindented left edge, px
	baseline: number;
	label?: string; // for numbered items, e.g. "3."
	face: FontFace;
}

export interface TextLayout {
	lines: LaidOutLine[];
	markers: ListMarker[];
	/**
	 * Lowest point of the visible text (baseline + descent of the last line that
	 * draws something), px from the page top; 0 when nothing is drawn.
	 */
	bottom: number;
	/** Baseline of the last line that draws something, if any. */
	lastTextBaseline: number | undefined;
	/** Baseline of the line holding the character at `charOffset`, if any. */
	anchorBaseline(charOffset: number): number | undefined;
}

// --- Inline formatting ---

interface CharStyle {
	bold: boolean;
	italic: boolean;
}

function charStyleLookup(tb: TextBlock): (offset: number) => CharStyle {
	const runs = tb.formatRuns ?? [];
	if (runs.length === 0) return () => ({ bold: false, italic: false });
	return (offset: number) => {
		for (const r of runs) {
			if (offset >= r.start && offset < r.end) return { bold: r.bold, italic: r.italic };
		}
		return { bold: false, italic: false };
	};
}

function faceFor(spec: ParagraphStyleSpec, cs: CharStyle): FontFace {
	return {
		family: spec.family,
		weight: cs.bold ? "bold" : spec.weight,
		italic: cs.italic,
		size: spec.size,
	};
}

function sameFace(a: FontFace, b: FontFace): boolean {
	return a.family === b.family && a.weight === b.weight && a.italic === b.italic && a.size === b.size;
}

// --- Line breaking ---

// Break opportunities: after a run of spaces, and after a hyphen joining two
// letters. A word longer than the line is broken wherever it overflows, as
// Qt's WrapAtWordBoundaryOrAnywhere does.
function isBreakAfter(text: string, i: number, end: number): boolean {
	const c = text[i];
	const next = i + 1 < end ? text[i + 1] : "";
	if (c === " " || c === "\t") return next !== " " && next !== "\t";
	if (c === "-") return /\p{L}/u.test(text[i - 1] ?? "") && /\p{L}/u.test(next);
	return false;
}

interface Segment {
	start: number;
	end: number;
}

function wrapHardLine(
	text: string,
	start: number,
	end: number,
	width: (i: number) => number,
	available: number
): Segment[] {
	const lines: Segment[] = [];
	let lineStart = start;
	let lineWidth = 0; // includes spaces; trailing ones are allowed to overflow
	let lastBreak = -1; // index just past the last break opportunity on this line
	let widthAtBreak = 0;

	for (let i = start; i < end; i++) {
		const w = width(i);
		const ch = text[i];
		const isSpace = ch === " " || ch === "\t";
		// Break at the last opportunity; if what's left is still too long (a word
		// longer than the line), break again right before this character.
		while (!isSpace && lineWidth + w > available && i > lineStart) {
			if (lastBreak > lineStart) {
				lines.push({ start: lineStart, end: lastBreak });
				lineStart = lastBreak;
				lineWidth -= widthAtBreak;
			} else {
				lines.push({ start: lineStart, end: i });
				lineStart = i;
				lineWidth = 0;
			}
			lastBreak = -1;
			widthAtBreak = 0;
		}
		lineWidth += w;
		if (isBreakAfter(text, i, end)) {
			lastBreak = i + 1;
			widthAtBreak = lineWidth;
		}
	}
	lines.push({ start: lineStart, end });
	return lines;
}

// --- Layout ---

/**
 * Lay out a text block the way reMarkable's export does.
 *
 * @param tb the parsed text block (posX is relative to the page's centre)
 * @param pageWidthPx the page width in px (1620 on Paper Pro, 1404 on reMarkable 2)
 */
export function layoutTextBlock(tb: TextBlock, pageWidthPx: number): TextLayout {
	const text = tb.text;
	const styleOf = charStyleLookup(tb);
	const contentLeft = tb.posX + pageWidthPx / 2 + TEXT_FRAME_MARGIN;
	const contentWidth = tb.width - 2 * TEXT_FRAME_MARGIN;

	const lines: LaidOutLine[] = [];
	const markers: ListMarker[] = [];
	let y = tb.posY + TEXT_FRAME_MARGIN; // top of the next line
	let paraStart = 0;
	let number = 0;

	const paragraphs = text.split("\n");
	for (let p = 0; p < paragraphs.length; p++) {
		const paraEnd = paraStart + paragraphs[p].length; // index of the '\n' (or text end)
		const style = tb.paragraphStyles.get(paraStart) ?? STYLE_PLAIN;
		const spec = paragraphStyleSpec(style);
		if (p > 0) y += spec.spaceBefore;

		const left = contentLeft + spec.indent;
		const available = contentWidth - spec.indent;
		const faceAt = (i: number) => faceFor(spec, styleOf(i));
		const width = (i: number) => {
			const ch = text[i];
			if (ch === "\u2028" || ch === "\n") return 0;
			return charWidth(faceAt(i), ch === "\t" ? " " : ch);
		};

		// Hard lines: U+2028 (Shift+Enter) breaks a line inside the paragraph.
		const segments: Segment[] = [];
		let hardStart = paraStart;
		for (let i = paraStart; i <= paraEnd; i++) {
			if (i === paraEnd || text[i] === "\u2028") {
				const wrapped = wrapHardLine(text, hardStart, i, width, available);
				// The break character itself belongs to the line it ends.
				wrapped[wrapped.length - 1].end = Math.min(i + 1, text.length);
				segments.push(...wrapped);
				hardStart = i + 1;
			}
		}

		const ascent = ASCENT * spec.size;
		let firstBaseline = 0;
		for (let s = 0; s < segments.length; s++) {
			const seg = segments[s];
			const baseline = y + ascent;
			if (s === 0) firstBaseline = baseline;
			const runs: LaidOutRun[] = [];
			let x = left;
			for (let i = seg.start; i < seg.end; i++) {
				const ch = text[i];
				if (ch === "\n" || ch === "\u2028") continue;
				const face = faceAt(i);
				const w = width(i);
				const drawn = canDraw(standardFaceFor(face).font, ch === "\t" ? " " : ch) ? (ch === "\t" ? " " : ch) : "";
				const last = runs[runs.length - 1];
				if (last && sameFace(last.face, face)) {
					last.text += drawn;
					last.width += w;
				} else {
					runs.push({ text: drawn, face, x, width: w });
				}
				x += w;
			}
			// Spaces at the end of a wrapped line hang past the margin and draw nothing.
			for (let r = runs.length - 1; r >= 0; r--) {
				const trimmed = runs[r].text.replace(/[ \t]+$/, "");
				if (trimmed.length > 0) {
					runs[r].width -= (runs[r].text.length - trimmed.length) * charWidth(runs[r].face, " ");
					runs[r].text = trimmed;
					break;
				}
				runs.pop();
			}
			lines.push({ paragraph: p, style, top: y, baseline, start: seg.start, end: seg.end, runs });
			y += spec.linePitch;
		}

		if (spec.marker) {
			number = spec.marker === "number" ? number + 1 : 0;
			markers.push({
				kind: spec.marker,
				x: contentLeft + spec.indent - LIST_INDENT,
				baseline: firstBaseline,
				label: spec.marker === "number" ? `${number}.` : undefined,
				face: faceFor(spec, { bold: false, italic: false }),
			});
		} else {
			number = 0;
		}

		paraStart = paraEnd + 1;
	}

	// Empty paragraphs push text down but draw nothing, so they don't count.
	let bottom = 0;
	let lastTextBaseline: number | undefined;
	for (const line of lines) {
		const visible = line.runs.some((r) => r.text.trim().length > 0) || markers.some((m) => m.baseline === line.baseline);
		if (visible) {
			bottom = Math.max(bottom, line.baseline + DESCENT * paragraphStyleSpec(line.style).size);
			lastTextBaseline = line.baseline;
		}
	}

	return {
		lines,
		markers,
		bottom,
		lastTextBaseline,
		anchorBaseline(charOffset: number): number | undefined {
			for (const line of lines) {
				if (charOffset >= line.start && charOffset < line.end) return line.baseline;
			}
			return undefined;
		},
	};
}
