import { WebContentsView, session, shell, type BrowserWindow, type WebContents } from 'electron'
import { IPC, type BrowserNavState, type BrowserPanelBounds } from '@shared/ipc'
import type { SettingsService } from '../SettingsService'

/**
 * CRN-12 M1 — the embedded browser engine: ONE WebContentsView living in the
 * shell's contentView, driven by Alan's panel (bounds pushed from the
 * renderer) and later by the agent's browser_* hands.
 *
 * Design law (from the approved blueprint):
 *  - Real Chromium, embedded — NOT <webview>, NOT Playwright, NOT headless.
 *  - Dedicated persistent partition: browsing cookies/cache/logins are fully
 *    isolated from app data (and survive restarts — M3 history depends on it).
 *  - No fingerprint spoofing, no CAPTCHA solving, ever (M2 gates handle walls).
 *  - Kill switch: `browser.enabled` off → the view NEVER instantiates and the
 *    panel UI hides. That single flag is the rollback plan.
 */

/** browsing lives here — cookies, cache, logins, all isolated from app data */
export const BROWSER_PARTITION = 'persist:cronus-browser'

/**
 * Address-bar input → URL. http(s) passes through; a dot-no-space string is a
 * domain (assume https); anything else becomes a Google search. Never fails
 * quiet: bad input still navigates somewhere the user meant.
 */
