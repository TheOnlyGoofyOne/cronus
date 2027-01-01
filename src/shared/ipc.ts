/** IPC channel names — the only place channel strings exist. */

export const IPC = {
  // main -> renderer (push)
  SYSTEM_STATS: 'system:stats',
  /** CRN-31: 1 s LHM telemetry push for the floating telemetry panel */
  TELEMETRY: 'telemetry:snapshot',
  /** USAGE-CARD: monthly token ledger totals (renderer pull) */
  USAGE_MONTHS: 'usage:months',
  AI_TOKEN: 'ai:token',
  AI_DONE: 'ai:done',
  AI_ERROR: 'ai:error',
  TOOL_EVENT: 'ai:tool-event',
  TOOL_APPROVAL_REQUEST: 'ai:tool-approval-request',
  AGENT_EVENT: 'ai:agent-event',
  PALETTE_TOGGLE: 'app:palette-toggle',
  /** window came back from minimize/hidden → renderer re-arms the mic */
  WINDOW_SHOWN: 'app:window-shown',
  /** window went to the tray / was minimised → renderer parks its render loops */
  WINDOW_HIDDEN: 'app:window-hidden',
  /** workspace files changed on disk (watcher) → renderer refreshes the tree */
  FILES_CHANGED: 'files:changed',
  /** a schedule fired while the app runs → renderer runs the chat action in-panel */
  SCHEDULE_FIRED: 'schedules:fired',
  /** a streamed chunk from the integrated terminal */
  TERM_DATA: 'term:data',

  // renderer -> main (invoke)
  AI_CHAT: 'ai:chat',
  AI_ABORT: 'ai:abort',
  AI_TRANSLATE: 'ai:translate',
  AI_COMPACT: 'ai:compact',
  /** reveal a saved compaction-handoff archive file in Explorer */
  HANDOFF_REVEAL: 'handoffs:reveal',
  /** MODEL-1b: probe a connection for its models + context windows */
  MODEL_PROBE: 'ai:model-probe',
  // ── workspace / studio ──
  WORKSPACE_GET: 'workspace:get',
  WORKSPACE_PICK: 'workspace:pick',
  WORKSPACE_PICK_FILE: 'workspace:pick-file',
  /** CRN-4 SPINE 4: plain directory picker for the New Project flow — returns
   *  the chosen path (or null), touches NO settings and NO workspace root */
  DIALOG_PICK_DIR: 'dialog:pick-dir',
  WORKSPACE_SET: 'workspace:set',
  FILES_TREE: 'files:tree',
  FILES_LIST: 'files:list',
  FILES_READ: 'files:read',
  FILES_WRITE: 'files:write',
  FILES_CREATE: 'files:create',
  FILES_RENAME: 'files:rename',
  FILES_DELETE: 'files:delete',
  FILES_REVEAL: 'files:reveal',
  /** CRN-9 M1: load a card file for the show_card bubble (renderer pull) */
  CARDS_LOAD: 'cards:load',
  TERM_START: 'term:start',
  TERM_LIST: 'term:list',
  TERM_CREATE: 'term:create',
  TERM_INPUT: 'term:input',
  TERM_RESET: 'term:reset',
  TERM_CLOSE: 'term:close',
  /** start (if needed) the static preview server and get a URL for a file */
  PREVIEW_SERVE: 'preview:serve',
  /** open an http(s) URL in the user's default browser */
  APP_OPEN_EXTERNAL: 'app:open-external',
  // ── github / git ──
  GITHUB_CONNECT: 'github:connect',
  GITHUB_DISCONNECT: 'github:disconnect',
  GITHUB_IDENTITY: 'github:identity',
  GIT_STATUS: 'git:status',
  SETTINGS_GET: 'settings:get',
  SETTINGS_SET: 'settings:set',
  WEATHER_GET: 'weather:get',
  /** city name → coordinates (Open-Meteo geocoding, keyless) */
  WEATHER_GEOCODE: 'weather:geocode',
  COMMAND_RUN: 'command:run',
  WINDOW_CONTROL: 'window:control',
  WINDOW_RESIZE_EDGE: 'window:resize-edge',
  WINDOW_STATE: 'window:state',
  STT_TRANSCRIBE: 'voice:transcribe',
  STT_TEST: 'voice:stt-test',
  MICROPHONE_SETTINGS: 'voice:microphone-settings',
  TTS_SYNTHESIZE: 'voice:synthesize',
  VOICE_LIST_CATALOG: 'voice:list-catalog',
  TOOL_APPROVAL_RESPONSE: 'ai:tool-approval-response',
  HISTORY_GET: 'history:get',
  HISTORY_NEW: 'history:new',
  HISTORY_CLEAR_ALL: 'history:clear-all',
  HISTORY_COUNT: 'history:count',
  SESSIONS_LIST: 'sessions:list',
  SESSIONS_ACTIVE: 'sessions:active',
  SESSIONS_SWITCH: 'sessions:switch',
  SESSIONS_DELETE: 'sessions:delete',
  SESSIONS_RENAME: 'sessions:rename',
  /** CRN-4: file a chat into a project folder (null = unfiled) */
  SESSIONS_MOVE: 'sessions:move',
  /** CRN-4: project folders — folders carry abilities (territory + grants) */
  FOLDERS_LIST: 'folders:list',
  FOLDERS_CREATE: 'folders:create',
  FOLDERS_RENAME: 'folders:rename',
  FOLDERS_DELETE: 'folders:delete',
  /** CRN-4 SPINE 3: revoke one saved grant ("tool:x" / "path:x") from a folder */
  FOLDERS_GRANT_REMOVE: 'folders:grant-remove',
  /** CRN-42: the human-issued elevation flag — desktop door only */
  FOLDERS_SET_ELEVATION: 'folders:set-elevation',
  MEMORY_LIST: 'vault:memory-list',
  MEMORY_ADD: 'vault:memory-add',
  MEMORY_DELETE: 'vault:memory-delete',
  AUDIT_LIST: 'vault:audit-list',
  // ── secrets vault ──
  SECRETS_LIST: 'secrets:list',
  SECRETS_REVEAL: 'secrets:reveal',
  SECRETS_CREATE: 'secrets:create',
  SECRETS_UPDATE: 'secrets:update',
  SECRETS_DELETE: 'secrets:delete',
  NOTIFY: 'app:notify',
  // CRN-4 (ruling 9): NOTES_* channels are dead — Notes are gone entirely;
  // a filed chat saves reports into its project folder.
  PLUGINS_GET: 'plugins:get',
  TOOLS_LIST: 'tools:list', // name+description of every registered tool (Settings hover cards)
  // ── editable system prompt (Settings → Personalization) ──
  PROMPT_DEFAULT_GET: 'prompt:default-get',
  // ── house vocabulary how-to doc (Settings bottom card) ──
  DOCS_HOWTO_GET: 'docs:howto-get',
  // ── skills ──
  SKILLS_LIST: 'skills:list',
  SKILLS_FOLDER_REVEAL: 'skills:folder-reveal',
  SKILLS_REVEAL: 'skills:reveal',
  // ── mcp ──
  MCP_LIST: 'mcp:list',
  MCP_ADD: 'mcp:add',
  MCP_REMOVE: 'mcp:remove',
  MCP_TEST: 'mcp:test',
  MCP_SET_ENABLED: 'mcp:set-enabled',
  MCP_PEER_STATUS: 'mcp:peer-status', // main→renderer push
  // ── monitor (CRN-30) ──
  MONITOR_STATUS: 'monitor:status',
  // ── scheduler ──
  SCHEDULES_LIST: 'schedules:list',
  SCHEDULES_ADD: 'schedules:add',
  SCHEDULES_CANCEL: 'schedules:cancel',
  /** calendar view: every fired receipt, oldest first (renderer filters by month) */
  SCHEDULES_FIRES: 'schedules:fires',
  /** renderer reports how a fired schedule's chat turn ended — the receipt */
  SCHEDULES_RECEIPT: 'schedules:receipt',
  /** CRN-43: the event window verbs — edit in place, pause/resume, snooze */
  SCHEDULES_UPDATE: 'schedules:update',
  SCHEDULES_SET_ENABLED: 'schedules:set-enabled',
  SCHEDULES_SNOOZE: 'schedules:snooze',
  // ── eunomia (CRN-18 M4: the build-ledger kanban view) ──
  EUNOMIA_PROJECTS: 'eunomia:projects',
  EUNOMIA_BOARD: 'eunomia:board',
  EUNOMIA_MOVE: 'eunomia:move',
  // ── CRN-22 push events — the clock Cronus keeps ──
  PUSH_EVENTS_LIST: 'push-events:list',
  PUSH_EVENTS_ADD: 'push-events:add',
  PUSH_EVENTS_UPDATE: 'push-events:update',
  PUSH_EVENTS_REMOVE: 'push-events:remove',
  /** every fired receipt, newest first */
  PUSH_EVENTS_FIRES: 'push-events:fires',
  APPS_LIST: 'apps:list',
  APPS_LAUNCH: 'apps:launch',
  // ── system cleaner ──
  CLEANER_SCAN: 'cleaner:scan',
  CLEANER_CLEAN: 'cleaner:clean',
  CLEANER_LARGE_FILES: 'cleaner:large-files',
  CLEANER_DISK_USAGE: 'cleaner:disk-usage',
  CLEANER_PROGRAMS: 'cleaner:programs',
  CLEANER_UNINSTALL: 'cleaner:uninstall',
  CLEANER_DELETE: 'cleaner:delete',
  CLEANER_REVEAL: 'cleaner:reveal',
  WINDOW_SET_MODE: 'window:set-mode',
  WINDOW_MODE_CHANGED: 'window:mode-changed',
  /** renderer drives the floating orb's position (manual drag, orb mode only) */
  WINDOW_ORB_MOVE: 'window:orb-move',
  APP_QUIT: 'app:quit',
  HANDSFREE_TOGGLE: 'app:handsfree-toggle',
  START_PTT: 'app:start-ptt',
  // ── CRN-5 phone portal ──
  /** running state + URL + token + client count (desktop side only) */
  PORTAL_STATUS: 'portal:status',
  /** mint a fresh token and kick every connected phone */
  PORTAL_ROTATE_TOKEN: 'portal:rotate-token',
  // ── CRN-12: the embedded browser panel (WebContentsView in the shell) ──
  /** instantiate + attach the embedded view; optional start URL */
  BROWSER_PANEL_OPEN: 'browser:panel-open',
  /** detach + destroy the view (session data lives on in the partition) */
  BROWSER_PANEL_CLOSE: 'browser:panel-close',
  /** renderer sends the panel rect (window DIPs) so the view tracks it; null detaches */
  BROWSER_PANEL_BOUNDS: 'browser:panel-bounds',
  /** address-bar navigation — bare text becomes a search */
  BROWSER_PANEL_NAVIGATE: 'browser:panel-navigate',
  BROWSER_PANEL_BACK: 'browser:panel-back',
  BROWSER_PANEL_FORWARD: 'browser:panel-forward',
  BROWSER_PANEL_RELOAD: 'browser:panel-reload',
  /** main → renderer push: navigation state for the address bar + buttons */
  BROWSER_NAV_STATE: 'browser:nav-state',
  /** main → renderer push: the agent is browsing — show Alan's panel so he WATCHES */
  BROWSER_PANEL_SHOW: 'browser:panel-show',
  /** tab bar (M4): new / close / select — every view is an independent engine tab */
  BROWSER_TAB_NEW: 'browser:tab-new',
  BROWSER_TAB_CLOSE: 'browser:tab-close',
  BROWSER_TAB_SELECT: 'browser:tab-select',
  /** renderer pull: current nav state — boot-time pushes are lost before the renderer subscribes */
  BROWSER_PANEL_STATE: 'browser:panel-state',
  /** main → renderer push: a navigation was refused by the domain gate — never fail quiet */
  BROWSER_PANEL_BLOCKED: 'browser:panel-blocked',
  /** renderer → main: assign (number) or clear (null) the split right-pane tab */
  BROWSER_PANEL_SPLIT: 'browser:panel-split'
} as const

