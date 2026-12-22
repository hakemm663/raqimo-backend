---
paths:
  - "src/modules/invoices/invoice-pdf*.ts"
  - "test/support/render-pdf.ts"
  - "package.json"
---
# Invoice PDF (headless Chromium)

- Local/always-on: full `puppeteer` launches its own Chrome. npm 11 skips its
  postinstall unless `allowScripts` lists `puppeteer` — keep it name-only (not
  `puppeteer@x.y.z`), or every bump silently stops downloading Chrome (F-01).
  Repair a checkout with `npm run pdf:browser`. On macOS a missing Chrome falls
  back to the system Google Chrome with a warning.
- Vercel: `puppeteer-core` + `@sparticuz/chromium-min` + a runtime pack. Keep the
  `@sparticuz/chromium-min` major equal to puppeteer-core's Chrome major
  (`node_modules/puppeteer-core/lib/cjs/puppeteer/revisions.js`) and bump both
  together. The pack URL is derived from the installed version.
- On failure the service logs `Chromium failed to start [runtime=… chrome|pack=…]: <cause>`;
  the user-facing 503 text stays generic.
- `invoice-pdf.render.spec.ts` renders a real Arabic invoice in a tsx child
  process (jest cannot load ESM puppeteer) and checks shaping via Presentation
  Forms in the ToUnicode map. Skipped when `PUPPETEER_SKIP_DOWNLOAD` is set (CI).
