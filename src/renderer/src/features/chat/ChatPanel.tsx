import { useEffect, useRef, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import type { Attachment, Settings } from '@shared/types'
import type { UIMessage } from '@/core/stores/useAssistantStore'
import { useAssistantStore } from '@/core/stores/useAssistantStore'
import { useSettingsStore } from '@/core/stores/useSettingsStore'
import { useTokenWatchStore } from '@/core/stores/useTokenWatchStore'
import { fmtTokens } from '@/features/hud/UsageCard'
import { useUIStore } from '@/core/stores/useUIStore'
import { useVoiceStore } from '@/features/voice/useVoiceStore'
import { useNotificationStore } from '@/core/stores/useNotificationStore'
import { MicButton } from '@/features/voice/MicButton'
import { widgets } from '@/features/avatar/stage/widgets'
import { ToolCard } from './ToolCard'
import { CardFrame, parseCardSummary } from './CardFrame'
import { ApprovalCard } from './ApprovalCard'
import { AttachmentChips } from './AttachmentChips'
import { LIBRARY_W, LIBRARY_W_EXPANDED } from './SessionLibrary'
import { processFiles } from './attachments'
import { Glass } from '@/shared/ui/Glass'
import { StatusDot } from '@/shared/ui/StatusDot'
import { Markdown } from '@/shared/ui/Markdown'
import { BrainSwitcher, activeBrain } from './BrainSwitcher'

/** 5090-amortized local cost math (ported from the AncientWisdomChatbot): */
const COST_IN_PER_M = 0.5
const COST_OUT_PER_M = 0.85

/** CONTEXT GAUGE (director 2027-01-01, Bionic reference): ONE simple number,
 *  always visible, bottom-right of the composer — the CLIMBING context: the
 *  newest turn's FIRST-round wire size (system + tools + history — the number
 *  the watchdog logs as round-1 promptTokens). It grows every turn as the
 *  conversation grows and drops when compaction fires; in-turn tool exhaust
 *  never bounces it. (The first cut read the last-round TANK and only ever
 *  echoed the per-message receipt — the director caught it by eye the same
 *  day: "it was 20 the message before." Receipts keep the TANK; the gauge
 *  shows the climb.) Red at 85% of the window. */
function CtxGauge({ settings }: { settings: Settings }): React.JSX.Element {
  const tw = useTokenWatchStore()
  const brain = activeBrain(settings)
  const win = tw.lastContextWindow > 0 ? tw.lastContextWindow : (brain.contextWindow ?? 0)
  const ctx = tw.lastContext
  const danger = win > 0 && ctx / win >= 0.85
  return (
    <span
      title="Climbing context — the newest turn's first-round request size (system + tools + history), engine-reported. Grows every turn; drops after compaction. Red at 85% of the window."
      className={danger ? 'text-red-300' : undefined}
    >
      {win > 0 ? `Context: ${fmtTokens(ctx)} / ${fmtTokens(win)}` : 'Context: --'}
    </span>
  )
}

/** Muted stats receipt under an assistant bubble: tokens, speed, context,
 *  time, and 5090-amortized cost. Only shown when the provider reported
 *  counts (Ollama) and the "Usage Receipts" setting is on. */
function UsageLine({ usage }: { usage: NonNullable<UIMessage['usage']> }): React.JSX.Element {
  const secs = usage.durationNs / 1e9
  // ⚡ uses pure generation time (first token → last token) when the provider
  // reports it, so prompt-read (prefill) time on big contexts doesn't drag
  // the speed number down — Basalt gets to brag her real speed.
  const genSecs = usage.genDurationNs && usage.genDurationNs > 0 ? usage.genDurationNs / 1e9 : secs
  const tps = genSecs > 0 ? usage.completionTokens / genSecs : 0
  const cost =
    (usage.promptTokens / 1e6) * COST_IN_PER_M + (usage.completionTokens / 1e6) * COST_OUT_PER_M
  // 📐 = the TANK: the last round's request size — the real context fill.
  // ⬆︎ above stays the BILL (cumulative across tool rounds). Pre-fix rows
  // have no lastRoundPromptTokens; they fall back to the old (inflated)
  // number rather than showing nothing.
  const tankTokens = usage.lastRoundPromptTokens ?? usage.promptTokens
  const ctxPct = usage.contextWindow > 0 ? Math.round((tankTokens / usage.contextWindow) * 100) : 0
  const ctxMark = ctxPct >= 70 ? '🔴' : ctxPct >= 30 ? '🟠' : ''
  const ctxStr =
    usage.contextWindow > 0
      ? `📐 ${(tankTokens / 1000).toFixed(1)}k/${(usage.contextWindow / 1000).toFixed(0)}k (${ctxPct}%)${ctxMark}`
      : null
  const parts = [
    `⬆︎ ${usage.promptTokens}`,
    `⬇︎ ${usage.completionTokens}`,
    ctxStr,
    // TOKEN-WATCH: time-to-first-token rides the receipt too (approved in the
    // CRN-3 plan: card + per-turn receipt line)
    usage.ttftMs != null && usage.ttftMs > 0 ? `ttft ${(usage.ttftMs / 1000).toFixed(2)}s` : null,
    secs > 0.05 ? `⏱ ${secs.toFixed(1)}s` : null,
    tps > 0 ? `⚡ ${tps.toFixed(1)} t/s` : null,
    cost > 0 ? `💰 $${cost.toFixed(4)}` : null
  ].filter(Boolean)
  return (
    <p className="mt-0.5 text-right font-mono text-[10px] text-dim/70">{parts.join(' · ')}</p>
  )
}

/** HANDOFF-ARCHIVE: the ✉ read popup for a saved compaction handoff —
 *  renders the summary (everything after the notice divider) as markdown,
 *  plus a link that reveals the archive file in Explorer so the user can
 *  see it sitting among past handoffs. Local state only — no store. */
function HandoffPopup({
  summary,
  archivePath,
  onClose
}: {
  summary?: string
  archivePath?: string
  onClose: () => void
}): React.JSX.Element | null {
  // Escape closes — the side-chat panel can be too narrow to trust the ✕
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  if (!summary && !archivePath) return null
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 backdrop-blur-sm"
      onClick={onClose}
    >
      <motion.div
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[80vh] w-full max-w-[520px] flex-col rounded-xl border border-[var(--accent-dim)]/40 bg-[#0d0d14] p-4"
      >
        <div className="mb-2 flex shrink-0 items-center gap-2">
          <span aria-hidden className="text-base leading-none">✉</span>
          <p className="font-display text-xs uppercase tracking-[0.25em] text-body">
            Compaction handoff
          </p>
          <button
            onClick={onClose}
            title="Close (Esc or click outside also works)"
            className="ml-auto shrink-0 rounded-md px-2 py-0.5 font-ui text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
          >
            ✕
          </button>
        </div>
        <div className="smooth-scroll min-h-0 flex-1 overflow-y-auto pr-1">
          {summary ? <Markdown>{summary}</Markdown> : null}
        </div>
        {archivePath ? (
          <div className="mt-3 shrink-0 border-t border-white/5 pt-2">
            <button
              onClick={() => void window.cronus.handoffs.reveal(archivePath).catch(() => {})}
              className="rounded-md border border-[var(--accent-dim)]/40 px-2.5 py-1 font-ui text-[11px] font-semibold uppercase tracking-widest text-dim transition-colors hover:bg-white/5 hover:text-body"
            >
              Open in Explorer
            </button>
            <p className="mt-1 truncate font-mono text-[10px] text-dim/70" title={archivePath}>
              {archivePath}
            </p>
          </div>
        ) : null}
      </motion.div>
    </div>
  )
}

export function ChatPanel(): React.JSX.Element {
  const { messages, state, send, clear } = useAssistantStore()
  const sessions = useAssistantStore((s) => s.sessions)
  const currentSessionId = useAssistantStore((s) => s.currentSessionId)
  // CRN-4 SPINE 4: the ☰ side-chat list is gone — the right-rail Session
  // Library is THE session browser (ruling 10). The chat shifts left when the
  // rail is open, and the rail widens when the chat is expanded.
  // the rail only exists in the full desktop view — compact/orb never shift
  const libraryOpen = useUIStore((s) => s.libraryOpen && s.mode === 'full')
  const [expanded, setExpanded] = useState(false)
  // the library reads this to widen in lockstep with the chat
  useEffect(() => {
    useUIStore.setState({ chatExpanded: expanded })
  }, [expanded])
  /** HANDOFF-ARCHIVE: what the ✉ read popup is showing (summary + file) */
  const [handoffView, setHandoffView] = useState<{
    summary?: string
    archivePath?: string
  } | null>(null)
  /** floating "↓ Latest" pill — shown when the user scrolls away from the bottom */
  const [showLatest, setShowLatest] = useState(false)
  const { settings } = useSettingsStore()
  const voiceError = useVoiceStore((s) => s.error)
  const micMode = useVoiceStore((s) => s.micMode)
  const stopSpeech = useVoiceStore((s) => s.stopSpeech)
  const [input, setInput] = useState('')
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [dragging, setDragging] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const newRef = useRef<HTMLButtonElement>(null)
  /** stay pinned to the bottom only while the user hasn't scrolled up */
  const stickToBottom = useRef(true)
  const notify = useNotificationStore((s) => s.push)

  /* Expanded chat panel: drag-to-move + corner-resize. Same recipe as
     BrowserPanel (Alan 2026-12-31: "our chrome window already resizable,
     look there") — pointer capture, 5px click-vs-drag threshold, offset via
     transform, size via explicit width/height. No persistence (chrome
     precedent: resets on restart); settings-persist if ever wanted. */
  const [chatOffset, setChatOffset] = useState({ x: 0, y: 0 })
  const [chatSize, setChatSize] = useState<{ w: number; h: number } | null>(null)
  const chatPanelRef = useRef<HTMLDivElement>(null)
  const chatDragRef = useRef<{
    sx: number
    sy: number
    ox: number
    oy: number
    pointerId: number
    started: boolean
  } | null>(null)
  const chatResizeRef = useRef<{ sx: number; sy: number; ow: number; oh: number } | null>(null)

  /** Auto-grow the composer: fit all typed text up to the 192px (max-h-48)
   *  ceiling, then scroll internally. Alan, 2026-12-23: 'chat window expands
   *  when needed so all the text fits' — rows=1 + fixed height never grew.
   *  Ceiling raised 128->192 same day: at narrow window widths 5 lines cap
   *  clipped the bottom line mid-glyph (Alan's eyes caught it). */
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 192)}px`
  }, [input])

  /** CRN-4 SPINE 5: pick up a seeded brief ("New chat in this project") —
   *  pre-fill the composer once, then clear the seed. */
  const seedInput = useAssistantStore((s) => s.seedInput)
  useEffect(() => {
    if (!seedInput) return
    setInput(seedInput)
    useAssistantStore.getState().setSeedInput(null)
    inputRef.current?.focus()
  }, [seedInput])

  const onScroll = (): void => {
    const el = scrollRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    stickToBottom.current = distanceFromBottom < 60
    // pill appears once we're meaningfully scrolled up (more than a wheel-nudge)
    setShowLatest(distanceFromBottom > 160)
  }

  /** jump back to the newest message and re-arm auto-stick */
  const scrollToLatest = (): void => {
    const el = scrollRef.current
    if (!el) return
    stickToBottom.current = true
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    setShowLatest(false)
  }

  // the avatar can walk over and press "New" herself
  useEffect(() => {
    if (!newRef.current) return
    return widgets.register({
      id: 'chat-new',
      kind: 'button',
      el: newRef.current,
      press: () => useAssistantStore.getState().clear()
    })
  }, [])

  useEffect(() => {
    const el = scrollRef.current
    // instant jump (not smooth) so rapid streaming tokens don't stack
    // overlapping scroll animations; respect the user reading higher up
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight
  }, [messages])

  const busy = state === 'thinking' || state === 'speaking'
  const canSend = input.trim().length > 0 || attachments.length > 0

  const submit = (): void => {
    if (!canSend) return
    stickToBottom.current = true // a fresh message always scrolls into view
    setShowLatest(false)
    void send(input, attachments)
    setInput('')
    setAttachments([])
  }

  /** ingest picked / dropped / pasted files, surfacing any per-file problems */
  const addFiles = async (files: FileList | File[]): Promise<void> => {
    const { attachments: added, errors } = await processFiles(files, attachments.length)
    if (added.length) setAttachments((prev) => [...prev, ...added])
    if (errors.length) {
      notify({ title: 'Attachment', body: errors[0], kind: 'error' })
    }
  }

  const onPickFiles = (e: React.ChangeEvent<HTMLInputElement>): void => {
    if (e.target.files?.length) void addFiles(e.target.files)
    e.target.value = '' // allow re-picking the same file
  }

  const onDrop = (e: React.DragEvent): void => {
    e.preventDefault()
    setDragging(false)
    if (e.dataTransfer.files?.length) void addFiles(e.dataTransfer.files)
  }

  const onPaste = (e: React.ClipboardEvent): void => {
    const files = Array.from(e.clipboardData.files)
    if (files.length) {
      e.preventDefault()
      void addFiles(files)
    }
  }

  const removeAttachment = (id: string): void =>
    setAttachments((prev) => prev.filter((a) => a.id !== id))

  /* drag: the title bar moves the expanded panel. Buttons are excluded (the
     bar carries +New and the expand/shrink arrows) — BrowserPanel's guard. */
  const onChatDragStart = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!expanded) return
    const t = e.target as HTMLElement
    if (t.closest('button')) return
    chatDragRef.current = {
      sx: e.clientX,
      sy: e.clientY,
      ox: chatOffset.x,
      oy: chatOffset.y,
      pointerId: e.pointerId,
      started: false
    }
  }
  const onChatDragMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = chatDragRef.current
    if (!d) return
    const dx = e.clientX - d.sx
    const dy = e.clientY - d.sy
    if (!d.started) {
      if (Math.hypot(dx, dy) < 5) return // below threshold — a click, not a drag
      d.started = true
      e.currentTarget.setPointerCapture(d.pointerId)
    }
    setChatOffset({ x: d.ox + dx, y: d.oy + dy })
  }
  const onChatDragEnd = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = chatDragRef.current
    chatDragRef.current = null
    if (d?.started) {
      try {
        e.currentTarget.releasePointerCapture(d.pointerId)
      } catch {
        /* capture already gone */
      }
    }
  }

  /* resize: bottom-right corner handle, BrowserPanel's exact recipe. Min
     480x320 (the transcript needs room), max window-48 (the expanded stage
     pads px-10/py-12, so the panel never punches past the viewport edge). */
  const onChatResizeStart = (e: React.PointerEvent<HTMLDivElement>): void => {
    const r = chatPanelRef.current?.getBoundingClientRect()
    if (!r) return
    chatResizeRef.current = { sx: e.clientX, sy: e.clientY, ow: r.width, oh: r.height }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const onChatResizeMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = chatResizeRef.current
    if (!d) return
    const w = Math.max(480, Math.min(d.ow + (e.clientX - d.sx), window.innerWidth - 48))
    const h = Math.max(320, Math.min(d.oh + (e.clientY - d.sy), window.innerHeight - 48))
    setChatSize({ w, h })
  }
  const onChatResizeEnd = (): void => {
    chatResizeRef.current = null
  }

  // Esc shrinks the center-stage chat back to the side dock
  useEffect(() => {
    if (!expanded) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setExpanded(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [expanded])

  return (
    <motion.div
      className={
        expanded
          ? // pointer-events-none: the empty space around the panel lets clicks
            // fall through to the top bar / HUD underneath (they stay visible)
            'pointer-events-none absolute inset-0 z-30 flex items-center justify-center px-10 py-12 transition-[padding] duration-300'
          : `absolute bottom-[15px] right-0 top-11 z-20 flex w-[380px] flex-col transition-[right] duration-300 ${
              // gap to the open side panel is tight (Alan: 20px closer);
              // closed state keeps its screen-edge breathing room
              libraryOpen ? 'pr-3' : 'pr-6'
            }`
      }
      style={
        expanded
          ? // expanded: make room for the (widened) library instead of centering over it
            libraryOpen
            ? { paddingRight: LIBRARY_W_EXPANDED + 24 }
            : undefined
          : // docked: slide left to the rail's edge when it is open
            { right: libraryOpen ? LIBRARY_W + 8 : 0 }
      }
      initial={{ opacity: 0, x: expanded ? 0 : 40 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ delay: expanded ? 0 : 0.3, duration: 0.6, ease: [0.16, 1, 0.3, 1] }}
    >
      <Glass
        className={
          expanded
            ? // glass-thin: 10% house-dark tint + 8px blur — the orb behind
              // reads as soft ambient glow, not a distraction (Alan 2026-12-31
              // settled dial, reversing his 12-30 fully-clear ruling) + the
              // signature corner-bracket frame like every other panel
              'pointer-events-auto relative flex h-full w-[min(1080px,92vw)] flex-col overflow-hidden brackets glass-thin'
            : 'relative flex h-full flex-col overflow-hidden brackets'
        }
        ref={chatPanelRef}
        style={
          expanded
            ? {
                transform: `translate(${chatOffset.x}px, ${chatOffset.y}px)`,
                ...(chatSize ? { width: chatSize.w, height: chatSize.h } : {})
              }
            : undefined
        }
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault()
            if (!dragging) setDragging(true)
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false)
        }}
        onDrop={onDrop}
      >
        {dragging && (
          <div className="pointer-events-none absolute inset-0 z-40 grid place-items-center rounded-[inherit] border-2 border-dashed border-[var(--accent)] bg-black/70 backdrop-blur-sm">
            <p className="neon font-display text-sm uppercase tracking-[0.3em]">
              Drop to attach
            </p>
          </div>
        )}
        {/* sessions bar — Alan 2026-12-30: no library toggle here (the
            library opens/closes from its own edge arrow); expand icon stays.
            Expanded mode: glass-strip floor (same recipe as the HUD cards) so
            the title bar doesn't float bare over the orb. */}
        <div
          className={`relative flex items-center gap-2 border-b border-white/5 px-4 py-2 ${
            expanded ? 'glass-strip cursor-grab active:cursor-grabbing' : ''
          }`}
          onPointerDown={onChatDragStart}
          onPointerMove={onChatDragMove}
          onPointerUp={onChatDragEnd}
          onDoubleClick={() => {
            if (expanded) setChatOffset({ x: 0, y: 0 })
          }}
          title={expanded ? 'Drag to move — double-click to re-center' : undefined}
        >
          {/* expand/shrink arrow — Alan 2026-12-30: CONTEXT-AWARE. Docked (side)
              view keeps it top-LEFT (home base); expanded view moves it to the
              RIGHT end of the bar. */}
          {!expanded && (
            <button
              onClick={() => setExpanded(true)}
              title="Expand chat — center stage"
              className="stage-press flex shrink-0 items-center rounded-md px-2 py-1 font-ui text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
            >
              <span className="text-sm leading-none">⤡</span>
            </button>
          )}
          {/* CRN-4 SPINE 4 (ruling 10): the ☰ session list is gone — the
              right-rail library is the browser; this is a plain title now */}
          <span className="min-w-0 flex-1 truncate px-2 py-1 font-ui text-xs font-semibold text-body">
            {sessions.find((s) => s.id === currentSessionId)?.title ?? 'New chat'}
          </span>
          <button
            ref={newRef}
            onClick={clear}
            disabled={messages.length === 0}
            title="New chat"
            className="stage-press flex shrink-0 items-center gap-1 rounded-md px-2 py-1 font-ui text-xs font-semibold uppercase tracking-widest text-dim transition-colors hover:bg-white/5 hover:text-body disabled:pointer-events-none disabled:opacity-30"
          >
            <span className="text-sm leading-none">+</span> New
          </button>
          <StatusDot active={busy} />
          {expanded && (
            <button
              onClick={() => setExpanded(false)}
              title="Shrink chat (Esc)"
              className="stage-press flex shrink-0 items-center rounded-md px-2 py-1 font-ui text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
            >
              <span className="text-sm leading-none">⤢</span>
            </button>
          )}
        </div>

        {/* brain switcher (MODEL-1e) — ONE chip replaces the four provider tabs */}
        <div
          className={`flex items-center border-b border-white/5 px-4 py-2 ${
            expanded ? 'glass-strip' : ''
          }`}
        >
          <BrainSwitcher />
        </div>

        {/* transcript */}
        <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className="smooth-scroll flex-1 space-y-4 overflow-y-auto overflow-x-hidden px-4 py-4 select-text"
        >
          {messages.length === 0 && (
            <div className="flex h-full flex-col items-center justify-center gap-2.5 text-center">
              <p className="font-display text-sm uppercase tracking-[0.3em] text-body">
                CRONUS
              </p>
              <p className="max-w-[260px] font-ui text-xs text-dim">
                Ask me anything, or press <span className="neon">Ctrl+Space</span> for commands
              </p>
            </div>
          )}
          <AnimatePresence initial={false}>
            {messages
              .filter(
                (m, i) =>
                  m.tool ||
                  m.card ||
                  m.content !== '' ||
                  (m.attachments?.length ?? 0) > 0 ||
                  (i === messages.length - 1 && busy)
              )
              .map((m) =>
                m.tool ? (
                  <motion.div
                    key={m.id}
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.25 }}
                  >
                    <ToolCard tool={m.tool} />
                    {m.tool.name === 'show_card' && m.tool.status === 'ok' && (
                      <CardFrame card={parseCardSummary(m.tool.summary)} />
                    )}
                  </motion.div>
                ) : m.card ? (
                  // CRN-9 M1: persisted card — survives reloads, re-renders from
                  // the file on disk at its original position in the transcript
                  <motion.div
                    key={m.id}
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.25 }}
                  >
                    <CardFrame card={m.card} />
                  </motion.div>
                ) : (
              <motion.div
                key={m.id}
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.3 }}
                className={m.role === 'user' ? 'flex justify-end' : 'flex justify-start'}
              >
                <div
                  className={`max-w-[85%] break-words [overflow-wrap:anywhere] rounded-xl px-3.5 py-2.5 font-body text-sm leading-relaxed ${
                    m.role === 'user'
                      ? 'whitespace-pre-wrap rounded-br-sm bg-white/30 text-body'
                      : m.error
                        ? 'whitespace-pre-wrap rounded-bl-sm border border-red-500/30 text-red-300'
                        : 'rounded-bl-sm text-body'
                  }`}
                  style={
                    m.role === 'assistant' && !m.error
                      ? { background: 'color-mix(in srgb, var(--accent) 24%, transparent)' }
                      : undefined
                  }
                >
                  {m.attachments?.length ? (
                    <div className={m.content ? 'mb-2' : ''}>
                      <AttachmentChips attachments={m.attachments} />
                    </div>
                  ) : null}
                  {m.content ? (
                    m.role === 'assistant' && !m.error ? (
                      <Markdown>{m.content}</Markdown>
                    ) : (
                      m.content
                    )
                  ) : m.role === 'assistant' && !m.attachments?.length ? (
                    <span className="inline-flex gap-1">
                      {[0, 1, 2].map((i) => (
                        <motion.span
                          key={i}
                          className="h-1.5 w-1.5 rounded-full"
                          style={{ background: 'var(--accent)' }}
                          animate={{ opacity: [0.2, 1, 0.2] }}
                          transition={{ repeat: Infinity, duration: 1, delay: i * 0.18 }}
                        />
                      ))}
                    </span>
                  ) : null}
                  {m.usage &&
                  m.role === 'assistant' &&
                  settings.showUsageReceipts !== false &&
                  !m.error ? (
                    <UsageLine usage={m.usage} />
                  ) : null}
                  {m.handoffPath || m.handoffSummary ? (
                    <button
                      onClick={() =>
                        setHandoffView({
                          summary: m.handoffSummary,
                          archivePath: m.handoffPath
                        })
                      }
                      title="Read this compaction handoff (saved copy)"
                      aria-label="Read this compaction handoff"
                      className="mt-1.5 flex items-center rounded-md border border-[var(--accent-dim)]/40 px-1.5 py-0.5 text-sm leading-none transition-colors hover:bg-white/5"
                      style={{ color: 'var(--accent-bright)' }}
                    >
                      <span aria-hidden>✉</span>
                    </button>
                  ) : null}
                </div>
              </motion.div>
                )
              )}
          </AnimatePresence>
        </div>
          {/* floating jump-to-latest pill (Bionic-style). mx-auto + w-fit
              instead of left-1/2/-translate-x-1/2 so framer-motion's
              translateY doesn't clobber the centering transform. */}
          <AnimatePresence>
            {showLatest && (
              <motion.button
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 8 }}
                transition={{ duration: 0.2 }}
                onClick={scrollToLatest}
                title="Jump to the newest message"
                className="absolute bottom-3 left-0 right-0 z-10 mx-auto flex w-fit items-center gap-1 rounded-full border border-[var(--accent-dim)] px-3 py-1.5 font-ui text-[11px] font-bold uppercase tracking-widest backdrop-blur-md"
                style={{
                  background: 'color-mix(in srgb, var(--accent) 20%, rgba(0,0,0,0.6))',
                  color: 'var(--accent-bright)'
                }}
              >
                ↓ Latest
              </motion.button>
            )}
          </AnimatePresence>
        </div>

        <ApprovalCard />

        {/* HANDOFF-ARCHIVE: read popup for a saved compaction handoff */}
        {handoffView ? (
          <HandoffPopup
            summary={handoffView.summary}
            archivePath={handoffView.archivePath}
            onClose={() => setHandoffView(null)}
          />
        ) : null}

        {/* composer — expanded mode gets the glass-strip floor too (Alan) */}
        <div className={`border-t border-white/5 p-3 ${expanded ? 'glass-strip' : ''}`}>
          {/* CRN-34: the Chat/Agent toggle is dead — no types of chats. The
              composer moves up and the chat area consumes the freed space. */}
          {(voiceError || micMode === 'handsfree') && (
            <p
              className={`mb-2 px-1 font-mono text-[10px] uppercase tracking-widest ${
                voiceError ? 'text-red-300' : 'neon'
              }`}
            >
              {voiceError ?? 'Hands-free active — say "Sasha…"'}
              {voiceError?.startsWith('Microphone access is blocked.') && (
                <button
                  className="ml-2 underline hover:text-white"
                  onClick={() => void window.cronus.voice.openMicrophoneSettings().catch(() => {})}
                >
                  Open microphone settings
                </button>
              )}
            </p>
          )}
          {attachments.length > 0 && (
            <div className="mb-2">
              <AttachmentChips attachments={attachments} onRemove={removeAttachment} />
            </div>
          )}
          <div className="flex items-end gap-2">
            <MicButton />
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/png,image/jpeg,image/gif,image/webp,application/pdf,text/*,.md,.csv,.json,.xml,.yaml,.yml,.log,.py,.js,.ts,.tsx,.jsx,.html,.css,.java,.c,.cpp,.cs,.go,.rs,.rb,.php,.sh,.sql"
              onChange={onPickFiles}
              className="hidden"
            />
            <button
              onClick={() => fileInputRef.current?.click()}
              title="Attach image or document"
              className="grid h-[42px] w-[42px] shrink-0 place-items-center rounded-lg border border-white/10 bg-transparent text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-[var(--accent-bright)]"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
              </svg>
            </button>
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onPaste={onPaste}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  submit()
                }
              }}
              rows={1}
              placeholder={`Message ${activeBrain(settings).label}…`}
              className="max-h-48 min-h-[42px] flex-1 resize-none overflow-y-auto rounded-lg border border-white/10 bg-black/30 px-3 py-2.5 font-body text-sm text-body placeholder:text-dim focus:border-[var(--accent)] focus:outline-none"
            />
            {busy ? (
              <button
                onClick={stopSpeech}
                className="h-[42px] rounded-lg border border-red-400/40 px-3 font-ui text-xs font-bold uppercase tracking-widest text-red-300 transition-colors hover:bg-red-500/10"
              >
                Stop
              </button>
            ) : (
              <button
                onClick={submit}
                disabled={!canSend}
                className="h-[42px] rounded-lg px-4 font-ui text-xs font-bold uppercase tracking-widest transition-all disabled:opacity-30"
                style={{
                  background: 'color-mix(in srgb, var(--accent) 18%, transparent)',
                  border: '1px solid var(--accent-dim)',
                  color: 'var(--accent-bright)'
                }}
              >
                Send
              </button>
            )}
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2 px-1 font-mono text-[10px] text-dim">
            <span>
              {activeBrain(settings).label} · Enter to send · Shift+Enter for newline · 📎 to attach
            </span>
            <CtxGauge settings={settings} />
          </div>
        </div>
        {expanded && (
          /* resize handle — bottom-right corner, BrowserPanel's recipe
             (Alan 2026-12-31: the expanded chat must resize AND move) */
          <div
            onPointerDown={onChatResizeStart}
            onPointerMove={onChatResizeMove}
            onPointerUp={onChatResizeEnd}
            onDoubleClick={() => setChatSize(null)}
            title="Drag to resize — double-click to reset"
            className="absolute bottom-0 right-0 z-10 flex h-4 w-4 cursor-nwse-resize items-end justify-end"
          >
            <svg width="8" height="8" viewBox="0 0 8 8" className="mb-0.5 mr-0.5 text-dim">
              <path d="M7 1 L1 7 M7 4.5 L4.5 7" stroke="currentColor" strokeWidth="1" fill="none" />
            </svg>
          </div>
        )}
      </Glass>
    </motion.div>
  )
}
