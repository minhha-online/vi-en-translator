// Builds dist/index.html: one self-contained file (libraries + fonts inlined).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
const r = p => readFileSync(new URL(p, import.meta.url));
const t = p => r(p).toString('utf8');
const safe = js => js.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
const b64 = p => r(p).toString('base64');

const libs = [
  `<script>${safe(t('node_modules/pdf-lib/dist/pdf-lib.min.js'))}</script>`,
  `<script>${safe(t('node_modules/pdfmake/build/pdfmake.min.js'))}</script>`,
  `<script>${safe(t('node_modules/html-to-pdfmake/browser.js'))}</script>`,
  `<script>${safe(t('node_modules/jszip/dist/jszip.min.js'))}</script>`,
  `<script>${safe(t('node_modules/docx-preview/dist/docx-preview.min.js'))}</script>`,
  `<script>${safe(t('node_modules/html2canvas/dist/html2canvas.min.js'))}</script>`,
  `<script type="text/plain" id="lib-pdfjs">${b64('node_modules/pdfjs-dist/build/pdf.min.mjs')}</script>`,
  `<script type="text/plain" id="lib-pdfjs-worker">${b64('node_modules/pdfjs-dist/build/pdf.worker.min.mjs')}</script>`,
  ...[['r', 'Regular'], ['b', 'Bold'], ['i', 'Italic'], ['bi', 'BoldItalic']]
    .map(([id, s]) => `<script type="text/plain" id="font-${id}">${b64(`fonts/Serif-${s}.ttf`)}</script>`)
].join('\n');

const html = t('src/template.html')
  .replace('<!--LIBS-->', () => libs)
  .replace('/*PROMPT*/', () => safe(t('src/prompt.js')))
  .replace('/*GLOSSARY*/', () => safe(t('src/glossary.js')))
  .replace('/*APP*/', () => safe(t('src/app.js')));

mkdirSync(new URL('dist/', import.meta.url), { recursive: true });
writeFileSync(new URL('dist/index.html', import.meta.url), html);
console.log('dist/index.html', (html.length / 1e6).toFixed(2), 'MB');
