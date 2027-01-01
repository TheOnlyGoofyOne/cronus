/** Tool-use types shared between main, preload and renderer. */

import type { Attachment } from './types'

/**
 * Tool capability groups — the settings surface. Each group maps to one
 * toggle row in Settings → Tools; turning a group off hides every tool in
 * it from the model's defsFor() selection. New capabilities added later get
 * their own group row here (the "plugin slot" pattern).
 */
export type ToolGroupId =
  | 'core'
  | 'files'
  | 'web'
  | 'power'
  | 'build'
  | 'visuals'

export interface ToolGroupMeta {
  id: ToolGroupId
  label: string
  icon: string
  desc: string
}

export const TOOL_GROUPS: ToolGroupMeta[] = [
  { id: 'core', label: 'Core', icon: '◈', desc: 'Apps, media, system control & the terminal' },
  { id: 'files', label: 'Files & Memory', icon: '▤', desc: 'File tools, long-term memory & the secrets vault' },
  { id: 'web', label: 'Web & Vision', icon: '⊕', desc: 'Search, page reads, the browser, vision & OCR' },
  { id: 'power', label: 'Power & Maintenance', icon: '⚡', desc: 'System cleaner, schedules & the power actions' },
  { id: 'build', label: 'Build & Code', icon: '⚙', desc: 'Coding tools, git/GitHub, Unity, Unreal & delegation' },
  { id: 'visuals', label: 'Visuals', icon: '◫', desc: 'Show generated work — HTML, images, audio & docs as chat cards' }
]

/**
 * Which group each registered tool belongs to. Tools absent from the map
 * (the `delegate` tool, any future tool not yet classified) are always
 * exposed — a missing classification never silently disables a capability.
 */
export const TOOL_GROUP_MEMBERS: Record<string, ToolGroupId> = {
  // ── core: apps · media · system control · terminal ──
  app_open: 'core', app_close: 'core', app_list: 'core', play_youtube: 'core',
  media_control: 'core', open_path: 'core', sound: 'core',
  brightness: 'core', wifi: 'core', bluetooth: 'core', system_stats: 'core',
  get_time: 'core', screenshot: 'core', clipboard_read: 'core', clipboard_write: 'core',
  terminal_run: 'core', run_command: 'core',
  // ── files & memory: file tools, memory, secrets ──
  fs_list: 'files', fs_read: 'files', fs_write: 'files', fs_mkdir: 'files',
  fs_move: 'files', fs_delete: 'files', fs_search: 'files', read_file: 'files',
  memory_save: 'files', memory_search: 'files', memory_delete: 'files',
  secret_copy: 'files', secret_list: 'files',
  // ── web & vision ──
  web_search: 'web', web_fetch: 'web', news_search: 'web', research: 'web',
  browser_goto: 'web', browser_read: 'web', browser_inputs: 'web',
  browser_type: 'web', browser_click: 'web', browser_close_tab: 'web', browser_scroll: 'web',
  browser_tabs: 'web',
  vision_screen: 'web', vision_image: 'web', ocr_screen: 'web', ocr_image: 'web',
  // ── power & maintenance ──
  system_cleanup: 'power', recycle_bin_empty: 'power', cleaner_scan: 'power',
  find_large_files: 'power', disk_usage: 'power', list_programs: 'power',
  uninstall_app: 'power', power: 'power', schedule_add: 'power',
  schedule_list: 'power', schedule_cancel: 'power',
  // ── build & code ──
  project_tree: 'build', search_code: 'build', fs_edit: 'build', fs_zip: 'build',
  fs_unzip: 'build', git_status: 'build', git_diff: 'build', git_log: 'build',
  git_init: 'build', git_branch: 'build', git_commit: 'build', git_push: 'build',
  git_pull: 'build', git_set_remote: 'build', git_clone: 'build',
  github_publish: 'build', unity_install_bridge: 'build', unity_refresh: 'build',
  unity_console: 'build', unreal_console: 'build',
  // ── visuals: show generated work as cards (CRN-9 M1) ──
  show_card: 'visuals'
}

