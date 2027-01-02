/** Domain types shared between main, preload and renderer. */

import type { ToolGroupId } from './tools'
// CRN-47: prompt-split seeds live beside the types so DEFAULT_SETTINGS and
// the migration share ONE source of truth (personas.ts imports nothing).
import { CRONUS_SYSTEM_PROMPT, PERSONA_SEEDS } from './personas'

export type ThemeId = 'cyber-blue' | 'cosmic-blue' | 'crimson' | 'nebula-purple' | 'emerald' | 'arctic-white'

export type AssistantState = 'idle' | 'listening' | 'thinking' | 'speaking'

/**
 * A file the user attached to a chat message. Images and PDFs travel to
 * vision-capable models as base64 blocks; text documents are extracted to
 * plain text and inlined into the prompt, so every provider can read them.
 */
export interface Attachment {
  id: string
  name: string
  /** MIME type, e.g. image/png, application/pdf, text/markdown */
  mime: string
  /** how the model consumes it */
  kind: 'image' | 'pdf' | 'text'
  /** base64-encoded bytes (no data: prefix) — set for image | pdf */
  data?: string
  /** extracted UTF-8 text — set for text documents */
  text?: string
  /** original size in bytes (for the UI) */
  size: number
}

/** Per-turn telemetry, reported by the provider (Ollama) and shown as a
 *  receipt line under the reply. Persisted so receipts survive restarts. */
export interface UsageInfo {
  /** tokens consumed by the prompt (input), summed across tool rounds —
   *  this is the BILL (cost), never the context fill */
  promptTokens: number
  /** prompt tokens of the LAST round only — the real request size, i.e. the
   *  context TANK. 📐 shows this ÷ contextWindow. Absent on rows written
   *  before this field existed (fall back to promptTokens). */
  lastRoundPromptTokens?: number
  /** prompt tokens of the FIRST round only — system + tools + history, the
   *  pure context of the turn (no in-turn tool exhaust). The number that
   *  CLIMBS as the conversation grows: the composer Context gauge shows it.
   *  Absent on rows written before this field existed (fall back to
   *  lastRoundPromptTokens, then promptTokens). */
  firstRoundPromptTokens?: number
  /** tokens generated (output) */
  completionTokens: number
  /** generation wall-clock, in nanoseconds */
  durationNs: number
  /** pure generation time (first token → last token), in nanoseconds. When
   *  present, ⚡ t/s uses this instead of durationNs so prompt-read
   *  (prefill) time doesn't drag the speed number down. Omitted = unknown. */
  genDurationNs?: number
  /** total context window in tokens, for the 📐 % gauge (when known) */
  contextWindow: number
}

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system'
  content: string
  /** files attached to this message (user messages only) */
  attachments?: Attachment[]
  /** telemetry receipt — assistant messages only, when the provider reported counts */
  usage?: UsageInfo
  /** HANDOFF-ARCHIVE: a persisted compaction marker — rendered in the
   *  transcript with its ✉, NEVER sent to the model (filtered from history) */
  notice?: boolean
  /** the compaction summary this marker opens in the ✉ popup */
  handoffSummary?: string
  /** plaintext .md export path for this compaction (Explorer link) */
  handoffPath?: string
  /** CRN-9 M1: a persisted show_card envelope — the visual card is part of
   *  the transcript and survives reloads (the file on disk is the truth;
   *  this row says WHERE it was shown). Empty content, never sent to the
   *  model (the empty-content filter drops it). */
  card?: import('./tools').CardEnvelope
  /** CRN-39: a persisted tool round — the calls the assistant made (with the
   *  round's narration as content). Mapped back by MemoryService.history()
   *  so the recent past rides the wire after a reload; the renderer turns
   *  these into display tool lines and never sends them as plain text. */
  toolCalls?: import('./tools').ToolCall[]
  /** CRN-39: the results of a persisted tool round (already capped at the
   *  tool layer by capToolResult — oversized middles spill to a file whose
   *  path is stamped in the marker). */
  toolResults?: import('./tools').ToolOutcome[]
}

/** law 4's locked one-liner — the compaction notice's visible text. Shared
 *  so the persisted marker (main process) and the live ephemeral notice
 *  (renderer) can never drift apart. */
export const COMPACT_NOTICE =
  "Compacted: earlier conversation summarized into this session's record; recent messages kept as-is."

/** A saved chat session, shown in the sessions list. */
export interface ConversationMeta {
  id: number
  /** derived from the first user message, or a custom rename */
  title: string
  updatedAt: string
  messageCount: number
  /** CRN-4 (2026-12-29): the project folder this chat is filed in; null = unfiled
   *  (unfiled chats run at chat+web-search level with zero reach) */
  folderId: number | null
}

/** USAGE-CARD: one month's token totals, summed from the monthly ledger. */
export interface UsageMonth {
  /** 'YYYY-MM' — the month key, also the ledger filename stem */
  month: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  turns: number
}

