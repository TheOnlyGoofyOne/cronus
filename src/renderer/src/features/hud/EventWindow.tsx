import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { DEFAULT_NTFY_TOPIC } from '@shared/types'
import type { ScheduleFireMeta, ScheduleMeta } from '@shared/types'

/**
 * CRN-43: the event window — editor AND record, the center of the scheduled
 * events revamp (Alan's blueprint, 2027-01-01). One window opens an event in
 * create or edit mode: title, time, repeat row (once / daily / weekly with
 * day checkboxes / monthly with a set day), the mode dropdown (notify / run
 * in chat) with the prompt area un-greying under run in chat and the
 * also-notify tick beside it. Edit mode adds the record: origin line, active
 * checkbox (the pause knob), snooze, cancel, and the event's own fire history.
 * Words-not-glyphs throughout.
 */

export type RepeatKind = 'once' | 'daily' | 'weekly' | 'monthly'
export type ModeChoice = 'notify' | 'chat'

export const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** receipt outcome colors — shared with the calendar surfaces */
export const OUTCOME_DOT: Record<ScheduleFireMeta['status'], string> = {
  clean: 'bg-emerald-400',
  error: 'bg-red-400',
  interrupted: 'bg-orange-500',
  dispatched: 'bg-amber-300'
}

export const fmtWhen = (iso: string): string =>
  new Date(iso).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })

/**
 * A datetime-local value: "2027-01-02T09:00" in LOCAL time. The picker hands
 * us an exact, unambiguous date-time — no phrase parsing, no "623pm" lottery
 * (director ruling 2027-01-01). parseWhen accepts this shape untouched, and
 * the quick-set chips compute their values in JavaScript instead of typing.
 */
const localValue = (d: Date): string => {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

const inMinutes = (mins: number): string => localValue(new Date(Date.now() + mins * 60_000))

/** next 7:00 — today if still ahead, else tomorrow */
const nextSevenAm = (): string => {
  const d = new Date()
  d.setHours(7, 0, 0, 0)
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1)
  return localValue(d)
}

const tomorrowSevenAm = (): string => {
  const d = new Date()
  d.setDate(d.getDate() + 1)
  d.setHours(7, 0, 0, 0)
  return localValue(d)
}

export interface EventFields {
  label: string
  prompt: string
  when: string
  repeat: RepeatKind
  days: number[]
  dayOfMonth: number
  mode: ModeChoice
  alsoNotify: boolean
  topic: string
}

export const emptyFields = (): EventFields => ({
  label: '',
  prompt: '',
  when: inMinutes(20),
  repeat: 'once',
  days: [],
  dayOfMonth: new Date().getDate(),
  mode: 'notify',
  alsoNotify: false,
  topic: ''
})

export const fieldsFromSchedule = (s: ScheduleMeta): EventFields => ({
  label: s.label,
  prompt: s.prompt === s.label ? '' : s.prompt,
  when: localValue(new Date(s.nextFireAt)),
  repeat:
    s.kind === 'daily'
      ? 'daily'
      : s.kind === 'weekly'
        ? 'weekly'
        : s.kind === 'monthly'
          ? 'monthly'
          : 'once',
  days:
    s.kind === 'weekly' && s.repeatSpec
      ? s.repeatSpec.split(',').map((n) => Number(n.trim())).filter((n) => n >= 0 && n <= 6)
      : [],
  dayOfMonth: s.kind === 'monthly' ? Math.max(1, Math.min(31, Number(s.repeatSpec) || 1)) : new Date().getDate(),
  mode: s.mode === 'notify' ? 'notify' : 'chat',
  alsoNotify: s.mode === 'both',
  topic: s.ntfyTopic ?? ''
})

/** the dropdown plus tick collapse onto the three DB modes */
export const effectiveMode = (f: EventFields): 'notify' | 'chat' | 'both' => {
  if (f.mode === 'notify') return 'notify'
  return f.alsoNotify ? 'both' : 'chat'
}

