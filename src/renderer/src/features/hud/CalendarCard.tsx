import { useEffect, useState } from 'react'
import type { ScheduleMeta } from '@shared/types'
import { useUIStore } from '@/core/stores/useUIStore'
import { StatCard } from './StatCard'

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
 * Exactly TWO entries, each tagged (Alan's amendment, same night): NEXT —
 * the soonest upcoming enabled job — and LAST — the most recently fired one.
 * Missing side reads "none". Clicking the card opens the full calendar popup.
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

  // two fixed entries: NEXT (soonest upcoming enabled job) and LAST (most
  // recently fired). Either side with nothing behind it reads "none".
  const next =
    items
      .filter((s) => s.enabled)
      .sort((a, b) => (a.nextFireAt < b.nextFireAt ? -1 : 1))[0] ?? null
  const last =
    items
      .filter((s) => s.lastFiredAt != null)
      .sort((a, b) => (a.lastFiredAt! < b.lastFiredAt! ? 1 : -1))[0] ?? null
  const rows = [
    { tag: 'Next', id: next?.id ?? -1, label: next?.label ?? 'none', when: next ? whenLabel(next.nextFireAt) : '' },
    { tag: 'Last', id: last?.id ?? -2, label: last?.label ?? 'none', when: last ? whenLabel(last.lastFiredAt!) : '' }
  ]

  return (
    <StatCard title="Calendar" delay={delay} onTap={() => setPanel('schedules')}>
      <div className="flex flex-col gap-1.5">
        {rows.map((r) => (
          <div key={`${r.tag}-${r.id}`} className="flex items-baseline justify-between gap-2">
            <span className="truncate font-ui text-xs text-body" title={r.label}>
              <span className="font-mono text-[9px] uppercase tracking-widest text-dim">
                {r.tag}{' '}
              </span>
              {r.label}
            </span>
            {r.when && (
              <span className="tabular shrink-0 font-mono text-[10px] text-dim">{r.when}</span>
            )}
          </div>
        ))}
        <span className="font-ui text-[9px] uppercase tracking-widest text-dim">
          click to open calendar
        </span>
      </div>
    </StatCard>
  )
}