# VI → EN document translator

A free web page that turns a Vietnamese document into **one A4 PDF: the English translation first, the original Vietnamese pages after it.**

- Input: a PDF (scanned or not), a Word file (.docx), or photos of the pages.
- Translation: Google Gemini with **your own free API key** (no server, no cost). The key is kept only in your browser.
- Works on phone and computer.

## How to use

1. Get a free key: go to <https://aistudio.google.com>, sign in, **Get API key → Create API key**.
2. Open the page, tap **Settings**, paste the key (once per browser).
3. Choose the file and tap **Translate**.
4. If part of a scan is hard to read, the page shows you that piece of the image: correct the Vietnamese text and tap **Continue**.
5. Download the PDF and send it back through Zalo or Messenger.

## Setting up another phone (one tap)

Settings → **Make setup link**, then send the link (e.g. on Zalo). Opening it saves the key and your terms on that device and removes them from the address bar. The part of the link after `#` is never sent to GitHub. Treat the link like a password and delete the message afterwards. **Remove key from this device** deletes it again.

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
