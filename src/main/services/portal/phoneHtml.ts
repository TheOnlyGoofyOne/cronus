/**
 * The Phone Portal page (CRN-5).
 *
 * The document itself lives as a REAL file — portal/phone.html — and is
 * pulled in with vite's `?raw` suffix. It used to be an embedded template
 * string; that layer ate one level of backslash escapes and silently broke
 * every markdown regex in the page (2026-12-25 night, caught by the headless
 * render check before Alan ever saw it). A plain file means plain JS:
 * regexes are written exactly as the browser will read them, and the page
 * can be edited, linted and eyeballed like any other asset.
 *
 * Why it still ships inside the main bundle: the portal must serve the page
 * from the MAIN process over plain HTTP/WS so it works identically in
 * `npm run dev` (renderer on the vite dev server) and in a packaged build.
 * The raw import inlines the document at build time — no path resolution,
 * no runtime file reads, zero coupling to the desktop renderer bundle.
 */
import PHONE_HTML_RAW from './phone.html?raw'

export const PHONE_HTML: string = PHONE_HTML_RAW