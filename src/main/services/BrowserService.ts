import { app } from 'electron'
import { promises as fs } from 'fs'
import { join } from 'path'
import type { WebContents } from 'electron'
import type { BrowserPanelService } from './browser/BrowserPanelService'

const IDLE_CLOSE_MS = 3 * 60_000
const READ_LIMIT = 15_000

/**
 * CRN-12 M2 — the agent's browser API layer, rewritten ONTO THE INTERNAL
 * ENGINE (Alan's ruling 2026-12-30: "original web tools either get re-written
 * to use its new internal browser only, or we yank the old ones"). The old
 * Playwright-over-installed-Chrome stack is gone: every browser_* tool and
 * the media player now ride the SAME WebContentsView engine as Alan's panel
 * (dedicated partition, sandboxed). When the agent browses, the panel pops
 * open on Alan's screen — he watches the work (transparency by design).
 *
 * The public API is intentionally unchanged so browserTools and MediaService
 * keep working untouched: goto / readText / search / listInputs / click /
 * type / screenshot / playMedia / mediaControl / stopMedia / listTabs /
 * closeTab / close.
 */
export class BrowserService {
  private idleTimer: NodeJS.Timeout | null = null

  constructor(private panel: BrowserPanelService) {}

  /** the shared page webContents (silent by default — agent browsing does not pop the panel) */
  private page(showPanel = false): WebContents {
    this.touch()
    return this.panel.ensurePageContents(showPanel)
  }

  // ── media playback (detached internal-engine view, audio only) ─────

