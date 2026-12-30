import { useEffect, useState } from 'react'
import type { PushEventMeta, PushFireMeta } from '@shared/types'

/**
 * CRN-22 — the Automation page: the clock Cronus keeps. Every row is a push
 * event; the orchestrator fires it natively and pushes the result to the
 * director's phone. Self-contained on purpose — no shared state, no
 * stale-closure deps surgery (the known "cannot click" bug class).
 */
export function PushEventsSection(): React.JSX.Element {
  const [events, setEvents] = useState<PushEventMeta[]>([])
  const [fires, setFires] = useState<PushFireMeta[]>([])
  const [adding, setAdding] = useState(false)
  const [form, setForm] = useState({
    name: '',
    time: '07:00',
    mode: 'background',
    topic: '',
    title: ''
  })
  const [error, setError] = useState<string | null>(null)

  const refresh = (): void => {
    void window.cronus.pushEvents
      .list()
      .then(setEvents)
      .catch(() => setEvents([]))
    void window.cronus.pushEvents
      .fires()
      .then(setFires)
      .catch(() => setFires([]))
  }

  useEffect(() => {
    refresh()
  }, [])

  const save = async (): Promise<void> => {
    setError(null)
    const [h, m] = form.time.split(':').map((x) => parseInt(x, 10))
    if (Number.isNaN(h) || Number.isNaN(m) || h < 0 || h > 23 || m < 0 || m > 59) {
      setError('Time must be a real HH:MM.')
      return
    }
    if (!form.name.trim()) {
      setError('Every push event needs a name.')
      return
    }
    try {
      await window.cronus.pushEvents.add({
        name: form.name,
        cron: `${m} ${h} * * *`,
        mode: form.mode === 'chat' ? 'chat' : 'background',
        ntfyTopic: form.topic,
        title: form.title || form.name
      })
      setAdding(false)
      setForm({ name: '', time: '07:00', mode: 'background', topic: '', title: '' })
      refresh()
    } catch (err) {
      setError(String(err))
    }
  }

  const toggle = async (ev: PushEventMeta): Promise<void> => {
    setError(null)
    try {
      await window.cronus.pushEvents.update(ev.id, { enabled: !ev.enabled })
      refresh()
    } catch (err) {
      setError(String(err))
    }
  }

  const remove = async (ev: PushEventMeta): Promise<void> => {
    setError(null)
    try {
      await window.cronus.pushEvents.remove(ev.id)
      refresh()
    } catch (err) {
      setError(String(err))
    }
  }

  const inputCls =
    'w-full rounded border border-white/10 bg-black/30 px-2 py-1 font-ui text-[11px] text-white outline-none focus:border-[var(--accent-dim)]'

  return (
    <div className="flex flex-col gap-3">
      <p className="font-ui text-[11px] leading-snug text-dim">
        The clock Cronus keeps for itself. Each event fires on its own cron
        inside the orchestrator — no containers, no external scheduler — and
        pushes the result to the director. The morning brief (07:00 daily) is
        born as a row here, editable like any other.
      </p>

      {error && <p className="font-ui text-[11px] text-red-400">{error}</p>}

      {events.length === 0 && !adding && (
        <p className="font-ui text-[11px] text-dim">No push events yet.</p>
      )}

      {events.map((ev) => (
        <div
          key={ev.id}
          className="flex items-center gap-2 rounded border border-white/10 bg-black/20 px-2 py-1.5"
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="font-ui text-[12px] text-white">{ev.name}</span>
              <span className="font-ui text-[10px] text-dim">
                {ev.cron} · {ev.mode}
              </span>
            </div>
            <div className="font-ui text-[10px] text-dim">
              next: {ev.nextFireAt ? new Date(ev.nextFireAt).toLocaleString() : '—'}
              {ev.lastFiredDate ? ` · last fired ${ev.lastFiredDate}` : ''}
              {ev.ntfyTopic ? ` · pushes to ${ev.ntfyTopic}` : ''}
            </div>
          </div>
          <button
            onClick={() => void toggle(ev)}
            className={`rounded border px-2 py-0.5 font-ui text-[10px] ${
              ev.enabled
                ? 'border-[var(--accent-dim)] text-[var(--accent-bright)]'
                : 'border-white/10 text-dim'
            }`}
          >
            {ev.enabled ? 'Enabled' : 'Disabled'}
          </button>
          <button
            onClick={() => void remove(ev)}
            className="rounded border border-white/10 px-2 py-0.5 font-ui text-[10px] text-dim hover:border-red-400 hover:text-red-400"
          >
            Remove
          </button>
        </div>
      ))}

      {adding ? (
        <div className="flex flex-col gap-2 rounded border border-white/10 bg-black/20 p-2">
          <input
            className={inputCls}
            placeholder="Name — what the director sees"
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
          <div className="flex gap-2">
            <input
              className={inputCls}
              type="time"
              value={form.time}
              onChange={(e) => setForm({ ...form, time: e.target.value })}
            />
            <select
              className={inputCls}
              value={form.mode}
              onChange={(e) => setForm({ ...form, mode: e.target.value })}
            >
              <option value="background">Background — generate and push</option>
              <option value="chat">Chat — join the conversation path</option>
            </select>
          </div>
          <input
            className={inputCls}
            placeholder="Push topic (ntfy) — leave blank for none"
            value={form.topic}
            onChange={(e) => setForm({ ...form, topic: e.target.value })}
          />
          <input
            className={inputCls}
            placeholder="Push title (optional)"
            value={form.title}
            onChange={(e) => setForm({ ...form, title: e.target.value })}
          />
          <div className="flex gap-2">
            <button
              onClick={() => void save()}
              className="rounded border border-[var(--accent-dim)] px-3 py-1 font-ui text-[11px] text-[var(--accent-bright)]"
            >
              Add event
            </button>
            <button
              onClick={() => setAdding(false)}
              className="rounded border border-white/10 px-3 py-1 font-ui text-[11px] text-dim"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button
          onClick={() => setAdding(true)}
          className="self-start rounded border border-white/10 px-3 py-1 font-ui text-[11px] text-dim hover:border-[var(--accent-dim)] hover:text-[var(--accent-bright)]"
        >
          Add push event
        </button>
      )}

      {fires.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="font-ui text-[10px] uppercase tracking-wide text-dim">
            Recent fires
          </span>
          {fires.slice(0, 5).map((f) => (
            <div key={f.id} className="font-ui text-[10px] text-dim">
              {new Date(f.firedAt).toLocaleString()} — {f.eventName}:{' '}
              <span
                className={
                  f.status === 'clean'
                    ? 'text-[var(--accent-bright)]'
                    : 'text-red-400'
                }
              >
                {f.status}
              </span>
              {f.detail ? ` — ${f.detail}` : ''}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}