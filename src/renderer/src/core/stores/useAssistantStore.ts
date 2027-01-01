import { create, type StoreApi, type UseBoundStore } from 'zustand'
import type {
  Attachment,
  AssistantState,
  ChatMessage,
  ConversationMeta,
  ProjectFolderMeta,
  ReasoningLevel
} from '@shared/types'
import { COMPACT_NOTICE } from '@shared/types'
import { compactBudgets } from '@shared/compaction'
import { useSettingsStore } from './useSettingsStore'
import { useTokenWatchStore } from './useTokenWatchStore'
import { sound } from '@/core/sound/SoundEngine'
import { voiceSignal } from '@/core/voice/voiceSignal'
import { stageBridge } from '@/features/avatar/stage/bridge'
import { isNewChatIntent } from '@/features/chat/intents'
import { useNotificationStore } from './useNotificationStore'

/** Streaming lifecycle events, consumed by the voice sentence-chunker. */
export type AssistantEvent =
  | { type: 'delta'; text: string }
  | { type: 'done' }
  | { type: 'error' }

type AssistantEventListener = (e: AssistantEvent) => void

/**
 * HMR-safe shared singletons. In dev, React Fast Refresh re-evaluates this
 * module whenever it — or a component that imports it — is edited. If we
 * recreated the store (and the listener registry) on each re-eval, the chat UI
 * would bind to a brand-new store while the IPC + voice listeners set up once at
 * startup keep driving the ORIGINAL one. The result is the classic split:
 * replies stream to the voice pipeline but never render on screen, and the Stop
 * button never appears. Stashing everything on globalThis keeps ONE instance
 * alive for the life of the page, across any number of hot reloads.
 */
interface AssistantGlobals {
  store?: UseBoundStore<StoreApi<AssistantStore>>
  listeners: Set<AssistantEventListener>
  idCounter: number
  initialized: boolean
}
const shared: AssistantGlobals = ((
  globalThis as { __cronusAssistant?: AssistantGlobals }
).__cronusAssistant ??= { listeners: new Set(), idCounter: 0, initialized: false })

export function subscribeAssistantEvents(cb: AssistantEventListener): () => void {
  shared.listeners.add(cb)
  return () => shared.listeners.delete(cb)
}

const notify = (e: AssistantEvent): void => shared.listeners.forEach((cb) => cb(e))

export interface UIMessage extends ChatMessage {
  id: string
  error?: boolean
  /** shown in the chat but never sent to the model (a "new chat" command
   *  and her "done!") */
  ephemeral?: boolean
  /** receipt telemetry for this reply — the stats line under the bubble.
   *  Only present when the provider reported counts (Ollama). */
  usage?: {
    promptTokens: number
    /** prompt tokens of the LAST round only — the context TANK (📐 gauge).
     *  promptTokens stays the cumulative bill (⬆︎). Absent on pre-fix rows. */
    lastRoundPromptTokens?: number
    /** prompt tokens of the FIRST round only — system + tools + history, the
     *  climbing context (composer gauge). Absent on pre-fix rows. */
    firstRoundPromptTokens?: number
    completionTokens: number
    /** generation wall-clock, ns */
    durationNs: number
    /** pure generation time (first token → last token), ns — ⚡ t/s uses it
     *  when present so prefill doesn't drag the speed number down */
    genDurationNs?: number
    /** time-to-first-token for this turn, ms — renderer-measured (request
     *  dispatch → first stream delta), raw and honest incl. cold-load spin-up.
     *  Absent when no delta streamed (tool-only turns) or pre-TTFT rows. */
    ttftMs?: number
    /** context window in tokens (0 = unknown) */
    contextWindow: number
  }
  /** HANDOFF-ARCHIVE: plaintext .md export of the compaction summary this
   *  notice announces — drives the ✉ read-popup on the notice card */
  handoffPath?: string
  /** the summary itself — rendered ONLY in the ✉ popup, never as chat text
   *  (Alan's ruling 2026-12-28 v2: the card carries the one-liner + icon) */
  handoffSummary?: string
  /** CRN-9 M1: a persisted show_card visual (survives reloads) */
  card?: import('@shared/tools').CardEnvelope
  /** tool-activity card rather than a chat bubble */
  tool?: {
    callId: string
    name: string
    status: 'running' | 'ok' | 'error' | 'denied'
    summary: string
    /** which specialist agent ran it (absent = CRONUS himself) */
    agent?: string
  }
}

/** Legacy fallback: while the provider window is unknown (no receipt yet),
 *  the old fixed 30-message slice still applies. COMPACT-1 (2026-12-28,
 *  CRN-11 spine on LEARN-59) replaced it with a TOKEN budget whenever the
 *  window is known — message counts were a guess dressed as a setting. */