  /** Open a URL in the media view and start it playing (with sound). */
  async playMedia(url: string): Promise<void> {
    if (!/^https?:\/\//.test(url)) throw new Error('Only http(s) URLs are allowed')
    const wc = this.panel.ensureMediaContents()
    // 'commit'-equivalent: fire and give the player a moment, then unmute+play
    await wc.loadURL(url)
    await this.wait(1500)
    await this.videoAction(wc, 'play').catch(() => undefined)
    this.touch()
  }

  /** Control whatever media is in the media view. */
  async mediaControl(action: string): Promise<string> {
    if (!this.panel.hasMediaContents()) {
      throw new Error('Nothing is playing in the CRONUS player.')
    }
    this.touch()
    return this.videoAction(this.panel.mediaContents(), action)
  }

  get isMediaPlaying(): boolean {
    return this.panel.hasMediaContents()
  }

  // ── page tools ─────────────────────────────────────────────────────

  async goto(url: string, showPanel = false): Promise<string> {
    if (!/^https?:\/\//.test(url)) throw new Error('Only http(s) URLs are allowed')
    const wc = this.page(showPanel)
    await wc.loadURL(url).catch((err: unknown) => {
      console.warn('[browser] goto failed:', err)
    })
    await this.settle(wc)
    return `Loaded "${wc.getTitle() || '(untitled)'}" — ${wc.getURL()}`
  }

  /** Scroll the agent page. direction: down|up|top|bottom; amount: pixels (default ~900 ≈ a screenful). */
  async scrollPage(direction: string, amount?: number): Promise<string> {
    const wc = this.page()
    const px = Math.max(100, Math.min(20000, Math.round(amount ?? 900)))
    const js =
      direction === 'top'
        ? 'window.scrollTo(0, 0)'
        : direction === 'bottom'
          ? 'window.scrollTo(0, document.body.scrollHeight)'
          : `window.scrollBy(0, ${direction === 'up' ? -px : px})`
    const y = await wc.executeJavaScript(`${js}; [Math.round(window.scrollY), Math.round(window.innerHeight), Math.round(document.body.scrollHeight)]`)
    const [sy, vh, sh] = Array.isArray(y) ? y : [0, 0, 0]
    return `Scrolled ${direction} — now at ${sy}px of ${sh}px (viewport ${vh}px)${sh - sy - vh < 60 ? ' — BOTTOM reached' : ''}`
  }

  async readText(): Promise<string> {
    const wc = this.page()
    const text = await wc.executeJavaScript(
      `(document.body?.innerText ?? '').replace(/\\n{3,}/g, '\\n\\n').trim()`
    )
    const clean = String(text ?? '')
    return clean.length > READ_LIMIT
      ? `${clean.slice(0, READ_LIMIT)}\n… [truncated, page continues]`
      : clean || '(page has no visible text)'
  }

  async search(query: string): Promise<string> {
    const wc = this.page()
    await wc
      .loadURL(`https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=en`)
      .catch(() => undefined)
    await this.settle(wc)
    await this.wait(400)
    // Bing result rows — same selectors as the old Playwright implementation
    const results = await wc
      .executeJavaScript(`
        [...document.querySelectorAll('li.b_algo')].slice(0, 8).map((li) => {
          const a = li.querySelector('h2 a')
          const cap = li.querySelector('.b_caption p, .b_algoSlug')
          return {
            title: (a?.textContent ?? '').trim(),
            href: a?.getAttribute('href') ?? '',
            snippet: (cap?.textContent ?? '').trim()
          }
        }).filter((r) => r.title && r.href)
      `)
      .catch(() => [] as { title: string; href: string; snippet: string }[])
    const clean = results as { title: string; href: string; snippet: string }[]
    if (clean.length > 0) {
      return clean
        .map(
          (r, i) =>
            `${i + 1}. ${r.title}\n   ${r.href}${r.snippet ? `\n   ${r.snippet.slice(0, 180)}` : ''}`
        )
        .join('\n')
    }
    return this.readText()
  }

  /** list interactive form fields so the agent can target them */
  async listInputs(): Promise<string> {
    const wc = this.page()
    const inputs = await wc.executeJavaScript(`
      [...document.querySelectorAll('input, textarea, select, button[type=submit]')]
        .slice(0, 40)
        .map((el) => [
          el.tagName.toLowerCase(),
          el.type ? 'type=' + el.type : '',
          el.name ? 'name=' + el.name : '',
          el.id ? 'id=' + el.id : '',
          el.placeholder ? 'placeholder="' + el.placeholder + '"' : '',
          el.value && el.type !== 'password' ? 'value="' + String(el.value).slice(0, 30) + '"' : ''
        ].filter(Boolean).join(' '))
    `)
    const rows = (inputs as string[]).filter(Boolean)
    return rows.length ? rows.join('\n') : 'No form fields found.'
  }

  async click(target: string): Promise<string> {
    const wc = this.page()
    const clicked = await wc.executeJavaScript(`
      (() => {
        const isSel = /^[.#[]|^\\/\\//.test(${JSON.stringify(target)})
        let el = null
        if (isSel) {
          try { el = document.querySelector(${JSON.stringify(target)}) } catch { el = null }
        }
        if (!el) {
          const want = ${JSON.stringify(target)}.toLowerCase()
          const all = [...document.querySelectorAll('a, button, [role=button], [onclick], input[type=submit], h1, h2, h3, li, span, div')]
          el = all.find((e) => (e.textContent ?? '').trim().toLowerCase().includes(want) && e.offsetParent !== null) ?? null
        }
        if (!el) return null
        el.click()
        return (el.textContent ?? '').trim().slice(0, 60) || el.tagName.toLowerCase()
      })()
    `)
    if (!clicked) throw new Error(`Could not find "${target}" on the page — use browser_inputs or browser_read to locate it`)
    await this.wait(800) // let any navigation it triggered begin
    return `Clicked "${clicked}" — now on "${wc.getTitle() || '(untitled)'}" (${wc.getURL()})`
  }

  async type(field: string, text: string, pressEnter: boolean): Promise<string> {
    const wc = this.page()
    const ok = await wc.executeJavaScript(`
      (() => {
        const field = ${JSON.stringify(field)}
        const text = ${JSON.stringify(text)}
        const pressEnter = ${JSON.stringify(pressEnter)}
        let el = null
        const isSel = /^[.#[]/.test(field)
        if (isSel) {
          try { el = document.querySelector(field) } catch { el = null }
        }
        if (!el) el = document.querySelector('[name="' + field + '"]')
        if (!el) el = document.getElementById(field)
        if (!el) el = document.querySelector('[placeholder*="' + field + '" i]')
        if (!el) {
          // label association fallback
          for (const l of document.querySelectorAll('label')) {
            if ((l.textContent ?? '').toLowerCase().includes(field.toLowerCase())) {
              el = l.control ?? document.querySelector('#' + l.htmlFor)
              if (el) break
            }
          }
        }
        if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) return false
        // React-friendly value set: native setter + input event
        const proto = el.tagName === 'INPUT' ? window.HTMLInputElement.prototype : window.HTMLTextAreaElement.prototype
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
        setter?.call(el, text)
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
        if (pressEnter) {
          const kd = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })
          el.dispatchEvent(kd)
          const form = el.form
          if (form) form.requestSubmit?.()
        }
        return true
      })()
    `)
    if (!ok) throw new Error(`Could not find field "${field}" — use browser_inputs to inspect the form`)
    await this.wait(500)
    return `Typed into "${field}"${pressEnter ? ' and submitted' : ''}.`
  }

  async screenshot(): Promise<string> {
    this.page() // ensures the agent tab exists and is active
    // A hidden panel's view never composites (detached = empty capture, and
    // off-screen attach is culled — both verified). So the screenshot path
    // OPENS the panel first — Alan's ruling: when she works in the browser
    // he is supposed to be able to WATCH.
    this.panel.requestPanelVisible()
    await this.panel.waitForPanelBounds(3000)
    const dir = join(app.getPath('pictures'), 'CRONUS Screenshots')
    await fs.mkdir(dir, { recursive: true })
    const file = join(dir, `browser-${new Date().toISOString().replace(/[:.]/g, '-')}.png`)
    const image = await this.panel.captureTab(null)
    if (image.isEmpty()) {
      // never fail quiet (house rule): an empty capture means the view is not
      // painting — tell the truth instead of saving a 0-byte PNG
      throw new Error('page capture came back empty (view not painting) — retry or open the panel once')
    }
    await fs.writeFile(file, image.toPNG())
    return `Saved page screenshot: ${file}`
  }

  // ── tabs (M4: real tab bar on the engine) ─────────────────────

  /** List the open tabs in the panel. */
  async listTabs(): Promise<string> {
    if (!this.panel.isOpen) return 'The CRONUS browser is not open.'
    return this.panel
      .listTabs()
      .map((t, i) => `${i + 1}. ${t.title}${t.active ? ' (focused)' : ''} — ${t.url}`)
      .join('\n')
  }

  /** Close tab(s) matching a query (title or URL substring, e.g. "youtube"). */
  async closeTab(query: string): Promise<string> {
    const q = query.trim().toLowerCase()
    if (!q) throw new Error('Say which tab to close (e.g. "youtube").')
    if (!this.panel.isOpen) throw new Error('The CRONUS browser is not open.')
    const hits = this.panel
      .listTabs()
      .filter((t) => t.url.toLowerCase().includes(q) || t.title.toLowerCase().includes(q))
    if (hits.length === 0) return `No open tab matched "${query}".`
    for (const t of hits) this.panel.closeTab(t.id)
    return `Closed ${hits.length} tab${hits.length > 1 ? 's' : ''}: ${hits.map((t) => t.title).join(', ')}`
  }

  async stopMedia(): Promise<void> {
    this.panel.stopMedia()
  }

  async close(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    this.panel.close()
    this.panel.stopMedia()
  }

  /** Reset the idle-close timer. */
  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => void this.onIdle(), IDLE_CLOSE_MS)
  }

