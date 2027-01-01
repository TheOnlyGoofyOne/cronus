import { create, type StoreApi, type UseBoundStore } from 'zustand'

/** TOKEN-WATCH (CRN-3 card #2, blueprint 2026-12-29): the session accumulator
 *  behind the Token Watch + Context gauge card. IN-MEMORY BY DESIGN — the
 *  plan locks "clears on restart, no persistence": this is the fuel gauge for
 *  RIGHT NOW (speed, TTFT, session totals, context fill), not a ledger. The
 *  monthly ledger is the Usage card's job (UsageLedgerService).
 *
 *  Fed from useAssistantStore's onDone (desktop turns only — portal turns
 *  ride the monthly ledger, not this session gauge). HMR-safe via the same
 *  globalThis stash pattern as useAssistantStore, so a hot reload never
 *  splits the store the card reads from the store the hooks write. */

/** one finished turn's telemetry, as the card sees it (shared Usage + TTFT) */
export interface WatchedTurn {
  promptTokens: number
  lastRoundPromptTokens?: number
  firstRoundPromptTokens?: number
  completionTokens: number
  durationNs: number
  genDurationNs?: number
  contextWindow: number
  /** time-to-first-token for the turn, ms (renderer-measured: dispatch →
   *  first stream delta). Raw and honest — includes cold-load spin-up. */
  ttftMs?: number
}

/** sparkline window: keep the last 120 turn speeds */
const SPEED_CAP = 120

interface TokenWatchState {
  turns: number
  promptTotal: number
  completionTotal: number
  /** total pure-generation nanoseconds — the avg-speed denominator */
  genNsTotal: number
  /** speed (t/s) per turn, oldest first, capped at SPEED_CAP */
  speeds: number[]
  /** the biggest single turn (in + out tokens) */
  longestTurn: number
  /** compactions this app session (renderer-driven, COMPACT path) */
  compactions: number
  lastTtftMs: number | null
  /** the newest turn's context TANK (last round's request size) */
  lastTank: number
  /** the CLIMBING context: the newest turn's FIRST-round wire size
   *  (system + tools + history) — what the composer Context gauge shows;
   *  grows every turn, never bounced by in-turn tool exhaust */
  lastContext: number
  /** the newest turn's reported context window (0 = unknown) */
  lastContextWindow: number
  recordTurn: (u: WatchedTurn) => void
  recordCompact: () => void
}

interface TokenWatchGlobals {
  store?: UseBoundStore<StoreApi<TokenWatchState>>
}
const shared = ((globalThis as { __cronusTokenWatch?: TokenWatchGlobals }).__cronusTokenWatch ??=
  {})

export const useTokenWatchStore: UseBoundStore<StoreApi<TokenWatchState>> = (shared.store ??=
  create<TokenWatchState>((set) => ({
    turns: 0,
    promptTotal: 0,
    completionTotal: 0,
    genNsTotal: 0,
    speeds: [],
    longestTurn: 0,
    compactions: 0,
    lastTtftMs: null,
    lastTank: 0,
    lastContext: 0,
    lastContextWindow: 0,

    recordTurn: (u) => {
      // pure generation time when the provider reports it (prefill must not
      // drag the speed number down — same rule as the chat receipt line)
      const genNs = u.genDurationNs && u.genDurationNs > 0 ? u.genDurationNs : u.durationNs
      const speed = genNs > 0 ? u.completionTokens / (genNs / 1e9) : 0
      set((s) => ({
        turns: s.turns + 1,
        promptTotal: s.promptTotal + u.promptTokens,
        completionTotal: s.completionTotal + u.completionTokens,
        genNsTotal: s.genNsTotal + genNs,
        speeds: [...s.speeds, speed].slice(-SPEED_CAP),
        longestTurn: Math.max(s.longestTurn, u.promptTokens + u.completionTokens),
        lastTtftMs: u.ttftMs != null ? u.ttftMs : s.lastTtftMs,
        lastTank: u.lastRoundPromptTokens ?? u.promptTokens,
        lastContext: u.firstRoundPromptTokens ?? u.lastRoundPromptTokens ?? u.promptTokens,
        lastContextWindow: u.contextWindow > 0 ? u.contextWindow : s.lastContextWindow
      }))
    },

    recordCompact: () => set((s) => ({ compactions: s.compactions + 1 }))
  })))