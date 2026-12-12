// Re-run the number check on saved results, without calling the AI
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const { chromium } = createRequire(import.meta.url)('playwright');
const b = await chromium.launch(); const p = await b.newPage();
await p.goto('http://localhost:8765/index.html');
for (const t of process.argv.slice(2)) {
  const vi = readFileSync(`out/${t}.vi.html`, 'utf8'), en = readFileSync(`out/${t}.en.html`, 'utf8');
  console.log(t, JSON.stringify(await p.evaluate(([vi, en]) => window.__app.numberCheck(window.__app.textOf(vi), window.__app.textOf(en)), [vi, en])));
}
await b.close();
