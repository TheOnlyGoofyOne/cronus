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

/** the hairline between the two split panes (renderer mirrors this gap) */
export const SPLIT_GAP = 2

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
  /** who owns the tab: Alan browses his own, the agent gets hers — her tools
   *  NEVER navigate a tab Alan opened (Alan: "how do we ensure it's working
   *  on its own page, and not one we were on doing research?") */
  owner: 'alan' | 'agent'
}

export class BrowserPanelService {
  private tabs: Tab[] = []
  private activeId = -1
  private seq = 0
  /** split view (M4/Q): the RIGHT-pane tab. Left pane is always the active
   *  tab; null = single-pane mode. */
  private splitSecondaryId: number | null = null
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

  /** home button + new-tab landing (Alan: configurable in Settings → Workspace) */
  private homeUrl(): string {
    return this.settings.get().browser.home || 'https://www.google.com'
  }

  /** domain gate — Settings → Workspace block list; subdomains count as blocked */
  private isBlocked(url: string): boolean {
    const list = this.settings.get().browser.blockList ?? []
    if (!list.length) return false
    let host = ''
    try {
      host = new URL(url).hostname.toLowerCase()
    } catch {
      return false
    }
    return list.some((entry) => {
      const dom = entry.trim().toLowerCase()
      return dom !== '' && (host === dom || host.endsWith(`.${dom}`))
    })
  }

