import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { useUIStore } from '@/core/stores/useUIStore'
import { DEFAULT_NTFY_TOPIC } from '@shared/types'
import type { ScheduleMeta } from '@shared/types'

const fmtWhen = (iso: string): string => {
  const d = new Date(iso)
  const diffMs = d.getTime() - Date.now()
  if (diffMs > 0 && diffMs < 90 * 60_000) {
    const mins = Math.max(1, Math.round(diffMs / 60_000))
    return `in ${mins} min`
  }
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
}

/**
 * The Calendar popup: Cronus's scheduled timers and daily jobs. Small
 * anchored popover (NOT a full-screen modal) hung off the 📅 icon in the
 * StatusBar — browse/cancel existing schedules, and add simple ones. The
 * heavy lifting (relative times like "in 20 minutes", daily recurrence) lives
 * in the schedule_add/schedule_list agent tools; this popup is the glance
 * view plus a quick-add form.
 */
export function SchedulePopup(): React.JSX.Element {
  const activePanel = useUIStore((s) => s.activePanel)
  const setPanel = useUIStore((s) => s.setPanel)
  const open = activePanel === 'schedules'

  const [items, setItems] = useState<ScheduleMeta[]>([])
  const [label, setLabel] = useState('')
  const [when, setWhen] = useState('')
  const [daily, setDaily] = useState(false)
  // CRN-23: three-mode calendar events — what the event does when it fires
  const [mode, setMode] = useState<'chat' | 'notify' | 'both'>('chat')
  const [topic, setTopic] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!open) return
    void window.cronus.schedules.list().then(setItems)
  }, [open])

  const refresh = (): void => {
    void window.cronus.schedules.list().then(setItems)
  }

  const [error, setError] = useState('')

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
      refresh()
    } catch (e) {
      // never swallow silently — a broken bridge should be VISIBLE, not a dead Add button
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const cancel = async (id: number): Promise<void> => {
    await window.cronus.schedules.cancel(id)
    setItems((prev) => prev.filter((s) => s.id !== id))
  }

  return (
    <AnimatePresence>
      {open && (
        <>
          {/* click-away catcher — the popup itself stops propagation */}
          <motion.div
            className="fixed inset-0 z-30"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setPanel('none')}
          />
          <motion.div
            className="fixed right-3 top-12 z-40 w-80 rounded-xl border border-white/10 bg-[#0c0e18]/95 p-4 shadow-2xl backdrop-blur-xl"
            initial={{ opacity: 0, y: -8, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -6, scale: 0.98 }}
            transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
          >
            <div className="mb-3 flex items-center justify-between">
              <h3 className="font-mono text-sm tracking-wide text-body">
                📅 Calendar — timers & jobs
              </h3>
              <button
                onClick={() => setPanel('none')}
                className="rounded-md px-1.5 font-mono text-xs text-dim hover:bg-white/5 hover:text-body"
                title="Close"
              >
                ✕
              </button>
            </div>

            <div className="mb-3 space-y-2">
              {items.length === 0 && (
                <p className="text-xs text-dim">No scheduled jobs yet. Add one below — or just tell Cronus by voice: “remind me in 20 minutes”.</p>
              )}
              {items.map((s) => (
                <div
                  key={s.id}
                  className="flex items-start justify-between gap-2 rounded-lg border border-white/5 bg-white/[0.03] px-2.5 py-2"
                >
                  <div className="min-w-0">
                    <p className="truncate text-xs text-body" title={s.label}>
                      {s.label}
                    </p>
                    <p className="text-[10px] text-dim">
                      {s.kind === 'daily' ? 'every day · ' : ''}
                      {s.mode && s.mode !== 'chat' ? `${s.mode} · ` : ''}
                      {s.enabled ? `next: ${fmtWhen(s.nextFireAt)}` : 'fired'}
                      {s.lastFiredAt ? ` · last: ${fmtWhen(s.lastFiredAt)}` : ''}
                    </p>
                  </div>
                  <button
                    onClick={() => void cancel(s.id)}
                    className="shrink-0 rounded-md px-1.5 font-mono text-xs text-dim hover:bg-white/5 hover:text-red-300"
                    title="Cancel this job"
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>

            {error && (
              <p className="mb-2 rounded-lg border border-red-400/20 bg-red-400/10 px-2.5 py-1.5 text-[11px] text-red-300">
                {error}
              </p>
            )}
            <div className="space-y-2 border-t border-white/10 pt-3">
              <input
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="What is it? e.g. check on OpenCode build"
                className="w-full rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs text-body placeholder:text-dim focus:border-white/25 focus:outline-none"
                onKeyDown={(e) => e.key === 'Enter' && void add()}
              />
              <div className="flex items-center gap-2">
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
              <div className="flex items-center gap-2">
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
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  )
}