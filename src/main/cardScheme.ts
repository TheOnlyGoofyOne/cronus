import { protocol } from 'electron'
import { readFile } from 'fs/promises'
import { extname } from 'path'
import { cardFileUrl } from '@shared/tools'

/**
 * CRN-9 M1.1 — the cardfile:// scheme: how show_card html rides WITHOUT
 * dying to the app's CSP.
 *
 * Root cause (verified via CDP layer tests, 2026-12-30): srcdoc iframes
 * INHERIT the parent document's CSP, and the app page runs
 * `script-src 'self'` — so every inline script and every CDN import inside
 * a srcdoc card was silently blocked (the LEGO house rendered its CSS
 * chrome but three.js never ran). Chrome has no such policy, which is why
 * the page "always works there".
 *
 * The fix does NOT weaken the app CSP: a cardfile:// document is its OWN
 * document — it carries no inherited policy (we serve no CSP header), while
 * the iframe stays sandboxed (opaque origin, no allow-same-origin). The app
 * page's CSP gains exactly one thing: `frame-src cardfile:`.
 *
 * html gets the auto-resize + error reporter injected at serve time (the
 * file on disk stays untouched). Any other extension rides byte-for-byte
 * with its mime type.
 */

const SCHEME = 'cardfile'

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8'
}

/** reporter: height for auto-resize + honest error surfacing (never fail quiet) */
const REPORTER =
  '<script>(function(){' +
  'function rep(m){try{parent.postMessage(m,"*")}catch(e){}}' +
  'function rh(){try{rep({__cronusCard:1,h:Math.ceil(document.documentElement.scrollHeight)})}catch(e){}}' +
  'window.addEventListener("error",function(ev){rep({__cronusCardErr:1,msg:String(ev.message||"script error")+(ev.filename?" @ "+ev.filename:"")})},true);' +
  'window.addEventListener("unhandledrejection",function(ev){var r=ev.reason;rep({__cronusCardErr:1,msg:String((r&&r.message)||r||"unhandled rejection")})});' +
  'if(window.ResizeObserver){new ResizeObserver(rh).observe(document.documentElement)}' +
  'window.addEventListener("load",rh);rh()' +
  '})()</script>'

/** MUST run before app ready (registerSchemesAsPrivileged is a pre-ready API) */
export function registerCardScheme(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEME, privileges: { standard: false, secure: true, supportFetchAPI: true } }
  ])
}

/** serves card files after ready — called once from index.ts */
export function handleCardScheme(): void {
  protocol.handle(SCHEME, async (request) => {
    try {
      const url = new URL(request.url)
      // cardfile:///D:/folder/file.html — pathname carries the encoded path
      const p = decodeURIComponent(url.pathname).replace(/^\/+/, '')
      if (!p) throw new Error('empty path')
      const ext = extname(p).toLowerCase()
      if (ext === '.html' || ext === '.htm') {
        const text = await readFile(p, 'utf-8')
        const injected = text.includes('</body>')
          ? text.replace('</body>', `${REPORTER}</body>`)
          : text + REPORTER
        return new Response(injected, {
          headers: { 'content-type': MIME['.html'], 'cache-control': 'no-store' }
        })
      }
      const buf = await readFile(p)
      return new Response(buf, {
        headers: { 'content-type': MIME[ext] ?? 'application/octet-stream', 'cache-control': 'no-store' }
      })
    } catch (err) {
      // the frame shows this text — a visible failure, never a blank card
      return new Response(
        `cardfile error: ${err instanceof Error ? err.message : String(err)}`,
        { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8' } }
      )
    }
  })
}

export { cardFileUrl }