export function normalizeUrl(input: string): string | null {
  const t = input.trim()
  if (!t) return null
  if (/^https?:\/\//i.test(t)) return t
  if (!/\s/.test(t) && t.includes('.')) return `https://${t}`
  return `https://www.google.com/search?q=${encodeURIComponent(t)}`
}

export class BrowserPanelService {
  private view: WebContentsView | null = null
  /** detached audio-only view for media playback (never painted) */
  private mediaView: WebContentsView | null = null

  constructor(
    private getWindow: () => BrowserWindow | null,
    private settings: SettingsService
  ) {}

  /** the one kill switch — off means the engine never exists */
  get enabled(): boolean {
    return this.settings.get().browser.enabled
  }

  get isOpen(): boolean {
    return this.view !== null
  }

  /** instantiate + attach the view; `url` optional (panel keeps its page otherwise) */
  open(url?: string): void {
    if (!this.enabled) {
      console.warn('[browser-panel] open ignored — browser.enabled is off')
      return
    }
    if (this.view) {
      // already attached — just navigate if a new URL was asked for
      if (url) this.navigate(url)
      return
    }
    this.view = this.createView({ wireNav: true })
    const win = this.getWindow()
    if (win && !win.isDestroyed()) win.contentView.addChildView(this.view)
    // the address-bar default landing page; an agent-driven open() supplies its own
    void this.view.webContents.loadURL(
      url ? (normalizeUrl(url) ?? 'https://www.google.com') : 'https://www.google.com'
    )
    console.log('[browser-panel] engine attached')
  }

  /**
   * The PAGE webContents for the agent's browser_* tools and the media layer —
   * created on demand WITHOUT a landing page (the caller navigates), and the
   * panel is pushed visible so Alan watches the work (transparency by design).
   */
  ensurePageContents(): WebContents {
    if (!this.view) {
      this.view = this.createView({ wireNav: true })
      // no loadURL — the agent's goto() navigates immediately
    }
    this.requestPanelVisible()
    return this.view.webContents
  }

  /**
   * A SEPARATE detached webContents dedicated to media playback — never
   * attached to any view, so it paints nothing; audio keeps playing
   * (backgroundThrottling off). This is what replaced the old Playwright
   * "media tab": the internal engine is now the ONLY browser.
   */
  ensureMediaContents(): WebContents {
    if (!this.mediaView) {
      this.mediaView = this.createView({ backgroundThrottling: false })
    }
    return this.mediaView.webContents
  }

  /** does the detached media view exist yet? */
  hasMediaContents(): boolean {
    return this.mediaView !== null
  }

  /** the detached media webContents (assumes ensureMediaContents ran) */
  mediaContents(): WebContents {
    if (!this.mediaView) throw new Error('No media view')
    return this.mediaView.webContents
  }

  /** stop playback and destroy the detached media view */
  stopMedia(): void {
    if (this.mediaView) {
      this.mediaView.webContents.close()
      this.mediaView = null
    }
  }

  /** tell the renderer to show the panel (agent-browsing transparency) */
  requestPanelVisible(): void {
    const win = this.getWindow()
    if (win && !win.isDestroyed()) win.webContents.send(IPC.BROWSER_PANEL_SHOW)
  }

  /** shared view construction: dedicated partition, sandboxed, optional nav-state wiring */
  private createView(opts?: {
    backgroundThrottling?: boolean
    wireNav?: boolean
  }): WebContentsView {
    // media permissions on the browsing partition mirror the default session
    const ses = session.fromPartition(BROWSER_PARTITION)
    ses.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(permission === 'media')
    })

    const view = new WebContentsView({
      webPreferences: {
        partition: BROWSER_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: opts?.backgroundThrottling ?? true
      }
    })
    // matches the app shell so the view never flashes white between loads
    view.setBackgroundColor('#00000000')

    // target=_blank and window.open ride the kill switch too — they leave the
    // shell for the real OS browser (in-panel tabs are M4)
    view.webContents.setWindowOpenHandler(({ url: openUrl }) => {
      void shell.openExternal(openUrl)
      return { action: 'deny' }
    })

    if (opts?.wireNav) {
      // every navigation event pushes fresh chrome state to the renderer
      const wc = view.webContents
      const push = (): void => this.pushNavState()
      wc.on('did-navigate', push)
      wc.on('did-navigate-in-page', push)
      wc.on('page-title-updated', push)
      wc.on('did-start-loading', push)
      wc.on('did-stop-loading', push)
      wc.on('did-fail-load', (_e, code, desc, validatedURL) => {
        // never fail quiet: -3 (ERR_ABORTED) is a normal cancelled navigation
        if (code !== -3)
          console.error(`[browser-panel] load failed: ${code} ${desc} (${validatedURL})`)
        push()
      })
    }
    return view
  }

  /** detach + destroy the view; the partition keeps every cookie and login */
  close(): void {
    const win = this.getWindow()
    if (this.view && win && !win.isDestroyed()) {
      try {
        win.contentView.removeChildView(this.view)
      } catch {
        /* already gone */
      }
      this.view.webContents.close()
    }
    this.view = null
    console.log('[browser-panel] engine detached')
  }

  /**
   * Track the panel rect. `null` detaches the view (panel hidden) WITHOUT
   * destroying it — the page keeps rendering off-screen and state survives
   * an open/close/open cycle inside one session.
   */
  setBounds(rect: BrowserPanelBounds | null): void {
    if (!this.view) return
    const win = this.getWindow()
    if (!win || win.isDestroyed()) return
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      if (win.contentView.children.includes(this.view)) {
        win.contentView.removeChildView(this.view)
      }
      return
    }
    if (!win.contentView.children.includes(this.view)) {
      win.contentView.addChildView(this.view)
    }
    this.view.setBounds({
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    })
  }

  navigate(url: string): void {
    if (!this.view) {
      this.open(url)
      return
    }
    const target = normalizeUrl(url)
    if (target) void this.view.webContents.loadURL(target)
  }

  back(): void {
    if (this.view?.webContents.navigationHistory.canGoBack()) {
      this.view.webContents.navigationHistory.goBack()
    }
  }

  forward(): void {
    if (this.view?.webContents.navigationHistory.canGoForward()) {
      this.view.webContents.navigationHistory.goForward()
    }
  }

  reload(): void {
    this.view?.webContents.reload()
  }

  private pushNavState(): void {
    if (!this.view) return
    const win = this.getWindow()
    if (!win || win.isDestroyed()) return
    const wc = this.view.webContents
    const state: BrowserNavState = {
      url: wc.getURL(),
      title: wc.getTitle(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      loading: wc.isLoading()
    }
    win.webContents.send(IPC.BROWSER_NAV_STATE, state)
  }

  /** app quit: destroy the views (partition data stays on disk for next run) */
  dispose(): void {
    this.close()
    if (this.mediaView) {
      this.mediaView.webContents.close()
      this.mediaView = null
    }
  }
}