const CONTEXT_WINDOW = 30

/* COMPACT-1 + MODEL-1f: the history budget is measured in TOKENS and every
 * knob DERIVES from the active model's context window via compactBudgets()
 * (src/shared/compaction.ts — pure, node-tested). The old literals
 * (45K overhead / 15K keep) were tuned AT Basalt's 262K window; the shared
 * module reproduces them within a few percent at that size and scales for
 * any other brain. Switching models recalculates immediately — the window
 * is read per-request, never cached. */
/** COMPACT-7 (law 5): anti-thrash — after this many consecutive summarizer
 *  failures, stop calling the summarizer, fall back to the plain budget trim
 *  and surface one visible error. Reset on clear/newChat/switch/delete. */
const COMPACT_MAX_ATTEMPTS = 2
const estimateTokens = (s: string | undefined): number => Math.ceil((s?.length ?? 0) / 4)

/** insert an ephemeral notice bubble BEFORE the trailing empty streaming
 *  placeholder (the last message) so the notice can never intercept reply
 *  deltas from onToken — those always target the last assistant bubble */
function pushNotice(
  content: string,
  extra?: { handoffPath?: string; handoffSummary?: string }
): void {
  const msgs = [...useAssistantStore.getState().messages]
  const notice: UIMessage = {
    id: nextId(),
    role: 'assistant',
    content,
    ephemeral: true,
    ...(extra?.handoffPath ? { handoffPath: extra.handoffPath } : {}),
    ...(extra?.handoffSummary ? { handoffSummary: extra.handoffSummary } : {})
  }
  msgs.splice(Math.max(msgs.length - 1, 0), 0, notice)
  useAssistantStore.setState({ messages: msgs })
}

/** walk backwards from the newest message, keeping newest-first while it
 *  fits the budget (always keeps at least the newest message) */
function budgetTrim(messages: UIMessage[], budget: number): { kept: ChatMessage[]; used: number } {
  const kept: ChatMessage[] = []
  let used = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    const cost = estimateTokens(m.content) + 8 // +8 = per-message wire overhead (house estimator)
    if (used + cost > budget && kept.length > 0) break
    const { role, content, attachments } = m
    kept.unshift({ role, content, attachments })
    used += cost
  }
  return { kept, used }
}

/** CRN-39: persisted tool rounds become display rows — the narration bubble
 *  (EPHEMERAL: the wire rebuild re-adds it as structured assistant-tools
 *  from storage, so it must not ride again as plain text) plus one tool
 *  line per call/result. Everything else passes through. */
function toUiRows(list: ChatMessage[]): UIMessage[] {
  const rows: UIMessage[] = []
  for (const m of list) {
    if (m.toolCalls?.length) {
      if (m.content.trim()) rows.push({ ...m, id: nextId(), ephemeral: true })
      for (const c of m.toolCalls) {
        rows.push({
          id: nextId(),
          role: 'assistant',
          content: '',
          tool: { callId: c.id, name: c.name, status: 'ok', summary: c.name }
        })
      }
    } else if (m.toolResults?.length) {
      for (const r of m.toolResults) {
        rows.push({
          id: nextId(),
          role: 'assistant',
          content: '',
          tool: {
            callId: r.id,
            name: r.name,
            status: r.isError ? 'error' : 'ok',
            summary: r.result.slice(0, 160).replace(/\s+/g, ' ')
          }
        })
      }
    } else {
      rows.push({ ...m, id: nextId() })
    }
  }
  return rows
}

