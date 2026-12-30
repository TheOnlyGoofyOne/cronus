/**
 * CRN-23: the house ntfy door — ONE source of truth. BriefService (the
 * morning brief) and SchedulerService (calendar notify events + both-mode
 * completion reports) both push through here. Extracted from BriefService
 * so the two services can never drift on the wire contract.
 */
import { DEFAULT_NTFY_TOPIC } from '@shared/types'

export { DEFAULT_NTFY_TOPIC }

/**
 * POST a message to an ntfy topic. ntfy headers are latin-1; the house rule
 * is ASCII-only titles (the hha-schedule lesson — non-ASCII titles bounce).
 * Bodies ride raw UTF-8 — the event's real text is never sanitized away.
 * Returns true when the server accepted the message.
 */
export async function pushNtfy(
  topic: string,
  title: string,
  body: string,
  priority: string
): Promise<boolean> {
  if (!topic) return false
  try {
    const safeTitle = title.replace(/[^\x20-\x7E]/g, '').trim() || 'Cronus'
    const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: 'POST',
      headers: { Title: safeTitle, Priority: priority || 'default' },
      body,
      signal: AbortSignal.timeout(8000)
    })
    return res.ok
  } catch (err) {
    console.warn('[ntfy] push failed:', err)
    return false
  }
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