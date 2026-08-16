# Journal Reader

A static, local-first viewer for Apple Journal's `AppleJournalEntries.zip` export.

## Use

Open `public/index.html` in a modern browser, then choose the ZIP export (or the unzipped `AppleJournalEntries` folder). The ZIP is read in browser memory. No journal data is sent to a server or stored by the app.

The app makes no external requests at all. JSZip, the open-source library used to open ZIP files, is bundled at `public/vendor/jszip.min.js`, so the reader works fully offline. When deployed, the Content Security Policy in `public/_headers` sets `connect-src 'none'` and `default-src 'none'`, so the browser itself enforces the promise — there is no origin the page is permitted to talk to.

This repository contains the reader only. Journal exports are never committed; `.gitignore` blocks `Entries/`, `Resources/`, `*.zip` and generated exports so private writing cannot reach a deployment by accident.

## Apple export layout supported

Apple's documented export is a ZIP named `AppleJournalEntries`. Current export reports describe:

```
AppleJournalEntries/
  Index.html
  Entries/       # one HTML document per journal entry
  Resources/     # photos, video/audio, and JSON metadata
```

The viewer detects entry pages from `Entries/*.html`, parses display title/date from semantic HTML and common metadata, preserves the exported entry body, and resolves its relative media links to browser-local object URLs. Resource JSON file names are retained under each entry's **Export details** panel; linking arbitrary JSON records to an entry should be finalized against a real sample because Apple does not publish a formal schema.

## HEIC images and browser support

Apple's export stores images as HEIC, which wraps the HEVC codec. Only Safari can display
HEIC — Chrome, Firefox and Edge cannot, at any version, because HEVC is patent-encumbered
and those vendors do not license it. Note that Apple sometimes gives HEIC files a `.jpeg`
extension, so the reader identifies them by file signature rather than by name.

The reader handles this in two ways:

- **State of Mind cards** draw their flower in CSS, coloured to the entry's own valence, so
  they render everywhere. No decoding is involved.
- **Photos and other HEIC attachments** show a labelled placeholder outside Safari rather
  than a broken image. Open the page in Safari to see them.

The HTML export embeds attachments as `data:` URIs so the downloaded file works on its own
after the tab is closed. Attachments over 2 MB are left out to keep the file openable, and
the status line reports how many were embedded and how many were skipped. Embedded HEIC
images remain viewable only in Safari.

## Features

- Import ZIP or unzipped folder
- One readable page, newest first
- Search and year filter
- Compact in-page navigation
- Copy one entry or all visible entries as clean text
- No backend, database, analytics, or upload endpoint

## Layout

```
public/     everything that gets served — the app, its icons, vendored JSZip, _headers
brand/      logo.png, the source art the icons were cut from (not deployed)
wrangler.jsonc   Cloudflare Workers config: an assets-only Worker over public/
```

## Run locally

No build step and no Node required:

```sh
python3 -m http.server 8787 --directory public
```

Then open <http://localhost:8787>. Note that `http.server` ignores `_headers`, so the CSP is
not applied locally — to test the policy, check a deployed response.

## Deploy to Cloudflare Workers

The site is static assets only; nothing runs on the edge.

1. Create an empty repository on GitHub, then push:

   ```sh
   git remote add origin git@github.com:<you>/journal-reader.git
   git push -u origin main
   ```

2. In the Cloudflare dashboard: **Workers & Pages → Create → Workers → Import a repository**,
   and select the repo.
3. Leave the **build command** empty. Set the **deploy command** to `npx wrangler deploy`.
   Cloudflare's build image supplies Wrangler, so there is nothing to install.
4. Every push to `main` redeploys.

Deploying is safe: the app ships no entries, and each visitor supplies their own export from
their own machine.
