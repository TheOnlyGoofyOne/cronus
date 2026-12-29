import { useEffect, useState } from 'react'
import type { ScheduleMeta } from '@shared/types'
import { useUIStore } from '@/core/stores/useUIStore'
import { StatCard, SubValue } from './StatCard'

/** Friendly relative time — words, not glyphs. Past reads "3 min ago",
 *  future reads "in 20 min"; beyond a week it falls back to a date. */
function whenLabel(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime() // positive = past
  const abs = Math.abs(diff)
  const min = Math.round(abs / 60_000)
  if (min < 1) return 'just now'
  if (min < 60) return diff > 0 ? `${min} min ago` : `in ${min} min`
  const hrs = Math.round(abs / 3_600_000)
  if (hrs < 24) return diff > 0 ? `${hrs} h ago` : `in ${hrs} h`
  const days = Math.round(abs / 86_400_000)
  if (days === 1) return diff > 0 ? 'yesterday' : 'tomorrow'
  if (days < 7) return diff > 0 ? `${days} days ago` : `in ${days} days`
  return new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' })
}

/**
 * CALENDAR CARD (Alan, 2026-12-29 blueprint): a glance at the schedule.
 * Shows the TWO MOST RECENTLY FIRED jobs; if nothing has ever fired but
 * timers/jobs are set, shows the two soonest upcoming instead — never an
 * empty card unless the board is truly empty ("No timers" quiet line).
 * Clicking the card opens the full calendar popup.
 */
export function CalendarCard({ delay = 0 }: { delay?: number }): React.JSX.Element {
  const setPanel = useUIStore((s) => s.setPanel)
  const [items, setItems] = useState<ScheduleMeta[]>([])

  useEffect(() => {
    let live = true
    const load = (): void => {
      void window.cronus.schedules
        .list()
        .then((list) => {
          if (live) setItems(list)
        })
        .catch(() => {})
    }
    load()
    const id = setInterval(load, 60_000)
    return () => {
      live = false
      clearInterval(id)
    }
  }, [])

  const fired = items
    .filter((s) => s.lastFiredAt != null)
    .sort((a, b) => (a.lastFiredAt! < b.lastFiredAt! ? 1 : -1))
    .slice(0, 2)
  const upcoming =
    fired.length === 0
      ? items
          .filter((s) => s.enabled)
          .sort((a, b) => (a.nextFireAt < b.nextFireAt ? -1 : 1))
          .slice(0, 2)
      : []
  const rows =
    fired.length > 0
      ? fired.map((s) => ({ id: s.id, label: s.label, when: whenLabel(s.lastFiredAt!) }))
      : upcoming.map((s) => ({ id: s.id, label: s.label, when: whenLabel(s.nextFireAt) }))

  return (
    <StatCard title="Calendar" delay={delay} onTap={() => setPanel('schedules')}>
      {rows.length === 0 ? (
        <SubValue>No timers or jobs yet</SubValue>
      ) : (
        <div className="flex flex-col gap-1.5">
          {rows.map((r) => (
            <div key={r.id} className="flex items-baseline justify-between gap-2">
              <span className="truncate font-ui text-xs text-body" title={r.label}>
                {r.label}
              </span>
              <span className="tabular shrink-0 font-mono text-[10px] text-dim">{r.when}</span>
            </div>
          ))}
          <span className="font-ui text-[9px] uppercase tracking-widest text-dim">
            click to open calendar
          </span>
        </div>
      )}
    </StatCard>
  )
}