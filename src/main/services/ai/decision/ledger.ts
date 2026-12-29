/**
 * TOOL LEDGER — decision layer foundation (BUILD-7 core build, step 1).
 *
 * Records every tool call that reaches the executeCalls() chokepoint, with its
 * result status. The claim gate (step 3) and settlement states (step 4) read
 * receipts from here: a completion claim is only as true as a ledger entry
 * behind it. Per-requestId, in-memory, discarded when the turn commits —
 * v1 scope per Alan's ruling; persistence is a later expansion, not a need.
 *
 * Sub-agents share the parent's requestId, so their calls land in the SAME
 * ledger — a delegate report claiming "the coder wrote the file" is checked
 * against the coder's real fs_write.
 *
 * Pure module: no electron, no services — unit-testable on node directly.
 */

export type LedgerStatus = 'ok' | 'error' | 'denied' | 'interrupted'

export interface LedgerEntry {
  callId: string
  tool: string
  /** the human summary the tool event carries (args digest) */
  summary: string
  status: LedgerStatus
  at: number
}

export class ToolLedger {
  private readonly entries: LedgerEntry[] = []

  record(entry: LedgerEntry): void {
    this.entries.push(entry)
  }

  all(): readonly LedgerEntry[] {
    return this.entries
  }

  /** any entry for a tool, regardless of status */
  hasAny(tools: string[]): LedgerEntry | undefined {
    return this.entries.find((e) => tools.includes(e.tool))
  }

  /** the LAST successful entry for any of the tools — the receipt */
  lastOk(tools: string[]): LedgerEntry | undefined {
    let found: LedgerEntry | undefined
    for (const e of this.entries) {
      if (e.status === 'ok' && tools.includes(e.tool)) found = e
    }
    return found
  }

  /** true when an entry for any tool ran and finished ok */
  okRan(tools: string[]): boolean {
    return this.lastOk(tools) !== undefined
  }

  /**
   * Probe evidence: did a call on `tool` whose summary matches `pattern`
   * run ok AFTER the given anchor entry (or at all, if no anchor)? Used for
   * paired verification — git.push requires a fresh `ls-remote` read.
   */
  probeAfter(tools: string[], pattern: RegExp, after?: LedgerEntry): boolean {
    const since = after ? after.at : 0
    return this.entries.some(
      (e) =>
        tools.includes(e.tool) && e.status === 'ok' && e.at >= since && pattern.test(e.summary)
    )
  }
}