{
window.__app = {};
const $ = s => document.querySelector(s);
const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} }
};
const MAX_SIDE = 2000;           // pixels of the long side of each page image sent to the AI
const A4 = [595.28, 841.89];

// phase: idle | working | questions | checks | done | error  (also used by automated tests)
const state = { pages: [], source: null, baseName: 'document', questions: [], viHtml: '', pdfUrl: null, phase: 'idle', log: [] };

// ---------- small helpers ----------
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function status(msg, kind = '') { const el = $('#status'); el.textContent = msg; el.className = 'status ' + kind; el.hidden = !msg; }
function show(id, on = true) { $(id).hidden = !on; }
function b64ToBytes(b64) { const s = atob(b64); const a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); return a; }
const sleep = ms => new Promise(r => setTimeout(r, ms));
// plain text of HTML with line breaks between blocks (so words of different lines don't stick together)
function textOf(html) {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  for (const el of doc.body.querySelectorAll('p,h1,h2,h3,li,td,th,tr,div,br')) el.after(doc.createTextNode('\n'));
  return doc.body.textContent;
}
const parse = html => new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
function setPhase(p) { state.phase = p; document.body.dataset.phase = p; }

// ---------- text rules done by code, not AI ----------
function stripDiacritics(s) {
  return s.replace(/đ/g, 'd').replace(/Đ/g, 'D').normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC');
}
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function convertDates(s) {
  return s.replace(/(?<!\d)(\d{1,2})[\/.\-](\d{1,2})[\/.\-]((?:19|20)\d{2})(?!\d)/g, (m, d, mo, y) => {
    d = +d; mo = +mo;
    if (d < 1 || d > 31 || mo < 1 || mo > 12) return m;
    return `${d} ${MONTHS[mo - 1]} ${y}`;
  });
}
function cleanText(s) { return convertDates(stripDiacritics(s)); }

// Every number in the Vietnamese must appear in the English (and no new ones). Returns a list of problems.
function numberCheck(viText, enText) {
  viText = viText.replace(/ngày\s+(\d{1,2})\s+tháng\s+(\d{1,2})\s+năm\s+(\d{4})/gi, (m, d, mo, y) => `${+d} ${MONTHS[+mo - 1] || mo} ${y}`)
    .replace(/tháng\s+(\d{1,2})\s+năm\s+(\d{4})/gi, (m, mo, y) => `${MONTHS[+mo - 1] || mo} ${y}`);
  viText = convertDates(viText);
  const groups = t => {
    const m = new Map();
    for (const g of t.match(/\d+/g) || []) { const k = g.replace(/^0+(?=\d)/, ''); m.set(k, (m.get(k) || 0) + 1); }
    return m;
  };
  const vi = groups(viText), en = groups(enText), out = [];
  const ctx = (t, k) => { const i = t.search(new RegExp(`(^|\\D)0*${k}(\\D|$)`)); return i < 0 ? '' : t.slice(Math.max(0, i - 40), i + k.length + 40).replace(/\s+/g, ' ').trim(); };
  for (const [k, n] of vi) if ((en.get(k) || 0) < n) out.push({ kind: 'missing', num: k, ctx: ctx(viText, k) });
  for (const [k, n] of en) if ((vi.get(k) || 0) < n) out.push({ kind: 'extra', num: k, ctx: ctx(enText, k) });
  return out;
}

// ---------- glossary ----------
function glossaryText() {
  const mine = store.get('myTerms', '').trim();
  return (mine ? 'USER TERMS (highest priority):\n' + mine + '\n\n' : '') + 'GLOSSARY:\n' + DEFAULT_GLOSSARY.trim();
}

// ---------- loading input files ----------
let pdfjsLib = null;
async function getPdfjs() {
  if (pdfjsLib) return pdfjsLib;
  const url = id => URL.createObjectURL(new Blob([b64ToBytes($(id).textContent.trim())], { type: 'text/javascript' }));
  pdfjsLib = await import(url('#lib-pdfjs'));
  pdfjsLib.GlobalWorkerOptions.workerSrc = url('#lib-pdfjs-worker');
  return pdfjsLib;
}

function canvasToPage(canvas, text = null) {
  return { canvas, w: canvas.width, h: canvas.height, dataUrl: canvas.toDataURL('image/jpeg', 0.88), text };
}

async function loadPdf(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const lib = await getPdfjs();
  const doc = await lib.getDocument({ data: bytes.slice() }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    status(`Reading page ${i} of ${doc.numPages}…`);
    const page = await doc.getPage(i);
    const v1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: MAX_SIDE / Math.max(v1.width, v1.height) });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    // text stored in the PDF (empty for scans) helps the AI copy every character exactly
    let text = '';
    try { text = (await page.getTextContent()).items.map(it => it.str + (it.hasEOL ? '\n' : ' ')).join('').replace(/[ \t]+/g, ' ').trim(); } catch {}
    pages.push(canvasToPage(c, text.length > 40 ? text : null));
  }
  return { pages, source: { kind: 'pdf', bytes } };
}

async function loadImage(file) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  return canvasToPage(c);
}

