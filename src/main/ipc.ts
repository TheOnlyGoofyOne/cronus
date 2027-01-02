import { ipcMain, dialog, shell, type BrowserWindow } from 'electron'
import { normalize, join, sep } from 'path'
import { readFileSync } from 'node:fs'
import { cronusRoot } from './services/dataPaths'
import {
  IPC,
  type ApprovalDecision,
  type WindowControlAction,
  type WindowMode
} from '@shared/ipc'
import type {
  ChatRequest,
  CompactMessage,
  InstalledApp,
  MemoryCategory,
  SecretInput,
  Settings,
  SystemCommandId,
  VoiceLanguageId
} from '@shared/types'
import type { AIService } from './services/ai/AIService'
import { CRONUS_SYSTEM_PROMPT } from './services/ai/AIService'
import { probeConnection } from './services/ai/ModelProbeService'
import type { SettingsService } from './services/SettingsService'
import type { WeatherService } from './services/WeatherService'
import type { CommandService } from './services/CommandService'
import type { SttService } from './services/voice/SttService'
import type { TtsService } from './services/voice/TtsService'
import type { MemoryService } from './services/MemoryService'
import type { SecretsService } from './services/SecretsService'
import type { SchedulerService } from './services/SchedulerService'
import { parseWhen } from './services/tools/scheduleTools'
import type { PluginService } from './services/PluginService'
import type { WorkspaceService } from './services/WorkspaceService'
import type { PreviewServer } from './services/PreviewServer'
import type { GitService } from './services/GitService'
import type { CleanerService } from './services/CleanerService'
import type { SkillsService } from './services/skills/SkillsService'
import type { ToolRegistry } from './services/tools/ToolRegistry'
import type { McpClientService, McpPeer } from './services/mcp/McpClientService'
import type { PortalService } from './services/PortalService'
import type { UsageLedgerService } from './services/UsageLedgerService'
import type { BrowserPanelService } from './services/browser/BrowserPanelService'

interface WindowController {
  setMode: (mode: WindowMode) => void
  show: (mode?: WindowMode) => void
  hide: () => void
  quit: () => void
  moveOrb: (x: number, y: number) => void
  onHandsFreeChanged: () => void
}

interface Services {
  ai: AIService
  /** CRN-22: the clock Cronus keeps — native push events */
  pushEvents: import('./services/PushEventService').PushEventService
  /** CRN-30: one probe source — monitor card, watchdog, brief health line */
  healthProbe: import('./services/HealthProbeService').HealthProbeService
  settings: SettingsService
  weather: WeatherService
  commands: CommandService
  stt: SttService
  tts: TtsService
  memory: MemoryService
  secrets: SecretsService
  scheduler: SchedulerService
  plugins: PluginService
  workspace: WorkspaceService
  preview: PreviewServer
  git: GitService
  cleaner: CleanerService
  skills: SkillsService
  tools: ToolRegistry
  mcp: McpClientService
  portal: PortalService
  usageLedger: UsageLedgerService
  cards: import('./services/CardService').CardService
  browserPanel: BrowserPanelService
  eunomia: import('./services/eunomia/EunomiaService').EunomiaService
  window: WindowController
  /** CRN-24: the per-chat cache territory for unfiled chats */
  cache?: import('./services/CacheService').CacheService
}

