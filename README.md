# VI → EN document translator

A free web page that turns a Vietnamese document into **one A4 PDF: the English translation first, the original Vietnamese pages after it.**

- Input: a PDF (scanned or not), a Word file (.docx), or photos of the pages.
- Translation: Google Gemini with **your own free API key** (no server, no cost). The key is kept only in your browser.
- Works on phone and computer.

## How to use

1. Get a free key: go to <https://aistudio.google.com>, sign in, **Get API key → Create API key**.
2. Open the page, tap **Settings**, paste the key (once per browser).
3. Choose the file. Translation starts by itself.
4. If part of a scan is hard to read, the page shows you that piece of the image: correct the Vietnamese text and tap **Continue**.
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

Signatures and seals are written as title, "(Signed and sealed)" or "(Signed)", and name. The national emblem, photos and logos are kept.

## AI service: Gemini or OpenRouter

Settings → **AI service** chooses which one is used:

- **Google Gemini** with a free key from aistudio.google.com.
- **OpenRouter** with a key from openrouter.ai. Only **free** models are used, so it costs nothing. The page reads OpenRouter's model list and prefers the free models that read Vietnamese scans best in our tests (meta/muse-ember, google/gemma-4-31b), moving to the next one if a model is busy or fails. OpenRouter's free limit is per account (about 50 requests a day without credits) and resets at 00:00 UTC (07:00 in Vietnam).

The personal link carries both keys and the chosen service.

## Free limits

Google's free tier allows about 20 requests per day **per model**; one document uses 3. The page automatically moves to the next free Gemini Flash model when one is used up, which gives roughly 20–25 documents a day. Limits reset at midnight US Pacific time (about 14:00–15:00 in Vietnam). On the free tier Google may use the content to improve its products.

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
