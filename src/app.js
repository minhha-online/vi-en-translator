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
const state = { pages: [], source: null, baseName: 'document', questions: [], viHtml: '', pageOrientations: [], orientationMode: 'auto', pdfUrl: null, phase: 'idle', log: [] };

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
let pdfjsLib = null, pdfjsPromise = null;
async function getPdfjs() {
  if (pdfjsLib) return pdfjsLib;
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const url = id => URL.createObjectURL(new Blob([b64ToBytes($(id).textContent.trim())], { type: 'text/javascript' }));
      const lib = await import(url('#lib-pdfjs'));
      lib.GlobalWorkerOptions.workerSrc = url('#lib-pdfjs-worker');
      return (pdfjsLib = lib);
    })();
  }
  return pdfjsPromise;
}

function canvasToPage(canvas, text = null) {
  return { canvas, w: canvas.width, h: canvas.height, dataUrl: canvas.toDataURL('image/jpeg', 0.88), text };
}

async function loadPdf(file, onProgress = status) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const lib = await getPdfjs();
  const doc = await lib.getDocument({ data: bytes.slice() }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    onProgress(`Reading page ${i} of ${doc.numPages}…`);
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
  try {
    const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    return canvasToPage(c);
  } finally {
    bmp.close?.();
  }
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

async function loadDocx(file, onProgress = status) {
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
      onProgress(`Drawing Word page ${i + 1} of ${sections.length}…`);
      const full = await html2canvas(s, { scale: 2, backgroundColor: '#fff', logging: false, useCORS: true });
      const cs = getComputedStyle(s);
      const cssW = parseFloat(cs.width) || full.width;
      const cssMinH = parseFloat(cs.minHeight) || 0;
      const isLand = cssMinH > 0 ? cssW > cssMinH + 8 : full.width > full.height;
      // a section longer than one A4 page is cut into A4-sized pieces matching its orientation
      const pageH = Math.round(full.width * (isLand ? A4[0] / A4[1] : A4[1] / A4[0]));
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

const isPdf = f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
const isImg = f => f.type.startsWith('image/') || /\.(jpe?g|png|webp)$/i.test(f.name);
const isDocx = f => /\.docx$/i.test(f.name);
const isOldDoc = f => /\.doc$/i.test(f.name);
const stripExt = name => String(name || '').replace(/\.[^.]+$/, '') || 'document';

async function loadDocumentFiles(files, onProgress = status) {
  files = [...files];
  if (!files.length) return null;
  if (files.some(isOldDoc)) throw new Error('Old .doc Word files are not supported. Open it in Word and save as .docx or PDF, then choose that file.');
  const single = files.filter(f => isPdf(f) || isDocx(f));
  const imgs = files.filter(isImg);
  if (single.length > 1 || (single.length && imgs.length)) throw new Error('Choose one PDF or Word file, or several photos of the same document.');
  if (!single.length && !imgs.length) throw new Error('This file type is not supported. Use PDF, Word (.docx) or photos (JPG, PNG).');
  const baseName = stripExt(files[0].name);
  if (single.length) {
    const data = isPdf(single[0]) ? await loadPdf(single[0], onProgress) : await loadDocx(single[0], onProgress);
    return { baseName, ...data };
  }
  imgs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const pages = [];
  for (const [i, f] of imgs.entries()) { onProgress(`Reading photo ${i + 1} of ${imgs.length}…`); pages.push(await loadImage(f)); }
  return { baseName, pages, source: { kind: 'images' } };
}

function planFileJobs(fileList, combinePhotos = false) {
  const files = [...fileList];
  if (!files.length) return [];
  const docJobs = [], badJobs = [], imgs = [];
  for (const f of files) {
    if (isOldDoc(f)) {
      badJobs.push({ files: [f], baseName: stripExt(f.name), displayName: f.name, initError: 'Old .doc Word files are not supported. Open it in Word and save as .docx or PDF, then choose that file.' });
    } else if (isPdf(f) || isDocx(f)) {
      docJobs.push({ files: [f], baseName: stripExt(f.name), displayName: f.name });
    } else if (isImg(f)) {
      imgs.push(f);
    } else {
      badJobs.push({ files: [f], baseName: stripExt(f.name), displayName: f.name, initError: 'This file type is not supported. Use PDF, Word (.docx) or photos (JPG, PNG).' });
    }
  }
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
  imgs.sort(byName);
  if (imgs.length) {
    if (combinePhotos && imgs.length > 1) {
      const base = stripExt(imgs[0].name);
      docJobs.push({ files: imgs, baseName: base, displayName: `${base} (${imgs.length} photos)` });
    } else {
      for (const f of imgs) docJobs.push({ files: [f], baseName: stripExt(f.name), displayName: f.name });
    }
  }
  docJobs.sort((a, b) => a.displayName.localeCompare(b.displayName, undefined, { numeric: true }));
  return [...docJobs, ...badJobs];
}

async function loadFiles(files) {
  const res = await loadDocumentFiles(files, status);
  if (!res) return;
  Object.assign(state, res, { pageOrientations: resolvePageOrientations(res.pages), orientationMode: 'auto' });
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

// ---------- AI providers & unified priority list ----------
// Both Google Gemini and OpenRouter speak the same "chat completions" format.
const PROVIDERS = {
  gemini: { name: 'Gemini', base: 'https://generativelanguage.googleapis.com/v1beta/openai/', keyName: 'apiKey' },
  openrouter: { name: 'OpenRouter', base: 'https://openrouter.ai/api/v1/', keyName: 'orKey' }
};
const providerKey = id => store.get(PROVIDERS[id].keyName, '').trim();
const hasAnyKey = () => !!(providerKey('gemini') || providerKey('openrouter'));
const entryKey = (p, id) => `${p}:${id}`;
function parseEntry(s) {
  const i = String(s || '').indexOf(':');
  return i > 0 ? { p: s.slice(0, i), id: s.slice(i + 1) } : null;
}
const isFreeOrId = id => id === 'openrouter/free' || /:free$/i.test(id);

async function fetchWithTimeout(url, opts = {}, ms = 8000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctrl.signal }); }
  finally { clearTimeout(t); }
}

// Gemini: free Flash models, newest first. The model list is read once per key, so new models are used
// automatically and retired ones are skipped. Each model has its own free daily limit.
const DEFAULT_GEMINI_IDS = ['gemini-flash-latest', 'gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-flash-lite-latest'];
const makeGeminiModel = id => ({ p: 'gemini', id, vision: true, structured: true, jsonMode: true, reasoning: 'effort' });

