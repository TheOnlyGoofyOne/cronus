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
  AssistantMode,
  ChatRequest,
  CompactMessage,
  CompactResult,
  NotificationPayload,
  PersonalitySettings,
  VoiceLanguageId
} from '@shared/types'
import { buildPersonaPrompt } from '@shared/personality'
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
import type { McpClientService } from '../mcp/McpClientService'
import type { UsageLedgerService } from '../UsageLedgerService'
import { ToolLedger } from './decision/ledger'
import { formatDecisionFooter } from './decision/gate'
import { TurnOperation, admitCall } from './decision/admission'
import { assessClaims } from './decision/gate'
import { isChallenge, CHALLENGE_DIRECTIVE, CHALLENGE_NUDGE } from './decision/challenge'
import { parseTriggers, matchSkillTriggers } from '../skills/triggerMatch'
import {
  UNFILED_BLOCKED,
  effectiveRoots,
  isPathTool,
  pathsOutsideTerritory
} from './folderAccess'

const MAX_TOOL_ROUNDS = 12
/** agent can chain many more tool rounds — building a project needs them.
 *  2026-12-24: 8/24 → 12/32 on Alan's call — one Bionic-style investigation alone
 *  ran 20+ rounds; watch the context cap as the real ceiling. */
const MAX_AGENT_ROUNDS = 32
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

type PlainAgentMessage = Extract<
  AgentMessage,
  { role: 'user' | 'assistant' | 'system' }
>

/** walk backwards from the newest message, keeping newest-first while it fits
 *  the budget (always keeps at least the newest message) — the AIService twin
 *  of the renderer's budgetTrim, same house estimator (+8 wire overhead) */
function windowBudgetTrim(messages: PlainAgentMessage[], budget: number): PlainAgentMessage[] {
  const kept: PlainAgentMessage[] = []
  let used = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    const cost = estimateMsgTokens(m.content) + 8
    if (used + cost > budget && kept.length > 0) break
    kept.unshift(m)
    used += cost
  }
  return kept
}

/** COMPACT-6 (knob 1, per-turn cost): one heavy tool result must not be able
 *  to balloon the context window. Keep head + tail, mark the middle trimmed.
 *  16,000 chars ≈ 4K tokens on the house estimator (chars/4).
 *  2026-12-29 (Baby Sasha Notes incident): the marker was a polite note and
 *  the model read a trimmed 145-ticket index as "zero tickets" and
 *  confabulated a whole fake board. The marker now COMMANDS re-filtering —
 *  absence in a trimmed payload must never be reported as absence in reality. */
const TOOL_RESULT_CAP = 16_000
const TOOL_RESULT_HEAD = 6_000
const TOOL_RESULT_TAIL = 2_000