export const repeatSpecOf = (f: EventFields): string => {
  if (f.repeat === 'weekly') return [...f.days].sort((a, b) => a - b).join(',')
  if (f.repeat === 'monthly') return String(f.dayOfMonth)
  return ''
}

export const repeatText = (s: ScheduleMeta): string => {
  if (s.kind === 'daily') return 'every day'
  if (s.kind === 'weekly')
    return (
      'weekly ' +
      (s.repeatSpec ?? '')
        .split(',')
        .map((n) => WEEKDAYS[Number(n)] ?? '?')
        .join(' ')
    )
  if (s.kind === 'monthly') return 'monthly on day ' + (s.repeatSpec ?? '?')
  return 'once'
}

const INPUT =
  'w-full rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs text-body placeholder:text-dim focus:border-white/25 focus:outline-none'
const SELECT =
  'rounded-lg border border-white/10 bg-white/[0.04] px-1.5 py-1.5 font-ui text-[10px] text-body focus:border-white/25 focus:outline-none'
const TEXTAREA =
  'w-full resize-y rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs leading-relaxed text-body placeholder:text-dim focus:border-white/25 focus:outline-none'
const chipBtn = (on: boolean): string =>
  `rounded-md border px-2 py-1 font-ui text-[10px] uppercase tracking-widest transition-colors ${
    on
      ? 'border-[var(--accent-dim)] bg-white/10 text-[var(--accent-bright)]'
      : 'border-white/10 text-dim hover:text-body'
  }`

