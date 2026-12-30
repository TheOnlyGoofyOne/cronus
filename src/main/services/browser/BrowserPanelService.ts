import { WebContentsView, session, shell, app, type BrowserWindow, type WebContents } from 'electron'
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import {
  IPC,
  type BrowserNavState,
  type BrowserPanelBounds,
  type BrowserTabInfo
} from '@shared/ipc'
import type { SettingsService } from '../SettingsService'

/**
 * CRN-12 — the embedded browser engine: TABS of WebContentsViews living in the
 * shell's contentView, driven by Alan's panel (bounds pushed from the
 * renderer), the agent's browser_* tools (same active tab — he watches), and
 * a detached audio-only media view.
 *
 * Design law (from the approved blueprint + Alan's rulings):
 *  - Real Chromium, embedded — NOT <webview>, NOT Playwright, NOT headless.
 *  - Dedicated persistent partition: browsing cookies/cache/logins fully
 *    isolated from app data (and they survive restarts).
 *  - No fingerprint spoofing, no CAPTCHA solving, ever.
 *  - Kill switch: `browser.enabled` off → views NEVER instantiate, panel hides.
 *  - Tab bar is M4 (Alan: "I do not see tabs" — pulled forward 2026-12-30);
 *    every tool + the panel operate on the ACTIVE tab.
 */

/** browsing lives here — cookies, cache, logins, all isolated from app data */
export const BROWSER_PARTITION = 'persist:cronus-browser'

/**
 * Address-bar input → URL. http(s) passes through; a dot-no-space string is a
 * domain (assume https); anything else becomes a Google search.
 */