/** Binds every service to its IPC channel. Called once at startup. */
export function registerIpc(getWindow: () => BrowserWindow | null, services: Services): void {
  // give the workspace terminal/watcher a path back to the renderer
  services.workspace.attachWindow(getWindow)

  // ── workspace / studio ──
  // ── usage ledger (USAGE-CARD) ──
  // ── CRN-12: embedded browser panel ──
  ipcMain.handle(IPC.BROWSER_PANEL_OPEN, (_e, url?: string) => services.browserPanel.open(url))
  ipcMain.on(IPC.BROWSER_PANEL_CLOSE, () => services.browserPanel.close())
  ipcMain.on(
    IPC.BROWSER_PANEL_BOUNDS,
    (_e, rect: import('@shared/ipc').BrowserPanelBounds | null) => services.browserPanel.setBounds(rect)
  )
  // tabId rides along for split view — each pane's bar drives its own tab
  ipcMain.handle(IPC.BROWSER_PANEL_NAVIGATE, (_e, url: string, tabId?: number) =>
    services.browserPanel.navigate(url, tabId)
  )
  ipcMain.on(IPC.BROWSER_PANEL_BACK, (_e, tabId?: number) => services.browserPanel.back(tabId))
  ipcMain.on(IPC.BROWSER_PANEL_FORWARD, (_e, tabId?: number) => services.browserPanel.forward(tabId))
  ipcMain.on(IPC.BROWSER_PANEL_RELOAD, (_e, tabId?: number) => services.browserPanel.reload(tabId))
  // M4 tab bar
  ipcMain.handle(IPC.BROWSER_TAB_NEW, (_e, url?: string) => services.browserPanel.newTab(url, true))
  ipcMain.on(IPC.BROWSER_TAB_CLOSE, (_e, id: number) => services.browserPanel.closeTab(id))
  ipcMain.on(IPC.BROWSER_TAB_SELECT, (_e, id: number) => services.browserPanel.selectTab(id))
  // renderer pull at mount — recovers state the boot-time push lost
  ipcMain.handle(IPC.BROWSER_PANEL_STATE, () => services.browserPanel.getNavState())
  // split view: assign/clear the right-pane tab (Alt+click in the strip)
  ipcMain.on(IPC.BROWSER_PANEL_SPLIT, (_e, id: number | null) =>
    services.browserPanel.setSplitSecondary(id)
  )

  ipcMain.handle(IPC.USAGE_MONTHS, () => services.usageLedger.months())

  ipcMain.handle(IPC.WORKSPACE_GET, () => services.workspace.getRoot())

  ipcMain.handle(IPC.WORKSPACE_PICK, async () => {
    const win = getWindow()
    const res = await dialog.showOpenDialog(win ?? undefined!, {
      title: 'Choose the CRONUS project workspace',
      defaultPath: await services.workspace.getRoot(),
      properties: ['openDirectory', 'createDirectory']
    })
    if (res.canceled || !res.filePaths[0]) return services.workspace.getRoot()
    return services.workspace.setRoot(res.filePaths[0])
  })

  ipcMain.handle(IPC.WORKSPACE_PICK_FILE, async () => {
    const win = getWindow()
    const res = await dialog.showOpenDialog(win ?? undefined!, {
      title: 'Open a file in CRONUS Studio',
      defaultPath: await services.workspace.getRoot(),
      properties: ['openFile']
    })
    if (res.canceled || !res.filePaths[0]) return null
    return services.workspace.openExternalFile(res.filePaths[0])
  })

  ipcMain.handle(IPC.WORKSPACE_SET, (_e, dir: string) => services.workspace.setRoot(dir))

  // CRN-4 SPINE 4: the New Project folder picker — pure dialog, no side effects
  ipcMain.handle(IPC.DIALOG_PICK_DIR, async () => {
    const win = getWindow()
    const res = await dialog.showOpenDialog(win ?? undefined!, {
      title: 'Choose the project folder (territory for its chats)',
      properties: ['openDirectory', 'createDirectory']
    })
    if (res.canceled || !res.filePaths[0]) return null
    return res.filePaths[0]
  })

  // ── CRN-9 M1: show_card file delivery ──
  // The renderer asks for the file the agent displayed; main reads it safely
  // and returns text or a data URL. html rides as TEXT (renderer puts it in a
  // sandboxed srcdoc iframe — fully origin-isolated). Never fail quiet: any
  // read error rejects with a human-readable message the card shows verbatim.
  ipcMain.handle(IPC.CARDS_LOAD, (_e, absPath: string) => services.cards.load(absPath))

  ipcMain.handle(IPC.FILES_TREE, () => services.workspace.tree())
  ipcMain.handle(IPC.FILES_LIST, (_e, relPath: string) => services.workspace.listDir(relPath))
  ipcMain.handle(IPC.FILES_READ, (_e, relPath: string) => services.workspace.readFile(relPath))
  ipcMain.handle(IPC.FILES_WRITE, (_e, relPath: string, content: string) =>
    services.workspace.writeFile(relPath, content)
  )
  ipcMain.handle(IPC.FILES_CREATE, (_e, relPath: string, kind: 'file' | 'dir') =>
    services.workspace.create(relPath, kind)
  )
  ipcMain.handle(IPC.FILES_RENAME, (_e, relPath: string, name: string) =>
    services.workspace.rename(relPath, name)
  )
  ipcMain.handle(IPC.FILES_DELETE, (_e, relPath: string) => services.workspace.trash(relPath))
  ipcMain.handle(IPC.FILES_REVEAL, (_e, relPath?: string) => services.workspace.reveal(relPath))

  ipcMain.handle(IPC.TERM_START, () => services.workspace.terminalStart())
  ipcMain.handle(IPC.TERM_LIST, () => services.workspace.terminalList())
  ipcMain.handle(IPC.TERM_CREATE, () => services.workspace.terminalCreate())
  ipcMain.handle(IPC.TERM_INPUT, (_e, id: string, command: string) =>
    services.workspace.terminalInput(id, command)
  )
  ipcMain.handle(IPC.TERM_RESET, (_e, id: string) => services.workspace.terminalReset(id))
  ipcMain.handle(IPC.TERM_CLOSE, (_e, id: string) => services.workspace.terminalClose(id))

  // ── live preview ──
  ipcMain.handle(IPC.PREVIEW_SERVE, (_e, relPath?: string) => services.preview.urlFor(relPath))
  ipcMain.handle(IPC.APP_OPEN_EXTERNAL, (_e, url: string) => {
    // only ever hand real web/loopback URLs to the OS browser
    if (!/^https?:\/\//i.test(url)) throw new Error('Refusing to open a non-http(s) URL.')
    return shell.openExternal(url)
  })

  // ── github / git ──
  ipcMain.handle(IPC.GITHUB_CONNECT, (_e, token: string) => services.git.connect(token))
  ipcMain.handle(IPC.GITHUB_DISCONNECT, () => services.git.disconnect())
  ipcMain.handle(IPC.GITHUB_IDENTITY, () => services.git.identity())
  ipcMain.handle(IPC.GIT_STATUS, () => services.git.status())

  ipcMain.handle(IPC.AI_CHAT, async (_e, req: ChatRequest) => {
    const win = getWindow()
    if (!win) return
    // fire-and-forget: results stream back over AI_TOKEN / AI_DONE / AI_ERROR
    void services.ai.chat(win, req)
    return req.requestId
  })

  ipcMain.handle(IPC.AI_ABORT, (_e, requestId: string) => {
    services.ai.abort(requestId)
  })

  ipcMain.handle(IPC.AI_TRANSLATE, (_e, text: string, target: VoiceLanguageId) =>
    services.ai.translate(text, target)
  )

  // COMPACT: renderer hands over the evicted messages; main summarizes them
  // into the active session's record (structured, merged with any prior summary).
  ipcMain.handle(IPC.AI_COMPACT, (_e, evicted: CompactMessage[]) =>
    services.ai.compactConversation(evicted)
  )

  // HANDOFF-ARCHIVE: reveal a saved compaction handoff in Explorer. Guard:
  // only paths inside the archive dir ever get revealed — the renderer is
  // not trusted with arbitrary filesystem paths.
  ipcMain.handle(IPC.HANDOFF_REVEAL, (_e, target: string) => {
    const dir = services.memory.handoffDir()
    const normalized = typeof target === 'string' ? normalize(target) : ''
    if (!normalized.startsWith(dir + sep)) {
      throw new Error('Refusing to reveal outside the compaction-handoffs archive.')
    }
    shell.showItemInFolder(normalized)
  })

  // NUKE (2026-12-28): the OLLAMA_LIST_MODELS handler died with the legacy
  // provider stack — models come from the Model Library and its probe now.

  // MODEL-1b: auto-probe a connection — models + best-effort context windows.
  // probeConnection never throws; it returns ok:false with an error string.
  ipcMain.handle(
    IPC.MODEL_PROBE,
    async (_e, payload: { baseUrl?: string; apiKey?: string }) =>
      probeConnection(String(payload?.baseUrl ?? ''), payload?.apiKey || undefined)
  )

  ipcMain.handle(IPC.SETTINGS_GET, () => services.settings.get())

  ipcMain.handle(IPC.SETTINGS_SET, (_e, patch: Partial<Settings>) => {
    const next = services.settings.set(patch)
    // a location change drops the cached weather so the new city lands on
    // the very next read instead of up to 10 minutes later
    if (patch.location) services.weather.invalidate()
    // the portal reconciles itself against settings on every change —
    // enabling/disabling, bind/port edits and token writes all take effect
    // here, no restart needed
    services.portal.sync()
    return next
  })

  // ── CRN-5 phone portal ──
  ipcMain.handle(IPC.PORTAL_STATUS, () => services.portal.status())
  ipcMain.handle(IPC.PORTAL_ROTATE_TOKEN, () => services.portal.rotateToken())

  ipcMain.handle(IPC.WEATHER_GET, () => services.weather.get())
  ipcMain.handle(IPC.WEATHER_GEOCODE, (_e, query: string) =>
    services.weather.geocode(String(query ?? ''))
  )

  ipcMain.handle(IPC.COMMAND_RUN, (_e, id: SystemCommandId, arg?: string) =>
    services.commands.run(id, arg)
  )

  ipcMain.on(IPC.TOOL_APPROVAL_RESPONSE, (_e, approvalId: string, decision: ApprovalDecision) => {
    services.ai.resolveApproval(approvalId, decision)
  })

  ipcMain.handle(IPC.HISTORY_GET, () => services.memory.history())

  ipcMain.handle(IPC.HISTORY_NEW, () => services.memory.newConversation())

  ipcMain.handle(IPC.HISTORY_CLEAR_ALL, () => services.memory.clearAllHistory())

  ipcMain.handle(IPC.HISTORY_COUNT, () => services.memory.conversationCount())

  ipcMain.handle(IPC.SESSIONS_LIST, () => services.memory.listConversations())

  ipcMain.handle(IPC.SESSIONS_ACTIVE, () => services.memory.activeConversationId())

  ipcMain.handle(IPC.SESSIONS_SWITCH, (_e, id: number) => services.memory.switchConversation(id))

  // CRN-24: a deleted chat takes its cache territory with it — same moment.
  ipcMain.handle(IPC.SESSIONS_DELETE, (_e, id: number) => {
    services.cache?.drop(id)
    return services.memory.deleteConversation(id)
  })

  ipcMain.handle(IPC.SESSIONS_RENAME, (_e, id: number, title: string) =>
    services.memory.renameConversation(id, title)
  )

  // ── CRN-4: project folders + filing (folders carry abilities) ──
  // CRN-24 ruling 5 (filing bridge): filing a chat pulls its cache contents
  // into the project as chat-cache-<id>/ — "it now becomes the things we have
  // in that project". The cache folder itself is then gone (no TTL anymore).
  ipcMain.handle(IPC.SESSIONS_MOVE, (_e, id: number, folderId: number | null) => {
    services.memory.moveConversation(id, folderId)
    if (folderId !== null && services.cache) {
      const reach = services.memory.folderContextFor(id)
      const projectRoot = reach?.territoryPaths[0]
      if (projectRoot) {
        services.cache.adoptInto(id, join(projectRoot, `chat-cache-${id}`))
      }
    }
  })

  ipcMain.handle(IPC.FOLDERS_LIST, () => services.memory.listFolders())

  ipcMain.handle(IPC.FOLDERS_CREATE, (_e, name: string, territoryPaths: string[]) =>
    services.memory.createFolder(name, territoryPaths)
  )

  ipcMain.handle(IPC.FOLDERS_RENAME, (_e, id: number, name: string) =>
    services.memory.renameFolder(id, name)
  )

  // CRN-24: a deleted folder deletes its chats (ruling: destructive by lock)
  // — their cache territories go with them, same moment.
  ipcMain.handle(IPC.FOLDERS_DELETE, (_e, id: number) => {
    if (services.cache) {
      for (const cid of services.memory.conversationIdsInFolder(id)) services.cache.drop(cid)
    }
    return services.memory.deleteFolder(id)
  })

  ipcMain.handle(IPC.FOLDERS_GRANT_REMOVE, (_e, id: number, grant: string) =>
    services.memory.removeFolderGrant(id, grant)
  )

  // CRN-42: the human-issued elevation flag — desktop door ONLY (no tool,
  // no portal route, no MCP: the agent never sets it)
  ipcMain.handle(IPC.FOLDERS_SET_ELEVATION, (_e, id: number, elevated: boolean) =>
    services.memory.setFolderElevation(id, elevated === true)
  )

  ipcMain.handle(IPC.MEMORY_LIST, () => services.memory.listMemories())

  ipcMain.handle(IPC.MEMORY_ADD, (_e, content: string, category: MemoryCategory) =>
    services.memory.saveMemory(content, category)
  )

  ipcMain.handle(IPC.MEMORY_DELETE, (_e, id: number) => services.memory.deleteMemory(id))

  ipcMain.handle(IPC.AUDIT_LIST, (_e, limit?: number) => services.memory.listAudit(limit))

  // ── secrets vault ──
  ipcMain.handle(IPC.SECRETS_LIST, () => services.secrets.list())
  ipcMain.handle(IPC.SECRETS_REVEAL, (_e, id: number) => services.secrets.reveal(id))
  ipcMain.handle(IPC.SECRETS_CREATE, (_e, input: SecretInput) => services.secrets.create(input))
  ipcMain.handle(IPC.SECRETS_UPDATE, (_e, id: number, input: SecretInput) =>
    services.secrets.update(id, input)
  )
  ipcMain.handle(IPC.SECRETS_DELETE, (_e, id: number) => services.secrets.delete(id))

  // CRN-4 (ruling 9): NOTES_* handlers are dead — Notes are gone entirely;
  // "notes are project based now": a filed chat saves reports into its
  // project folder (AIService.saveResearchReport).

  ipcMain.handle(IPC.PLUGINS_GET, () => services.plugins.list())

  // ── tools catalog (Settings hover cards: name + description per tool) ──
  ipcMain.handle(IPC.TOOLS_LIST, () =>
    services.tools.defs().map((d) => ({ name: d.name, description: d.description }))
  )

  // ── editable system prompt (Personalization): the FULL static prompt she
  // thinks from. CRN-20: ONE prompt — the shipped harness base is the default;
  // her identity lives in the saved override text the user edits. Per-request
  // facts (name/clock/lang/mode/skills) still ride on top. ──
  ipcMain.handle(IPC.PROMPT_DEFAULT_GET, () => CRONUS_SYSTEM_PROMPT)

  // ── house vocabulary how-to doc (Settings bottom card, Alan 2026-12-30):
  // the doc lives at docs\HOW-TO-TALK-TO-CRONUS.md in the app root — ONE
  // source of truth, editable in any editor; the card just reads it. ──
  ipcMain.handle(IPC.DOCS_HOWTO_GET, () => {
    try {
      return readFileSync(join(cronusRoot(), 'docs', 'HOW-TO-TALK-TO-CRONUS.md'), 'utf8')
    } catch {
      return ''
    }
  })

  // ── skills ──
  ipcMain.handle(IPC.SKILLS_LIST, () => services.skills.list())
  ipcMain.handle(IPC.SKILLS_FOLDER_REVEAL, () => services.skills.revealFolder())
  ipcMain.handle(IPC.SKILLS_REVEAL, (_e, path: string) => services.skills.reveal(path))

  // ── mcp ──
  ipcMain.handle(IPC.MCP_LIST, () => services.mcp.list())
  ipcMain.handle(IPC.MCP_ADD, (_e, peer: McpPeer) => services.mcp.add(peer))
  ipcMain.handle(IPC.MCP_REMOVE, (_e, id: string) => services.mcp.remove(id))
  ipcMain.handle(IPC.MCP_TEST, (_e, id: string) => services.mcp.test(id))
  ipcMain.handle(IPC.MCP_SET_ENABLED, (_e, id: string, enabled: boolean) =>
    services.mcp.setEnabled(id, enabled)
  )

  // ── monitor (CRN-30) — the card pulls LIVE probe results ──
  // (2027-01-01: was status() = the cached last run. The boot prime races the
  // MCP peers' handshake, so a restart showed stale red tiles for up to a
  // watchdog tick even though every peer was connected. The card polls every
  // 60s; every probe is local. run() is raw observation — alert policy lives
  // in watchdogTick and never touches this door.)
  ipcMain.handle(IPC.MONITOR_STATUS, () => services.healthProbe.run())

  // ── scheduler ──
  ipcMain.handle(IPC.SCHEDULES_LIST, () => services.scheduler.list())
  ipcMain.handle(
    IPC.SCHEDULES_ADD,
    (
      _e,
      label: string,
      prompt: string,
      when: string,
      daily?: boolean,
      mode?: string,
      topic?: string,
      kind?: string,
      repeatSpec?: string
    ) => {
      // the popup feeds the same natural language as voice ("in 2 minutes",
      // "7am", "tomorrow 07:00") — parse it identically, not with raw Date()
      const at = parseWhen(when)
      if (!at) throw new Error(`Could not understand "${when}" as a time.`)
      // CRN-43: the screen's repeat row rides through as kind + spec
      const k =
        kind === 'weekly' || kind === 'monthly'
          ? kind
          : daily === true
            ? 'daily'
            : 'oneshot'
      // CRN-23: popup events carry no origin chat — they fire in a fresh
      // agentic chat (origin decides, surface never does)
      return services.scheduler.add(label, prompt, k, at, {
        origin: 'alan',
        mode: mode === 'notify' || mode === 'both' ? mode : 'chat',
        ntfyTopic: topic,
        repeatSpec: repeatSpec ?? ''
      })
    }
  )
  ipcMain.handle(IPC.SCHEDULES_CANCEL, (_e, id: number) => services.scheduler.cancel(id))
  // calendar view (2026-12-29): the fire log reads + the renderer's outcome
  // report that closes a dispatched receipt
  ipcMain.handle(IPC.SCHEDULES_FIRES, () => services.scheduler.fires())
  ipcMain.handle(
    IPC.SCHEDULES_RECEIPT,
    (_e, scheduleId: number, status: 'clean' | 'error' | 'interrupted', detail?: string) =>
      services.scheduler.receipt(
        Number(scheduleId),
        status === 'error' ? 'error' : status === 'interrupted' ? 'interrupted' : 'clean',
        detail
      )
  )
  // CRN-43: the event window verbs — edit in place, pause/resume, snooze
  ipcMain.handle(IPC.SCHEDULES_UPDATE, (_e, id: number, patch: Record<string, unknown>) => {
    const p = { ...patch }
    if (typeof p.when === 'string' && p.when.trim()) {
      const at = parseWhen(p.when)
      if (!at) throw new Error(`Could not understand "${p.when}" as a time.`)
      p.nextFireAt = at.toISOString()
      delete p.when
    }
    return services.scheduler.update(
      Number(id),
      p as Parameters<typeof services.scheduler.update>[1]
    )
  })
  ipcMain.handle(IPC.SCHEDULES_SET_ENABLED, (_e, id: number, enabled: boolean) =>
    services.scheduler.setEnabled(Number(id), enabled === true)
  )
  ipcMain.handle(IPC.SCHEDULES_SNOOZE, (_e, id: number, minutes: number) =>
    services.scheduler.snooze(Number(id), Number(minutes))
  )

  // ── CRN-22 push events — the clock Cronus keeps ──
  ipcMain.handle(IPC.PUSH_EVENTS_LIST, () => services.pushEvents.list())
  ipcMain.handle(IPC.PUSH_EVENTS_ADD, (_e, input) => services.pushEvents.add(input))
  ipcMain.handle(IPC.PUSH_EVENTS_UPDATE, (_e, id: number, patch) =>
    services.pushEvents.update(Number(id), patch)
  )
  ipcMain.handle(IPC.PUSH_EVENTS_REMOVE, (_e, id: number) => services.pushEvents.remove(Number(id)))
  ipcMain.handle(IPC.PUSH_EVENTS_FIRES, () => services.pushEvents.fires())

  // ── eunomia (CRN-18 M4): the build-ledger kanban view ──
  ipcMain.handle(IPC.EUNOMIA_PROJECTS, () => services.eunomia.projectsList())
  ipcMain.handle(IPC.EUNOMIA_BOARD, (_e, project: string) => services.eunomia.board(project))
  ipcMain.handle(
    IPC.EUNOMIA_MOVE,
    (_e, project: string, ticketNumber: number, status: string) =>
      services.eunomia.move({ project, ticketNumber: Number(ticketNumber), status })
  )

  ipcMain.handle(IPC.APPS_LIST, (_e, refresh?: boolean) =>
    services.commands.launcher.catalog(refresh)
  )

  ipcMain.handle(IPC.APPS_LAUNCH, (_e, app: InstalledApp) =>
    services.commands.launcher.launchEntry(app)
  )

  // ── system cleaner ──
  ipcMain.handle(IPC.CLEANER_SCAN, () => services.cleaner.scan())
  ipcMain.handle(IPC.CLEANER_CLEAN, (_e, categoryIds: string[]) =>
    services.cleaner.clean(categoryIds)
  )
  ipcMain.handle(IPC.CLEANER_LARGE_FILES, (_e, minSizeMB?: number, maxResults?: number) =>
    services.cleaner.findLargeFiles(minSizeMB, maxResults)
  )
  ipcMain.handle(IPC.CLEANER_DISK_USAGE, () => services.cleaner.diskUsage())
  ipcMain.handle(IPC.CLEANER_PROGRAMS, () => services.cleaner.listPrograms())
  ipcMain.handle(IPC.CLEANER_UNINSTALL, (_e, id: string) => services.cleaner.uninstall(id))
  ipcMain.handle(IPC.CLEANER_DELETE, (_e, paths: string[], permanent?: boolean) =>
    services.cleaner.deletePaths(paths, permanent)
  )
  ipcMain.handle(IPC.CLEANER_REVEAL, (_e, target: string) => services.cleaner.reveal(target))

  ipcMain.handle(IPC.WINDOW_SET_MODE, (_e, mode: WindowMode) => services.window.setMode(mode))

  // fire-and-forget (send, not invoke) so orb drag stays smooth — one position
  // update per animation frame, no await round-trip per mouse move
  ipcMain.on(IPC.WINDOW_ORB_MOVE, (_e, x: number, y: number) => services.window.moveOrb(x, y))

  ipcMain.handle(IPC.APP_QUIT, () => services.window.quit())

  // renderer tells main when hands-free changed so the tray checkbox stays in sync
  ipcMain.on(IPC.HANDSFREE_TOGGLE, () => services.window.onHandsFreeChanged())

  ipcMain.handle(IPC.STT_TRANSCRIBE, (_e, audio: ArrayBuffer, mime: string) =>
    services.stt.transcribe(audio, mime)
  )

  // Settings "Test" button for custom STT engines — probe runs in main
  // (renderer fetch would be CORS-blocked by engines without CORS headers)
  ipcMain.handle(IPC.STT_TEST, (_e, baseUrl: string) => services.stt.testEngine(baseUrl))

  ipcMain.handle(IPC.MICROPHONE_SETTINGS, async (event) => {
    const win = getWindow()
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) return
    if (process.platform === 'win32') await shell.openExternal('ms-settings:privacy-microphone')
  })

  ipcMain.handle(IPC.TTS_SYNTHESIZE, (_e, text: string) => services.tts.synthesize(text))

  // settings voice dropdown — list the local Pocket TTS catalog folder
  ipcMain.handle(IPC.VOICE_LIST_CATALOG, (_e, dirHint?: string) =>
    services.tts.listCatalogVoices(dirHint)
  )

  ipcMain.handle(IPC.WINDOW_CONTROL, (_e, action: WindowControlAction) => {
    const win = getWindow()
    if (!win) return
    switch (action) {
      case 'minimize':
        win.minimize()
        break
      case 'maximize':
        win.isMaximized() ? win.unmaximize() : win.maximize()
        break
      case 'close':
        win.close() // close handler hides to tray unless quitting
        break
    }
  })

  // Live window state for the renderer: the titlebar maximize icon needs to
  // know maximize vs restore, and the edge-resize debug probes check whether
  // isMaximized() is stuck true (which would make the resize guard eat drags).
  ipcMain.handle(IPC.WINDOW_STATE, () => {
    const win = getWindow()
    if (!win || win.isDestroyed()) return { maximized: false, bounds: null }
    return { maximized: win.isMaximized(), bounds: win.getBounds() }
  })

  // Frameless windows lose their native resize border on Windows, so the
  // renderer streams edge-drag cursor deltas here and we re-bound the window
  // ourselves. Minimum sizes match createWindow()'s 1100x700 floor; when a
  // clamp bites on a west/north edge the origin shifts so the opposite edge
  // stays put.
  ipcMain.on(IPC.WINDOW_RESIZE_EDGE, (_e, edge: string, dx: number, dy: number) => {
    const win = getWindow()
    if (!win || win.isDestroyed() || win.isMaximized()) return
    const MIN_W = 1100
    const MIN_H = 700
    let { x, y, width, height } = win.getBounds()
    if (edge.includes('e')) width += dx
    if (edge.includes('w')) {
      x += dx
      width -= dx
    }
    if (edge.includes('s')) height += dy
    if (edge.includes('n')) {
      y += dy
      height -= dy
    }
    if (width < MIN_W) {
      if (edge.includes('w')) x -= MIN_W - width
      width = MIN_W
    }
    if (height < MIN_H) {
      if (edge.includes('n')) y -= MIN_H - height
      height = MIN_H
    }
    win.setBounds({
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height)
    })
  })
}