/**
 * CRN-4 (Alan, 2026-12-29): a project folder IS a chat's abilities — territory
 * (the paths it may reach without a card), permanent grants saved from the
 * approval card ("Allow for this folder", inherited by every future chat in
 * the folder), and the standard kit (web search + the ticket kit + board-docs)
 * enforced in AIService. Name/territory/grants are encrypted at rest like
 * conversation titles.
 */
export interface ProjectFolderMeta {
  id: number
  name: string
  /** absolute paths the chats inside this folder may reach without a card */
  territoryPaths: string[]
  /** permanent tool/path grants saved to the folder via the approval card */
  grants: string[]
  /** CRN-42: human-issued flag — the folder's chats run sensitive tools
   *  card-free (outside-territory path cards never ride on it) */
  elevated: boolean
  /** CRN-44: pinned flag — the folder sorts to the TOP of the library list
   *  (infrastructure, not a project) */
  pinned: boolean
  /** CRN-44: protected flag — deletion is refused with a plain message
   *  (the Unattended lane) */
  protected: boolean
  createdAt: string
  chatCount: number
}

// CRN-34 (Alan, 2026-12-31): AssistantMode and ASSISTANT_MODES are DEAD —
// there are no types of chats. Every turn runs with full agent abilities;
// the conversational tone lives folded into the agent directive. Old clients
// (phone tabs) may still send a mode field on the wire — ChatRequest keeps
// `mode?: string` purely as wire tolerance; the harness ignores it.

export interface ChatRequest {
  requestId: string
  messages: ChatMessage[]
  system?: string
  /** VESTIGIAL (CRN-34): ignored — old clients may still send it. */
  mode?: string
  /** MODEL-1e: per-session reasoning override (the one switch, Bionic-style).
   *  Absent = follow the active model's default level. */
  reasoning?: ReasoningLevel
}

/** COMPACT: messages evicted by the token-budget trim — handed to the main
 *  process to be written into the session's running summary (law 2). */
export interface CompactMessage {
  role: ChatMessage['role']
  content: string
}

/** Outcome of an ai:compact summarization pass. */
export interface CompactResult {
  ok: boolean
  summary?: string
  /** HANDOFF-ARCHIVE: plaintext .md export path (inside the
   *  compaction-handoffs dir) — absent when the archive write failed */
  archivePath?: string
  error?: string
}

/** The house default ntfy topic — CRN-22 seeded the morning brief with it;
 *  CRN-23 notify events and both-mode completion reports fall back to it
 *  when an event carries no topic of its own. One constant, one source. */
export const DEFAULT_NTFY_TOPIC = 'hartman-alan-remind-b73f9a'

/** a scheduled timer / recurring job (mirrors main SchedulerService.Schedule) */
export interface ScheduleMeta {
  id: number
  label: string
  prompt: string
  kind: 'oneshot' | 'daily' | 'weekly' | 'monthly'
  /** CRN-43: repeat spec — weekly weekdays (0=Sun..6=Sat, comma-separated)
   *  or a monthly day-of-month (1-31); empty for daily/oneshot */
  repeatSpec?: string
  nextFireAt: string
  lastFiredAt: string | null
  createdAt: string
  enabled: boolean
  /** who set it — 'alan' (popup/voice) or 'sasha' (schedule tool in a turn) */
  origin?: string
  /** CRN-23: what the event does when it fires — notify = phone buzz only,
   *  chat = run in conversation, both = run AND report the outcome */
  mode?: 'notify' | 'chat' | 'both'
  /** the conversation this event was born in — null/absent = fresh agentic
   *  chat when it fires (origin decides, surface never does) */
  originChatId?: number | null
  /** ntfy topic for notify/both pushes — empty = house default */
  ntfyTopic?: string
}

/** One fired receipt — the calendar's memory of what Cronus actually did.
 *  Append-only; self-contained (label + prompt ride along, so a receipt
 *  survives the schedule being cancelled). Alan's ruling 2026-12-29:
 *  "we receipt everything, always." */
export interface ScheduleFireMeta {
  id: number
  scheduleId: number
  label: string
  firedAt: string
  /** dispatched = fired, turn not reported back yet; clean/error = the turn's outcome;
   *  interrupted = the turn was stopped (user abort / harness death) mid-work — never a clean win */
  status: 'dispatched' | 'clean' | 'error' | 'interrupted'
  detail: string | null
  prompt: string
}

export interface GpuInfo {
  model: string
  vendor: string
  load: number | null
  temp: number | null
  /** MB */
  vramUsed: number | null
  /** MB */
  vramTotal: number | null
}

export interface SystemStats {
  cpu: { load: number; temp: number | null; cores: number; brand: string }
  gpus: GpuInfo[]
  mem: { used: number; total: number }
  net: { rxSec: number; txSec: number }
  battery: { hasBattery: boolean; percent: number; isCharging: boolean }
  uptime: number
}

/**
 * CRN-31: live hardware telemetry for the floating telemetry panel, sourced
 * from the LibreHardwareMonitor sidecar (:8085) on a 1 s cadence. Every field
 * is null-safe — a sensor that does not report stays null and the panel shows
 * a dash rather than inventing a number. Drives are matched by SENSOR
 * SIGNATURE, never by name: LHM names unnamed NVMe nodes with 40 NUL
 * characters (CRN-31 probe bug, 2026-12-31).
 */
