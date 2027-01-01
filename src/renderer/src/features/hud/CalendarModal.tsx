import { useEffect, useMemo, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { DEFAULT_NTFY_TOPIC } from '@shared/types'
import type { ScheduleFireMeta, ScheduleMeta } from '@shared/types'
import { useUIStore } from '@/core/stores/useUIStore'

// Calendar view (Alan's GO 2026-12-29): a REAL month calendar, centered, with
// the fire-log receipts on their days. Plan + rulings:
// D:\SashasFolder\board-docs\CRN\CRN-calendar-view-build-plan.md
// Words-not-glyphs: Prev / Next / Today are word buttons.

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

/** 7-column month matrix, leading/trailing pads as null (Sunday-first) */
function monthMatrix(year: number, month: number): (Date | null)[] {
  const first = new Date(year, month, 1)
  const daysInMonth = new Date(year, month + 1, 0).getDate()
  const cells: (Date | null)[] = []
  for (let i = 0; i < first.getDay(); i++) cells.push(null)
  for (let d = 1; d <= daysInMonth; d++) cells.push(new Date(year, month, d))
  while (cells.length % 7 !== 0) cells.push(null)
  return cells
}

function timeOf(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

function dateOf(iso: string): string {
  return new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' })
}

/** receipt outcome colors — clean emerald, error red, dispatched amber */
const OUTCOME_DOT: Record<ScheduleFireMeta['status'], string> = {
  clean: 'bg-emerald-400',
  error: 'bg-red-400',
  interrupted: 'bg-orange-500',
  dispatched: 'bg-amber-300'
}

const NAV_BTN =
  'rounded-lg border border-white/10 px-3 py-1.5 font-ui text-[11px] font-bold uppercase tracking-widest text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body'

export function CalendarModal(): React.JSX.Element {
  const activePanel = useUIStore((s) => s.activePanel)
  const setPanel = useUIStore((s) => s.setPanel)
  const open = activePanel === 'calendar'

  const [tab, setTab] = useState<'month' | 'list'>('month')
  const [view, setView] = useState(() => {
    const t = new Date()
    return { year: t.getFullYear(), month: t.getMonth() }
  })
  const [selected, setSelected] = useState<Date | null>(null)
  const [items, setItems] = useState<ScheduleMeta[]>([])
  const [fires, setFires] = useState<ScheduleFireMeta[]>([])
  // quick-add (the popup's form lives here too — Alan's, kept)
  const [label, setLabel] = useState('')
  const [when, setWhen] = useState('')
  const [daily, setDaily] = useState(false)
  // CRN-23: three-mode calendar events — what the event does when it fires
  const [mode, setMode] = useState<'chat' | 'notify' | 'both'>('chat')
  const [topic, setTopic] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  // fresh pull every time the modal opens — never show a stale month
  useEffect(() => {
    if (!open) return
    void window.cronus.schedules.list().then(setItems)
    void window.cronus.schedules.fires().then(setFires)
    const t = new Date()
    setView({ year: t.getFullYear(), month: t.getMonth() })
    setSelected(t)
    setTab('month')
    setError('')
  }, [open])

  // ESC closes (capture-free — nothing else owns the key while this is open)
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setPanel('none')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, setPanel])

  const cells = useMemo(() => monthMatrix(view.year, view.month), [view])
  const monthLabel = new Date(view.year, view.month, 1).toLocaleDateString([], {
    month: 'long',
    year: 'numeric'
  })

  const shiftMonth = (delta: number): void => {
    setView((v) => {
      const d = new Date(v.year, v.month + delta, 1)
      return { year: d.getFullYear(), month: d.getMonth() }
    })
    setSelected(null)
  }

  const goToday = (): void => {
    const t = new Date()
    setView({ year: t.getFullYear(), month: t.getMonth() })
    setSelected(t)
  }

  const dayUpcoming = (day: Date): ScheduleMeta[] =>
    items.filter((s) => s.enabled && s.kind === 'oneshot' && sameDay(new Date(s.nextFireAt), day))
  const dayFires = (day: Date): ScheduleFireMeta[] =>
    fires.filter((f) => sameDay(new Date(f.firedAt), day))
  const dailies = items.filter((s) => s.enabled && s.kind === 'daily')

  const cancel = async (id: number): Promise<void> => {
    await window.cronus.schedules.cancel(id)
    setItems((prev) => prev.filter((s) => s.id !== id))
  }

  const add = async (): Promise<void> => {
    const l = label.trim()
    const w = when.trim()
    if (!l || !w || busy) return
    setBusy(true)
    setError('')
    try {
      await window.cronus.schedules.add(l, l, w, daily, mode, topic.trim())
      setLabel('')
      setWhen('')
      setDaily(false)
      setMode('chat')
      setTopic('')
      setItems(await window.cronus.schedules.list())
    } catch (e) {
      // never swallow silently — a broken bridge should be VISIBLE
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const originTag = (s: ScheduleMeta): string =>
    s.origin === 'sasha' ? 'sasha' : 'alan'

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-40 flex items-center justify-center p-6"
          style={{ background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(8px)' }}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={() => setPanel('none')}
        >
          <motion.div
            initial={{ scale: 0.97, y: 12 }}
            animate={{ scale: 1, y: 0 }}
            exit={{ scale: 0.98, opacity: 0 }}
            transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[82vh] w-[780px] flex-col rounded-2xl border border-white/10 bg-[#0c0e18]/95 shadow-2xl backdrop-blur-xl"
          >
            {/* header: title + Month/List toggle + close */}
            <div className="flex items-center justify-between border-b border-white/5 px-5 py-3.5">
              <div className="flex items-center gap-4">
                <h2 className="font-display text-sm font-bold uppercase tracking-[0.3em] text-body">
                  Calendar
                </h2>
                <div className="flex gap-1 rounded-lg border border-white/10 p-0.5">
                  {(['month', 'list'] as const).map((t) => (
                    <button
                      key={t}
                      onClick={() => setTab(t)}
                      className={`rounded-md px-3 py-1 font-ui text-[11px] font-bold uppercase tracking-widest transition-colors ${
                        tab === t
                          ? 'bg-white/10 text-[var(--accent-bright)]'
                          : 'text-dim hover:text-body'
                      }`}
                    >
                      {t === 'month' ? 'Month' : 'List'}
                    </button>
                  ))}
                </div>
              </div>
              <button
                onClick={() => setPanel('none')}
                className="rounded-md px-2 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
              >
                ESC
              </button>
            </div>

            <div className="smooth-scroll min-h-0 flex-1 overflow-y-auto p-5">
              {tab === 'month' ? (
                <div className="flex flex-col gap-4">
                  {/* nav row: Prev / Today / Next + the month */}
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <button onClick={() => shiftMonth(-1)} className={NAV_BTN}>
                        Prev
                      </button>
                      <button onClick={goToday} className={NAV_BTN}>
                        Today
                      </button>
                      <button onClick={() => shiftMonth(1)} className={NAV_BTN}>
                        Next
                      </button>
                    </div>
                    <span className="font-display text-sm font-bold uppercase tracking-[0.25em] text-body">
                      {monthLabel}
                    </span>
                  </div>

                  {/* the grid */}
                  <div className="grid grid-cols-7 gap-1">
                    {WEEKDAYS.map((w) => (
                      <div
                        key={w}
                        className="px-1 pb-1 text-center font-ui text-[10px] uppercase tracking-widest text-dim"
                      >
                        {w}
                      </div>
                    ))}
                    {cells.map((day, i) => {
                      if (!day) return <div key={`pad-${i}`} />
                      const isToday = sameDay(day, new Date())
                      const isSelected = selected != null && sameDay(day, selected)
                      const up = dayUpcoming(day)
                      const frs = dayFires(day)
                      return (
                        <button
                          key={`${day.getFullYear()}-${day.getMonth()}-${day.getDate()}`}
                          onClick={() => setSelected(day)}
                          className={`flex min-h-[78px] flex-col gap-1 rounded-lg border p-1.5 text-left transition-colors ${
                            isSelected
                              ? 'border-[var(--accent-dim)] bg-white/5'
                              : 'border-white/5 hover:border-white/10'
                          }`}
                        >
                          <span
                            className={`font-mono text-[11px] ${
                              isToday ? 'font-bold text-[var(--accent-bright)]' : 'text-dim'
                            }`}
                          >
                            {day.getDate()}
                          </span>
                          {up.slice(0, 2).map((s) => (
                            <span
                              key={s.id}
                              className="truncate rounded bg-white/5 px-1 py-0.5 font-ui text-[9px] text-body"
                              title={`${originTag(s)} — ${s.label} at ${timeOf(s.nextFireAt)}`}
                            >
                              {s.label}
                            </span>
                          ))}
                          {up.length > 2 && (
                            <span className="font-ui text-[9px] text-dim">
                              +{up.length - 2} more
                            </span>
                          )}
                          {/* quiet markers: one dot per fired receipt (outcome
                              colored), one dim dot when daily jobs run */}
                          <span className="mt-auto flex gap-0.5">
                            {frs.map((f) => (
                              <span
                                key={f.id}
                                className={`h-1.5 w-1.5 rounded-full ${OUTCOME_DOT[f.status]}`}
                                title={`${f.label} — ${f.status}`}
                              />
                            ))}
                            {dailies.length > 0 && (
                              <span
                                className="h-1.5 w-1.5 rounded-full bg-white/20"
                                title={dailies.map((d) => d.label).join(', ')}
                              />
                            )}
                          </span>
                        </button>
                      )
                    })}
                  </div>

                  {/* selected-day detail */}
                  {selected && (
                    <div className="rounded-xl border border-white/5 bg-white/[0.02] p-4">
                      <h3 className="mb-2 font-ui text-xs font-bold uppercase tracking-widest text-dim">
                        {selected.toLocaleDateString([], {
                          weekday: 'long',
                          month: 'long',
                          day: 'numeric'
                        })}
                      </h3>
                      {dayUpcoming(selected).length === 0 &&
                        dayFires(selected).length === 0 &&
                        dailies.length === 0 ? (
                        <p className="font-ui text-xs text-dim">Nothing on this day.</p>
                      ) : (
                        <div className="flex flex-col gap-2">
                          {dayUpcoming(selected).map((s) => (
                            <div
                              key={s.id}
                              className="flex items-baseline justify-between gap-2"
                            >
                              <span className="truncate font-ui text-xs text-body">
                                <span className="font-mono text-[9px] uppercase tracking-widest text-dim">
                                  {originTag(s)}{' '}
                                </span>
                                {s.label}
                              </span>
                              <span className="tabular shrink-0 font-mono text-[10px] text-dim">
                                {timeOf(s.nextFireAt)}
                              </span>
                            </div>
                          ))}
                          {dailies.map((s) => (
                            <div
                              key={s.id}
                              className="flex items-baseline justify-between gap-2"
                            >
                              <span className="truncate font-ui text-xs text-body">
                                <span className="font-mono text-[9px] uppercase tracking-widest text-dim">
                                  {originTag(s)} daily{' '}
                                </span>
                                {s.label}
                              </span>
                              <span className="tabular shrink-0 font-mono text-[10px] text-dim">
                                {timeOf(s.nextFireAt)}
                              </span>
                            </div>
                          ))}
                          {dayFires(selected).map((f) => (
                            <div
                              key={f.id}
                              className="flex items-baseline justify-between gap-2"
                            >
                              <span className="truncate font-ui text-xs text-body" title={f.prompt}>
                                <span
                                  className={`mr-1.5 inline-block h-1.5 w-1.5 rounded-full ${OUTCOME_DOT[f.status]}`}
                                />
                                {f.label}
                              </span>
                              <span className="tabular shrink-0 font-mono text-[10px] text-dim">
                                {timeOf(f.firedAt)} · {f.status}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                /* ── LIST tab: upcoming + history + the quick-add form ── */
                <div className="flex flex-col gap-5">
                  <div>
                    <h3 className="mb-2 font-ui text-xs font-bold uppercase tracking-widest text-dim">
                      Upcoming
                    </h3>
                    {items.filter((s) => s.enabled).length === 0 ? (
                      <p className="font-ui text-xs text-dim">Nothing scheduled.</p>
                    ) : (
                      <div className="flex flex-col gap-1.5">
                        {items
                          .filter((s) => s.enabled)
                          .map((s) => (
                            <div
                              key={s.id}
                              className="flex items-center justify-between gap-2 rounded-lg border border-white/5 bg-white/[0.03] px-3 py-2"
                            >
                              <div className="min-w-0">
                                <p className="truncate font-ui text-xs text-body" title={s.prompt}>
                                  <span className="font-mono text-[9px] uppercase tracking-widest text-dim">
                                    {originTag(s)}{' '}
                                  </span>
                                  {s.label}
                                </p>
                                <p className="font-ui text-[10px] text-dim">
                                  {s.kind === 'daily' ? 'every day' : dateOf(s.nextFireAt)} ·{' '}
                                  {timeOf(s.nextFireAt)}
                                </p>
                              </div>
                              <button
                                onClick={() => void cancel(s.id)}
                                className="shrink-0 rounded-md px-2 py-1 font-ui text-[10px] uppercase tracking-widest text-dim transition-colors hover:text-red-300"
                              >
                                Cancel
                              </button>
                            </div>
                          ))}
                      </div>
                    )}
                  </div>

                  <div>
                    <h3 className="mb-2 font-ui text-xs font-bold uppercase tracking-widest text-dim">
                      History
                    </h3>
                    {fires.length === 0 ? (
                      <p className="font-ui text-xs text-dim">No fires recorded yet.</p>
                    ) : (
                      <div className="flex flex-col gap-1.5">
                        {[...fires]
                          .reverse()
                          .slice(0, 30)
                          .map((f) => (
                            <div
                              key={f.id}
                              className="flex items-center justify-between gap-2 rounded-lg border border-white/5 bg-white/[0.03] px-3 py-2"
                            >
                              <div className="min-w-0">
                                <p className="truncate font-ui text-xs text-body" title={f.prompt}>
                                  <span
                                    className={`mr-1.5 inline-block h-1.5 w-1.5 rounded-full ${OUTCOME_DOT[f.status]}`}
                                  />
                                  {f.label}
                                </p>
                                {f.detail && (
                                  <p className="truncate font-ui text-[10px] text-red-300" title={f.detail}>
                                    {f.detail}
                                  </p>
                                )}
                              </div>
                              <span className="tabular shrink-0 font-mono text-[10px] text-dim">
                                {dateOf(f.firedAt)} · {timeOf(f.firedAt)}
                              </span>
                            </div>
                          ))}
                      </div>
                    )}
                  </div>

                  <div className="border-t border-white/10 pt-4">
                    <div className="flex items-center gap-2">
                      <input
                        value={label}
                        onChange={(e) => setLabel(e.target.value)}
                        placeholder="What is it? e.g. check on OpenCode build"
                        className="w-full rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs text-body placeholder:text-dim focus:border-white/25 focus:outline-none"
                        onKeyDown={(e) => e.key === 'Enter' && void add()}
                      />
                    </div>
                    <div className="mt-2 flex items-center gap-2">
                      <input
                        value={when}
                        onChange={(e) => setWhen(e.target.value)}
                        placeholder="in 20 min · 7am · tomorrow 07:00"
                        className="min-w-0 flex-1 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs text-body placeholder:text-dim focus:border-white/25 focus:outline-none"
                        onKeyDown={(e) => e.key === 'Enter' && void add()}
                      />
                      <label className="flex shrink-0 items-center gap-1 text-[10px] text-dim">
                        <input
                          type="checkbox"
                          checked={daily}
                          onChange={(e) => setDaily(e.target.checked)}
                          className="accent-white/40"
                        />
                        daily
                      </label>
                      <button
                        onClick={() => void add()}
                        disabled={busy}
                        className="shrink-0 rounded-lg border border-white/15 bg-white/10 px-2.5 py-1.5 text-xs text-body hover:bg-white/15 disabled:opacity-50"
                      >
                        Add
                      </button>
                    </div>
                    <div className="mt-2 flex items-center gap-2">
                      <select
                        value={mode}
                        onChange={(e) => setMode(e.target.value as typeof mode)}
                        className="min-w-0 flex-1 rounded-lg border border-white/10 bg-white/[0.04] px-1.5 py-1.5 text-[10px] text-body focus:border-white/25 focus:outline-none"
                        title="What the event does when it fires"
                      >
                        <option value="chat">run in chat</option>
                        <option value="notify">notify only</option>
                        <option value="both">run and notify</option>
                      </select>
                      {mode !== 'chat' && (
                        <input
                          value={topic}
                          onChange={(e) => setTopic(e.target.value)}
                          placeholder={`ntfy topic (default: ${DEFAULT_NTFY_TOPIC})`}
                          className="min-w-0 flex-1 rounded-lg border border-white/10 bg-white/[0.04] px-2 py-1.5 text-[10px] text-body placeholder:text-dim focus:border-white/25 focus:outline-none"
                        />
                      )}
                    </div>
                    {error && (
                      <p className="mt-2 rounded-lg border border-red-400/20 bg-red-400/10 px-2.5 py-1.5 text-[11px] text-red-300">
                        {error}
                      </p>
                    )}
                  </div>
                </div>
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}