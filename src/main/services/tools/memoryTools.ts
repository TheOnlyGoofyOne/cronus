import type { MemoryCategory } from '@shared/types'
import type { ToolSpec } from './ToolRegistry'
import type { MemoryService } from '../MemoryService'

// CRN-29: the three live categories. Legacy values (preference/project/fact/
// goal) migrated to semantic; new writes only use these three.
const CATEGORIES: MemoryCategory[] = ['semantic', 'episodic', 'procedural']

export function memoryTools(memory: MemoryService): ToolSpec[] {
  return [
    {
      def: {
        name: 'memory_save',
        description:
          'Save a durable memory to long-term memory. Categories: semantic (facts about the person — preferences, projects, goals), episodic (what happened), procedural (how things are done around here). One self-contained sentence each. CORRECTION LAW: when a stored fact is now wrong, pass supersedes_id with the old row id — the new fact replaces it and the old row is end-dated for history, never deleted.',
        inputSchema: {
          type: 'object',
          properties: {
            content: { type: 'string', description: 'One self-contained sentence' },
            category: { type: 'string', enum: CATEGORIES },
            supersedes_id: { type: 'number', description: 'Optional: id of the memory this one corrects' }
          },
          required: ['content', 'category']
        },
        sensitive: false
      },
      summary: (a) => String(a.content ?? '').slice(0, 80),
      run: async (a) => {
        const category = CATEGORIES.includes(a.category as MemoryCategory)
          ? (a.category as MemoryCategory)
          : 'semantic'
        const id = await memory.saveMemory(String(a.content), category, {
          supersedesId: typeof a.supersedes_id === 'number' ? a.supersedes_id : undefined
        })
        if (id === -1) return `Supersedes target #${a.supersedes_id} does not exist — nothing written.`
        return `Remembered (#${id}).`
      }
    },
    {
      def: {
        name: 'memory_search',
        description:
          'Search long-term memory for saved facts about the user. Relevant memories are also auto-recalled each turn; use this for explicit lookups.',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query']
        },
        sensitive: false
      },
      summary: (a) => String(a.query ?? ''),
      run: async (a) => {
        const hits = await memory.recall(String(a.query), 8)
        if (hits.length === 0) return 'No matching memories.'
        return hits.map((m) => `#${m.id} [${m.category}] ${m.content}`).join('\n')
      }
    },
    // CRN-4 (ruling 9): note_write / note_list / note_read are DEAD — notes
    // are gone entirely; a filed chat saves reports into its project folder.
    {
      def: {
        name: 'memory_delete',
        description: 'Delete a saved memory by its id (use when the user asks you to forget something).',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'number' } },
          required: ['id']
        },
        sensitive: false
      },
      summary: (a) => `#${Number(a.id)}`,
      run: async (a) => {
        memory.deleteMemory(Number(a.id))
        return `Forgotten (#${Number(a.id)}).`
      }
    }
  ]
}
