/**
 * CRN-23: the house ntfy door — ONE source of truth. BriefService (the
 * morning brief) and SchedulerService (calendar notify events + both-mode
 * completion reports) both push through here. Extracted from BriefService
 * so the two services can never drift on the wire contract.
 */
import { DEFAULT_NTFY_TOPIC } from '@shared/types'
import { cacheInitialized, logNotification, type NotificationKind } from './notificationCache'

export { DEFAULT_NTFY_TOPIC }

/** CRN-41: who asked for the push + what kind of record it is */
export interface PushMeta {
  /** watcher id / schedule label / service name */
  source?: string
  /** cache kind; defaults to 'report' when delivered, 'push-failed' when not */
  kind?: NotificationKind
}

/**
 * POST a message to an ntfy topic. ntfy headers are latin-1; the house rule
 * is ASCII-only titles (the hha-schedule lesson — non-ASCII titles bounce).
 * Bodies ride raw UTF-8 — the event's real text is never sanitized away.
 * Returns true when the server accepted the message.
 *
 * CRN-41: EVERY attempt is logged to the notification cache (delivered =
 * res.ok) so "what did I miss?" survives ntfy.sh's 12h expiry. The cache
 * never throws and is simply skipped when not initialized (battery scripts).
 */
export async function pushNtfy(
  topic: string,
  title: string,
  body: string,
  priority: string,
  meta?: PushMeta
): Promise<boolean> {
  if (!topic) return false
  let delivered = false
  try {
    const safeTitle = title.replace(/[^\x20-\x7E]/g, '').trim() || 'Cronus'
    const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: 'POST',
      headers: { Title: safeTitle, Priority: priority || 'default' },
      body,
      signal: AbortSignal.timeout(8000)
    })
    delivered = res.ok
  } catch (err) {
    console.warn('[ntfy] push failed:', err)
  }
  if (cacheInitialized()) {
    void logNotification({
      firedAt: new Date().toISOString(),
      kind: delivered ? meta?.kind ?? 'report' : 'push-failed',
      topic,
      title,
      body,
      priority: priority || 'default',
      delivered,
      source: meta?.source ?? 'pushNtfy'
    })
  }
  return delivered
}

/**
 * CRN-23 completion template: one to two lines of the REAL outcome, ~300-char
 * budget, cut at a sentence boundary — never a wall of text, never truncated
 * mid-word when a clean break exists.
 */
export function outcomeBudget(text: string, budget = 300): string {
  const t = text.trim()
  if (t.length <= budget) return t
  const cut = t.lastIndexOf('. ', budget)
  const end = cut > budget * 0.6 ? cut + 1 : budget - 1
  return t.slice(0, end).trimEnd()
}