interface AssistantStore {
  state: AssistantState
  messages: UIMessage[]
  activeRequestId: string | null
  /** all saved chat sessions, most-recent first */
  sessions: ConversationMeta[]
  /** the session currently shown in the chat panel */
  currentSessionId: number | null
  /** COMPACT-7: consecutive summarizer failures (anti-thrash counter) */
  compactFailures: number
  /** MODEL-1e: per-session reasoning override (Bionic-style one switch).
   *  null = follow the active model's default level. NOT persisted — a new
   *  session or clear() resets it. */
  sessionReasoning: ReasoningLevel | null
  setSessionReasoning: (level: ReasoningLevel | null) => void
  /** CRN-4 SPINE 5: a one-shot brief pre-filled into the composer (e.g. "New
   *  chat in this project" seeds the project brief). Picked up by ChatPanel
   *  and cleared immediately. */
  seedInput: string | null
  setSeedInput: (text: string | null) => void
  init: () => void
  send: (text: string, attachments?: Attachment[]) => Promise<void>
  interrupt: () => void
  /** start a fresh chat (past conversations remain stored) */
  clear: () => void
  /** "start a new chat": the avatar walks over and presses New when she's on
   *  screen (else it just happens); `command` is the request, shown meanwhile */
  newChat: (command?: string) => Promise<void>
  /** her "done — fresh chat!" in the new chat (spoken with voice replies on) */
  confirmNewChat: () => void
  /** wipe every stored conversation from disk, then start fresh */
  clearAllHistory: () => Promise<void>
  setState: (state: AssistantState) => void
  /** reload the sessions list from disk */
  loadSessions: () => Promise<void>
  /** open a saved session by id */
  switchSession: (id: number) => Promise<void>
  /** delete a session; falls back to another (or a fresh one) */
  deleteSession: (id: number) => Promise<void>
  /** give a session a custom title */
  renameSession: (id: number, title: string) => Promise<void>
  /** CRN-4 SPINE 4: project folders — the session library's grouping. Folders
   *  carry abilities (territory + grants); a chat's reach comes from its folder. */
  folders: ProjectFolderMeta[]
  loadFolders: () => Promise<void>
  createFolder: (name: string, territoryPaths: string[]) => Promise<void>
  renameFolder: (id: number, name: string) => Promise<void>
  /** DESTRUCTIVE by ruling: deletes the chats inside the folder too */
  deleteFolder: (id: number) => Promise<void>
  /** file a chat into a folder (null = unfiled) */
  moveSession: (id: number, folderId: number | null) => Promise<void>
  /** SPINE 5: fresh chat filed into the folder from turn one, seeded brief */
  newChatInFolder: (folderId: number) => Promise<void>
}

const nextId = (): string => `msg-${Date.now()}-${shared.idCounter++}`

const NEW_CHAT_LINES = [
  "Done — fresh chat, clean slate. What's next?",
  'There you go, a brand-new chat!',
  "New chat's open. I'm all ears.",
  'Clean slate! What shall we talk about?'
]
const NEW_CHAT_LINES_HI = ['हो गया! नई चैट तैयार है।', 'लीजिए, नई चैट शुरू हो गई।', 'नई चैट खुल गई — बताइए, क्या करें?']

/**
 * Streaming-token coalescer. The model emits many deltas per second; naively
 * committing each one to the store re-renders the chat and — because the live
 * bubble is markdown — makes react-markdown RE-PARSE the whole growing reply on
 * every token (O(n²) over a long answer). That work runs on the same main
 * thread as the always-animating orb's R3F loop, so a long reply visibly
 * starves the orb into a multi-second stutter until streaming ends.
 *
 * Instead we buffer incoming text and commit it to the store at most once per
 * animation frame, and no more often than every FLUSH_INTERVAL_MS — so the
 * markdown re-parse happens ~25×/s regardless of token rate, leaving the frame
 * budget the orb needs. The voice pipeline still sees every token immediately
 * (see notify in onToken), so speech pacing is unaffected.
 */
let pendingDelta = ''
let flushHandle = 0
let lastFlushAt = 0
const FLUSH_INTERVAL_MS = 40

// TOKEN-WATCH: TTFT markers for the turn in flight — request dispatch time
// and the first stream delta's time. Renderer-side by design: it measures
// what the USER felt (send → first token), honest about cold-load spin-up.
let turnStartAt = 0
let firstDeltaAt = 0

// Calendar-view receipt (Alan 2026-12-29: "we receipt everything, always"):
// a fired schedule's chat turn is tracked here; onDone / onError close the
// main-process dispatched receipt with the turn's outcome. Best-effort by
// design — if the window dies mid-turn the receipt stays 'dispatched'.
let scheduledFirePending: { scheduleId: number; label: string; landedIn: string } | null = null

function commitPendingTokens(): void {
  const delta = pendingDelta
  pendingDelta = ''
  if (!delta) return
  lastFlushAt = performance.now()
  const { messages } = useAssistantStore.getState()
  const last = messages[messages.length - 1]
  // only append while the live bubble is still the open assistant reply
  if (!last || last.role !== 'assistant' || last.tool) return
  useAssistantStore.setState({
    messages: [...messages.slice(0, -1), { ...last, content: last.content + delta }]
  })
}

/** commit buffered tokens on the next frame, throttled to FLUSH_INTERVAL_MS */
function scheduleTokenFlush(): void {
  if (flushHandle) return
  flushHandle = requestAnimationFrame(() => {
    flushHandle = 0
    // too soon since the last commit → coalesce another frame's worth
    if (performance.now() - lastFlushAt < FLUSH_INTERVAL_MS) {
      scheduleTokenFlush()
      return
    }
    commitPendingTokens()
  })
}

