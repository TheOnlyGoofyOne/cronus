import type { ToolSpec } from './ToolRegistry'
import type { Schedule, ScheduleKind, ScheduleMode, SchedulerService } from '../SchedulerService'
import type { MemoryService } from '../MemoryService'

/**
 * Parse the many ways Alan says "in 20 minutes" into a Date.
 * Accepts: "2026-12-21 07:00" / "2026-12-21T07:00" / ISO, "7am", "19:30",
 * "in 20 minutes", "in 2h", "tomorrow 7am", bare "in N minutes".
 * Returns null when nothing sensible can be parsed.
 */
export function parseWhen(raw: string): Date | null {
  const s = raw.trim().toLowerCase()
  if (!s) return null
  const now = new Date()
  const at = (base: Date, h: number, m: number): Date => {
    const d = new Date(base)
    d.setHours(h, m, 0, 0)
    return d
  }
  const clock = s.match(/^(\d{1,2}):(\d{2})\s*(am|pm)?$/)
  if (clock) {
    let h = Number(clock[1])
    const m = Number(clock[2])
    if (clock[3] === 'pm' && h < 12) h += 12
    if (clock[3] === 'am' && h === 12) h = 0
    return at(now, h, m)
  }
  const ampm = s.match(/^(\d{1,2})\s*(am|pm)$/)
  if (ampm) {
    let h = Number(ampm[1])
    if (ampm[2] === 'pm' && h < 12) h += 12
    if (ampm[2] === 'am' && h === 12) h = 0
    return at(now, h, 0)
  }
  const tomorrowShift = s.startsWith('tomorrow') ? 1 : 0
  if (tomorrowShift) {
    const base = new Date(now)
    base.setDate(base.getDate() + 1)
    const rest = parseWhen(s.replace(/^tomorrow\s*/, ''))
    if (rest) {
      const d = new Date(rest)
      d.setDate(base.getDate())
      return d
    }
  }
  const iso = Date.parse(s)
  if (!Number.isNaN(iso)) return new Date(iso)
  const inMin = s.match(/^in\s+(\d+(?:\.\d+)?)\s*(min(?:ute)?s?|m)$/)
  if (inMin) return new Date(now.getTime() + Number(inMin[1]) * 60_000)
  const inHour = s.match(/^in\s+(\d+(?:\.\d+)?)\s*(h|hr|hrs?|hour)s?$/)
  if (inHour) return new Date(now.getTime() + Number(inHour[1]) * 3_600_000)
  return null
}

/** "every day at 7am" → daily; anything else → oneshot. */
function kindOf(raw: string, when: Date): ScheduleKind {
  const s = raw.toLowerCase()
  if (/\bevery\s*day|\bdaily\b|\beach\s*(morning|day)\b/.test(s)) return 'daily'
  // past times roll to tomorrow (a 7am job asked at 7:31am fires tomorrow, not late-now)
  if (when.getTime() < Date.now() - 60_000) {
    const d = new Date(when)
    d.setDate(d.getDate() + 1)
    return 'daily'
  }
  return 'oneshot'
}