export interface TelemetrySnapshot {
  at: number
  /** false when the LHM feed did not answer — the panel degrades visibly */
  ok: boolean
  cpu: {
    load: number | null
    temp: number | null
    clock: number | null
    volts: number | null
    watts: number | null
  }
  gpu: {
    load: number | null
    /** D3D 3D engine load — the number Task Manager shows */
    d3d: number | null
    temp: number | null
    junction: number | null
    clock: number | null
    volts: number | null
    watts: number | null
    /** driver-enforced power cap in W (nvidia-smi power.limit, 60 s refresh) */
    powerCap: number | null
    fanRpm: number | null
    fanDuty: number | null
    pcieRx: number | null
    pcieTx: number | null
  }
  vram: {
    usedMb: number | null
    totalMb: number | null
    sharedUsedMb: number | null
    sharedTotalMb: number | null
  }
  mem: {
    usedGb: number | null
    availGb: number | null
    commitGb: number | null
    dimmTemp: number | null
  }
  /** least-free-first; the C:/D: letters are a display heuristic, the data
   *  belongs to the node regardless of which letter it wears */
  drives: {
    usedPct: number | null
    freeGb: number | null
    totalGb: number | null
    readMbps: number | null
    writeMbps: number | null
    activityPct: number | null
  }[]
  /** busiest adapter by cumulative download */
  net: { label: string; downKbps: number | null; upKbps: number | null } | null
}

export interface WeatherInfo {
  location: string
  tempC: number
  feelsLikeC: number
  windKph: number
  humidity: number
  code: number
  description: string
}

/** CRN-22 — a push event row: cron + what fires + where the result goes */
export interface PushEventMeta {
  id: number
  name: string
  cron: string
  tz: string
  enabled: boolean
  mode: 'background' | 'chat'
  ntfyTopic: string
  title: string
  priority: string
  spec: string
  prompt: string
  lastFiredDate: string | null
  nextFireAt: string | null
  createdAt: string
}

/** CRN-22 — one fired receipt from the push_fires log */
export interface PushFireMeta {
  id: number
  eventId: number
  eventName: string
  firedAt: string
  status: 'dispatched' | 'clean' | 'error'
  detail: string | null
  briefPath: string | null
}

/** CRN-30: one watched thing as the monitor sees it — the HealthProbe's
 *  result shape, shared by the front-page card, the watchdog receipts, and
 *  the brief's health line. lastChange is the ISO instant the state last
 *  flipped (null until the first observation). */
export interface MonitorWatcher {
  id: string
  label: string
  state: 'green' | 'yellow' | 'red'
  detail: string
  lastChange: string | null
}

/** Voice engine the mouth uses. CUSTOM-ONLY ruling (Alan, 2026-12-28, same
 *  doctrine as STT): no hardcoded cloud/neural providers — ElevenLabs and
 *  Piper were removed, Kokoro became the first seeded custom engine. Every
 *  engine is an entry in customTtsEngines (seeded house default + user-added
 *  servers like Pocket TTS) and customTtsEngineId picks the active one when
 *  ttsProvider === 'custom'. Built-ins that remain: 'windows' SAPI (zero-setup
 *  offline fallback) and 'cosyvoice' (the GPU Sasha mouth). Legacy provider
 *  ids ('elevenlabs'/'piper'/'kokoro') are migrated by SettingsService. */
export type TtsProviderId = 'windows' | 'cosyvoice' | 'custom'

/** Speech-to-text engine the mic uses. CUSTOM ONLY (Alan's ruling,
 *  2026-12-27): no hardcoded cloud providers, no API keys — every engine is
 *  an entry in customSttEngines (seeded house defaults + user-added servers)
 *  and customSttEngineId picks the active one. Legacy provider ids
 *  ('openai'/'groq'/'elevenlabs'/'local'/'cohere-nano') are migrated onto a
 *  seeded engine by SettingsService. */
export type SttProviderId = 'custom'

/** A speech-to-text engine Alan added himself (Voice & Speech settings). */
export interface CustomSttEngine {
  id: string
  name: string
  /** base URL without trailing slash, e.g. http://127.0.0.1:8902 */
  baseUrl: string
  /**
   * raw    — POST the audio bytes to {baseUrl}/transcribe, expect {"text"}
   *          (house contract, same as cohere-nano-cpu)
   * openai — multipart POST {baseUrl}/audio/transcriptions (whisper3cuda style)
   */
  format: 'raw' | 'openai'
}

