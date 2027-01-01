import type { ToolSpec } from './ToolRegistry'
import { recentNotifications } from '../notificationCache'

/**
 * CRN-41 frill — the review door. Read-only: "what did I miss?" answered
 * from the notification cache. No disk paths, no deps — the cache is a
 * module singleton, so this factory takes nothing. Same class of tool as
 * eunomia_digest (record-read, available unfiled).
 */
export function notificationTools(): ToolSpec[] {
  return [
    {
      def: {
        name: 'notification_log',
        description:
          'Read recent notification cache entries — every ntfy push Cronus attempted ' +
          '(alerts, recoveries, briefs, reminders) plus cache-only records of blips and ' +
          'flaps that never reached the phone. Use to answer "what did I miss?" or review ' +
          'monitor history. Read-only.',
        inputSchema: {
          type: 'object',
          properties: {
            limit: {
              type: 'number',
              description: 'How many recent entries (default 20, max 100)'
            }
          },
          required: []
        },
        sensitive: false
      },
      summary: (a) => `recent notifications (limit ${Number(a.limit) || 20})`,
      run: async (a) => {
        const limit = Math.min(Math.max(Number(a.limit) || 20, 1), 100)
        const rows = await recentNotifications(limit)
        if (!rows.length) return 'Notification cache is empty (or not initialized yet).'
        return rows
          .map(
            (r) =>
              `${r.firedAt}  [${r.kind}]  ${r.title} — ${r.body}  ` +
              `(source: ${r.source}; delivered: ${r.delivered === null ? 'n/a — cache-only' : r.delivered ? 'yes' : 'NO'})`
          )
          .join('\n')
      }
    }
  ]
}