// Word files: draw each page in the browser, keep the exact text for the AI
let fontFaceAdded = false;
function addWordFonts() {
  if (fontFaceAdded) return; fontFaceAdded = true;
  const src = id => `url(data:font/ttf;base64,${$(id).textContent.trim()})`;
  const css = ['Times New Roman', 'Times', 'VNI-Times', '.VnTime'].map(f => `
    @font-face{font-family:"${f}";src:${src('#font-r')};font-weight:400;font-style:normal}
    @font-face{font-family:"${f}";src:${src('#font-b')};font-weight:700;font-style:normal}
    @font-face{font-family:"${f}";src:${src('#font-i')};font-weight:400;font-style:italic}
    @font-face{font-family:"${f}";src:${src('#font-bi')};font-weight:700;font-style:italic}`).join('');
  const st = document.createElement('style'); st.textContent = css; document.head.append(st);
}

async function loadDocx(file) {
  addWordFonts();
  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;left:-30000px;top:0;background:#fff;color:#000';
  const noFrame = document.createElement('style');
  noFrame.textContent = '.docx-host section{box-shadow:none!important;margin:0!important;border:0!important}';
  host.className = 'docx-host'; host.append(noFrame);
  document.body.append(host);
  try {
    const box = document.createElement('div'); host.append(box);
    await docx.renderAsync(await file.arrayBuffer(), box, null, {
      inWrapper: false, breakPages: true, ignoreLastRenderedPageBreak: false, renderHeaders: true, renderFooters: true,
      renderFootnotes: true, useBase64URL: true, experimental: true, ignoreWidth: false, ignoreHeight: false
    });
    await document.fonts.ready;
    const sections = [...box.querySelectorAll('section')].filter(s => s.offsetHeight > 20);
    if (!sections.length) throw new Error('This Word file looks empty.');
    const pages = [];
    for (const [i, s] of sections.entries()) {
      status(`Drawing Word page ${i + 1} of ${sections.length}…`);
      const full = await html2canvas(s, { scale: 2, backgroundColor: '#fff', logging: false, useCORS: true });
      // a section longer than one A4 page is cut into A4-sized pieces
      const pageH = Math.round(full.width * A4[1] / A4[0]);
      const n = Math.max(1, Math.ceil((full.height - 8) / pageH));
      for (let k = 0; k < n; k++) {
        const h = Math.min(pageH, full.height - k * pageH);
        const c = document.createElement('canvas');
        c.width = full.width; c.height = n > 1 ? pageH : h;
        const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(full, 0, k * pageH, full.width, h, 0, 0, full.width, h);
        const scale = Math.min(1, MAX_SIDE / Math.max(c.width, c.height));
        let out = c;
        if (scale < 1) { out = document.createElement('canvas'); out.width = Math.round(c.width * scale); out.height = Math.round(c.height * scale); out.getContext('2d').drawImage(c, 0, 0, out.width, out.height); }
        pages.push(canvasToPage(out, k === 0 ? s.innerText.trim() + (n > 1 ? `\n(This text continues over the next ${n - 1} page image(s).)` : '') : null));
      }
    }
    return { pages, source: { kind: 'images' } };
  } finally { host.remove(); }
}

async function loadFiles(files) {
  files = [...files];
  if (!files.length) return;
  const isPdf = f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
  const isImg = f => f.type.startsWith('image/') || /\.(jpe?g|png|webp)$/i.test(f.name);
  const isDocx = f => /\.docx$/i.test(f.name);
  if (files.some(f => /\.doc$/i.test(f.name))) throw new Error('Old .doc Word files are not supported. Open it in Word and save as .docx or PDF, then choose that file.');
  const single = files.filter(f => isPdf(f) || isDocx(f));
  const imgs = files.filter(isImg);
  if (single.length > 1 || (single.length && imgs.length)) throw new Error('Choose one PDF or Word file, or several photos of the same document.');
  if (!single.length && !imgs.length) throw new Error('This file type is not supported. Use PDF, Word (.docx) or photos (JPG, PNG).');
  state.baseName = files[0].name.replace(/\.[^.]+$/, '') || 'document';
  if (single.length) Object.assign(state, isPdf(single[0]) ? await loadPdf(single[0]) : await loadDocx(single[0]));
  else {
    imgs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const pages = [];
    for (const [i, f] of imgs.entries()) { status(`Reading photo ${i + 1} of ${imgs.length}…`); pages.push(await loadImage(f)); }
    state.pages = pages; state.source = { kind: 'images' };
  }
  renderThumbs();
  status('');
}

function renderThumbs() {
  const box = $('#thumbs');
  box.innerHTML = '';
  state.pages.forEach((p, i) => {
    const fig = document.createElement('figure');
    const img = new Image(); img.src = p.dataUrl; img.alt = `Page ${i + 1}`;
    const cap = document.createElement('figcaption'); cap.textContent = `Page ${i + 1}`;
    fig.append(img, cap); box.append(fig);
  });
  $('#file-name').textContent = `${state.baseName} — ${state.pages.length} page${state.pages.length > 1 ? 's' : ''}`;
  show('#picked'); $('#go').disabled = false;
}

