/** MODEL-1f: compaction budgets derived from the ACTIVE model's context
 *  window (MODEL-1 blueprint §3.3 — "switch-model recalculates budgets
 *  immediately"; design law from Bionic: set it so we compact BEFORE the
 *  wall). PURE module — node-testable, no app imports.
 *
 *  The percentages keep Basalt's tuned 262K behavior within a few percent
 *  (the 45K overhead / 15K keep literals were tuned AT 262K), while scaling
 *  honestly for bigger windows (Ollama's 1M) and forcing compact-early
 *  behavior on small ones. Clamps stop a 1M window from inflating the
 *  verbatim tail into the budget, and stop tiny windows from computing
 *  nonsense. */

/** keep this share of the window free (OpenCode default) */
export const COMPACT_BUFFER_PCT = 0.15
/** ...but never less than 16K tokens of buffer */
export const COMPACT_BUFFER_FLOOR = 16_000
/** system prompt + tool schemas + memory recall rides OUTSIDE the history
 *  budget. Measured ~40-45K on Basalt (12/26 forensics); 17% of 262144
 *  reproduces that (44.5K). It is NOT proportional in reality (the prompt
 *  is roughly constant), hence the clamps: small windows floor at 8K
 *  (honest thrash — the prompt genuinely won't fit), huge windows cap at
 *  60K (conservative — extra room just goes to history). */
export const OVERHEAD_PCT = 0.17
const OVERHEAD_MIN = 8_000
const OVERHEAD_MAX = 60_000
/** law 2: the newest share of the window rides verbatim beside the summary.
 *  6% of 262144 = 15.7K ≈ the tuned 15K literal. */
export const KEEP_PCT = 0.06
const KEEP_MIN = 4_000
const KEEP_MAX = 30_000

export interface CompactBudgets {
  /** tokens kept free of history (COMPACT-1) */
  buffer: number
  /** tokens reserved for system prompt + tools + recall */
  overhead: number
  /** newest history tokens that ride verbatim after compaction (law 2) */
  keep: number
  /** the history budget itself: window - buffer - overhead */
  budget: number
}

export function compactBudgets(windowTokens: number): CompactBudgets {
  const w = Math.max(Math.round(windowTokens) || 0, 0)
  const buffer = Math.max(COMPACT_BUFFER_FLOOR, Math.round(w * COMPACT_BUFFER_PCT))
  const overhead = Math.min(Math.max(Math.round(w * OVERHEAD_PCT), OVERHEAD_MIN), OVERHEAD_MAX)
  const keep = Math.min(Math.max(Math.round(w * KEEP_PCT), KEEP_MIN), KEEP_MAX)
  const budget = Math.max(w - buffer - overhead, 1)
  return { buffer, overhead, keep, budget }
}