import {
  app,
  BrowserWindow,
  globalShortcut,
  Menu,
  nativeImage,
  nativeTheme,
  screen,
  session,
  shell,
  Tray
} from 'electron'
import { copyFileSync, cpSync, existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { IPC, type WindowMode } from '@shared/ipc'
import { TRAY_ICON_PNG_BASE64 } from './trayIcon'
import { registerIpc } from './ipc'
import { SettingsService } from './services/SettingsService'
import { SystemStatsService } from './services/SystemStatsService'
import { LhmTelemetryService } from './services/LhmTelemetryService'
import { WeatherService } from './services/WeatherService'
import { CommandService } from './services/CommandService'
import { AIService, CRONUS_SYSTEM_PROMPT } from './services/ai/AIService'
import { SttService } from './services/voice/SttService'
import { TtsService } from './services/voice/TtsService'
import { ToolRegistry } from './services/tools/ToolRegistry'
import { MemoryService } from './services/MemoryService'
import { UsageLedgerService } from './services/UsageLedgerService'
import { InFlightLedgerService } from './services/InFlightLedgerService'
import { EunomiaService } from './services/eunomia/EunomiaService'
import { CardService } from './services/CardService'
import { registerCardScheme, handleCardScheme } from './cardScheme'
import { startCardMediaServer } from './services/CardMediaServer'
import { SchedulerService } from './services/SchedulerService'
import { pushNtfy, DEFAULT_NTFY_TOPIC } from './services/ntfyPush'
import { PushEventService } from './services/PushEventService'
import { HealthProbeService } from './services/HealthProbeService'
import { initNotificationCache } from './services/notificationCache'
import { dataHome } from './services/dataPaths'
import { BriefService } from './services/BriefService'
import { SleepJobService } from './services/SleepJobService'
import { SecretsService } from './services/SecretsService'
import { EmbeddingService } from './services/EmbeddingService'
import { BrowserService } from './services/BrowserService'
import { VisionService } from './services/VisionService'
import { OcrService } from './services/OcrService'
import { UnityService } from './services/unity/UnityService'
import { UnrealService } from './services/UnrealService'
import { PluginService } from './services/PluginService'
import { MediaService } from './services/MediaService'
import { WorkspaceService } from './services/WorkspaceService'
import { PreviewServer } from './services/PreviewServer'
import { GitService } from './services/GitService'
import { CacheService } from './services/CacheService'
import { CleanerService } from './services/CleanerService'
import { SkillsService } from './services/skills/SkillsService'
import { ensureSkillsHome } from './services/skills/skillsPaths'
import { McpClientService } from './services/mcp/McpClientService'
import { PortalService } from './services/PortalService'
import { BrowserPanelService } from './services/browser/BrowserPanelService'
import { installTextContextMenu } from './services/TextContextMenuService'

// CRN-9 M1.1: the cardfile:// scheme must be declared BEFORE app ready
registerCardScheme()

// CRN-12 M2: the internal engine is the only browser now — media playback
// (the detached media view) needs autoplay-with-sound like the old Playwright
// launch args gave it.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

// CRN-12: web pages render like Chrome (light), not like the dark OS theme —
// Chromium's prefers-color-scheme follows nativeTheme, and Alan's pages were
// coming up black. The Cronus UI is custom-styled dark CSS and never reads
// this query, so pinning light only affects browsed pages (and native menus).
nativeTheme.themeSource = 'light'

// Pin a stable identity BEFORE any service reads app.getPath('userData').
// This guarantees `npm run dev` and the installed .exe share one profile
// (%APPDATA%\CRONUS) — so safeStorage-encrypted API keys, memory and
// settings are the same in both. Without this, a dev run can resolve to
// the default "Electron" profile and appear to "lose" the keys.
app.setName('CRONUS')
try {
  app.setPath('userData', join(app.getPath('appData'), 'CRONUS'))
} catch {
  /* appData unavailable this early on some platforms; default is fine */
}
// unpackaged runs only: point at a throwaway profile (automated UI checks,
// experiments) without touching the real settings, keys or history
if (!app.isPackaged && process.env.CRONUS_USER_DATA) app.setPath('userData', process.env.CRONUS_USER_DATA)

// dev only: expose CDP so tooling can inspect the running renderer
// 9224, not 9223: a zombie kernel socket on 9223 (dead-PID listener leak,
// 2026-12-22) blocks rebinding until reboot — bind() fails with 0x2740.
// 2026-12-29: the SAME zombie hit 9224 (leak survives every process kill —
// it is kernel-held, only a reboot clears it). CRONUS_CDP_PORT overrides
// the port so verification can keep running on a fresh port between reboots.
if (!app.isPackaged)
  app.commandLine.appendSwitch(
    'remote-debugging-port',
    process.env.CRONUS_CDP_PORT || '9224'
  )

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let isQuitting = false
let windowMode: WindowMode = 'full'
/** bounds of the last full-size window, restored when leaving compact/orb */
let fullBounds: Electron.Rectangle | null = null
/** full mode opens maximized by default; remember if the user un-maximized it */
let fullMaximized = true
/** where the user dragged the floating orb — restored instead of re-snapping
 *  it to the bottom-right corner every time orb mode is entered */
let orbPosition: { x: number; y: number } | null = null

const MODE_SIZES = {
  full: { width: 1500, height: 940 },
  compact: { width: 400, height: 560 },
  orb: { width: 128, height: 128 }
} as const

const settings = new SettingsService()

// ONE PROMPT (CRN-20, Alan 2026-12-30): the editable system prompt in Settings
// is the single source of truth — the personality preset compiler is retired.
// First boot: seed the override with the shipped harness base so what Settings
// shows and edits is exactly what she thinks from. Key-ABSENT check only — a
// deliberately cleared prompt is never stomped on later boots.
if (settings.get().systemPromptOverride === undefined) {
  settings.set({ systemPromptOverride: CRONUS_SYSTEM_PROMPT })
}

const stats = new SystemStatsService()
// CRN-31: the floating telemetry panel's 1 s feed (LHM sidecar on :8085)
const telemetry = new LhmTelemetryService()
const weather = new WeatherService(settings)
const commands = new CommandService()
const embeddings = new EmbeddingService(settings)
const memory = new MemoryService(embeddings)
const secrets = new SecretsService() // encrypted API-key / password vault
const scheduler = new SchedulerService() // timers + daily jobs (SQLite + 30s heartbeat)
// CRN-12 M1: the embedded browser panel — WebContentsView engine behind the
// globe button. Feature-flagged: settings.browser.enabled is the kill switch.
const browserPanel = new BrowserPanelService(() => mainWindow, settings)
// CRN-12 M2 (Alan's ruling): the agent's browser API is rewritten ONTO the
// internal engine — Playwright-over-installed-Chrome is gone. One browser.
const browser = new BrowserService(browserPanel)
const media = new MediaService(browser, settings)
const workspace = new WorkspaceService(settings)
const preview = new PreviewServer(workspace)
const git = new GitService(settings, workspace)
const cleaner = new CleanerService()
// CRN-18 M2: Eunomia — the house of record, in-process. Shares
// databases\eunomia.db with the MCP server via WAL.
const eunomia = new EunomiaService()

// CRN-22: the clock Cronus keeps — native push events + the MB-1 brief
// generator. Deps ride as lazy arrows so declaration order here never
// matters; the closures only run at fire time.
const pushEvents = new PushEventService()
// CRN-29 M2: the nightly sleep job — distills the day into memory on the
// same clock. Resident-brain law holds; runs log to sleep-logs\.
const sleepJob = new SleepJobService({ memory })
// CRN-41: the notification cache lives in the push domain's existing home
// (Alan: no dbs in win dirs — all files live in the cronus folder structure).
initNotificationCache(join(dataHome(), 'cronus-schedules.db'))
// CRN-30: ONE probe source for the monitor card, the watchdog cron, and the
// brief's health line. Deps ride as lazy arrows (declaration order here never
// matters — the closures only run at probe time).
const healthProbe = new HealthProbeService({
  mcpPeers: () => mcp.list(),
  kokoroUrl: () => {
    const engines = settings.get().voice.customTtsEngines ?? []
    return engines.find((e) => e.format === 'kokoro')?.baseUrl ?? null
  },
  latestMonitorFireIso: () => {
    const ev = pushEvents.list().find((e) => e.spec === 'monitor')
    if (!ev) return null
    return pushEvents.fires(300).find((f) => f.eventId === ev.id)?.firedAt ?? null
  }
})
const briefs = new BriefService({
  eunomia,
  mcp: { list: () => mcp.list() },
  scheduler: { list: () => scheduler.list() },
  pushEventsList: () => pushEvents.list(),
  toolCount: () => tools.defs().length,
  sleepMemories: () =>
    memory.recentSleepMemories(new Date(Date.now() - 24 * 3600 * 1000).toISOString()),
  healthProbe
})
const cards = new CardService() // CRN-9 M1: show_card file delivery
const skills = new SkillsService(settings) // SKILLS settings page twin of skillsIndex()
// CRN-20: the ONE skills home is <cronus root>\user-skills — make sure it
// exists (fresh installs). Idempotent: an existing home is never touched.
ensureSkillsHome()
const mcp = new McpClientService() // MCP peers (stdio + http)
// CRN-32 item 3: the in-flight ledger — write-ahead notes that survive death
// (crash/abort/error), checked first on wake, cleared only at confirm.
const inflight = new InFlightLedgerService()
const tools = new ToolRegistry({
  stats,
  commands,
  memory,
  browser,
  vision: new VisionService(settings),
  ocr: new OcrService(),
  unity: new UnityService(),
  unreal: new UnrealService(),
  media,
  workspace,
  git,
  secrets,
  cleaner,
  scheduler,
  eunomia,
  inflight,
  sessionId: () => memory.activeConversationId()
})
// USAGE-CARD (Alan 2026-12-30): monthly token ledger — every finished turn
// rides AIService.finish(), which appends here. Card reads it back over IPC.
const usageLedger = new UsageLedgerService()
// CRN-24: the per-chat cache territory for unfiled chats — startup sweep +
// daily timer; silent by design (ruling 7: no UI, no toggle).
const cache = new CacheService()
cache.start()
const ai = new AIService(settings, tools, memory, mcp, usageLedger, cache, inflight)
// CRN-5: the Phone Portal — token-gated HTTP/WS door into the main chat.
// OFF by default; Settings → Portal enables it. Additive: the desktop app
// never routes through it, it only mirrors AI events out to phones.
const stt = new SttService(settings)
const tts = new TtsService(settings)
// CRN-10 stage 2: the portal routes voice through these SAME instances —
// one settings truth, two doors (desktop IPC + portal WS).
const portal = new PortalService({ settings, ai, memory, tools, weather, stats, stt, tts, cache })
const plugins = new PluginService()

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: MODE_SIZES.full.width,
    height: MODE_SIZES.full.height,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    frame: false,
    transparent: true, // enables the round orb mode; full mode paints opaque
    backgroundColor: '#00000000',
    titleBarStyle: 'hidden',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true, // Studio's live preview pane embeds a <webview>
      backgroundThrottling: false // keep voice/audio alive when hidden to tray
    }
  })

  mainWindow.on('ready-to-show', () => {
    // open full-screen (maximized) by default
    if (windowMode === 'full') mainWindow?.maximize()
    mainWindow?.show()
  })

  // track the user's own maximize/restore while in full mode
  mainWindow.on('maximize', () => {
    if (windowMode === 'full') fullMaximized = true
  })
  mainWindow.on('unmaximize', () => {
    if (windowMode === 'full') fullMaximized = false
  })

  // remember where the user drags the floating orb (native-drag 'moved' event)
  // so it reopens in the same spot instead of snapping back to the corner
  mainWindow.on('moved', () => {
    if (windowMode === 'orb' && mainWindow && !mainWindow.isDestroyed()) {
      const [x, y] = mainWindow.getPosition()
      orbPosition = { x, y }
    }
  })

  // Tell the renderer when the window comes back from minimize/hidden. The
  // Page Visibility API does NOT fire on minimize here (backgroundThrottling
  // is off), so hands-free relies on this to re-arm the mic — otherwise the
  // suspended audio capture never recovers without a manual mic toggle.
  const notifyShown = (): void => {
    if (!mainWindow?.isDestroyed()) mainWindow?.webContents.send(IPC.WINDOW_SHOWN)
    stats.resume()
    telemetry.resume() // CRN-31: the panel's feed wakes with the HUD
    refreshTrayMenu() // tray label flips with visibility (Hide/Open)
  }
  mainWindow.on('restore', notifyShown)
  mainWindow.on('show', notifyShown)

  // The mirror of the above. backgroundThrottling is off so Chromium keeps
  // running rAF and CSS animations at full rate for a window nobody can see —
  // the orb would happily render 60fps from the tray. Tell the renderer to park
  // its visual loops, and stop polling hardware telemetry for a hidden HUD.
  // Audio/voice is untouched: it does not depend on either signal.
  const notifyHidden = (): void => {
    if (!mainWindow?.isDestroyed()) mainWindow?.webContents.send(IPC.WINDOW_HIDDEN)
    stats.pause()
    telemetry.pause() // CRN-31: a hidden panel polls nobody
    refreshTrayMenu() // tray label flips with visibility (Hide/Open)
  }
  mainWindow.on('hide', notifyHidden)
  mainWindow.on('minimize', notifyHidden)

  // external links open in the OS browser, never inside the shell
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  // right-click text menu: spell suggestions + edit actions in every text
  // field (Alan, 2026-12-31 — Electron never pops its own context menu;
  // the app must build one from the 'context-menu' event)
  installTextContextMenu(mainWindow)

  // closing the window hides CRONUS to the tray — it keeps running in the
  // background until the user explicitly quits from the tray menu. X hides in
  // ALL modes (dev included): Alan's expectation is tray-resident, and the
  // minimize button keeps the taskbar window while X parks it in the tray.
  // Historical trade-off retired: a hidden DEV instance holds the
  // single-instance lock, so a bare `npm run dev` over it surfaces the old
  // instance's window — but the standard restart procedure taskkills electron
  // first (nuclear restart), so the stale-window trap doesn't apply.
  mainWindow.on('close', (e) => {
    if (isQuitting) return
    e.preventDefault()
    hideToTray()
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

/** Apply a presentation mode: full app, compact panel, or floating orb. */
function setWindowMode(mode: WindowMode): void {
  if (!mainWindow) return
  const wasFull = windowMode === 'full'
  if (wasFull && mode !== 'full' && !mainWindow.isMinimized()) {
    // remember how full mode was left so we can restore it exactly
    fullMaximized = mainWindow.isMaximized()
    if (!fullMaximized) fullBounds = mainWindow.getBounds()
  }
  windowMode = mode
  const size = MODE_SIZES[mode]

  if (mode === 'full') {
    mainWindow.setAlwaysOnTop(false)
    mainWindow.setMinimumSize(1100, 700)
    mainWindow.setResizable(true)
    if (fullMaximized) mainWindow.maximize()
    else if (fullBounds) mainWindow.setBounds(fullBounds)
    else mainWindow.setSize(size.width, size.height)
  } else {
    if (mainWindow.isMaximized()) mainWindow.unmaximize() // shrink cleanly to the widget
    // compact / orb: small, pinned, parked bottom-right of the display
    mainWindow.setResizable(false)
    mainWindow.setMinimumSize(size.width, size.height)
    mainWindow.setAlwaysOnTop(true, 'floating')
    mainWindow.setSize(size.width, size.height)
    // orb mode restores where the user dragged it (clamped back on-screen in
    // case it was left at an edge); otherwise park bottom-right
    if (mode === 'orb' && orbPosition) {
      const c = clampToScreen(orbPosition.x, orbPosition.y, size.width, size.height)
      mainWindow.setPosition(c.x, c.y)
    } else {
      const area = screen.getPrimaryDisplay().workArea
      const margin = 24
      mainWindow.setPosition(
        area.x + area.width - size.width - margin,
        area.y + area.height - size.height - margin
      )
    }
  }
  if (!mainWindow.isVisible()) mainWindow.show()
  mainWindow.webContents.send(IPC.WINDOW_MODE_CHANGED, mode)
}

/**
 * Clamp a window position to the nearest display so the orb can never be
 * dropped fully off-screen and lost.
 */
function clampToScreen(x: number, y: number, w: number, h: number): { x: number; y: number } {
  const { bounds } = screen.getDisplayNearestPoint({ x: Math.round(x), y: Math.round(y) })
  return {
    x: Math.round(Math.min(Math.max(x, bounds.x - w / 3), bounds.x + bounds.width - w / 1.5)),
    y: Math.round(Math.min(Math.max(y, bounds.y), bounds.y + bounds.height - h / 1.5))
  }
}

/**
 * Move the floating orb window to an absolute screen position. Driven by the
 * renderer's manual drag (we no longer use -webkit-app-region: drag, which on
 * Windows swallowed the click-to-talk tap and jittered the transparent window).
 * Only honored in orb mode; the `moved` handler keeps orbPosition in sync so it
 * reopens where the user left it. No animation → 1:1 with the cursor.
 */
function moveOrb(x: number, y: number): void {
  if (windowMode !== 'orb' || !mainWindow || mainWindow.isDestroyed()) return
  mainWindow.setPosition(Math.round(x), Math.round(y), false)
}

function showMainWindow(mode: WindowMode = 'full'): void {
  if (!mainWindow) {
    createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  setWindowMode(mode)
  mainWindow.show()
  mainWindow.focus()
}

function hideToTray(): void {
  mainWindow?.hide()
}

function createTray(): void {
  const icon = nativeImage.createFromDataURL(`data:image/png;base64,${TRAY_ICON_PNG_BASE64}`)
  tray = new Tray(icon)
  tray.setToolTip('CRONUS')
  tray.on('double-click', () => showMainWindow('full'))
  // Left-click TOGGLES, matching the menu label: visible -> hide to tray,
  // hidden/minimized -> bring it back.
  tray.on('click', () => {
    if (
      mainWindow &&
      !mainWindow.isDestroyed() &&
      mainWindow.isVisible() &&
      !mainWindow.isMinimized()
    ) {
      hideToTray()
    } else {
      showMainWindow(windowMode === 'full' ? 'full' : windowMode)
    }
  })
  refreshTrayMenu()
}

function refreshTrayMenu(): void {
  if (!tray) return
  const handsFree = settings.get().voice.handsFree
  const visible =
    !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()
  tray.setContextMenu(
    Menu.buildFromTemplate([
      visible
        ? { label: 'Hide CRONUS', click: () => hideToTray() }
        : { label: 'Open CRONUS', click: () => showMainWindow('full') },
      { label: 'Orb widget', click: () => showMainWindow('orb') },
      { type: 'separator' },
      {
        label: 'Hands-free',
        type: 'checkbox',
        checked: handsFree,
        click: () => {
          if (mainWindow && !mainWindow.isVisible()) mainWindow.show()
          mainWindow?.webContents.send(IPC.HANDSFREE_TOGGLE)
        }
      },
      { type: 'separator' },
      {
        label: 'Quit CRONUS',
        click: () => {
          isQuitting = true
          app.quit()
        }
      }
    ])
  )
}

/**
 * One-time migration from the pre-rename install ("JARVIS X"): copies
 * the memory database, history and plugins into the new CRONUS
 * userData folder. IMPORTANT: safeStorage blobs are tied to the
 * profile's Local State key, NOT just the Windows user — encrypted
 * values from the old profile are unreadable here, so the settings
 * copy strips `enc:` values (those keys must be re-entered) instead of
 * letting them decay into empty strings. Never overwrites anything
 * CRONUS has already written; the old folder is left untouched.
 */
function migrateFromJarvisX(): void {
  const newDir = app.getPath('userData')
  const oldDir = join(app.getPath('appData'), 'JARVIS X')
  if (!existsSync(oldDir)) return
  try {
    const oldSettings = join(oldDir, 'jarvis-settings.json')
    const newSettings = join(newDir, 'cronus-settings.json')
    // never resurrect pre-rename settings when CRONUS settings exist in
    // any form — SettingsService recovers from its .bak on its own
    if (
      existsSync(oldSettings) &&
      !existsSync(newSettings) &&
      !existsSync(`${newSettings}.bak`)
    ) {
      // NUKE (2026-12-28): the legacy apiKeys strip is gone — those fields no
      // longer exist; SettingsService strips any dead legacy keys it finds.
      const s = JSON.parse(readFileSync(oldSettings, 'utf-8')) as Record<string, unknown>
      writeFileSync(newSettings, JSON.stringify(s, null, 2), 'utf-8')
      console.log('[migrate] settings copied')
    }
    for (const [oldName, newName] of [
      ['jarvis-memory.db', 'cronus-memory.db'],
      ['jarvis-history.json', 'cronus-history.json']
    ]) {
      const src = join(oldDir, oldName)
      const dest = join(newDir, newName)
      if (existsSync(src) && !existsSync(dest)) {
        copyFileSync(src, dest)
        console.log(`[migrate] ${oldName} → ${newName}`)
      }
    }
    const oldPlugins = join(oldDir, 'plugins')
    const newPlugins = join(newDir, 'plugins')
    if (existsSync(oldPlugins) && !existsSync(newPlugins)) {
      cpSync(oldPlugins, newPlugins, { recursive: true })
      console.log('[migrate] plugins folder copied')
    }
  } catch (err) {
    console.error('[migrate] migration failed (old data left untouched):', err)
  }
}

// single-instance: relaunching focuses the running CRONUS instead of a 2nd copy
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => showMainWindow('full'))

  void app.whenReady().then(() => {
    migrateFromJarvisX()

    // the voice system needs the microphone; everything else is denied
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(permission === 'media')
    })

    // CRN-9 M1.1: serve show_card files from their own scheme (no inherited CSP)
    handleCardScheme()
    // CRN-31: video cards ride a localhost HTTP Range server — Chromium's
    // media loader cannot be trusted with big files on a custom scheme
    startCardMediaServer()

    createWindow()
    createTray()
    // CRN-12: bring back the tabs from the last session (silent — the panel
    // stays closed until Alan clicks the globe; his pages are already there)
    browserPanel.restoreTabs()
    registerIpc(() => mainWindow, {
      ai,
      settings,
      weather,
      commands,
      stt,
      tts,
      memory,
      secrets,
      plugins,
      workspace,
      scheduler,
      preview,
      git,
      cleaner,
      skills,
      tools,
      mcp,
      portal,
      usageLedger,
      cards,
      browserPanel,
      eunomia,
      pushEvents,
      healthProbe,
      cache,
      window: {
        setMode: setWindowMode,
        show: showMainWindow,
        hide: hideToTray,
        quit: () => {
          isQuitting = true
          app.quit()
        },
        moveOrb,
        onHandsFreeChanged: refreshTrayMenu
      }
    })
    void stats.start(() => mainWindow)
    void telemetry.start(() => mainWindow) // CRN-31
    void memory
      .init()
      .then(() => {
        // CRN-44: the unattended lane — seeded idempotently at startup so it
        // can never be missing when an origin-null / unfiled-origin fire
        // comes looking for a home. Degrades honestly: a seed failure leaves
        // today's behavior (fresh unfiled chat), never a crash.
        try {
          memory.seedUnattendedLane()
        } catch (err) {
          console.warn('[crn-44] lane seed failed:', err)
        }
      })
      .catch((err) => console.warn('[crn-44] lane seed skipped (memory init failed):', err))
    void eunomia.init()
    // bring the portal up if settings say it's on (idempotent; no-op when off)
    portal.sync()
    void secrets.init()
    void plugins.load()
    // MCP peers connect after the window exists so status pushes have a home.
    // stdio peers connect at boot; http peers (UE5) lazy-connect
    // on first tool use — a closed editor never jams the tool list.
    const mcpWin = mainWindow
    if (mcpWin) {
      mcp.attachWindow(mcpWin)
      mcpWin.webContents.on('did-finish-load', () => mcp.attachWindow(mcpWin))
    }
    void mcp.init()
    // Scheduler fires now travel to the RENDERER, not straight into ai.chat():
    // a main-process chat synthesizes a requestId the store never marked active,
    // so every token was dropped (the silent-fire bug). Pushed events ride the
    // normal chat path — chat card, streaming tokens, voice — for free.
    // CRN-23: notify events never reach here at all — SchedulerService pushed
    // them to the phone and closed their receipt itself. Chat/both events
    // wake the configured brain first (the schedule IS the director's ask —
    // a scoped pre-approval); a wake failure degrades honestly, never silent.
    scheduler.wire(
      (schedule) => {
        const win = mainWindow
        if (!win || win.isDestroyed()) return
        if (schedule.mode === 'notify') return
        void (async () => {
          const wake = await ai.ensureBrainReady()
          if (win.isDestroyed()) return
          if (!wake.ok) {
            console.warn('[scheduler] wake failed, degrading:', schedule.label, wake.detail)
            if (schedule.mode === 'both') {
              // the honest-failure template rides the receipt — one push
              scheduler.receipt(
                schedule.id,
                'error',
                `did not run — brain wake failed: ${wake.detail}`
              )
            } else {
              // chat mode: the failure is honest in-conversation, but the
              // director still hears it — raw reminder, never silent
              const topic = schedule.ntfyTopic.trim() || DEFAULT_NTFY_TOPIC
              await pushNtfy(
                topic,
                schedule.label,
                `${schedule.prompt}\n\n(raw reminder — brain wake failed: ${wake.detail})`,
                'high',
                { source: schedule.label, kind: 'reminder' }
              )
              scheduler.receipt(schedule.id, 'error', `brain wake failed: ${wake.detail}`)
            }
            return
          }
          win.webContents.send(IPC.NOTIFY, {
            title: '⏰ ' + schedule.label,
            body: 'Schedule fired — running its prompt now.',
            kind: 'info'
          })
          win.webContents.send(IPC.SCHEDULE_FIRED, {
            requestId: 'sched-' + schedule.id + '-' + Date.now(),
            scheduleId: schedule.id,
            label: schedule.label,
            prompt: schedule.prompt,
            // CRN-23 origin routing law: fires where it was born; the renderer
            // opens a fresh agentic chat when there is no origin
            originChatId: schedule.originChatId
          })
        })()
      },
      () => mainWindow
    )
    void scheduler.init()

    // CRN-22: push events ride their own door. Background events go through
    // BriefService (generate, disk-log, ntfy push, receipt); chat events join
    // the schedule path above — chat card, streaming tokens, voice — for free.
    pushEvents.wire({
      background: (ev) =>
        // CRN-29: the sleep job rides its own spec on the same clock — a
        // skipped night (no material, no resident brain) is a clean receipt
        // with the honest reason, never a fake error.
        ev.spec === 'memorysleep'
          ? sleepJob.run().then((r) => ({
              status: r.status === 'error' ? ('error' as const) : ('clean' as const),
              detail: r.detail,
              briefPath: r.logPath
            }))
          : // CRN-30: the watchdog tick — probe, diff, transition-only alerts.
            // Receipt rows are pruned right after so 288 fires/day never
            // drown the log (newest 50 watchdog fires survive).
            ev.spec === 'monitor'
            ? healthProbe.watchdogTick().then((detail) => {
                pushEvents.pruneMonitorFires()
                return { status: 'clean' as const, detail, briefPath: null }
              })
            : briefs.generateAndPush(ev),
      chat: (ev) => {
        const win = mainWindow
        if (!win || win.isDestroyed()) return
        win.webContents.send(IPC.SCHEDULE_FIRED, {
          requestId: 'push-' + ev.id + '-' + Date.now(),
          scheduleId: ev.id,
          label: ev.name,
          prompt: ev.prompt
        })
      }
    })
    void pushEvents.init()
    // CRN-30: prime the probe at boot so the card has real data immediately
    // (the first watchdog tick then diffs against this baseline — a boot
    // with something already down alerts on transition, never on baseline).
    void healthProbe.run()

    // Piper voices are bundled in resources and resolved live from the
    // selected voice id (TtsService.resolvePiper) — nothing to auto-fill.

    // CTRL+SPACE anywhere: summon CRONUS and toggle the command palette
    globalShortcut.register('CommandOrControl+Space', () => {
      if (!mainWindow) return
      if (windowMode !== 'full') setWindowMode('full')
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
      mainWindow.webContents.send(IPC.PALETTE_TOGGLE)
    })

    app.on('activate', () => showMainWindow('full'))
  })

  // do NOT quit when the window is hidden to tray; only a real quit ends it
  app.on('window-all-closed', () => {
    if (isQuitting) app.quit()
  })

  app.on('before-quit', () => {
    isQuitting = true
    stats.stop()
    telemetry.stop() // CRN-31
    workspace.dispose() // kills the persistent terminal + file watcher
    preview.dispose() // stops the static preview server
    mcp.shutdown() // kills every stdio MCP child — zero orphans on clean quit
    void browser.close() // also closes the media tab
    browserPanel.dispose() // CRN-12: detach the embedded view (partition data persists)
  })

  app.on('will-quit', () => {
    globalShortcut.unregisterAll()
    tray?.destroy()
  })
}
