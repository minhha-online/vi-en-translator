// Usage: node test/run.mjs <sample file> [model]   (page must be served at localhost:8765)
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { basename } from 'node:path';
const { chromium } = createRequire(import.meta.url)('playwright');
const file = process.argv[2], model = process.argv[3] || 'gemini-flash-latest', prov = process.argv[4] || 'gemini';
const tag = basename(file).replace(/\.[^.]+$/, '') + (prov === 'gemini' ? '' : '.' + prov);
const browser = await chromium.launch({ proxy: { server: process.env.HTTPS_PROXY, bypass: 'localhost,127.0.0.1' } });
const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
page.on('pageerror', e => console.log('pageerror:', e.message));
await page.goto('http://localhost:8765/index.html');
await page.evaluate(([m, p]) => { localStorage.setItem('apiKey', 'proxy-injected'); localStorage.setItem('orKey', 'proxy-injected'); localStorage.setItem('provider', p); localStorage.setItem('model', m); }, [model, prov]);
await page.reload();
await page.setInputFiles('#file', file);
await page.waitForFunction(() => !document.querySelector('#go').disabled || document.body.dataset.phase === 'error', null, { timeout: 120000 });
await page.screenshot({ path: `out/${tag}.0-picked.png` });
const t0 = Date.now();
const waitPhase = () => page.waitForFunction(() => ['questions', 'checks', 'done', 'error'].includes(document.body.dataset.phase), null, { timeout: 900000 }).then(() => page.evaluate(() => document.body.dataset.phase));
await page.evaluate(() => document.body.dataset.phase === 'idle' || document.querySelector('#go').click());
let phase = await waitPhase(); const report = { file, steps: [] };
if (phase === 'questions') {
  report.questions = await page.evaluate(() => [...document.querySelectorAll('#q-list li')].map(li => ({ q: li.querySelector('.q-text').textContent, vi: li.querySelector('textarea').value })));
  await page.screenshot({ path: `out/${tag}.1-questions.png`, fullPage: true });
  await page.click('#continue'); phase = await waitPhase();
}
if (phase === 'checks') {
  report.checks = await page.evaluate(() => ({ nums: [...document.querySelectorAll('#num-list li')].map(l => l.textContent), todo: [...document.querySelectorAll('#todo-list li')].map(l => l.textContent) }));
  await page.screenshot({ path: `out/${tag}.2-checks.png`, fullPage: true });
  await page.click('#make-pdf'); phase = await waitPhase();
}
report.phase = phase; report.secs = Math.round((Date.now() - t0) / 1000);
report.status = await page.textContent('#status');
report.fixed = await page.evaluate(() => [...document.querySelectorAll('#fixed-list li')].map(l => l.textContent));
report.log = await page.evaluate(() => window.__app.state.log);
writeFileSync(`out/${tag}.vi.html`, await page.innerHTML('#vi-preview'));
writeFileSync(`out/${tag}.en.html`, await page.innerHTML('#preview'));
if (phase === 'done') {
  const b64 = await page.evaluate(async () => { const b = await (await fetch(document.querySelector('#download').href)).arrayBuffer(); let s = ''; const u = new Uint8Array(b); for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768)); return btoa(s); });
  writeFileSync(`out/${tag}_VI-EN.pdf`, Buffer.from(b64, 'base64'));
}
writeFileSync(`out/${tag}.report.json`, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ tag, phase, secs: report.secs, status: report.status, q: report.questions?.length || 0, checks: report.checks, fixed: report.fixed }, null, 1));
await browser.close();
