# VI → EN document translator

A free web page that turns a Vietnamese document into **one A4 PDF: the English translation first, the original Vietnamese pages after it.**

- Input: PDFs (scanned or not), Word files (.docx), or photos — one or many files at once.
- Translation: Google Gemini and/or free OpenRouter models with **your own free API key(s)** (no server, no cost). Keys are kept only in your browser.
- Works on phone and computer.

## How to use

1. Get a free key: go to <https://aistudio.google.com>, sign in, **Get API key → Create API key** (and optionally a free OpenRouter key at <https://openrouter.ai>).
2. Open the page, tap **Settings**, paste your key(s) (once per browser).
3. Choose one or many files (or drop them onto the picker). By default each photo becomes its own PDF; tick **Combine selected photos into one document** for multi-page photo scans. Translation starts by itself.
4. For a single file, if part of a scan is hard to read, the page pauses so you can correct the Vietnamese text before translating. For a multi-file batch, each finished file appears right away with **Share PDF**, **Download**, **Open**, and **View / Edit** (or **Review warnings**) buttons without pausing the rest of the queue.
5. Tap **Share PDF** and choose Zalo or Messenger.

## Personal link (nothing to set up)

Settings (bottom of the page) → **Make personal link**, then send it, e.g. on Zalo. Whoever opens that link can translate straight away: the key and your terms are inside the part after `#`, which is read on every visit and never sent to GitHub. On iPhone, open it in Safari and use Share → **Add to Home Screen** to get a "Translator" icon that keeps working. Treat the link like a password: anyone who has it can use your free quota.

## Keeping the key safe

The key is never in this repository; it is stored only in each browser that uses the page. To make a leaked key useless anywhere else, restrict it in Google Cloud Console → APIs & Services → Credentials → your key:

- Application restrictions → **Websites** → add `https://minhha-online.github.io/*`
- API restrictions → **Restrict key** → **Generative Language API**

## How it keeps the translation accurate

1. **Read**: the AI copies the Vietnamese exactly (for Word and text PDFs it also gets the file's real text). Anything it is not sure about is marked and shown to you **before** translating.
2. **Translate**: Vietnamese → English with a built-in list of official terms (`src/glossary.js`) plus your own terms (Settings → My terms).
3. **Double-check**: a second AI pass compares source and translation and fixes omissions or wrong terms; every change is listed.
4. **Rules done by code, not AI**: names and places without accents, dates written as "22 March 1997", and a check that **every number** in the Vietnamese (ID numbers, dates, amounts) appears in the English.

Signatures and seals are written as title, "(Signed and sealed)" or "(Signed)", and name. Embedded images (emblems, photos, logos) are omitted from the English translation; they remain in the original Vietnamese pages attached after it.

## AI services and model order (Gemini + OpenRouter)

You can paste a **Google Gemini** key, an **OpenRouter** key, or both in Settings:

- **Google Gemini** with a free key from aistudio.google.com.
- **OpenRouter** with a key from openrouter.ai. Only **free** models are used, so it costs nothing. The page reads OpenRouter's model list and prioritizes the free models that read Vietnamese scans best in our tests (`meta/muse-ember`, `google/gemma-4-31b`, etc.).

Under **Settings → Model order**, all Gemini and free OpenRouter models appear in one combined priority list. You can move models up or down (`↑` / `↓`), switch quickly between **Gemini first** and **OpenRouter first**, turn individual models on or off, or add a custom model ID. When a model is busy, fails, or runs out of requests, the page automatically moves to the next enabled model — across both services — and skips any service that has no key. After each translation, an **AI models used** box below the result shows which service and model ran each step so you can compare results.

The personal link carries both keys, your custom model order/toggles, and your terms.

## Free limits

- **Google Gemini**: allows about 20 requests per day **per model** (one document uses 3) and resets at midnight US Pacific time (about 14:00–15:00 in Vietnam). On the free tier Google may use the content to improve its products.
- **OpenRouter**: allows about 50 free requests per day **per account** (without credits) and resets at 00:00 UTC (07:00 in Vietnam).

When you have both keys saved, exhausting one service automatically continues on the other.

## For developers

```
npm install
npm run build      # writes dist/index.html and copies it to index.html (the published page)
```

- `src/template.html` – page and styles
- `src/app.js` – file loading, AI steps, checks, PDF building
- `src/prompt.js` – the AI instructions for the three steps
- `src/glossary.js` – fixed official terms
- `test/run.mjs` – runs a document through the page in a headless browser
- `test/numcheck.mjs` – re-runs the number check on saved results

Libraries (bundled into the single page): pdf.js, pdf-lib, pdfmake, html-to-pdfmake, docx-preview, JSZip, html2canvas. Font: Liberation Serif (SIL OFL).