export interface ToolDef {
  name: string
  description: string
  /** JSON Schema for the tool's arguments (Anthropic input_schema shape) */
  inputSchema: Record<string, unknown>
  /** sensitive tools require user approval before execution */
  sensitive: boolean
}

export interface ToolCall {
  id: string
  name: string
  args: Record<string, unknown>
}

export interface ToolOutcome {
  id: string
  name: string
  result: string
  isError?: boolean
  /** CRN-1 eyes: image blocks returned by an MCP tool ride the attachment
   *  path — AIService injects them as a user message right after this
   *  result, because tool messages are string-only in the OpenAI dialect
   *  while user-message attachments render as image_url parts. */
  images?: Attachment[]
}

/**
 * Conversation messages for the agent loop. Providers convert these to
 * their wire format; the loop itself stays provider-agnostic.
 */
export type AgentMessage =
  | { role: 'user' | 'assistant' | 'system'; content: string; attachments?: Attachment[] }
  | { role: 'assistant-tools'; text: string; calls: ToolCall[] }
  | { role: 'tool-results'; results: ToolOutcome[] }

export type ToolEventStatus = 'running' | 'ok' | 'error' | 'denied'

/** Pushed to the renderer so the transcript shows live tool activity. */
export interface ToolEvent {
  requestId: string
  callId: string
  tool: string
  status: ToolEventStatus
  /** short human-readable description, e.g. the path being read */
  summary: string
  /** set when a sub-agent (not the orchestrator) ran this tool */
  agent?: AgentRole
}

/**
 * CRN-9 M1 — show_card card types (main + preload + renderer share these).
 * The tool result is the JSON envelope; the renderer pulls the file through
 * CARDS_LOAD and renders it in a sandboxed iframe bubble.
 */
export type CardKind = 'html' | 'image' | 'video' | 'audio' | 'pdf' | 'markdown' | 'sheet' | 'file'

export interface CardEnvelope {
  type: 'cronus-card'
  kind: CardKind
  title: string
  path: string
  sizeBytes: number
}

/** What CARDS_LOAD returns. html/markdown/csv ride as text; image/audio/pdf
 *  ride as data URLs; video streams from cardfile:// (Range-aware, never
 *  base64); sheet(xlsx)/file are metadata-only in M1. */
export interface CardLoadResult {
  kind: CardKind
  title: string
  path: string
  sizeBytes: number
  mime?: string
  /** utf-8 text for html / markdown / csv kinds */
  text?: string
  /** base64 data URL for image / audio / pdf kinds */
  dataUrl?: string
  /** human note when the payload could not ride (e.g. xlsx preview = M2) */
  note?: string
}

/**
 * CRN-9 M1.1: build a cardfile:// URL for an absolute file path. The scheme
 * is served by main (cardScheme.ts) — its own document, NO inherited app
 * CSP, which is why show_card html can run three.js/CDN inside the sandboxed
 * iframe. Path segments are percent-encoded; separators stay literal.
 */
export function cardFileUrl(absPath: string): string {
  const normalized = absPath.replace(/\\/g, '/')
  const encoded = normalized
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/')
  return `cardfile:///${encoded}`
}

export type AgentRole = 'planner' | 'researcher' | 'coder' | 'debugger' | 'reviewer'

export type AgentStatus = 'started' | 'done' | 'error'

/** Pushed to the renderer to animate the agent ring around the orb. */
export interface AgentEvent {
  requestId: string
  agentId: string
  role: AgentRole
  status: AgentStatus
  task: string
}

export interface ToolApprovalRequest {
  approvalId: string
  tool: string
  summary: string
  args: Record<string, unknown>
  /** CRN-4 SPINE 3: the folder this turn is filed in (null = unfiled) — the
   *  card offers "Allow for this folder" only when this is set */
  folderId?: number | null
}
