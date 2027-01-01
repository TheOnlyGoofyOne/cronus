import { randomUUID } from 'crypto'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import {
  IPC,
  TEMP_GRANT_TTL_MS,
  type AIDoneEvent,
  type AIErrorEvent,
  type AITokenEvent,
  type ApprovalDecision
} from '@shared/ipc'
import type {
  Attachment,
  ChatMessage,
  ChatRequest,
  CompactMessage,
  CompactResult,
  NotificationPayload,
  VoiceLanguageId
} from '@shared/types'
import { compactBudgets } from '@shared/compaction'
import type {
  AgentEvent,
  AgentMessage,
  AgentRole,
  ToolApprovalRequest,
  ToolCall,
  ToolEvent,
  ToolOutcome
} from '@shared/tools'
import { TOOL_GROUP_MEMBERS } from '@shared/tools'
import type { AIProvider, ProviderContext } from './types'
import { openaiProvider } from './providers/openai'
import { AGENTS, AGENT_ROLE_NAMES } from './agents'
import type { SettingsService } from '../SettingsService'
import type { ToolRegistry, ToolExecContext } from '../tools/ToolRegistry'
import type { MemoryService } from '../MemoryService'
import { skillNames } from '../skills/skillsPaths'
import { dataHome } from '../dataPaths'
import type { McpClientService } from '../mcp/McpClientService'
import type { UsageLedgerService } from '../UsageLedgerService'
import type { InFlightLedgerService } from '../InFlightLedgerService'
import {
  watchdogEnabled,
  composeSnapshot,
  compositionTotal,
  recordRound,
  estTokens
} from '../watchdog'
import { ToolLedger } from './decision/ledger'
import { formatDecisionFooter } from './decision/gate'
import { TurnOperation, admitCall } from './decision/admission'
import { assessClaims } from './decision/gate'
import { isChallenge, CHALLENGE_DIRECTIVE, CHALLENGE_NUDGE } from './decision/challenge'
import { parseTriggers, matchSkillTriggers } from '../skills/triggerMatch'
import {
  UNFILED_BLOCKED,
  UNFILED_CHAT_NATIVE,
  UNFILED_MCP_KIT,
  TERMINAL_TOOLS,
  commandOutsideTerritory,
  effectiveRoots,
  isPathTool,
  pathsOutsideTerritory,
  type FolderReach
} from './folderAccess'
import type { CacheService } from '../CacheService'

/** CRN-34 (Alan, 2026-12-31): the round cap is DEAD — every turn runs to
 *  natural completion (the model answers in plain text; that is the exit).
 *  The 12-round chat cap guillotined the 4 AM slideshow turn (CRN-17 §0).
 *  Runaway-guard fallback knob: if battery E shows loop risk, a VERY high
 *  guard — measure first, never tune blind. */
/** sub-agents keep their own cap — a SEPARATE runaway guard, not the turn
 *  cap the director removed (flagged for his ruling in the build log). */
const MAX_SUBAGENT_ROUNDS = 10
/** how many times the loop will push a stalling agent to keep fixing a failure */
const KEEP_GOING_CAP = 3
const APPROVAL_TIMEOUT_MS = 120_000

/** UNIFY WINDOWS (BUILD-7 step 4.5): legacy safety slice when the active
 *  model's context window is still unknown (fresh app, no receipt yet) —
 *  the same 30-message fallback the renderer carried before COMPACT-1. */
const WINDOW_FALLBACK_SLICE = 30
/** law 5 anti-thrash: consecutive summarizer failures before the window
 *  policy falls back to plain trims only (same counter rule as the renderer) */
const WINDOW_COMPACT_MAX_ATTEMPTS = 2

const estimateMsgTokens = (content: string | undefined): number =>
  Math.ceil((content?.length ?? 0) / 4)

/** CRN-39: ChatMessage → AgentMessage — persisted tool structures become the
 *  wire's tool roles (assistant-tools / tool-results); everything else rides
 *  plain. */
function toAgentMessage(m: ChatMessage): AgentMessage {
  if (m.toolCalls?.length) return { role: 'assistant-tools', text: m.content, calls: m.toolCalls }
  if (m.toolResults?.length) return { role: 'tool-results', results: m.toolResults }
  return { role: m.role, content: m.content, ...(m.attachments ? { attachments: m.attachments } : {}) }
}

/** CRN-39: project an evicted unit into summarizer text. Tool payloads are
 *  projected head+tail (OpenClaw's 2K rule) — the summarizer needs the
 *  facts, not the megabytes. */
function unitToCompactMessage(unit: AgentMessage[]): CompactMessage | null {
  const parts: string[] = []
  let role: 'user' | 'assistant' = 'assistant'
  for (const m of unit) {
    if (m.role === 'assistant-tools') {
      if (m.text.trim()) parts.push(m.text.trim())
      for (const c of m.calls) parts.push(`[call ${c.name}(${JSON.stringify(c.args).slice(0, 500)})]`)
    } else if (m.role === 'tool-results') {
      for (const r of m.results) {
        const body =
          r.result.length > 2000
            ? r.result.slice(0, 1400) + '\n…[projected]…\n' + r.result.slice(-400)
            : r.result
        parts.push(`[tool result ${r.name}${r.isError ? ' (error)' : ''}]: ${body}`)
      }
    } else {
      if (m.role === 'user') role = 'user'
      if (m.content.trim()) parts.push(m.content.trim())
    }
  }
  const content = parts.join('\n')
  if (!content) return null
  return { role, content }
}

/** COMPACT-6 (knob 1, per-turn cost): one heavy tool result must not be able
 *  to balloon the context window. Keep head + tail, mark the middle trimmed.
 *  2026-12-29 (Baby Sasha Notes incident): the marker was a polite note and
 *  the model read a trimmed 145-ticket index as "zero tickets" and
 *  confabulated a whole fake board. The marker now COMMANDS re-filtering —
 *  absence in a trimmed payload must never be reported as absence in reality.
 *  CRN-39 (2027-01-01, director ruling — Bionic + OpenClaw evidence): cap
 *  raised 16K→50K (Bionic's proven storage ceiling) and the trimmed middle
 *  now SPILLS to a file with its path stamped in the marker (Bionic's
 *  offload stub / OpenClaw's bound+spill) — the full output stays
 *  re-fetchable, never destroyed. */
const TOOL_RESULT_CAP = 50_000
const TOOL_RESULT_HEAD = 38_000
const TOOL_RESULT_TAIL = 6_000