export function normalizeUrl(input: string): string | null {
  const t = input.trim()
  if (!t) return null
  if (/^https?:\/\//i.test(t)) return t
  if (!/\s/.test(t) && t.includes('.')) return `https://${t}`
  return `https://www.google.com/search?q=${encodeURIComponent(t)}`
}

interface Tab {
  id: number
  view: WebContentsView
}

export class BrowserPanelService {
  private tabs: Tab[] = []
  private activeId = -1
  private seq = 0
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
    return this.tabs.length > 0
  }

  /** panel-open entry point (renderer): first open lands a tab; later opens keep pages */
  open(url?: string): void {
    if (!this.tabs.length) this.newTab(url, true)
  }

  /** tool/app entry point: close every tab */
  close(): void {
    this.closeAll()
  }

  listTabs(): BrowserTabInfo[] {
    return this.tabs.map((t) => {
      const wc = t.view.webContents
      return {
        id: t.id,
        title: wc.getTitle() || 'New tab',
        url: wc.getURL(),
        // active flag is derived in pushNavState; keep true here for simplicity
        active: t.id === this.activeId
      }
    })
  }

  /** create a tab and make it active. `land` loads the default page (panel UX);
   *  bare tabs (agent goto) skip the landing so nothing double-loads.
   *  `silent` skips the panel pop (boot-time tab restore must NOT grab the screen). */
  newTab(url?: string, land = true, silent = false): number {
    if (!this.enabled) {
      console.warn('[browser-panel] newTab ignored — browser.enabled is off')
      return -1
    }
    const id = ++this.seq
    const view = this.createView(id)
    this.tabs.push({ id, view })
    this.activeId = id
    this.attachActive()
    if (land) {
      void view.webContents.loadURL(
        url ? (normalizeUrl(url) ?? 'https://www.google.com') : 'https://www.google.com'
      )
    }
    if (!silent) this.requestPanelVisible()
    this.pushNavState()
    this.persistTabs()
    console.log(`[browser-panel] tab ${id} opened`)
    return id
  }

  selectTab(id: number): void {
    const tab = this.tabs.find((t) => t.id === id)
    if (!tab) return
    this.activeId = id
    this.attachActive()
    this.pushNavState()
  }

  closeTab(id: number): void {
    const idx = this.tabs.findIndex((t) => t.id === id)
    if (idx < 0) return
    const [tab] = this.tabs.splice(idx, 1)
    try {
      const win = this.getWindow()
      if (win && !win.isDestroyed()) win.contentView.removeChildView(tab.view)
    } catch {
      /* already detached */
    }
    tab.view.webContents.close()
    this.persistTabs()
    if (this.activeId === id) {
      // nearest survivor becomes active; last tab closed → engine idles empty
      const next = this.tabs[Math.min(idx, this.tabs.length - 1)]
      this.activeId = next ? next.id : -1
      if (next) this.attachActive()
    }
    this.pushNavState()
    console.log(`[browser-panel] tab ${id} closed`)
  }

  /** close every tab (tool browser_close / app quit) */
  closeAll(): void {
    for (const t of [...this.tabs]) this.closeTab(t.id)
    this.tabs = []
    this.activeId = -1
  }

  /** the active tab's webContents, or null when no tab exists */
  activeContents(): WebContents | null {
    const tab = this.tabs.find((t) => t.id === this.activeId)
    return tab ? tab.view.webContents : null
  }

  /**
   * The PAGE webContents for the agent's browser_* tools — a bare tab is
   * created when none exists (the caller navigates), and the panel is pushed
   * visible so Alan watches the work (transparency by design).
   */
  ensurePageContents(): WebContents {
    const active = this.activeContents()
    if (active) {
      this.requestPanelVisible()
      return active
    }
    const id = this.newTab(undefined, false)
    const tab = this.tabs.find((t) => t.id === id)
    if (!tab) throw new Error('browser engine is disabled (browser.enabled is off)')
    return tab.view.webContents
  }

  /**
   * A SEPARATE detached webContents dedicated to media playback — never
   * attached to any view, so it paints nothing; audio keeps playing
   * (backgroundThrottling off). Replaced the old Playwright "media tab".
   */
  ensureMediaContents(): WebContents {
    if (!this.mediaView) {
      this.mediaView = this.createView(-1, { backgroundThrottling: false })
    }
    return this.mediaView.webContents
  }

  hasMediaContents(): boolean {
    return this.mediaView !== null
  }

  mediaContents(): WebContents {
    if (!this.mediaView) throw new Error('No media view')
    return this.mediaView.webContents
  }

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

  /** attach only the ACTIVE view; detach (but keep alive) everything else */
  private attachActive(): void {
    const win = this.getWindow()
    if (!win || win.isDestroyed()) return
    const active = this.tabs.find((t) => t.id === this.activeId)
    for (const t of this.tabs) {
      const attached = win.contentView.children.includes(t.view)
      if (t === active) {
        if (!attached) win.contentView.addChildView(t.view)
      } else if (attached) {
        win.contentView.removeChildView(t.view)
      }
    }
  }

  /** shared view construction: dedicated partition, sandboxed, nav-state wired */
  private createView(
    tabId: number,
    opts?: { backgroundThrottling?: boolean; wireNav?: boolean }
  ): WebContentsView {
    // media permissions on the browsing partition mirror the default session
    const ses = session.fromPartition(BROWSER_PARTITION)
    ses.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(permission === 'media')
    })
    // (light color scheme is pinned app-wide via nativeTheme.themeSource in
    // index.ts — pages render like Chrome, not like the dark OS theme)

    const view = new WebContentsView({
      webPreferences: {
        partition: BROWSER_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: opts?.backgroundThrottling ?? true
      }
    })
    // white like a browser during loads — the page itself is light too now
    view.setBackgroundColor('#ffffffff')

    // target=_blank and window.open leave the shell for the real OS browser
    view.webContents.setWindowOpenHandler(({ url: openUrl }) => {
      void shell.openExternal(openUrl)
      return { action: 'deny' }
    })

    if (opts?.wireNav !== false && tabId >= 0) {
      // every navigation event pushes fresh chrome state to the renderer
      const wc = view.webContents
      const push = (): void => this.pushNavState()
      wc.on('did-navigate', () => {
        push()
        this.persistTabs() // remember where every tab lives (survives restart)
      })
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

  /**
   * Track the panel rect. Applied to the ACTIVE view only. `null` detaches
   * (panel hidden) WITHOUT destroying — pages survive an open/close cycle.
   */
  setBounds(rect: BrowserPanelBounds | null): void {
    const win = this.getWindow()
    if (!win || win.isDestroyed()) return
    const active = this.tabs.find((t) => t.id === this.activeId)
    if (!active) return
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      if (win.contentView.children.includes(active.view)) {
        win.contentView.removeChildView(active.view)
      }
      return
    }
    if (!win.contentView.children.includes(active.view)) {
      win.contentView.addChildView(active.view)
    }
    active.view.setBounds({
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    })
  }

  navigate(url: string): void {
    const active = this.activeContents()
    if (!active) {
      const id = this.newTab(url)
      const tab = this.tabs.find((t) => t.id === id)
      return void tab?.view.webContents // navigation already queued by newTab
    }
    const target = normalizeUrl(url)
    if (target) void active.loadURL(target)
  }

  back(): void {
    const wc = this.activeContents()
    if (wc?.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
  }

  forward(): void {
    const wc = this.activeContents()
    if (wc?.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
  }

  reload(): void {
    this.activeContents()?.reload()
  }

  private pushNavState(): void {
    const win = this.getWindow()
    if (!win || win.isDestroyed()) return
    const wc = this.activeContents()
    if (!wc) return
    const state: BrowserNavState = {
      url: wc.getURL(),
      title: wc.getTitle(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      loading: wc.isLoading(),
      tabs: this.listTabs(),
      activeTabId: this.activeId
    }
    win.webContents.send(IPC.BROWSER_NAV_STATE, state)
  }

  // ── tab persistence (Alan: "pages were not saved" across restart) ──

  private get tabsFile(): string {
    return join(app.getPath('userData'), 'cronus-browser-tabs.json')
  }

  private suppressPersist = false

  private persistTabs(): void {
    if (this.suppressPersist) return
    try {
      const urls = this.tabs
        .map((t) => t.view.webContents.getURL())
        .filter((u) => u && u !== 'about:blank')
      writeFileSync(this.tabsFile, JSON.stringify(urls), 'utf-8')
    } catch (err) {
      console.warn('[browser-panel] tab persistence failed:', err)
    }
  }

  /** boot-time restore: recreate the last tab set WITHOUT popping the panel */
  restoreTabs(): void {
    if (!this.enabled) return
    let urls: string[] = []
    try {
      urls = JSON.parse(readFileSync(this.tabsFile, 'utf-8')) as string[]
    } catch {
      return // no saved tabs — first run, nothing to do
    }
    if (!Array.isArray(urls) || urls.length === 0) return
    for (const u of urls) {
      const id = this.newTab(undefined, false, true)
      const tab = this.tabs.find((t) => t.id === id)
      if (tab && u) void tab.view.webContents.loadURL(u)
    }
    this.pushNavState()
    console.log(`[browser-panel] restored ${urls.length} tab(s) from last session`)
  }

  /** app quit: destroy every view (partition data + the tab list stay on disk) */
  dispose(): void {
    // closing tabs on the way out must NOT rewrite the saved list to empty
    this.suppressPersist = true
    this.closeAll()
    this.stopMedia()
  }
}