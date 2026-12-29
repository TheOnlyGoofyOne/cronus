import { app } from 'electron'
import { appendFileSync, mkdirSync, readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import type { UsageMonth } from '@shared/types'

export type { UsageMonth }

/**
 * USAGE-CARD (Alan, 2026-12-30 blueprint, decisions locked in
 * board-docs CRN\CRN-usage-card-vision.md): a monthly token ledger.
 *
 * ONE line per finished turn in `%APPDATA%\CRONUS\usage-ledgers\
 * usage-YYYY-MM.jsonl`. The month IS the filename, so rotation is free —
 * on the 1st the writer simply starts a new file; old months stay for the
 * card's month bar graph. A month the app never ran has no file, and that
 * is correct — there is nothing to catch up.
 *
 * The writer hooks AIService.finish() — the single chokepoint every turn
 * rides (desktop AND portal), so no surface can leak usage.
 */
export class UsageLedgerService {
  private get dir(): string {
    return join(app.getPath('appData'), 'CRONUS', 'usage-ledgers')
  }

  /** Append one finished turn's usage to this month's ledger. Never throws —
   *  a usage ledger must not be able to kill a chat turn. */
  record(usage: { promptTokens: number; completionTokens: number }): void {
    try {
      const now = new Date()
      const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
      mkdirSync(this.dir, { recursive: true })
      const line =
        JSON.stringify({
          at: now.toISOString(),
          in: usage.promptTokens,
          out: usage.completionTokens
        }) + '\n'
      appendFileSync(join(this.dir, `usage-${month}.jsonl`), line)
    } catch (err) {
      console.error('[usage] ledger append failed:', err)
    }
  }

  /** Every month's totals from every ledger file, oldest first — the card's
   *  face reads the newest, the hover bar graph reads them all. */
  months(): UsageMonth[] {
    const out: UsageMonth[] = []
    try {
      mkdirSync(this.dir, { recursive: true })
      for (const file of readdirSync(this.dir)) {
        const m = /^usage-(\d{4}-\d{2})\.jsonl$/.exec(file)
        if (!m) continue
        let promptTokens = 0
        let completionTokens = 0
        let turns = 0
        for (const line of readFileSync(join(this.dir, file), 'utf8').split('\n')) {
          if (!line.trim()) continue
          try {
            const row = JSON.parse(line) as { in?: unknown; out?: unknown }
            if (typeof row.in === 'number' && typeof row.out === 'number') {
              promptTokens += row.in
              completionTokens += row.out
              turns += 1
            }
          } catch {
            /* a corrupt line is skipped, never fatal */
          }
        }
        out.push({
          month: m[1],
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          turns
        })
      }
    } catch (err) {
      console.error('[usage] ledger read failed:', err)
    }
    return out.sort((a, b) => a.month.localeCompare(b.month))
  }
}