/** The shared form — the popup's quick add and the event window both ride it. */
export function EventForm(props: {
  f: EventFields
  set: <K extends keyof EventFields>(k: K, v: EventFields[K]) => void
  error?: string
}): React.JSX.Element {
  const { f, set } = props
  return (
    <div className="flex flex-col gap-2">
      <input
        value={f.label}
        onChange={(e) => set('label', e.target.value)}
        placeholder="What is it? e.g. check on OpenCode build"
        className={INPUT}
      />
      {/* the picker is the single source of truth — the chips COMPUTE into
          it, they no longer type phrases into a parser */}
      <input
        type="datetime-local"
        value={f.when}
        onChange={(e) => set('when', e.target.value)}
        className={`${INPUT} [color-scheme:dark]`}
      />
      <div className="flex flex-wrap items-center gap-1">
        <button type="button" onClick={() => set('when', inMinutes(20))} className={chipBtn(false)}>
          in 20 min
        </button>
        <button type="button" onClick={() => set('when', nextSevenAm())} className={chipBtn(false)}>
          7am
        </button>
        <button type="button" onClick={() => set('when', tomorrowSevenAm())} className={chipBtn(false)}>
          tomorrow 07:00
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {(['once', 'daily', 'weekly', 'monthly'] as RepeatKind[]).map((r) => (
          <button key={r} type="button" onClick={() => set('repeat', r)} className={chipBtn(f.repeat === r)}>
            {r}
          </button>
        ))}
        {f.repeat === 'weekly' && (
          <div className="ml-1 flex flex-wrap gap-1">
            {WEEKDAYS.map((w, i) => (
              <button
                key={w}
                type="button"
                onClick={() =>
                  set(
                    'days',
                    f.days.includes(i) ? f.days.filter((d) => d !== i) : [...f.days, i]
                  )
                }
                className={chipBtn(f.days.includes(i))}
              >
                {w}
              </button>
            ))}
          </div>
        )}
        {f.repeat === 'monthly' && (
          <select
            value={f.dayOfMonth}
            onChange={(e) => set('dayOfMonth', Number(e.target.value))}
            className={SELECT}
          >
            {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
              <option key={d} value={d}>
                day {d}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select
          value={f.mode}
          onChange={(e) => set('mode', e.target.value as ModeChoice)}
          className={SELECT}
          title="What the event does when it fires"
        >
          <option value="notify">notify</option>
          <option value="chat">run in chat</option>
        </select>
        {f.mode === 'chat' && (
          <label className="flex items-center gap-1 font-ui text-[10px] text-dim">
            <input
              type="checkbox"
              checked={f.alsoNotify}
              onChange={(e) => set('alsoNotify', e.target.checked)}
              className="accent-white/40"
            />
            also notify
          </label>
        )}
        {f.mode === 'chat' && f.alsoNotify && (
          <input
            value={f.topic}
            onChange={(e) => set('topic', e.target.value)}
            placeholder={`ntfy topic (default: ${DEFAULT_NTFY_TOPIC})`}
            className={INPUT}
          />
        )}
      </div>
      {f.mode === 'chat' && (
        <textarea
          value={f.prompt}
          onChange={(e) => set('prompt', e.target.value)}
          rows={4}
          placeholder="The exact words to run when it fires (blank = the title)"
          className={TEXTAREA}
        />
      )}
      {props.error && (
        <p className="font-ui text-[11px] text-red-300">{props.error}</p>
      )}
    </div>
  )
}

/**
 * The window itself. scheduleId null = create mode; a number = edit mode
 * with the record section underneath the form.
 */
export function EventWindow(props: {
  scheduleId: number | null
  onClose: () => void
  onChanged: () => void
}): React.JSX.Element {
  const { scheduleId, onClose, onChanged } = props
  const editing = scheduleId != null
  const [sched, setSched] = useState<ScheduleMeta | null>(null)
  const [fires, setFires] = useState<ScheduleFireMeta[]>([])
  const [f, setF] = useState<EventFields>(emptyFields())
  const [active, setActive] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const set = <K extends keyof EventFields>(k: K, v: EventFields[K]): void =>
    setF((prev) => ({ ...prev, [k]: v }))

  const refresh = async (): Promise<void> => {
    if (!editing || scheduleId == null) return
    const items = await window.cronus.schedules.list()
    const s = items.find((x) => x.id === scheduleId) ?? null
    setSched(s)
    setActive(s?.enabled ?? true)
    const fr = await window.cronus.schedules.fires()
    setFires(fr.filter((x) => x.scheduleId === scheduleId))
  }

  useEffect(() => {
    if (!editing) {
      setF(emptyFields())
      return
    }
    void (async () => {
      const items = await window.cronus.schedules.list()
      const s = items.find((x) => x.id === scheduleId) ?? null
      setSched(s)
      setActive(s?.enabled ?? true)
      if (s) setF(fieldsFromSchedule(s))
      const fr = await window.cronus.schedules.fires()
      setFires(fr.filter((x) => x.scheduleId === scheduleId))
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scheduleId])

  const submit = async (): Promise<void> => {
    const l = f.label.trim()
    const w = f.when.trim()
    if (!l || busy) return
    if (!w) {
      setError('Pick a date and time.')
      return
    }
    if (f.repeat === 'weekly' && f.days.length === 0) {
      setError('Weekly repeat needs at least one day ticked.')
      return
    }
    setBusy(true)
    setError('')
    try {
      const prompt = f.mode === 'chat' ? f.prompt.trim() || l : l
      if (editing && scheduleId != null) {
        await window.cronus.schedules.update(scheduleId, {
          label: l,
          prompt,
          kind: f.repeat === 'once' ? 'oneshot' : f.repeat,
          repeatSpec: repeatSpecOf(f),
          mode: effectiveMode(f),
          ntfyTopic: f.topic.trim(),
          when: w
        })
      } else {
        await window.cronus.schedules.add(
          l,
          prompt,
          w,
          f.repeat === 'daily',
          effectiveMode(f),
          f.topic.trim(),
          f.repeat === 'once' ? undefined : f.repeat,
          repeatSpecOf(f)
        )
      }
      onChanged()
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const toggleActive = async (on: boolean): Promise<void> => {
    if (scheduleId == null) return
    setActive(on)
    await window.cronus.schedules.setEnabled(scheduleId, on)
    onChanged()
  }

  const snooze = async (minutes: number): Promise<void> => {
    if (scheduleId == null) return
    await window.cronus.schedules.snooze(scheduleId, minutes)
    await refresh()
    onChanged()
  }

  const cancel = async (): Promise<void> => {
    if (scheduleId == null) return
    await window.cronus.schedules.cancel(scheduleId)
    onChanged()
    onClose()
  }

  return (
    <AnimatePresence>
      <motion.div
        className="fixed inset-0 z-50 flex items-center justify-center p-6"
        style={{ background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(8px)' }}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        onClick={onClose}
      >
        <motion.div
          initial={{ scale: 0.97, y: 10 }}
          animate={{ scale: 1, y: 0 }}
          exit={{ scale: 0.98, opacity: 0 }}
          transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
          onClick={(e) => e.stopPropagation()}
          className="smooth-scroll flex max-h-[82vh] w-[560px] flex-col gap-3 overflow-y-auto rounded-2xl border border-white/10 bg-[#0c0e18]/95 p-5 shadow-2xl backdrop-blur-xl"
        >
          <div className="flex items-center justify-between">
            <h3 className="font-display text-sm font-bold uppercase tracking-[0.25em] text-body">
              {editing ? 'Event' : 'New event'}
            </h3>
            <button
              onClick={onClose}
              className="rounded-md px-2 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
            >
              ESC
            </button>
          </div>

          <EventForm f={f} set={set} error={error} />

          <div className="flex items-center gap-2">
            <button
              onClick={() => void submit()}
              disabled={busy}
              className="rounded-lg border border-white/15 bg-white/10 px-3 py-1.5 font-ui text-[11px] font-bold uppercase tracking-widest text-body hover:bg-white/15 disabled:opacity-50"
            >
              {editing ? 'Save' : 'Add'}
            </button>
            {editing && sched && (
              <>
                <button
                  onClick={() => void snooze(10)}
                  className="rounded-lg border border-white/10 px-2.5 py-1.5 font-ui text-[10px] uppercase tracking-widest text-dim transition-colors hover:border-white/25 hover:text-body"
                >
                  Snooze 10 min
                </button>
                <button
                  onClick={() => void snooze(60)}
                  className="rounded-lg border border-white/10 px-2.5 py-1.5 font-ui text-[10px] uppercase tracking-widest text-dim transition-colors hover:border-white/25 hover:text-body"
                >
                  Snooze 1 h
                </button>
                <button
                  onClick={() => void cancel()}
                  className="ml-auto rounded-lg border border-red-400/20 px-2.5 py-1.5 font-ui text-[10px] uppercase tracking-widest text-red-300/80 transition-colors hover:border-red-400/40 hover:text-red-300"
                >
                  Cancel event
                </button>
              </>
            )}
          </div>

          {editing && sched && (
            <div className="flex flex-col gap-2 border-t border-white/10 pt-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-ui text-[10px] uppercase tracking-widest text-dim">
                  {sched.origin === 'sasha' ? 'sasha' : 'alan'} ·{' '}
                  {sched.originChatId != null
                    ? `fires in chat ${sched.originChatId}`
                    : 'fires in a fresh chat'}{' '}
                  · {repeatText(sched)}
                </span>
                <label className="flex items-center gap-1 font-ui text-[10px] text-dim">
                  <input
                    type="checkbox"
                    checked={active}
                    onChange={(e) => void toggleActive(e.target.checked)}
                    className="accent-white/40"
                  />
                  active
                </label>
              </div>
              {fires.length > 0 && (
                <div className="flex flex-col gap-1">
                  <span className="font-ui text-[10px] uppercase tracking-widest text-dim">
                    History
                  </span>
                  {[...fires].reverse().slice(0, 6).map((fr) => (
                    <div
                      key={fr.id}
                      className="flex items-baseline justify-between gap-2"
                      title={fr.prompt}
                    >
                      <span className="truncate font-ui text-xs text-body">
                        <span
                          className={`mr-1.5 inline-block h-1.5 w-1.5 rounded-full ${OUTCOME_DOT[fr.status]}`}
                        />
                        {fr.status}
                        {fr.detail ? ` — ${fr.detail}` : ''}
                      </span>
                      <span className="tabular shrink-0 font-mono text-[10px] text-dim">
                        {fmtWhen(fr.firedAt)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </motion.div>
      </motion.div>
    </AnimatePresence>
  )
}