/** A text-to-speech engine (seeded house default + whatever the user adds). */
export interface CustomTtsEngine {
  id: string
  name: string
  /** base URL without trailing slash, e.g. http://127.0.0.1:8002 */
  baseUrl: string
  /** engine-specific voice: kokoro/openai voice id ('af_heart'), pocket
   *  preset name ('vera') OR a local .safetensors/.wav path */
  voiceId: string
  /**
   * kokoro — POST {baseUrl}/v1/audio/speech JSON {input, voice} → {data: base64 wav}
   * openai — POST {baseUrl}/v1/audio/speech JSON {input, voice} → raw wav bytes
   * pocket — multipart POST {baseUrl}/tts (text + voice_wav/voice_url) → raw wav bytes
   */
  format: 'kokoro' | 'openai' | 'pocket'
}

export type VoiceLanguageId = 'en' | 'hi'

/** LEGACY (piper removed 2026-12-28) — kept only so SettingsService can
 *  migrate a stored language choice off an old bundled piper voice id. */
export interface PiperVoiceDef {
  /** file stem, e.g. 'en_US-hfc_female-medium' → voices/<id>.onnx */
  id: string
  language: VoiceLanguageId
  /** short label shown in the voice dropdown */
  label: string
  gender: 'male' | 'female'
}

export const VOICE_LANGUAGES: { id: VoiceLanguageId; label: string }[] = [
  { id: 'en', label: 'English' },
  { id: 'hi', label: 'हिन्दी · Hindi' }
]

/** LEGACY (piper removed 2026-12-28) — id→language map for the stored-language
 *  migration in SettingsService; nothing synthesizes from these anymore. */
export const BUNDLED_VOICES: PiperVoiceDef[] = [
  { id: 'en_US-hfc_female-medium', language: 'en', label: 'Female · HFC', gender: 'female' },
  { id: 'en_US-hfc_male-medium', language: 'en', label: 'Male · HFC', gender: 'male' },
  { id: 'hi_IN-priyamvada-medium', language: 'hi', label: 'Priyamvada · Female', gender: 'female' },
  { id: 'hi_IN-pratham-medium', language: 'hi', label: 'Pratham · Male', gender: 'male' }
]

/** BCP-47 code Whisper expects for each conversation language. */
export const VOICE_LANGUAGE_CODES: Record<VoiceLanguageId, string> = {
  en: 'en',
  hi: 'hi'
}

/** LEGACY — the conversation language implied by an old bundled piper voice. */
export function voiceLanguageOf(voiceId: string): VoiceLanguageId {
  return BUNDLED_VOICES.find((v) => v.id === voiceId)?.language ?? 'en'
}

export interface VoiceSettings {
  /** speak assistant replies aloud (typed or spoken input) */
  voiceReplies: boolean
  /** CosyVoice engine base URL (OpenAI-compatible TTS, e.g. http://127.0.0.1:8001) */
  cosyUrl: string
  /** CosyVoice voice id (a file pair in the engine's voices dir, e.g. 'sasha') */
  cosyVoiceId: string
  /** always-on mic: VAD segments speech, only "Cosmos …" utterances execute */
  handsFree: boolean
  /** which speech-to-text engine transcribes the mic */
  sttProvider: SttProviderId
  /** local/network STT engines — seeded house defaults + whatever the user
   *  adds (used when sttProvider === 'custom') */
  customSttEngines: CustomSttEngine[]
  /** which custom engine 'custom' points at */
  customSttEngineId: string
  /** one-time seed migration ran — never re-seed after the user removes one */
  sttSeeded?: boolean
  /** local/network TTS engines — seeded house default + whatever the user
   *  adds (used when ttsProvider === 'custom') */
  customTtsEngines: CustomTtsEngine[]
  /** which custom engine 'custom' points at */
  customTtsEngineId: string
  /** one-time TTS seed migration ran — never re-seed after the user removes one */
  ttsSeeded?: boolean
  /**
   * Unified conversation language — drives speech-to-text transcription and
   * the reply language. Independent of the TTS engine (multilingual engines
   * speak both en + hi).
   */
  language: VoiceLanguageId
  ttsProvider: TtsProviderId
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  voiceReplies: true,
  handsFree: false,
  sttProvider: 'custom',
  // house defaults ship as seed custom engines (editable/removable like any
  // other — a fresh install works offline with no API keys). Default picks
  // the CPU engine so STT never competes with the brain for VRAM.
  customSttEngines: [
    {
      id: 'whisper3cuda',
      name: 'Local Whisper — GPU (:8901)',
      baseUrl: 'http://127.0.0.1:8901',
      format: 'openai'
    },
    {
      id: 'cohere-nano',
      name: 'Cohere Nano — CPU (:8902)',
      baseUrl: 'http://127.0.0.1:8902',
      format: 'raw'
    }
  ],
  customSttEngineId: 'cohere-nano',
  // house TTS ships as a seed custom engine (same doctrine as STT — Kokoro
  // is the fast CPU mouth; CosyVoice stays the built-in GPU Sasha mouth).
  customTtsEngines: [
    {
      id: 'kokoro',
      name: 'Kokoro — fast acks (CPU, :8002)',
      baseUrl: 'http://127.0.0.1:8002',
      voiceId: 'af_heart',
      format: 'kokoro'
    }
  ],
  customTtsEngineId: 'kokoro',
  language: 'en',
  ttsProvider: 'windows',
  cosyUrl: 'http://127.0.0.1:8001',
  cosyVoiceId: 'sasha'
}

