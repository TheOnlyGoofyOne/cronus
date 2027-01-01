import type { ToolSpec } from './ToolRegistry'
import type { EunomiaService } from '../eunomia/EunomiaService'

/**
 * EUNOMIA in-process verbs (CRN-18 M2, CRN-45 full surface). The in-process
 * twin mirrors mcp\eunomia\server.mjs VERB FOR VERB — same five tools, same
 * schemas, same teaching errors: digest (state from rows, never docs), bulk
 * (filtered reads + ticket scope + regex search), project (create / edit /
 * archive), ticket (create + edit EVERY field + full subtask lifecycle),
 * receipt (ONE concise sentence, immutable). Parity law: both doors,
 * identical surface — same build, same battery.
 */
export function eunomiaTools(eunomia: EunomiaService): ToolSpec[] {
  return [
    {
      def: {
        name: 'eunomia_digest',
        description:
          'One call = full project state from the record: project rows, tickets with statuses, open subtask count, receipt counts and the last receipts, plus where the docs live. No doc reads. Archived projects and tickets are excluded from daily pulls. Omit project for every project.',
        inputSchema: {
          type: 'object',
          properties: {
            project: { type: 'string', description: 'Project prefix (CRN, SHOW...). Omit for all projects.' }
          }
        },
        sensitive: false
      },
      summary: (a) => `eunomia digest ${a.project ? `for ${a.project}` : '(all projects)'}`,
      run: async (args) => {
        const rows = eunomia.digest(typeof args.project === 'string' ? args.project : undefined)
        if (!rows.length) {
          return args.project
            ? `No project with prefix ${args.project}. To create one, use eunomia_project with create:true.`
            : 'Eunomia is empty — no projects yet. To create one, use eunomia_project with create:true.'
        }
        return JSON.stringify(rows, null, 1)
      }
    },
    {
      def: {
        name: 'eunomia_bulk',
        description:
          'Filtered reads over the record: table = tickets | subtasks | receipts, optional project prefix, optional status (tickets) / completed (subtasks) / kind (receipts) filter, optional ticket number (scopes subtasks/receipts to one ticket), optional include_archived (tickets), optional limit (default 50). For cross-board search pass query (regex) INSTEAD of table — it searches ticket titles, descriptions, and subtask titles across all projects, archived excluded.',
        inputSchema: {
          type: 'object',
          properties: {
            table: { type: 'string', enum: ['tickets', 'subtasks', 'receipts'] },
            project: { type: 'string' },
            status: { type: 'string', description: 'tickets only: todo | in_progress | done' },
            completed: { type: 'boolean', description: 'subtasks only' },
            kind: {
              type: 'string',
              description: 'receipts only: event | battery | commit | decision | bug | close'
            },
            ticket: { type: 'number', description: 'scope subtasks/receipts to one ticket number' },
            include_archived: {
              type: 'boolean',
              description: 'tickets only: true = include archived rows (default false)'
            },
            query: {
              type: 'string',
              description: 'regex search across titles/descriptions/subtasks — instead of table'
            },
            order: {
              type: 'string',
              enum: ['number_asc', 'number_desc', 'created_asc', 'created_desc'],
              description: 'tickets only: sort order (default number_asc).'
            },
            limit: { type: 'number' }
          },
          required: ['table']
        },
        sensitive: false
      },
      summary: (a) =>
        a.query !== undefined
          ? `eunomia search /${String(a.query).slice(0, 40)}/`
          : `eunomia bulk ${String(a.table ?? '?')}${a.project ? ` ${a.project}` : ''}`,
      run: async (args) =>
        eunomia.bulk({
          table: typeof args.table === 'string' ? args.table : undefined,
          project: typeof args.project === 'string' ? args.project : undefined,
          status: typeof args.status === 'string' ? args.status : undefined,
          completed: typeof args.completed === 'boolean' ? args.completed : undefined,
          kind: typeof args.kind === 'string' ? args.kind : undefined,
          ticket: typeof args.ticket === 'number' ? args.ticket : undefined,
          includeArchived: args.include_archived === true,
          query: typeof args.query === 'string' ? args.query : undefined,
          order: typeof args.order === 'string' ? args.order : undefined,
          limit: typeof args.limit === 'number' ? args.limit : undefined
        })
    },
    {
      def: {
        name: 'eunomia_project',
        description:
          'The ONLY door to project writes. CREATE: pass create:true with project (the prefix, e.g. CRN) and name (folder optional, defaults to prefix). EDIT: pass project + any of name, folder, status (active|archived). ARCHIVE: pass project + archive:true — archived leaves the daily pulls; rows never die.',
        inputSchema: {
          type: 'object',
          properties: {
            create: { type: 'boolean', description: 'true = create a new project (needs project prefix + name)' },
            project: { type: 'string', description: 'Project prefix (e.g. CRN)' },
            name: { type: 'string' },
            folder: { type: 'string', description: 'Doc home; defaults to the prefix' },
            status: { type: 'string', enum: ['active', 'archived'] },
            archive: { type: 'boolean', description: 'true = archive, false = unarchive' }
          },
          required: ['project']
        },
        sensitive: false
      },
      summary: (a) =>
        a.create === true
          ? `eunomia create project ${String(a.project ?? '?')}`
          : a.archive === true
            ? `eunomia archive project ${String(a.project ?? '?')}`
            : `eunomia edit project ${String(a.project ?? '?')}`,
      run: async (args) =>
        eunomia.projectWrite({
          create: args.create === true,
          project: typeof args.project === 'string' ? args.project : undefined,
          name: typeof args.name === 'string' ? args.name : undefined,
          folder: typeof args.folder === 'string' ? args.folder : undefined,
          status: typeof args.status === 'string' ? args.status : undefined,
          archive: typeof args.archive === 'boolean' ? args.archive : undefined
        })
    },
    {
      def: {
        name: 'eunomia_ticket',
        description:
          'The ONLY door to ticket writes — never touch the database with raw SQL. CREATE: pass create:true with title (plus optional priority, description, subtasks array) — the number is assigned (max+1). EDIT: pass ticket_number with ANY of title, description, priority, doc_path, position, status (todo|in_progress|done), archive (true/false) — every field you pass lands, or the door says so. SUBTASKS: subtasks array adds boxes mid-build; subtask_title (exact, unique) with subtask_completed (tick/untick), subtask_new_title (rename), subtask_delete, or subtask_position (0/negative = front, ticket renumbers automatically — the bug-jump move).',
        inputSchema: {
          type: 'object',
          properties: {
            create: { type: 'boolean', description: 'true = create (title required)' },
            project: { type: 'string' },
            ticket_number: { type: 'number', description: 'Omit when creating' },
            title: { type: 'string', description: 'Create: the new ticket title. Edit: rename.' },
            priority: { type: 'string', enum: ['low', 'medium', 'high'], description: 'default medium at create' },
            description: { type: 'string', description: 'concise pointer text, never the wiki' },
            doc_path: { type: 'string', description: 'pointer to the full story doc' },
            position: { type: 'number' },
            subtasks: { type: 'array', items: { type: 'string' }, description: 'subtask titles to add, born unticked' },
            status: { type: 'string', enum: ['todo', 'in_progress', 'done'] },
            archive: { type: 'boolean', description: 'true = archive the ticket, false = restore' },
            subtask_title: { type: 'string', description: 'Exact subtask title to act on' },
            subtask_completed: { type: 'boolean', description: 'false = untick (default true)' },
            subtask_new_title: { type: 'string', description: 'rename the subtask matched by subtask_title' },
            subtask_delete: { type: 'boolean', description: 'true = delete the subtask matched by subtask_title' },
            subtask_position: {
              type: 'number',
              description:
                'move the subtask to this position; 0 or negative = front; ticket renumbers automatically'
            }
          },
          required: ['project']
        },
        sensitive: false
      },
      summary: (a) =>
        a.create === true ||
        (a.title !== undefined && a.ticket_number === undefined && a.subtask_title === undefined)
          ? `eunomia create ticket "${String(a.title ?? '').slice(0, 50)}"`
          : typeof a.ticket_number === 'number'
            ? `eunomia ticket #${a.ticket_number}${a.status ? ` -> ${a.status}` : ''}${
                a.subtask_title ? ` op "${String(a.subtask_title).slice(0, 40)}"` : ''
              }`
            : 'eunomia ticket (no target given)',
      run: async (args) => {
        const project = String(args.project ?? '')
        // create detection MUST match server.mjs handleToolCall() exactly
        const creating =
          args.create === true ||
          (typeof args.title === 'string' && args.ticket_number === undefined && args.subtask_title === undefined)
        if (creating) {
          const res = eunomia.ticketCreate({
            project,
            title: String(args.title ?? ''),
            priority: typeof args.priority === 'string' ? args.priority : undefined,
            description: typeof args.description === 'string' ? args.description : undefined,
            subtasks: Array.isArray(args.subtasks) ? args.subtasks.map(String) : undefined
          })
          if (!res.ok) return `Ticket create failed: ${res.error}`
          return `Ticket ${res.prefix ?? project.toUpperCase()}-${res.number} created in the record${
            res.born ? ` with ${res.born} subtasks` : ''
          }.`
        }
        if (typeof args.ticket_number !== 'number') {
          return 'eunomia_ticket is the WRITE door — it cannot READ. For state use eunomia_digest; for filtered rows use eunomia_bulk. Never invent rows you did not receive.'
        }
        const res = eunomia.ticketWrite({
          project,
          ticketNumber: Number(args.ticket_number),
          title: typeof args.title === 'string' ? args.title : undefined,
          description: typeof args.description === 'string' ? args.description : undefined,
          priority: typeof args.priority === 'string' ? args.priority : undefined,
          docPath: typeof args.doc_path === 'string' ? args.doc_path : undefined,
          position: typeof args.position === 'number' ? args.position : undefined,
          status: typeof args.status === 'string' ? args.status : undefined,
          archive: typeof args.archive === 'boolean' ? args.archive : undefined,
          subtasks: Array.isArray(args.subtasks) ? args.subtasks.map(String) : undefined,
          subtaskTitle: typeof args.subtask_title === 'string' ? args.subtask_title : undefined,
          subtaskCompleted: args.subtask_completed === undefined ? true : Boolean(args.subtask_completed),
          subtaskNewTitle: typeof args.subtask_new_title === 'string' ? args.subtask_new_title : undefined,
          subtaskDelete: args.subtask_delete === true,
          subtaskPosition: typeof args.subtask_position === 'number' ? args.subtask_position : undefined
        })
        if (!res.ok) return `Ticket write failed: ${res.error}`
        return res.message ?? `Ticket #${args.ticket_number} updated.`
      }
    },
    {
      def: {
        name: 'eunomia_receipt',
        description:
          'Write ONE concise-sentence receipt into the record — the same session it happened. Receipts are immutable: corrections are new receipts. kind: event | battery | commit | decision | bug | close. Ticket number optional.',
        inputSchema: {
          type: 'object',
          properties: {
            project: { type: 'string', description: 'Project prefix' },
            ticket_number: { type: 'number', description: 'Optional ticket number within the project' },
            kind: { type: 'string', enum: ['event', 'battery', 'commit', 'decision', 'bug', 'close'] },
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
    }
  ]
}