/** flush immediately (before any handler that reads/mutates messages) */
function flushTokensNow(): void {
  if (flushHandle) {
    cancelAnimationFrame(flushHandle)
    flushHandle = 0
  }
  commitPendingTokens()
}

export const useAssistantStore: UseBoundStore<StoreApi<AssistantStore>> = (shared.store ??=
  create<AssistantStore>((set, get) => ({
  state: 'idle',
  messages: [],
  activeRequestId: null,
  sessions: [],
  folders: [],
  currentSessionId: null,
  compactFailures: 0,
  sessionReasoning: null,
  seedInput: null,

  init: () => {
    if (shared.initialized) return
    shared.initialized = true

    // restore the persisted conversation + the sessions list
    void window.cronus.history.get().then((history) => {
      if (history.length && get().messages.length === 0) {
        set({
          messages: toUiRows(history)
        })
      }
    })
    void window.cronus.sessions.active().then((id) => set({ currentSessionId: id }))
    void get().loadSessions()

    // A fired schedule becomes a REAL chat action (CRN-23 origin routing law,
    // director's words: "if it originates in a specific chat, thats where it
    // fires, if its a new request, new chat with agentic control"). Surface
    // never decides — origin does. The user prompt card appears, the reply
    // streams there, voice speaks it. (The old main-process ai.chat() path
    // synthesized its own requestId, so the store dropped every token: the
    // "silent fire" bug.)
    window.cronus.app.onScheduleFired(({ scheduleId, label, prompt, originChatId }) => {
      void (async () => {
        const startFreshAgenticChat = async (): Promise<string> => {
          const id = await window.cronus.history.new()
          set({ currentSessionId: id, messages: [], compactFailures: 0, sessionReasoning: null })
          // CRN-34: no mode to set — every turn is full agent from turn one.
          void get().loadSessions()
          return 'a fresh chat (the lane was missing — seed failure)'
        }
        // CRN-44: the unattended lane. Origin null OR the origin chat unfiled
        // means nobody is home to approve cards, so the fire routes to the
        // protected lane instead of an unfiled void. Filed origins keep the
        // CRN-23 law untouched — fires where born.
        const startInLaneOrFresh = async (): Promise<string> => {
          await get().loadFolders()
          const lane = get().folders.find((f) => f.protected)
          if (!lane) return startFreshAgenticChat()
          const id = await window.cronus.history.new()
          await window.cronus.sessions.move(id, lane.id)
          set({ currentSessionId: id, messages: [], compactFailures: 0, sessionReasoning: null })
          await get().loadSessions()
          return `the unattended lane (${lane.name})`
        }
        let landedIn: string
        if (originChatId != null) {
          // CRN-44: the origin law holds for FILED births only. An alive but
          // UNFILED origin (or a dead one) means nobody is home to approve
          // cards — the fire routes to the lane, never to an unfiled void.
          const origin = (await window.cronus.sessions.list()).find(
            (s) => s.id === originChatId
          )
          if (origin && origin.folderId != null) {
            await get().switchSession(originChatId)
            landedIn = 'its origin chat'
          } else {
            landedIn = await startInLaneOrFresh()
          }
        } else {
          landedIn = await startInLaneOrFresh()
        }
        // send() manages activeRequestId / streaming / voice end-to-end
        scheduledFirePending = { scheduleId, label, landedIn }
        void get().send(`Scheduled event "${label}": ${prompt}`)
      })()
    })

    window.cronus.tools.onEvent(({ requestId, callId, tool, status, summary, agent }) => {
      flushTokensNow() // land any buffered reply text before we reshape the list
      const messages = [...get().messages]

      if (status === 'running') {
        // only spawn a card for the request currently on screen
        if (requestId !== get().activeRequestId) return
        // close the current streaming bubble so tool cards keep
        // chronological order, then open a fresh bubble for what follows
        const last = messages[messages.length - 1]
        if (last?.role === 'assistant' && !last.tool && last.content === '') {
          messages.pop()
        }
        messages.push({
          id: nextId(),
          role: 'assistant',
          content: '',
          tool: { callId, name: tool, status, summary, agent }
        })
        messages.push({ id: nextId(), role: 'assistant', content: '' })
        set({ messages })
        return
      }

      // Completion (ok / error / denied): always resolve the matching card by
      // its unique callId — never gate on activeRequestId. A barge-in or an
      // early onDone nulls activeRequestId, and if the terminal event lands
      // after that the card would otherwise stay stuck spinning on "running".
      // Resolve the MOST-RECENT matching card (findLast) so that even if two
      // cards ever share a callId, the still-running one gets closed.
      const idx = messages.findLastIndex((m) => m.tool?.callId === callId)
      if (idx !== -1) {
        const card = messages[idx]
        messages[idx] = { ...card, tool: { ...card.tool!, status } }
        set({ messages })
      }
    })

    window.cronus.ai.onToken(({ requestId, delta }) => {
      const { activeRequestId, messages, state } = get()
      if (requestId !== activeRequestId) return
      // TOKEN-WATCH: stamp the first delta of this turn (TTFT numerator)
      if (firstDeltaAt === 0 && turnStartAt > 0) firstDeltaAt = performance.now()
      const last = messages[messages.length - 1]
      if (!last || last.role !== 'assistant' || last.tool) return
      // with voice replies the player owns the 'speaking' state — until
      // audio actually starts, streaming text is still "thinking"
      const voiceReplies = useSettingsStore.getState().settings.voice.voiceReplies
      if (!voiceReplies && state !== 'speaking') set({ state: 'speaking' })
      // buffer the text and let the UI catch up ~25×/s (see scheduleTokenFlush)
      // so a long reply's markdown re-parse can't starve the orb's frame loop;
      // the voice pipeline still hears every token immediately.
      pendingDelta += delta
      scheduleTokenFlush()
      notify({ type: 'delta', text: delta })
    })

    window.cronus.ai.onDone(({ requestId, usage, interrupted }) => {
      // eslint-disable-next-line no-console
      console.log('[cronus] ai done event — usage:', usage, 'interrupted:', interrupted, 'active:', requestId, 'mine:', get().activeRequestId)
      if (requestId !== get().activeRequestId) return
      flushTokensNow() // ensure the final buffered tokens are committed first
      // receipt: the fired schedule's turn ended — close its dispatch row.
      // CRN-23: carry the real outcome so a both-mode event's completion push
      // reports what actually happened, not a stub.
      // CRN-32 item 5: an interrupted turn (user stop / harness death) is
      // NEVER receipted as clean — honesty at the door.
      if (scheduledFirePending) {
        const { scheduleId, landedIn } = scheduledFirePending
        scheduledFirePending = null
        const lastReply = [...get().messages]
          .reverse()
          .find((m) => m.role === 'assistant' && !m.tool && !m.error && m.content !== '')
        // CRN-44 routing honesty: the receipt says WHERE the fire landed,
        // so the calendar's history layer never hides it.
        const landing = ` — landed in ${landedIn}`
        void window.cronus.schedules.receipt(
          scheduleId,
          interrupted ? 'interrupted' : 'clean',
          `${lastReply?.content.slice(0, 560) ?? ''}${lastReply?.content ? ' —' : ''}${landing}`
        )
      }
      // drop a trailing empty bubble (model ended on a tool call)
      const messages = [...get().messages]
      const last = messages[messages.length - 1]
      if (last?.role === 'assistant' && !last.tool && last.content === '') messages.pop()
      // attach the receipt telemetry to the final assistant bubble so the
      // ChatPanel can render the stats line under it
      // TOKEN-WATCH: feed the session accumulator and stamp TTFT on the
      // receipt — desktop turns only (the requestId gate above already dropped
      // portal/foreign turns)
      if (usage) {
        const ttftMs =
          turnStartAt > 0 && firstDeltaAt > turnStartAt ? firstDeltaAt - turnStartAt : undefined
        useTokenWatchStore.getState().recordTurn({ ...usage, ttftMs })
        if (
          messages[messages.length - 1]?.role === 'assistant' &&
          !messages[messages.length - 1]?.tool
        ) {
          messages[messages.length - 1] = {
            ...messages[messages.length - 1],
            usage: { ...usage, ttftMs }
          }
        }
      }
      turnStartAt = 0
      firstDeltaAt = 0
      // eslint-disable-next-line no-console
      console.log('[cronus] ai done — usage:', usage, 'attached:', messages[messages.length - 1]?.usage ?? null)
      set({
        messages,
        activeRequestId: null,
        // if speech is mid-playback, the player will land us back on idle
        state: voiceSignal.speaking ? get().state : 'idle'
      })
      notify({ type: 'done' })
      sound.play('success')
      // the first message names the session; keep the list fresh
      void get().loadSessions()
    })

    window.cronus.ai.onError(({ requestId, message }) => {
      if (requestId !== get().activeRequestId) return
      flushTokensNow() // preserve whatever partial reply had streamed in
      // receipt: the fired schedule's turn errored — close its dispatch row red
      if (scheduledFirePending) {
        const { scheduleId } = scheduledFirePending
        scheduledFirePending = null
        void window.cronus.schedules.receipt(scheduleId, 'error', message)
      }
      const { messages } = get()
      const last = messages[messages.length - 1]
      const errored: UIMessage =
        last && last.role === 'assistant' && last.content === ''
          ? { ...last, content: message, error: true }
          : { id: nextId(), role: 'assistant', content: message, error: true }
      set({
        messages:
          last && last.role === 'assistant' && last.content === ''
            ? [...messages.slice(0, -1), errored]
            : [...messages, errored],
        state: 'idle',
        activeRequestId: null
      })
      notify({ type: 'error' })
      // the notification store plays the error sound
      useNotificationStore.getState().push({
        title: 'Request failed',
        body: message.slice(0, 140),
        kind: 'error'
      })
    })
  },

  /** debug aid: dump the live receipt state — call from devtools console */
  receiptDebug: () => {
    const { messages } = get()
    const last3 = messages.slice(-3).map((m) => ({
      role: m.role,
      tool: m.tool?.status,
      empty: m.content === '',
      usage: m.usage ?? null
    }))
    // eslint-disable-next-line no-console
    console.log('[cronus] receiptDebug:', last3)
    return last3
  },

  send: async (text, attachments) => {
    const trimmed = text.trim()
    const atts = attachments?.length ? attachments : undefined
    // allow an attachment-only message (no typed text)
    if (!trimmed && !atts) return
    // she drops whatever she's playing at and comes home when you talk to her
    stageBridge.userMessage()
    if (!atts && isNewChatIntent(trimmed)) {
      await get().newChat(trimmed)
      return
    }
    // barge-in: a new message interrupts any in-flight response
    get().interrupt()

    const { settings } = useSettingsStore.getState()
    const target = settings.voice.language // the conversation language (en | hi)
    const requestId = nextId()
    const userMsgId = nextId()
    // show the message immediately (original text) so the UI is responsive
    const userMsg: UIMessage = { id: userMsgId, role: 'user', content: trimmed, attachments: atts }
    const assistantMsg: UIMessage = { id: nextId(), role: 'assistant', content: '' }
    set({
      messages: [...get().messages, userMsg, assistantMsg],
      state: 'thinking',
      activeRequestId: requestId
    })
    sound.play('activate')

    // The conversation language is authoritative: if the query is in another
    // language, translate it into `target` — the chat then shows the translated
    // query and the assistant answers in that language (text + voice).
    let content = trimmed
    const queryLang = /[ऀ-ॿ]/.test(trimmed) ? 'hi' : 'en'
    if (trimmed && queryLang !== target) {
      try {
        const t = (await window.cronus.ai.translate(trimmed, target)).trim()
        if (t) {
          content = t
          set({
            messages: get().messages.map((m) => (m.id === userMsgId ? { ...m, content } : m))
          })
        }
      } catch {
        /* translation unavailable — send the original */
      }
      // a barge-in may have superseded this request while we were translating
      if (get().activeRequestId !== requestId) return
    }

    // build history from the (translated) messages, dropping the empty
    // assistant placeholder we just added
    const candidates = get()
      .messages.filter(
        (m) =>
          !m.error &&
          !m.tool &&
          !m.ephemeral &&
          !m.notice &&
          // CRN-39: tool structures never ride as plain text — the main
          // process rebuilds them from the session record at the wire
          !m.toolCalls &&
          !m.toolResults &&
          (m.content !== '' || m.attachments?.length)
      )
    // COMPACT-1 + MODEL-1f: token-budget trim. Window = the ACTIVE library
    // model's context window (switching brains recalculates immediately);
    // the most recent provider receipt is the fallback; still unknown (fresh
    // app, no reply yet) falls back to the legacy 30-message slice.
    let history: ChatMessage[]
    const libModel = (() => {
      const lib = settings.modelLibrary
      return lib?.activeModelId ? lib.models.find((m) => m.id === lib.activeModelId) : undefined
    })()
    const windowTokens =
      (libModel && libModel.contextWindow > 0 ? libModel.contextWindow : 0) ||
      ([...candidates].reverse().find((m) => m.usage?.contextWindow)?.usage?.contextWindow ?? 0)
    if (windowTokens > 0) {
      const { buffer, budget, keep } = compactBudgets(windowTokens)
      const costs = candidates.map((m) => estimateTokens(m.content) + 8)
      const total = costs.reduce((a, b) => a + b, 0)
      if (total <= budget) {
        history = candidates.map(({ role, content, attachments }) => ({ role, content, attachments }))
      } else {
        // COMPACT-2/3 (law 2): summary + verbatim tail. The newest messages
        // that fit the derived keep budget ride verbatim; the older rest is
        // summarized into the session record by the main process.
        const { kept: tail } = budgetTrim(candidates, Math.min(budget, keep))
        const evicted = candidates.slice(0, candidates.length - tail.length)
        const evictedCost = costs.slice(0, evicted.length).reduce((a, b) => a + b, 0)
        // eslint-disable-next-line no-console
        console.info(
          `[compaction] over budget ~${total}/${budget} tokens (window ${windowTokens}) — ` +
            `summarizing ${evicted.length} messages (~${evictedCost} tokens), ` +
            `keeping ${tail.length} verbatim`
        )
        if (get().compactFailures >= COMPACT_MAX_ATTEMPTS) {
          // law 5 anti-thrash: the summarizer keeps failing — plain trim only
          history = budgetTrim(candidates, budget).kept
          pushNotice(
            'Compaction keeps failing, so I fell back to a plain trim — older messages stay stored ' +
              'in the session record but were left out of this request.'
          )
        } else {
          let ok = false
          let errMsg = ''
          let summary = ''
          let archivePath = ''
          try {
            const res = await window.cronus.ai.compact(
              evicted.map((m) => ({ role: m.role, content: m.content }))
            )
            ok = res.ok
            errMsg = res.error ?? ''
            summary = res.summary ?? ''
            archivePath = res.archivePath ?? ''
          } catch (err) {
            errMsg = err instanceof Error ? err.message : String(err)
          }
          // a barge-in may have superseded this request while summarizing
          if (get().activeRequestId !== requestId) return
          if (ok) {
            set({ compactFailures: 0 })
            // TOKEN-WATCH: count it on the session gauge
            useTokenWatchStore.getState().recordCompact()
            history = tail
            // Alan's ruling 2026-12-28 v2 SUPERSEDES ef5715b: the card in
            // the chat carries ONLY the locked one-liner + the ✉ icon — the
            // summary lives in the popup and the persistent per-session
            // card, never populated as chat text.
            pushNotice(COMPACT_NOTICE, {
              handoffPath: archivePath || undefined,
              handoffSummary: summary || undefined
            })
          } else {
            const failures = get().compactFailures + 1
            set({ compactFailures: failures })
            history = budgetTrim(candidates, budget).kept
            if (failures >= COMPACT_MAX_ATTEMPTS) {
              pushNotice(
                `Compaction failed (${errMsg || 'summarizer error'}) — falling back to a plain trim. ` +
                  'Older messages stay stored in the session record.'
              )
            }
          }
        }
      }
    } else {
      history = candidates
        .map(({ role, content, attachments }) => ({ role, content, attachments }))
        .slice(-CONTEXT_WINDOW)
    }

    // NUKE (2026-12-28): no provider/model on the wire anymore — the main
    // process routes through the Model Library's active brain.
    // TOKEN-WATCH: start the TTFT clock at dispatch, not at send() — the
    // translate hop and compaction must not inflate it
    turnStartAt = performance.now()
    firstDeltaAt = 0
    await window.cronus.ai.chat({
      requestId,
      messages: history,
      // CRN-34: no mode on the wire anymore — every turn is full agent.
      // MODEL-1e: the session's reasoning override rides every request
      reasoning: get().sessionReasoning ?? undefined
    })
  },

  interrupt: () => {
    flushTokensNow() // commit any buffered partial reply and drop the pending frame
    const { activeRequestId } = get()
    // abort the in-flight request if there is one, but ALWAYS land on idle —
    // Stop can also be pressed while merely speaking a finished reply (no
    // active request), and it must still reset the state so the button flips
    // back to "Send".
    if (activeRequestId) void window.cronus.ai.abort(activeRequestId)
    set({ state: 'idle', activeRequestId: null })
    notify({ type: 'error' }) // clears any queued speech
  },

  setSessionReasoning: (level) => set({ sessionReasoning: level }),

  setSeedInput: (text) => set({ seedInput: text }),

  clear: () => {
    get().interrupt()
    set({ messages: [], compactFailures: 0, sessionReasoning: null })
    // CRN-34: no mode reset — a new chat is a new chat, full agent abilities.
    void window.cronus.history.new().then((id) => {
      set({ currentSessionId: id })
      void get().loadSessions()
    })
  },

  newChat: async (command) => {
    get().interrupt()
    sound.play('activate')
    const shown = !!command && stageBridge.canAct()
    if (shown) {
      set({ messages: [...get().messages, { id: nextId(), role: 'user', content: command!, ephemeral: true }] })
    }
    const pressed = await stageBridge.newChat()
    if (!pressed) {
      get().clear()
      get().confirmNewChat()
    }
  },

  confirmNewChat: () => {
    const hi = useSettingsStore.getState().settings.voice.language === 'hi'
    const lines = hi ? NEW_CHAT_LINES_HI : NEW_CHAT_LINES
    const text = lines[Math.floor(Math.random() * lines.length)]
    set({ messages: [...get().messages, { id: nextId(), role: 'assistant', content: text, ephemeral: true }] })
    // through the same pipeline as a streamed reply: the voice speaks it
    // (with voice replies on) and her face reads it
    notify({ type: 'delta', text })
    notify({ type: 'done' })
    if (!useSettingsStore.getState().settings.voice.voiceReplies) {
      // no voice: she still says it (her lips move) for a moment
      set({ state: 'speaking' })
      setTimeout(() => {
        if (get().state === 'speaking' && !get().activeRequestId && !voiceSignal.speaking) set({ state: 'idle' })
      }, 1600)
    }
  },

  clearAllHistory: async () => {
    get().interrupt()
    set({ messages: [], sessions: [], compactFailures: 0 })
    await window.cronus.history.clearAll()
    await window.cronus.sessions.active().then((id) => set({ currentSessionId: id }))
    await get().loadSessions()
  },

  setState: (state) => set({ state }),

  loadSessions: async () => {
    const sessions = await window.cronus.sessions.list()
    set({ sessions })
  },

  switchSession: async (id) => {
    if (id === get().currentSessionId) return
    get().interrupt()
    const history = await window.cronus.sessions.switch(id)
    set({
      currentSessionId: id,
      messages: toUiRows(history),
      compactFailures: 0,
      sessionReasoning: null
    })
  },

  deleteSession: async (id) => {
    const wasCurrent = id === get().currentSessionId
    if (wasCurrent) get().interrupt()
    const { activeId, messages } = await window.cronus.sessions.delete(id)
    // only swap the visible transcript when the OPEN session was deleted
    if (wasCurrent) {
      set({
        currentSessionId: activeId,
        messages: toUiRows(messages),
        compactFailures: 0
      })
    }
    await get().loadSessions()
  },

  renameSession: async (id, title) => {
    await window.cronus.sessions.rename(id, title)
    await get().loadSessions()
  },

  // ── CRN-4 SPINE 4: project folders ────────────────────────────────
  loadFolders: async () => {
    const folders = await window.cronus.folders.list()
    set({ folders })
  },

  createFolder: async (name, territoryPaths) => {
    await window.cronus.folders.create(name, territoryPaths)
    await get().loadFolders()
  },

  renameFolder: async (id, name) => {
    await window.cronus.folders.rename(id, name)
    await get().loadFolders()
  },

  deleteFolder: async (id) => {
    const { activeId, messages } = await window.cronus.folders.delete(id)
    // the destructive delete may have taken the open chat with it — if the
    // session we were showing is gone, adopt the fallback the backend picked
    const stillThere = (await window.cronus.sessions.list()).some(
      (s) => s.id === get().currentSessionId
    )
    if (!stillThere) {
      get().interrupt()
      set({
        currentSessionId: activeId,
        messages: toUiRows(messages),
        compactFailures: 0
      })
    }
    await Promise.all([get().loadFolders(), get().loadSessions()])
  },

  moveSession: async (id, folderId) => {
    await window.cronus.sessions.move(id, folderId)
    await get().loadSessions()
  },

  /** CRN-4 SPINE 5: "New chat in this project" — a fresh session FILED into
   *  the folder (so it inherits the territory from turn one), focused, with a
   *  short project brief pre-filled in the composer. Judgment call (Alan
   *  away): the brief names the project and its territory and points at the
   *  build plan inside the folder — no separate plan-picker dialog. */
  newChatInFolder: async (folderId) => {
    get().interrupt()
    const folder = get().folders.find((f) => f.id === folderId)
    const id = await window.cronus.history.new()
    await window.cronus.sessions.move(id, folderId)
    set({
      currentSessionId: id,
      messages: [],
      compactFailures: 0,
      sessionReasoning: null
    })
    // CRN-34: no mode reset — newChatInFolder keeps the same law.
    if (folder) {
      const brief =
        `Working on the "${folder.name}" project. ` +
        (folder.territoryPaths.length
          ? `Its territory is: ${folder.territoryPaths.join(', ')} — work inside it. `
          : '') +
        `The build plan and notes for this project live inside the folder. Start by reading them before doing anything else.`
      set({ seedInput: brief })
    }
    await get().loadSessions()
  }
})))

// Self-accept HMR: with the singleton above, a hot re-eval reuses the existing
// store + listeners, so accepting here just avoids needlessly invalidating every
// importer. (Editing this file's store LOGIC still needs a manual reload to take
// effect — an acceptable dev trade-off for never desyncing the live chat.)
;(import.meta as { hot?: { accept: () => void } }).hot?.accept()