/**
 * Where media (songs/videos) plays:
 *  - dedicated — a COSMOS-controlled Chrome window that autoplays and can
 *    be paused/played/seeked by voice or tools
 *  - default   — your normal default browser (natural look; may not autoplay)
 */
export type MediaPlayerMode = 'dedicated' | 'default'

/** what sits at the heart of the main view: a 3D anime avatar or the shader orb */
export type CoreVisual = 'avatar' | 'orb'

/** which avatar takes the stage when coreVisual is 'avatar' */
export type AvatarId = 'sasha' | 'tsunade'

/** A connected GitHub account. The token is stored encrypted at rest. */
export interface GithubSettings {
  /** Personal Access Token — encrypted on disk (safeStorage) */
  token: string
  /** @handle, shown when connected */
  login: string
  /** display name */
  name: string
  /** commit email — the account's primary email, or a noreply fallback */
  email: string
  /** avatar image URL */
  avatarUrl: string
}

export const DEFAULT_GITHUB_SETTINGS: GithubSettings = {
  token: '',
  login: '',
  name: '',
  email: '',
  avatarUrl: ''
}

/** Public GitHub identity surfaced to the renderer (never includes the token). */
export interface GithubIdentity {
  login: string
  name: string
  avatarUrl: string
}

/** Workspace git status for the Studio source-control indicator. */
export interface GitStatus {
  isRepo: boolean
  branch: string
  /** commits ahead / behind the upstream, when known */
  ahead: number
  behind: number
  staged: number
  unstaged: number
  untracked: number
  /** true when there is nothing to commit */
  clean: boolean
  /** origin remote URL, when set */
  remote?: string
}

/**
 * CRN-5 Phone Portal — a token-gated HTTP/WS door so the main chat is
 * reachable from a phone (Tailscale or LAN). OFF by default; enabling it
 * mints a token if none exists. `bind` defaults to loopback — widening it
 * is the user's explicit choice.
 */
export interface PortalSettings {
  enabled: boolean
  /** interface to bind: '127.0.0.1' (default), '0.0.0.0', or a specific IP */
  bind: string
  port: number
  /** access token for phone logins — blank until first enable */
  token: string
}

export const DEFAULT_PORTAL_SETTINGS: PortalSettings = {
  enabled: false,
  bind: '127.0.0.1',
  port: 8877,
  token: ''
}

/** Desktop-side view of the portal (Settings row + preload). */
export interface PortalStatus {
  enabled: boolean
  running: boolean
  bind: string
  port: number
  token: string
  url: string | null
  clients: number
}

/** MODEL-1: reasoning effort — the one switch (Bionic-style picker) */
export type ReasoningLevel = 'low' | 'medium' | 'high' | 'xhigh'

/** MODEL-1b: what a connection probe found at an endpoint */
export interface ProbeModel {
  wireId: string
  /** tokens; absent = the endpoint didn't say */
  contextWindow?: number
}

export interface ProbeResult {
  ok: boolean
  dialect: 'openai-compat' | 'ollama' | 'unknown'
  models: ProbeModel[]
  error?: string
}

/** A user-added model endpoint. ZERO presets (Alan's ruling 2026-12-28):
 *  the user adds every connection themselves. One dialect ships:
 *  OpenAI-compatible — Basalt, Ollama, vLLM, LM Studio, and the cloud
 *  endpoints that speak it (Anthropic/Gemini compat routes included).
 *  apiKey is PLAINTEXT in the main-process cache and safeStorage-
 *  encrypted on disk (same path as the legacy apiKeys). */
export interface ModelConnection {
  id: string
  name: string
  baseUrl: string
  apiKey?: string
  dialect: 'openai-compat'
}

/** One model in the library — the harness's first-class citizen. */
export interface LibraryModel {
  id: string
  connectionId: string
  /** the model name as it goes on the wire */
  wireId: string
  /** display name in the switcher/library */
  label: string
  /** context window in tokens; 0 = unknown until probed (auto-probe on
   *  first connect — Alan's ruling). Every context knob derives from it. */
  contextWindow: number
  reasoning: {
    supported: boolean
    /** levels this endpoint/model actually accepts (probe-decided) */
    levels: ReasoningLevel[]
    defaultLevel?: ReasoningLevel
  }
  /** shows as a chip in the brain-switcher popover (keep ≤5) */
  pinned: boolean
  notes?: string
}

/** The Model Library (MODEL-1): connections + models + the active brain. */
export interface ModelLibrary {
  /** one-time flag: legacy settings already migrated into this library */
  seeded?: boolean
  connections: ModelConnection[]
  models: LibraryModel[]
  activeModelId?: string
}

/** One HUD rail card — Settings → HUD Cards (missing switches default ON). */
export type HudCardId =
  | 'cpu'
  | 'gpu'
  | 'memory'
  | 'network'
  | 'clock'
  | 'calendar'
  | 'usage'
  | 'tokens'
  | 'weather'
  | 'battery'
  | 'uptime'
  | 'monitor'

