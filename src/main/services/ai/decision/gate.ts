/**
 * CLAIM GATE — decision layer (BUILD-7 core build, step 3). FLAG MODE.
 *
 * At reply commit, the final text is scanned for completion claims that
 * touch a protected-registry verb. Every claim is checked against the
 * turn's tool ledger; a claim without a receipt gets a VISIBLE warning
 * attached to the reply — never silence, never a block (Alan's ruling:
 * flag first, hard-block only once the flag log proves detection is clean).
 *
 * The gate EXTENDS the in-loop phantom guard (looksLikeToolResultClaim —
 * mid-turn, tool-RESULT shape); this is the post-turn net for completion
 * claims about durable actions.
 *
 * Pure module: no electron, no services — unit-testable on node directly.
 */

import type { LedgerEntry, ToolLedger } from './ledger'
import { PROTECTED_REGISTRY, type ProtectedVerb } from './registry'

export type SettlementStatus = 'done' | 'attempted' | 'unconfirmed'

export interface ClaimVerdict {
  verb: string
  label: string
  status: SettlementStatus
  detail: string
}

/**
 * Completion-claim patterns per protected verb. Deliberately sentence-local
 * ([^.\n] keeps matches inside one clause) so "filed a ticket" doesn't trip
 * the file verbs and prose like "committed to finishing" doesn't trip git.
 *
 * Step 10 battery finding (2026-12-29): the generic nouns alone were NOT
 * enough — the real 12-28 fabrications cited the concrete object ("PROJ-2-1
 * created", "wrote skill-doc-md-convention.md") with no "ticket"/"file" word
 * in the sentence. Patterns now also match ticket-ID shapes (PREFIX-123)
 * and known file extensions, and the (?!-) lookahead keeps "ticket-workflow.md"
 * from counting as the word "ticket". Flag mode: a miss costs a false flag,
 * a gap costs a fabricated claim reaching Alan unqualified — bias to matching.
 */
const FILE_TOKEN = String.raw`\b[\w-]+\.(?:md|txt|json|ya?ml|ts|tsx|js|jsx|py|html|css|xml|csv|log)\b`
const TICKET_ID = String.raw`\b[A-Z][A-Z0-9]{1,9}-\d+\b`

const CLAIM_PATTERNS: { verb: string; pattern: RegExp }[] = [
  {
    verb: 'ticket.create',
    pattern: new RegExp(
      String.raw`\b(?:created|filed|made)\b[^.\n]*\bticket\b(?!-)` +
        `|` + String.raw`${TICKET_ID}[^.\n]*\b(?:created|filed|made)\b` +
        `|` + String.raw`\b(?:created|filed|made|did\s+(?:create|file|make))\b[^.\n]*${TICKET_ID}`,
      'i'
    )
  },
  { verb: 'ticket.update', pattern: /\b(?:updated|slimmed|rewrote|edited)\b[^.\n]*\bticket\b(?!-)/i },
  {
    verb: 'subtask.toggle',
    pattern: /\b(?:toggled|checked[- ]off|checked|marked|completed|untoggled)\b[^.\n]*\bsubtask\b(?!-)/i
  },
  {
    verb: 'file.write',
    pattern: new RegExp(
      String.raw`\b(?:wrote|saved|created)\b[^.\n]*(?:\bfile\b|` + FILE_TOKEN + `)`,
      'i'
    )
  },
  {
    verb: 'file.edit',
    pattern: new RegExp(
      String.raw`\b(?:edited|updated|changed|modified|patched)\b[^.\n]*(?:\bfile\b|` + FILE_TOKEN + `)`,
      'i'
    )
  },
  {
    verb: 'file.delete',
    pattern: /\b(?:deleted|removed|recycled)\b[^.\n]*\b(?:file|folder)\b/i
  },
  { verb: 'git.commit', pattern: /\bcommitted\b(?!\s+to\b)/i },
  {
    verb: 'git.push',
    pattern: /\bpushed\b|\bpublished\b[^.\n]*\b(?:github|repo|remote)\b/i
  }
]

function verdictFor(
  entry: ProtectedVerb,
  ledger: ToolLedger
): ClaimVerdict {
  const any = ledger.hasAny(entry.tools)
  const receipt = ledger.lastOk(entry.tools)
  if (!any) {
    return {
      verb: entry.verb,
      label: entry.label,
      status: 'unconfirmed',
      detail: `no ${entry.tools.join('/')} call executed this turn`
    }
  }
  if (!receipt) {
    return {
      verb: entry.verb,
      label: entry.label,
      status: 'attempted',
      detail: `the call ran but did not succeed (${ledger.all().filter((e) => entry.tools.includes(e.tool)).map((e) => e.status).join(', ')})`
    }
  }
  if (entry.probe) {
    const probed = ledger.probeAfter(entry.probe.tools, entry.probe.pattern, receipt)
    if (!probed) {
      return {
        verb: entry.verb,
        label: entry.label,
        status: 'unconfirmed',
        detail: `${receipt.tool} succeeded, but no ${entry.probe.description} recorded this turn`
      }
    }
  }
  return {
    verb: entry.verb,
    label: entry.label,
    status: 'done',
    detail: `${receipt.tool} ok`
  }
}

/** every registry-verb claim found in the reply, with its ledger verdict */
export function assessClaims(text: string, ledger: ToolLedger): ClaimVerdict[] {
  if (!text || !text.trim()) return []
  const verdicts: ClaimVerdict[] = []
  for (const { verb, pattern } of CLAIM_PATTERNS) {
    if (!pattern.test(text)) continue
    const entry = PROTECTED_REGISTRY.find((v) => v.verb === verb)
    if (entry) verdicts.push(verdictFor(entry, ledger))
  }
  return verdicts
}

/**
 * The FLAG line (step 3): one visible warning per claim that is NOT done.
 * Empty string when every claim carries a receipt — a clean claiming reply
 * gets no flag. Words, not glyphs.
 */
export function formatClaimFlags(text: string, ledger: ToolLedger): string {
  const lines = assessClaims(text, ledger)
    .filter((v) => v.status !== 'done')
    .map((v) => `[CLAIM FLAG] ${v.verb}: ${v.status} — ${v.detail}. Treat this claim as NOT verified.`)
  return lines.join('\n')
}

/**
 * The SETTLEMENT line (step 4): the per-turn state of EVERY claimed verb —
 * done / attempted / unconfirmed — computed from the ledger. On every
 * claiming reply, both surfaces (Alan's ruling). Replies with no claims get
 * nothing; silence is only for replies that claim nothing.
 */
export function formatSettlementLine(verdicts: ClaimVerdict[]): string {
  if (verdicts.length === 0) return ''
  const parts = verdicts.map((v) => `${v.status}: ${v.verb} (${v.detail})`)
  return '[SETTLEMENT] ' + parts.join(' | ')
}

/**
 * The decision footer emitted at reply commit: CLAIM FLAG warnings first
 * (non-done claims), then the SETTLEMENT status line. Empty when the reply
 * claims nothing. One emit block — both surfaces render it as the final
 * token delta; the persisted transcript stays clean.
 */
export function formatDecisionFooter(text: string, ledger: ToolLedger): string {
  const verdicts = assessClaims(text, ledger)
  if (verdicts.length === 0) return ''
  const blocks = [formatClaimFlags(text, ledger), formatSettlementLine(verdicts)].filter(
    (b) => b.length > 0
  )
  return blocks.join('\n')
}