import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { useUIStore } from '@/core/stores/useUIStore'
import type { ScheduleMeta } from '@shared/types'
import { EventWindow, fmtWhen, repeatText } from './EventWindow'

/**
 * The Calendar popup: Cronus's scheduled timers and daily jobs. Small
 * anchored popover (NOT a full-screen modal) hung off the calendar icon in
 * the StatusBar — the glance view of every schedule. CRN-43: creation and
 * editing moved into the event window; the popup's rows and its Add button
 * both open that window. The heavy lifting (relative times like "in 20
 * minutes", repeat parsing) lives in the schedule_add/schedule_list agent
 * tools and the service layer.
 */
export function SchedulePopup(): React.JSX.Element {
  const activePanel = useUIStore((s) => s.activePanel)
  const setPanel = useUIStore((s) => s.setPanel)
  const open = activePanel === 'schedules'

  const [items, setItems] = useState<ScheduleMeta[]>([])
  const [composeNew, setComposeNew] = useState(false)
  const [editId, setEditId] = useState<number | null>(null)

  useEffect(() => {
    if (!open) return
    void window.cronus.schedules.list().then(setItems)
  }, [open])

  const refresh = (): void => {
    void window.cronus.schedules.list().then(setItems)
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
            className="fixed right-3 top-12 z-40 w-96 rounded-xl border border-white/10 bg-[#0c0e18]/95 p-4 shadow-2xl backdrop-blur-xl"
            initial={{ opacity: 0, y: -8, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -6, scale: 0.98 }}
            transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
          >
            <div className="mb-3 flex items-center justify-between">
              <h3 className="font-mono text-sm tracking-wide text-body">
                Calendar — timers & jobs
              </h3>
              <button
                onClick={() => setPanel('none')}
                className="rounded-md px-1.5 font-mono text-xs text-dim hover:bg-white/5 hover:text-body"
                title="Close"
              >
                ESC
              </button>
            </div>

            <div className="mb-3 space-y-2">
              {items.length === 0 && (
                <p className="text-xs text-dim">
                  No scheduled jobs yet. Add one below — or just tell Cronus by
                  voice: “remind me in 20 minutes”.
                </p>
              )}
              {items.map((s) => (
                <div
                  key={s.id}
                  onClick={() => setEditId(s.id)}
                  className="flex cursor-pointer items-start justify-between gap-2 rounded-lg border border-white/5 bg-white/[0.03] px-2.5 py-2 transition-colors hover:border-white/15"
                  title={s.prompt}
                >
                  <div className="min-w-0">
                    <p className="truncate text-xs text-body">{s.label}</p>
                    <p className="text-[10px] text-dim">
                      {repeatText(s)} ·{' '}
                      {s.enabled
                        ? `next: ${fmtWhen(s.nextFireAt)}`
                        : 'fired/parked'}
                      {s.lastFiredAt ? ` · last: ${fmtWhen(s.lastFiredAt)}` : ''}
                    </p>
                  </div>
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      void cancel(s.id)
                    }}
                    className="shrink-0 rounded-md px-1.5 font-ui text-[10px] uppercase tracking-widest text-dim hover:bg-white/5 hover:text-red-300"
                    title="Cancel this job"
                  >
                    Cancel
                  </button>
                </div>
              ))}
            </div>

            <div className="border-t border-white/10 pt-3">
              <button
                onClick={() => setComposeNew(true)}
                className="w-full rounded-lg border border-white/15 bg-white/10 px-2.5 py-1.5 font-ui text-[11px] font-bold uppercase tracking-widest text-body transition-colors hover:bg-white/15"
              >
                Add event
              </button>
            </div>
          </motion.div>
        </>
      )}
      {composeNew && (
        <EventWindow
          scheduleId={null}
          onClose={() => setComposeNew(false)}
          onChanged={refresh}
        />
      )}
      {editId != null && (
        <EventWindow
          scheduleId={editId}
          onClose={() => setEditId(null)}
          onChanged={refresh}
        />
      )}
    </AnimatePresence>
  )
}