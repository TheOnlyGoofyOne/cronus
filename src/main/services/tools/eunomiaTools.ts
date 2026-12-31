import type { ToolSpec } from './ToolRegistry'
import type { EunomiaService } from '../eunomia/EunomiaService'

/**
 * EUNOMIA in-process verbs (CRN-18 M2). FEW VERBS, MANY SKILLS: two only —
 * eunomia_digest (state from rows, never docs) and eunomia_receipt (the
 * record side: ONE concise sentence, same session it happened). The
 * judgment of WHEN to reach for them lives in the eunomia-orchestration
 * and eunomia-bug-ledger skills, not in more verbs.
 */
export function eunomiaTools(eunomia: EunomiaService): ToolSpec[] {
  return [
    {
      def: {
        name: 'eunomia_digest',
        description:
          'Read the build record: full project state from rows — tickets with statuses, open subtasks, receipt counts and last receipts, and where the project docs live. Omit project for every project. Never reads docs; ask for detail only when rows do not carry it.',
        inputSchema: {
          type: 'object',
          properties: {
            project: {
              type: 'string',
              description: 'Project prefix (e.g. CRN, SHOW). Omit for all projects.'
            }
          }
        },
        sensitive: false
      },
      summary: (a) => `eunomia digest ${a.project ? `for ${a.project}` : '(all projects)'}`,
      run: async (args) => {
        const rows = eunomia.digest(typeof args.project === 'string' ? args.project : undefined)
        if (!rows.length) {
          return args.project
            ? `No project with prefix ${args.project} in the record.`
            : 'The record is empty — no projects yet.'
        }
        return JSON.stringify(rows, null, 1)
      }
    },
    {
      def: {
        name: 'eunomia_receipt',
        description:
          'Write ONE concise-sentence receipt into the build record — in the SAME session the thing happened. kind: event | battery | commit | decision | bug. Ticket number optional. The full story belongs in a doc, pointed at by doc_path, never in the sentence.',
        inputSchema: {
          type: 'object',
          properties: {
            project: { type: 'string', description: 'Project prefix (e.g. CRN)' },
            ticket_number: { type: 'number', description: 'Optional ticket number within the project' },
            kind: {
              type: 'string',
              enum: ['event', 'battery', 'commit', 'decision', 'bug'],
              description: 'What kind of record this is (default event)'
            },
            summary: { type: 'string', description: 'ONE concise sentence' },
            doc_path: { type: 'string', description: 'Optional pointer to the full story' }
          },
          required: ['project', 'summary']
        },
        sensitive: false
      },
      summary: (a) => `eunomia receipt: ${String(a.summary ?? '').slice(0, 60)}`,
      run: async (args) => {
        const res = eunomia.receipt({
          project: String(args.project ?? ''),
          ticketNumber: typeof args.ticket_number === 'number' ? args.ticket_number : undefined,
          kind: typeof args.kind === 'string' ? args.kind : 'event',
          summary: String(args.summary ?? ''),
          docPath: typeof args.doc_path === 'string' ? args.doc_path : undefined
        })
        if (!res.ok) return `Receipt NOT recorded: ${res.error}`
        return `Receipt #${res.id} recorded.`
      }
    },
    {
      def: {
        name: 'eunomia_ticket',
        description:
          'The ONLY door to ticket writes on the record — never touch the database with raw SQL. CREATE: pass title (plus optional priority, description, subtasks array) with NO ticket_number — the number is assigned (max+1). UPDATE (Ticket-Sync): pass ticket_number to move status (todo | in_progress | done) when work starts, or tick a subtask (exact title match) when its step is verified. Never batch ticks at close.',
        inputSchema: {
          type: 'object',
          properties: {
            project: { type: 'string', description: 'Project prefix (e.g. CRN)' },
            ticket_number: { type: 'number', description: 'Ticket number within the project (omit when creating)' },
            title: { type: 'string', description: 'Create mode: the new ticket title' },
            priority: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Create mode: default medium' },
            description: { type: 'string', description: 'Create mode: concise pointer text, never the wiki' },
            subtasks: {
              type: 'array',
              items: { type: 'string' },
              description: 'Create mode: subtask titles, born unticked'
            },
            status: { type: 'string', enum: ['todo', 'in_progress', 'done'] },
            subtask_title: { type: 'string', description: 'Exact subtask title to tick' },
            subtask_completed: { type: 'boolean', description: 'true = tick, false = untick (default true)' }
          },
          required: ['project']
        },
        sensitive: false
      },
      summary: (a) =>
        a.title && a.ticket_number === undefined
          ? `eunomia create ticket "${String(a.title).slice(0, 50)}"`
          : typeof a.ticket_number === 'number'
            ? `eunomia ticket #${a.ticket_number}${a.status ? ` -> ${a.status}` : ''}${a.subtask_title ? ` tick "${String(a.subtask_title).slice(0, 40)}"` : ''}`
            : 'eunomia ticket (no target given)',
      run: async (args) => {
        const project = String(args.project ?? '')
        if (typeof args.title === 'string' && args.ticket_number === undefined) {
          const res = eunomia.ticketCreate({
            project,
            title: args.title,
            priority: typeof args.priority === 'string' ? args.priority : undefined,
            description: typeof args.description === 'string' ? args.description : undefined,
            subtasks: Array.isArray(args.subtasks) ? args.subtasks.map(String) : undefined
          })
          if (!res.ok) return `Ticket create failed: ${res.error}`
          return `Ticket ${project}-${res.number} created in the record.`
        }
        if (typeof args.ticket_number !== 'number') {
          return 'eunomia_ticket is the WRITE door — it cannot READ. For state use eunomia_digest; for filtered rows use the Eunomia peer bulk door. Never invent rows you did not receive.'
        }
        const res = eunomia.ticketWrite({
          project,
          ticketNumber: Number(args.ticket_number),
          status: typeof args.status === 'string' ? args.status : undefined,
          subtaskTitle: typeof args.subtask_title === 'string' ? args.subtask_title : undefined,
          subtaskCompleted: args.subtask_completed === undefined ? true : Boolean(args.subtask_completed)
        })
        if (!res.ok) return `Ticket write failed: ${res.error}`
        return `Ticket #${args.ticket_number} updated.`
      }
    }
  ]
}