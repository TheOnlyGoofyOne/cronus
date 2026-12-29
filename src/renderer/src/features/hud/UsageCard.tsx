import { useEffect, useState } from 'react'
import type { UsageMonth } from '@shared/types'
import { BigValue, StatCard, SubValue } from './StatCard'

/** USAGE-CARD (Alan, 2026-12-30 blueprint — decisions LOCKED in
 *  board-docs CRN\CRN-usage-card-vision.md): the monthly token ledger card.
 *  Face: tokens this month (in + out) + cost. Hover: a simple month bar
 *  graph read from the archived ledgers. No quota, no meter — "it's just for
 *  me to see my usage for the month." */

/** Alan's 5090 running average, observed range $0.50-$0.90 (his number,
 *  symbolic — we pay electricity, not API fees). Locked 2026-12-30. */
const COST_PER_MILLION = 0.7

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function monthLabel(key: string): string {
  const [, mm] = key.split('-')
  const idx = Number(mm) - 1
  return MONTH_NAMES[idx] ?? key
}

/** exported: the Token Watch card shares the same token formatter */
export function fmtTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`
  return String(Math.round(n))
}

export function UsageCard({ delay = 0.4 }: { delay?: number }): React.JSX.Element {
  const [months, setMonths] = useState<UsageMonth[]>([])
  const [hover, setHover] = useState(false)

  useEffect(() => {
    const refresh = (): void => {
      void window.cronus.usage
        .months()
        .then(setMonths)
        .catch(() => {})
    }
    refresh()
    // live updates: EVERY finished turn (desktop or portal) emits AI_DONE
    return window.cronus.ai.onDone(() => refresh())
  }, [])

  const now = new Date()
  const thisMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
  const cur = months.find((m) => m.month === thisMonth)
  const total = cur?.totalTokens ?? 0
  const cost = (total / 1e6) * COST_PER_MILLION
  const max = Math.max(1, ...months.map((m) => m.totalTokens))

  return (
    // while hovered, the WHOLE card lifts above its siblings — the cards are
    // transformed siblings (each its own stacking context), so without this
    // the popover opens BEHIND the card below it (Alan's screenshot, 12-30).
    <div className={`relative ${hover ? 'z-50' : ''}`}>
      <StatCard title="Usage" delay={delay}>
        <div
          className="relative"
          onMouseEnter={() => setHover(true)}
          onMouseLeave={() => setHover(false)}
        >
        <BigValue>{fmtTokens(total)}</BigValue>
        <SubValue>
          ${cost.toFixed(2)} this month
          {cur ? ` · ${cur.turns} turn${cur.turns === 1 ? '' : 's'}` : ''}
        </SubValue>

        {/* hover-expand: the month bar graph — curiosity gets the popover.
            Alan 12-30: SOLID background, no transparency — the glass recipe's
            72% opacity still let the cards behind bleed through and it read
            weird over them. Same colors as the cards, just opaque. */}
        {hover && (
          <div
            className="absolute left-0 top-full z-50 mt-1.5 w-52 rounded-2xl border p-3 shadow-2xl"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--accent-dim)' }}
          >
            {months.length === 0 ? (
              <p className="font-ui text-[11px] text-dim">no usage recorded yet</p>
            ) : (
                <>
                  <div className="flex h-16 items-end gap-1.5">
                    {months.map((m) => {
                      const isCur = m.month === thisMonth
                      return (
                        <div
                          key={m.month}
                          className="flex min-w-0 flex-1 flex-col items-center gap-0.5"
                          title={`${monthLabel(m.month)} ${m.month}: ${fmtTokens(m.totalTokens)} tokens · $${((m.totalTokens / 1e6) * COST_PER_MILLION).toFixed(2)}`}
                        >
                          <div
                            className="w-full rounded-sm"
                            style={{
                              height: `${Math.max(2, (m.totalTokens / max) * 56)}px`,
                              background: isCur
                                ? 'var(--accent)'
                                : 'color-mix(in srgb, var(--accent) 30%, transparent)',
                              boxShadow: isCur ? '0 0 8px var(--glow)' : undefined
                            }}
                          />
                          <span className="font-mono text-[9px] text-dim">{monthLabel(m.month)}</span>
                        </div>
                      )
                    })}
                  </div>
                  <p className="mt-1.5 font-mono text-[9px] text-dim">
                    tokens per month · hover a bar for detail
                  </p>
                </>
              )}
            </div>
          )}
        </div>
      </StatCard>
    </div>
  )
}