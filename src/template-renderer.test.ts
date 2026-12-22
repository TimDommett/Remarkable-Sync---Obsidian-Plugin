/**
 * Tests for page templates (notebook backgrounds).
 *
 * Expected positions were read from reMarkable's own exports in
 * reference_sheets/ (Lined.pdf, Grid medium.pdf, Checklist.pdf), which draw
 * every rule as a 0.5px grey line at an exact screen-px position. Before this,
 * templated pages came out blank.
 *
 * Run: npx tsx --test src/template-renderer.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { hasTemplate, templateDrawing, templateFitsPaper } from "./template-renderer";
import { DocumentConverter } from "./document-converter";

const W = 1620;
const H = 2160;

function near(actual: number, expected: number, what: string): void {
	assert.ok(Math.abs(actual - expected) < 1e-6, `${what}: expected ${expected}, got ${actual}`);
}

test("P Lines medium: 26 rules from 177.8px, 78.7px apart (Lined.pdf)", () => {
	const { rules } = templateDrawing("P Lines medium", W, H, H);
	assert.equal(rules.length, 26);
	near(rules[0].y0, 177.8, "first rule");
	near(rules[25].y0, 2145.3, "last rule");
	for (const r of rules) {
		assert.equal(r.y0, r.y1, "rules are horizontal");
		assert.ok(r.x0 <= 0 && r.x1 >= W, "rules span the page");
	}
});

test("P Grid medium: 78.3px grid through x = -270 (Grid medium.pdf)", () => {
	const { rules } = templateDrawing("P Grid medium", W, H, H);
	const horizontal = rules.filter((r) => r.y0 === r.y1).map((r) => r.y0);
	const vertical = rules.filter((r) => r.x0 === r.x1).map((r) => r.x0);
	assert.equal(horizontal.length, 28);
	near(horizontal[0], 0, "first row");
	near(horizontal[27], 2114.1, "last row");
	// The export's first column on the page is at 43.2, the last at 1609.2.
	assert.equal(vertical.length, 21);
	near(vertical[0], 43.2, "first column");
	near(vertical[20], 1609.2, "last column");
});

test("P Checklist: Deadline field, rule, and a 55px box every 97.4px (Checklist.pdf)", () => {
	const { rules, boxes, labels } = templateDrawing("P Checklist", W, H, H);
	assert.deepEqual(labels, [{ text: "Deadline", x: 1332, baseline: 152, size: 24 }]);
	near(rules[0].y0, 192, "rule under the header");
	assert.equal(boxes.length, 20);
	near(boxes[0].x0, 50, "box left");
	near(boxes[0].x1, 105, "box right");
	near(boxes[0].y0, 270, "first box top");
	near(boxes[1].y0 - boxes[0].y0, 97.4, "row pitch");
	// Each item's rule runs from x 175 along the bottom of its box.
	near(rules[1].x0, 175, "item rule start");
	near(rules[1].y0, 325, "item rule y");
});

test("long pages keep repeating the template", () => {
	const { rules } = templateDrawing("P Lines medium", W, H, 3000);
	const last = rules[rules.length - 1].y0;
	assert.ok(last > H && last < 3000, `last rule at ${last}`);
});

test("blank and unknown templates draw nothing", () => {
	for (const name of ["Blank", "P Blank", "Some custom template", null, undefined]) {
		assert.equal(hasTemplate(name), false, String(name));
		const d = templateDrawing(name, W, H, H);
		assert.equal(d.rules.length + d.boxes.length + d.labels.length, 0, String(name));
	}
	assert.equal(hasTemplate("P Grid small"), true);
});

test("the converter reads each page's template from the .content", async () => {
	const dir = path.resolve(__dirname, "..", "reference_sheets", "Grid medium");
	const files = new Map<string, Uint8Array>();
	for (const f of fs.readdirSync(dir)) files.set(f, new Uint8Array(fs.readFileSync(path.join(dir, f))));
	const content = await new DocumentConverter("grid", files).parse();
	assert.equal(content.pages[0].template, "P Grid medium");
});

test("templates are drawn on Paper Pro paper only", () => {
	assert.equal(templateFitsPaper(W, H), true);
	assert.equal(templateFitsPaper(1404, 1872), false, "reMarkable 1 and 2 paper keeps a blank page");
	assert.equal(templateFitsPaper(954, 1696), false, "Paper Pro Move paper keeps a blank page");
});

test("a corrupt page height can't make a template run away", () => {
	for (const name of ["P Lines medium", "P Lines small", "P Grid small", "P Grid large", "P Checklist"]) {
		for (const height of [Infinity, -Infinity, NaN, 1e30, Number.MAX_VALUE]) {
			const drawing = templateDrawing(name, W, H, height);
			const count = drawing.rules.length + drawing.boxes.length;
			assert.ok(count < 30_000, `${name} at height ${height}: ${count} shapes`);
			for (const r of drawing.rules) assert.ok(Number.isFinite(r.y0) && Number.isFinite(r.y1), `${name}: finite rules`);
		}
	}
	assert.equal(templateDrawing("P Lines medium", W, Infinity, H).rules.length, 0, "no paper height, no template");
});