/** CRN-12 M4: one row in the panel's tab strip */
export interface BrowserTabInfo {
  id: number
  title: string
  url: string
  active: boolean
  /** whose tab it is — agent tabs get a marker dot in the strip */
  owner: 'alan' | 'agent'
  /** per-tab nav state — split view draws its own address bar per pane */
  canGoBack: boolean
  canGoForward: boolean
  loading: boolean
}

/** CRN-12: pushed every navigation event so the panel chrome stays in sync */
export interface BrowserNavState {
  url: string
  title: string
  canGoBack: boolean
  canGoForward: boolean
  loading: boolean
  /** the open tabs (M4 tab strip) + which one is focused */
  tabs: BrowserTabInfo[]
  activeTabId: number
  /** split view (M4/Q): the right-pane tab id, null = single pane */
  splitSecondaryId: number | null
}

/** CRN-12: panel rect in window DIPs, relative to the window content area */
export interface BrowserPanelBounds {
  x: number
  y: number
  width: number
  height: number
}

/**
 * CRN-4 SPINE 3 — the approval card's four options (ruling 4):
 * approve = allow this once · folder = allow for this folder (persisted to the
 * folder's grants, inherited by every future chat in it) · temp = allow
 * temporarily (~300s, in-memory, expires) · deny = refuse (the model is told
 * to find another way inside its territory). The old global 'always' is dead —
 * standing grants are folder-scoped now.
 */