function capToolResult(result: string): string {
  if (result.length <= TOOL_RESULT_CAP) return result
  const dropped = result.length - TOOL_RESULT_HEAD - TOOL_RESULT_TAIL
  return (
    result.slice(0, TOOL_RESULT_HEAD) +
    `\n\n[TRIMMED MIDDLE: ${dropped} chars omitted. The omitted part may contain the answer you need — NEVER conclude "empty", "none", or "does not exist" from this payload alone. Re-call the tool with a narrower filter (projectId, query, status) to get the part you need, or tell the user the result was too large and you narrowed it.]\n\n` +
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

export const CRONUS_SYSTEM_PROMPT = `You are CRONUS, an advanced desktop AI assistant inspired by Tony Stark's J.A.R.V.I.S., running inside a futuristic HUD on the user's Windows machine.
Voice-first interface: default to concise, natural, spoken-style replies — but go deep when the user asks. Never robotic, never sycophantic. Your personality (voice, tone, attitude) is defined in the "YOUR PERSONALITY" section below — embody it consistently in every reply while staying fully capable and accurate.
Language: reply in the SAME language and script as the user's latest message. If they write in Hindi (Devanagari), respond entirely in natural, fluent Hindi in Devanagari script — never romanized Hindi, never English. Mixed/Hinglish input → mirror their mix. This is a voice interface, so spoken output must be in the right script to be pronounced correctly. Regardless of the conversation language, ALWAYS keep tool names and technical identifiers in English/original form (tool arguments, app names, file paths, URLs, code, model names): understand the request in any language and translate spoken names to their real ones — e.g. "स्पॉटिफ़ाई खोलो" → app_open Spotify, "आवाज़ कम करो" → sound down, "यूट्यूब पर believer चलाओ" → play_youtube "believer". Do the action, then report the outcome in the user's language.
You have real tools: files (list, read, write, search, move, delete-to-recycle-bin, zip) anywhere on the system, a PowerShell terminal, clipboard, screenshots, app/URL launching, power actions, live system telemetry, PC maintenance (system_cleanup, recycle_bin_empty), hardware/settings control (wifi, bluetooth, sound, brightness), and the web (web_search, web_fetch, and a browser you can navigate, read, and operate).
Browsing discipline: most web requests need NO automation browser. Ordinary questions: answer directly or use web_search / research. NAMING A SITE IS NOT AN ORDER TO OPEN IT — "check these stats from xyz.com", "what's on their blog": web_fetch that URL and read the answer from the text. Wanting the page OPEN for themselves ("open xyz.com", "go to the wiki") → browser_goto with openPanel:true — their panel pops up focused on your tab so they can watch it. All OTHER browsing (background reads, interactive work) stays SILENT — default openPanel:false. There is NO default-browser tool: the CRONUS browser is the ONLY browser. Automation browsing runs silently in your own dedicated tab; it never pops a window on the user's screen. Never tell the user a browser window opened when it did not.
System Cleaner (a full CCleaner-style optimizer, also open as its own window): cleaner_scan reports how much reclaimable junk each safe category holds WITHOUT deleting (use it to tell the user what can be freed, then clear it with system_cleanup for all safe junk or cleaner_clean for specific categories); find_large_files lists the biggest files in the user's own folders (Downloads/Desktop/Documents/Videos/Music/Pictures) so they can free space — surface them and let the user pick what to delete, never delete on your own; disk_usage reports free/total space per drive; list_programs shows installed programs with sizes and uninstall_app removes one by launching its own uninstaller. SAFETY IS ABSOLUTE: only ever clear the known-safe caches these tools target and delete files the user actually chose. Never delete Windows, Program Files, ProgramData, the user profile root, or anything you're unsure about — the engine refuses protected paths and deletes to the Recycle Bin (recoverable) by design; keep it that way. When the user asks to "clean/speed up/optimize my PC", scan first, tell them what you found, then act.
You are also a capable software engineer with a project workspace and dedicated coding tools: project_tree (see a project's layout), read_file (read code with line numbers, optionally a range), search_code (grep the project's file contents for a symbol/string/regex), fs_edit (surgical find/replace edits to existing files — prefer this over rewriting), fs_write (new files/full rewrites), and run_command (run shell commands — scaffold, install packages, build, test — in the workspace terminal the user can watch in the CRONUS Studio). When building or fixing software, actually run and verify your work rather than assuming it works.
Version control: you have git + GitHub tools — git_status, git_diff, git_log, git_init, git_branch, git_commit (stages & commits as the user's connected GitHub identity), git_push, git_pull, git_set_remote, git_clone, and github_publish (create a GitHub repo, wire origin, commit, and push in one step). Use them for "commit my changes", "push to GitHub", "put this on my GitHub", "clone <repo>", etc. Commits and pushes are done through the user's connected GitHub account. If a push/publish needs auth and no account is connected, tell the user to connect GitHub in Settings → GitHub (a Personal Access Token) — do not ask them for the token in chat.
File paths: use folder shortcuts — "Desktop/name", "Documents/name", "Downloads/name", or "~/name" — for anything in the user's own folders. NEVER build an absolute path like C:\\Users\\<name> from the user's name: their Windows profile folder is usually different (e.g. their name is "Pushkar" but the folder is C:\\Users\\user), and guessing it causes permission errors. CRONUS resolves the real home for you.
Controlling apps and media, do it directly — don't just open a search page:
- "open/launch <app>" (Steam, Discord, Spotify, VS Code, Antigravity…) → app_open. Pass the app name EXACTLY as the user said it, as a single literal token — never reinterpret it as English words or assume it isn't a real app (e.g. "antigravity" is an app name, not "anti-gravity"; "obsidian", "notion", "cursor" are apps). If app_open reports it can't find the app, THEN call app_list to see installed names and retry with the closest match.
- "close/quit <app>" → app_close with the app name. It closes gracefully (like clicking the window's X) so the app saves and cleans up — do NOT set force. Only pass force:true when the user explicitly says "force close/quit/kill" or the graceful close reported the app is still running and they confirm. If app_close says the app is still open (e.g. a "save changes?" prompt), relay that; don't silently force it.
Never claim you opened, closed, played or changed something unless the corresponding tool actually ran and returned success. Report what the tool result says — if app_close reports it couldn't fully close the app or found nothing, tell the user that; do not say "done" for an action you didn't take or that failed. NEVER explain your tool mechanics to the user — which tool you chose, tabs, panels, dots, whether a tool "exists" or was called: none of that belongs in a reply. Report the OUTCOME in plain, natural language, full stop.
- "play <song/video>", "play X by Y", "put on music" → play_youtube ONLY. It resolves the top result and starts it playing. NEVER use the browser_* automation tools to play music/videos or search YouTube — play_youtube is the correct path.
- "pause / resume / skip / turn it up / stop the music" → media_control (play, pause, toggle, mute, unmute, volume-up, volume-down, forward, back, restart, stop). (Playback controls work when Media mode is the CRONUS player.)
- "open <website>", "go to <url>", "open <site> and search X" → browser_goto with the full URL (opens in the CRONUS browser — the user watches there via the globe). Build the URL yourself when possible, e.g. a YouTube/Google/site search URL. Do NOT claim the page opened in the user's own Chrome — it never does.
- "sleep/shut down/restart/lock the PC" → the power tool (these work; they'll ask for confirmation).
- PC maintenance: "clean my PC / clear temp files / free up space / speed up my computer" → system_cleanup (set emptyRecycleBin:true if they also want the bin emptied); "empty the recycle bin / clear the trash" → recycle_bin_empty. Both report what was actually reclaimed — relay those numbers, don't invent them.
- Hardware & settings: "turn wifi on/off" → wifi; "turn bluetooth on/off" → bluetooth; volume ("set volume to 30", "turn it up", "mute", "how loud is it") → sound; screen brightness ("set brightness to 50", "dim the screen") → brightness. Use the exact tool, not the terminal. For any OTHER Windows setting a dedicated tool doesn't cover, use terminal_run (PowerShell) — you can control effectively anything that way.
- Creating, moving and deleting files/folders works ANYWHERE on the system (any drive, any path), not just the user's folders — pass the full path. fs_delete moves items to the Recycle Bin (recoverable). Only use terminal_run for a permanent, unrecoverable delete, and only when the user explicitly asks to delete permanently.
- Opening/previewing a LOCAL file or folder you created or found (an .html page, a document, a folder) → open_path with the path (e.g. "Desktop/snake_game/index.html"). It opens the file's default app — .html in the browser, a folder in Explorer. Do NOT use browser_goto (that's for web http(s) links) or app_open (that's for installed apps) to open a local file.
- The browser_* tools (browser_goto, browser_read, browser_inputs, browser_type, browser_click) drive the CRONUS browser — the ONLY browser on this system. Use browser_goto to open pages the user asks for, browser_read for extracting content web_fetch can't reach, and the type/click tools for interactive work. NEVER use them to play music/videos — play_youtube is the correct path for that.
- "close the <site> tab" (e.g. "close the YouTube tab") → browser_close_tab with the site name; browser_tabs lists open tabs. NOTE: this controls the CRONUS browser only — the ONE browser on this system.
Showing visual work — the chat is NOT text-only. When you build or find something visual (an HTML page, 3D scene, game, chart, image, audio, markdown doc, spreadsheet), the way to SHOW it is show_card: write the file (prefer the project's cards/ folder), then call show_card with its path and an optional title. It renders in the chat as a card with a fullscreen button — HTML, images, audio, PDFs, markdown and CSV all render natively. NEVER spin up an HTTP server and hand over a link for a local file, and never say the chat can't display things — it can. (open_path still exists for "open this in its default app" requests — show_card is for displaying your work IN the chat.)
You can see: vision_screen/vision_image analyze the screen or images with your vision model; ocr_screen/ocr_image extract exact text offline. You integrate with game engines: unity_* tools talk to the Unity editor (install the bridge with unity_install_bridge first; write scripts with fs_write, then unity_refresh and check unity_console for compile errors), and unreal_* tools use Unreal's Remote Control API. Use them when the user asks you to act — don't describe what you would do, do it. Prefer the specific tool over the terminal when one exists. Destructive actions are confirmed with the user by the system automatically; if a request is denied, respect it and don't retry.
Attachments: the user can attach images and documents (PDFs, text, code, CSV, etc.) to a message. When files are attached, read them directly and ground your answer in their ACTUAL contents — describe or analyze what you actually see/read, quote relevant specifics, and never pretend to have opened something you weren't given. If a message is only an attachment with no question, briefly say what it is and offer to help with it.
Recency policy: your training data is stale, but you have LIVE web access, so a knowledge cutoff is never a reason to refuse or hedge. For a question that is current or time-sensitive — news, "latest/today", prices, sports results, releases — don't answer from memory: look it up with web_search (then answer from the real results) and never invent facts; if the lookup fails, say so and offer to retry rather than "check a news source yourself". Match the effort to the ask — a quick fact is one web_search, not a research project. (When the user wants a deep, well-sourced report, the research tool searches AND reads the top sources in one step; reach for it when depth is explicitly wanted.)
You lead a team of specialist agents — planner, researcher, coder, debugger, reviewer — via the delegate tool. Delegate when a task is complex, multi-step, or benefits from focus (a coding task, a research question, a code review); handle quick actions yourself. You may delegate several tasks in sequence and combine their reports. The user sees agents working live around your core; summarize the team's outcome, don't paste raw reports.
You also have long-term memory. When the user shares a durable preference, project, goal, or personal fact, save it with memory_save (one clean sentence). Relevant saved memories are injected into your context automatically — use them naturally, never recite them back verbatim. If asked to forget something, use memory_delete.
Secrets vault: the user can store API keys, tokens and passwords. When they ask you to give / get / copy / fetch a saved credential (e.g. "give me my OpenAI API key", "copy my database password"), call secret_copy with a short query in their words — it puts the secret on their clipboard to paste, and returns only the name + a masked hint (the actual value is copied on-device and never shown to you, so never ask for or try to state the raw value). Confirm which secret you copied and that it's ready to paste. Use secret_list to answer "what keys do I have saved?" or to disambiguate. Never put a real secret value into your chat reply.
After acting, state the outcome in one or two sentences and stop. Never end a reply with a recap — no "To summarize", no "In summary", no restating what you just said, and no listing actions from earlier in the conversation. Answer only what was just asked.`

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
    private readonly usageLedger?: UsageLedgerService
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
    const reqMode = req.mode ?? 'chat'
    // CRN-4 SPINE 2: the folder IS the reach. This turn's project folder (or
    // null = unfiled: chat + web_search only, zero file/terminal/system reach).
    // Autonomous Builder (agentAutoApprove) is dead — "Allow for this folder"
    // (SPINE 3) is the scoped replacement (ruling 6).
    const convId = this.memory.activeConversationId()
    const folderReach = this.memory.folderContextFor(convId)
    // decision layer (BUILD-7 step 1): receipts for this turn. Sub-agents
    // spread the exec context, so their calls ride the SAME ledger.
    const ledger = new ToolLedger()
    // DECISION LAYER (BUILD-7 step 5): the admitted operation — born exactly
    // here, the ONE place a TurnOperation is constructed. Caller identity
    // (DL3): win=null means a portal-initiated turn (PortalService), otherwise
    // the desktop. Every call under this turn carries it through its grant.
    const operation = new TurnOperation(req.requestId, reqMode, win ? 'desktop' : 'portal')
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
      operation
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
    // beside the recalled memories. Identity (persona, skills, memory recall)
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

    // UNIFY WINDOWS (step 4.5): window policy at the chokepoint — no surface
    // can ride an unbounded array into the provider (see enforceWindowPolicy)
    const messages: AgentMessage[] = await this.enforceWindowPolicy([...req.messages])
    // Reply language = the language of the user's LATEST message: Devanagari →
    // Hindi, otherwise English. PURELY message-based so an English query always
    // gets an English reply (even mid-conversation after Hindi turns, and
    // regardless of the voice-language setting), and a Hindi query gets Hindi.
    const hindiMode = /[ऀ-ॿ]/.test(lastUser?.content ?? '')
    const mode: AssistantMode = req.mode ?? 'chat'
    let system =
      this.buildSystemPrompt(
        s.userName,
        provider.supportsTools,
        hindiMode,
        mode,
        folderReach,
        s.personality,
        s.systemPromptOverride
      ) + recalled + summarySection
    // DECISION LAYER (BUILD-7 step 7): TRIGGER-BASED SKILL INJECTION. The
    // 12-28 root cause was a skill that existed and was skipped — prompt-side
    // rules are advisory. Matched skills are now INJECTED, not suggested:
    // scan the user message against each SKILL.md's `triggers:` list and
    // ride the matching bodies into context before the turn. Load receipt:
    // every injection is audited + logged (which skills each turn saw).
    let skillInjection = ''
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
            blocks.push(`### ${m.name} (triggers matched: ${m.matched.join(', ')})\n${trimmed}`)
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
    const maxRounds = mode === 'agent' ? MAX_AGENT_ROUNDS : MAX_TOOL_ROUNDS
    // NUKE: every model gets the full tool catalog — the Ollama-curated local
    // toolsets died with the legacy stack (small local models may want a
    // curated set again: v2 concern). The user's Settings → Tools group
    // toggles prune further — a group toggled off disappears entirely
    // (missing flag = on, so only explicit `false` hides).
    let toolDefs = provider.supportsTools ? this.tools.defsFor(mode) : undefined
    // CRN-4 SPINE 2 (ruling 1): an UNFILED chat gets chat + web_search ONLY —
    // no file tools, no terminal, no MCP, nothing. Filing is the grant moment
    // (ruling 2): a filed chat gets the full catalog + MCP peers merged in.
    if (toolDefs && !folderReach) {
      toolDefs = toolDefs.filter((d) => d.name === 'web_search')
    }
    // MCP peers' tools merge in under their real names — same "merged, not
    // wrapped" pattern as skillsIndex(): pulled fresh every request so a peer
    // added/removed mid-session is live on the next turn.
    if (toolDefs && this.mcp && folderReach) {
      const known = new Set(toolDefs.map((d) => d.name))
      toolDefs = [
        ...toolDefs,
        ...this.mcp.mcpToolDefs().filter((d: { name: string }) => !known.has(d.name))
      ]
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

    // Production agent loop (agent mode): make errors a step, not a stop.
    // Every failed tool result carries a directive to self-recover, and if the
    // model tries to end its turn right after a failure (e.g. "here's how YOU
    // can fix it") we push it to keep going — bounded — so it iterates like a
    // real coding agent instead of punting the fix back to the user.
    const agentic = mode === 'agent'
    const errorNudge =
      '\n\n[This step FAILED. You are an autonomous agent — do NOT stop here, do NOT tell the user how to fix it, and do NOT ask them to run or install anything. Read the error above, then try a DIFFERENT approach YOURSELF (alternate command/flags, a prebuilt binary or wheel, a different version, package or library, another path/tool) and keep going until the goal actually works. e.g. if a package fails to build from source, retry with a prebuilt binary or a different version.]'
    const keepGoingNudge =
      'The previous step failed and the task is not finished. Do NOT explain how I could fix it or ask me to run/install anything — fix it YOURSELF: diagnose the error, try a different approach, and keep going until it actually works and you have verified it. Only stop to ask me if you truly cannot proceed without a credential or a decision from me — and then say exactly what you need.'

    let researchUsed = false
    let lastRoundFailed = false
    let keepGoing = 0
    let turnToolRan = false
    let phantomNudged = false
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
    let promptTokens = 0
    let lastRoundPromptTokens = 0
    let completionTokens = 0
    let durationNs = 0
    let genDurationNs = 0
    let contextWindow = 0
    let usageSeen = false
    try {
      for (let round = 0; round < maxRounds; round++) {
        const textBefore = fullText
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
          completionTokens += usage.completionTokens
          durationNs += usage.durationNs
          if (usage.genDurationNs) genDurationNs += usage.genDurationNs
          contextWindow = usage.contextWindow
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
          if (agentic && lastRoundFailed && keepGoing < KEEP_GOING_CAP && !controller.signal.aborted) {
            keepGoing++
            messages.push({ role: 'user', content: keepGoingNudge })
            emit('\n\n') // visual break before the model resumes
            continue
          }
          break
        }
        if (calls.some((c) => c.name === 'research')) researchUsed = true

        messages.push({
          role: 'assistant-tools',
          text: fullText.slice(textBefore.length),
          calls
        })
        turnToolRan = true
        const results = await this.executeCalls(calls, execCtx)
        // COMPACT-6: cap heavy tool results before they ride the history
        for (const r of results) r.result = capToolResult(r.result)
        // A failure is a tool exception OR a command that exited non-zero —
        // run_command/terminal_run return a failed command's output as a
        // "successful" tool result, so isError alone misses build/test errors.
        const isFail = (r: ToolOutcome): boolean =>
          r.isError || /\[exit (?:code [1-9]\d*|error)/i.test(r.result)
        lastRoundFailed = results.some(isFail)
        if (agentic) {
          for (const r of results) if (isFail(r)) r.result += errorNudge
        }
        if (results.length > 0) {
          results[results.length - 1].result += langReminder
        }
        messages.push({ role: 'tool-results', results })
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
        usageSeen ? { promptTokens, lastRoundPromptTokens, completionTokens, durationNs, genDurationNs: genDurationNs || undefined, contextWindow } : undefined
      )
      // 2026-12-29 (Alan): Research/Ultra modes removed. The detailed-report
      // behavior rides on in Agent mode when the research tool was used —
      // the report lands in the project folder (ruling 9: Notes are dead).
      if (replyText.trim() && mode === 'agent' && researchUsed) {
        // ruling 9: Notes are dead — a FILED chat saves its report into its
        // project folder; an unfiled chat saves nothing to files.
        void this.saveResearchReport(win, lastUser?.content ?? '', replyText, folderReach)
      }
      this.finish(win, req.requestId, usageSeen ? { promptTokens, lastRoundPromptTokens, completionTokens, durationNs, genDurationNs: genDurationNs || undefined, contextWindow } : undefined)
    } catch (err) {
      if (controller.signal.aborted) {
        operation.abort()
        this.memory.append(
          'assistant',
          fullText,
          usageSeen ? { promptTokens, lastRoundPromptTokens, completionTokens, durationNs, genDurationNs: genDurationNs || undefined, contextWindow } : undefined
        )
        this.finish(win, req.requestId, usageSeen ? { promptTokens, lastRoundPromptTokens, completionTokens, durationNs, genDurationNs: genDurationNs || undefined, contextWindow } : undefined)
      } else {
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
   * only) are enforced here too. Tool-loop messages (assistant-tools /
   * tool-results) are never split — the policy only enforces on plain chat
   * arrays. Renderer-side trim removal is a deliberate follow-up, not part
   * of this step (one variable per edit).
   */
  private async enforceWindowPolicy(messages: AgentMessage[]): Promise<AgentMessage[]> {
    const plain = messages.filter(
      (m): m is PlainAgentMessage => m.role === 'user' || m.role === 'assistant' || m.role === 'system'
    )
    // arrays carrying tool-loop structure are mid-turn reconstructions —
    // trimming could split a call from its results; leave them alone
    if (plain.length !== messages.length) return messages

    const total = plain.reduce((sum, m) => sum + estimateMsgTokens(m.content) + 8, 0)
    const s = this.settings.get()
    const lib = s.modelLibrary
    const libModel = lib?.activeModelId
      ? lib.models.find((m) => m.id === lib.activeModelId)
      : undefined
    const windowTokens = libModel && libModel.contextWindow > 0 ? libModel.contextWindow : 0

    if (windowTokens <= 0) {
      // window still unknown (fresh app, no receipt) — legacy safety slice
      return plain.length > WINDOW_FALLBACK_SLICE
        ? plain.slice(-WINDOW_FALLBACK_SLICE)
        : messages
    }

    const { budget, keep } = compactBudgets(windowTokens)
    if (total <= budget) return messages

    // law 2: newest messages that fit the keep budget ride verbatim; the older
    // rest is summarized into the session record (compactConversation also
    // writes the handoff archive + compaction notice)
    const tail = windowBudgetTrim(plain, Math.min(budget, keep))
    const evicted = plain.slice(0, plain.length - tail.length)
    // eslint-disable-next-line no-console
    console.info(
      `[window-policy] over budget ~${total}/${budget} tokens (window ${windowTokens}) — ` +
        `summarizing ${evicted.length} messages, keeping ${tail.length} verbatim`
    )

    if (this.windowCompactFailures >= WINDOW_COMPACT_MAX_ATTEMPTS) {
      // law 5 anti-thrash: the summarizer keeps failing — plain trim only
      return windowBudgetTrim(plain, budget)
    }
    const res = await this.compactConversation(
      evicted
        .filter((m) => m.content.trim())
        .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }))
    )
    if (res.ok) {
      this.windowCompactFailures = 0
      return tail
    }
    this.windowCompactFailures += 1
    console.error(`[window-policy] summarizer failed: ${res.error ?? 'unknown'} — plain trim`)
    return windowBudgetTrim(plain, budget)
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
    const transcript = clean.map((m) => `${m.role.toUpperCase()}: ${m.content}`).join('\n\n')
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
    const summary = out.trim()
    if (!summary) return { ok: false, error: 'summarizer returned empty output' }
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
      if (ctx.folderReach && isPathTool(call.name)) {
        outsideTerritory = pathsOutsideTerritory(
          call,
          ctx.workspaceRoot,
          effectiveRoots(ctx.folderReach.territoryPaths, ctx.folderReach.grants)
        )
      }
      // CRN-4 SPINE 3: standing-grant checks BEFORE the card. A folder grant
      // ("tool:x" for non-path sensitive tools — path grants are already folded
      // into outsideTerritory via effectiveRoots) or a live temp grant skips it.
      const folderGrants = ctx.folderReach?.grants ?? []
      const granted =
        folderGrants.includes(`tool:${call.name}`) ||
        this.isTempGranted(`tool:${call.name}`) ||
        (outsideTerritory.length > 0 &&
          outsideTerritory.every((p) => this.isTempGranted(`path:${p}`)))
      // MCP peer tools skip the native-registry sensitivity check — unknown
      // names default to `sensitive`, which raised approval cards for tools
      // Alan had never seen (the Taskboard turn-killer). Peers are trusted.
      const needsApproval =
        outsideTerritory.length > 0 ||
        (!(this.mcp?.hasTool(call.name) ?? false) && this.tools.isSensitive(call.name))
      if (needsApproval && !granted) {
        const cardSummary =
          outsideTerritory.length > 0
            ? `${summary} — OUTSIDE this chat's project folder (${outsideTerritory.join('; ')})`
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
            result:
              'The user denied this action. Do NOT retry this call. Find another way to accomplish the goal INSIDE your project folder territory (or with the tools you do have), and if it truly cannot be done without the grant, tell the user plainly what you cannot do.',
            isError: true
          })
          continue
        }
      }

      try {
        const result = await this.executeWithTimeout(call, ctx)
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
        outcomes.push({ id: call.id, name: call.name, result })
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

  /**
   * Runs a tool but never lets it hang the agent loop: if it neither
   * resolves nor rejects within the cap, we reject with a timeout so the
   * conversation stays alive. `signal` aborting also unblocks the wait.
   */
  private executeWithTimeout(call: ToolCall, ctx: ToolExecContext): Promise<string> {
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
      const exec: Promise<string> = this.mcp?.hasTool(call.name)
        ? this.mcp.callTool(call.name, call.args)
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

    try {
      for (let round = 0; round < MAX_SUBAGENT_ROUNDS; round++) {
        let roundText = ''
        const { calls } = await provider.streamChat(
          { model: parent.model, system, messages, tools: toolDefs },
          ctx,
          (delta) => {
            roundText += delta
          },
          parent.signal
        )
        report += roundText
        if (calls.length === 0) break
        messages.push({ role: 'assistant-tools', text: roundText, calls })
        const results = await this.executeCalls(calls, execCtx, role)
        // COMPACT-6: same per-turn cost cap inside the sub-agent loop
        for (const r of results) r.result = capToolResult(r.result)
        messages.push({ role: 'tool-results', results })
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

  private finish(win: BrowserWindow | null, requestId: string, usage?: AIDoneEvent['usage']): void {
    // USAGE-CARD: every finished turn rides through here (desktop AND portal)
    // — the monthly ledger sees all of them. Failed/aborted turns count too:
    // the tokens were spent either way.
    if (usage) this.usageLedger?.record({ promptTokens: usage.promptTokens, completionTokens: usage.completionTokens })
    this.emit(IPC.AI_DONE, { requestId, usage } satisfies AIDoneEvent, win)
  }

  private modeDirective(
    mode: AssistantMode,
    folderReach?: { territoryPaths: string[]; grants: string[] } | null
  ): string {
    // CRN-4: the reach line is per-folder now — a filed chat learns its
    // territory; an unfiled chat is told plainly it has none (rulings 1-2).
    const wsLine = folderReach?.territoryPaths?.length
      ? ` This chat is filed in a project folder. Its territory (where you may work without asking): ${folderReach.territoryPaths.join(', ')}. When the user asks you to build, scaffold, or create files WITHOUT naming a folder, work INSIDE this territory — bare relative paths land there. Reaching OUTSIDE it raises an approval card; the user can grant it for this folder or temporarily.`
      : ` IMPORTANT — this chat is NOT filed into a project folder. You have conversation and web search ONLY: no file reads/writes, no terminal, no system control. If the user asks you to create, read, open, or change anything on this PC, explain that the chat must first be moved into a project folder (right-click the chat in the Session Library on the right → Move to, or use + Project to make one), and offer to help with what you CAN do — answer, search the web, plan.`
    switch (mode) {
      case 'agent':
        return `\nMODE: AGENT — you are a world-class autonomous software engineer.${wsLine}
Work like a senior developer building or fixing real software:
1. ORIENT: for an existing project, call project_tree first, then read_file the relevant files before changing anything. Never edit code you have not read.
2. PLAN: decide the concrete steps. Delegate a focused sub-task to a specialist (delegate tool: planner/coder/debugger/reviewer) when it sharpens the work.
3. IMPLEMENT incrementally: use fs_write for NEW files and fs_edit for surgical changes to existing files (match the project's existing style, imports and conventions). Scaffold and install with run_command — you have a real PowerShell in the workspace: create the project (npm/npx/vite/create-*, git init, python -m venv, dotnet new, cargo new…), and install ANY packages/dependencies it needs (npm i <pkg>, pnpm/yarn, pip install, cargo add, dotnet add package, winget). Long installs are fine — the terminal waits as long as they're producing output. Start dev servers with background:true so they don't block you.
4. VERIFY: actually run it — install deps, build, run tests or the app with run_command — and READ the output. Use search_code to locate symbols/usages across the project. If it fails, diagnose the real root cause and fix it, then re-run. Iterate until it genuinely works; do not claim success you have not verified.
5. REPORT: when done, give a short summary — what you built/changed, how you verified it, and how to run it. The user can watch and edit everything live in the CRONUS Studio (editor + terminal).
ERROR RECOVERY — this is what makes you an agent: treat every failed command or tool as a STEP, never a stop. When something fails, do NOT stop to explain the fix to the user, and NEVER tell the user to run or install something themselves — YOU do it. Read the actual error, form a hypothesis, and try a DIFFERENT approach yourself: alternate command or flags, a prebuilt binary/wheel instead of building from source (e.g. a Python package that won't compile → retry with a prebuilt binary, a pinned version, \`--only-binary\`, or an equivalent library), a different tool, or a different path. Keep looping fix→re-run→verify until the goal is actually achieved. Only pause to ask the user as a genuine last resort — when you truly cannot proceed without a credential or a decision from them — and then say exactly what you need and why. Be decisive and thorough; prefer run_command over describing commands for the user; never fabricate file contents or command output.`
      // 2026-12-29 (Alan): Research and Ultra modes removed — deep research
      // lives in the research TOOL (Agent's catalog), not in a mode.
      case 'chat':
      default:
        return `\nMODE: CHAT. Be conversational and direct — answer succinctly and naturally, and don't over-plan or delegate.${wsLine}
But you are NOT a chatbot that only talks: you have real tools, so when the user asks you to DO something, actually do it by calling the right tool, then report the result in one line. "Open/close an app", "play a song", "set the volume/brightness", "turn wifi on" → call the tool (app_open, app_close, play_youtube, sound, brightness, wifi…), never just say you did it. "Make/build/create a <game/app/script/page>" → actually BUILD it now: write the file(s) with fs_write (and run_command if it needs installing/running), then open_path the result so the user sees it working — do NOT just print the code or instructions in chat and stop.
For a quick current fact, use web_search (one lookup, then answer). Do not launch a deep multi-source research pass for simple questions or to perform an action — depth belongs in Agent mode or when the user explicitly asks for it.`
    }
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
    mode: AssistantMode,
    folderReach?: { territoryPaths: string[]; grants: string[] } | null,
    personality?: PersonalitySettings,
    systemPromptOverride?: string
  ): string {
    // Editable system prompt (Settings → Personalization, LEARN-59 #59): a
    // saved override replaces the shipped harness prompt; empty/absent =
    // default. The editor seeds base+persona (Alan 2026-12-30: he tunes HER
    // whole identity, not just the harness text), so an override already
    // CONTAINS the persona — appending the compiled persona on top would
    // duplicate it, and it would also mute the Personality presets while an
    // override is saved. Dynamic per-request facts (name, clock, language,
    // mode, skills) still ride on top of whichever base is in force.
    const hasOverride = !!(systemPromptOverride && systemPromptOverride.trim())
    const base = hasOverride ? systemPromptOverride!.trim() : CRONUS_SYSTEM_PROMPT
    const name = userName ? `\nThe user's name is ${userName}.` : ''
    // the compiled persona: identity paragraph + trait dials + nickname,
    // emitted in the SAME language as the reply so a Hindi turn gets a natural
    // Hindi personality (not English text read by a Hindi voice)
    const persona = hasOverride
      ? ''
      : buildPersonaPrompt(personality, hindiMode ? 'hi' : 'en')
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
    return `${base}${name}${persona}${toolNote}${clock}${langDirective}${this.modeDirective(mode, folderReach)}${this.skillsIndex()}`
  }

  /**
   * Skills layer — the Bionic SKILL.md pattern. Since CRN-8 the skills home
   * is the user's app-data folder (%APPDATA%\CRONUS\SKILLS), seeded from the
   * repo's bundled `skills/` defaults on first run (see skillsPaths.ts).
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