let geminiModelsCache = null;
async function getGeminiModels(key, force = false) {
  if (!key) return DEFAULT_GEMINI_IDS.map(makeGeminiModel);
  if (!force && geminiModelsCache && geminiModelsCache.key === key) return geminiModelsCache.list;
  let found = [];
  try {
    const r = await fetchWithTimeout(PROVIDERS.gemini.base + 'models', { headers: { Authorization: 'Bearer ' + key } });
    if (r.ok) found = ((await r.json()).data || []).map(m => String(m.id).replace(/^models\//, ''));
  } catch {}
  const ver = id => parseFloat((id.match(/^gemini-(\d+(?:\.\d+)?)-flash$/) || [])[1] || 0);
  const flash = found.filter(id => ver(id) > 0).sort((a, b) => ver(b) - ver(a));
  const lite = found.includes('gemini-flash-lite-latest') || !found.length ? ['gemini-flash-lite-latest'] : [];
  const ids = [...new Set(['gemini-flash-latest', ...(found.length ? flash : ['gemini-3.8-flash', 'gemini-3.5-flash']), ...lite])];
  const list = ids.map(makeGeminiModel);
  if (found.length) geminiModelsCache = { key, list };
  return list;
}

// OpenRouter: FREE models only, ranked by how well they read Vietnamese scans in our tests.
// Reading (step 1) needs a model that accepts images.
const OR_RANK = [/muse-ember/, /gemma-4-31b/, /gemma/, /nemotron.*ultra/, /nemotron.*super/, /nemotron/, /qwen/, /llama/, /mistral/, /deepseek/];
const DEFAULT_OR_MODELS = [
  'meta/muse-ember-1.1:free',
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'openrouter/free'
].map(id => ({ p: 'openrouter', id, vision: true, structured: id === 'openrouter/free', jsonMode: false, reasoning: 'openrouter' }));

let orModelsCache = null;
async function getOpenRouterModels(force = false) {
  if (!force && orModelsCache) return orModelsCache;
  let list = [];
  try {
    const r = await fetchWithTimeout(PROVIDERS.openrouter.base + 'models');
    if (r.ok) list = (await r.json()).data || [];
  } catch {}
  if (!list.length) return DEFAULT_OR_MODELS;
  const models = list.filter(m => {
    const p = m.pricing || {};
    const free = String(m.id).endsWith(':free') || (+p.prompt === 0 && +p.completion === 0 && +(p.request || 0) === 0);
    return free && !/lyria|toolcall|embed|tts|audio|1\.7b|\b[1-4]b\b/i.test(m.id) && (m.context_length || 0) >= 32000 && m.id !== 'openrouter/free';
  }).map(m => {
    const sp = m.supported_parameters || [];
    return {
      p: 'openrouter',
      id: m.id,
      vision: (m.architecture?.input_modalities || []).includes('image'),
      structured: sp.includes('structured_outputs'),
      jsonMode: sp.includes('response_format'),
      reasoning: sp.includes('reasoning') ? 'openrouter' : null
    };
  });
  const rank = id => { const i = OR_RANK.findIndex(r => r.test(id)); return i < 0 ? 99 : i; };
  models.sort((a, b) => rank(a.id) - rank(b.id));
  models.push({ p: 'openrouter', id: 'openrouter/free', vision: true, structured: true, reasoning: 'openrouter' });   // OpenRouter's own picker, last
  orModelsCache = models;
  return orModelsCache;
}

function loadSavedOrder() {
  try { const a = JSON.parse(store.get('modelOrder', '')); return Array.isArray(a) ? a.filter(s => typeof s === 'string') : null; }
  catch { return null; }
}
const saveOrder = keys => store.set('modelOrder', keys ? JSON.stringify(keys) : '');
function loadDisabled() {
  try { const a = JSON.parse(store.get('modelDisabled', '')); return new Set(Array.isArray(a) ? a : []); }
  catch { return new Set(); }
}
const saveDisabled = set => store.set('modelDisabled', set.size ? JSON.stringify([...set]) : '');

async function getCombinedChain({ needGemini = false, needOr = false, force = false } = {}) {
  const gKey = providerKey('gemini'), oKey = providerKey('openrouter');
  const [gList, oList] = await Promise.all([
    needGemini || gKey ? getGeminiModels(gKey, force) : Promise.resolve([]),
    needOr || oKey ? getOpenRouterModels(force) : Promise.resolve([])
  ]);

  const legacyModel = store.get('model', '').trim();
  const legacyProvider = store.get('provider', '').trim();
  let gem = gList;
  if (legacyModel && gem.length) {
    const existing = gem.find(m => m.id === legacyModel);
    gem = [existing || makeGeminiModel(legacyModel), ...gem.filter(m => m.id !== legacyModel)];
  }
  const catalog = legacyProvider === 'openrouter' ? [...oList, ...gem] : [...gem, ...oList];

  const savedOrder = loadSavedOrder();
  const disabled = loadDisabled();
  let list;
  if (savedOrder) {
    const byKey = new Map(catalog.map(m => [entryKey(m.p, m.id), m]));
    const seen = new Set();
    list = [];
    for (const s of savedOrder) {
      if (seen.has(s)) continue;
      const hit = byKey.get(s);
      if (hit) { seen.add(s); list.push(hit); continue; }
      const parsed = parseEntry(s);
      if (!parsed || !PROVIDERS[parsed.p]) continue;
      if (parsed.p === 'openrouter' && !isFreeOrId(parsed.id)) continue;
      seen.add(s);
      list.push(parsed.p === 'gemini'
        ? { ...makeGeminiModel(parsed.id), custom: true }
        : { p: 'openrouter', id: parsed.id, vision: true, structured: false, jsonMode: false, reasoning: 'openrouter', custom: true });
    }
    for (const m of catalog) {
      const k = entryKey(m.p, m.id);
      if (!seen.has(k)) { seen.add(k); list.push(m); }
    }
  } else {
    list = catalog;
  }

  return list.map(m => {
    const key = entryKey(m.p, m.id);
    return { ...m, key, enabled: !disabled.has(key) };
  });
}

// Google resets free daily limits at midnight US Pacific time; OpenRouter resets at 00:00 UTC.
const quotaDay = tz => new Date().toLocaleDateString('en-CA', { timeZone: tz });
const providerQuotaDay = p => (p === 'openrouter' ? quotaDay('UTC') : quotaDay('America/Los_Angeles'));

function readSpent() {
  let raw = {};
  try { raw = JSON.parse(store.get('spent', '{}')); } catch {}
  const out = {};
  for (const [k, v] of Object.entries(raw || {})) out[k.includes(':') ? k : `gemini:${k}`] = v;
  return out;
}

function isSpentToday(m) {
  const spent = readSpent();
  if (m.p === 'openrouter') return spent['openrouter:*'] === providerQuotaDay('openrouter');
  return spent[entryKey('gemini', m.id)] === providerQuotaDay('gemini');
}

function markSpent(p, id) {
  const spent = readSpent();
  spent[p === 'openrouter' ? 'openrouter:*' : entryKey('gemini', id)] = providerQuotaDay(p);
  store.set('spent', JSON.stringify(spent));
  const btn = $('#clear-spent');
  if (btn) btn.hidden = false;
  if ($('#settings').open && uiChain.length) paintModelOrder();
}

function clearSpent(p = null) {
  if (!p) store.set('spent', '');
  else {
    const spent = readSpent();
    for (const k of Object.keys(spent)) if (k.startsWith(p + ':')) delete spent[k];
    store.set('spent', Object.keys(spent).length ? JSON.stringify(spent) : '');
  }
  const btn = $('#clear-spent');
  if (btn) btn.hidden = !hasAnySpentToday();
  if ($('#settings').open && uiChain.length) paintModelOrder();
}

function hasAnySpentToday() {
  const spent = readSpent();
  const gDay = providerQuotaDay('gemini'), oDay = providerQuotaDay('openrouter');
  return Object.entries(spent).some(([k, d]) => (k.startsWith('openrouter:') ? d === oDay : d === gDay));
}

function limitMessage() {
  const g = !!providerKey('gemini'), o = !!providerKey('openrouter');
  if (g && o) return 'Today\'s free limits are used up on all enabled Gemini and OpenRouter models. Gemini resets at midnight US Pacific time (about 14:00–15:00 Vietnam time) and OpenRouter resets at 00:00 UTC (07:00 Vietnam time).';
  if (g) return 'Today\'s free Gemini limit is used up on all enabled models. It resets at midnight US Pacific time (about 14:00–15:00 Vietnam time). You can add a free OpenRouter key in Settings to keep going.';
  return 'Today\'s free OpenRouter limit is used up. It resets at 00:00 UTC (07:00 Vietnam time). You can add a free Gemini key in Settings to keep going.';
}

// pull the JSON object out of an answer (some free models add text around it)
function extractJson(text) {
  text = (text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(text); } catch {}
  const i = text.indexOf('{'), j = text.lastIndexOf('}');
  if (i >= 0 && j > i) return JSON.parse(text.slice(i, j + 1));
  throw new Error('no JSON in answer');
}

async function askAI({ step, label, system, content, schema, needsEnd = false, effort = 'medium', vision = false, log = state.log, onProgress = status }) {
  const stopErr = msg => Object.assign(new Error(msg), { stopBatch: true });
  if (!hasAnyKey()) { openSettings(); throw stopErr('Add a Gemini or OpenRouter API key first (Settings, at the bottom of the page).'); }
  const chain = await getCombinedChain({ needGemini: !!providerKey('gemini'), needOr: !!providerKey('openrouter') });
  const enabled = chain.filter(m => m.enabled);
  if (!enabled.length) throw stopErr('No models are enabled. Turn on at least one model in Settings.');
  const withKey = enabled.filter(m => providerKey(m.p));
  if (!withKey.length) throw stopErr('None of your enabled models have an API key. Add a key or enable another model in Settings.');
  const capable = withKey.filter(m => !vision || m.vision);
  if (!capable.length) throw stopErr('None of your enabled models can read page images (Step 1). Enable a Gemini model or a vision-capable OpenRouter model in Settings.');
  const models = capable.filter(m => !isSpentToday(m));
  if (!models.length) throw stopErr(limitMessage());

  const schemaNote = `\n\nAnswer with ONE JSON object only (no other text), following this JSON schema:\n${JSON.stringify(schema)}`;
  const started = Date.now();
  let attemptStarted = started;
  let mi = 0, busy = 0, bad = 0, net = 0, sawDaily = false, note = '';
  const skipped = [], badKeys = new Set();
  const hasMore = () => models.slice(mi + 1).some(x => !badKeys.has(x.p) && !isSpentToday(x));
  const showProgress = () => {
    const cur = models[mi];
    const who = cur ? ` [${PROVIDERS[cur.p].name}: ${cur.id}]` : '';
    onProgress(`${label}… ${Math.round((Date.now() - started) / 1000)} s${who}${note}`);
  };
  const advance = why => {
    const prev = models[mi];
    if (prev) skipped.push({ provider: prev.p, model: prev.id, why });
    mi++; busy = 0; bad = 0; net = 0; attemptStarted = Date.now();
    while (models[mi] && (badKeys.has(models[mi].p) || isSpentToday(models[mi]))) mi++;
    note = models[mi] ? ` (${why}; switching to ${PROVIDERS[models[mi].p].name} ${models[mi].id})` : '';
    showProgress();
  };
  showProgress();
  const tick = setInterval(showProgress, 1000);
  try {
    while (true) {
      const m = models[mi];
      if (!m) {
        if (badKeys.size && !sawDaily && skipped.every(s => badKeys.has(s.provider))) {
          const names = [...badKeys].map(p => PROVIDERS[p].name).join(' and ');
          throw stopErr(`Your ${names} API key was rejected. Check it in Settings.`);
        }
        if (sawDaily && !models.some(x => !badKeys.has(x.p) && !isSpentToday(x))) {
          if (badKeys.size) {
            const names = [...badKeys].map(p => PROVIDERS[p].name).join(' and ');
            throw stopErr(`Your ${names} API key was rejected, and the remaining models hit their daily limit. Check Settings.`);
          }
          throw stopErr(limitMessage());
        }
        throw new Error('All enabled models failed or are busy right now. Please try again in a few minutes, or check Settings.');
      }
      const P = PROVIDERS[m.p], key = providerKey(m.p);
      const body = { model: m.id, messages: [{ role: 'system', content: system + (m.structured ? '' : schemaNote) }, { role: 'user', content }], temperature: 0.1 };
      if (m.structured) body.response_format = { type: 'json_schema', json_schema: { name: 'result', strict: false, schema } };
      else if (m.jsonMode) body.response_format = { type: 'json_object' };
      if (m.reasoning === 'effort') body.reasoning_effort = effort;
      if (m.reasoning === 'openrouter') body.reasoning = { effort, exclude: true };
      const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key };
      if (m.p === 'openrouter') headers['X-Title'] = 'VI-EN document translator';

      let res;
      try { res = await fetch(P.base + 'chat/completions', { method: 'POST', headers, body: JSON.stringify(body) }); }
      catch {
        const more = hasMore();
        if (++net < (more ? 3 : 5)) { note = ` (connection problem on ${P.name}, retrying ${net + 1}/${more ? 3 : 5})`; showProgress(); await sleep((more ? 3000 : 5000) * net); continue; }
        if (more) { advance(`could not reach ${P.name}`); continue; }
        throw new Error(`Could not reach ${P.name}. Check your internet connection and try again.`);
      }

      if (res.ok) {
        let data;
        try { data = await res.json(); } catch { data = {}; }
        const choice = data.choices?.[0] || {};
        const actualModel = String(data.model || m.id).replace(/^models\//, '');
        const entry = {
          step, label, provider: m.p, model: actualModel, requested: m.id,
          secs: Math.round((Date.now() - attemptStarted) / 1000), ok: false,
          skipped: skipped.slice(), finish: choice.finish_reason, usage: data.usage
        };
        try {
          if (data.error) throw new Error(data.error.message || 'provider error');
          if (choice.finish_reason && !['stop', 'STOP', 'end_turn'].includes(choice.finish_reason)) throw new Error('stopped: ' + choice.finish_reason);
          const obj = extractJson(choice.message?.content);
          if (needsEnd) {
            if (typeof obj.html !== 'string' || !END_RE.test(obj.html.trim())) throw new Error('answer cut short');
            obj.html = obj.html.trim().replace(END_RE, '');
          }
          entry.ok = true;
          log.push(entry);
          return obj;
        } catch (e) {
          entry.error = e.message;
          log.push(entry);
          if (++bad < 2) { note = ` (${m.id}: incomplete answer, retrying)`; showProgress(); continue; }
          advance(`${m.id} gave an incomplete answer`); continue;
        }
      }

      const errText = await res.text();
      if (res.status === 401 || res.status === 403 || (res.status === 400 && /api.?key/i.test(errText))) {
        badKeys.add(m.p);
        advance(`${P.name} key rejected`);
        continue;
      }
      if (res.status === 402) { advance(`${m.id} needs credits`); continue; }
      if (res.status === 404 || res.status === 400 || res.status === 413) { advance(`${m.id} cannot do this step`); continue; }
      if (res.status === 429 && /per.?day|PerDay|free-models-per-day/i.test(errText)) {
        sawDaily = true;
        if (m.p === 'gemini') { markSpent('gemini', m.id); advance(`daily limit reached on ${m.id}`); }
        else { markSpent('openrouter', '*'); advance('OpenRouter free daily limit reached'); }
        continue;
      }
      if (res.status === 429) {
        const more = hasMore();
        const maxBusy = m.p === 'openrouter' && more ? 2 : 3;
        const waitMs = m.p === 'openrouter' && more ? 6000 : 15000 * (busy + 1);
        if (++busy < maxBusy) { note = ` (per-minute limit on ${m.id}, waiting ${Math.round(waitMs / 1000)} s)`; showProgress(); await sleep(waitMs); continue; }
        advance(`${m.id} is rate-limited`); continue;
      }
      if (res.status >= 500) {
        if (++busy < 3) { note = ` (${m.id} busy, retrying)`; showProgress(); await sleep(6000 * busy); continue; }
        advance(`${m.id} is overloaded`); continue;
      }
      if (hasMore()) { advance(`${P.name} error ${res.status}`); continue; }
      throw new Error(`${P.name} returned an error (${res.status}): ${errText.slice(0, 300)}`);
    }
  } finally { clearInterval(tick); }
}

async function readDocument(pages = state.pages, opts = {}) {
  const content = [{ type: 'text', text: `This document has ${pages.length} page image(s), in order.` }];
  pages.forEach((p, i) => {
    content.push({ type: 'text', text: `Page ${i + 1}:` }, { type: 'image_url', image_url: { url: p.dataUrl } });
    if (p.text) content.push({ type: 'text', text: `TEXT FROM FILE for page ${i + 1}:\n${p.text.slice(0, 12000)}` });
  });
  return askAI({ step: 'Read', label: `Step 1 of 3: reading ${pages.length} page(s)`, system: READ_PROMPT, content, schema: READ_SCHEMA, needsEnd: true, effort: 'high', vision: true, ...opts });
}

async function translateHtml(viHtml, opts = {}) {
  const r = await askAI({
    step: 'Translate', label: 'Step 2 of 3: translating', system: TRANSLATE_PROMPT + '\n\n' + glossaryText(),
    content: [{ type: 'text', text: viHtml + '<div class="end"></div>' }], schema: TRANSLATE_SCHEMA, needsEnd: true, ...opts
  });
  return r.html;
}

async function reviewHtml(viHtml, enHtml, opts = {}) {
  const r = await askAI({
    step: 'Double-check', label: 'Step 3 of 3: double-checking the translation', system: REVIEW_PROMPT + '\n\n' + glossaryText(),
    content: [{ type: 'text', text: `VIETNAMESE SOURCE:\n${viHtml}\n\nENGLISH TRANSLATION:\n${enHtml}` }], schema: REVIEW_SCHEMA, ...opts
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
const ALLOWED = new Set(['H1', 'H2', 'H3', 'P', 'B', 'STRONG', 'I', 'EM', 'U', 'BR', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'UL', 'OL', 'LI', 'SPAN', 'DIV']);
function cropBox(pageNo, box, pad = 0, pages = state.pages) {
  const p = pages[pageNo - 1];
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

const SIG_RE = /\(\s*signed(?:\s+and\s+sealed)?\s*\)/i;
function normalizeSignatures(doc) {
  const centerP = p => { p.classList.remove('right', 'justify'); p.classList.add('center'); };
  for (const tbl of doc.querySelectorAll('table.layout')) {
    for (const cell of tbl.querySelectorAll('td,th')) {
      if (SIG_RE.test(cell.textContent)) for (const p of cell.querySelectorAll('p')) centerP(p);
    }
  }
  const isRightP = el => el?.tagName === 'P' && el.classList.contains('right');
  for (const p of [...doc.body.children]) {
    if (!p.parentNode || !isRightP(p) || !SIG_RE.test(p.textContent)) continue;
    const grp = [p];
    for (let k = 0, prev = p.previousElementSibling; k < 3 && isRightP(prev) && prev.textContent.trim().length <= 120; k++, prev = prev.previousElementSibling) grp.unshift(prev);
    for (let k = 0, nxt = p.nextElementSibling; k < 2 && isRightP(nxt) && nxt.textContent.trim().length <= 100; k++, nxt = nxt.nextElementSibling) grp.push(nxt);
    const tbl = doc.createElement('table');
    tbl.className = 'layout';
    const tr = tbl.insertRow();
    tr.insertCell();
    const td = tr.insertCell();
    grp[0].before(tbl);
    for (const el of grp) { centerP(el); td.append(el); }
  }
}

// keep only safe tags (no images); english=true also applies the name/date/signature rules
function sanitize(html, english) {
  const doc = parse(html);
  const walk = el => {
    for (const ch of [...el.children]) {
      if (!ALLOWED.has(ch.tagName)) {
        if (['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'IMG', 'SVG', 'PICTURE', 'CANVAS'].includes(ch.tagName)) ch.remove();
        else { walk(ch); ch.replaceWith(...ch.childNodes); }
        continue;
      }
      for (const a of [...ch.attributes]) if (!['class', 'data-id', 'colspan', 'rowspan'].includes(a.name)) ch.removeAttribute(a.name);
      const hadMedia = (ch.tagName === 'P' || ch.tagName === 'DIV') && !!ch.querySelector('img,svg,picture,canvas');
      walk(ch);
      if (hadMedia && !ch.textContent.trim() && !ch.querySelector('table,ul,ol')) ch.remove();
    }
  };
  walk(doc.body);
  if (english) {
    const tw = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    for (let n; (n = tw.nextNode());) n.nodeValue = cleanText(n.nodeValue);
    normalizeSignatures(doc);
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

function analyzeTable(table) {
  const rows = [...table.rows];
  const grid = [];
  let maxCols = 0;
  for (let r = 0; r < rows.length; r++) {
    grid[r] = grid[r] || [];
    let c = 0;
    for (const cell of [...rows[r].cells]) {
      while (grid[r][c]) c++;
      const cs = Math.max(1, +cell.colSpan || 1);
      const rs = Math.max(1, +cell.rowSpan || 1);
      for (let rr = 0; rr < rs; rr++) {
        grid[r + rr] = grid[r + rr] || [];
        for (let cc = 0; cc < cs; cc++) grid[r + rr][c + cc] = { cell, cs, rs, origin: rr === 0 && cc === 0 };
      }
      c += cs;
    }
    if (c > maxCols) maxCols = c;
    for (let k = 0; k < grid[r].length; k++) if (grid[r][k] && k + 1 > maxCols) maxCols = k + 1;
  }
  return { rows, grid, maxCols };
}

function computeTableWidths(table, info = analyzeTable(table)) {
  const { rows, grid, maxCols } = info;
  if (maxCols <= 1) return ['100%'];
  const isLayout = table.classList.contains('layout');
  const colLen = Array(maxCols).fill(0);
  const colMinWord = Array(maxCols).fill(2);

  for (let c = 0; c < maxCols; c++) {
    const lens = [];
    for (let r = 0; r < rows.length; r++) {
      const slot = grid[r]?.[c];
      if (!slot || !slot.origin || slot.cs !== 1) continue;
      const cell = slot.cell;
      const txt = cell.textContent.replace(/\s+/g, ' ').trim();
      if (!txt) continue;
      lens.push(txt.length);
      if (cell.tagName === 'TH' || txt.length <= 24) {
        const longestWord = txt.split(/\s+/).reduce((m, w) => Math.max(m, w.length), 0);
        colMinWord[c] = Math.max(colMinWord[c], Math.min(12, longestWord));
      }
    }
    if (lens.length) {
      lens.sort((a, b) => a - b);
      colLen[c] = lens.length <= 4 ? lens[lens.length - 1] : lens[Math.min(lens.length - 1, Math.floor(lens.length * 0.85))];
    }
  }

  const allCentered = cell => {
    const ps = [...cell.querySelectorAll('p')];
    return !cell.textContent.trim() || (ps.length > 0 && ps.every(p => p.classList.contains('center')));
  };
  const isSigLayout = isLayout && (maxCols === 2 || maxCols === 3) && (
    SIG_RE.test(table.textContent) ||
    (maxCols === 2 && (!colLen[0] || !colLen[1])) ||
    (!/socialist republic of vietnam/i.test(table.textContent) && rows.every(r => [...r.cells].every(allCentered)))
  );

  let pcts;
  if (isSigLayout) {
    pcts = Array(maxCols).fill(100 / maxCols);
  } else if (isLayout && maxCols === 2) {
    const w0 = Math.max(colLen[0], 10);
    const w1 = Math.max(colLen[1], 10);
    let p0 = (w0 / (w0 + w1)) * 100;
    const minP = colLen[0] > 18 && colLen[1] > 18 ? 36 : 28;
    p0 = Math.max(minP, Math.min(100 - minP, p0));
    pcts = [p0, 100 - p0];
  } else {
    const weights = colLen.map((len, c) => Math.max(4, Math.pow(Math.max(len, colMinWord[c], 3), 0.72)));
    const floors = colMinWord.map(mw => Math.min(100 / maxCols, Math.max(6, Math.min(14, mw * 1.15))));
    pcts = Array(maxCols).fill(0);
    const fixed = new Set();
    let remPct = 100;
    while (true) {
      let remW = 0;
      for (let c = 0; c < maxCols; c++) if (!fixed.has(c)) remW += weights[c];
      if (!remW) break;
      let clamped = false;
      for (let c = 0; c < maxCols; c++) {
        if (fixed.has(c)) continue;
        const p = (weights[c] / remW) * remPct;
        if (p < floors[c]) {
          pcts[c] = floors[c];
          remPct -= floors[c];
          fixed.add(c);
          clamped = true;
        } else {
          pcts[c] = p;
        }
      }
      if (!clamped) break;
    }
  }

  const rounded = pcts.map(p => Math.round(p * 10) / 10);
  const diff = +(100 - rounded.reduce((a, b) => a + b, 0)).toFixed(1);
  if (diff !== 0) {
    let best = 0;
    for (let i = 1; i < rounded.length; i++) if (rounded[i] > rounded[best]) best = i;
    rounded[best] = +(rounded[best] + diff).toFixed(1);
  }
  return rounded.map(p => `${p}%`);
}

function pageDimOrientation(p) {
  return p && p.w > p.h ? 'landscape' : 'portrait';
}

function resolvePageOrientations(pages, aiOrientations = null) {
  const list = pages || [];
  if (!list.length) return ['portrait'];
  return list.map((p, i) => {
    const dim = pageDimOrientation(p);
    const ratio = p && p.h ? p.w / p.h : 1;
    const item = Array.isArray(aiOrientations) ? aiOrientations[i] : null;
    const rawOrient = typeof item === 'string' ? item : item?.orientation;
    const ai = String(rawOrient || '').toLowerCase();
    const sideways = typeof item === 'object' && item !== null && typeof item.sideways === 'boolean' ? item.sideways : null;

    // Clearly landscape image (w > h by >5%): keep landscape unless AI confirms it is a sideways portrait page.
    if (ratio > 1.05) {
      if (ai === 'portrait' && sideways === true) return 'portrait';
      return 'landscape';
    }
    // Clearly portrait image (h > w by >5%): switch to landscape when AI sees a landscape/horizontal document or sideways scan.
    if (ratio < 1 / 1.05) {
      if (ai === 'landscape' || sideways === true) return 'landscape';
      return 'portrait';
    }
    return (ai === 'landscape' || ai === 'portrait') ? ai : dim;
  });
}

function orientationSummary(orients) {
  const list = Array.isArray(orients) && orients.length ? orients : ['portrait'];
  const allLand = list.every(o => o === 'landscape');
  const allPort = list.every(o => o === 'portrait');
  return allLand ? 'Landscape' : allPort ? 'Portrait' : 'Mixed';
}

function syncOrientationUI(pageOrientations, orientationMode = 'auto') {
  const sel = $('#pdf-orientation');
  if (sel) {
    const autoOpt = sel.querySelector('option[value="auto"]');
    if (autoOpt) autoOpt.textContent = `Auto (${orientationSummary(pageOrientations)})`;
    sel.value = ['auto', 'portrait', 'landscape'].includes(orientationMode) ? orientationMode : 'auto';
  }
  const preview = $('#preview');
  if (preview) {
    const isLand = orientationMode === 'landscape'
      || (orientationMode === 'auto' && Array.isArray(pageOrientations) && pageOrientations.includes('landscape'));
    preview.classList.toggle('landscape', isLand);
  }
}

function htmlForPdf(html = $('#preview').innerHTML, { pageOrientations = [], orientationMode = 'auto' } = {}) {
  const doc = parse(html);
  for (const m of doc.querySelectorAll('img,svg,picture,canvas')) {
    const p = m.closest('p,div');
    m.remove();
    if (p && !p.textContent.trim() && !p.querySelector('table,ul,ol')) p.remove();
  }
  for (const s of doc.querySelectorAll('span')) s.replaceWith(...s.childNodes);
  normalizeSignatures(doc);
  for (const t of doc.querySelectorAll('table')) {
    const info = analyzeTable(t);
    if (!info.maxCols) { t.remove(); continue; }
    // Pad ragged rows so pdfMake column counts always match widths
    for (let r = 0; r < info.rows.length; r++) {
      let endC = info.maxCols;
      while (endC > 0 && !info.grid[r][endC - 1]) endC--;
      for (let k = endC; k < info.maxCols; k++) {
        const td = doc.createElement('td');
        td.innerHTML = '&nbsp;';
        info.rows[r].append(td);
      }
    }
    const isLayout = t.classList.contains('layout');
    const widths = computeTableWidths(t, info);
    let headerRows = t.tHead ? t.tHead.rows.length : 0;
    if (!headerRows && !isLayout && info.rows.length > 1 && info.rows[0].cells.length && [...info.rows[0].cells].every(c => c.tagName === 'TH')) {
      headerRows = 1;
    }
    const cfg = { widths, dontBreakRows: true, layout: isLayout ? 'docLayout' : 'docGrid' };
    if (headerRows > 0) cfg.headerRows = headerRows;
    t.setAttribute('data-pdfmake', JSON.stringify(cfg));
  }
  const groups = [];
  for (const pb of [...doc.querySelectorAll('div.page-break')]) {
    if (!pb.isConnected) continue;
    let orient = pb.classList.contains('landscape') ? 'landscape'
      : pb.classList.contains('portrait') ? 'portrait' : '';
    const run = [pb];
    let next = pb.nextElementSibling;
    while (next && next.matches('div.page-break')) {
      if (next.classList.contains('landscape')) orient = 'landscape';
      else if (next.classList.contains('portrait')) orient = 'portrait';
      run.push(next);
      next = next.nextElementSibling;
    }
    groups.push({ next, orient });
    for (const el of run) el.remove();
  }
  const allowMixed = orientationMode === 'auto';
  const useFallback = allowMixed && pageOrientations.length > 1 && groups.length === pageOrientations.length - 1;
  groups.forEach((g, idx) => {
    if (!g.next) return;
    g.next.classList.add('pdf-pagebreak-before');
    if (!allowMixed) return;
    const orient = g.orient || (useFallback ? pageOrientations[idx + 1] : '');
    if (orient === 'landscape' || orient === 'portrait') g.next.classList.add('pdf-orient-' + orient);
  });
  for (const td of doc.querySelectorAll('td,th')) if (!td.textContent.trim()) td.innerHTML = '&nbsp;';
  return doc.body.innerHTML;
}

const FIT = [
  // Stage 0: normal default (untouched 12pt)
  { fs: 12, lh: 1.18, mgX: 56, mgY: 50, pGap: 4.5, hGap: 8, cellPadY: 3, tblGap: 5 },
  // Stage 1: keep 12pt font unchanged; tighten margins, line-height & spacing first
  { fs: 12, lh: 1.15, mgX: 48, mgY: 42, pGap: 3.5, hGap: 6, cellPadY: 2.5, tblGap: 4 },
  { fs: 12, lh: 1.12, mgX: 42, mgY: 34, pGap: 2.5, hGap: 5, cellPadY: 2, tblGap: 3 },
  { fs: 12, lh: 1.08, mgX: 36, mgY: 28, pGap: 2, hGap: 4, cellPadY: 1.5, tblGap: 2.5 },
  // Stage 2: only if Stage 1 still overflows or leaves an orphan tail
  { fs: 11.5, lh: 1.10, mgX: 36, mgY: 28, pGap: 2.5, hGap: 4, cellPadY: 2, tblGap: 3 },
  { fs: 11, lh: 1.08, mgX: 34, mgY: 26, pGap: 2, hGap: 4, cellPadY: 1.5, tblGap: 2.5 },
  { fs: 10.5, lh: 1.06, mgX: 32, mgY: 24, pGap: 2, hGap: 3.5, cellPadY: 1.5, tblGap: 2 },
  { fs: 10, lh: 1.05, mgX: 30, mgY: 24, pGap: 1.5, hGap: 3, cellPadY: 1.5, tblGap: 2 },
  { fs: 9.5, lh: 1.04, mgX: 28, mgY: 22, pGap: 1.5, hGap: 3, cellPadY: 1, tblGap: 2 },
  { fs: 9, lh: 1.03, mgX: 28, mgY: 22, pGap: 1, hGap: 2.5, cellPadY: 1, tblGap: 1.5 }
];

function nodeText(n) {
  if (!n) return '';
  if (typeof n === 'string') return n;
  if (Array.isArray(n)) return n.map(nodeText).join('');
  if (typeof n.text === 'string') return n.text;
  if (Array.isArray(n.text)) return n.text.map(nodeText).join('');
  if (Array.isArray(n.stack)) return n.stack.map(nodeText).join('\n');
  if (n.table?.body) return n.table.body.map(r => r.map(nodeText).join(' ')).join('\n');
  return '';
}

const hasStyle = (n, s) => (Array.isArray(n?.style) ? n.style.includes(s) : n?.style === s);
const alignOf = n => (hasStyle(n, 'right') ? 'right' : hasStyle(n, 'center') ? 'center' : (n?.alignment || ''));
function takeBreak(n) {
  if (!hasStyle(n, 'pdf-pagebreak-before')) return false;
  if (Array.isArray(n.style)) n.style = n.style.filter(s => s !== 'pdf-pagebreak-before');
  else delete n.style;
  return true;
}
function takeOrient(n) {
  const o = hasStyle(n, 'pdf-orient-landscape') ? 'landscape'
    : hasStyle(n, 'pdf-orient-portrait') ? 'portrait' : null;
  if (!o) return null;
  if (Array.isArray(n.style)) n.style = n.style.filter(s => s !== 'pdf-orient-landscape' && s !== 'pdf-orient-portrait');
  else delete n.style;
  return o;
}

function isHeadingNode(n) {
  if (!n || n.id === '__end__' || n.table || n.unbreakable) return false;
  if (['H1', 'H2', 'H3'].includes(n.nodeName)) return true;
  if (n.nodeName !== 'P') return false;
  const txt = nodeText(n).replace(/\s+/g, ' ').trim();
  if (!txt || txt.length > 110) return false;
  if (n.bold) return true;
  if (Array.isArray(n.text) && n.text.length) {
    return n.text.every(part => (typeof part === 'string' ? !part.trim() : part.bold || !String(part.text || '').trim()));
  }
  return false;
}

function tunePdfNodes(nodes, fit, initialOrientation = 'portrait') {
  const cellGap = Math.max(1, +(fit.pGap * 0.45).toFixed(1));
  const sigGap = Math.round(fit.pGap * 1.8);
  const fixNode = (n, stripBreak = false) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const ch of n) fixNode(ch, stripBreak); return; }
    if (stripBreak) { takeBreak(n); takeOrient(n); }
    else { const o = takeOrient(n); if (o) n.pageOrientation = o; }
    if (n.table?.body) {
      for (const row of n.table.body) {
        for (const cell of row) {
          if (!cell || typeof cell !== 'object') continue;
          takeBreak(cell);
          takeOrient(cell);
          const list = Array.isArray(cell.stack) ? cell.stack : [cell];
          list.forEach((ch, idx) => {
            fixNode(ch, true);
            if (ch && typeof ch === 'object' && ch.nodeName === 'P') {
              const isSig = /^\s*\(\s*signed(?:\s+and\s+sealed)?\s*\)\s*$/i.test(nodeText(ch));
              ch.margin = isSig
                ? [0, idx === 0 ? 0 : sigGap, 0, idx === list.length - 1 ? 0 : sigGap]
                : [0, 0, 0, idx === list.length - 1 ? 0 : cellGap];
            } else if (idx === list.length - 1 && ch && typeof ch === 'object' && Array.isArray(ch.margin)) {
              ch.margin = [ch.margin[0] || 0, ch.margin[1] || 0, ch.margin[2] || 0, 0];
            }
          });
        }
      }
    }
    for (const k of ['stack', 'ul', 'ol', 'columns', 'text']) {
      if (Array.isArray(n[k])) fixNode(n[k], true);
    }
  };

  for (const n of nodes) fixNode(n);

  const out = [];
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (hasStyle(n, 'layout') && n.table?.body?.length <= 4 && nodeText(n).length <= 700) {
      const brk = takeBreak(n);
      const orient = n.pageOrientation;
      if (orient) delete n.pageOrientation;
      out.push({ stack: [n], unbreakable: true, ...(brk ? { style: ['pdf-pagebreak-before'] } : {}), ...(orient ? { pageOrientation: orient } : {}) });
      continue;
    }
    if (!n.table && n.nodeName === 'P' && SIG_RE.test(nodeText(n))) {
      const align = alignOf(n);
      const pre = [];
      if (!hasStyle(n, 'pdf-pagebreak-before') && !n.pageOrientation) {
        for (let b = 0; b < 2 && out.length; b++) {
          const prev = out[out.length - 1];
          if (!prev || prev.nodeName !== 'P' || prev.unbreakable || nodeText(prev).trim().length > 120 || alignOf(prev) !== align) break;
          pre.unshift(out.pop());
          if (hasStyle(prev, 'pdf-pagebreak-before') || prev.pageOrientation) break;
        }
      }
      const post = [];
      for (let f = 1; f <= 2 && i + f < nodes.length; f++) {
        const nxt = nodes[i + f];
        if (!nxt || nxt.nodeName !== 'P' || nodeText(nxt).trim().length > 100 || hasStyle(nxt, 'pdf-pagebreak-before') || nxt.pageOrientation || alignOf(nxt) !== align) break;
        if (isHeadingNode(nxt) && nodes[i + f + 1]?.table) break;
        post.push(nxt);
      }
      const group = [...pre, n, ...post];
      const totalLen = group.reduce((s, x) => s + nodeText(x).length, 0);
      if (totalLen <= 400) {
        const brk = takeBreak(group[0]);
        const orient = group[0].pageOrientation;
        if (orient) delete group[0].pageOrientation;
        out.push({ stack: group, unbreakable: true, ...(brk ? { style: ['pdf-pagebreak-before'] } : {}), ...(orient ? { pageOrientation: orient } : {}) });
        i += post.length;
      } else {
        out.push(...pre, n);
      }
      continue;
    }
    if (isHeadingNode(n)) {
      n.style = [...(Array.isArray(n.style) ? n.style : n.style ? [n.style] : []), '__heading'];
    }
    out.push(n);
  }
  let curOrient = initialOrientation;
  for (let i = 0; i < out.length; i++) {
    const item = out[i];
    const orient = item.pageOrientation;
    if (!orient) continue;
    if (i === 0 || orient === curOrient) {
      delete item.pageOrientation;
    } else {
      takeBreak(item);
      item.pageBreak = 'before';
      curOrient = orient;
    }
  }
  out.push({ canvas: [{ type: 'rect', x: 0, y: 0, w: 0, h: 0 }], margin: [0, 0, 0, 0], id: '__end__' });
  return out;
}

function makeEnglishPdf(level = 0, html = $('#preview').innerHTML, baseName = state.baseName, { withMeta = false, pageOrientations = null, orientationMode = 'auto' } = {}) {
  const fit = FIT[level] || FIT[0];
  const orients = Array.isArray(pageOrientations) && pageOrientations.length
    ? pageOrientations
    : (state.pageOrientations.length ? state.pageOrientations : resolvePageOrientations(state.pages));
  const initialOrientation = orientationMode === 'landscape' ? 'landscape'
    : orientationMode === 'portrait' ? 'portrait'
    : (orients[0] === 'landscape' ? 'landscape' : 'portrait');
  const raw = htmlToPdfmake(htmlForPdf(html, { pageOrientations: orients, orientationMode }), {
    removeExtraBlanks: true,
    defaultStyles: {
      h1: { fontSize: fit.fs + 3.5, bold: true, alignment: 'center', margin: [0, fit.hGap, 0, fit.hGap] },
      h2: { fontSize: fit.fs + 1.5, bold: true, alignment: 'center', margin: [0, +(fit.hGap * 0.85).toFixed(1), 0, fit.pGap + 1] },
      h3: { fontSize: fit.fs + 0.5, bold: true, margin: [0, +(fit.hGap * 0.7).toFixed(1), 0, fit.pGap] },
      p: { margin: [0, 0, 0, fit.pGap] },
      td: { margin: [0, 0, 0, 0] },
      th: { bold: true, fillColor: '#f2f2f2', alignment: 'center', margin: [0, 0, 0, 0] },
      ul: { margin: [0, 0, 0, fit.pGap], marginLeft: 6 },
      ol: { margin: [0, 0, 0, fit.pGap], marginLeft: 6 },
      table: { margin: [0, 0, 0, fit.tblGap] }
    }
  });
  const content = tunePdfNodes(raw, fit, initialOrientation);
  const tableLayouts = {
    docGrid: {
      hLineWidth: () => 0.6,
      vLineWidth: () => 0.6,
      hLineColor: () => '#555555',
      vLineColor: () => '#555555',
      paddingLeft: () => 4,
      paddingRight: () => 4,
      paddingTop: () => fit.cellPadY,
      paddingBottom: () => fit.cellPadY
    },
    docLayout: {
      hLineWidth: () => 0,
      vLineWidth: () => 0,
      paddingLeft: i => (i === 0 ? 0 : 4),
      paddingRight: (i, node) => (i === (node.table?.widths?.length || 1) - 1 ? 0 : 4),
      paddingTop: () => Math.max(1, +(fit.cellPadY - 0.5).toFixed(1)),
      paddingBottom: () => Math.max(1, +(fit.cellPadY - 0.5).toFixed(1))
    }
  };
  pdfMake.vfs = fontsVfs();
  pdfMake.fonts = { Serif: { normal: 'Serif-Regular.ttf', bold: 'Serif-Bold.ttf', italics: 'Serif-Italic.ttf', bolditalics: 'Serif-BoldItalic.ttf' } };
  pdfMake.tableLayouts = tableLayouts;
  const mgY = initialOrientation === 'landscape' ? Math.max(20, Math.round(fit.mgY * 0.84)) : fit.mgY;
  let endPos = null, lastPageExplicit = false;
  const def = {
    pageSize: 'A4',
    pageOrientation: initialOrientation,
    pageMargins: [fit.mgX + 4, mgY, fit.mgX, mgY],
    info: { title: baseName + ' (English translation)' },
    defaultStyle: { font: 'Serif', fontSize: fit.fs, lineHeight: fit.lh },
    styles: { center: { alignment: 'center' }, right: { alignment: 'right' }, justify: { alignment: 'justify' } },
    content,
    pageBreakBefore: (n, following, nextPage, prev) => {
      const curPage = n.startPosition?.pageNumber;
      const prevSamePage = prev.some(x => x.startPosition?.pageNumber === curPage);
      if (n.id === '__end__') {
        if (n.startPosition) {
          endPos = n.startPosition;
          lastPageExplicit = prev.some(x => (hasStyle(x, 'pdf-pagebreak-before') || x.pageBreak === 'before') && x.startPosition?.pageNumber === curPage);
        }
        return false;
      }
      if (hasStyle(n, 'pdf-pagebreak-before') && prevSamePage) return true;
      if (
        hasStyle(n, '__heading') &&
        prevSamePage &&
        !following.some(x => x.id !== '__end__' && !x.table && !hasStyle(x, 'html-th')) &&
        nextPage.some(x => x.id !== '__end__')
      ) {
        return true;
      }
      return false;
    }
  };
  return new Promise((ok, fail) => {
    try {
      pdfMake.createPdf(def, tableLayouts).getBuffer(b => {
        const bytes = new Uint8Array(b);
        if (!withMeta) ok(bytes);
        else ok({
          bytes,
          pageCount: endPos?.pageNumber || 1,
          lastPageRatio: endPos ? endPos.verticalRatio : 1,
          lastPageExplicit,
          level,
          fontSize: fit.fs,
          orientation: initialOrientation
        });
      });
    } catch (e) { fail(e); }
  });
}

function isA4(w, h) {
  const [a, b] = [Math.min(w, h), Math.max(w, h)];
  return Math.abs(a - A4[0]) / A4[0] < 0.03 && Math.abs(b - A4[1]) / A4[1] < 0.03;
}

async function addImagePage(out, page, sourceKind = state.source.kind) {
  const jpg = await out.embedJpg(b64ToBytes(page.dataUrl.split(',')[1]));
  const landscape = page.w > page.h;
  const [W, H] = landscape ? [A4[1], A4[0]] : A4;
  const m = sourceKind === 'pdf' ? 0 : 18;
  const s = Math.min((W - 2 * m) / page.w, (H - 2 * m) / page.h);
  const p = out.addPage([W, H]);
  p.drawImage(jpg, { x: (W - page.w * s) / 2, y: (H - page.h * s) / 2, width: page.w * s, height: page.h * s });
}

async function buildFinalPdf(ctx = null) {
  const pages = ctx ? ctx.pages : state.pages;
  const source = ctx ? ctx.source : state.source;
  const baseName = ctx ? ctx.baseName : state.baseName;
  const html = ctx ? ctx.html : $('#preview').innerHTML;
  const pageOrientations = ctx
    ? (Array.isArray(ctx.pageOrientations) && ctx.pageOrientations.length ? ctx.pageOrientations : resolvePageOrientations(pages))
    : (state.pageOrientations.length ? state.pageOrientations : resolvePageOrientations(pages));
  const orientationMode = ctx ? (ctx.orientationMode || 'auto') : (state.orientationMode || 'auto');
  const { PDFDocument } = PDFLib;
  const out = await PDFDocument.create();

  const origPages = Math.max(1, pages.length);
  const isOrphanTail = r => r.pageCount > 1 && !r.lastPageExplicit && r.lastPageRatio < 0.16;
  const tryLevel = async lv => {
    const r = await makeEnglishPdf(lv, html, baseName, { withMeta: true, pageOrientations, orientationMode });
    const pdf = await PDFDocument.load(r.bytes);
    return { ...r, pageCount: pdf.getPageCount(), pdf };
  };

  let best = await tryLevel(0);
  if (best.pageCount > origPages || isOrphanTail(best)) {
    const targetPages = Math.min(origPages, isOrphanTail(best) ? best.pageCount - 1 : origPages);
    const better = (a, b) => {
      if (a.pageCount !== b.pageCount) return a.pageCount < b.pageCount;
      const ao = isOrphanTail(a) ? 1 : 0, bo = isOrphanTail(b) ? 1 : 0;
      if (ao !== bo) return ao < bo;
      return false;
    };
    for (let lv = 1; lv < FIT.length; lv++) {
      const r = await tryLevel(lv);
      if (better(r, best)) best = r;
      if (r.pageCount <= targetPages && !isOrphanTail(r)) { best = r; break; }
    }
  }
  state.lastFit = { level: best.level, fontSize: best.fontSize, pageCount: best.pageCount, lastPageRatio: best.lastPageRatio, orientation: best.orientation };
  const en = best.pdf;
  for (const p of await out.copyPages(en, en.getPageIndices())) out.addPage(p);
  // Vietnamese original below the English
  let orig = null;
  if (source.kind === 'pdf') { try { orig = await PDFDocument.load(source.bytes, { ignoreEncryption: true }); } catch { orig = null; } }
  for (let i = 0; i < pages.length; i++) {
    const op = orig?.getPage(i);
    if (op && isA4(op.getWidth(), op.getHeight())) {
      try { const [c] = await out.copyPages(orig, [i]); out.addPage(c); continue; } catch {}
    }
    await addImagePage(out, pages[i], source.kind);
  }
  out.setTitle(baseName + ' — English / Vietnamese');
  return out.save();
}

// ---------- UI flow ----------
function openSettings() { $('#settings').open = true; renderModelOrder(); $('#settings').scrollIntoView({ behavior: 'smooth' }); }
function fail(e) { setPhase('error'); status(e.message, 'err'); console.error(e); $('#go').disabled = false; }

async function onTranslate() {
  batch.inspectId = null;
  show('#batch', false);
  show('#result-batch-bar', false);
  $('#result-title').textContent = 'English translation';
  $('#go').disabled = true; setPhase('working'); state.log = [];
  for (const id of ['#review', '#checks', '#result', '#done', '#models-used']) show(id, false);
  try {
    const r = await readDocument();
    state.pageOrientations = resolvePageOrientations(state.pages, r.page_orientations);
    state.orientationMode = 'auto';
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
    syncOrientationUI(state.pageOrientations, state.orientationMode);
    const nums = numberCheck(textOf(state.viHtml), textOf($('#preview').innerHTML));
    renderChecks(nums, fixInfo);
    renderModelsUsed();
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

function renderChecks(nums, fixInfo, questions = []) {
  const li = t => `<li>${t}</li>`;
  $('#unclear-list').innerHTML = questions.map(q => li(
    `${q.cropUrl ? `<img src="${q.cropUrl}" alt="Unclear area on page ${esc(q.page)}">` : ''}` +
    `<b>Page ${esc(q.page)}:</b> ${esc(q.question)}` +
    `<span class="ctx">Read as: “${esc(q.read_as)}”</span>`
  )).join('');
  show('#unclear-box', questions.length > 0);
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

function renderModelsUsed(log = state.log) {
  const box = $('#models-used');
  const runs = (log || []).filter(l => l.ok !== false);
  if (!runs.length) { box.innerHTML = ''; show('#models-used', false); return; }
  const items = runs.map(l => {
    const pName = PROVIDERS[l.provider]?.name || l.provider;
    const alt = l.requested && l.model !== l.requested ? ` <span class="meta">(via ${esc(l.requested)})</span>` : '';
    const sw = l.skipped?.length
      ? ` <span class="meta">after ${l.skipped.map(s => `${PROVIDERS[s.provider]?.name || s.provider} ${esc(s.model)}: ${esc(s.why)}`).join('; ')}</span>`
      : '';
    return `<li><span class="step-name">${esc(l.step || l.label)}</span><span class="badge ${esc(l.provider)}">${esc(pName)}</span><span class="m-id">${esc(l.model)}</span>${alt}<span class="meta">${l.secs} s</span>${sw}</li>`;
  }).join('');
  box.innerHTML = `<h3>AI models used</h3><ul>${items}</ul>`;
  show('#models-used', true);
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

// ---------- Multi-file batch queue ----------
const batch = { items: [], running: false, active: 0, fatalError: '', stopRequested: false, inspectId: null, nextId: 1 };

function updateBatchCardProgress(job) {
  const el = $(`#batch-item-${job.id} .b-progress`);
  if (el) el.textContent = job.progress;
}

function renderBatch() {
  const sec = $('#batch');
  if (!batch.items.length) {
    sec.hidden = true;
    $('#batch-list').innerHTML = '';
    return;
  }
  sec.hidden = false;
  const total = batch.items.length;
  const doneCount = batch.items.filter(j => j.status === 'done').length;
  const warnCount = batch.items.filter(j => j.status === 'done' && j.hasWarnings).length;
  const errCount = batch.items.filter(j => j.status === 'error').length;
  const queuedCount = batch.items.filter(j => j.status === 'queued').length;
  const waitCount = queuedCount + batch.items.filter(j => j.status === 'stopped').length;

  $('#batch-title').textContent = `Files (${doneCount} of ${total} completed)`;
  const parts = [];
  if (batch.running) parts.push('Translating all files at once — each file appears below as soon as it is ready.');
  else if (doneCount === total && total > 0) parts.push('All files are ready.');
  if (warnCount) parts.push(`${warnCount} with warnings`);
  if (errCount) parts.push(`${errCount} failed`);
  if (!batch.running && waitCount) parts.push(`${waitCount} waiting`);
  $('#batch-summary').textContent = parts.join(' · ');

  const stopBtn = $('#batch-stop');
  stopBtn.hidden = !batch.running || !queuedCount;
  stopBtn.disabled = batch.stopRequested;
  stopBtn.textContent = batch.stopRequested ? 'Stopping…' : 'Stop remaining';
  $('#batch-resume').hidden = batch.running || !waitCount;
  $('#batch-clear').disabled = batch.running;

  const listEl = $('#batch-list');
  listEl.innerHTML = '';
  for (const job of batch.items) {
    const li = document.createElement('li');
    li.id = `batch-item-${job.id}`;
    const cls = ['b-item'];
    if (job.status === 'working') cls.push('active');
    else if (job.status === 'done') cls.push(job.hasWarnings ? 'warn' : 'done');
    else if (job.status === 'error') cls.push('err');
    li.className = cls.join(' ');

    const top = document.createElement('div');
    top.className = 'b-top';
    const pagesHtml = job.pageCount ? `<span class="badge">${job.pageCount} p.</span>` : '';
    let stBadge = '<span class="badge">Waiting</span>';
    if (job.status === 'working') stBadge = '<span class="badge gemini">Working…</span>';
    else if (job.status === 'done') stBadge = job.hasWarnings ? '<span class="badge warn">Ready · check warnings</span>' : '<span class="badge ok">Ready</span>';
    else if (job.status === 'error') stBadge = '<span class="badge err">Failed</span>';
    else if (job.status === 'stopped') stBadge = '<span class="badge">Stopped</span>';

    const title = document.createElement('div');
    title.className = 'b-title';
    title.innerHTML = `<span class="b-name">${esc(job.displayName)}</span>${pagesHtml}${stBadge}`;
    top.append(title);

    if (job.status === 'queued') {
      const rm = document.createElement('button');
      rm.type = 'button'; rm.className = 'sec b-rm'; rm.textContent = '×';
      rm.title = 'Remove from queue'; rm.setAttribute('aria-label', `Remove ${job.displayName}`);
      rm.addEventListener('click', () => {
        const idx = batch.items.indexOf(job);
        if (idx >= 0 && job.status === 'queued') { batch.items.splice(idx, 1); renderBatch(); }
      });
      top.append(rm);
    }
    li.append(top);

    if (job.status === 'working') {
      const p = document.createElement('p');
      p.className = 'b-meta b-progress';
      p.textContent = job.progress || 'Starting…';
      li.append(p);
    } else if (job.status === 'done') {
      if (job.hasWarnings) {
        const w = [];
        if (!job.questionsReviewed && job.questions.length) w.push(`${job.questions.length} unclear part(s)`);
        if (job.checks.nums.length) w.push(`${job.checks.nums.length} number mismatch(es)`);
        if (job.checks.fixInfo.notDone.length) w.push(`${job.checks.fixInfo.notDone.length} suggested fix(es)`);
        if (w.length) {
          const wp = document.createElement('p');
          wp.className = 'b-meta';
          wp.textContent = w.join(' · ');
          li.append(wp);
        }
      }
      const runs = job.log.filter(l => l.ok !== false);
      if (runs.length) {
        const keys = [...new Set(runs.map(l => `${PROVIDERS[l.provider]?.name || l.provider} ${l.model}`))];
        const mp = document.createElement('p');
        mp.className = 'b-meta';
        mp.textContent = keys.length === 1
          ? `AI: ${keys[0]}`
          : `AI: ${runs.map(l => `${l.step}: ${PROVIDERS[l.provider]?.name || l.provider} ${l.model}`).join(' · ')}`;
        li.append(mp);
      }
      const actions = document.createElement('div');
      actions.className = 'b-actions';
      let canShare = false;
      try { canShare = !!(job.pdfFile && navigator.canShare?.({ files: [job.pdfFile] })); } catch {}
      if (canShare) {
        const sh = document.createElement('button');
        sh.type = 'button'; sh.textContent = 'Share PDF';
        sh.addEventListener('click', async () => {
          try { await navigator.share({ files: [job.pdfFile], title: job.pdfFile.name }); }
          catch (e) { if (e.name !== 'AbortError') status('Sharing did not work here. Use Download instead.', 'warn'); }
        });
        actions.append(sh);
      }
      const dl = document.createElement('a');
      dl.className = canShare ? 'btn sec' : 'btn';
      dl.href = job.pdfUrl; dl.download = job.pdfFile.name; dl.textContent = 'Download';
      const op = document.createElement('a');
      op.className = 'btn sec';
      op.href = job.pdfUrl; op.target = '_blank'; op.rel = 'noopener'; op.textContent = 'Open';
      const insp = document.createElement('button');
      insp.type = 'button'; insp.className = 'sec';
      insp.textContent = job.hasWarnings ? 'Review warnings' : 'View / Edit';
      insp.addEventListener('click', () => inspectBatchJob(job.id));
      actions.append(dl, op, insp);
      li.append(actions);
    } else if (job.status === 'error' || job.status === 'stopped') {
      if (job.error) {
        const ep = document.createElement('p');
        ep.className = 'b-err';
        ep.textContent = job.error;
        li.append(ep);
      }
      if (!job.initError) {
        const actions = document.createElement('div');
        actions.className = 'b-actions';
        const rt = document.createElement('button');
        rt.type = 'button'; rt.className = 'sec'; rt.textContent = 'Retry';
        rt.addEventListener('click', () => {
          job.status = 'queued'; job.error = ''; job.progress = '';
          runBatchQueue();
        });
        actions.append(rt);
        li.append(actions);
      }
    }
    listEl.append(li);
  }
}

async function processBatchJob(job) {
  const setProg = msg => { job.progress = msg; updateBatchCardProgress(job); };
  job.status = 'working';
  job.error = '';
  job.log = [];
  job.questions = [];
  job.questionsReviewed = false;
  job.progress = 'Loading file…';
  renderBatch();

  const doc = await loadDocumentFiles(job.files, setProg);
  job.pageCount = doc.pages.length;
  renderBatch();

  const r = await readDocument(doc.pages, { log: job.log, onProgress: setProg });
  job.pageOrientations = resolvePageOrientations(doc.pages, r.page_orientations);
  job.orientationMode = 'auto';
  const viSanitized = sanitize(r.html, false);
  const viDoc = parse(viSanitized);
  const validQs = (r.questions || []).filter(q => viDoc.querySelector(`span.q[data-id="${CSS.escape(q.id)}"]`));
  job.questions = validQs.map(q => {
    const span = viDoc.querySelector(`span.q[data-id="${CSS.escape(q.id)}"]`);
    const crop = cropBox(q.page, q.box, 0.3, doc.pages);
    return { id: q.id, page: q.page, question: q.question, read_as: span ? span.textContent : (q.read_as || ''), cropUrl: crop ? crop.url : null };
  });
  for (const s of viDoc.querySelectorAll('span.q')) s.replaceWith(...s.childNodes);
  job.viHtml = viDoc.body.innerHTML;

  let en = await translateHtml(job.viHtml, { log: job.log, onProgress: setProg });
  let fixInfo = { done: [], notDone: [] };
  if ($('#double-check').checked) {
    const fixes = await reviewHtml(job.viHtml, en, { log: job.log, onProgress: setProg });
    fixInfo = applyFixes(en, fixes);
    en = fixInfo.html;
  }
  job.enHtml = sanitize(en, true);
  const nums = numberCheck(textOf(job.viHtml), textOf(job.enHtml));
  job.checks = { nums, fixInfo };
  job.hasWarnings = job.questions.length > 0 || nums.length > 0 || fixInfo.notDone.length > 0;

  setProg('Making the PDF…');
  const bytes = await buildFinalPdf({ pages: doc.pages, source: doc.source, baseName: job.baseName, html: job.enHtml, pageOrientations: job.pageOrientations, orientationMode: job.orientationMode });
  if (job.pdfUrl) URL.revokeObjectURL(job.pdfUrl);
  job.pdfUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  job.pdfFile = new File([bytes], `${job.baseName}_VI-EN.pdf`, { type: 'application/pdf' });
  job.status = 'done';
  job.progress = '';
  renderBatch();
}

async function runBatchQueue() {
  if (!hasAnyKey()) {
    openSettings();
    status('Add a Gemini or OpenRouter API key first (Settings, at the bottom of the page).', 'err');
    renderBatch();
    return;
  }
  const toStart = batch.items.filter(j => j.status === 'queued');
  if (!toStart.length) return;
  if (!batch.active) batch.fatalError = '';
  for (const job of toStart) job.status = 'working';
  batch.active += toStart.length;
  batch.running = true;
  batch.stopRequested = false;
  setPhase('working');
  renderBatch();

  const updateBatchStatus = () => {
    const w = batch.items.filter(j => j.status === 'working').length;
    const d = batch.items.filter(j => j.status === 'done').length;
    if (w) status(`Translating ${w} file${w > 1 ? 's' : ''} at once (${d} of ${batch.items.length} done)…`);
  };
  updateBatchStatus();
  try { await getCombinedChain({ needGemini: !!providerKey('gemini'), needOr: !!providerKey('openrouter') }); } catch {}

  await Promise.all(toStart.map(async job => {
    try {
      await processBatchJob(job);
    } catch (e) {
      job.status = 'error';
      job.error = e.message;
      job.progress = '';
      console.error(e);
      renderBatch();
      if (e.stopBatch) batch.fatalError = e.message;
    } finally {
      batch.active--;
      updateBatchStatus();
    }
  }));

  if (batch.active > 0) return;
  batch.running = false;
  const stoppedByFatal = batch.fatalError;
  batch.fatalError = '';

  const doneCount = batch.items.filter(j => j.status === 'done').length;
  const errCount = batch.items.filter(j => j.status === 'error').length;
  if (stoppedByFatal) {
    setPhase('error');
    status(stoppedByFatal, 'err');
  } else if (doneCount > 0) {
    setPhase('done');
    status(errCount ? `Finished: ${doneCount} ready, ${errCount} failed.` : `All ${doneCount} file${doneCount > 1 ? 's' : ''} ready!`, errCount ? 'warn' : 'ok');
  } else if (errCount > 0) {
    setPhase('error');
    status('Could not translate the selected files. See details below.', 'err');
  } else {
    setPhase('idle');
    status('Stopped remaining files.', 'warn');
  }
  renderBatch();
}

function enqueueBatchJobs(jobs) {
  for (const spec of jobs) {
    batch.items.push({
      id: batch.nextId++,
      files: spec.files,
      baseName: spec.baseName,
      displayName: spec.displayName,
      status: spec.initError ? 'error' : 'queued',
      progress: '',
      error: spec.initError || '',
      pageCount: 0,
      pageOrientations: [],
      orientationMode: 'auto',
      viHtml: '',
      enHtml: '',
      questions: [],
      questionsReviewed: false,
      checks: { nums: [], fixInfo: { done: [], notDone: [] } },
      hasWarnings: false,
      log: [],
      pdfUrl: null,
      pdfFile: null,
      initError: spec.initError || ''
    });
  }
  show('#done', false);
  show('#review', false);
  show('#picked', false);
  $('#go').disabled = true;
  renderBatch();
  $('#batch').scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (batch.items.some(j => j.status === 'queued')) runBatchQueue();
}

function inspectBatchJob(id) {
  const job = batch.items.find(j => j.id === id);
  if (!job || job.status !== 'done') return;
  batch.inspectId = job.id;
  show('#done', false);
  show('#review', false);
  $('#result-title').textContent = `English translation — ${job.baseName}`;
  show('#result-batch-bar', true);
  $('#preview').innerHTML = job.enHtml;
  $('#vi-preview').innerHTML = job.viHtml;
  syncOrientationUI(job.pageOrientations, job.orientationMode);
  renderChecks(job.checks.nums, job.checks.fixInfo, job.questions);
  renderModelsUsed(job.log);
  show('#result', true);
  show('#checks', job.hasWarnings);
  (job.hasWarnings ? $('#checks') : $('#result')).scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function closeBatchInspect() {
  batch.inspectId = null;
  show('#result-batch-bar', false);
  show('#result', false);
  show('#checks', false);
  $('#result-title').textContent = 'English translation';
}

async function remakeBatchJobPdf(job) {
  const btn1 = $('#result-remake'), btn2 = $('#make-pdf');
  btn1.disabled = true; btn2.disabled = true;
  try {
    if (!batch.running) status(`Updating PDF for ${job.baseName}…`);
    job.enHtml = $('#preview').innerHTML;
    const nums = numberCheck(textOf(job.viHtml), textOf(job.enHtml));
    job.checks = { nums, fixInfo: job.checks.fixInfo };
    job.questionsReviewed = true;
    job.hasWarnings = nums.length > 0 || job.checks.fixInfo.notDone.length > 0;
    const doc = await loadDocumentFiles(job.files, () => {});
    const bytes = await buildFinalPdf({ pages: doc.pages, source: doc.source, baseName: job.baseName, html: job.enHtml, pageOrientations: job.pageOrientations, orientationMode: job.orientationMode });
    if (job.pdfUrl) URL.revokeObjectURL(job.pdfUrl);
    job.pdfUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    job.pdfFile = new File([bytes], `${job.baseName}_VI-EN.pdf`, { type: 'application/pdf' });
    renderChecks(job.checks.nums, job.checks.fixInfo, job.questions);
    show('#checks', job.hasWarnings);
    renderBatch();
    if (!batch.running) status(`Updated PDF for ${job.baseName}.`, 'ok');
  } catch (e) {
    status(`Could not remake PDF for ${job.baseName}: ${e.message}`, 'err');
    console.error(e);
  } finally {
    btn1.disabled = false; btn2.disabled = false;
  }
}

// ---------- Settings & model order UI ----------
let uiChain = [];
function orderMsg(msg = '') { const el = $('#order-msg'); el.textContent = msg; el.hidden = !msg; }

function paintModelOrder() {
  const listEl = $('#model-list');
  listEl.innerHTML = '';
  uiChain.forEach((m, idx) => {
    const hasKey = !!providerKey(m.p);
    const spent = isSpentToday(m);
    const li = document.createElement('li');
    li.className = [!m.enabled ? 'off' : '', !hasKey ? 'nokey' : ''].filter(Boolean).join(' ');

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = m.enabled;
    cb.setAttribute('aria-label', `Enable ${m.id}`);
    cb.addEventListener('change', () => {
      const dis = loadDisabled();
      if (cb.checked) dis.delete(m.key); else dis.add(m.key);
      saveDisabled(dis);
      m.enabled = cb.checked;
      li.classList.toggle('off', !m.enabled);
    });

    const info = document.createElement('div');
    info.className = 'm-info';
    const badges = [`<span class="badge ${esc(m.p)}">${esc(PROVIDERS[m.p].name)}</span>`];
    if (!m.vision) badges.push('<span class="badge">text only</span>');
    if (!hasKey) badges.push('<span class="badge">no key</span>');
    if (spent) badges.push('<span class="badge warn">limit reached today</span>');
    info.innerHTML = `<span class="m-id">${esc(m.id)}</span>${badges.join('')}`;

    const btns = document.createElement('div');
    btns.className = 'm-btns';
    const up = document.createElement('button');
    up.type = 'button'; up.className = 'sec'; up.dataset.dir = 'up'; up.textContent = '↑'; up.title = 'Move up';
    up.setAttribute('aria-label', `Move ${m.id} up`);
    up.disabled = idx === 0;
    up.addEventListener('click', () => moveModel(idx, -1, 'up'));

    const dn = document.createElement('button');
    dn.type = 'button'; dn.className = 'sec'; dn.dataset.dir = 'down'; dn.textContent = '↓'; dn.title = 'Move down';
    dn.setAttribute('aria-label', `Move ${m.id} down`);
    dn.disabled = idx === uiChain.length - 1;
    dn.addEventListener('click', () => moveModel(idx, 1, 'down'));

    btns.append(up, dn);
    if (m.custom) {
      const rm = document.createElement('button');
      rm.type = 'button'; rm.className = 'sec'; rm.textContent = '×'; rm.title = 'Remove custom model';
      rm.setAttribute('aria-label', `Remove ${m.id}`);
      rm.addEventListener('click', () => removeCustomModel(idx));
      btns.append(rm);
    }
    li.append(cb, info, btns);
    listEl.append(li);
  });
  $('#clear-spent').hidden = !hasAnySpentToday();
}

async function renderModelOrder(force = false) {
  if (force) { geminiModelsCache = null; orModelsCache = null; }
  uiChain = await getCombinedChain({ needGemini: true, needOr: true, force });
  paintModelOrder();
}

function moveModel(idx, delta, dir) {
  const j = idx + delta;
  if (j < 0 || j >= uiChain.length) return;
  [uiChain[idx], uiChain[j]] = [uiChain[j], uiChain[idx]];
  saveOrder(uiChain.map(m => m.key));
  paintModelOrder();
  $('#model-list').children[j]?.querySelector(`.m-btns button[data-dir="${dir}"]`)?.focus();
}

function removeCustomModel(idx) {
  const [removed] = uiChain.splice(idx, 1);
  if (!removed) return;
  const dis = loadDisabled();
  if (dis.delete(removed.key)) saveDisabled(dis);
  saveOrder(uiChain.map(m => m.key));
  paintModelOrder();
}

async function reorderByProvider(firstProvider) {
  orderMsg('');
  if (!uiChain.length) uiChain = await getCombinedChain({ needGemini: true, needOr: true });
  const a = uiChain.filter(m => m.p === firstProvider);
  const b = uiChain.filter(m => m.p !== firstProvider);
  uiChain = [...a, ...b];
  saveOrder(uiChain.map(m => m.key));
  paintModelOrder();
}

async function onAddModel() {
  orderMsg('');
  const p = $('#add-provider').value === 'openrouter' ? 'openrouter' : 'gemini';
  const id = $('#add-model-id').value.trim();
  if (!id) { orderMsg('Enter a model ID first.'); return; }
  if (p === 'openrouter' && !isFreeOrId(id)) {
    orderMsg('Only free OpenRouter models ending in :free (or openrouter/free) are allowed.');
    return;
  }
  if (!uiChain.length) uiChain = await getCombinedChain({ needGemini: true, needOr: true });
  const key = entryKey(p, id);
  const existing = uiChain.find(m => m.key === key);
  if (existing) {
    const dis = loadDisabled();
    if (dis.delete(key)) { saveDisabled(dis); existing.enabled = true; paintModelOrder(); orderMsg(`Enabled ${id} in the list.`); }
    else orderMsg(`${id} is already in the list.`);
    $('#add-model-id').value = '';
    return;
  }
  const entry = p === 'gemini'
    ? { ...makeGeminiModel(id), key, enabled: true, custom: true }
    : { p: 'openrouter', id, vision: true, structured: false, jsonMode: false, reasoning: 'openrouter', key, enabled: true, custom: true };
  uiChain.push(entry);
  saveOrder(uiChain.map(m => m.key));
  paintModelOrder();
  $('#add-model-id').value = '';
  orderMsg(`Added ${id} to the list. Use ↑ to move it up.`);
}

// settings
$('#api-key').value = store.get('apiKey', '');
$('#or-key').value = store.get('orKey', '');
$('#my-terms').value = store.get('myTerms', '');
$('#double-check').checked = store.get('doubleCheck', '1') === '1';

function wireKeyInput(sel, p) {
  const el = $(sel);
  const handle = async fromChange => {
    const prev = providerKey(p);
    const nextVal = el.value.trim();
    if (nextVal !== prev) {
      store.set(PROVIDERS[p].keyName, nextVal);
      clearSpent(p);
      if (p === 'gemini') geminiModelsCache = null;
      if (uiChain.length && !fromChange) paintModelOrder();
    }
    if (fromChange && $('#settings').open) await renderModelOrder();
  };
  el.addEventListener('input', () => handle(false));
  el.addEventListener('change', () => handle(true));
}
wireKeyInput('#api-key', 'gemini');
wireKeyInput('#or-key', 'openrouter');

$('#my-terms').addEventListener('change', e => store.set('myTerms', e.target.value));
$('#double-check').addEventListener('change', e => store.set('doubleCheck', e.target.checked ? '1' : '0'));
$('#settings').addEventListener('toggle', () => { if ($('#settings').open) renderModelOrder(); });
$('#order-gemini').addEventListener('click', () => reorderByProvider('gemini'));
$('#order-or').addEventListener('click', () => reorderByProvider('openrouter'));
$('#order-refresh').addEventListener('click', async () => {
  orderMsg('Refreshing model list…');
  await renderModelOrder(true);
  orderMsg(`Model list refreshed (${uiChain.length} models).`);
});
$('#order-reset').addEventListener('click', async () => {
  orderMsg('');
  saveOrder(null);
  store.set('provider', '');
  store.set('model', '');
  await renderModelOrder();
  orderMsg('Model order reset to default.');
});
$('#clear-spent').addEventListener('click', async () => {
  clearSpent();
  await renderModelOrder();
  orderMsg('Today\'s limit markers cleared.');
});
$('#add-model').addEventListener('click', onAddModel);
$('#add-model-id').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); onAddModel(); } });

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
    if (Array.isArray(cfg.m)) saveOrder(cfg.m.filter(s => typeof s === 'string'));
    else if (cfg.p) store.set('provider', cfg.p);
    if (Array.isArray(cfg.d)) saveDisabled(new Set(cfg.d.filter(s => typeof s === 'string')));
    if (cfg.t) { store.set('myTerms', cfg.t); $('#my-terms').value = cfg.t; }
    state.fromLink = !!(cfg.k || cfg.o);
    if ($('#settings').open) renderModelOrder();
  } catch { status('This link is damaged. Ask for a new one.', 'err'); }
}
readLink();
window.addEventListener('hashchange', readLink);
$('#make-link').addEventListener('click', async () => {
  const k = $('#api-key').value.trim(), o = $('#or-key').value.trim();
  if (!k && !o) { status('Paste at least one API key (Gemini or OpenRouter) first, then make the link.', 'err'); return; }
  const order = loadSavedOrder();
  const dis = loadDisabled();
  const payload = {
    k: k || undefined,
    o: o || undefined,
    m: order || undefined,
    d: dis.size ? [...dis] : undefined,
    t: $('#my-terms').value.trim() || undefined
  };
  const url = location.origin + location.pathname + '#setup=' + b64url(JSON.stringify(payload));
  const box = $('#setup-link'); box.value = url; box.hidden = false; box.select();
  if (navigator.share) { try { await navigator.share({ title: 'Translator', text: 'Translator — tap to open:', url }); return; } catch {} }
  try { await navigator.clipboard.writeText(url); status('Personal link copied. Paste it in Zalo or Messenger to your sister.', 'ok'); }
  catch { status('Copy the link in the box below and send it.', 'warn'); }
});
$('#forget-key').addEventListener('click', () => {
  store.set('apiKey', ''); store.set('orKey', '');
  $('#api-key').value = ''; $('#or-key').value = '';
  geminiModelsCache = null;
  if ($('#settings').open) renderModelOrder();
  status('The keys were removed from this device.', 'ok');
});
if (!hasAnyKey()) {
  $('#settings').open = true;
  renderModelOrder();
  status('First time here: paste your Gemini or OpenRouter API key in Settings at the bottom of the page.', 'warn');
}

$('#combine-photos').checked = store.get('combinePhotos', '0') === '1';
$('#combine-photos').addEventListener('change', e => store.set('combinePhotos', e.target.checked ? '1' : '0'));

async function handlePickedFiles(fileList) {
  const jobs = planFileJobs(fileList, $('#combine-photos').checked);
  if (!jobs.length) return;
  if (jobs.length === 1 && !batch.items.length && !jobs[0].initError) {
    batch.inspectId = null;
    show('#batch', false);
    show('#result-batch-bar', false);
    $('#result-title').textContent = 'English translation';
    for (const id of ['#review', '#checks', '#result', '#done', '#models-used']) show(id, false);
    setPhase('idle');
    try {
      await loadFiles(jobs[0].files);
      // start straight away: nothing else to tap
      if (state.pages.length && hasAnyKey()) { $('#status').scrollIntoView({ behavior: 'smooth', block: 'center' }); await onTranslate(); }
    } catch (err) { fail(err); }
    return;
  }
  if (!batch.items.length) {
    for (const id of ['#review', '#checks', '#result', '#done', '#models-used']) show(id, false);
  }
  enqueueBatchJobs(jobs);
}

$('#batch-stop').addEventListener('click', () => { batch.stopRequested = true; renderBatch(); });
$('#batch-resume').addEventListener('click', () => {
  for (const j of batch.items) if (j.status === 'stopped') { j.status = 'queued'; j.error = ''; }
  runBatchQueue();
});
$('#batch-clear').addEventListener('click', () => {
  if (batch.running) return;
  for (const j of batch.items) if (j.pdfUrl) URL.revokeObjectURL(j.pdfUrl);
  batch.items = [];
  if (batch.inspectId) closeBatchInspect();
  renderBatch();
  setPhase('idle');
  status('');
});
$('#result-remake').addEventListener('click', () => {
  const job = batch.items.find(j => j.id === batch.inspectId);
  if (job) remakeBatchJobPdf(job);
});
$('#result-close').addEventListener('click', closeBatchInspect);

const pickLabel = $('.pick');
pickLabel.addEventListener('dragover', e => { e.preventDefault(); pickLabel.classList.add('drag'); });
pickLabel.addEventListener('dragleave', () => pickLabel.classList.remove('drag'));
pickLabel.addEventListener('drop', async e => {
  e.preventDefault();
  pickLabel.classList.remove('drag');
  if (e.dataTransfer?.files?.length) await handlePickedFiles(e.dataTransfer.files);
});

$('#file').addEventListener('change', async e => {
  await handlePickedFiles(e.target.files);
  e.target.value = '';   // choosing the same file(s) again starts again
});
$('#go').addEventListener('click', onTranslate);
$('#share-pdf').addEventListener('click', async () => {
  try { await navigator.share({ files: [state.pdfFile], title: state.pdfFile.name }); }
  catch (e) { if (e.name !== 'AbortError') status('Sharing did not work here. Use Download instead.', 'warn'); }
});
$('#continue').addEventListener('click', continueAfterQuestions);
async function handleMakePdfClick() {
  if (batch.inspectId) {
    const job = batch.items.find(j => j.id === batch.inspectId);
    if (job) { await remakeBatchJobPdf(job); return; }
  }
  await onMakePdf();
}
$('#make-pdf').addEventListener('click', handleMakePdfClick);
$('#remake-pdf').addEventListener('click', handleMakePdfClick);
$('#pdf-orientation')?.addEventListener('change', e => {
  const mode = e.target.value;
  if (batch.inspectId) {
    const job = batch.items.find(j => j.id === batch.inspectId);
    if (job) {
      job.orientationMode = mode;
      syncOrientationUI(job.pageOrientations, job.orientationMode);
    }
  } else {
    state.orientationMode = mode;
    syncOrientationUI(state.pageOrientations, state.orientationMode);
  }
});

// exposed for automated testing
Object.assign(window.__app, {
  state, batch, textOf, loadFiles, sanitize, cleanText, numberCheck, applyFixes, buildFinalPdf, onMakePdf,
  htmlForPdf, makeEnglishPdf, computeTableWidths, resolvePageOrientations, syncOrientationUI,
  planFileJobs, inspectBatchJob, getCombinedChain, isSpentToday, markSpent, clearSpent, renderModelOrder, renderModelsUsed
});
}