export type ApprovalDecision = 'approve' | 'folder' | 'temp' | 'deny'
/** the temp-grant TTL (ruling 3: ~300s default) */
export const TEMP_GRANT_TTL_MS = 300_000

/** window presentation modes */
export type WindowMode = 'full' | 'compact' | 'orb'

export type WindowControlAction = 'minimize' | 'maximize' | 'close'

export interface AITokenEvent {
  requestId: string
  delta: string
}

export interface AIDoneEvent {
  requestId: string
  /**
   * token accounting for the whole turn (summed across tool rounds) — the
   * receipt line under the assistant bubble renders this. Only providers
   * that report counts (Ollama) attach it; absent = no receipt line.
   */
  usage?: {
    promptTokens: number
    /** prompt tokens of the LAST round only — the context TANK (📐). The
     *  promptTokens above stays the cumulative bill (⬆︎). */
    lastRoundPromptTokens?: number
    /** prompt tokens of the FIRST round only — system + tools + history, the
     *  CLIMBING context (composer gauge); in-turn tool exhaust never moves it. */
    firstRoundPromptTokens?: number
    completionTokens: number
    /** generation wall-clock, ns (Ollama units) */
    durationNs: number
    /** pure generation time (first token → last token), ns — used for ⚡ t/s
     *  when present, so prefill time doesn't drag the speed number down */
    genDurationNs?: number
    /** the context window used, tokens (0 = unknown) */
    contextWindow: number
  }
  /** CRN-32 item 5: the turn was ABORTED mid-flight — the renderer must
   *  never stamp a scheduler receipt 'clean' on a dead turn. */
  interrupted?: boolean
}

export interface AIErrorEvent {
  requestId: string
  message: string
}