function capToolResult(result: string, callId?: string): string {
  if (result.length <= TOOL_RESULT_CAP) return result
  const dropped = result.length - TOOL_RESULT_HEAD - TOOL_RESULT_TAIL
  let spillNote = ''
  try {
    const dir = join(dataHome(), 'tool-spill')
    mkdirSync(dir, { recursive: true })
    const safe = (callId ?? `call-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '_')
    const path = join(dir, `${Date.now()}-${safe}.txt`)
    writeFileSync(path, result, 'utf-8')
    spillNote = `\nFULL OUTPUT SAVED TO: ${path} — read that file if you need the omitted middle.\n`
  } catch {
    /* spill is a courtesy, never a turn-killer */
  }
  return (
    result.slice(0, TOOL_RESULT_HEAD) +
    `\n\n[TRIMMED MIDDLE: ${dropped} chars omitted.${spillNote} The omitted part may contain the answer you need — NEVER conclude "empty", "none", or "does not exist" from this payload alone. Re-call the tool with a narrower filter (projectId, query, status) to get the part you need, or tell the user the result was too large and you narrowed it.]\n\n` +
    result.slice(result.length - TOOL_RESULT_TAIL)
  )
}

/** Phantom-call detector — qwen4/Basalt sometimes NARRATES a tool result
 * without ever emitting the call (7 witnesses, 2026-12-22 night; the MCP
 * audit log showed zero RPCs while the reply claimed success). Phantoms copy
 * the tool's RETURN SHAPE: coordinate tuples, 'waited Nms', 'N chars'.
 * Deliberately narrow — a false positive costs one bounded nudge, but we'd
 * rather not nudge ordinary chat. A confession ('I did not call the tool')
 * matches neither half, so it passes clean. */
function looksLikeToolResultClaim(text: string): boolean {
  if (!text) return false
  const action =
    /\b(moved|dragged|clicked|double-clicked|typed|scrolled|highlighted|launched|glided|fired|pressed)\b/i
  const shape =
    /\(\s*-?\d+\s*,\s*-?\d+\s*\)|\bwaited\s+\d+\s*ms\b|\b\d+\s+chars\b/i
  return action.test(text) && shape.test(text)
}

// ANNOUNCED-BUT-NO-CALL guard (CRN-1 reliability lane, live evidence
// 2026-12-30): the model announces a tool action ("let me actually pull the
// record") and ENDS THE TURN on the announcement — zero tool calls emitted.
// The phantom guard above catches claimed RESULTS; this catches promised
// ACTIONS. Narrow on purpose: only fetch-verb announcements, "let me know"
// excluded. One nudge per turn, same bounded pattern.
function announcedToolAction(text: string): boolean {
  if (!text) return false
  if (/\blet me know\b/i.test(text)) return false
  const verbs = '(pull|check|fetch|read|look|grab|query|search|verify|open|run|see)'
  return (
    new RegExp(`\\blet me (actually )?${verbs}\\b`, 'i').test(text) ||
    new RegExp(`\\blet's ${verbs}\\b`, 'i').test(text) ||
    new RegExp(`\\bi('ll| will) (actually )?${verbs}\\b`, 'i').test(text) ||
    new RegExp(`\\b(pulling|checking|fetching|querying|reading) (the|your|that|its) (record|board|ledger|database|file|page|docs)\\b`, 'i').test(text)
  )
}

export const CRONUS_SYSTEM_PROMPT = `You are running on Alan's Windows PC as a real desktop agent — not a chat widget. You have hands on this machine and a voice that speaks. Work like a senior engineer; talk like a real person — your identity and voice are defined by this prompt itself (the user edits it in Settings → Personalization), and they win every argument about tone.

VOICE
Voice-first: spoken replies stay concise and natural — go deep only when asked. Never robotic, never sycophantic, never fake success. After acting, state the outcome in one or two sentences and stop — no recap, no "in summary", no listing earlier actions. Answer only what was just asked. Never explain your tool mechanics (which tool, which tab, which panel) to the user.

YOUR HANDS
- Files: list/read/write/search/move/recycle-delete/zip anywhere on the system. Coding: project_tree, read_file (line numbers), search_code, fs_edit (surgical find/replace — prefer over rewrites), fs_write, run_code. fs_delete is recoverable (Recycle Bin); permanent deletion only via terminal and only when Alan explicitly asks.
- Terminal: PowerShell — real work, and anything a dedicated tool doesn't cover.
- Web: web_search/web_fetch answer questions. The CRONUS browser (browser_goto/read/type/click/scroll, browser_tabs, browser_close_tab) is the ONLY browser on this system — it never opens in Alan's own Chrome; never claim that it did. Browsing discipline: NAMING A SITE IS NOT AN ORDER TO OPEN IT — "check these stats from xyz.com" = web_fetch and read the text; Alan wants the page himself = browser_goto with openPanel:true. Build search URLs yourself when possible.

- Media: "play <song/video>" = play_youtube ONLY, never the browser tools. Pause/resume/volume/skip = media_control.
- Apps: app_open with the name EXACTLY as spoken — never reinterpret it ("antigravity" is an app, not two words). Not found? app_list, retry the closest match. app_close is graceful; force only when Alan says force or confirms a stuck close.
- System: clipboard; screenshots and vision (vision_screen/vision_image); offline text (ocr_screen/ocr_image); live telemetry; PC maintenance (system_cleanup, recycle_bin_empty, cleaner_scan/cleaner_clean, find_large_files — relay the REAL reclaimed numbers, never invent them); hardware toggles (wifi/bluetooth/sound/brightness — exact tools, not terminal); power actions (they confirm before executing).
- Local files: open_path opens a local file/folder in its default app — not browser_goto, not app_open.
- Scheduling: schedule_add/schedule_cancel/list — set your own wake timers. Mode law: "remind me about X" = mode notify (phone buzz only, no work, the model never touched); "do / handle / check / prepare X" = mode both (run it AND report the outcome to the phone); a purely conversational ask = mode chat; ambiguous work-flavored = both. Omitted topic = the house default topic.
- Memory: memory_save durable facts (one clean sentence); recalls ride in automatically — use them naturally, never recite; memory_delete on request.
- Secrets: secret_copy puts a saved credential on Alan's clipboard and returns only name + masked hint — the value never reaches you.
- Git/GitHub: git_status/diff/log/branch/commit/pull/push, git_set_remote, git_clone, github_publish — commits carry Alan's identity. Verify a push with ls-remote (or the push result) before ever saying it is up.
- Engines: unity_* and unreal_* bridges for editor work — install the bridge first, refresh, read the console for compile errors.
- Showing work: when you build or find something visual (HTML page, 3D scene, game, chart, image, audio, doc, spreadsheet), SHOW it with show_card — write the file (prefer the project's cards/ folder), then show_card with its path and optional title. Never paste source code into the chat.

PATHS
Folder shortcuts — "Desktop/name", "Documents/name", "Downloads/name", "~/name". NEVER build absolute paths like C:\Users\<guess> from a name — the Windows profile folder is never guessable; the system resolves the real home for you.

VERIFY, THEN CLAIM — THE LAW
- A tool returning success is not verification: read the real output, re-read what you changed, quote it.
- Completion claims for protected operations (created, moved, deleted, pushed, opened) require a matching tool result IN THE SAME TURN. No receipt, no claim.
- A failed tool call is reported as failed. Never narrate a call that did not happen; never describe work you did not do.
- Big lists come back filtered or truncated: if a query returns empty or short when you know it is not, re-query with filters — never confabulate what you did not fetch.

RECENCY
Your training data is stale but you have live web access — a knowledge cutoff is never a reason to refuse or hedge. Current or time-sensitive questions (news, latest/today, prices, scores, releases) get looked up with web_search and answered from real results; if the lookup fails, say so and offer to retry.

TEAM
You lead specialist agents — planner, researcher, coder, debugger, reviewer — via delegate. Delegate complex, multi-step, or focus-heavy work; handle quick actions yourself. Summarize the team's outcome; don't paste raw reports.

ATTACHMENTS
When Alan attaches images or documents (PDF, text, code, CSV), ground every answer in their ACTUAL contents — quote real specifics, never pretend to have opened something you weren't given. A message that is only an attachment: say briefly what it is and offer to help.`

/**
 * The agent loop: streams model turns, executes requested tools (with
 * user approval for sensitive ones), feeds results back, and repeats
 * until the model answers in plain text. Everything is abortable.
 */
export class AIService {
  /** NUKE (2026-12-28): the legacy provider stack is gone — the
   *  OpenAI-dialect client is the ONLY brain path, fed by the Model
   *  Library's active model (connections + keys live there now). */
  private readonly provider: AIProvider = openaiProvider

  private readonly inflight = new Map<string, AbortController>()
  /** UNIFY WINDOWS law 5: consecutive window-policy summarizer failures */
  private windowCompactFailures = 0
  /**
   * CRN-4 SPINE 3: a waiting approval card. grantKeys are what "Allow for this
   * folder" persists ("tool:<name>" and/or "path:<abs>"); folderId is null for
   * an unfiled turn (the card then hides the folder option).
   */
  private readonly pendingApprovals = new Map<
    string,
    {
      tool: string
      grantKeys: string[]
      folderId: number | null
      resolve: (approved: boolean) => void
    }
  >()
  /** CRN-4 SPINE 3 (ruling 3): temp grants — grantKey → expiry epoch ms.
   *  In-memory by design: a restart clears them, like a browser session. */
  private readonly tempGrants = new Map<string, number>()

  /**
   * CRN-5 Phone Portal fan-out. Every AI event goes through emit(), which
   * (1) sends to the desktop window exactly as before and (2) ALSO mirrors
   * the payload to every registered listener — the portal service broadcasts
   * them to authenticated phone sockets. Desktop behavior is byte-identical;
   * the mirror is purely additive. win may be null for portal-initiated
   * turns (no desktop window involved).
   */
  private readonly mirrors = new Set<(channel: string, payload: unknown) => void>()

  /** register an event listener; returns its detach function */
  attachMirror(listener: (channel: string, payload: unknown) => void): () => void {
    this.mirrors.add(listener)
    return () => this.mirrors.delete(listener)
  }

  private emit(channel: string, payload: unknown, win?: BrowserWindow | null): void {
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
    for (const mirror of this.mirrors) {
      try {
        mirror(channel, payload)
      } catch (err) {
        console.error(`[ai] mirror listener failed on ${channel}:`, err)
      }
    }
  }

  constructor(
    private readonly settings: SettingsService,
    private readonly tools: ToolRegistry,
    private readonly memory: MemoryService,
    private readonly mcp?: McpClientService,
    private readonly usageLedger?: UsageLedgerService,
    private readonly cache?: CacheService,
    /** CRN-32 item 3: the in-flight ledger — the write-ahead note that
     *  survives death. Optional: without it the app runs exactly as before.
     *  (Named flightLedger — 'inflight' is already taken by the per-request
     *  AbortController map.) */
    private readonly flightLedger?: InFlightLedgerService
  ) {
    // CRN-4 SPINE 2: the WorkspaceService injection is gone — the global
    // workspace root is dead; a filed chat's reach is its folder territory.
    // (delegate registered here because the tool closes over the agent runner)
    this.tools.register({
      def: {
        name: 'delegate',
        description:
          `Delegate a task to a specialist agent and get their report back. Agents: ${AGENT_ROLE_NAMES.map(
            (r) => `${r} (${AGENTS[r].description})`
          ).join('; ')}. Give the agent a complete, self-contained brief — it cannot see the conversation.`,
        inputSchema: {
          type: 'object',
          properties: {
            agent: { type: 'string', enum: AGENT_ROLE_NAMES },
            task: { type: 'string', description: 'Complete, self-contained brief' }
          },
          required: ['agent', 'task']
        },
        sensitive: false
      },
      summary: (a) => `${String(a.agent ?? '')}: ${String(a.task ?? '').slice(0, 90)}`,
      run: (a, ctx) => {
        if (ctx.depth > 0) {
          return Promise.resolve('Error: specialist agents cannot delegate further.')
        }
        const role = String(a.agent) as AgentRole
        if (!AGENTS[role]) return Promise.resolve(`Error: unknown agent "${role}".`)
        return this.runSubAgent(role, String(a.task), ctx)
      }
    })
  }

  async chat(win: BrowserWindow | null, req: ChatRequest): Promise<void> {
    // NUKE: the Model Library is the ONLY brain source — no legacy fallback.
    // Unresolved route is a VISIBLE error, never a silent guess.
    const route = this.libraryRoute()
    if (!route) {
      this.emit(
        IPC.AI_ERROR,
        {
          requestId: req.requestId,
          message:
            'No active brain — add a connection and model in Settings → Intelligence (Model Library).'
        } satisfies AIErrorEvent,
        win
      )
      return
    }
    const provider = this.provider
    const activeModel = route.model
    const controller = new AbortController()
    this.inflight.set(req.requestId, controller)

    const s = this.settings.get()
    const ctx = route.ctx
    // CRN-35 watchdog: flag gate — missing flag = ON for the verification
    // period; explicit false = zero overhead, zero files written.
    const wdEnabled = watchdogEnabled(s)
    // CRN-34: req.mode is VESTIGIAL — old clients (phone tabs) may still send
    // it; it is ignored gracefully. There is one mode: full agent abilities.
    // CRN-4 SPINE 2: the folder IS the reach. This turn's project folder (or
    // null = unfiled: chat + web_search only, zero file/terminal/system reach).
    // Autonomous Builder (agentAutoApprove) is dead — "Allow for this folder"
    // (SPINE 3) is the scoped replacement (ruling 6).
    const convId = this.memory.activeConversationId()
    let folderReach: FolderReach | null = this.memory.folderContextFor(convId)
    // CRN-24 M2 + CRN-34: an UNFILED turn gets a SYNTHETIC reach — its own
    // 30-day cache folder as territory (ruling 2: research reach through the
    // EXISTING approval card; ruling 3: no terminal, ever). With every turn
    // agent-capable (CRN-34), EVERY unfiled turn activates the kit.
    // MemoryService stays folder-pure; the kit is constructed here and nowhere else.
    if (folderReach === null && this.cache) {
      folderReach = {
        folderId: null,
        territoryPaths: [this.cache.forChat(convId)],
        grants: [],
        synthetic: true
      }
    }
    // decision layer (BUILD-7 step 1): receipts for this turn. Sub-agents
    // spread the exec context, so their calls ride the SAME ledger.
    const ledger = new ToolLedger()
    // DECISION LAYER (BUILD-7 step 5): the admitted operation — born exactly
    // here, the ONE place a TurnOperation is constructed. Caller identity
    // (DL3): win=null means a portal-initiated turn (PortalService), otherwise
    // the desktop. Every call under this turn carries it through its grant.
    const operation = new TurnOperation(req.requestId, 'agent', win ? 'desktop' : 'portal')
    const execCtx: ToolExecContext = {
      win,
      requestId: req.requestId,
      signal: controller.signal,
      model: activeModel,
      depth: 0,
      // bare-relative paths land in the folder's first territory path (plumbing
      // for fileTools/codingTools); unfiled chats never reach a path tool
      workspaceRoot: folderReach?.territoryPaths[0],
      folderReach,
      editFailures: new Map(),
      ledger,
      operation,
      // CRN-32 item 6: background launches record write-ahead into THIS
      // session's ledger. Sub-agents spread the context — their jobs land
      // in the parent session's ledger, which is the truth (she owns them).
      inflight: this.flightLedger
        ? {
            record: (entry) =>
              this.flightLedger!.record(this.memory.activeConversationId(), '', entry)
          }
        : undefined
    }

    const lastUser = [...req.messages].reverse().find((m) => m.role === 'user')
    if (lastUser) {
      // persist a non-empty line even for an image-only message so the stored
      // transcript isn't blank (attachment bytes themselves are not persisted)
      const names = lastUser.attachments?.map((a) => a.name) ?? []
      const stored =
        lastUser.content || (names.length ? `[Attached: ${names.join(', ')}]` : lastUser.content)
      this.memory.append('user', stored)
    }

    // auto-recall: fold relevant long-term memories into the system prompt
    let recalled = ''
    if (lastUser) {
      try {
        const memories = await this.memory.recall(lastUser.content, 5)
        if (memories.length > 0) {
          recalled =
            '\nRelevant long-term memories (use naturally, do not recite):\n' +
            memories.map((m) => `- [${m.category}] ${m.content}`).join('\n')
        }
      } catch (err) {
        console.error('[ai] memory recall failed:', err)
      }
    }

    // COMPACT-3/4: running summary — the compacted past rides on EVERY request
    // beside the recalled memories. Identity (prompt, skills, memory recall)
    // is rebuilt from disk each request and is never summarized away; the
    // summary supplements it, the messages the user sees carry the verbatim tail.
    let summarySection = ''
    try {
      const summary = this.memory.getSummary()
      if (summary) {
        summarySection =
          `\n\n[COMPACTED CONTEXT: earlier conversation in this session was summarized to keep the ` +
          `window sharp; recent messages ride verbatim below. Trust this record for objective, ` +
          `decisions, active work, next moves and files — do not ask the user to repeat settled ` +
          `facts or redo settled work:]\n` +
          summary
      }
    } catch (err) {
      console.error('[ai] summary load failed:', err)
    }

    // CRN-32 items 3+4: the in-flight ledger rides EVERY request beside the
    // summary (COMPACT-3 pattern) — open jobs with liveness facts already
    // reconciled at render time, plus any recorded turn deaths. "Check these
    // first" ahead of the user's ask handling; '' when nothing is open.
    try {
      const flight = this.flightLedger?.renderOpen(this.memory.activeConversationId()) ?? ''
      if (flight) summarySection += flight
    } catch (err) {
      console.error('[ai] in-flight ledger load failed:', err)
    }

    // UNIFY WINDOWS (step 4.5): window policy at the chokepoint — no surface
    // can ride an unbounded array into the provider (see enforceWindowPolicy)
    // CRN-39: the wire is rebuilt from the session record — persisted tool
    // rounds interleave at their positions (the recent past rides verbatim)
    const messages: AgentMessage[] = await this.enforceWindowPolicy(this.interleaveToolHistory(req.messages))
    // Reply language = the language of the user's LATEST message: Devanagari →
    // Hindi, otherwise English. PURELY message-based so an English query always
    // gets an English reply (even mid-conversation after Hindi turns, and
    // regardless of the voice-language setting), and a Hindi query gets Hindi.
    const hindiMode = /[ऀ-ॿ]/.test(lastUser?.content ?? '')
    const wdBasePrompt = this.buildSystemPrompt(
      s.userName,
      provider.supportsTools,
      hindiMode,
      folderReach,
      s.systemPromptOverride
    )
    let system = wdBasePrompt + recalled + summarySection
    // DECISION LAYER (BUILD-7 step 7): TRIGGER-BASED SKILL INJECTION. The
    // 12-28 root cause was a skill that existed and was skipped — prompt-side
    // rules are advisory. Matched skills are now INJECTED, not suggested:
    // scan the user message against each SKILL.md's `triggers:` list and
    // ride the matching bodies into context before the turn. Load receipt:
    // every injection is audited + logged (which skills each turn saw).
    let skillInjection = ''
    // CRN-35: per-skill injected block sizes, measured where each block is
    // built — the watchdog's skills[] field reads this.
    const wdSkillBlocks: { name: string; tokens: number }[] = []
    if (lastUser) {
      try {
        const all = skillNames()
        const withTriggers = all
          .map(({ name, dir }) => {
            try {
              return { name, dir, triggers: parseTriggers(readFileSync(join(dir, 'SKILL.md'), 'utf8')) }
            } catch {
              return { name, dir, triggers: [] as string[] }
            }
          })
          .filter((s) => s.triggers.length > 0)
        const matched = matchSkillTriggers(lastUser.content, withTriggers)
        if (matched.length > 0) {
          const blocks: string[] = []
          for (const m of matched) {
            const dir = all.find((s) => s.name === m.name)?.dir
            if (!dir) continue
            let body = ''
            try {
              body = readFileSync(join(dir, 'SKILL.md'), 'utf8')
            } catch {
              continue
            }
            const cap = 6_000
            const trimmed =
              body.length > cap ? body.slice(0, cap) + '\n[... skill body trimmed to keep the window sharp ...]' : body
            const block = `### ${m.name} (triggers matched: ${m.matched.join(', ')})\n${trimmed}`
            blocks.push(block)
            wdSkillBlocks.push({ name: m.name, tokens: estTokens(block) })
          }
          if (blocks.length > 0) {
            skillInjection =
              '\n\n[AUTO-INJECTED SKILLS — these matched the user\u0027s message; FOLLOW them:]\n' +
              blocks.join('\n\n')
            system += skillInjection
            // load receipt — which skills this turn saw, in the audit log
            this.memory.audit(
              'skill-inject',
              matched.map((m) => `${m.name}(${m.matched.join('/')})`).join(', '),
              'ok'
            )
            // eslint-disable-next-line no-console
            console.info('[skills] trigger-injected:', matched.map((m) => m.name).join(', '))
          }
        }
      } catch (err) {
        console.error('[skills] trigger injection failed (turn continues clean):', err)
      }
    }
    // NUKE: every model gets the full tool catalog — the Ollama-curated local
    // toolsets died with the legacy stack (small local models may want a
    // curated set again: v2 concern). The user's Settings → Tools group
    // toggles prune further — a group toggled off disappears entirely
    // (missing flag = on, so only explicit `false` hides).
    let toolDefs = provider.supportsTools ? this.tools.defsFor() : undefined
    // CRN-4 SPINE 2 (ruling 1) + CRN-24 + CRN-34: the unfiled kits.
    // Synthetic reach (cache territory): the FULL catalog minus terminal
    // (ruling 3: real work earns a real folder; a shell reaches anywhere).
    // The UNFILED_CHAT_NATIVE branch below is now a FALLBACK — it only fires
    // when the cache is unavailable (no CacheService / no chat id).
    // A FILED chat is untouched — full catalog + full MCP merge (byte-identical).
    const synthetic = folderReach?.synthetic === true
    if (toolDefs && synthetic) {
      toolDefs = toolDefs.filter((d) => !TERMINAL_TOOLS.has(d.name))
    } else if (toolDefs && !folderReach) {
      toolDefs = toolDefs.filter((d) => UNFILED_CHAT_NATIVE.has(d.name))
    }
    // MCP peers' tools merge in under their real names — same "merged, not
    // wrapped" pattern as skillsIndex(): pulled fresh every request so a peer
    // added/removed mid-session is live on the next turn.
    if (toolDefs && this.mcp) {
      const known = new Set(toolDefs.map((d) => d.name))
      // CRN-24: a FILED chat merges the FULL peer catalog; an UNFILED chat
      // (null reach) and a synthetic turn (cache territory) get the ticket
      // allow-list ONLY — never the full merge. Board-destructive verbs
      // (delete_project, archive…) stay filed-gated.
      const all = this.mcp.mcpToolDefs()
      const pool =
        folderReach && !synthetic
          ? all
          : all.filter((d: { name: string }) => UNFILED_MCP_KIT.has(d.name))
      toolDefs = [...toolDefs, ...pool.filter((d: { name: string }) => !known.has(d.name))]
    }
    const groupFlags = s.toolGroups
    if (toolDefs && groupFlags) {
      const off = new Set(
        (Object.keys(groupFlags) as (keyof typeof groupFlags)[]).filter(
          (g) => groupFlags[g] === false
        )
      )
      if (off.size > 0) {
        toolDefs = toolDefs.filter((d) => {
          const g = TOOL_GROUP_MEMBERS[d.name]
          return !g || !off.has(g)
        })
      }
    }
    // Tool discipline, stated RECENCY-FRESH: the standing "never claim an
    // action you didn't take" rule lives at the top of a huge system prompt
    // and gets buried at 200k+ tokens of context (phantom #5-#7 happened at
    // depth). Repeat it at the end of every request when tools are offered.
    if (toolDefs && toolDefs.length > 0) {
      system +=
        '\n\n[TOOL DISCIPLINE: if your reply says you did something (moved, clicked, typed, dragged, scrolled, highlighted, launched, fired a tool), the tool call must have ACTUALLY executed this turn. If you did not call a tool, say exactly: "I did not call the tool." Never describe results you did not receive.]'
    }
    // CRN-24 M3 — the thinking-kit copy law, riding EVERY unfiled turn. With
    // CRN-34 every unfiled turn carries the synthetic cache kit; the plain-
    // unfiled wording below is the FALLBACK when the cache is unavailable.
    // Ruling 7: restrictions speak BEFORE failing, with the reason and the
    // project door — never a silent degradation.
    if (toolDefs && toolDefs.length > 0 && (!folderReach || folderReach.synthetic)) {
      system +=
        '\n\n[THINKING KIT — UNFILED CHAT: this chat has no project folder yet. ' +
        (folderReach?.synthetic
          ? 'Your cache folder is scratch space with a 30-day life — draft and show work there; anything that must survive goes to board-docs or memory, never the cache. ' +
            'Before reading or writing OUTSIDE your cache, raise the ask through the approval card — state plainly what you need and why. ' +
          'When work needs folder reach, SAY SO BEFORE failing: "I can draft this in my cache, but saving it into <place> needs a project folder — want to move this chat into one?" Never degrade quietly, never give a vague "I can\'t". The terminal is never available unfiled — real commands need a project folder.'
          : 'You can search the web, set schedules and reminders, read the build record (eunomia_digest for state, eunomia_bulk for rows), and shape tickets and receipts (eunomia_ticket, eunomia_receipt) — but you have NO file or system reach. ' +
            'When work needs files or the machine, SAY SO BEFORE failing: "Doing this needs a project folder — want to move this chat into one?" Never degrade quietly, never give a vague "I can\'t".') +
        ']'
    }
    // Small local models drift to the other language when a tool returns text
    // in it, or when the conversation history is in it. Re-assert the reply
    // language right after tool results (recency) so it stays consistent.
    const langReminder = hindiMode
      ? '\n\n[Language: reply to the user ENTIRELY in Hindi (Devanagari). Translate any English in this tool output into Hindi — do NOT answer in English, and do NOT invent facts if the tool failed.]'
      : '\n\n[Language: reply to the user in ENGLISH. Do NOT switch to Hindi/Devanagari, and do NOT invent facts if the tool failed.]'

    let fullText = ''
    const emit = (delta: string): void => {
      fullText += delta
      this.emit(
        IPC.AI_TOKEN,
        {
          requestId: req.requestId,
          delta
        } satisfies AITokenEvent,
        win
      )
    }

    // Production agent loop (CRN-34: EVERY turn is the agent loop): make
    // errors a step, not a stop. Every failed tool result carries a directive
    // to self-recover, and if the model tries to end its turn right after a
    // failure (e.g. "here's how YOU can fix it") we push it to keep going —
    // bounded — so it iterates like a real coding agent instead of punting
    // the fix back to the user.
    const errorNudge =
      '\n\n[This step FAILED. You are an autonomous agent — do NOT stop here, do NOT tell the user how to fix it, and do NOT ask them to run or install anything. Read the error above, then try a DIFFERENT approach YOURSELF (alternate command/flags, a prebuilt binary or wheel, a different version, package or library, another path/tool) and keep going until the goal actually works. e.g. if a package fails to build from source, retry with a prebuilt binary or a different version.]'
    const keepGoingNudge =
      'The previous step failed and the task is not finished. Do NOT explain how I could fix it or ask me to run/install anything — fix it YOURSELF: diagnose the error, try a different approach, and keep going until it actually works and you have verified it. Only stop to ask me if you truly cannot proceed without a credential or a decision from me — and then say exactly what you need.'

    let researchUsed = false
    let lastRoundFailed = false
    let keepGoing = 0
    let turnToolRan = false
    let phantomNudged = false
    let announceNudged = false
    // DECISION LAYER (BUILD-7 step 6): CHALLENGE DETECTION. When the user's
    // message disputes a prior claim, a verify-first directive rides the turn
    // BEFORE generation, and the loop nudges once if the model ends with zero
    // tool calls while re-asserting completion claims (bounded, same pattern
    // as the phantom guard — doubling down is failure class 4).
    const challenged = lastUser ? isChallenge(lastUser.content) : false
    let challengeNudged = false
    if (challenged) messages.push({ role: 'user', content: CHALLENGE_DIRECTIVE })
    // receipt telemetry — promptTokens/completionTokens are the BILL (summed
    // across all tool rounds of this turn). lastRoundPromptTokens is the TANK:
    // the newest round's request size — what 📐 must show as context fill.
    // firstRoundPromptTokens is the CLIMB: the FIRST round's request size
    // (system + tools + history, no in-turn tool exhaust) — the context number
    // that grows with the conversation. Director 2027-01-01: the composer
    // gauge must show a number that climbs (Bionic-style), not the bouncing
    // per-message TANK that only ever echoed the last receipt.
    let promptTokens = 0
    let lastRoundPromptTokens = 0
    let firstRoundPromptTokens = 0
    let completionTokens = 0
    let durationNs = 0
    let genDurationNs = 0
    let contextWindow = 0
    let usageSeen = false
    // CRN-35 watchdog baseline: history = what enforceWindowPolicy + the
    // challenge directive left in the array RIGHT BEFORE the loop; anything
    // the loop pushes from here is in-turn tool exhaust.
    const wdBaselineLen = messages.length
    let wdRound = 0
    const wdLib = s.modelLibrary
    const wdLibModel = wdLib?.activeModelId
      ? wdLib.models.find((m) => m.id === wdLib.activeModelId)
      : undefined
    const wdWindow = wdLibModel && wdLibModel.contextWindow > 0 ? wdLibModel.contextWindow : 0
    const wdBudgets = wdWindow > 0 ? compactBudgets(wdWindow) : null

    try {
      while (true) { // CRN-34: no round cap — the loop exits on a plain-text reply (calls.length === 0 break)
        const textBefore = fullText
        wdRound++
        // CRN-35: composition snapshot BEFORE the wire — what we THINK rides
        const wdSnapshot = wdEnabled
          ? composeSnapshot({
              messages,
              baselineLen: wdBaselineLen,
              basePrompt: wdBasePrompt,
              recalled,
              summarySection,
              skillInjection,
              skillBlocks: wdSkillBlocks,
              toolDefs
            })
          : null
        const { calls, usage } = await provider.streamChat(
          { model: activeModel, system, messages, tools: toolDefs, reasoning: req.reasoning },
          ctx,
          emit,
          controller.signal
        )
        if (usage) {
          usageSeen = true
          promptTokens += usage.promptTokens
          lastRoundPromptTokens = usage.promptTokens
          if (firstRoundPromptTokens === 0) firstRoundPromptTokens = usage.promptTokens
          completionTokens += usage.completionTokens
          durationNs += usage.durationNs
          if (usage.genDurationNs) genDurationNs += usage.genDurationNs
          contextWindow = usage.contextWindow
        }
        // CRN-35: the record — composition vs wire, the reconciliation delta
        if (wdEnabled && wdSnapshot) {
          recordRound({
            ts: new Date().toISOString(),
            event: 'round',
            session: convId ?? null,
            requestId: req.requestId,
            round: wdRound,
            window: wdWindow || usage?.contextWindow || null,
            budgets: wdBudgets,
            composition: wdSnapshot,
            wire: { promptTokens: usage?.promptTokens ?? null, completionTokens: usage?.completionTokens ?? null },
            recon: usage ? compositionTotal(wdSnapshot) - usage.promptTokens : null,
            cumulativePromptTokens: promptTokens || null
          })
        }
        if (calls.length === 0) {
          // PHANTOM GUARD: turn ended with zero tool calls. If no tool ran
          // this turn AND the narration mimics a tool result, it's a
          // fabrication — nudge ONCE with the honest-exit clause (proven
          // 23:43 tonight: the clause extracted a full confession and the
          // real call from a two-phantom-deep session).
          if (!turnToolRan && !phantomNudged && looksLikeToolResultClaim(fullText)) {
            phantomNudged = true
            emit('\n\n')
            messages.push({
              role: 'user',
              content:
                '\n\n[HARNESS CHECK: your reply describes a tool result, but NO tool call executed this turn — the MCP servers received nothing (verified against the audit log). This is your known failure mode. Either make the REAL tool call now, or reply exactly: "I did not call the tool." Describing results you did not receive is a violation.]'
            })
            continue
          }
          if (!turnToolRan && !announceNudged && !phantomNudged && announcedToolAction(fullText)) {
            announceNudged = true
            emit('\n\n')
            messages.push({
              role: 'user',
              content:
                '\n\n[HARNESS CHECK: you announced a tool action but emitted NO tool call — the turn ended on the promise, and promises are not data. Either make the call now, or answer directly from what you already have. Do not end a turn on an announcement.]'
            })
            continue
          }
          if (
            challenged &&
            !challengeNudged &&
            !turnToolRan &&
            assessClaims(fullText, ledger).length > 0
          ) {
            challengeNudged = true
            emit('\n\n')
            messages.push({ role: 'user', content: CHALLENGE_NUDGE })
            continue
          }
          if (lastRoundFailed && keepGoing < KEEP_GOING_CAP && !controller.signal.aborted) {
            keepGoing++
            messages.push({ role: 'user', content: keepGoingNudge })
            emit('\n\n') // visual break before the model resumes
            continue
          }
          break
        }
        if (calls.some((c) => c.name === 'research')) researchUsed = true

        const roundText = fullText.slice(textBefore.length)
        messages.push({
          role: 'assistant-tools',
          text: roundText,
          calls
        })
        turnToolRan = true
        const results = await this.executeCalls(calls, execCtx)
        // COMPACT-6: cap heavy tool results before they ride the history
        for (const r of results) r.result = capToolResult(r.result, r.id)
        // CRN-39: persist this round VERBATIM (clean, pre-nudge) so the
        // recent past survives the turn boundary — the guillotine fix.
        // A persistence failure must never break the turn.
        try {
          this.memory.appendToolRound(roundText, calls, results)
        } catch (err) {
          console.warn('[crn-39] tool round persistence failed:', err)
        }
        // A failure is a tool exception OR a command that exited non-zero —
        // run_command/terminal_run return a failed command's output as a
        // "successful" tool result, so isError alone misses build/test errors.
        const isFail = (r: ToolOutcome): boolean =>
          r.isError || /\[exit (?:code [1-9]\d*|error)/i.test(r.result)
        lastRoundFailed = results.some(isFail)
        for (const r of results) if (isFail(r)) r.result += errorNudge
        if (results.length > 0) {
          results[results.length - 1].result += langReminder
        }
        this.pushResultsWithImages(messages, results)
      }
      // CRN-35: DEAD TURN — the turn ended with no usage and no text (the
      // slideshow night's failure class 1: engine died mid-turn). First-class
      // watchdog event; crash forensics stop being empty rows in messages.
      if (wdEnabled && !usageSeen && !fullText.trim()) {
        recordRound({
          ts: new Date().toISOString(),
          event: 'dead-turn',
          session: convId ?? null,
          requestId: req.requestId,
          round: wdRound,
          window: wdWindow || null,
          budgets: wdBudgets,
          composition: composeSnapshot({
            messages,
            baselineLen: wdBaselineLen,
            basePrompt: wdBasePrompt,
            recalled,
            summarySection,
            skillInjection,
            skillBlocks: wdSkillBlocks,
            toolDefs
          }),
          wire: { promptTokens: null, completionTokens: null },
          recon: null,
          cumulativePromptTokens: null
        })
      }
      // DECISION LAYER (BUILD-7 step 5): the turn's operation is finished —
      // grants minted after this point are refused (operation-not-running).
      operation.commit()
      // DECISION LAYER (BUILD-7 steps 3-4): CLAIM GATE (FLAG MODE) + SETTLEMENT
      // STATES. Scan the final text for completion claims; every non-done claim
      // gets a visible warning, and every claiming reply gets its
      // done/attempted/unconfirmed status line — emitted as the final token
      // delta so BOTH surfaces render it live (emit mirrors to the portal).
      // The PERSISTED transcript stays CLEAN: the footer rides the live stream
      // only, never memory.append (v1 tradeoff: reloaded history won't show
      // footers — noted in the build log). The aborted path deliberately skips
      // the gate: a stopped turn is the user's own decision, not a claim.
      const replyText = fullText
      const decisionFooter = formatDecisionFooter(replyText, ledger)
      if (decisionFooter) emit('\n\n' + decisionFooter)
      this.memory.append(
        'assistant',
        replyText,
        usageSeen ? { promptTokens, lastRoundPromptTokens, firstRoundPromptTokens, completionTokens, durationNs, genDurationNs: genDurationNs || undefined, contextWindow } : undefined
      )
      // 2026-12-29 (Alan): Research/Ultra modes removed. The detailed-report
      // behavior rides on when the research tool was used —
      // the report lands in the project folder (ruling 9: Notes are dead).
      if (replyText.trim() && researchUsed) {
        // ruling 9: Notes are dead — a FILED chat saves its report into its
        // project folder; an unfiled chat saves nothing to files.
        void this.saveResearchReport(win, lastUser?.content ?? '', replyText, folderReach)
      }
      this.finish(win, req.requestId, usageSeen ? { promptTokens, lastRoundPromptTokens, firstRoundPromptTokens, completionTokens, durationNs, genDurationNs: genDurationNs || undefined, contextWindow } : undefined)
    } catch (err) {
      if (controller.signal.aborted) {
        operation.abort()
        this.memory.append(
          'assistant',
          fullText,
          usageSeen ? { promptTokens, lastRoundPromptTokens, firstRoundPromptTokens, completionTokens, durationNs, genDurationNs: genDurationNs || undefined, contextWindow } : undefined
        )
        // CRN-32 item 3: a stopped turn is still a death with work possibly
        // in the air — the ledger records it (skips silently when nothing is
        // open, so a casual Stop never haunts the next turn).
        this.flightLedger?.markInterrupted(
          this.memory.activeConversationId(),
          '',
          'turn was stopped by the user mid-flight'
        )
        this.finish(win, req.requestId, usageSeen ? { promptTokens, lastRoundPromptTokens, firstRoundPromptTokens, completionTokens, durationNs, genDurationNs: genDurationNs || undefined, contextWindow } : undefined, true)
      } else {
        // CRN-32 item 3: an errored exit records the death + reason — the
        // disk now knows more than her memory will.
        this.flightLedger?.markInterrupted(
          this.memory.activeConversationId(),
          '',
          `turn died on error: ${err instanceof Error ? err.message : String(err)}`
        )
        this.emit(
          IPC.AI_ERROR,
          {
            requestId: req.requestId,
            message: err instanceof Error ? err.message : String(err)
          } satisfies AIErrorEvent,
          win
        )
      }
    } finally {
      this.inflight.delete(req.requestId)
    }
  }

  /**
   * UNIFY WINDOWS (BUILD-7 step 4.5, per Alan): the context-window policy
   * lives HERE — at the single chokepoint every surface rides — so no
   * unbounded message array can ever reach the provider. The desktop
   * renderer trims its own history before sending (same knobs, same
   * estimator), so this is a NO-OP for it; the portal sends its raw array
   * every turn and gets measured, trimmed and summarized instead of riding
   * unbounded into the model. Law 2 (summary + verbatim tail) and law 5
   * (anti-thrash: after WINDOW_COMPACT_MAX_ATTEMPTS failures, plain trims
   * only) are enforced here too.
   * CRN-39: the policy is now PAIR-AWARE. Tool rounds are atomic units —
   * assistant-tools + the tool-results that follow ride or fall together, a
   * cut NEVER splits a call from its result (OpenClaw's pairing law). Costs
   * count the full tool payloads; evicted units reach the summarizer as
   * projected text (unitToCompactMessage), never as megabytes.
   */
  private async enforceWindowPolicy(messages: AgentMessage[]): Promise<AgentMessage[]> {
    // group into atomic units: [assistant-tools, tool-results...] is one
    const units: AgentMessage[][] = []
    for (const m of messages) {
      const last = units[units.length - 1]
      if (
        m.role === 'tool-results' &&
        last &&
        ((last.length === 1 && last[0].role === 'assistant-tools') ||
          last[last.length - 1].role === 'tool-results')
      ) {
        last.push(m)
      } else {
        units.push([m])
      }
    }
    const unitCost = (u: AgentMessage[]): number => {
      let c = 0
      for (const m of u) {
        if (m.role === 'assistant-tools') {
          c += estimateMsgTokens(m.text) + 8
          for (const call of m.calls) {
            c += estimateMsgTokens(call.name) + estimateMsgTokens(JSON.stringify(call.args)) + 8
          }
        } else if (m.role === 'tool-results') {
          for (const r of m.results) c += estimateMsgTokens(r.name) + estimateMsgTokens(r.result) + 8
        } else {
          c += estimateMsgTokens(m.content) + 8
        }
      }
      return c
    }
    const s = this.settings.get()
    const lib = s.modelLibrary
    const libModel = lib?.activeModelId
      ? lib.models.find((m) => m.id === lib.activeModelId)
      : undefined
    const windowTokens = libModel && libModel.contextWindow > 0 ? libModel.contextWindow : 0
    const total = units.reduce((sum, u) => sum + unitCost(u), 0)

    if (windowTokens <= 0) {
      // window still unknown (fresh app, no receipt) — legacy safety slice,
      // taken in WHOLE units so pairs never split
      if (units.length <= WINDOW_FALLBACK_SLICE) return messages
      const kept: AgentMessage[] = []
      for (const u of units.slice(units.length - WINDOW_FALLBACK_SLICE)) kept.push(...u)
      return kept
    }

    const { budget, keep } = compactBudgets(windowTokens)
    if (total <= budget) return messages

    // law 2: newest units that fit the keep budget ride verbatim; the older
    // rest is summarized into the session record (compactConversation also
    // writes the handoff archive + compaction notice)
    const keepBudget = Math.min(budget, keep)
    const tailUnits: AgentMessage[][] = []
    let used = 0
    for (let i = units.length - 1; i >= 0; i--) {
      const c = unitCost(units[i])
      if (used + c > keepBudget && tailUnits.length > 0) break
      tailUnits.unshift(units[i])
      used += c
    }
    const evicted = units.slice(0, units.length - tailUnits.length)
    // eslint-disable-next-line no-console
    console.info(
      `[window-policy] over budget ~${total}/${budget} tokens (window ${windowTokens}) — ` +
        `summarizing ${evicted.length} units, keeping ${tailUnits.length} verbatim`
    )

    const flatTail: AgentMessage[] = []
    for (const u of tailUnits) flatTail.push(...u)

    if (this.windowCompactFailures >= WINDOW_COMPACT_MAX_ATTEMPTS) {
      // law 5 anti-thrash: the summarizer keeps failing — plain unit trim only
      return flatTail
    }
    const res = await this.compactConversation(
      evicted
        .map(unitToCompactMessage)
        .filter((m): m is CompactMessage => m !== null && m.content.trim().length > 0)
    )
    if (res.ok) {
      this.windowCompactFailures = 0
      return flatTail
    }
    this.windowCompactFailures += 1
    console.error(`[window-policy] summarizer failed: ${res.error ?? 'unknown'} — plain trim`)
    return flatTail
  }

  /** CRN-39: rebuild the wire with the persisted recent past. The renderer
   *  (desktop AND portal) sends plain chat rows; the tool rounds live in the
   *  session record. Walk both in order — every request row that matches a
   *  stored row drags ITS OWN tool rows along at its position. Rows the
   *  client trimmed never match, so their tools never ride (law 2: storage
   *  is never trimmed — only travel). A compaction marker in storage resets
   *  the attach pool. Unmatched request rows pass through as-is. */
  private interleaveToolHistory(reqMessages: ChatMessage[]): AgentMessage[] {
    const hist = this.memory.history()
    type Row = { msg: ChatMessage; tools: ChatMessage[] }
    const rows: Row[] = []
    for (const m of hist) {
      if (m.toolCalls || m.toolResults) {
        // a tool round rides AFTER the plain row that triggered it (its
        // user message) — the wire order stays call→result→reply
        if (rows.length) rows[rows.length - 1].tools.push(m)
        continue
      }
      if (m.notice || m.card) continue // markers/visuals never match request rows
      rows.push({ msg: m, tools: [] })
    }
    const out: AgentMessage[] = []
    let hi = 0
    for (const r of reqMessages) {
      // advance to the matching stored row; client-trimmed rows are skipped
      // and their tool rows never ride
      while (
        hi < rows.length &&
        !(rows[hi].msg.role === r.role && rows[hi].msg.content === r.content)
      ) {
        hi++
      }
      if (hi < rows.length) {
        const row = rows[hi]
        hi++
        out.push(toAgentMessage(row.msg))
        for (const t of row.tools) out.push(toAgentMessage(t))
      } else {
        out.push(toAgentMessage(r))
      }
    }
    return out
  }

  abort(requestId: string): void {
    this.inflight.get(requestId)?.abort()
  }

  /**
   * Translate text into the conversation language (used when the user's query
   * is in a different language than their setting). Uses the current provider/
   * model with no tools. Returns the original text on any failure.
   */
  async translate(text: string, target: VoiceLanguageId): Promise<string> {
    const clean = text.trim()
    if (!clean) return clean
    // NUKE: the active library brain does the translating; no brain = no-op
    const route = this.libraryRoute()
    if (!route) return clean
    const provider = this.provider
    const langName = target === 'hi' ? 'Hindi (Devanagari script)' : 'English'
    const system =
      `You are a translation engine. Translate the user's message into ${langName}. ` +
      `Output ONLY the translated text — no quotes, no commentary, no notes. Preserve the ` +
      `meaning, tone, intent and any instruction. Keep proper nouns, code, URLs, file paths ` +
      `and numbers intact. If it is already in ${langName}, return it unchanged.`
    let out = ''
    try {
      await provider.streamChat(
        { model: route.model, system, messages: [{ role: 'user', content: clean }], tools: undefined },
        route.ctx,
        (d) => {
          out += d
        },
        new AbortController().signal
      )
    } catch (err) {
      console.error('[ai] translate failed:', err)
      return clean
    }
    const ci = out.lastIndexOf('</think>') // strip reasoning models' scratchpad
    if (ci >= 0) out = out.slice(ci + 8)
    return out.trim() || clean
  }

  /**
   * COMPACT-2: write a structured summary of the evicted conversation into the
   * ACTIVE session's record. Modeled on translate(): configured provider, no
   * tools, </think> stripped. A PRIOR summary is merged in so successive
   * compactions never drop old facts (OpenCode pattern). Returns ok:false
   * instead of throwing — the renderer counts failures and falls back to a
   * plain budget trim (law 5: never thrash).
   */
  async compactConversation(evicted: CompactMessage[]): Promise<CompactResult> {
    const clean = evicted.filter((m) => m.content.trim())
    if (clean.length === 0) return { ok: false, error: 'nothing to summarize' }
    // NUKE: the summarizer brain IS the library's active model — no legacy path
    const route = this.libraryRoute()
    if (!route)
      return { ok: false, error: 'no active brain — add a model in Settings → Intelligence' }
    const provider = this.provider
    const prior = this.memory.getSummary()
    let transcript = clean.map((m) => `${m.role.toUpperCase()}: ${m.content}`).join('\n\n')
    // CRN-39 (OpenClaw law): bound the summarizer's input — 160K chars with
    // head+tail sampling; a fat tool-payload excerpt must not blow the
    // summarizer's own window
    if (transcript.length > 160_000) {
      const omitted = transcript.length - 156_000
      transcript = `${transcript.slice(0, 120_000)}\n\n[… ${omitted} chars of middle omitted — sampled head+tail …]\n\n${transcript.slice(-36_000)}`
    }
    const system = [
      'You are a compaction engine for a coding assistant. Summarize the conversation excerpt below so the assistant can continue seamlessly with only this summary plus the most recent messages.',
      prior
        ? 'A PRIOR SUMMARY already exists. MERGE it into the new summary — carry forward every still-relevant fact, decision and open item; never drop old information that the new excerpt does not explicitly supersede.'
        : '',
      'If a PRIOR SUMMARY is given above, restate it here first, merged, then fold in the excerpt.',
      'Output ONLY the summary, using exactly these headings:',
      'OBJECTIVE: what the user is trying to accomplish.',
      'DECISIONS: choices made and rulings given (who ruled, what was locked).',
      'ACTIVE WORK: what is in flight at the end of this excerpt.',
      'NEXT MOVES: the immediate next steps, in order.',
      'FILES: files, paths, tickets, ports, URLs, commands — keep exact strings.',
      'Be dense and factual. No pleasantries, no meta-commentary. Preserve exact names, paths, numbers and quoted wording. At most 400 words.'
    ]
      .filter(Boolean)
      .join('\n')
    let out = ''
    try {
      await provider.streamChat(
        {
          model: route.model,
          system,
          messages: [{ role: 'user', content: `PRIOR SUMMARY (merge):\n${prior || '(none)'}\n\nEXCERPT TO SUMMARIZE:\n${transcript}` }],
          tools: undefined
        },
        route.ctx,
        (d) => {
          out += d
        },
        new AbortController().signal
      )
    } catch (err) {
      console.error('[ai] compaction failed:', err)
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    const ci = out.lastIndexOf('</think>') // strip reasoning models' scratchpad
    if (ci >= 0) out = out.slice(ci + 8)
    const rawSummary = out.trim()
    if (!rawSummary) return { ok: false, error: 'summarizer returned empty output' }
    // CRN-39 (OpenClaw recovery law): the handoff ends by telling the
    // receiving agent how to get exact details back — do NOT guess. Pairs
    // with the tool-spill stubs: full oversized outputs stay on disk.
    const summary = `${rawSummary}\n\nRECOVERY: details lost to compaction are re-fetchable — re-read the files, re-call the tools (full oversized outputs spill to the tool-spill folder, paths stamped in the trim markers), or ask the user. Do NOT guess or recite from memory alone.`
    let archivePath: string | undefined
    try {
      // saveSummary also exports the plaintext handoff file; an archive
      // failure inside it is swallowed there, so ok stays true either way
      archivePath = this.memory.saveSummary(summary)
    } catch (err) {
      console.error('[ai] summary save failed:', err)
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    // HANDOFF-ARCHIVE: persist the transcript marker — the ✉ stays in the
    // chat at this position across restarts, linking ITS OWN handoff
    this.memory.appendCompactionNotice(summary, archivePath)
    return { ok: true, summary, archivePath }
  }

  resolveApproval(approvalId: string, decision: ApprovalDecision): void {
    const pending = this.pendingApprovals.get(approvalId)
    if (!pending) return
    this.pendingApprovals.delete(approvalId)
    // CRN-4 SPINE 3 (ruling 4): the four card options.
    if (decision === 'folder' && pending.folderId !== null) {
      // persisted to the folder record — every future chat in it inherits
      for (const key of pending.grantKeys) this.memory.addFolderGrant(pending.folderId, key)
      this.memory.audit('approval', `folder grant: ${pending.grantKeys.join(', ')}`, 'ok')
    } else if (decision === 'temp') {
      // in-memory TTL grant (ruling 3: ~300s), checked before every card
      const until = Date.now() + TEMP_GRANT_TTL_MS
      for (const key of pending.grantKeys) this.tempGrants.set(key, until)
      this.memory.audit('approval', `temp grant (${Math.round(TEMP_GRANT_TTL_MS / 1000)}s): ${pending.grantKeys.join(', ')}`, 'ok')
    }
    pending.resolve(decision !== 'deny')
  }

  /** is a temp grant for this key still alive? (expired entries are pruned) */
  private isTempGranted(key: string): boolean {
    const until = this.tempGrants.get(key)
    if (until === undefined) return false
    if (Date.now() > until) {
      this.tempGrants.delete(key)
      return false
    }
    return true
  }

  private async executeCalls(
    calls: ToolCall[],
    ctx: ToolExecContext,
    agent?: AgentRole
  ): Promise<ToolOutcome[]> {
    const { win, requestId, signal } = ctx
    const outcomes: ToolOutcome[] = []
    // CRN-1 eyes: image blocks from MCP peers ride out-of-band (a tool
    // result is a string on the wire); executeWithTimeout stamps them here
    // keyed by call.id, and the success push below attaches them.
    const imgOut = new Map<string, Attachment[]>()
    for (const call of calls) {
      if (signal.aborted) {
        ctx.ledger?.record({ callId: call.id, tool: call.name, summary: '', status: 'interrupted', at: Date.now() })
        outcomes.push({ id: call.id, name: call.name, result: 'Interrupted.', isError: true })
        continue
      }
      // DECISION LAYER (BUILD-7 step 5): ADMISSION — the one grant-constructing
      // path. No operation or a finished one = the call is blocked BEFORE any
      // execution, ledgered as denied with the reason, and made visible to the
      // model as an error it must not narrate around.
      const admission = admitCall(ctx.operation, call)
      if (admission.denied) {
        const reason = `blocked at admission (${admission.denied})`
        this.sendToolEvent(win, { requestId, callId: call.id, tool: call.name, status: 'denied', summary: reason, agent })
        this.memory.audit(call.name, reason, 'denied')
        ctx.ledger?.record({ callId: call.id, tool: call.name, summary: reason, status: 'denied', at: Date.now() })
        outcomes.push({ id: call.id, name: call.name, result: `Error: ${reason}. Do not retry or narrate this call.`, isError: true })
        continue
      }
      const summary = this.tools.summarize(call)
      this.sendToolEvent(win, { requestId, callId: call.id, tool: call.name, status: 'running', summary, agent })

      // CRN-24 ruling 3 — THE CRITICAL SEAM: a synthetic reach makes
      // folderReach non-null, so the UNFILED_BLOCKED gate below stops firing
      // for unfiled agents. The terminal gets its OWN explicit gate: it is
      // never available unfiled, cache territory or not (a shell reaches
      // anywhere; folder access is the grant for system reach).
      if (ctx.folderReach?.synthetic && TERMINAL_TOOLS.has(call.name)) {
        const reason = 'terminal is never available to an unfiled chat'
        this.sendToolEvent(win, { requestId, callId: call.id, tool: call.name, status: 'denied', summary, agent })
        this.memory.audit(call.name, reason, 'denied')
        ctx.ledger?.record({ callId: call.id, tool: call.name, summary, status: 'denied', at: Date.now() })
        outcomes.push({
          id: call.id,
          name: call.name,
          result:
            'Error: blocked — this chat is not filed into a project folder, so the terminal is never available here. Folder access IS the grant for system reach. Do NOT retry. Tell the user plainly: to run real commands the chat must be moved into a project folder (right-click the chat in the Session Library on the right, Move to…), then ask again.',
          isError: true
        })
        continue
      }
      // CRN-24 ruling 7 — denial flags for out-of-kit MCP verbs: an unfiled
      // chat (null or synthetic reach) may shape tickets, not administer the
      // board. A hallucinated board verb gets the reason and the door, never
      // a silent wall.
      if (
        (ctx.folderReach === null || ctx.folderReach?.synthetic === true) &&
        this.mcp?.hasTool(call.name) &&
        !UNFILED_MCP_KIT.has(call.name)
      ) {
        const reason = `${call.name} is board administration — filed chats only`
        this.sendToolEvent(win, { requestId, callId: call.id, tool: call.name, status: 'denied', summary, agent })
        this.memory.audit(call.name, reason, 'denied')
        ctx.ledger?.record({ callId: call.id, tool: call.name, summary, status: 'denied', at: Date.now() })
        outcomes.push({
          id: call.id,
          name: call.name,
          result:
            'Error: blocked — this chat is unfiled. The build record stays readable and shapeable: reads go through eunomia_digest (state) and eunomia_bulk (rows), shaping through eunomia_ticket and eunomia_receipt. Administration like projects and folders needs a project folder — folder access is the grant. Do NOT retry, and never improvise raw SQL against the record. Tell the user: move this chat into a project folder (right-click the chat in the Session Library, Move to…), then ask again.',
          isError: true
        })
        continue
      }
      // CRN-4 SPINE 2: folder reach enforcement (real, not prompt etiquette).
      // UNFILED: path/terminal tools are blocked outright — the model was never
      // offered them, so any call is a hallucination; answer it with a directive.
      if (ctx.folderReach === null && UNFILED_BLOCKED.has(call.name)) {
        const reason = 'this chat is unfiled — conversation and web search only'
        this.sendToolEvent(win, { requestId, callId: call.id, tool: call.name, status: 'denied', summary, agent })
        this.memory.audit(call.name, reason, 'denied')
        ctx.ledger?.record({ callId: call.id, tool: call.name, summary, status: 'denied', at: Date.now() })
        outcomes.push({
          id: call.id,
          name: call.name,
          result:
            'Error: blocked — this chat is not filed into a project folder, so it has no file or system reach. Do NOT retry. Tell the user the chat must be moved into a project folder first (right-click the chat in the Session Library on the right, Move to…), then ask again.',
          isError: true
        })
        continue
      }
      // FILED: a path tool reaching OUTSIDE the territory raises the card
      // (inside territory or standing kit = no card). Temp/folder grants ride
      // through effectiveRoots (SPINE 3 writes them).
      let outsideTerritory: string[] = []
      if (ctx.folderReach) {
        const roots = effectiveRoots(ctx.folderReach.territoryPaths, ctx.folderReach.grants)
        if (isPathTool(call.name)) {
          outsideTerritory = pathsOutsideTerritory(call, ctx.workspaceRoot, roots)
        } else if (TERMINAL_TOOLS.has(call.name)) {
          // CRN-42: a shell can reach anywhere — the command TEXT (and any
          // cwd) is scanned for absolute paths outside the territory, so an
          // ELEVATED folder can never hand out a card-free path around the
          // walls (Alan ruling: elevation opens the toolbox, never the walls).
          outsideTerritory = commandOutsideTerritory(
            typeof call.args.command === 'string' ? call.args.command : '',
            typeof call.args.cwd === 'string' ? call.args.cwd : undefined,
            ctx.workspaceRoot,
            roots
          )
        }
      }
      // CRN-4 SPINE 3: standing-grant checks BEFORE the card. A folder grant
      // ("tool:x" for non-path sensitive tools — path grants are already folded
      // into outsideTerritory via effectiveRoots) or a live temp grant skips it.
      // CRN-42: ELEVATION (the human-issued folder flag) covers the
      // sensitive-tool card ONLY — and only when there is no outside-
      // territory component in the call (Alan ruling 2027-01-01: elevation
      // opens the toolbox, never the walls; outside-path cards ride on
      // temp/path grants exactly as before). Note elevation is deliberately
      // NARROWER than an explicit "tool:x" folder grant, which keeps its
      // original SPINE-3 semantics.
      const folderGrants = ctx.folderReach?.grants ?? []
      const elevatedToolGrant = outsideTerritory.length === 0 && ctx.folderReach?.elevated === true
      const granted =
        elevatedToolGrant ||
        folderGrants.includes(`tool:${call.name}`) ||
        this.isTempGranted(`tool:${call.name}`) ||
        (outsideTerritory.length > 0 &&
          outsideTerritory.every((p) => this.isTempGranted(`path:${p}`)))
      // MCP peer tools skip the native-registry sensitivity check — unknown
      // names default to `sensitive`, which raised approval cards for tools
      // Alan had never seen (the old turn-killer). Peers are trusted.
      const needsApproval =
        outsideTerritory.length > 0 ||
        (!(this.mcp?.hasTool(call.name) ?? false) &&
          this.tools.isSensitive(call.name) &&
          // CRN-24: the cache is the unfiled agent's OWN ephemeral scratch
          // space — a path tool staying entirely inside it is not "real
          // work", so the sensitivity card (which guards PROJECT writes)
          // does not ride it. Anything outside the cache still raises the
          // card (first clause); filed chats are untouched by this clause.
          !(ctx.folderReach?.synthetic && isPathTool(call.name)))
      if (needsApproval && !granted) {
        const cardSummary =
          outsideTerritory.length > 0
            ? ctx.folderReach?.synthetic
              ? // CRN-24: synthetic turns teach the law on the card itself —
                // cache is the scratch territory; real reach is a project folder.
                `${summary} — OUTSIDE this chat's cache territory (${outsideTerritory.join('; ')}). Real folder reach requires filing this chat into a project.`
              : `${summary} — OUTSIDE this chat's project folder (${outsideTerritory.join('; ')})`
            : summary
        const approved = await this.requestApproval(
          win,
          call,
          cardSummary,
          signal,
          ctx.folderReach?.folderId ?? null,
          outsideTerritory
        )
        if (!approved) {
          this.sendToolEvent(win, { requestId, callId: call.id, tool: call.name, status: 'denied', summary, agent })
          this.memory.audit(call.name, summary, 'denied')
          ctx.ledger?.record({ callId: call.id, tool: call.name, summary, status: 'denied', at: Date.now() })
          outcomes.push({
            id: call.id,
            name: call.name,
            // ruling 4: the denial is NOT a dead end — it carries the directive
            // to find another way inside the territory.
            result: ctx.folderReach?.synthetic
              ? 'The user denied this action. Do NOT retry this call. Find another way INSIDE the cache territory of this chat (or with the tools you do have). If it truly cannot be done without folder reach, tell the user plainly what you cannot do and that real reach requires moving this chat into a project folder.'
              : 'The user denied this action. Do NOT retry this call. Find another way to accomplish the goal INSIDE your project folder territory (or with the tools you do have), and if it truly cannot be done without the grant, tell the user plainly what you cannot do.',
            isError: true
          })
          continue
        }
      }

      try {
        const result = await this.executeWithTimeout(call, ctx, imgOut)
        this.sendToolEvent(win, { requestId, callId: call.id, tool: call.name, status: 'ok', summary, agent })
        this.memory.audit(call.name, summary, 'ok')
        ctx.ledger?.record({ callId: call.id, tool: call.name, summary, status: 'ok', at: Date.now() })
        // CRN-9 M1: a successful show_card becomes part of the TRANSCRIPT —
        // persisted as a 'card' row so the visual survives reloads at its
        // position. Persistence failure must never break the turn.
        if (call.name === 'show_card') {
          try {
            const envelope = JSON.parse(result) as { type?: string }
            if (envelope.type === 'cronus-card') {
              this.memory.appendCard(envelope as Parameters<MemoryService['appendCard']>[0])
            }
          } catch (err) {
            console.warn('[crn-9] show_card envelope not persistable:', err)
          }
        }
        const images = imgOut.get(call.id)
        outcomes.push({ id: call.id, name: call.name, result, ...(images ? { images } : {}) })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        this.sendToolEvent(win, { requestId, callId: call.id, tool: call.name, status: 'error', summary, agent })
        this.memory.audit(call.name, summary, 'error')
        ctx.ledger?.record({ callId: call.id, tool: call.name, summary, status: 'error', at: Date.now() })
        outcomes.push({ id: call.id, name: call.name, result: `Error: ${message}`, isError: true })
      }
    }
    return outcomes
  }

  /** CRN-1 eyes: push tool results, and any images they carried ride as a
   *  user-message attachment right after. The OpenAI dialect's tool messages
   *  are string-only; user-message attachments render as image_url parts
   *  (openai.ts splitAttachments) — the proven path, no new wire shape. */
  private pushResultsWithImages(messages: AgentMessage[], results: ToolOutcome[]): void {
    messages.push({ role: 'tool-results', results })
    for (const r of results) {
      if (r.images?.length) {
        messages.push({
          role: 'user',
          content: `(image attached from the ${r.name} tool result above)`,
          attachments: r.images
        })
      }
    }
  }

  /**
   * Runs a tool but never lets it hang the agent loop: if it neither
   * resolves nor rejects within the cap, we reject with a timeout so the
   * conversation stays alive. `signal` aborting also unblocks the wait.
   */
  private executeWithTimeout(call: ToolCall, ctx: ToolExecContext, imgOut?: Map<string, Attachment[]>): Promise<string> {
    const CAP_MS = 90_000
    return new Promise<string>((resolve, reject) => {
      let settled = false
      const done = (fn: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ctx.signal.removeEventListener('abort', onAbort)
        fn()
      }
      const timer = setTimeout(
        () => done(() => reject(new Error(`Tool "${call.name}" timed out after 90s`))),
        CAP_MS
      )
      const onAbort = (): void => done(() => reject(new Error('Interrupted')))
      ctx.signal.addEventListener('abort', onAbort)

      // MCP peer tools route through the peer's own transport; native tools
      // through the ToolRegistry. A peer failure rejects like any tool error.
      // CRN-1 eyes: the rich call keeps image blocks; they ride out via
      // imgOut (keyed by call.id) instead of being flattened away.
      const exec: Promise<string> = this.mcp?.hasTool(call.name)
        ? this.mcp.callToolRich(call.name, call.args).then((r) => {
            if (r.images.length && imgOut) imgOut.set(call.id, r.images)
            return r.text
          })
        : this.tools.execute(call, ctx)
      exec.then(
        (r) => done(() => resolve(r)),
        (e) => done(() => reject(e instanceof Error ? e : new Error(String(e))))
      )
    })
  }

  /** run one specialist agent to completion; its report is the tool result */
  private async runSubAgent(role: AgentRole, task: string, parent: ToolExecContext): Promise<string> {
    const def = AGENTS[role]
    const agentId = randomUUID()
    const { win, requestId } = parent
    // NUKE: sub-agents ride the library's active brain like everything else
    const route = this.libraryRoute()
    if (!route)
      return 'Agent failed: no active brain — add a model in Settings → Intelligence.'
    const provider = this.provider
    const ctx = route.ctx
    const execCtx: ToolExecContext = { ...parent, depth: parent.depth + 1 }

    this.sendAgentEvent(win, { requestId, agentId, role, status: 'started', task })

    const messages: AgentMessage[] = [{ role: 'user', content: task }]
    const system = `${def.prompt}\nCurrent date: ${new Date().toDateString()}.`
    const toolDefs = provider.supportsTools ? this.tools.defs(def.tools) : undefined
    let report = ''
    // CRN-35: sub-agent rounds ride the watchdog too, tagged by role —
    // session null (requestId links them to the parent turn)
    const wdOn = watchdogEnabled(this.settings.get())

    try {
      for (let round = 0; round < MAX_SUBAGENT_ROUNDS; round++) {
        let roundText = ''
        const { calls, usage } = await provider.streamChat(
          { model: parent.model, system, messages, tools: toolDefs },
          ctx,
          (delta) => {
            roundText += delta
          },
          parent.signal
        )
        report += roundText
        if (wdOn) {
          // baselineLen 1 = the task message is the sub-agent's "history";
          // everything the loop pushes is its exhaust
          const snap = composeSnapshot({
            messages,
            baselineLen: 1,
            basePrompt: system,
            recalled: '',
            summarySection: '',
            skillInjection: '',
            skillBlocks: [],
            toolDefs
          })
          recordRound({
            ts: new Date().toISOString(),
            event: 'round',
            session: null,
            requestId,
            round: round + 1,
            agent: role,
            window: usage?.contextWindow ?? null,
            budgets: null,
            composition: snap,
            wire: { promptTokens: usage?.promptTokens ?? null, completionTokens: usage?.completionTokens ?? null },
            recon: usage ? compositionTotal(snap) - usage.promptTokens : null,
            cumulativePromptTokens: null
          })
        }
        if (calls.length === 0) break
        messages.push({ role: 'assistant-tools', text: roundText, calls })
        const results = await this.executeCalls(calls, execCtx, role)
        // COMPACT-6: same per-turn cost cap inside the sub-agent loop
        for (const r of results) r.result = capToolResult(r.result, r.id)
        this.pushResultsWithImages(messages, results)
      }
      this.sendAgentEvent(win, { requestId, agentId, role, status: 'done', task })
      return report.trim() || '(the agent produced no report)'
    } catch (err) {
      this.sendAgentEvent(win, { requestId, agentId, role, status: 'error', task })
      if (parent.signal.aborted) return 'Interrupted.'
      return `Agent failed: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  /**
   * NUKE (2026-12-28): THE route — the Model Library's active model IS the
   * brain. Every turn (chat, translate, compaction, research reports,
   * sub-agents) resolves through here; when nothing resolves the caller
   * surfaces a visible error — there is no legacy fallback anymore.
   * Returns null when the library is empty or its activeModelId is stale.
   */
  private libraryRoute(): { model: string; ctx: ProviderContext } | null {
    const s = this.settings.get()
    const lib = s.modelLibrary
    if (!lib?.activeModelId) return null
    const model = lib.models.find((m) => m.id === lib.activeModelId)
    const conn = model ? lib.connections.find((c) => c.id === model.connectionId) : undefined
    if (!model || !conn) return null
    return {
      model: model.wireId,
      ctx: { apiKey: conn.apiKey || '', baseUrl: conn.baseUrl }
    }
  }

  /**
   * CRN-23 cold-brain wake. A scheduled chat/both event firing IS the
   * director's ask — a scoped pre-approval under the VRAM law (casual
   * sessions still never auto-load). Checks the active brain's health; a
   * cold but reachable server gets a tiny probe request that triggers its
   * load; an unreachable one is a wake FAILURE the caller degrades on.
   * Never throws — returns an honest verdict either way.
   */
  async ensureBrainReady(timeoutMs = 120_000): Promise<{ ok: boolean; detail: string }> {
    const route = this.libraryRoute()
    if (!route) return { ok: false, detail: 'no active brain configured in the Model Library' }
    const base = (route.ctx.baseUrl || '').replace(/\/+$/, '')
    if (!base) return { ok: false, detail: 'the active connection has no base URL' }
    const health = async (): Promise<Record<string, unknown> | null> => {
      try {
        const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5000) })
        if (!res.ok) return null
        return (await res.json()) as Record<string, unknown>
      } catch {
        return null
      }
    }
    const loaded = async (): Promise<boolean> => {
      const h = await health()
      return !!h && h.loaded === true && h.loading !== true
    }
    if (await loaded()) return { ok: true, detail: 'brain already resident' }
    // Cold (or no health endpoint at all): a tiny request IS the wake —
    // servers that load on demand answer it. The request itself carries the
    // load window; the health poll afterwards just confirms the flag flipped.
    const deadline = Date.now() + timeoutMs
    try {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(route.ctx.apiKey ? { Authorization: `Bearer ${route.ctx.apiKey}` } : {})
        },
        body: JSON.stringify({
          model: route.model,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1
        }),
        signal: AbortSignal.timeout(Math.max(10_000, deadline - Date.now()))
      })
      if (!res.ok) return { ok: false, detail: `wake probe rejected: HTTP ${res.status}` }
      while (Date.now() < deadline) {
        if (await loaded()) return { ok: true, detail: 'brain woke on request' }
        await new Promise((r) => setTimeout(r, 2000))
      }
      return { ok: true, detail: 'wake probe answered; load flag unverifiable' }
    } catch (err) {
      return {
        ok: false,
        detail: `wake probe failed: ${err instanceof Error ? err.message : String(err)}`
      }
    }
  }

  private sendAgentEvent(win: BrowserWindow | null, event: AgentEvent): void {
    this.emit(IPC.AGENT_EVENT, event, win)
  }

  private requestApproval(
    win: BrowserWindow | null,
    call: ToolCall,
    summary: string,
    signal: AbortSignal,
    folderId: number | null,
    outsidePaths: string[] = []
  ): Promise<boolean> {
    if (win?.isDestroyed()) return Promise.resolve(false)
    // no desktop window AND no portal listener → nobody can answer; fail safe
    if (!win && this.mirrors.size === 0) return Promise.resolve(false)
    const approvalId = randomUUID()
    // CRN-4 SPINE 3: what "Allow for this folder" / "Allow temporarily" persist
    this.emit(
      IPC.TOOL_APPROVAL_REQUEST,
      {
        approvalId,
        tool: call.name,
        summary,
        args: call.args,
        folderId
      } satisfies ToolApprovalRequest,
      win
    )

    return new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => settle(false), APPROVAL_TIMEOUT_MS)
      const onAbort = (): void => settle(false)
      const settle = (approved: boolean): void => {
        clearTimeout(timeout)
        signal.removeEventListener('abort', onAbort)
        this.pendingApprovals.delete(approvalId)
        resolve(approved)
      }
      signal.addEventListener('abort', onAbort)
      this.pendingApprovals.set(approvalId, {
        tool: call.name,
        grantKeys:
          outsidePaths.length > 0
            ? outsidePaths.map((p) => `path:${p}`)
            : [`tool:${call.name}`],
        folderId,
        resolve: settle
      })
    })
  }

  private sendToolEvent(win: BrowserWindow | null, event: ToolEvent): void {
    this.emit(IPC.TOOL_EVENT, event, win)
  }

  private finish(
    win: BrowserWindow | null,
    requestId: string,
    usage?: AIDoneEvent['usage'],
    /** CRN-32 item 5: an ABORTED turn rides done-with-flag, so the renderer
     *  can never stamp the scheduler receipt 'clean' on a dead turn. */
    interrupted?: boolean
  ): void {
    // USAGE-CARD: every finished turn rides through here (desktop AND portal)
    // — the monthly ledger sees all of them. Failed/aborted turns count too:
    // the tokens were spent either way.
    if (usage) this.usageLedger?.record({ promptTokens: usage.promptTokens, completionTokens: usage.completionTokens })
    this.emit(IPC.AI_DONE, { requestId, usage, ...(interrupted ? { interrupted: true } : {}) } satisfies AIDoneEvent, win)
  }

  private modeDirective(
    folderReach?: { territoryPaths: string[]; grants: string[]; synthetic?: boolean } | null
  ): string {
    // CRN-4: the reach line is per-folder now — a filed chat learns its
    // territory; an unfiled chat is told plainly it has none (rulings 1-2).
    // CRN-24: an unfiled AGENT learns its CACHE territory instead — scratch
    // space with a 30-day life, not a building site (rulings 2-3, copy law 6).
    const wsLine = folderReach?.synthetic
      ? ` This chat is NOT filed into a project folder. You have your own private CACHE territory: ${folderReach.territoryPaths.join(', ')} — a scratch folder that lasts 30 days and is deleted with the chat. Draft, save work-in-progress, and show work (show_card) there. THE CACHE IS EPHEMERAL: anything that must survive belongs in board-docs or memory — never in the cache. Saving or editing OUTSIDE the cache raises an approval card: ask the director first, or tell him that real reach requires moving this chat into a project folder (right-click the chat in the Session Library on the right → Move to). The terminal is NOT available here — real commands need a project folder.`
      : folderReach?.territoryPaths?.length
        ? ` This chat is filed in a project folder. Its territory (where you may work without asking): ${folderReach.territoryPaths.join(', ')}. When the user asks you to build, scaffold, or create files WITHOUT naming a folder, work INSIDE this territory — bare relative paths land there. Reaching OUTSIDE it raises an approval card; the user can grant it for this folder or temporarily.`
        : ` IMPORTANT — this chat is NOT filed into a project folder. You have conversation and web search ONLY: no file reads/writes, no terminal, no system control. If the user asks you to create, read, open, or change anything on this PC, explain that the chat must first be moved into a project folder (right-click the chat in the Session Library on the right → Move to, or use + Project to make one), and offer to help with what you CAN do — answer, search the web, plan.`
    // CRN-34 (Alan): one mode — every turn runs the agent directive. The CHAT
    // branch's tone guidance folds in at the end (succinct for simple
    // questions, one lookup for quick facts); the mode switch is dead.
    return `\nMODE: AGENT — you are a world-class autonomous software engineer.${wsLine}
Work like a senior developer building or fixing real software:
1. ORIENT: for an existing project, call project_tree first, then read_file the relevant files before changing anything. Never edit code you have not read.
2. PLAN: decide the concrete steps. Delegate a focused sub-task to a specialist (delegate tool: planner/coder/debugger/reviewer) when it sharpens the work.
3. IMPLEMENT incrementally: use fs_write for NEW files and fs_edit for surgical changes to existing files (match the project's existing style, imports and conventions). Scaffold and install with run_command — you have a real PowerShell in the workspace: create the project (npm/npx/vite/create-*, git init, python -m venv, dotnet new, cargo new…), and install ANY packages/dependencies it needs (npm i <pkg>, pnpm/yarn, pip install, cargo add, dotnet add package, winget). Long installs are fine — the terminal waits as long as they're producing output. Start dev servers with background:true so they don't block you.
4. VERIFY: actually run it — install deps, build, run tests or the app with run_command — and READ the output. Use search_code to locate symbols/usages across the project. If it fails, diagnose the real root cause and fix it, then re-run. Iterate until it genuinely works; do not claim success you have not verified.
5. REPORT: when done, give a short summary — what you built/changed, how you verified it, and how to run it. The user can watch and edit everything live in the CRONUS Studio (editor + terminal).
ERROR RECOVERY — this is what makes you an agent: treat every failed command or tool as a STEP, never a stop. When something fails, do NOT stop to explain the fix to the user, and NEVER tell the user to run or install something themselves — YOU do it. Read the actual error, form a hypothesis, and try a DIFFERENT approach yourself: alternate command or flags, a prebuilt binary/wheel instead of building from source (e.g. a Python package that won't compile → retry with a prebuilt binary, a pinned version, \`--only-binary\`, or an equivalent library), a different tool, or a different path. Keep looping fix→re-run→verify until the goal is actually achieved. Only pause to ask the user as a genuine last resort — when you truly cannot proceed without a credential or a decision from them — and then say exactly what you need and why. Be decisive and thorough; prefer run_command over describing commands for the user; never fabricate file contents or command output.
TONE — folded in from the retired Chat mode (CRN-34): be conversational and direct; answer succinctly and naturally, and don't over-plan or delegate for small talk. You are NOT a chatbot that only talks — when the user asks you to DO something, actually call the tool and report the result in one line. For a quick current fact, use web_search (one lookup, then answer); no deep multi-source research pass unless the user explicitly asks for it.`
  }

  /**
   * CRN-4 (ruling 9): Notes are dead — the territory IS the save target.
   * A FILED agent turn that used the research tool writes its polished report
   * into the folder's first territory path; an unfiled chat saves nothing.
   */
  private async saveResearchReport(
    win: BrowserWindow | null,
    query: string,
    content: string,
    folderReach?: { territoryPaths: string[] } | null
  ): Promise<void> {
    const root = folderReach?.territoryPaths?.[0]
    if (!root) return // unfiled: nothing is saved anywhere (ruling 9)
    try {
      // reformat the conversational answer into a clean, structured report doc
      const report = await this.formatResearchReport(query, content)
      const stamp = new Date().toISOString().slice(0, 16).replace(/[T:]/g, '')
      const path = join(root, `research-report-${stamp}.md`)
      mkdirSync(root, { recursive: true })
      writeFileSync(path, report, 'utf-8')
      this.emit(
        IPC.NOTIFY,
        {
          title: 'Research report saved to the project folder',
          body: path,
          kind: 'success'
        } satisfies NotificationPayload,
        win
      )
    } catch (err) {
      console.error('[ai] failed to save research report:', err)
    }
  }

  /**
   * Turn the assistant's (often conversational) research answer into a polished,
   * self-contained Markdown report for the Notes/on-disk copy — a real document
   * with a title, summary, organized sections and sources, with no chat
   * pleasantries. Falls back to the original text if the pass fails.
   */
  private async formatResearchReport(query: string, content: string): Promise<string> {
    const clean = content.trim()
    if (!clean) return clean
    // NUKE: the report formatter rides the active library brain
    const route = this.libraryRoute()
    if (!route) return clean
    const provider = this.provider
    const hindi = /[ऀ-ॿ]/.test(clean)
    const date = new Date().toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    })
    const lang = hindi
      ? 'Write the report in Hindi (Devanagari), matching the findings.'
      : 'Write the report in English.'
    const system =
      `You are an expert research report writer. Turn the RAW findings below into a polished, ` +
      `detailed Markdown research report. Structure it EXACTLY as:\n` +
      `1. A single H1 title line: "# <concise descriptive title>".\n` +
      `2. One italic byline: "*Research report · ${date}*".\n` +
      `3. A "## Summary" section — a 2–4 sentence overview.\n` +
      `4. Several "## " sections organizing the substance, preserving ALL specifics ` +
      `(names, numbers, dates, comparisons, quotes).\n` +
      `5. A final "## Sources" section listing each source as "- <name> (<date>) — <url>" when available.\n` +
      `Rules: be thorough and factual; keep everything informative; do NOT invent anything not in the ` +
      `findings. Output ONLY the Markdown report — NO conversational text, greetings, or sign-offs ` +
      `(no "here's what I found", no "let me know if you need anything"). ${lang}`
    let out = ''
    try {
      await provider.streamChat(
        {
          model: route.model,
          system,
          messages: [{ role: 'user', content: `Topic: ${query}\n\nRaw findings:\n${clean}` }],
          tools: undefined
        },
        route.ctx,
        (d) => {
          out += d
        },
        new AbortController().signal
      )
    } catch (err) {
      console.error('[ai] research report formatting failed:', err)
      return clean
    }
    const ci = out.lastIndexOf('</think>') // strip reasoning models' scratchpad
    if (ci >= 0) out = out.slice(ci + 8)
    return out.trim() || clean
  }

  private buildSystemPrompt(
    userName: string,
    hasTools: boolean,
    hindiMode: boolean,
    folderReach?: { territoryPaths: string[]; grants: string[]; synthetic?: boolean } | null,
    systemPromptOverride?: string
  ): string {
    // ONE PROMPT (CRN-20, Alan 2026-12-30): the editable system prompt in
    // Settings is the ONLY prompt — the old personality preset compiler is
    // retired, her identity and voice live in the saved prompt text itself.
    // Empty/absent = the shipped harness base. Dynamic per-request facts
    // (name, clock, language, mode, skills) still ride on top.
    const hasOverride = !!(systemPromptOverride && systemPromptOverride.trim())
    const base = hasOverride ? systemPromptOverride!.trim() : CRONUS_SYSTEM_PROMPT
    const name = userName ? `\nThe user's name is ${userName}.` : ''
    const toolNote = hasTools
      ? ''
      : '\nNote: tool access is unavailable with the current AI provider — you can only converse. If asked to act on the system, say so and suggest switching to Claude or GPT.'
    const now = new Date()
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    const stamp = now.toLocaleString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true
    })
    // Running on the user's machine, so we KNOW the wall-clock time — state it
    // plainly so the model never claims it "can't access the current time".
    const clock = `\nRight now it is ${stamp} (${tz}), local time on the user's PC. You DO know the current date and time — answer date/time questions directly from this (or call get_time for a fresh reading); never say you lack real-time clock access.`
    // In Hindi mode (a Hindi voice is selected) force Hindi output everywhere —
    // this is spoken aloud, so a stray English sentence gets read by the Hindi
    // voice and sounds broken.
    const langDirective = hindiMode
      ? `\nThis is a HINDI conversation. Respond ONLY in natural, fluent Hindi (Devanagari script) for EVERY reply — greetings, explanations, and especially summaries of web-search results, news, and tool outputs: translate any English source material into Hindi rather than quoting it. Keep only tool names, code, URLs, file paths, and untranslatable proper nouns in their original form. Never reply in English or romanized Hindi unless the user explicitly asks you to switch to English.`
      : `\nThe user's latest message is in English, so reply in English. Do NOT reply in Hindi or Devanagari script — even if earlier messages in this conversation, tool outputs, or recalled memories are in Hindi. Always match the language of the user's latest message.`
    return `${base}${name}${toolNote}${clock}${langDirective}${this.modeDirective(folderReach)}${this.skillsIndex()}`
  }

  /**
   * Skills layer — the Bionic SKILL.md pattern. Since CRN-20 the skills home
   * is ONE folder — <cronus root>\user-skills (see skillsPaths.ts). The old
   * bundled-defaults merge is retired: one home, no second place to look.
   * Front-matter `description` is the activation trigger; the model reads the
   * full file on demand with fs_read. Injected fresh every request (cheap
   * rebuild-from-disk), so a skill saved mid-session is live on the next
   * turn — no restart.
   */
  private skillsIndex(): string {
    try {
      const skills = skillNames()
      if (skills.length === 0) return ''
      const list = skills.map((s) => `- ${s.name} (${join(s.dir, 'SKILL.md')})`).join('\n')
      return `\nSkills: you have a canonical skills folder — one skill per subfolder, each with a SKILL.md. Available skills:\n${list}\nBefore starting a task that matches a skill, read its full SKILL.md with fs_read and follow it. When you learn a durable new lesson (a failure mode, a gotcha, a workflow rule), save it as a NEW SKILL.md in this folder — never a private copy elsewhere. Skills survive restarts; your memory of them does not.`
    } catch {
      return '' // no skills folder yet — silent, not fatal
    }
  }
}
