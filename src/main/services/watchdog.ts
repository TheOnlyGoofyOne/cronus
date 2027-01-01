import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { watchdogHome } from './dataPaths'
import type { AgentMessage } from '@shared/tools'

/**
 * CRN-35 — Context Watchdog. Per-round composition telemetry at the AIService
 * wire chokepoint, so "what rides the wire" is MEASURED, not inferred.
 *
 * Scaffolding by law: every artifact here is removable in one commit
 * (delete this file + the emitter calls + watchdog\ folder). No schema, no
 * IPC surface, no UI. The flag `settings.contextWatchdog` (default ON for the
 * verification period) is the kill switch — OFF = zero overhead, zero files.
 *
 * Storage: one JSONL file per conversation at watchdog\session-<id>.jsonl
 * (app root, CRN-19 house pattern — same home as briefs\). JSONL is
 * greppable, tail-able, deletable. Reader: tools/context-watchdog-report.mjs.
 */

/** house token estimator — chars/4, the SAME estimator the window policy
 *  uses, so composition and budgets speak one language */
export const estTokens = (text: string | undefined): number =>
  Math.ceil((text?.length ?? 0) / 4)

export interface WatchdogComposition {
  /** system prompt as sent (base + recall + summary + skills + reminders) */
  system: number
  /** the split — base+reminders remainder is system − the named parts */
  systemParts: { base: number; recall: number; summary: number; skills: number }
  /** injected skill blocks: names + tokens */
  skills: { name: string; tokens: number }[]
  /** tool schemas riding the wire (JSON size — the big unaccounted block
   *  in recon before this field existed) */
  tools: number
  /** history as sent AFTER enforceWindowPolicy (baseline slice) */
  history: { count: number; byRole: Record<string, number>; tokens: number }
  /** in-turn tool exhaust (assistant-tools + tool-results pushed this turn) */
  toolResults: { count: number; tokens: number }
  /** image payloads — the vision-overload predictor (failure class 1) */
  images: { count: number; bytes: number }
}

export interface WatchdogRound {
  ts: string
  event: 'round' | 'dead-turn'
  /** conversation id — null for sub-agent rounds (requestId links them) */
  session: number | null
  requestId: string
  /** round number within the turn (1-based) */
  round: number
  /** sub-agent role when the round belongs to a delegate, absent otherwise */
  agent?: string
  /** model context window (tokens), when known */
  window: number | null
  /** compactBudgets() at turn start — null when window unknown */
  budgets: { buffer: number; overhead: number; keep: number; budget: number } | null
  composition: WatchdogComposition | null
  wire: { promptTokens: number | null; completionTokens: number | null }
  /** composition total − wire promptTokens. Wire >> composition = something
   *  unaccounted rides; wire << composition = something dropped. The bug
   *  detector that would have caught tonight's finding in minutes. */
  recon: number | null
  /** this turn's cumulative prompt tokens so far — the resend-amplification
   *  tax (cumulative vs last-round per turn) */
  cumulativePromptTokens: number | null
}

/** flag gate — missing flag = ON (verification period), explicit false = off */
export function watchdogEnabled(settings: { contextWatchdog?: boolean }): boolean {
  return settings.contextWatchdog !== false
}

/** walk a message array (baseline history OR in-turn exhaust) and total it */
function tallyMessages(messages: AgentMessage[]): {
  count: number
  byRole: Record<string, number>
  tokens: number
  toolCount: number
  toolTokens: number
  imageCount: number
  imageBytes: number
} {
  const byRole: Record<string, number> = {}
  let tokens = 0
  let toolCount = 0
  let toolTokens = 0
  let imageCount = 0
  let imageBytes = 0
  for (const m of messages) {
    byRole[m.role] = (byRole[m.role] ?? 0) + 1
    if (m.role === 'tool-results') {
      toolCount += m.results.length
      for (const r of m.results) toolTokens += estTokens(r.result)
    } else if (m.role === 'assistant-tools') {
      toolTokens += estTokens(m.text)
      toolTokens += estTokens(JSON.stringify(m.calls))
    } else {
      tokens += estTokens(m.content) + 8
    }
    if (m.role === 'user' && m.attachments?.length) {
      for (const a of m.attachments) {
        if (a.kind === 'image') {
          imageCount++
          imageBytes += a.size || Math.round((a.data?.length ?? 0) * 0.75)
        }
      }
    }
  }
  return { count: messages.length, byRole, tokens, toolCount, toolTokens, imageCount, imageBytes }
}

/** build one round's composition snapshot. `messages` is the FULL array as
 *  sent this round; `baselineLen` splits history (as sent by the window
 *  policy) from in-turn exhaust (pushed by the agent loop). */
export function composeSnapshot(args: {
  messages: AgentMessage[]
  baselineLen: number
  basePrompt: string
  recalled: string
  summarySection: string
  skillInjection: string
  /** per-skill injected block sizes — measured where the block is built */
  skillBlocks: { name: string; tokens: number }[]
  toolDefs: { name: string }[] | undefined
}): WatchdogComposition {
  const history = tallyMessages(args.messages.slice(0, args.baselineLen))
  const exhaust = tallyMessages(args.messages.slice(args.baselineLen))
  const base = estTokens(args.basePrompt)
  const recall = estTokens(args.recalled)
  const summary = estTokens(args.summarySection)
  const skillsTok = estTokens(args.skillInjection)
  return {
    system: base + recall + summary + skillsTok,
    systemParts: { base, recall, summary, skills: skillsTok },
    skills: args.skillBlocks,
    tools: args.toolDefs ? estTokens(JSON.stringify(args.toolDefs)) : 0,
    history: { count: history.count, byRole: history.byRole, tokens: history.tokens },
    toolResults: { count: history.toolCount + exhaust.toolCount, tokens: history.toolTokens + exhaust.toolTokens },
    images: { count: history.imageCount + exhaust.imageCount, bytes: history.imageBytes + exhaust.imageBytes }
  }
}

/** the single number the reconciliation delta is computed against */
export function compositionTotal(c: WatchdogComposition): number {
  return c.system + c.tools + c.history.tokens + c.toolResults.tokens
}

/** append one record to the session's JSONL. NEVER throws — the watchdog
 *  must not be able to kill the turn it is watching. */
export function recordRound(entry: WatchdogRound): void {
  try {
    const file = join(watchdogHome(), `session-${entry.session ?? 'subagent'}.jsonl`)
    appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8')
  } catch (err) {
    console.error('[watchdog] record failed (turn continues):', err)
  }
}