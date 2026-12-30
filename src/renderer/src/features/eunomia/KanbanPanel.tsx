import { useCallback, useEffect, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { useUIStore } from '@/core/stores/useUIStore'
import { useNotificationStore } from '@/core/stores/useNotificationStore'

// CRN-18 M4: the Eunomia kanban — Alan's view into the build ledger.
// House pattern: in-app overlay (like the calendar), entered from the top bar.
// A drag between columns is a real status move on the record AND a receipt —
// the board and the database can never drift silently.

type TicketStatus = 'todo' | 'in_progress' | 'done'

interface KanbanTicket {
  number: number
  title: string
  status: string
  priority: string
  sub_done: number
  sub_total: number
}

const COLUMNS: Array<{ key: TicketStatus; label: string; accent: string }> = [
  { key: 'todo', label: 'To Do', accent: 'var(--dim, #8b93a7)' },
  { key: 'in_progress', label: 'In Progress', accent: 'var(--accent-bright, #7dd3fc)' },
  { key: 'done', label: 'Done', accent: '#34d399' }
]

const PRIORITY_DOT: Record<string, string> = {
  high: 'bg-red-400',
  medium: 'bg-amber-300',
  low: 'bg-white/30'
}

export function KanbanPanel(): React.JSX.Element {
  const activePanel = useUIStore((s) => s.activePanel)
  const setPanel = useUIStore((s) => s.setPanel)
  const open = activePanel === 'eunomia'

  const [projects, setProjects] = useState<Array<{ prefix: string; name: string; status: string }>>([])
  const [selected, setSelected] = useState<string>('')
  const [tickets, setTickets] = useState<KanbanTicket[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [dragNumber, setDragNumber] = useState<number | null>(null)
  const [overColumn, setOverColumn] = useState<TicketStatus | null>(null)

  const loadBoard = useCallback(async (prefix: string): Promise<void> => {
    if (!prefix) return
    setLoading(true)
    setError('')
    try {
      const res = await window.cronus.eunomia.board(prefix)
      if (!res.ok) throw new Error(res.error ?? 'board read refused')
      setTickets((res.tickets ?? []) as unknown as KanbanTicket[])
    } catch (e) {
      // never swallow silently — a broken bridge is VISIBLE
      setError(e instanceof Error ? e.message : String(e))
      setTickets([])
    } finally {
      setLoading(false)
    }
  }, [])

  // fresh pull every open + every project switch — never a stale board
  useEffect(() => {
    if (!open) return
    void (async () => {
      try {
        const list = await window.cronus.eunomia.projects()
        setProjects(list)
        setSelected((cur) => (cur && list.some((p) => p.prefix === cur) ? cur : list[0]?.prefix ?? ''))
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      }
    })()
  }, [open])

  useEffect(() => {
    if (open && selected) void loadBoard(selected)
  }, [open, selected, loadBoard])

  const drop = async (column: TicketStatus): Promise<void> => {
    setOverColumn(null)
    const number = dragNumber
    setDragNumber(null)
    if (number == null || !selected) return
    const ticket = tickets.find((t) => t.number === number)
    if (!ticket || ticket.status === column) return
    // optimistic paint, then the record decides — a refused move snaps back
    setTickets((ts) => ts.map((t) => (t.number === number ? { ...t, status: column } : t)))
    const res = await window.cronus.eunomia.move(selected, number, column)
    if (!res.ok) {
      useNotificationStore.getState().push({
        title: 'Eunomia refused the move',
        body: res.error ?? 'the record said no — board snapped back on next pull',
        kind: 'error'
      })
      void loadBoard(selected)
    } else {
      useNotificationStore.getState().push({
        title: 'Moved and receipted',
        body: `${selected}-${number} moved to ${column.replace('_', ' ')} — receipt on the record.`,
        kind: 'success'
      })
    }
  }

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
            className="flex max-h-[82vh] w-[980px] flex-col rounded-2xl border border-white/10 bg-[#0c0e18]/95 shadow-2xl backdrop-blur-xl"
          >
            {/* header: title + project selector + close */}
            <div className="flex items-center justify-between border-b border-white/5 px-5 py-3.5">
              <div className="flex items-center gap-4">
                <h2 className="font-display text-sm font-bold uppercase tracking-[0.3em] text-body">
                  Eunomia
                </h2>
                <span className="font-ui text-[10px] uppercase tracking-widest text-dim">
                  build ledger
                </span>
                <select
                  value={selected}
                  onChange={(e) => setSelected(e.target.value)}
                  className="rounded-lg border border-white/10 bg-black/30 px-2.5 py-1 font-ui text-[11px] font-bold uppercase tracking-widest text-body outline-none transition-colors hover:border-[var(--accent-dim)]"
                >
                  {projects.length === 0 && <option value="">no projects</option>}
                  {projects.map((p) => (
                    <option key={p.prefix} value={p.prefix}>
                      {p.prefix} — {p.name}
                    </option>
                  ))}
                </select>
                {selected && (
                  <span className="font-mono text-[10px] text-dim">
                    {tickets.length} tickets · {tickets.filter((t) => t.status === 'done').length} done
                  </span>
                )}
              </div>
              <button
                onClick={() => setPanel('none')}
                className="rounded-md px-2 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
              >
                ESC
              </button>
            </div>

            <div className="smooth-scroll min-h-0 flex-1 overflow-y-auto p-5">
              {error && (
                <div className="mb-4 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 font-ui text-[11px] text-red-300">
                  {error}
                </div>
              )}
              {loading && tickets.length === 0 ? (
                <div className="py-10 text-center font-mono text-[11px] text-dim">reading the ledger…</div>
              ) : (
                <div className="grid grid-cols-3 gap-4">
                  {COLUMNS.map((col) => {
                    const colTickets = tickets.filter((t) => t.status === col.key)
                    return (
                      <div
                        key={col.key}
                        onDragOver={(e) => {
                          e.preventDefault()
                          setOverColumn(col.key)
                        }}
                        onDragLeave={() => setOverColumn((c) => (c === col.key ? null : c))}
                        onDrop={() => void drop(col.key)}
                        className={`flex min-h-[300px] flex-col gap-2 rounded-xl border p-3 transition-colors ${
                          overColumn === col.key
                            ? 'border-[var(--accent-dim)] bg-white/5'
                            : 'border-white/5 bg-white/[0.02]'
                        }`}
                      >
                        <div className="flex items-center justify-between px-1">
                          <span
                            className="font-ui text-[10px] font-bold uppercase tracking-widest"
                            style={{ color: col.accent }}
                          >
                            {col.label}
                          </span>
                          <span className="font-mono text-[10px] text-dim">{colTickets.length}</span>
                        </div>
                        {colTickets.map((t) => {
                          const pct = t.sub_total > 0 ? Math.round((t.sub_done / t.sub_total) * 100) : 0
                          return (
                            <div
                              key={t.number}
                              draggable
                              onDragStart={() => setDragNumber(t.number)}
                              onDragEnd={() => {
                                setDragNumber(null)
                                setOverColumn(null)
                              }}
                              className={`cursor-grab rounded-lg border border-white/10 bg-[#10131f] p-2.5 transition-colors hover:border-white/20 active:cursor-grabbing ${
                                dragNumber === t.number ? 'opacity-40' : ''
                              }`}
                            >
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${PRIORITY_DOT[t.priority] ?? 'bg-white/30'}`}
                                  title={`priority: ${t.priority}`}
                                />
                                <span className="font-mono text-[10px] font-bold text-[var(--accent-bright)]">
                                  {selected}-{t.number}
                                </span>
                              </div>
                              <div className="mt-1 font-ui text-[11px] leading-snug text-body">
                                {t.title}
                              </div>
                              {t.sub_total > 0 && (
                                <div className="mt-2 flex items-center gap-2">
                                  <div className="h-1 flex-1 overflow-hidden rounded-full bg-white/10">
                                    <div
                                      className="h-full rounded-full"
                                      style={{ width: `${pct}%`, background: col.accent }}
                                    />
                                  </div>
                                  <span className="font-mono text-[9px] text-dim">
                                    {t.sub_done}/{t.sub_total}
                                  </span>
                                </div>
                              )}
                            </div>
                          )
                        })}
                        {colTickets.length === 0 && (
                          <div className="flex flex-1 items-center justify-center font-ui text-[10px] text-dim">
                            drop a card here
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            <div className="border-t border-white/5 px-5 py-2 text-center font-ui text-[9px] uppercase tracking-widest text-dim">
              drag between columns — the record moves and the move is receipted
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}