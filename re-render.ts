/**
 * Re-renders every reference sheet with the plugin's own converter (page
 * order, templates and page sizes exactly as a sync would produce them).
 * Usage: npx tsx re-render.ts
 */
import fs from 'fs';
import path from 'path';
import { convertDocument } from './src/document-converter';

const REF_DIR = 'reference_sheets';
const OUTPUT_DIR = 'reMarkable/RefrenceSheets';

async function main() {
	if (!fs.existsSync(OUTPUT_DIR)) {
		fs.mkdirSync(OUTPUT_DIR, { recursive: true });
	}

	const dirs = fs.readdirSync(REF_DIR, { withFileTypes: true })
		.filter(d => d.isDirectory())
		.map(d => d.name)
		.sort();

	for (const name of dirs) {
		const dir = path.join(REF_DIR, name);
		const fileNames = fs.readdirSync(dir);
		const content = fileNames.find(f => f.endsWith('.content'));
		if (!content || !fileNames.some(f => f.endsWith('.rm'))) {
			console.log(`  [SKIP] ${name} — no .content or .rm files`);
			continue;
		}

		// Lay the files out the way a downloaded archive is: <id>.content,
		// <id>.metadata and <id>/<page>.rm.
		const docId = content.replace(/\.content$/, '');
		const files = new Map<string, Uint8Array>();
		for (const f of fileNames) {
			const data = new Uint8Array(fs.readFileSync(path.join(dir, f)));
			files.set(f.endsWith('.rm') ? `${docId}/${f}` : f, data);
		}

		try {
			const pdfBytes = await convertDocument(docId, files);
			const outPath = path.join(OUTPUT_DIR, `${name}.pdf`);
			fs.writeFileSync(outPath, pdfBytes);
			console.log(`  [OK] ${name}`);
		} catch (e: any) {
			console.log(`  [ERR] ${name}: ${e.message}`);
		}
	}
}

main();