// ---------- AI calls ----------
const END_RE = /<div class=["']?end["']?>\s*<\/div>\s*$/i;

// ---------- AI providers ----------
// Both Google Gemini and OpenRouter speak the same "chat completions" format; Settings chooses which one is used.
const PROVIDERS = {
  gemini: { name: 'Gemini', base: 'https://generativelanguage.googleapis.com/v1beta/openai/', keyName: 'apiKey' },
  openrouter: { name: 'OpenRouter', base: 'https://openrouter.ai/api/v1/', keyName: 'orKey' }
};
const providerId = () => (store.get('provider', 'gemini') === 'openrouter' ? 'openrouter' : 'gemini');
const providerKey = id => store.get(PROVIDERS[id].keyName, '').trim();

// Gemini: free Flash models, newest first. The model list is read once per visit, so new models are used
// automatically and retired ones are skipped. Each model has its own free daily limit.
let geminiChain = null;
async function getGeminiChain(key) {
  if (geminiChain) return geminiChain;
  const chosen = store.get('model', 'gemini-flash-latest').trim() || 'gemini-flash-latest';
  let found = [];
  try {
    const r = await fetch(PROVIDERS.gemini.base + 'models', { headers: { Authorization: 'Bearer ' + key } });
    if (r.ok) found = ((await r.json()).data || []).map(m => String(m.id).replace(/^models\//, ''));
  } catch {}
  const ver = id => parseFloat((id.match(/^gemini-(\d+(?:\.\d+)?)-flash$/) || [])[1] || 0);
  const flash = found.filter(id => ver(id) > 0).sort((a, b) => ver(b) - ver(a));
  const lite = found.includes('gemini-flash-lite-latest') || !found.length ? ['gemini-flash-lite-latest'] : [];
  geminiChain = [...new Set([chosen, 'gemini-flash-latest', ...(found.length ? flash : ['gemini-3.8-flash', 'gemini-3.5-flash']), ...lite])]
    .map(id => ({ id, structured: true, reasoning: 'effort' }));
  return geminiChain;
}

// OpenRouter: FREE models only, ranked by how well they read Vietnamese scans in our tests.
// Reading (step 1) needs a model that accepts images.
let orModels = null;
const OR_RANK = [/muse-ember/, /gemma-4-31b/, /gemma/, /nemotron.*ultra/, /nemotron.*super/, /nemotron/, /qwen/, /llama/, /mistral/, /deepseek/];
async function getOpenRouterChain(vision) {
  if (!orModels) {
    let list = [];
    try { const r = await fetch(PROVIDERS.openrouter.base + 'models'); if (r.ok) list = (await r.json()).data || []; } catch {}
    orModels = list.filter(m => {
      const p = m.pricing || {};
      const free = String(m.id).endsWith(':free') || (+p.prompt === 0 && +p.completion === 0 && +(p.request || 0) === 0);
      return free && !/lyria|toolcall|embed|tts|audio|1\.7b|\b[1-4]b\b/i.test(m.id) && (m.context_length || 0) >= 32000 && m.id !== 'openrouter/free';
    }).map(m => {
      const sp = m.supported_parameters || [];
      return {
        id: m.id, vision: (m.architecture?.input_modalities || []).includes('image'),
        structured: sp.includes('structured_outputs'), jsonMode: sp.includes('response_format'),
        reasoning: sp.includes('reasoning') ? 'openrouter' : null
      };
    });
    const rank = id => { const i = OR_RANK.findIndex(r => r.test(id)); return i < 0 ? 99 : i; };
    orModels.sort((a, b) => rank(a.id) - rank(b.id));
    orModels.push({ id: 'openrouter/free', vision: true, structured: true, reasoning: 'openrouter' });   // OpenRouter's own picker, last
  }
  return orModels.filter(m => !vision || m.vision);
}

// Google resets free daily limits at midnight US Pacific time
const quotaDay = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
function spentToday() {
  try { const o = JSON.parse(store.get('spent', '{}')); return new Set(Object.keys(o).filter(m => o[m] === quotaDay())); } catch { return new Set(); }
}
function markSpent(model) {
  let o = {}; try { o = JSON.parse(store.get('spent', '{}')); } catch {}
  o[model] = quotaDay(); store.set('spent', JSON.stringify(o));
}
const LIMIT_MSG = {
  gemini: 'Today\'s free Gemini limit is used up on all free models. It resets every day at midnight US Pacific time (about 14:00–15:00 Vietnam time). You can switch to OpenRouter in Settings, or add a second free Gemini key from another Google account.',
  openrouter: 'Today\'s free OpenRouter limit is used up. It resets every day at 00:00 UTC (07:00 Vietnam time). You can switch to Gemini in Settings.'
};

// pull the JSON object out of an answer (some free models add text around it)
function extractJson(text) {
  text = (text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(text); } catch {}
  const i = text.indexOf('{'), j = text.lastIndexOf('}');
  if (i >= 0 && j > i) return JSON.parse(text.slice(i, j + 1));
  throw new Error('no JSON in answer');
}

async function askAI({ label, system, content, schema, needsEnd = false, effort = 'medium', vision = false }) {
  const pid = providerId(), P = PROVIDERS[pid], key = providerKey(pid);
  if (!key) { openSettings(); throw new Error(`Add your ${P.name} API key first (Settings, at the bottom of the page).`); }
  let models = pid === 'gemini' ? await getGeminiChain(key) : await getOpenRouterChain(vision);
  if (pid === 'gemini') { const spent = spentToday(); models = models.filter(m => !spent.has(m.id)); }
  if (!models.length) throw new Error(pid === 'gemini' ? LIMIT_MSG.gemini : 'No free OpenRouter model that can do this step is available right now. Try again later or switch to Gemini in Settings.');
  const schemaNote = `\n\nAnswer with ONE JSON object only (no other text), following this JSON schema:\n${JSON.stringify(schema)}`;
  const started = Date.now();
  let note = '';
  const tick = setInterval(() => status(`${label}… ${Math.round((Date.now() - started) / 1000)} s${note}`), 1000);
  let mi = 0, busy = 0, bad = 0, net = 0, sawDaily = false;
  const next = why => { mi++; busy = 0; bad = 0; note = models[mi] ? ` (${why}; switching to ${models[mi].id})` : ''; };
  try {
    while (true) {
      const m = models[mi];
      if (!m) throw new Error(sawDaily ? LIMIT_MSG[pid] : `The free ${P.name} models are busy right now or could not do this step. Please try again in a few minutes${pid === 'gemini' ? ', or switch to OpenRouter in Settings' : ', or switch to Gemini in Settings'}.`);
      const body = { model: m.id, messages: [{ role: 'system', content: system + (m.structured ? '' : schemaNote) }, { role: 'user', content }], temperature: 0.1 };
      if (m.structured) body.response_format = { type: 'json_schema', json_schema: { name: 'result', strict: false, schema } };
      else if (m.jsonMode) body.response_format = { type: 'json_object' };
      if (m.reasoning === 'effort') body.reasoning_effort = effort;
      if (m.reasoning === 'openrouter') body.reasoning = { effort, exclude: true };
      const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key };
      if (pid === 'openrouter') headers['X-Title'] = 'VI-EN document translator';
      let res;
      try { res = await fetch(P.base + 'chat/completions', { method: 'POST', headers, body: JSON.stringify(body) }); }
      catch {
        if (++net < 5) { note = ` (connection problem, retrying ${net + 1}/5)`; await sleep(5000 * net); continue; }
        throw new Error(`Could not reach ${P.name}. Check your internet connection and try again.`);
      }
      if (res.ok) {
        let data;
        try { data = await res.json(); } catch { data = {}; }
        const choice = data.choices?.[0] || {};
        state.log.push({ label, provider: pid, model: data.model || m.id, secs: Math.round((Date.now() - started) / 1000), finish: choice.finish_reason, usage: data.usage });
        try {
          if (data.error) throw new Error(data.error.message || 'provider error');
          if (choice.finish_reason && !['stop', 'STOP', 'end_turn'].includes(choice.finish_reason)) throw new Error('stopped: ' + choice.finish_reason);
          const obj = extractJson(choice.message?.content);
          if (needsEnd) {
            if (typeof obj.html !== 'string' || !END_RE.test(obj.html.trim())) throw new Error('answer cut short');
            obj.html = obj.html.trim().replace(END_RE, '');
          }
          return obj;
        } catch (e) {
          if (++bad < 2) { note = ` (answer was incomplete, trying again)`; continue; }
          next(`${m.id} gave an incomplete answer`); continue;
        }
      }
      const errText = await res.text();
      if (res.status === 401 || res.status === 403 || (res.status === 400 && /api.?key/i.test(errText))) throw new Error(`Your ${P.name} API key was rejected. Check it in Settings.`);
      if (res.status === 402) { next(`${m.id} needs credits`); continue; }
      if (res.status === 404 || res.status === 400 || res.status === 413) { next(`${m.id} cannot do this step`); continue; }
      if (res.status === 429 && /per.?day|PerDay|free-models-per-day/i.test(errText)) {
        sawDaily = true;
        if (pid === 'gemini') { markSpent(m.id); next(`free daily limit reached on ${m.id}`); continue; }
        throw new Error(LIMIT_MSG.openrouter);   // OpenRouter's free limit is for the whole account
      }
      if (res.status === 429) { if (++busy < 3) { note = ` (free per-minute limit, waiting ${15 * busy} s)`; await sleep(15000 * busy); continue; } next(`${m.id} keeps refusing`); continue; }
      if (res.status >= 500) { if (++busy < 3) { note = ' (busy, retrying)'; await sleep(6000 * busy); continue; } next(`${m.id} is overloaded`); continue; }
      throw new Error(`${P.name} returned an error (${res.status}): ${errText.slice(0, 300)}`);
    }
  } finally { clearInterval(tick); }
}

async function readDocument() {
  const content = [{ type: 'text', text: `This document has ${state.pages.length} page image(s), in order.` }];
  state.pages.forEach((p, i) => {
    content.push({ type: 'text', text: `Page ${i + 1}:` }, { type: 'image_url', image_url: { url: p.dataUrl } });
    if (p.text) content.push({ type: 'text', text: `TEXT FROM FILE for page ${i + 1}:\n${p.text.slice(0, 12000)}` });
  });
  return askAI({ label: `Step 1 of 3: reading ${state.pages.length} page(s)`, system: READ_PROMPT, content, schema: READ_SCHEMA, needsEnd: true, effort: 'high', vision: true });
}

async function translateHtml(viHtml) {
  const r = await askAI({
    label: 'Step 2 of 3: translating', system: TRANSLATE_PROMPT + '\n\n' + glossaryText(),
    content: [{ type: 'text', text: viHtml + '<div class="end"></div>' }], schema: TRANSLATE_SCHEMA, needsEnd: true
  });
  return r.html;
}

async function reviewHtml(viHtml, enHtml) {
  const r = await askAI({
    label: 'Step 3 of 3: double-checking the translation', system: REVIEW_PROMPT + '\n\n' + glossaryText(),
    content: [{ type: 'text', text: `VIETNAMESE SOURCE:\n${viHtml}\n\nENGLISH TRANSLATION:\n${enHtml}` }], schema: REVIEW_SCHEMA
  });
  return Array.isArray(r.fixes) ? r.fixes : [];
}

// apply reviewer fixes inside text nodes (every occurrence); fixes whose text cannot be found are listed for the user
function applyFixes(enHtml, fixes) {
  const doc = parse(enHtml);
  const done = [], notDone = [], seen = new Set();
  for (const f of fixes) {
    if (!f.find || f.find === f.replace || seen.has(f.find + '\u0000' + f.replace)) continue;
    seen.add(f.find + '\u0000' + f.replace);
    const tw = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    let hits = 0;
    for (let n; (n = tw.nextNode());) if (n.nodeValue.includes(f.find)) { n.nodeValue = n.nodeValue.split(f.find).join(f.replace); hits++; }
    (hits ? done : notDone).push(f);
  }
  return { html: doc.body.innerHTML, done, notDone };
}

// ---------- HTML clean-up ----------
const ALLOWED = new Set(['H1', 'H2', 'H3', 'P', 'B', 'STRONG', 'I', 'EM', 'U', 'BR', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'UL', 'OL', 'LI', 'IMG', 'SPAN', 'DIV']);
function cropBox(pageNo, box, pad = 0) {
  const p = state.pages[pageNo - 1];
  if (!p || !Array.isArray(box) || box.length !== 4) return null;
  let [y0, x0, y1, x1] = box.map(Number);
  if ([y0, x0, y1, x1].some(n => !isFinite(n)) || y1 <= y0 || x1 <= x0) return null;
  const py = (y1 - y0) * pad, px = (x1 - x0) * pad;
  y0 = Math.max(0, y0 - py); x0 = Math.max(0, x0 - px); y1 = Math.min(1000, y1 + py); x1 = Math.min(1000, x1 + px);
  const sx = x0 / 1000 * p.w, sy = y0 / 1000 * p.h, sw = (x1 - x0) / 1000 * p.w, sh = (y1 - y0) / 1000 * p.h;
  if (sw < 4 || sh < 4) return null;
  const c = document.createElement('canvas');
  c.width = Math.round(sw); c.height = Math.round(sh);
  c.getContext('2d').drawImage(p.canvas, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return { url: c.toDataURL('image/jpeg', 0.9), fracW: (x1 - x0) / 1000 };
}

// keep only safe tags; english=true also crops pictures and applies the name/date rules
function sanitize(html, english) {
  const doc = parse(html);
  const walk = el => {
    for (const ch of [...el.children]) {
      if (!ALLOWED.has(ch.tagName)) {
        if (['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT'].includes(ch.tagName)) ch.remove();
        else { walk(ch); ch.replaceWith(...ch.childNodes); }
        continue;
      }
      for (const a of [...ch.attributes]) if (!['class', 'data-id', 'data-page', 'data-box', 'data-kind', 'colspan', 'rowspan', 'src', 'width'].includes(a.name)) ch.removeAttribute(a.name);
      if (ch.tagName === 'IMG') {
        if (!english) { ch.removeAttribute('src'); ch.removeAttribute('width'); }
        else {
          const kind = ch.dataset.kind || '';
          const crop = ['emblem', 'photo', 'logo'].includes(kind) && cropBox(+ch.dataset.page || 1, (ch.dataset.box || '').split(',').map(Number));
          if (!crop) { ch.remove(); continue; }
          ch.setAttribute('src', crop.url);
          ch.setAttribute('width', Math.max(30, Math.min(220, Math.round(crop.fracW * 470))));
        }
      }
      walk(ch);
    }
  };
  walk(doc.body);
  if (english) {
    const tw = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    for (let n; (n = tw.nextNode());) n.nodeValue = cleanText(n.nodeValue);
  }
  return doc.body.innerHTML;
}

// ---------- step: unclear parts (asked BEFORE translating) ----------
function renderQuestions() {
  const list = $('#q-list');
  list.innerHTML = '';
  const doc = parse(state.viHtml);
  state.questions.forEach(q => {
    const span = doc.querySelector(`span.q[data-id="${CSS.escape(q.id)}"]`);
    const crop = cropBox(q.page, q.box, 0.3);
    const li = document.createElement('li');
    li.innerHTML = `
      ${crop ? `<img src="${crop.url}" alt="Unclear area on page ${esc(q.page)}">` : ''}
      <p class="q-text">${esc(q.question)}</p>
      <p class="q-read">Page ${esc(q.page)}</p>
      <label>Vietnamese text — correct it if it is wrong <textarea rows="2" data-id="${esc(q.id)}">${esc(span ? span.textContent : q.read_as)}</textarea></label>`;
    list.append(li);
  });
}

function applyAnswers() {
  const doc = parse(state.viHtml);
  for (const t of $('#q-list').querySelectorAll('textarea[data-id]')) {
    const span = doc.querySelector(`span.q[data-id="${CSS.escape(t.dataset.id)}"]`);
    if (span) span.replaceWith(doc.createTextNode(t.value));
  }
  for (const s of doc.querySelectorAll('span.q')) s.replaceWith(...s.childNodes);
  state.viHtml = doc.body.innerHTML;
}

// ---------- PDF building ----------
function fontsVfs() {
  const read = id => $(id).textContent.trim();
  return { 'Serif-Regular.ttf': read('#font-r'), 'Serif-Bold.ttf': read('#font-b'), 'Serif-Italic.ttf': read('#font-i'), 'Serif-BoldItalic.ttf': read('#font-bi') };
}

function htmlForPdf() {
  const doc = parse($('#preview').innerHTML);
  for (const s of doc.querySelectorAll('span')) s.replaceWith(...s.childNodes);
  for (const t of doc.querySelectorAll('table')) {
    const cols = Math.max(...[...t.rows].map(r => [...r.cells].reduce((n, c) => n + (+c.colSpan || 1), 0)), 1);
    const layout = t.classList.contains('layout');
    t.setAttribute('data-pdfmake', JSON.stringify({ widths: Array(cols).fill('*'), layout: layout ? 'noBorders' : undefined }));
  }
  for (const pb of doc.querySelectorAll('div.page-break')) {
    const next = pb.nextElementSibling;
    if (next) next.classList.add('pdf-pagebreak-before');
    pb.remove();
  }
  for (const td of doc.querySelectorAll('td,th')) if (!td.textContent.trim() && !td.querySelector('img')) td.innerHTML = '&nbsp;';
  return doc.body.innerHTML;
}

const FIT = [[12, 1.18, 54], [11.5, 1.15, 48], [11, 1.12, 44], [10.5, 1.1, 40], [10, 1.06, 36]];
function makeEnglishPdf(level = 0) {
  const [fs, lh, mg] = FIT[level];
  const content = htmlToPdfmake(htmlForPdf(), {
    removeExtraBlanks: true,
    defaultStyles: {
      h1: { fontSize: fs + 4, bold: true, alignment: 'center', marginTop: 10, marginBottom: 10 },
      h2: { fontSize: fs + 1.5, bold: true, alignment: 'center', marginTop: 8, marginBottom: 6 },
      h3: { fontSize: fs + 0.5, bold: true, marginTop: 6, marginBottom: 4 },
      p: { marginTop: 0, marginBottom: 5 },
      td: { marginTop: 1, marginBottom: 1 },
      th: { bold: true, fillColor: '#f2f2f2', alignment: 'center' },
      ul: { marginBottom: 5, marginLeft: 6 }, ol: { marginBottom: 5, marginLeft: 6 },
      img: { alignment: 'center', marginBottom: 6 }
    }
  });
  pdfMake.vfs = fontsVfs();
  pdfMake.fonts = { Serif: { normal: 'Serif-Regular.ttf', bold: 'Serif-Bold.ttf', italics: 'Serif-Italic.ttf', bolditalics: 'Serif-BoldItalic.ttf' } };
  const def = {
    pageSize: 'A4', pageMargins: [mg + 8, mg, mg + 2, mg],
    info: { title: state.baseName + ' (English translation)' },
    defaultStyle: { font: 'Serif', fontSize: fs, lineHeight: lh },
    styles: { center: { alignment: 'center' }, right: { alignment: 'right' }, justify: { alignment: 'justify' } },
    content,
    pageBreakBefore: n => Array.isArray(n.style) ? n.style.includes('pdf-pagebreak-before') : n.style === 'pdf-pagebreak-before'
  };
  return new Promise((ok, fail) => { try { pdfMake.createPdf(def).getBuffer(b => ok(new Uint8Array(b))); } catch (e) { fail(e); } });
}

function isA4(w, h) {
  const [a, b] = [Math.min(w, h), Math.max(w, h)];
  return Math.abs(a - A4[0]) / A4[0] < 0.03 && Math.abs(b - A4[1]) / A4[1] < 0.03;
}

async function addImagePage(out, page) {
  const jpg = await out.embedJpg(b64ToBytes(page.dataUrl.split(',')[1]));
  const landscape = page.w > page.h;
  const [W, H] = landscape ? [A4[1], A4[0]] : A4;
  const m = state.source.kind === 'pdf' ? 0 : 18;
  const s = Math.min((W - 2 * m) / page.w, (H - 2 * m) / page.h);
  const p = out.addPage([W, H]);
  p.drawImage(jpg, { x: (W - page.w * s) / 2, y: (H - page.h * s) / 2, width: page.w * s, height: page.h * s });
}

async function buildFinalPdf() {
  const { PDFDocument } = PDFLib;
  const out = await PDFDocument.create();
  // shrink the English a little, if needed, so it takes no more pages than the original
  let en;
  for (let lv = 0; lv < FIT.length; lv++) {
    en = await PDFDocument.load(await makeEnglishPdf(lv));
    if (en.getPageCount() <= state.pages.length) break;
  }
  for (const p of await out.copyPages(en, en.getPageIndices())) out.addPage(p);
  // Vietnamese original below the English
  let orig = null;
  if (state.source.kind === 'pdf') { try { orig = await PDFDocument.load(state.source.bytes, { ignoreEncryption: true }); } catch { orig = null; } }
  for (let i = 0; i < state.pages.length; i++) {
    const op = orig?.getPage(i);
    if (op && isA4(op.getWidth(), op.getHeight())) {
      try { const [c] = await out.copyPages(orig, [i]); out.addPage(c); continue; } catch {}
    }
    await addImagePage(out, state.pages[i]);
  }
  out.setTitle(state.baseName + ' — English / Vietnamese');
  return out.save();
}

// ---------- UI flow ----------
function openSettings() { $('#settings').open = true; $('#settings').scrollIntoView({ behavior: 'smooth' }); }
function fail(e) { setPhase('error'); status(e.message, 'err'); console.error(e); $('#go').disabled = false; }

async function onTranslate() {
  $('#go').disabled = true; setPhase('working'); state.log = [];
  for (const id of ['#review', '#checks', '#result', '#done']) show(id, false);
  try {
    const r = await readDocument();
    state.viHtml = sanitize(r.html, false);
    const doc = parse(state.viHtml);
    state.questions = (r.questions || []).filter(q => doc.querySelector(`span.q[data-id="${CSS.escape(q.id)}"]`));
    if (state.questions.length) {
      renderQuestions();
      show('#review'); setPhase('questions');
      status(`${state.questions.length} part(s) of the scan are hard to read. Please check them, then press Continue.`, 'warn');
      $('#review').scrollIntoView({ behavior: 'smooth' });
      return;
    }
    await continueAfterQuestions();
  } catch (e) { fail(e); }
}

async function continueAfterQuestions() {
  try {
    setPhase('working'); show('#review', false);
    applyAnswers();
    let en = await translateHtml(state.viHtml);
    let fixInfo = { done: [], notDone: [] };
    if ($('#double-check').checked) {
      const fixes = await reviewHtml(state.viHtml, en);
      fixInfo = applyFixes(en, fixes);
      en = fixInfo.html;
    }
    $('#preview').innerHTML = sanitize(en, true);
    $('#vi-preview').innerHTML = state.viHtml;
    const nums = numberCheck(textOf(state.viHtml), textOf($('#preview').innerHTML));
    renderChecks(nums, fixInfo);
    show('#result');
    if (nums.length || fixInfo.notDone.length) {
      setPhase('checks'); show('#checks');
      status('Translated. Please look at the points below before making the PDF.', 'warn');
      $('#checks').scrollIntoView({ behavior: 'smooth' });
    } else {
      status('Translated and double-checked. Making the PDF…', 'ok');
      await onMakePdf();
    }
  } catch (e) { fail(e); }
}

function renderChecks(nums, fixInfo) {
  const li = t => `<li>${t}</li>`;
  $('#num-list').innerHTML = nums.map(n => li(n.kind === 'missing'
    ? `The number <b>${esc(n.num)}</b> is in the Vietnamese but not in the English. <span class="ctx">Vietnamese: “…${esc(n.ctx)}…”</span>`
    : `The number <b>${esc(n.num)}</b> is in the English but not in the Vietnamese. <span class="ctx">English: “…${esc(n.ctx)}…”</span>`)).join('');
  show('#num-box', nums.length > 0);
  $('#todo-list').innerHTML = fixInfo.notDone.map(f => li(`Change “${esc(f.find)}” to “<b>${esc(f.replace)}</b>” — ${esc(f.reason)}`)).join('');
  show('#todo-box', fixInfo.notDone.length > 0);
  $('#fixed-list').innerHTML = fixInfo.done.map(f => li(`“${esc(f.find)}” → “${esc(f.replace)}” — ${esc(f.reason)}`)).join('');
  show('#fixed-box', fixInfo.done.length > 0);
  state.checks = { nums, fixInfo };
}

async function onMakePdf() {
  try {
    status('Making the PDF…');
    const bytes = await buildFinalPdf();
    if (state.pdfUrl) URL.revokeObjectURL(state.pdfUrl);
    state.pdfUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    const name = `${state.baseName}_VI-EN.pdf`;
    state.pdfFile = new File([bytes], name, { type: 'application/pdf' });
    let canShare = false; try { canShare = !!navigator.canShare?.({ files: [state.pdfFile] }); } catch {}
    show('#share-pdf', canShare);
    $('#download').classList.toggle('sec', canShare);
    const a = $('#download'); a.href = state.pdfUrl; a.download = name; a.textContent = canShare ? 'Download' : `Download ${name}`;
    $('#open-pdf').href = state.pdfUrl;
    show('#done'); setPhase('done');
    status('Done! Tap “Share PDF” to send it.', 'ok');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (e) { fail(new Error('Could not make the PDF: ' + e.message)); }
  finally { $('#go').disabled = false; }
}

// settings
$('#api-key').value = store.get('apiKey', '');
$('#or-key').value = store.get('orKey', '');
$('#provider').value = providerId();
$('#model').value = store.get('model', 'gemini-flash-latest');
$('#my-terms').value = store.get('myTerms', '');
$('#double-check').checked = store.get('doubleCheck', '1') === '1';
$('#api-key').addEventListener('change', e => store.set('apiKey', e.target.value.trim()));
$('#or-key').addEventListener('change', e => store.set('orKey', e.target.value.trim()));
$('#provider').addEventListener('change', e => store.set('provider', e.target.value));
$('#model').addEventListener('change', e => store.set('model', e.target.value.trim() || 'gemini-flash-latest'));
$('#my-terms').addEventListener('change', e => store.set('myTerms', e.target.value));
$('#double-check').addEventListener('change', e => store.set('doubleCheck', e.target.checked ? '1' : '0'));

// Personal link: #setup=<key and terms>. The part after # never leaves the phone (GitHub does not receive it).
// The key is read from the link on EVERY visit and the link is left as it is, so the same link (or a home-screen
// icon made from it) always works, even where iPhone keeps home-screen apps' storage separate from Safari.
const b64url = str => btoa(String.fromCharCode(...new TextEncoder().encode(str))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = b => new TextDecoder().decode(b64ToBytes(b.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b.length + 3) % 4)));
function readLink() {
  const m = location.hash.match(/^#setup=([A-Za-z0-9_-]+)$/);
  if (!m) return;
  try {
    const cfg = JSON.parse(unb64url(m[1]));
    if (cfg.k) { store.set('apiKey', cfg.k); $('#api-key').value = cfg.k; }
    if (cfg.o) { store.set('orKey', cfg.o); $('#or-key').value = cfg.o; }
    if (cfg.p) { store.set('provider', cfg.p); $('#provider').value = cfg.p; }
    if (cfg.t) { store.set('myTerms', cfg.t); $('#my-terms').value = cfg.t; }
    state.fromLink = !!(cfg.k || cfg.o);
  } catch { status('This link is damaged. Ask for a new one.', 'err'); }
}
readLink();
window.addEventListener('hashchange', readLink);
$('#make-link').addEventListener('click', async () => {
  const k = $('#api-key').value.trim(), o = $('#or-key').value.trim(), p = $('#provider').value;
  if (!(p === 'openrouter' ? o : k)) { status(`Paste your ${PROVIDERS[p].name} key first, then make the link.`, 'err'); return; }
  const url = location.origin + location.pathname + '#setup=' + b64url(JSON.stringify({ k: k || undefined, o: o || undefined, p, t: $('#my-terms').value.trim() || undefined }));
  const box = $('#setup-link'); box.value = url; box.hidden = false; box.select();
  if (navigator.share) { try { await navigator.share({ title: 'Translator', text: 'Translator — tap to open:', url }); return; } catch {} }
  try { await navigator.clipboard.writeText(url); status('Personal link copied. Paste it in Zalo or Messenger to your sister.', 'ok'); }
  catch { status('Copy the link in the box below and send it.', 'warn'); }
});
$('#forget-key').addEventListener('click', () => { store.set('apiKey', ''); store.set('orKey', ''); $('#api-key').value = ''; $('#or-key').value = ''; status('The key was removed from this device.', 'ok'); });
if (!providerKey(providerId())) { $('#settings').open = true; status(`First time here: paste your ${PROVIDERS[providerId()].name} key in Settings at the bottom of the page.`, 'warn'); }

$('#file').addEventListener('change', async e => {
  for (const id of ['#review', '#checks', '#result', '#done']) show(id, false);
  setPhase('idle');
  try {
    await loadFiles(e.target.files);
    // start straight away: nothing else to tap
    if (state.pages.length && providerKey(providerId())) { $('#status').scrollIntoView({ behavior: 'smooth', block: 'center' }); await onTranslate(); }
  } catch (err) { fail(err); }
  e.target.value = '';   // choosing the same file again starts again
});
$('#go').addEventListener('click', onTranslate);
$('#share-pdf').addEventListener('click', async () => {
  try { await navigator.share({ files: [state.pdfFile], title: state.pdfFile.name }); }
  catch (e) { if (e.name !== 'AbortError') status('Sharing did not work here. Use Download instead.', 'warn'); }
});
$('#continue').addEventListener('click', continueAfterQuestions);
$('#make-pdf').addEventListener('click', onMakePdf);
$('#remake-pdf').addEventListener('click', onMakePdf);

// exposed for automated testing
Object.assign(window.__app, { state, textOf, loadFiles, sanitize, cleanText, numberCheck, applyFixes, buildFinalPdf, onMakePdf });
}