export function scheduleTools(scheduler: SchedulerService, memory: MemoryService): ToolSpec[] {
  return [
    {
      def: {
        name: 'schedule_add',
        description:
          "Set a wake timer or recurring job. Pass label (what it is), prompt (what Cronus should do when it fires), and when ('in 20 minutes', '7am', 'tomorrow 07:00', 'every day at 7am'). Mode law: 'remind me about X' = notify (phone buzz only, no work); 'do / handle / check / prepare X' = both (run it AND report the outcome); a purely conversational ask = chat; ambiguous work-flavored = both. Repeat law: days ('tue,wed,fri' or '2,4,6') makes it weekly; dayOfMonth (1-31) makes it monthly (short months clamp to the last day). Long coding tasks: schedule a follow-up to check on them.",
        inputSchema: {
          type: 'object',
          properties: {
            label: { type: 'string', description: 'Short human-readable name for the schedule' },
            prompt: { type: 'string', description: 'Instruction to run when the schedule fires' },
            when: { type: 'string', description: "e.g. 'in 20 minutes', '7am', 'tomorrow 07:00'" },
            daily: {
              type: 'boolean',
              description: 'True for a repeating every-day job (false = fire once)'
            },
            days: {
              type: 'string',
              description:
                'Weekly repeat weekdays, e.g. "tue,wed,fri" or "2,4,6" (0=Sun..6=Sat). Implies weekly.'
            },
            dayOfMonth: {
              type: 'number',
              description:
                'Monthly repeat day-of-month 1-31 (short months clamp to the last day). Implies monthly.'
            },
            mode: {
              type: 'string',
              enum: ['chat', 'notify', 'both'],
              description:
                'What the event does when it fires. notify = phone buzz only (the model is never touched); both = run the work AND report the outcome; chat = run it in conversation only. Omitted = chat.'
            },
            topic: {
              type: 'string',
              description:
                'ntfy topic for notify/both pushes. Omitted = the house default topic.'
            }
          },
          required: ['label', 'prompt', 'when']
        },
        sensitive: false
      },
      summary: (a) => `schedule "${String(a.label ?? '')}" for ${String(a.when ?? '')}`,
      run: async (a) => {
        const label = String(a.label ?? '').trim()
        const prompt = String(a.prompt ?? '').trim() || label
        const whenRaw = String(a.when ?? '').trim()
        if (!label || !prompt || !whenRaw) return 'Error: label, prompt, and when are required.'
        let when = parseWhen(whenRaw)
        if (!when) return `Error: could not understand "${whenRaw}" as a time.`
        let kind: ScheduleKind = a.daily === true ? 'daily' : kindOf(whenRaw, when)
        let repeatSpec = ''
        const daysRaw = String(a.days ?? '').trim().toLowerCase()
        if (daysRaw) {
          kind = 'weekly'
          const map: Record<string, number> = {
            sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6
          }
          const nums = daysRaw
            .split(/[^a-z0-9]+/)
            .map((tok) => (tok in map ? map[tok] : Number(tok)))
            .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
          repeatSpec = [...new Set(nums)].sort((x, y) => x - y).join(',')
        } else {
          const dom = Number(a.dayOfMonth)
          if (Number.isFinite(dom) && dom >= 1 && dom <= 31) {
            kind = 'monthly'
            repeatSpec = String(Math.floor(dom))
          }
        }
        // CRN-43 battery G: parseWhen does not understand weekday phrases —
        // "every tuesday at 7am" falls through to Date.parse and can land on a
        // past day. Keep hour:minute from `when`, snap the day to the next
        // valid occurrence so a repeat never starts due-in-the-past.
        if (kind === 'weekly') {
          const days = repeatSpec
            .split(',')
            .map((s) => Number(s))
            .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
          const nowMs = Date.now()
          if (!(when.getTime() > nowMs && days.includes(when.getDay()))) {
            for (let d = when.getTime() > nowMs ? 0 : 1; d <= 7; d++) {
              const cand = new Date(when)
              cand.setDate(cand.getDate() + d)
              if (days.includes(cand.getDay())) {
                when = cand
                break
              }
            }
          }
        } else if (kind === 'monthly') {
          const dom = Math.max(1, Math.min(31, Number(repeatSpec) || 1))
          if (when.getTime() <= Date.now() || when.getDate() !== dom) {
            const now = new Date()
            const next = new Date(now.getFullYear(), now.getMonth() + 1, 1)
            const daysInNext = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate()
            next.setDate(Math.min(dom, daysInNext))
            next.setHours(when.getHours(), when.getMinutes(), 0, 0)
            when = next
          }
        }
        const modeRaw = String(a.mode ?? '').trim()
        const mode: ScheduleMode =
          modeRaw === 'notify' || modeRaw === 'both' ? modeRaw : 'chat'
        const topic = String(a.topic ?? '').trim()
        // origin 'sasha' — this schedule was set BY the orchestrator inside a
        // turn, not by the director at the popup (calendar view distinguishes
        // the two). The birth conversation routes the fire back to it.
        const id = scheduler.add(label, prompt, kind, when, {
          origin: 'sasha',
          mode,
          originChatId: memory.activeConversationId(),
          ntfyTopic: topic,
          repeatSpec
        })
        const kindNote = kind === 'daily' ? ' (repeats daily)' : ''
        const modeNote = mode !== 'chat' ? ` [${mode}]` : ''
        return `Scheduled #${id} "${label}" for ${when.toLocaleString()}${kindNote}${modeNote}.`
      }
    },
    {
      def: {
        name: 'schedule_list',
        description: 'List scheduled timers/jobs and when each next fires.',
        inputSchema: { type: 'object', properties: {} },
        sensitive: false
      },
      summary: () => 'list schedules',
      run: async () => {
        const items = scheduler.list()
        if (items.length === 0) return 'No scheduled jobs.'
        return items
          .map(
            (s: Schedule) =>
              `#${s.id} [${s.enabled ? 'on' : 'off'}] ${s.label} — ${s.enabled ? 'next: ' + new Date(s.nextFireAt).toLocaleString() : 'fired/parked'}`
          )
          .join('\n')
      }
    },
    {
      def: {
        name: 'schedule_cancel',
        description: 'Cancel a scheduled job by its id.',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'number', description: 'Schedule id from schedule_list' } },
          required: ['id']
        },
        sensitive: false
      },
      summary: (a) => `cancel schedule #${String(a.id ?? '')}`,
      run: async (a) => {
        const id = Number(a.id)
        if (!Number.isFinite(id)) return 'Error: id must be a number.'
        return scheduler.cancel(id)
          ? `Cancelled schedule #${id}.`
          : `No schedule #${id} found.`
      }
    }
  ]
}