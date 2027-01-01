import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import {
  IPC,
  type AIDoneEvent,
  type AIErrorEvent,
  type AITokenEvent,
  type ApprovalDecision,
  type BrowserNavState,
  type BrowserPanelBounds,
  type WindowControlAction,
  type WindowMode
} from '@shared/ipc'
import type {
  AuditEntry,
  ChatMessage,
  ChatRequest,
  CleanResult,
  CleanScanResult,
  CleanerActionResult,
  CompactMessage,
  CompactResult,
  CommandResult,
  ProbeResult,
  ConversationMeta,
  DriveUsage,
  FileNode,
  GitStatus,
  GithubIdentity,
  InstalledApp,
  InstalledProgram,
  LargeFile,
  McpPeerInfo,
  MemoryCategory,
  MemoryItem,
  MonitorWatcher,
  PushEventMeta,
  PushFireMeta,
  ScheduleFireMeta,
  ScheduleMeta,
  NotificationPayload,
  PluginManifest,
  ProjectFolderMeta,
  SecretInput,
  SecretMeta,
  Settings,
  SkillInfo,
  SynthesisResult,
  SystemCommandId,
  SystemStats,
  TelemetrySnapshot,
  TerminalChunk,
  TerminalInfo,
  UsageMonth,
  TranscriptionResult,
  VoiceLanguageId,
  WeatherInfo
} from '@shared/types'
import type { AgentEvent, CardLoadResult, ToolApprovalRequest, ToolEvent } from '@shared/tools'
import type { PortalStatus } from '@shared/types'

type Unsubscribe = () => void