export interface Settings {
  theme: ThemeId
  /** CRN-12: the embedded browser panel — one kill switch (rollback plan).
   *  Off = the WebContentsView never instantiates and the panel UI hides. */
  browser: BrowserSettings
  soundEnabled: boolean
  /** the centrepiece of the main view — the avatar or the classic orb */
  coreVisual: CoreVisual
  /** which avatar, when coreVisual is 'avatar' */
  avatarId: AvatarId
  /** left alone for a while, the avatar wanders over and plays with the HUD */
  avatarPlay: boolean
  userName: string
  /** CRN-47: the SYSTEM half of the split prompt — behavior only, neutral
   *  Cronus (Settings → Personalization). Absent/empty = the shipped seed.
   *  Read per request, so a save applies on her next turn — no restart. */
  systemPrompt?: string
  /** CRN-47: the PERSONA layer — name → character text; all five editable. */
  personas?: Record<string, string>
  /** CRN-47: the one enabled persona; enabling another disables the last. */
  activePersona?: string
  location: { lat: number | null; lon: number | null; label: string }
  voice: VoiceSettings
  mediaPlayer: MediaPlayerMode
  // CRN-34: assistantMode is RETIRED — old settings files may still carry the
  // key; SettingsService strips it so it never rides a persist again.
  // CRN-4 SPINE 2 (rulings 5, 6, 9): workspaceRoot, notesFolder and
  // agentAutoApprove are YANKED. A filed chat's reach is its project folder
  // territory; scoped approval is "Allow for this folder" (SPINE 3); notes
  // are project-based now. Old settings files may still carry the keys —
  // SettingsService ignores what the type no longer declares.
  /** the connected GitHub account (token encrypted at rest) */
  github: GithubSettings
  // CRN-4 SPINE 3: alwaysAllowTools (global "Always" grants) is dead —
  // standing grants are folder-scoped now (project_folders.grants), managed
  // from the approval card and revoked in the Vault → Permissions tab.
  /**
   * Tool-group enable flags (Settings → Tools). Missing keys default ON —
   * a group only disappears from the model when explicitly toggled off.
   */
  toolGroups?: Partial<Record<ToolGroupId, boolean>>
  /**
   * HUD card switches (Settings → HUD Cards). Missing keys default ON —
   * a card only leaves the rail when explicitly toggled off.
   */
  hudCards?: Partial<Record<HudCardId, boolean>>
  /** user-chosen rail order (drag-reorder in Settings → HUD Cards). Missing
   *  or unknown ids fall back to catalog order — new cards slot in after.
   *  Ruling (Alan, 2026-12-29): drag, not typed numbers — "if we make someone
   *  type it in, 100% someone types in more than one 2". */
  hudOrder?: HudCardId[]
  /** show unmeasurable adapters (e.g. the Intel motherboard iGPU — WMI lists it
   *  but reports no load/temp) on the GPU card. Missing = ON, like every other
   *  HUD switch. Alan 2026-12-29: "if not I dont want it at all" — hence the
   *  toggle exists rather than a silent filter. */
  hudShowIntegratedGpu?: boolean
  /**
   * CRN-31: the floating telemetry panel (Settings → HUD Cards row).
   * Missing = visible. x/y are the drag offsets from the bottom-left default
   * anchor, persisted across restarts (ruling 2026-12-31).
   */
  telemetryPanel?: { visible?: boolean; x?: number; y?: number }
  /** temperature unit for the HUD weather + stat cards; the services
   *  always report Celsius — conversion happens at display time */
  tempUnit?: 'C' | 'F'
  /** temperature unit for the Floating Hardware Monitor panel — its OWN
   *  setting, deliberately unlinked from the weather toggle (ruling
   *  2026-12-31, director): one small C/F button rides the monitor's
   *  settings row next to Enabled */
  monitorTempUnit?: 'C' | 'F'
  /** CRN-35 context watchdog — per-round composition telemetry at the wire
   *  chokepoint. Missing flag = ON for the verification period; explicit
   *  false = zero overhead, zero files. Scaffolding: retires with the build. */
  contextWatchdog?: boolean
  /** show the telemetry receipt line under each assistant reply (default on) */
  showUsageReceipts?: boolean
  /** the Phone Portal (CRN-5) — see PortalSettings */
  portal?: PortalSettings
  /** MODEL-1: the Model Library — the ONLY brain source (the legacy provider
   *  stack was nuked 2026-12-28: no native adapters, no default models —
   *  users add their own connections + models, local or cloud, OpenAI dialect) */
  modelLibrary?: ModelLibrary
  /** CRN-20: the editable boot greeting line (Settings → Personalization).
   *  The old personality preset engine is retired — the greeting lives here;
   *  identity and behavior live in the CRN-47 split (systemPrompt + personas). */
  bootGreeting?: string
}

