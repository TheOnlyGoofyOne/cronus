import { useEffect, useState } from 'react'
import type { MonitorWatcher } from '@shared/types'
import { StatCard } from './StatCard'

/** The three states, as colors — dots are colored divs, never glyphs. */
const DOT_COLOR: Record<MonitorWatcher['state'], string> = {
  green: '#4ade80',
  yellow: '#fbbf24',
  red: 'var(--danger)'
}

/** Friendly relative time — words, not glyphs (CalendarCard's law). */
function agoLabel(iso: string): string {
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60_000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min} min ago`
  const hrs = Math.round(min / 60)
  if (hrs < 24) return `${hrs} h ago`
  return `${Math.round(hrs / 24)} days ago`
}

/**
 * MONITOR CARD (CRN-30): the front page's first question — is everything
 * healthy? One tile per watcher from the HealthProbe (one probe source shared
 * with the watchdog cron and the brief's health line). Tap a tile to read
 * what it is, its last probe detail, and when its state last flipped.
 * Polls like the Calendar card: on mount, then every 60 seconds.
 */
export function MonitorCard({ delay = 0 }: { delay?: number }): React.JSX.Element {
  const [watchers, setWatchers] = useState<MonitorWatcher[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    const load = (): void => {
      void window.cronus.monitor
        .status()
        .then((list) => {
          if (live) setWatchers(list)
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

  const green = watchers.filter((w) => w.state === 'green').length
  const attention = watchers.length - green
  const selected = watchers.find((w) => w.id === selectedId) ?? null

  return (
    <StatCard title="Monitor" delay={delay}>
      {watchers.length === 0 ? (
        <div className="font-ui text-xs text-dim">watching…</div>
      ) : (
        <>
          <div className="tabular font-mono text-lg font-semibold text-body">
            {green}/{watchers.length}
          </div>
          <div className="font-ui text-[10px] text-dim">
            {attention === 0 ? 'all nominal' : `${attention} need${attention === 1 ? 's' : ''} attention`}
          </div>
          <div className="mt-1.5 grid grid-cols-3 gap-1">
            {watchers.map((w) => (
              <button
                key={w.id}
                type="button"
                title={w.label}
                onClick={(e) => {
                  e.stopPropagation()
                  setSelectedId((cur) => (cur === w.id ? null : w.id))
                }}
                className={`flex items-center gap-1 rounded px-1 py-0.5 text-left ${
                  selectedId === w.id ? 'bg-white/10' : 'hover:bg-white/5'
                }`}
              >
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{ background: DOT_COLOR[w.state] }}
                />
                <span className="truncate font-ui text-[9px] text-body">{w.label}</span>
              </button>
            ))}
          </div>
          {selected && (
            <div className="mt-1.5 border-t border-white/10 pt-1">
              <div className="font-ui text-[10px] font-semibold text-body">{selected.label}</div>
              <div className="font-ui text-[9px] leading-snug text-dim">{selected.detail}</div>
              {selected.lastChange && (
                <div className="tabular mt-0.5 font-mono text-[9px] text-dim">
                  state changed {agoLabel(selected.lastChange)}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </StatCard>
  )
}