function subscribe<T>(channel: string, cb: (payload: T) => void): Unsubscribe {
  const listener = (_e: IpcRendererEvent, payload: T): void => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

/** The complete, typed surface the renderer may touch. */
export const cronusApi = {
  system: {
    onStats: (cb: (stats: SystemStats) => void): Unsubscribe =>
      subscribe(IPC.SYSTEM_STATS, cb),
    /** CRN-31: 1 s LHM telemetry push for the floating telemetry panel */
    onTelemetry: (cb: (snap: TelemetrySnapshot) => void): Unsubscribe =>
      subscribe(IPC.TELEMETRY, cb)
  },
  weather: {
    get: (): Promise<WeatherInfo | null> => ipcRenderer.invoke(IPC.WEATHER_GET),
    /** city name → coordinates; null when nothing matches (HUD weather row) */
    geocode: (query: string): Promise<{ lat: number; lon: number; label: string } | null> =>
      ipcRenderer.invoke(IPC.WEATHER_GEOCODE, query)
  },
  ai: {
    chat: (req: ChatRequest): Promise<string> => ipcRenderer.invoke(IPC.AI_CHAT, req),
    abort: (requestId: string): Promise<void> => ipcRenderer.invoke(IPC.AI_ABORT, requestId),
    translate: (text: string, target: VoiceLanguageId): Promise<string> =>
      ipcRenderer.invoke(IPC.AI_TRANSLATE, text, target),
    /** COMPACT: summarize the evicted messages into the session record */
    compact: (evicted: CompactMessage[]): Promise<CompactResult> =>
      ipcRenderer.invoke(IPC.AI_COMPACT, evicted),
    /** MODEL-1b: auto-probe a connection (base URL + optional key) */
    probe: (baseUrl: string, apiKey?: string): Promise<ProbeResult> =>
      ipcRenderer.invoke(IPC.MODEL_PROBE, { baseUrl, apiKey }),
    onToken: (cb: (e: AITokenEvent) => void): Unsubscribe => subscribe(IPC.AI_TOKEN, cb),
    onDone: (cb: (e: AIDoneEvent) => void): Unsubscribe => subscribe(IPC.AI_DONE, cb),
    onError: (cb: (e: AIErrorEvent) => void): Unsubscribe => subscribe(IPC.AI_ERROR, cb)
  },
  tools: {
    list: (): Promise<{ name: string; description: string }[]> =>
      ipcRenderer.invoke(IPC.TOOLS_LIST),
    onEvent: (cb: (e: ToolEvent) => void): Unsubscribe => subscribe(IPC.TOOL_EVENT, cb),
    onAgentEvent: (cb: (e: AgentEvent) => void): Unsubscribe => subscribe(IPC.AGENT_EVENT, cb),
    onApprovalRequest: (cb: (e: ToolApprovalRequest) => void): Unsubscribe =>
      subscribe(IPC.TOOL_APPROVAL_REQUEST, cb),
    respondApproval: (approvalId: string, decision: ApprovalDecision): void =>
      ipcRenderer.send(IPC.TOOL_APPROVAL_RESPONSE, approvalId, decision)
  },
  history: {
    get: (): Promise<ChatMessage[]> => ipcRenderer.invoke(IPC.HISTORY_GET),
    new: (): Promise<number> => ipcRenderer.invoke(IPC.HISTORY_NEW),
    clearAll: (): Promise<void> => ipcRenderer.invoke(IPC.HISTORY_CLEAR_ALL),
    count: (): Promise<number> => ipcRenderer.invoke(IPC.HISTORY_COUNT)
  },
  /** USAGE-CARD: monthly token ledger totals (oldest month first) */
  usage: {
    months: (): Promise<UsageMonth[]> => ipcRenderer.invoke(IPC.USAGE_MONTHS)
  },
  /** CRN-9 M1: show_card file delivery — load the file a card displays */
  cards: {
    load: (absPath: string): Promise<CardLoadResult> =>
      ipcRenderer.invoke(IPC.CARDS_LOAD, absPath)
  },
  /** CRN-12: the embedded browser panel — WebContentsView engine + chrome */
  browserPanel: {
    open: (url?: string): Promise<void> => ipcRenderer.invoke(IPC.BROWSER_PANEL_OPEN, url),
    close: (): void => ipcRenderer.send(IPC.BROWSER_PANEL_CLOSE),
    /** track the panel rect (window DIPs); null detaches, page state survives */
    setBounds: (rect: BrowserPanelBounds | null): void =>
      ipcRenderer.send(IPC.BROWSER_PANEL_BOUNDS, rect),
    /** tabId targets a specific pane's tab (split view); omitted = active */
    navigate: (url: string, tabId?: number): Promise<void> =>
      ipcRenderer.invoke(IPC.BROWSER_PANEL_NAVIGATE, url, tabId),
    back: (tabId?: number): void => ipcRenderer.send(IPC.BROWSER_PANEL_BACK, tabId),
    forward: (tabId?: number): void => ipcRenderer.send(IPC.BROWSER_PANEL_FORWARD, tabId),
    reload: (tabId?: number): void => ipcRenderer.send(IPC.BROWSER_PANEL_RELOAD, tabId),
    onNavState: (cb: (state: BrowserNavState) => void): Unsubscribe =>
      subscribe(IPC.BROWSER_NAV_STATE, cb),
    /** the agent opened the view — show the panel so Alan can watch her browse */
    onShow: (cb: () => void): Unsubscribe => subscribe(IPC.BROWSER_PANEL_SHOW, cb),
    /** a navigation was refused by the domain gate — the panel says why */
    onBlocked: (cb: (url: string) => void): Unsubscribe =>
      subscribe(IPC.BROWSER_PANEL_BLOCKED, cb),
    /** M4 tab bar */
    newTab: (url?: string): Promise<number> => ipcRenderer.invoke(IPC.BROWSER_TAB_NEW, url),
    closeTab: (id: number): void => ipcRenderer.send(IPC.BROWSER_TAB_CLOSE, id),
    selectTab: (id: number): void => ipcRenderer.send(IPC.BROWSER_TAB_SELECT, id),
    /** pull current nav state at mount — boot-time pushes are lost pre-subscribe */
    state: (): Promise<BrowserNavState> => ipcRenderer.invoke(IPC.BROWSER_PANEL_STATE),
    /** split view: assign (id) or clear (null) the right-pane tab */
    setSplit: (id: number | null): void => ipcRenderer.send(IPC.BROWSER_PANEL_SPLIT, id)
  },
  sessions: {
    list: (): Promise<ConversationMeta[]> => ipcRenderer.invoke(IPC.SESSIONS_LIST),
    active: (): Promise<number> => ipcRenderer.invoke(IPC.SESSIONS_ACTIVE),
    switch: (id: number): Promise<ChatMessage[]> => ipcRenderer.invoke(IPC.SESSIONS_SWITCH, id),
    delete: (id: number): Promise<{ activeId: number; messages: ChatMessage[] }> =>
      ipcRenderer.invoke(IPC.SESSIONS_DELETE, id),
    rename: (id: number, title: string): Promise<void> =>
      ipcRenderer.invoke(IPC.SESSIONS_RENAME, id, title),
    /** CRN-4: file a chat into a project folder (null = unfiled) */
    move: (id: number, folderId: number | null): Promise<void> =>
      ipcRenderer.invoke(IPC.SESSIONS_MOVE, id, folderId)
  },
  /** CRN-4: project folders — a folder IS a chat's abilities (territory + grants) */
  folders: {
    list: (): Promise<ProjectFolderMeta[]> => ipcRenderer.invoke(IPC.FOLDERS_LIST),
    create: (name: string, territoryPaths: string[]): Promise<ProjectFolderMeta> =>
      ipcRenderer.invoke(IPC.FOLDERS_CREATE, name, territoryPaths),
    rename: (id: number, name: string): Promise<void> =>
      ipcRenderer.invoke(IPC.FOLDERS_RENAME, id, name),
    /** DESTRUCTIVE by ruling: deletes the chats inside the folder too */
    delete: (id: number): Promise<{ activeId: number; messages: ChatMessage[] }> =>
      ipcRenderer.invoke(IPC.FOLDERS_DELETE, id),
    /** CRN-4 SPINE 3: revoke one saved grant ("tool:x" / "path:x") */
    removeGrant: (id: number, grant: string): Promise<void> =>
      ipcRenderer.invoke(IPC.FOLDERS_GRANT_REMOVE, id, grant),
    /** CRN-42: human-issued elevation flag (tools card-free in this folder) */
    setElevation: (id: number, elevated: boolean): Promise<void> =>
      ipcRenderer.invoke(IPC.FOLDERS_SET_ELEVATION, id, elevated)
  },
  vault: {
    listMemories: (): Promise<MemoryItem[]> => ipcRenderer.invoke(IPC.MEMORY_LIST),
    addMemory: (content: string, category: MemoryCategory): Promise<number> =>
      ipcRenderer.invoke(IPC.MEMORY_ADD, content, category),
    deleteMemory: (id: number): Promise<void> => ipcRenderer.invoke(IPC.MEMORY_DELETE, id),
    listAudit: (limit?: number): Promise<AuditEntry[]> =>
      ipcRenderer.invoke(IPC.AUDIT_LIST, limit)
  },
  secrets: {
    list: (): Promise<SecretMeta[]> => ipcRenderer.invoke(IPC.SECRETS_LIST),
    reveal: (id: number): Promise<string | null> => ipcRenderer.invoke(IPC.SECRETS_REVEAL, id),
    create: (input: SecretInput): Promise<SecretMeta> =>
      ipcRenderer.invoke(IPC.SECRETS_CREATE, input),
    update: (id: number, input: SecretInput): Promise<SecretMeta | null> =>
      ipcRenderer.invoke(IPC.SECRETS_UPDATE, id, input),
    delete: (id: number): Promise<void> => ipcRenderer.invoke(IPC.SECRETS_DELETE, id)
  },
  settings: {
    get: (): Promise<Settings> => ipcRenderer.invoke(IPC.SETTINGS_GET),
    set: (patch: Partial<Settings>): Promise<Settings> =>
      ipcRenderer.invoke(IPC.SETTINGS_SET, patch)
  },
  commands: {
    run: (id: SystemCommandId, arg?: string): Promise<CommandResult> =>
      ipcRenderer.invoke(IPC.COMMAND_RUN, id, arg)
  },
  voice: {
    openMicrophoneSettings: (): Promise<void> => ipcRenderer.invoke(IPC.MICROPHONE_SETTINGS),
    transcribe: (audio: ArrayBuffer, mime: string): Promise<TranscriptionResult> =>
      ipcRenderer.invoke(IPC.STT_TRANSCRIBE, audio, mime),
    synthesize: (text: string): Promise<SynthesisResult> =>
      ipcRenderer.invoke(IPC.TTS_SYNTHESIZE, text),
    testStt: (baseUrl: string): Promise<{ ok: boolean; ms: number; detail: string }> =>
      ipcRenderer.invoke(IPC.STT_TEST, baseUrl),
    /** local voice-catalog folder listing for the engine voice dropdown */
    listCatalog: (dirHint?: string): Promise<{ name: string; path: string }[]> =>
      ipcRenderer.invoke(IPC.VOICE_LIST_CATALOG, dirHint)
  },
  // CRN-4 (ruling 9): the notes block is dead — Notes are gone entirely.
  /** HANDOFF-ARCHIVE: saved compaction handoffs (plaintext .md exports) */
  handoffs: {
    reveal: (path: string): Promise<void> => ipcRenderer.invoke(IPC.HANDOFF_REVEAL, path)
  },
  schedules: {
    list: (): Promise<ScheduleMeta[]> => ipcRenderer.invoke(IPC.SCHEDULES_LIST),
    add: (
      label: string,
      prompt: string,
      when: string,
      daily?: boolean,
      mode?: string,
      topic?: string,
      kind?: string,
      repeatSpec?: string
    ): Promise<number> =>
      ipcRenderer.invoke(IPC.SCHEDULES_ADD, label, prompt, when, daily, mode, topic, kind, repeatSpec),
    cancel: (id: number): Promise<boolean> => ipcRenderer.invoke(IPC.SCHEDULES_CANCEL, id),
    /** calendar view: every fired receipt, oldest first */
    fires: (): Promise<ScheduleFireMeta[]> => ipcRenderer.invoke(IPC.SCHEDULES_FIRES),
    /** close a dispatched receipt with the fired turn's outcome */
    receipt: (scheduleId: number, status: 'clean' | 'error' | 'interrupted', detail?: string): Promise<void> =>
      ipcRenderer.invoke(IPC.SCHEDULES_RECEIPT, scheduleId, status, detail),
    /** CRN-43: the event window verbs */
    update: (id: number, patch: Record<string, unknown>): Promise<boolean> =>
      ipcRenderer.invoke(IPC.SCHEDULES_UPDATE, id, patch),
    setEnabled: (id: number, enabled: boolean): Promise<boolean> =>
      ipcRenderer.invoke(IPC.SCHEDULES_SET_ENABLED, id, enabled),
    snooze: (id: number, minutes: number): Promise<boolean> =>
      ipcRenderer.invoke(IPC.SCHEDULES_SNOOZE, id, minutes)
  },
  /** CRN-22: the clock Cronus keeps — native push events */
  pushEvents: {
    list: (): Promise<PushEventMeta[]> => ipcRenderer.invoke(IPC.PUSH_EVENTS_LIST),
    add: (input: Record<string, unknown>): Promise<number> =>
      ipcRenderer.invoke(IPC.PUSH_EVENTS_ADD, input),
    update: (id: number, patch: Record<string, unknown>): Promise<boolean> =>
      ipcRenderer.invoke(IPC.PUSH_EVENTS_UPDATE, id, patch),
    remove: (id: number): Promise<boolean> => ipcRenderer.invoke(IPC.PUSH_EVENTS_REMOVE, id),
    fires: (): Promise<PushFireMeta[]> => ipcRenderer.invoke(IPC.PUSH_EVENTS_FIRES)
  },
  /** CRN-18 M4: the Eunomia build-ledger kanban */
  eunomia: {
    projects: (): Promise<Array<{ prefix: string; name: string; status: string }>> =>
      ipcRenderer.invoke(IPC.EUNOMIA_PROJECTS),
    board: (
      project: string
    ): Promise<{ ok: boolean; error?: string; tickets?: Array<Record<string, unknown>> }> =>
      ipcRenderer.invoke(IPC.EUNOMIA_BOARD, project),
    move: (
      project: string,
      ticketNumber: number,
      status: string
    ): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.EUNOMIA_MOVE, project, ticketNumber, status)
  },
  plugins: {
    get: (): Promise<PluginManifest[]> => ipcRenderer.invoke(IPC.PLUGINS_GET)
  },
  prompt: {
    /** built-in default system prompt — seed for the Personalization editor */
    getDefault: (): Promise<string> => ipcRenderer.invoke(IPC.PROMPT_DEFAULT_GET)
  },
  docs: {
    /** house vocabulary how-to doc — Settings bottom card reads it from disk */
    howto: (): Promise<string> => ipcRenderer.invoke(IPC.DOCS_HOWTO_GET)
  },
  skills: {
    list: (): Promise<SkillInfo[]> => ipcRenderer.invoke(IPC.SKILLS_LIST),
    revealFolder: (): Promise<void> => ipcRenderer.invoke(IPC.SKILLS_FOLDER_REVEAL),
    reveal: (path: string): Promise<void> => ipcRenderer.invoke(IPC.SKILLS_REVEAL, path)
  },
  mcp: {
    list: (): Promise<McpPeerInfo[]> => ipcRenderer.invoke(IPC.MCP_LIST),
    add: (peer: {
      id: string
      name: string
      transport: 'stdio' | 'http'
      command?: string
      url?: string
      cwd?: string
    }): Promise<McpPeerInfo> => ipcRenderer.invoke(IPC.MCP_ADD, peer),
    remove: (id: string): Promise<void> => ipcRenderer.invoke(IPC.MCP_REMOVE, id),
    test: (id: string): Promise<McpPeerInfo> => ipcRenderer.invoke(IPC.MCP_TEST, id),
    setEnabled: (id: string, enabled: boolean): Promise<void> =>
      ipcRenderer.invoke(IPC.MCP_SET_ENABLED, id, enabled),
    /** main pushes fresh peer status whenever a connection state changes */
    onPeerStatus: (cb: (peers: McpPeerInfo[]) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, peers: McpPeerInfo[]) => cb(peers)
      ipcRenderer.on(IPC.MCP_PEER_STATUS, listener)
      return () => ipcRenderer.removeListener(IPC.MCP_PEER_STATUS, listener)
    }
  },
  apps: {
    list: (refresh?: boolean): Promise<InstalledApp[]> =>
      ipcRenderer.invoke(IPC.APPS_LIST, refresh),
    launch: (app: InstalledApp): Promise<CommandResult> =>
      ipcRenderer.invoke(IPC.APPS_LAUNCH, app)
  },
  cleaner: {
    scan: (): Promise<CleanScanResult> => ipcRenderer.invoke(IPC.CLEANER_SCAN),
    clean: (categoryIds: string[]): Promise<CleanResult> =>
      ipcRenderer.invoke(IPC.CLEANER_CLEAN, categoryIds),
    largeFiles: (minSizeMB?: number, maxResults?: number): Promise<LargeFile[]> =>
      ipcRenderer.invoke(IPC.CLEANER_LARGE_FILES, minSizeMB, maxResults),
    diskUsage: (): Promise<DriveUsage[]> => ipcRenderer.invoke(IPC.CLEANER_DISK_USAGE),
    programs: (): Promise<InstalledProgram[]> => ipcRenderer.invoke(IPC.CLEANER_PROGRAMS),
    uninstall: (id: string): Promise<CleanerActionResult> =>
      ipcRenderer.invoke(IPC.CLEANER_UNINSTALL, id),
    delete: (
      paths: string[],
      permanent?: boolean
    ): Promise<{ path: string; ok: boolean; message: string }[]> =>
      ipcRenderer.invoke(IPC.CLEANER_DELETE, paths, permanent),
    reveal: (target: string): Promise<void> => ipcRenderer.invoke(IPC.CLEANER_REVEAL, target)
  },
  workspace: {
    getRoot: (): Promise<string> => ipcRenderer.invoke(IPC.WORKSPACE_GET),
    pick: (): Promise<string> => ipcRenderer.invoke(IPC.WORKSPACE_PICK),
    pickFile: (): Promise<{ root: string; relPath: string; switchedRoot: boolean } | null> =>
      ipcRenderer.invoke(IPC.WORKSPACE_PICK_FILE),
    setRoot: (dir: string): Promise<string> => ipcRenderer.invoke(IPC.WORKSPACE_SET, dir),
    onFilesChanged: (cb: () => void): Unsubscribe => subscribe(IPC.FILES_CHANGED, cb)
  },
  files: {
    tree: (): Promise<{ root: string; nodes: FileNode[] }> => ipcRenderer.invoke(IPC.FILES_TREE),
    list: (relPath: string): Promise<FileNode[]> => ipcRenderer.invoke(IPC.FILES_LIST, relPath),
    read: (relPath: string): Promise<{ content: string; truncated: boolean }> =>
      ipcRenderer.invoke(IPC.FILES_READ, relPath),
    write: (relPath: string, content: string): Promise<void> =>
      ipcRenderer.invoke(IPC.FILES_WRITE, relPath, content),
    create: (relPath: string, kind: 'file' | 'dir'): Promise<string> =>
      ipcRenderer.invoke(IPC.FILES_CREATE, relPath, kind),
    rename: (relPath: string, name: string): Promise<string> =>
      ipcRenderer.invoke(IPC.FILES_RENAME, relPath, name),
    delete: (relPath: string): Promise<void> => ipcRenderer.invoke(IPC.FILES_DELETE, relPath),
    reveal: (relPath?: string): Promise<void> => ipcRenderer.invoke(IPC.FILES_REVEAL, relPath)
  },
  preview: {
    /** ensure the static preview server is up; get a URL for a workspace file */
    serve: (relPath?: string): Promise<string> => ipcRenderer.invoke(IPC.PREVIEW_SERVE, relPath)
  },
  terminal: {
    start: (): Promise<string> => ipcRenderer.invoke(IPC.TERM_START),
    list: (): Promise<TerminalInfo[]> => ipcRenderer.invoke(IPC.TERM_LIST),
    create: (): Promise<TerminalInfo> => ipcRenderer.invoke(IPC.TERM_CREATE),
    input: (id: string, command: string): Promise<void> =>
      ipcRenderer.invoke(IPC.TERM_INPUT, id, command),
    reset: (id: string): Promise<string> => ipcRenderer.invoke(IPC.TERM_RESET, id),
    close: (id: string): Promise<void> => ipcRenderer.invoke(IPC.TERM_CLOSE, id),
    onData: (cb: (chunk: TerminalChunk) => void): Unsubscribe => subscribe(IPC.TERM_DATA, cb)
  },
  github: {
    connect: (token: string): Promise<GithubIdentity> => ipcRenderer.invoke(IPC.GITHUB_CONNECT, token),
    disconnect: (): Promise<void> => ipcRenderer.invoke(IPC.GITHUB_DISCONNECT),
    identity: (): Promise<GithubIdentity | null> => ipcRenderer.invoke(IPC.GITHUB_IDENTITY),
    status: (): Promise<GitStatus> => ipcRenderer.invoke(IPC.GIT_STATUS)
  },
  app: {
    onPaletteToggle: (cb: () => void): Unsubscribe => subscribe(IPC.PALETTE_TOGGLE, cb),
    /** a schedule fired → run its prompt as an in-panel chat action.
     *  CRN-23: originChatId routes the fire back to the birth conversation;
     *  null/absent = a fresh agentic chat. */
    onScheduleFired: (cb: (e: { requestId: string; scheduleId: number; label: string; prompt: string; originChatId?: number | null }) => void): Unsubscribe =>
      subscribe(IPC.SCHEDULE_FIRED, cb),
    onNotify: (cb: (n: NotificationPayload) => void): Unsubscribe => subscribe(IPC.NOTIFY, cb),
    windowControl: (action: WindowControlAction): Promise<void> =>
      ipcRenderer.invoke(IPC.WINDOW_CONTROL, action),
    /** CRN-4 SPINE 4: pick a project folder path (New Project flow) */
    pickDirectory: (): Promise<string | null> => ipcRenderer.invoke(IPC.DIALOG_PICK_DIR),
    // frameless window has no native resize border on Windows — the renderer
    // detects edge hovers and streams cursor deltas here (same manual-drag
    // pattern the orb uses for moving)
    resizeEdge: (edge: string, dx: number, dy: number): void =>
      ipcRenderer.send(IPC.WINDOW_RESIZE_EDGE, edge, dx, dy),
    // live maximize/restore state + bounds (titlebar icon, resize debug)
    windowState: (): Promise<{ maximized: boolean; bounds: Electron.Rectangle | null }> =>
      ipcRenderer.invoke(IPC.WINDOW_STATE),
    openExternal: (url: string): Promise<void> =>
      ipcRenderer.invoke(IPC.APP_OPEN_EXTERNAL, url),
    setMode: (mode: WindowMode): Promise<void> => ipcRenderer.invoke(IPC.WINDOW_SET_MODE, mode),
    // drive the floating orb's position during a manual drag (orb mode only)
    orbMove: (x: number, y: number): void => ipcRenderer.send(IPC.WINDOW_ORB_MOVE, x, y),
    onModeChanged: (cb: (mode: WindowMode) => void): Unsubscribe =>
      subscribe(IPC.WINDOW_MODE_CHANGED, cb),
    // window returned from minimize / hidden (for re-arming hands-free)
    onWindowShown: (cb: () => void): Unsubscribe => subscribe(IPC.WINDOW_SHOWN, cb),
    // window went to the tray / was minimised (for parking the render loops)
    onWindowHidden: (cb: () => void): Unsubscribe => subscribe(IPC.WINDOW_HIDDEN, cb),
    quit: (): Promise<void> => ipcRenderer.invoke(IPC.APP_QUIT),
    // tray asked the renderer to toggle hands-free
    onHandsFreeToggle: (cb: () => void): Unsubscribe => subscribe(IPC.HANDSFREE_TOGGLE, cb),
    // renderer tells main hands-free state changed (keeps tray checkbox synced)
    notifyHandsFreeChanged: (): void => ipcRenderer.send(IPC.HANDSFREE_TOGGLE)
  },
  // ── CRN-30 monitor — the front-page health card pulls probe results ──
  monitor: {
    status: (): Promise<MonitorWatcher[]> => ipcRenderer.invoke(IPC.MONITOR_STATUS)
  },
  // ── CRN-5 phone portal (Settings → Portal row) ──
  portal: {
    status: (): Promise<PortalStatus> => ipcRenderer.invoke(IPC.PORTAL_STATUS),
    rotateToken: (): Promise<string> => ipcRenderer.invoke(IPC.PORTAL_ROTATE_TOKEN)
  }
}

export type CronusApi = typeof cronusApi

contextBridge.exposeInMainWorld('cronus', cronusApi)