/** A node in the Studio file tree (dirs listed before files). */
export interface FileNode {
  name: string
  /** path relative to the workspace root, POSIX separators */
  path: string
  kind: 'file' | 'dir'
  /** child nodes for a dir (absent = not yet loaded / a file) */
  children?: FileNode[]
}

/** A single streamed chunk from the integrated terminal. */
export interface TerminalChunk {
  /** which terminal session this chunk belongs to */
  id: string
  data: string
  stream: 'stdout' | 'stderr' | 'system'
}

/** Metadata for one integrated-terminal session. */
export interface TerminalInfo {
  id: string
  /** human label shown on the terminal tab, e.g. "pwsh 1" */
  title: string
  /** current working directory */
  cwd: string
}

/** CRN-29: the three live categories (semantic facts, episodic digests,
 *  procedural lessons — L0 identity lives in the prompt, never here). The
 *  legacy values stay in the union so pre-migration rows still typecheck;
 *  new writes only ever use the first three. */
export type MemoryCategory = 'semantic' | 'episodic' | 'procedural' | 'preference' | 'project' | 'fact' | 'goal'

export interface MemoryItem {
  id: number
  content: string
  category: MemoryCategory
  createdAt: string
  hasEmbedding: boolean
  /** CRN-29 provenance: chat | sleep-job | sleep-job-rollup | manual */
  source?: string
  /** CRN-29: set when the fact was end-dated (corrected or rolled up) */
  validUntil?: string | null
}

export interface AuditEntry {
  id: number
  ts: string
  tool: string
  summary: string
  status: 'ok' | 'error' | 'denied'
}

// ── secrets vault ────────────────────────────────────────────────

/** The kind of secret stored — drives the badge, icon and colour. */
export type SecretCategory =
  | 'api-key'
  | 'password'
  | 'token'
  | 'ssh-key'
  | 'database'
  | 'card'
  | 'note'
  | 'other'

/** A category descriptor for the picker + badge rendering. */
export interface SecretCategoryDef {
  id: SecretCategory
  label: string
  /** short mono glyph shown on the card badge */
  glyph: string
}

export const SECRET_CATEGORIES: SecretCategoryDef[] = [
  { id: 'api-key', label: 'API Key', glyph: 'API' },
  { id: 'token', label: 'Access Token', glyph: 'TKN' },
  { id: 'password', label: 'Password', glyph: 'PWD' },
  { id: 'ssh-key', label: 'SSH Key', glyph: 'SSH' },
  { id: 'database', label: 'Database URL', glyph: 'DB' },
  { id: 'card', label: 'Card / Payment', glyph: 'CRD' },
  { id: 'note', label: 'Secure Note', glyph: 'NTE' },
  { id: 'other', label: 'Other', glyph: 'SEC' }
]

/**
 * A stored secret as it travels to the renderer for LISTING — note the
 * absence of `value`. The plaintext secret never leaves the main process
 * unless explicitly requested via reveal(), keeping ciphertext off the UI
 * layer until the user asks to see or copy it.
 */
export interface SecretMeta {
  id: number
  label: string
  category: SecretCategory
  /** optional service/provider grouping, e.g. "OpenAI", "AWS" */
  service: string
  /** freeform notes (not the secret) */
  notes: string
  /** masked hint, e.g. "sk-…4f2a" — safe to show without revealing */
  preview: string
  /** whether the stored ciphertext could be decrypted with this profile */
  locked: boolean
  createdAt: string
  updatedAt: string
}

/** The fields the user supplies when creating or editing a secret. */
export interface SecretInput {
  label: string
  value: string
  category: SecretCategory
  service?: string
  notes?: string
}

export interface NotificationPayload {
  title: string
  body: string
  kind: 'info' | 'success' | 'error'
}

/** Declarative plugin format v1 — see docs/PLUGINS.md */
export interface PluginCommand {
  id: string
  title: string
  keywords?: string[]
  /** url: open in browser · app: launch executable · shell: run PowerShell (always confirmed) */
  type: 'url' | 'app' | 'shell'
  target: string
}

export interface PluginManifest {
  name: string
  version: string
  author?: string
  commands: PluginCommand[]
}

/** One skill folder from <COSMOS>/SKILLS — parsed for the Settings UI. */
export interface SkillInfo {
  /** folder name, e.g. "dayz-server" */
  id: string
  /** display title from SKILL.md front-matter `name:` (falls back to id) */
  name: string
  /** activation trigger from front-matter `description:` */
  description: string
  /** absolute path to SKILL.md — the reveal target */
  path: string
}

/** One MCP peer as the Settings UI sees it — config + live connection state. */
export interface McpPeerInfo {
  id: string
  name: string
  transport: 'stdio' | 'http'
  /** stdio: the spawned command line */
  command?: string
  /** http: the endpoint URL */
  url?: string
  /** stdio: working directory for the child process */
  cwd?: string
  /** true = CORE peer (body part) — pinned on top in Settings, on/off only */
  core?: boolean
  /** false = registered but hidden from the model */
  enabled?: boolean
  /** live status — 'connecting' until the first tools/list succeeds */
  status: 'connected' | 'offline' | 'connecting'
  /** last error, shown in the UI when status is 'offline' */
  error?: string
  /** how many tools the peer exposed on its last successful connect */
  toolCount?: number
}