  /** never fail quiet: a refused navigation says WHY, in the panel itself */
  private notifyBlocked(url: string): void {
    console.warn(`[browser-panel] blocked by domain gate: ${url}`)
    const win = this.getWindow()
    if (win && !win.isDestroyed()) win.webContents.send(IPC.BROWSER_PANEL_BLOCKED, url)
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
        active: t.id === this.activeId,
        owner: t.owner,
        // per-tab flags so the split view can draw its own address bar per pane
        canGoBack: wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward(),
        loading: wc.isLoading()
      }
    })
  }

  /** create a tab and make it active. `land` loads the default page (panel UX);
   *  bare tabs (agent goto) skip the landing so nothing double-loads.
   *  `silent` skips the panel pop (boot-time tab restore must NOT grab the screen). */
  newTab(url?: string, land = true, silent = false, owner: 'alan' | 'agent' = 'alan', noThrottle = false): number {
    if (!this.enabled) {
      console.warn('[browser-panel] newTab ignored — browser.enabled is off')
      return -1
    }
    const id = ++this.seq
    const view = this.createView(id, noThrottle ? { backgroundThrottling: false } : undefined)
    this.tabs.push({ id, view, owner })
    this.activeId = id
    // a split pane that lost its right tab back to single mode
    if (this.splitSecondaryId === id) this.splitSecondaryId = null
    this.attachActive()
    if (land) {
      const target = url ? (normalizeUrl(url) ?? this.homeUrl()) : this.homeUrl()
      if (this.isBlocked(target)) this.notifyBlocked(target)
      else void view.webContents.loadURL(target)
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
    if (this.splitSecondaryId === id) {
      // clicked the right pane's own tab — swap the two panes (Chrome habit)
      this.splitSecondaryId = this.activeId
    }
    this.activeId = id
    this.attachActive()
    this.pushNavState()
  }

  /** split view: assign (or clear) the right-pane tab. Alt+click in the strip. */
  setSplitSecondary(id: number | null): void {
    if (id === null) {
      this.splitSecondaryId = null
      console.log('[browser-panel] split: exited — single pane')
    } else {
      if (!this.tabs.some((t) => t.id === id) || id === this.activeId) return
      this.splitSecondaryId = id
      console.log(`[browser-panel] split: right pane = tab ${id}, left = tab ${this.activeId}`)
    }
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
    if (this.splitSecondaryId === id) this.splitSecondaryId = null
    if (this.activeId === id) {
      // nearest survivor becomes active; last tab closed → engine idles empty
      const next = this.tabs[Math.min(idx, this.tabs.length - 1)]
      this.activeId = next ? next.id : -1
      if (next) this.attachActive()
    } else if (this.splitSecondaryId === null) {
      this.attachActive() // re-sync attachments after the split pane went away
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
   * The agent's OWN webContents for browser_* tools. She gets a dedicated
   * agent-owned tab — reused once it exists — and NEVER navigates a tab Alan
   * opened, even while he is mid-research on it. The panel is pushed visible
   * so he can watch her tab work (transparency), but his focused tab keeps
   * its page; one click away whenever he wants it back.
   */
  ensurePageContents(showPanel = false): WebContents {
    const mine = this.tabs.find((t) => t.owner === 'agent')
    if (mine) {
      this.activeId = mine.id
      this.attachActive()
      this.pushNavState()
      // explicit "open it for me to see" — pop the panel onto her tab
      if (showPanel) this.requestPanelVisible()
      return mine.view.webContents
    }
    // SILENT (Alan 2026-12-30: "blueprinting shouldn't bring up a chrome
    // window") — agent browsing never pops the panel on Alan's screen; her
    // tab exists with the accent dot, and HE opens the globe if he wants to
    // watch her work. backgroundThrottling stays OFF for the agent tab so
    // capturePage() works while the panel is hidden (detached views do not
    // paint — battery F caught empty screenshots otherwise).
    const id = this.newTab(undefined, false, true, 'agent', true)
    const tab = this.tabs.find((t) => t.id === id)
    if (!tab) throw new Error('browser engine is disabled (browser.enabled is off)')
    // explicit "open it for me to see" — pop the panel with her tab focused
    if (showPanel) this.requestPanelVisible()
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

  /** Capture a tab's page even when the panel is HIDDEN (view detached —
   *  a detached view never composites, so capturePage returns empty).
   *  Temporarily attaches the view OFF-SCREEN (-20000px) long enough to
   *  composite a frame, captures, then restores the previous attach state.
   *  Battery F: silent agent screenshots must work without popping the panel. */
  async captureTab(tabId: number | null): Promise<import('electron').NativeImage> {
    const win = this.getWindow()
    const tab = tabId != null ? this.tabs.find((t) => t.id === tabId) : this.tabs.find((t) => t.id === this.activeId)
    if (!tab) throw new Error('captureTab: no such tab')
    let attachedNow = false
    if (win && !win.isDestroyed() && !win.contentView.children.includes(tab.view)) {
      win.contentView.addChildView(tab.view)
      tab.view.setBounds({ x: -20000, y: 0, width: 1280, height: 800 })
      attachedNow = true
      // give the compositor a couple of frames to paint the off-screen view
      await new Promise((r) => setTimeout(r, 350))
    }
    try {
      const img = await tab.view.webContents.capturePage()
      return img
    } finally {
      if (attachedNow) {
        // restore: detach again unless the engine considers it attached-active
        try {
          if (!win || win.isDestroyed()) throw new Error('gone')
          const active = this.tabs.find((t) => t.id === this.activeId)
          const secondary = this.splitSecondaryId != null ? this.tabs.find((t) => t.id === this.splitSecondaryId) : null
          const shouldBeAttached = tab === active || tab === secondary
          if (!shouldBeAttached && win.contentView.children.includes(tab.view)) {
            win.contentView.removeChildView(tab.view)
          }
        } catch { /* window gone — view dies with it */ }
      }
    }
  }

  /** tell the renderer to show the panel (agent-browsing transparency) */
  requestPanelVisible(): void {
    const win = this.getWindow()
    if (win && !win.isDestroyed()) win.webContents.send(IPC.BROWSER_PANEL_SHOW)
  }

  /** attach the ACTIVE view — plus the split right pane when one is set —
   *  and detach (but keep alive) everything else */
  private attachActive(): void {
    const win = this.getWindow()
    if (!win || win.isDestroyed()) return
    const active = this.tabs.find((t) => t.id === this.activeId)
    const secondary =
      this.splitSecondaryId != null
        ? this.tabs.find((t) => t.id === this.splitSecondaryId)
        : null
    for (const t of this.tabs) {
      const attached = win.contentView.children.includes(t.view)
      const shouldAttach = t === active || t === secondary
      if (shouldAttach && !attached) {
        win.contentView.addChildView(t.view)
      } else if (!shouldAttach && attached) {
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
      // the gate holds for in-page links and redirects too, not just the address bar
      wc.on('will-navigate', (e, navUrl) => {
        if (this.isBlocked(navUrl)) {
          e.preventDefault()
          this.notifyBlocked(navUrl)
        }
      })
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
    const secondary =
      this.splitSecondaryId != null
        ? this.tabs.find((t) => t.id === this.splitSecondaryId)
        : null
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      for (const t of [active, secondary]) {
        if (t && win.contentView.children.includes(t.view)) {
          win.contentView.removeChildView(t.view)
        }
      }
      return
    }
    for (const t of [active, secondary]) {
      if (t && !win.contentView.children.includes(t.view)) {
        win.contentView.addChildView(t.view)
      }
    }
    if (secondary) {
      // split view: the renderer sends the WHOLE viewport rect; each pane
      // gets half minus the 2px hairline (renderer mirrors the same math)
      const x = Math.round(rect.x)
      const y = Math.round(rect.y)
      const half = Math.floor((Math.round(rect.width) - SPLIT_GAP) / 2)
      active.view.setBounds({ x, y, width: half, height: Math.round(rect.height) })
      secondary.view.setBounds({
        x: x + half + SPLIT_GAP,
        y,
        width: half,
        height: Math.round(rect.height)
      })
    } else {
      active.view.setBounds({
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      })
    }
  }

  /** a specific tab's contents, or the active one when no id is given
   *  (split view: each pane's bar drives its own tab) */
  private contentsFor(tabId?: number): WebContents | null {
    if (tabId != null) {
      return this.tabs.find((t) => t.id === tabId)?.view.webContents ?? null
    }
    return this.activeContents()
  }

  navigate(url: string, tabId?: number): void {
    const target = normalizeUrl(url)
    if (!target) return
    if (tabId == null) {
      const active = this.activeContents()
      if (!active) {
        const id = this.newTab(url)
        const tab = this.tabs.find((t) => t.id === id)
        return void tab?.view.webContents // navigation already queued by newTab
      }
      if (this.isBlocked(target)) return this.notifyBlocked(target)
      void active.loadURL(target)
      return
    }
    const wc = this.contentsFor(tabId)
    if (!wc) return
    if (this.isBlocked(target)) return this.notifyBlocked(target)
    void wc.loadURL(target)
  }

  back(tabId?: number): void {
    const wc = this.contentsFor(tabId)
    if (wc?.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
  }

  forward(tabId?: number): void {
    const wc = this.contentsFor(tabId)
    if (wc?.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
  }

  reload(tabId?: number): void {
    this.contentsFor(tabId)?.reload()
  }

  /** renderer pulls this at mount — the boot restore pushed state BEFORE
   *  the renderer existed, so its first push is lost (Alan: "tabs show up
   *  only when I hit the plus"). Pull fixes the race for good. */
  getNavState(): BrowserNavState {
    const wc = this.activeContents()
    return {
      url: wc?.getURL() ?? '',
      title: wc?.getTitle() ?? '',
      canGoBack: wc ? wc.navigationHistory.canGoBack() : false,
      canGoForward: wc ? wc.navigationHistory.canGoForward() : false,
      loading: wc?.isLoading() ?? false,
      tabs: this.listTabs(),
      activeTabId: this.activeId,
      splitSecondaryId: this.splitSecondaryId
    }
  }

  private pushNavState(): void {
    const win = this.getWindow()
    if (!win || win.isDestroyed()) return
    if (!this.tabs.length) return
    win.webContents.send(IPC.BROWSER_NAV_STATE, this.getNavState())
  }

  // ── tab persistence (Alan: "pages were not saved" across restart) ──

  private get tabsFile(): string {
    return join(app.getPath('userData'), 'cronus-browser-tabs.json')
  }

  private suppressPersist = false

  private persistTabs(): void {
    if (this.suppressPersist) return
    try {
      // owner rides along so her research tab is still HERS after a restart
      const saved = this.tabs
        .map((t) => ({ url: t.view.webContents.getURL(), owner: t.owner }))
        .filter((t) => t.url && t.url !== 'about:blank')
      writeFileSync(this.tabsFile, JSON.stringify(saved), 'utf-8')
    } catch (err) {
      console.warn('[browser-panel] tab persistence failed:', err)
    }
  }

  /** boot-time restore: recreate the last tab set WITHOUT popping the panel */
  restoreTabs(): void {
    if (!this.enabled) return
    let saved: { url: string; owner?: 'alan' | 'agent' }[] = []
    try {
      const raw = JSON.parse(readFileSync(this.tabsFile, 'utf-8')) as unknown
      // tolerate the old url-only format
      saved = Array.isArray(raw)
        ? raw.map((r) => (typeof r === 'string' ? { url: r } : (r as { url: string })))
        : []
    } catch {
      return // no saved tabs — first run, nothing to do
    }
    if (saved.length === 0) return
    for (const t of saved) {
      const id = this.newTab(undefined, false, true, t.owner === 'agent' ? 'agent' : 'alan')
      const tab = this.tabs.find((x) => x.id === id)
      if (tab && t.url) void tab.view.webContents.loadURL(t.url)
    }
    this.pushNavState()
    console.log(`[browser-panel] restored ${saved.length} tab(s) from last session`)
  }

  /** app quit: destroy every view (partition data + the tab list stay on disk) */
  dispose(): void {
    // closing tabs on the way out must NOT rewrite the saved list to empty
    this.suppressPersist = true
    this.closeAll()
    this.stopMedia()
  }
}