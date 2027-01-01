/**
 * CRN-41 — the alert policy. PURE state machine: no electron, no I/O, no
 * timers — the driver (HealthProbeService) imports it directly under node
 * type stripping and the battery scripts drive it with scripted sequences.
 *
 * Alan's rulings baked in (2027-01-01):
 *  - "ntfy seems to not be available maybe once an hour, but the next ping
 *    it comes back... notifying me on the first down ping is too much,
 *    maybe on the second one we notify and research?" → first red is a
 *    SILENT blip; second red triggers an investigate (the service re-probes
 *    at the push leash) BEFORE any alert; only a confirmed outage pings.
 *  - "yes flaps dont generate a notification" → flaps are cache-only,
 *    streak resets, and a flap-recovery never pushes.
 *  - One alert per outage holds: confirmed-steady never re-alerts.
 */

export type WatcherState = 'green' | 'yellow' | 'red'

/** what the driver remembers per watcher across ticks */
export interface PolicyMemory {
  /** consecutive red probes observed (0 = not in an outage) */
  redStreak: number
  /** this outage was confirmed (investigate came back down) and alerted */
  confirmed: boolean
}

export const FRESH_MEMORY: PolicyMemory = { redStreak: 0, confirmed: false }

export interface DecideInput {
  id: string
  /** state at the previous tick; undefined = first observation (no alerting) */
  prevState: WatcherState | undefined
  currState: WatcherState
  /** the very first tick after boot seeds the baseline silently */
  seedTick: boolean
  memory: PolicyMemory
  /**
   * Re-probe outcome fed back at streak 2: 'up' = the investigate found it
   * answering (flap), 'down' = still dark (confirm + alert). undefined =
   * the driver has not re-probed yet — decide() answers 'investigate'.
   */
  investigateOutcome?: 'up' | 'down'
}

export type PolicyAction =
  | 'seed' // baseline tick — silent
  | 'hold' // nothing worth saying
  | 'blip' // first red — SILENT, cache-only
  | 'investigate' // second red — driver must re-probe before deciding
  | 'flap' // investigate came back up — SILENT, cache-only, streak resets
  | 'steady' // confirmed outage, still down — never re-alert
  | 'alert' // confirmed outage — alert once (door watcher: queue, not push)
  | 'recover' // green after a CONFIRMED outage — push the recovery line
  | 'recover-silent' // green after a flap — cache-only, no push
  | 'yellow-move' // yellow transition — receipt note, never pushed

export interface DecideResult {
  action: PolicyAction
  /** memory the driver must store for this watcher's next tick */
  next: PolicyMemory
}

export function decide(input: DecideInput): DecideResult {
  const { seedTick, prevState, currState, memory } = input

  if (currState === 'green') {
    if (prevState === 'red') {
      if (memory.confirmed) {
        return { action: 'recover', next: { redStreak: 0, confirmed: false } }
      }
      return { action: 'recover-silent', next: { redStreak: 0, confirmed: false } }
    }
    if (prevState === 'yellow') return { action: 'yellow-move', next: FRESH_MEMORY }
    return { action: 'hold', next: FRESH_MEMORY }
  }

  if (currState === 'yellow') {
    if (prevState !== undefined && prevState !== 'yellow') {
      return { action: 'yellow-move', next: FRESH_MEMORY }
    }
    return { action: 'hold', next: FRESH_MEMORY }
  }

  // red
  if (seedTick) return { action: 'seed', next: memory }
  // first observation of a watcher (peer joined mid-session): no alerting,
  // the transition law holds — but start counting so the next tick decides
  if (prevState === undefined) return { action: 'hold', next: { redStreak: 1, confirmed: false } }

  const redStreak = prevState === 'red' ? memory.redStreak + 1 : 1
  const counting: PolicyMemory = { redStreak, confirmed: memory.confirmed }

  if (redStreak === 1) return { action: 'blip', next: counting }

  // streak 2+: research before notifying (Alan: "on the second one we
  // notify and research")
  if (memory.confirmed) return { action: 'steady', next: counting }
  const outcome = input.investigateOutcome
  if (outcome === undefined) return { action: 'investigate', next: counting }
  if (outcome === 'up') {
    return { action: 'flap', next: { redStreak: 0, confirmed: false } }
  }
  return { action: 'alert', next: { redStreak, confirmed: true } }
}