/** CRN-12 kill switch + home + domain gates (Alan, 2026-12-30: "chrome
 *  setting here in the workspace area. Sets home and gates?"). Missing keys
 *  merge to this default. */
export interface BrowserSettings {
  enabled: boolean
  /** home button + new-tab landing page — configurable, no code changes */
  home: string
  /** domain gates: comma-list in settings; entries block the domain AND subdomains */
  blockList: string[]
}

export const DEFAULT_SETTINGS: Settings = {
  // MODEL-1: zero presets — the library starts empty; every user adds their
  // own connections + models (Settings → Intelligence). The legacy provider
  // defaults (DEFAULT_MODELS/PROVIDER_MODELS) were deleted with the nuke.
  modelLibrary: { seeded: false, connections: [], models: [] },
  theme: 'cyber-blue',
  soundEnabled: true,
  coreVisual: 'avatar',
  avatarId: 'sasha',
  avatarPlay: true,
  userName: '',
  location: { lat: null, lon: null, label: '' },
  voice: DEFAULT_VOICE_SETTINGS,
  mediaPlayer: 'dedicated',
  browser: { enabled: true, home: 'https://www.google.com', blockList: [] },
  github: DEFAULT_GITHUB_SETTINGS,
  toolGroups: {},
  hudCards: {},
  tempUnit: 'C',
  monitorTempUnit: 'C',
  contextWatchdog: true,
  showUsageReceipts: true,
  portal: DEFAULT_PORTAL_SETTINGS,
  bootGreeting: '',
  // CRN-47: the prompt split — system behavior half + persona layer.
  systemPrompt: CRONUS_SYSTEM_PROMPT,
  personas: PERSONA_SEEDS,
  activePersona: 'custom'
}

export interface TranscriptionResult {
  text: string
}

export interface SynthesisResult {
  /** encoded audio (mp3 or wav) */
  data: ArrayBuffer
  mime: string
}

/** OS-level commands executable from the palette / assistant. */
export type SystemCommandId =
  | 'open-app'
  | 'close-app'
  | 'open-url'
  | 'open-path'
  | 'lock'
  | 'sleep'
  | 'restart'
  | 'shutdown'
  | 'empty-recycle-bin'
  | 'shell-exec'

export interface CommandResult {
  ok: boolean
  message?: string
}

/** An installed application, listed in the App Centre. */
export interface InstalledApp {
  name: string
  /** how it launches: registered app id, protocol URL, or a .lnk shortcut */
  kind: 'appid' | 'url' | 'lnk'
  target: string
  /** PNG data URL extracted from the shortcut, when resolvable */
  icon?: string
}

// ── System Cleaner ───────────────────────────────────────────────
// A CCleaner/CleanMaster-grade maintenance surface. Everything here is
// backed by CleanerService (main) and mirrored to the agent as tools, so
// the panel and the assistant drive one safe engine.

/** A category of removable junk located by a cleaner scan (never deleted yet). */
export interface JunkCategory {
  /** stable id used when requesting a clean (e.g. "temp-user") */
  id: string
  label: string
  /** one-line description of what this clears */
  hint: string
  /** reclaimable bytes found in this category */
  bytes: number
  /** number of files/items */
  count: number
  /** ticked by default — every scanned category is a known-safe cache */
  recommended: boolean
}

/** The outcome of a read-only cleaner scan. */
export interface CleanScanResult {
  categories: JunkCategory[]
  totalBytes: number
  /** ISO timestamp the scan completed */
  scannedAt: string
}

/** The outcome of running a clean over selected categories. */
export interface CleanResult {
  freedBytes: number
  items: { id: string; label: string; freedBytes: number }[]
  /** number of Recycle Bin items removed, when the bin was included (else -1) */
  recycleBinItems: number
}

/** A large (and possibly stale) file surfaced for the user's review. */
export interface LargeFile {
  path: string
  name: string
  bytes: number
  /** last-modified ISO */
  modified: string
  /** last-accessed ISO */
  accessed: string
  /** lowercase extension without the dot, e.g. "mp4" */
  ext: string
  /** whole days since the file was last accessed */
  idleDays: number
}

/** Per-drive disk usage, for the cleaner's capacity gauges. */
export interface DriveUsage {
  /** e.g. "C:" */
  drive: string
  label: string
  freeBytes: number
  totalBytes: number
}

/** An installed program read from the Windows uninstall registry. */
export interface InstalledProgram {
  /** stable key (the registry sub-key name) used to target an uninstall */
  id: string
  name: string
  publisher: string
  version: string
  /** estimated install size in bytes (0 when Windows doesn't record it) */
  bytes: number
  /** ISO install date, when known */
  installedOn: string
  /** whether a usable uninstall command exists */
  uninstallable: boolean
}

/** Result of a destructive cleaner action (uninstall / delete). */
export interface CleanerActionResult {
  ok: boolean
  message: string
}