  /** idle fired: keep the engine only if media is genuinely playing */
  private async onIdle(): Promise<void> {
    if (this.panel.hasMediaContents() && (await this.isActuallyPlaying())) this.touch()
    else await this.close()
  }

  private async isActuallyPlaying(): Promise<boolean> {
    try {
      return await this.panel.mediaContents().executeJavaScript(`
        (() => {
          const v = document.querySelector('video')
          return !!v && !v.paused && !v.ended && v.currentTime > 0
        })()
      `)
    } catch {
      return false
    }
  }

  private async videoAction(wc: WebContents, action: string): Promise<string> {
    return wc.executeJavaScript(`
      (() => {
        const act = ${JSON.stringify(action)}
        const v = document.querySelector('video')
        if (!v) return 'No video on the current page.'
        switch (act) {
          case 'play':
            v.muted = false
            void v.play().catch(() => undefined)
            return 'Playing.'
          case 'pause':
            v.pause()
            return 'Paused.'
          case 'toggle':
            if (v.paused) {
              v.muted = false
              void v.play().catch(() => undefined)
              return 'Playing.'
            }
            v.pause()
            return 'Paused.'
          case 'mute':
            v.muted = true
            return 'Muted.'
          case 'unmute':
            v.muted = false
            return 'Unmuted.'
          case 'volume-up':
            v.volume = Math.min(1, v.volume + 0.15)
            return 'Volume ' + Math.round(v.volume * 100) + '%.'
          case 'volume-down':
            v.volume = Math.max(0, v.volume - 0.15)
            return 'Volume ' + Math.round(v.volume * 100) + '%.'
          case 'forward':
            v.currentTime = Math.min(v.duration || 1e9, v.currentTime + 10)
            return 'Skipped to ' + Math.round(v.currentTime) + 's.'
          case 'back':
            v.currentTime = Math.max(0, v.currentTime - 10)
            return 'Back to ' + Math.round(v.currentTime) + 's.'
          case 'restart':
            v.currentTime = 0
            void v.play().catch(() => undefined)
            return 'Restarted.'
          default:
            return 'Unknown media action: ' + act
        }
      })()
    `)
  }

  private async wait(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms))
  }

  /** wait (bounded) for the page to stop loading — Electron's loadURL has no waitUntil */
  private async settle(wc: WebContents, maxMs = 20_000): Promise<void> {
    const start = Date.now()
    while (wc.isLoading() && Date.now() - start < maxMs) await this.wait(200)
  }
}