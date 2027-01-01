import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import { join } from 'path'
import type {
  AuditEntry,
  ChatMessage,
  ConversationMeta,
  MemoryCategory,
  MemoryItem,
  ProjectFolderMeta
} from '@shared/types'
import type { ToolCall, ToolOutcome } from '@shared/tools'
import { COMPACT_NOTICE } from '@shared/types'
import { decryptText, encryptText } from './secureText'
import { dataHome, cronusRoot } from './dataPaths'
import { cosine, type EmbeddingService } from './EmbeddingService'

interface SqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): {
    run(...params: unknown[]): unknown
    all(...params: unknown[]): unknown[]
    get(...params: unknown[]): unknown
  }
}

interface JsonStore {
  messages: ChatMessage[]
  memories: { id: number; content: string; category: MemoryCategory; embedding: number[] | null; createdAt: string }[]
  audit: AuditEntry[]
  /** CRN-4 (ruling 9): notes are dead — old JSON files may carry a `notes`
   *  array; it is ignored, never read or written. */
  notes?: unknown[]
  /** compaction: running summary of the (single) JSON session */
  summary?: string
}

const COSINE_THRESHOLD = 0.28
const AUDIT_KEEP = 500

/**
 * Persistence spine: conversations, long-term memories (with vector
 * recall), and the tool audit log. Content columns are encrypted at rest
 * via safeStorage; embeddings are computed on plaintext before
 * encryption. Prefers `node:sqlite`, JSON fallback if unavailable.
 */
export class MemoryService {
  private db: SqliteDatabase | null = null
  private conversationId = 0
  private jsonFile = ''
  private json: JsonStore = { messages: [], memories: [], audit: [] }

  constructor(private readonly embeddings: EmbeddingService) {}

  async init(): Promise<void> {
    const dir = dataHome() // CRN-19: organs live in the Cronus home, not the profile
    try {
      const sqlite = (await import('node:sqlite')) as unknown as {
        DatabaseSync: new (path: string) => SqliteDatabase
      }
      this.db = new sqlite.DatabaseSync(join(dir, 'cronus-memory.db'))
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS conversations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          started_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_id INTEGER NOT NULL REFERENCES conversations(id),
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id);
        CREATE TABLE IF NOT EXISTS memories (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          content TEXT NOT NULL,
          category TEXT NOT NULL,
          embedding TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS audit (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts TEXT NOT NULL,
          tool TEXT NOT NULL,
          summary TEXT NOT NULL,
          status TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS notes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          title TEXT NOT NULL,
          content TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `)
      // multi-session columns (added on upgrade for existing databases)
      this.addColumnIfMissing('conversations', 'title', 'TEXT')
      this.addColumnIfMissing('conversations', 'updated_at', 'TEXT')
      // compaction: the running summary of the session's compacted past (COMPACT-2)
      this.addColumnIfMissing('conversations', 'summary', 'TEXT')
      // telemetry receipts (added on upgrade — JSON blob, nullable)
      this.addColumnIfMissing('messages', 'usage_json', 'TEXT')
      // CRN-29 M1 — provenance + validity windows on memories. A corrected
      // fact gets END-DATED, never deleted (the Zep lesson from LEARN-28):
      // the assistant must know current truth AND history.
      this.addColumnIfMissing('memories', 'source', 'TEXT')
      this.addColumnIfMissing('memories', 'valid_from', 'TEXT')
      this.addColumnIfMissing('memories', 'valid_until', 'TEXT')
      this.addColumnIfMissing('memories', 'tags', 'TEXT')
      // one-time migration (idempotent): legacy categories fold into
      // semantic — they were all facts about the person; episodic and
      // procedural are born with the sleep job.
      this.db.exec(
        `UPDATE memories SET category = 'semantic' WHERE category IN ('preference','project','fact','goal')`
      )
      this.db.exec(`UPDATE memories SET source = 'chat' WHERE source IS NULL`)
      this.db.exec(
        `UPDATE memories SET valid_from = created_at WHERE valid_from IS NULL AND created_at IS NOT NULL`
      )
      // CRN-4 (2026-12-29): project folders — a folder IS a chat's abilities.
      // territoryPaths + grants are encrypted JSON arrays (same safeStorage as
      // titles/content); folder_id on conversations is NULL = unfiled.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS project_folders (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          territory TEXT NOT NULL,
          grants TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `)
      this.addColumnIfMissing('conversations', 'folder_id', 'INTEGER')
      // CRN-42: folder elevation — a HUMAN-issued flag that lets the folder's
      // chats run sensitive tools card-free (Alan ruling 2027-01-01: tools
      // only; outside-territory path cards never ride on it). Plaintext
      // boolean on purpose: it is not personal data (grants/territory stay
      // encrypted). The agent can never set it — desktop IPC door only.
      this.addColumnIfMissing('project_folders', 'elevated', 'INTEGER NOT NULL DEFAULT 0')
      // CRN-44: the unattended lane — pinned sorts it to the top of the
      // library; protected refuses deletion. Plain integers on purpose:
      // structure, not personal data (same reasoning as elevated).
      this.addColumnIfMissing('project_folders', 'pinned', 'INTEGER NOT NULL DEFAULT 0')
      this.addColumnIfMissing('project_folders', 'protected', 'INTEGER NOT NULL DEFAULT 0')
      const last = this.db
        .prepare('SELECT id FROM conversations ORDER BY id DESC LIMIT 1')
        .get() as { id: number } | undefined
      this.conversationId = last?.id ?? this.createConversation()
      console.log('[memory] node:sqlite active, conversation', this.conversationId)
    } catch (err) {
      console.warn('[memory] node:sqlite unavailable, using JSON fallback:', err)
      this.jsonFile = join(dir, 'cronus-history.json')
      try {
        if (existsSync(this.jsonFile)) {
          const raw = JSON.parse(readFileSync(this.jsonFile, 'utf-8')) as unknown
          // migrate the phase-3 shape (plain message array)
          const parsed = Array.isArray(raw)
            ? { messages: raw as ChatMessage[], memories: [], audit: [], notes: [] }
            : (raw as JsonStore)
          this.json = { ...parsed, notes: parsed.notes ?? [] }
        }
      } catch {
        /* fresh store */
      }
    }
  }

  // ── conversations ──────────────────────────────────────────────

  history(): ChatMessage[] {
    if (this.db) {
      const rows = this.db
        .prepare(
          'SELECT role, content, usage_json FROM messages WHERE conversation_id = ? ORDER BY id'
        )
        .all(this.conversationId) as {
        role: string // 'compaction' markers live here too — free TEXT column
        content: string
        usage_json: string | null
      }[]
      return rows.map((r): ChatMessage | null => {
        // HANDOFF-ARCHIVE: a persisted compaction marker — mapped back to the
        // notice shape (one-liner + its own summary/archive path) so the ✉
        // survives restarts AT ITS POSITION in the transcript
        if (r.role === 'compaction') {
          let payload: { summary?: string; archivePath?: string } = {}
          try {
            payload = JSON.parse(decryptText(r.content)) as typeof payload
          } catch {
            /* corrupt marker — still show the one-liner */
          }
          return {
            role: 'assistant' as const,
            content: COMPACT_NOTICE,
            notice: true,
            ...(payload.summary ? { handoffSummary: payload.summary } : {}),
            ...(payload.archivePath ? { handoffPath: payload.archivePath } : {})
          }
        }
        // CRN-39: a persisted tool round — calls (with the round's narration)
        // and results map back to structured rows so the recent past rides
        // the wire and renders as tool lines after a reload
        if (r.role === 'toolcall') {
          try {
            const p = JSON.parse(decryptText(r.content)) as { text?: string; calls?: ToolCall[] }
            return { role: 'assistant' as const, content: p.text ?? '', toolCalls: p.calls ?? [] }
          } catch {
            return null // corrupt tool row — dropped, filtered below
          }
        }
        if (r.role === 'toolresult') {
          try {
            const p = JSON.parse(decryptText(r.content)) as { results?: ToolOutcome[] }
            return { role: 'assistant' as const, content: '', toolResults: p.results ?? [] }
          } catch {
            return null
          }
        }
        // CRN-9 M1: a persisted show_card — mapped back to its envelope so the
        // visual card survives reloads AT ITS POSITION in the transcript
        if (r.role === 'card') {
          try {
            const envelope = JSON.parse(decryptText(r.content)) as NonNullable<ChatMessage['card']>
            return { role: 'assistant' as const, content: '', card: envelope }
          } catch {
            return null // corrupt card row — dropped, filtered below
          }
        }
        const msg: ChatMessage = { role: r.role as ChatMessage['role'], content: decryptText(r.content) }
        if (r.usage_json) {
          try {
            msg.usage = JSON.parse(r.usage_json) as ChatMessage['usage']
          } catch {
            /* corrupt receipt — drop it, keep the message */
          }
        }
        return msg
      }).filter((m): m is ChatMessage => m !== null)
    }
    return this.json.messages
  }

  append(role: ChatMessage['role'], content: string, usage?: ChatMessage['usage']): void {
    if (!content.trim()) return
    if (this.db) {
      const now = new Date().toISOString()
      this.db
        .prepare(
          'INSERT INTO messages (conversation_id, role, content, usage_json, created_at) VALUES (?, ?, ?, ?, ?)'
        )
        .run(
          this.conversationId,
          role,
          encryptText(content),
          usage ? JSON.stringify(usage) : null,
          now
        )
      // first user message names the session; every message bumps its time
      const conv = this.db
        .prepare('SELECT title FROM conversations WHERE id = ?')
        .get(this.conversationId) as { title: string | null } | undefined
      if (role === 'user' && !conv?.title) {
        const title = content.trim().replace(/\s+/g, ' ').slice(0, 80)
        this.db
          .prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?')
          .run(encryptText(title), now, this.conversationId)
      } else {
        this.db
          .prepare('UPDATE conversations SET updated_at = ? WHERE id = ?')
          .run(now, this.conversationId)
      }
      return
    }
    this.json.messages.push({ role, content, ...(usage ? { usage } : {}) })
    this.persistJson()
  }

  /** CRN-39: persist one tool round VERBATIM — the calls (with the round's
   *  narration text) and their results — so the recent past survives the
   *  turn boundary. Two rows per round ('toolcall' + 'toolresult'), both
   *  encrypted like every other content column. Results arrive already
   *  capped at the tool layer (capToolResult); storage stays dumb. */
  appendToolRound(text: string, calls: ToolCall[], results: ToolOutcome[]): void {
    if (!calls.length) return
    const callPayload = JSON.stringify({
      text,
      calls: calls.map((c) => ({ id: c.id, name: c.name, args: c.args }))
    })
    const resultPayload = JSON.stringify({
      results: results.map((r) => ({ id: r.id, name: r.name, result: r.result, ...(r.isError ? { isError: true } : {}) }))
    })
    if (this.db) {
      const now = new Date().toISOString()
      const ins = this.db.prepare(
        'INSERT INTO messages (conversation_id, role, content, created_at) VALUES (?, ?, ?, ?)'
      )
      ins.run(this.conversationId, 'toolcall', encryptText(callPayload), now)
      if (results.length) ins.run(this.conversationId, 'toolresult', encryptText(resultPayload), now)
      this.db
        .prepare('UPDATE conversations SET updated_at = ? WHERE id = ?')
        .run(now, this.conversationId)
      return
    }
    this.json.messages.push({ role: 'assistant', content: text, toolCalls: calls })
    if (results.length) this.json.messages.push({ role: 'assistant', content: '', toolResults: results })
    this.persistJson()
  }

  /** id of the session currently being read/written */
  activeConversationId(): number {
    return this.conversationId
  }

  /** Compaction summary of the ACTIVE session (law 2: the verbatim tail
   *  rides beside this summary; storage is never trimmed — only travel). */
  getSummary(): string {
    if (this.db) {
      const row = this.db
        .prepare('SELECT summary FROM conversations WHERE id = ?')
        .get(this.conversationId) as { summary: string | null } | undefined
      return row?.summary ? decryptText(row.summary) : ''
    }
    return this.json.summary ?? ''
  }

  /** write the session's running summary (encrypted at rest like title/content).
   *  HANDOFF-ARCHIVE: also exports a plaintext .md copy for the human — the
   *  DB stays the single source of truth for what the model sees; the file is
   *  a human-facing export, never read back in. Returns the archive path. */
  saveSummary(text: string): string | undefined {
    const clean = text.trim()
    if (!clean) return undefined
    if (this.db) {
      this.db
        .prepare('UPDATE conversations SET summary = ? WHERE id = ?')
        .run(encryptText(clean), this.conversationId)
    } else {
      this.json.summary = clean
      this.persistJson()
    }
    return this.archiveHandoff(clean)
  }

  /** HANDOFF-ARCHIVE: directory where plaintext handoff exports live */
  handoffDir(): string {
    return join(cronusRoot(), 'compaction-handoffs')
  }

  /** HANDOFF-ARCHIVE: write the summary to <handoffDir>/YYYY-MM-DD-HHmm-session-<id>.md.
   *  Never throws — an archive failure must never break compaction (house rule:
   *  logging/archive is the ledger, not the product). */
  private archiveHandoff(summary: string): string | undefined {
    try {
      const dir = this.handoffDir()
      mkdirSync(dir, { recursive: true })
      const now = new Date()
      const pad = (n: number): string => String(n).padStart(2, '0')
      const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
      const path = join(dir, `${stamp}-session-${this.conversationId}.md`)
      const title = this.activeTitle()
      const body =
        `# Compaction handoff — ${title}\n\n` +
        `**Session:** ${this.conversationId} · **Archived:** ${now.toISOString()}\n\n---\n\n${summary}\n`
      writeFileSync(path, body, 'utf-8')
      return path
    } catch (err) {
      console.error('[memory] handoff archive write failed:', err)
      return undefined
    }
  }

  /** CRN-9 M1: persist a show_card envelope as a 'card' row — the visual card
   *  is part of the transcript and survives reloads at its position. Never
   *  throws: a persistence failure must never break the turn. */
  appendCard(envelope: NonNullable<ChatMessage['card']>): void {
    const now = new Date().toISOString()
    try {
      if (this.db) {
        this.db
          .prepare(
            'INSERT INTO messages (conversation_id, role, content, created_at) VALUES (?, ?, ?, ?)'
          )
          .run(this.conversationId, 'card', encryptText(JSON.stringify(envelope)), now)
        this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, this.conversationId)
        return
      }
      this.json.messages.push({ role: 'assistant', content: '', card: envelope })
    } catch (err) {
      console.warn('[crn-9] card persistence failed:', err)
    }
  }

  /** HANDOFF-ARCHIVE: persist a compaction marker as a 'compaction' row —
   *  the ✉ stays in the transcript at its position across restarts, each
   *  linking ITS OWN handoff (summary + archive file ride encrypted inside).
   *  Never throws: a marker failure must never break compaction. */
  appendCompactionNotice(summary: string, archivePath?: string): void {
    const payload = JSON.stringify({ summary, ...(archivePath ? { archivePath } : {}) })
    const now = new Date().toISOString()
    try {
      if (this.db) {
        this.db
          .prepare(
            'INSERT INTO messages (conversation_id, role, content, created_at) VALUES (?, ?, ?, ?)'
          )
          .run(this.conversationId, 'compaction', encryptText(payload), now)
        this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, this.conversationId)
        return
      }
      this.json.messages.push({
        role: 'assistant',
        content: COMPACT_NOTICE,
        notice: true,
        handoffSummary: summary,
        ...(archivePath ? { handoffPath: archivePath } : {})
      })
      this.persistJson()
    } catch (err) {
      console.error('[memory] compaction marker persist failed:', err)
    }
  }

  /** active session's display title (decrypted), for the archive header */
  private activeTitle(): string {
    if (this.db) {
      const conv = this.db
        .prepare('SELECT title FROM conversations WHERE id = ?')
        .get(this.conversationId) as { title: string | null } | undefined
      if (conv?.title) return decryptText(conv.title)
      const first = this.db
        .prepare(
          `SELECT content FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY id LIMIT 1`
        )
        .get(this.conversationId) as { content: string | null } | undefined
      if (first?.content) {
        const text = decryptText(first.content).trim().replace(/\s+/g, ' ')
        if (text) return text.length > 60 ? `${text.slice(0, 60)}…` : text
      }
    }
    const firstUser = this.json.messages.find((m) => m.role === 'user')?.content
    if (firstUser) {
      const text = firstUser.trim().replace(/\s+/g, ' ')
      if (text) return text.length > 60 ? `${text.slice(0, 60)}…` : text
    }
    return 'New chat'
  }

  /** every saved session, most-recently-updated first */
  listConversations(): ConversationMeta[] {
    if (this.db) {
      const rows = this.db
        .prepare(
          `SELECT c.id AS id, c.title AS title, c.started_at AS started_at, c.updated_at AS updated_at,
                  c.folder_id AS folder_id,
                  (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS msg_count,
                  (SELECT content FROM messages m WHERE m.conversation_id = c.id AND m.role = 'user'
                     ORDER BY m.id LIMIT 1) AS first_user
             FROM conversations c
            ORDER BY COALESCE(c.updated_at, c.started_at) DESC`
        )
        .all() as {
        id: number
        title: string | null
        started_at: string
        updated_at: string | null
        folder_id: number | null
        msg_count: number
        first_user: string | null
      }[]
      // hide empty sessions except the one we're actively in (the user's
      // brand-new "New chat" should still appear at the top)
      return rows
        .filter((r) => r.msg_count > 0 || r.id === this.conversationId)
        .map((r) => ({
          id: r.id,
          title: this.titleFor(r.title, r.first_user),
          updatedAt: r.updated_at ?? r.started_at,
          messageCount: r.msg_count,
          folderId: r.folder_id ?? null
        }))
    }
    const first = this.json.messages.find((m) => m.role === 'user')?.content ?? null
    return this.json.messages.length > 0
      ? [{ id: 1, title: this.titleFor(null, first), updatedAt: new Date().toISOString(), messageCount: this.json.messages.length, folderId: null }]
      : []
  }

  /** make `id` the active session and return its messages */
  switchConversation(id: number): ChatMessage[] {
    if (this.db) {
      const exists = this.db.prepare('SELECT id FROM conversations WHERE id = ?').get(id)
      if (exists) this.conversationId = id
      return this.history()
    }
    return this.json.messages
  }

  /**
   * Delete a session. If it was the active one, fall back to the most
   * recent remaining session (or a fresh empty one). Returns the resulting
   * active id + its messages so the UI can re-render immediately.
   */
  deleteConversation(id: number): { activeId: number; messages: ChatMessage[] } {
    if (this.db) {
      this.db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id)
      this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id)
      if (id === this.conversationId) {
        const last = this.db
          .prepare('SELECT id FROM conversations ORDER BY COALESCE(updated_at, started_at) DESC LIMIT 1')
          .get() as { id: number } | undefined
        this.conversationId = last?.id ?? this.createConversation()
      }
      return { activeId: this.conversationId, messages: this.history() }
    }
    this.json.messages = []
    this.persistJson()
    return { activeId: 1, messages: [] }
  }

  /** give a session a custom title */
  renameConversation(id: number, title: string): void {
    const clean = title.trim().slice(0, 80)
    if (!clean) return
    if (this.db) {
      this.db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(encryptText(clean), id)
    }
  }

  // ── project folders (CRN-4: folders carry abilities) ─────────────

  private folderRow(id: number): {
    id: number
    name: string
    territory: string
    grants: string
    created_at: string
    elevated: number
    pinned: number
    protected: number
  } | null {
    if (!this.db) return null
    return (
      (this.db
        .prepare(
          'SELECT id, name, territory, grants, created_at, elevated, pinned, protected FROM project_folders WHERE id = ?'
        )
        .get(id) as {
        id: number
        name: string
        territory: string
        grants: string
        created_at: string
        elevated: number
        pinned: number
        protected: number
      }
        | undefined) ?? null
    )
  }

  private folderMeta(row: {
    id: number
    name: string
    territory: string
    grants: string
    created_at: string
    elevated: number
    pinned: number
    protected: number
  }): ProjectFolderMeta {
    let paths: string[] = []
    let grants: string[] = []
    try {
      paths = JSON.parse(decryptText(row.territory)) as string[]
    } catch {
      /* corrupt/legacy row — empty territory beats a crash */
    }
    try {
      grants = JSON.parse(decryptText(row.grants)) as string[]
    } catch {
      /* same */
    }
    const chatCount = this.db
      ? (
          this.db
            .prepare('SELECT COUNT(*) AS n FROM conversations WHERE folder_id = ?')
            .get(row.id) as { n: number }
        ).n
      : 0
    return {
      id: row.id,
      name: decryptText(row.name) || 'Project',
      territoryPaths: paths,
      grants,
      elevated: row.elevated === 1,
      pinned: row.pinned === 1,
      protected: row.protected === 1,
      createdAt: row.created_at,
      chatCount
    }
  }

  /** every project folder — pinned FIRST (CRN-44: the unattended lane is
   *  infrastructure, not a project), then oldest first as before */
  listFolders(): ProjectFolderMeta[] {
    if (!this.db) return []
    const rows = this.db
      .prepare(
        'SELECT id, name, territory, grants, created_at, elevated, pinned, protected FROM project_folders ORDER BY pinned DESC, id'
      )
      .all() as {
      id: number
      name: string
      territory: string
      grants: string
      created_at: string
      elevated: number
      pinned: number
      protected: number
    }[]
    return rows.map((r) => this.folderMeta(r))
  }

  /** create a project folder; territoryPaths = the folder(s) picked at creation */
  createFolder(name: string, territoryPaths: string[]): ProjectFolderMeta {
    const clean = name.trim().slice(0, 80) || 'Project'
    const paths = (territoryPaths ?? []).filter((p) => typeof p === 'string' && p.trim())
    if (!this.db) throw new Error('folders require the sqlite store')
    const now = new Date().toISOString()
    const res = this.db
      .prepare(
        'INSERT INTO project_folders (name, territory, grants, created_at) VALUES (?, ?, ?, ?)'
      )
      .run(encryptText(clean), encryptText(JSON.stringify(paths)), encryptText('[]'), now) as {
      lastInsertRowid: number | bigint
    }
    const row = this.folderRow(Number(res.lastInsertRowid))
    if (!row) throw new Error('folder insert failed')
    // CRN-9 M1: scaffold cards/ in every territory path — the show_card home.
    // Best-effort: a protected/unwritable root must not fail folder creation;
    // fs_write can still create cards/ later on demand.
    for (const p of paths) {
      try {
        mkdirSync(join(p, 'cards'), { recursive: true })
      } catch (err) {
        console.warn('[crn-9] cards/ scaffold skipped for', p, err)
      }
    }
    console.log('[crn-4] folder created:', row.id, clean, paths)
    return this.folderMeta(row)
  }

  /**
   * CRN-44 (director ruling 2027-01-01, after the ASSHOLE rename test):
   * the protected lane is infrastructure — name and rights are IMMUTABLE.
   * Every mutation door refuses it with a plain message.
   */
  private refuseIfProtected(id: number): void {
    const row = this.folderRow(id)
    if (row?.protected === 1) {
      throw new Error('Protected lane — its name and rights are immutable.')
    }
  }

  renameFolder(id: number, name: string): void {
    const clean = name.trim().slice(0, 80)
    if (!clean || !this.db) return
    this.refuseIfProtected(id)
    this.db.prepare('UPDATE project_folders SET name = ? WHERE id = ?').run(encryptText(clean), id)
  }

  /**
   * CRN-44: the Unattended Lane — seeded idempotently at startup so it can
   * never be missing when an origin-null / unfiled-origin fire comes looking
   * for a home. The lookup is the PROTECTED flag, never the name: a rename
   * must not spawn a second lane ("the lane is never two"). Territory lives
   * inside the cronus structure (CRN-19 law — no Windows dirs, ever).
   */
  seedUnattendedLane(): ProjectFolderMeta | null {
    if (!this.db) return null
    const existing = this.db
      .prepare('SELECT id FROM project_folders WHERE protected = 1 LIMIT 1')
      .get() as { id: number } | undefined
    if (existing) {
      const row = this.folderRow(existing.id)
      return row ? this.folderMeta(row) : null
    }
    const dir = join(cronusRoot(), 'unattended-lane')
    try {
      mkdirSync(dir, { recursive: true })
      mkdirSync(join(dir, 'cards'), { recursive: true })
    } catch (err) {
      console.warn('[crn-44] lane territory scaffold failed:', err)
    }
    const now = new Date().toISOString()
    const res = this.db
      .prepare(
        'INSERT INTO project_folders (name, territory, grants, created_at, pinned, protected) VALUES (?, ?, ?, ?, 1, 1)'
      )
      .run(encryptText('Unattended'), encryptText(JSON.stringify([dir])), encryptText('[]'), now) as {
      lastInsertRowid: number | bigint
    }
    const row = this.folderRow(Number(res.lastInsertRowid))
    console.log('[crn-44] unattended lane seeded:', row?.id, dir)
    return row ? this.folderMeta(row) : null
  }

  /**
   * Delete a folder — DESTRUCTIVE by ruling (Alan, 2026-12-24 lock #4, reaffirmed
   * 2026-12-29): the chats inside it are deleted too. No safety net, no
   * fallback-to-unfiled. Mirrors deleteConversation's active-session recovery.
   */
  deleteFolder(id: number): { activeId: number; messages: ChatMessage[] } {
    // CRN-44: the protected lane refuses deletion — a plain message, not a
    // crash. Every other folder op stays normal.
    const row = this.folderRow(id)
    if (row?.protected === 1) {
      throw new Error('Protected lane — the Unattended lane cannot be deleted.')
    }
    if (this.db) {
      const inside = this.db
        .prepare('SELECT id FROM conversations WHERE folder_id = ?')
        .all(id) as { id: number }[]
      const ids = inside.map((r) => r.id)
      for (const cid of ids) {
        this.db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(cid)
        this.db.prepare('DELETE FROM conversations WHERE id = ?').run(cid)
      }
      this.db.prepare('DELETE FROM project_folders WHERE id = ?').run(id)
      if (ids.includes(this.conversationId)) {
        const last = this.db
          .prepare('SELECT id FROM conversations ORDER BY COALESCE(updated_at, started_at) DESC LIMIT 1')
          .get() as { id: number } | undefined
        this.conversationId = last?.id ?? this.createConversation()
      }
      console.log('[crn-4] folder deleted:', id, 'chats removed:', ids.length)
      return { activeId: this.conversationId, messages: this.history() }
    }
    return { activeId: this.conversationId, messages: this.history() }
  }

  /** file a chat into a folder, or pull it out (folderId null = unfiled) */
  moveConversation(id: number, folderId: number | null): void {
    if (!this.db) return
    if (folderId !== null) {
      const exists = this.db.prepare('SELECT id FROM project_folders WHERE id = ?').get(folderId)
      if (!exists) return
    }
    this.db.prepare('UPDATE conversations SET folder_id = ? WHERE id = ?').run(folderId, id)
    console.log('[crn-4] conversation', id, folderId === null ? 'unfiled' : `filed → folder ${folderId}`)
  }

  /** CRN-24: the chat ids living in a folder (the folder-delete cache hook
   *  needs them BEFORE deleteFolder removes the rows) */
  conversationIdsInFolder(folderId: number): number[] {
    if (!this.db) return []
    const rows = this.db
      .prepare('SELECT id FROM conversations WHERE folder_id = ?')
      .all(folderId) as { id: number }[]
    return rows.map((r) => r.id)
  }

  /** which folder a conversation is filed in (null = unfiled) */
  folderOf(conversationId: number): number | null {
    if (!this.db) return null
    const row = this.db
      .prepare('SELECT folder_id FROM conversations WHERE id = ?')
      .get(conversationId) as { folder_id: number | null } | undefined
    return row?.folder_id ?? null
  }

  /**
   * The ENFORCEMENT read (SPINE 2): decrypted territory + grants for the
   * folder a conversation is filed in, or null when unfiled (unfiled = zero
   * reach — the caller suppresses path tools entirely, it does not consult
   * this). Kept separate from the meta list so the hot path never builds
   * titles/counts it does not need.
   */
  folderContextFor(conversationId: number): { folderId: number; territoryPaths: string[]; grants: string[]; elevated: boolean } | null {
    const folderId = this.folderOf(conversationId)
    if (folderId === null) return null
    const row = this.folderRow(folderId)
    if (!row) return null
    let paths: string[] = []
    let grants: string[] = []
    try {
      paths = JSON.parse(decryptText(row.territory)) as string[]
    } catch {
      /* empty beats a crash */
    }
    try {
      grants = JSON.parse(decryptText(row.grants)) as string[]
    } catch {
      /* same */
    }
    return { folderId, territoryPaths: paths, grants, elevated: row.elevated === 1 }
  }

  /**
   * CRN-42: the human-issued elevation flag (desktop door only — the agent
   * never sets it). Audit line both ways: the trail shows WHY a card was or
   * was not raised.
   */
  setFolderElevation(folderId: number, elevated: boolean): void {
    if (!this.db) return
    const row = this.folderRow(folderId)
    if (!row) return
    this.refuseIfProtected(folderId) // CRN-44: the lane's rights never change
    this.db
      .prepare('UPDATE project_folders SET elevated = ? WHERE id = ?')
      .run(elevated ? 1 : 0, folderId)
    const name = decryptText(row.name) || `folder ${folderId}`
    this.audit('folder-elevation', `${name}: ${elevated ? 'elevated (tools card-free)' : 'elevation revoked'}`, 'ok')
  }

  /** SPINE 3: persist an "Allow for this folder" grant onto the folder record */
  addFolderGrant(folderId: number, grant: string): void {
    if (!this.db) return
    const row = this.folderRow(folderId)
    if (!row) return
    this.refuseIfProtected(folderId) // CRN-44: the lane holds no saved grants
    let grants: string[] = []
    try {
      grants = JSON.parse(decryptText(row.grants)) as string[]
    } catch {
      /* start fresh */
    }
    if (!grants.includes(grant)) grants.push(grant)
    this.db
      .prepare('UPDATE project_folders SET grants = ? WHERE id = ?')
      .run(encryptText(JSON.stringify(grants)), folderId)
    console.log('[crn-4] grant saved to folder', folderId, ':', grant)
  }

  /** SPINE 3: revoke one saved grant from a folder (Vault → Permissions) */
  removeFolderGrant(folderId: number, grant: string): void {
    if (!this.db) return
    const row = this.folderRow(folderId)
    if (!row) return
    this.refuseIfProtected(folderId) // CRN-44: the lane holds no saved grants
    let grants: string[] = []
    try {
      grants = JSON.parse(decryptText(row.grants)) as string[]
    } catch {
      return
    }
    grants = grants.filter((g) => g !== grant)
    this.db
      .prepare('UPDATE project_folders SET grants = ? WHERE id = ?')
      .run(encryptText(JSON.stringify(grants)), folderId)
    console.log('[crn-4] grant revoked from folder', folderId, ':', grant)
  }

  /**
   * Start a new session — but reuse the current one if it's still empty,
   * so repeatedly hitting "New chat" doesn't spawn blank sessions.
   * Returns the id to make active.
   */
  newConversation(): number {
    if (this.db) {
      const count = this.db
        .prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?')
        .get(this.conversationId) as { n: number }
      if (count.n === 0) return this.conversationId
      this.conversationId = this.createConversation()
      return this.conversationId
    }
    this.json.messages = []
    this.persistJson()
    return 1
  }

  /** how many stored conversations have at least one message */
  conversationCount(): number {
    if (this.db) {
      const row = this.db
        .prepare('SELECT COUNT(DISTINCT conversation_id) AS n FROM messages')
        .get() as { n: number }
      return row.n
    }
    return this.json.messages.length > 0 ? 1 : 0
  }

  /** wipe every stored conversation and start a clean one */
  clearAllHistory(): void {
    if (this.db) {
      this.db.exec('DELETE FROM messages; DELETE FROM conversations;')
      this.conversationId = this.createConversation()
      return
    }
    this.json.messages = []
    this.persistJson()
  }

  /** first-user-message or custom title → a display label */
  private titleFor(storedTitle: string | null, firstUserEnc: string | null): string {
    if (storedTitle) return decryptText(storedTitle) || 'New chat'
    if (firstUserEnc) {
      const text = decryptText(firstUserEnc).trim().replace(/\s+/g, ' ')
      return text ? (text.length > 40 ? `${text.slice(0, 40)}…` : text) : 'New chat'
    }
    return 'New chat'
  }

  // ── long-term memories ─────────────────────────────────────────

  /** CRN-29: provenance-stamped write. supersedesId end-dates an older fact
   *  (correction law: the old row survives with an end date, never deleted).
   *  Returns the new row id, or -1 when the supersedes target is missing. */
  async saveMemory(
    content: string,
    category: MemoryCategory,
    opts?: { source?: string; tags?: string; supersedesId?: number }
  ): Promise<number> {
    const embedding = await this.embeddings.embed(content)
    const createdAt = new Date().toISOString()
    const source = opts?.source ?? 'chat'
    if (opts?.supersedesId !== undefined) {
      const ok = this.revokeMemory(opts.supersedesId)
      if (!ok) return -1
    }
    if (this.db) {
      const result = this.db
        .prepare(
          'INSERT INTO memories (content, category, embedding, created_at, source, valid_from, tags) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          encryptText(content),
          category,
          embedding ? JSON.stringify(embedding) : null,
          createdAt,
          source,
          createdAt,
          opts?.tags ?? null
        ) as { lastInsertRowid: number | bigint }
      return Number(result.lastInsertRowid)
    }
    const id = (this.json.memories.at(-1)?.id ?? 0) + 1
    this.json.memories.push({ id, content, category, embedding, createdAt })
    this.persistJson()
    return id
  }

  /** CRN-29 correction law: end-date a fact instead of deleting it. The row
   *  stays for history; recall filters it out. True deletion is memory_delete
   *  (the user asking to be forgotten) and nothing else. */
  revokeMemory(id: number): boolean {
    if (!this.db) return false
    const now = new Date().toISOString()
    const info = this.db
      .prepare('UPDATE memories SET valid_until = ? WHERE id = ? AND valid_until IS NULL')
      .run(now, id) as { changes: number }
    return info.changes > 0
  }

  /** every row including end-dated ones — the audit view is honest about
   *  history; recall() is the view that respects validity. */
  listMemories(): MemoryItem[] {
    return this.rawMemories().map((m) => ({
      id: m.id,
      content: m.content,
      category: m.category,
      createdAt: m.createdAt,
      hasEmbedding: m.embedding != null,
      source: m.source ?? undefined,
      validUntil: m.validUntil ?? null
    }))
  }

  /** CRN-29 M2: the sleep job's raw material — decrypted messages across
   *  EVERY conversation since the given ISO instant, oldest first, capped
   *  by character budget (newest kept when the cap bites). */
  sleepMaterial(sinceIso: string, charBudget = 60000): string {
    if (!this.db) return ''
    const rows = this.db
      .prepare(
        `SELECT m.role, m.content, m.created_at FROM messages m
         WHERE m.created_at >= ? ORDER BY m.id`
      )
      .all(sinceIso) as { role: string; content: string; created_at: string }[]
    const lines = rows.map((r) => `[${r.created_at}] ${r.role}: ${decryptText(r.content)}`)
    let joined = lines.join('\n')
    if (joined.length > charBudget) {
      // keep the newest slice — the tail of the day matters most
      joined = joined.slice(-charBudget)
    }
    return joined
  }

  /** CRN-29: the sleep job's morning contribution — valid rows the job
   *  distilled since the given ISO instant, newest first, decrypted. */
  recentSleepMemories(sinceIso: string): string[] {
    return this.rawMemories()
      .filter(
        (m) =>
          (m.source ?? 'chat') === 'sleep-job' &&
          m.createdAt >= sinceIso &&
          !m.validUntil
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((m) => m.content)
  }

  deleteMemory(id: number): void {
    if (this.db) {
      this.db.prepare('DELETE FROM memories WHERE id = ?').run(id)
      return
    }
    this.json.memories = this.json.memories.filter((m) => m.id !== id)
    this.persistJson()
  }

  /** top-k memories relevant to a query: cosine when possible, keyword fallback.
   *  CRN-29: end-dated rows never ride the injection — current truth only. */
  async recall(query: string, k: number): Promise<MemoryItem[]> {
    const now = new Date().toISOString()
    const all = this.rawMemories().filter((m) => !m.validUntil || m.validUntil > now)
    if (all.length === 0) return []

    const qvec = await this.embeddings.embed(query)
    const scored = all.map((m) => {
      let score = 0
      if (qvec && m.embedding) score = cosine(qvec, m.embedding)
      else score = keywordScore(query, m.content)
      return { m, score, vector: Boolean(qvec && m.embedding) }
    })

    return scored
      .filter((s) => (s.vector ? s.score >= COSINE_THRESHOLD : s.score > 0))
      .sort((a, b) => b.score - a.score)
      .slice(0, k)
      .map(({ m }) => ({
        id: m.id,
        content: m.content,
        category: m.category,
        createdAt: m.createdAt,
        hasEmbedding: m.embedding != null,
        source: m.source ?? undefined,
        validUntil: m.validUntil ?? null
      }))
  }

  // ── workspace notes: DEAD (CRN-4 ruling 9) ─────────────────────────────
  // listNotes/getNote/saveNote/writeNote/deleteNote and the NotesExportService
  // mirror were removed with the Notes feature. "Notes are project based now"
  // — a filed chat saves reports into its project folder (see
  // AIService.saveResearchReport). The old sqlite `notes` table and any JSON
  // `notes` array are orphaned data; the SPINE-6 nuke clears the disk copies.

  // ── audit log ──────────────────────────────────────────────────

  audit(tool: string, summary: string, status: AuditEntry['status']): void {
    const ts = new Date().toISOString()
    if (this.db) {
      this.db
        .prepare('INSERT INTO audit (ts, tool, summary, status) VALUES (?, ?, ?, ?)')
        .run(ts, tool, summary, status)
      this.db
        .prepare(
          `DELETE FROM audit WHERE id NOT IN (SELECT id FROM audit ORDER BY id DESC LIMIT ${AUDIT_KEEP})`
        )
        .run()
      return
    }
    this.json.audit.push({ id: (this.json.audit.at(-1)?.id ?? 0) + 1, ts, tool, summary, status })
    this.json.audit = this.json.audit.slice(-AUDIT_KEEP)
    this.persistJson()
  }

  listAudit(limit = 100): AuditEntry[] {
    if (this.db) {
      return this.db
        .prepare('SELECT id, ts, tool, summary, status FROM audit ORDER BY id DESC LIMIT ?')
        .all(limit) as AuditEntry[]
    }
    return [...this.json.audit].reverse().slice(0, limit)
  }

  // ── internals ──────────────────────────────────────────────────

  private rawMemories(): {
    id: number
    content: string
    category: MemoryCategory
    embedding: number[] | null
    createdAt: string
    source?: string
    validUntil?: string | null
  }[] {
    if (this.db) {
      const rows = this.db
        .prepare(
          'SELECT id, content, category, embedding, created_at, source, valid_until FROM memories ORDER BY id'
        )
        .all() as {
        id: number
        content: string
        category: MemoryCategory
        embedding: string | null
        created_at: string
        source: string | null
        valid_until: string | null
      }[]
      return rows.map((r) => ({
        id: r.id,
        content: decryptText(r.content),
        category: r.category,
        embedding: r.embedding ? (JSON.parse(r.embedding) as number[]) : null,
        createdAt: r.created_at,
        source: r.source ?? undefined,
        validUntil: r.valid_until
      }))
    }
    return this.json.memories
  }

  private createConversation(): number {
    const now = new Date().toISOString()
    const result = this.db!.prepare(
      'INSERT INTO conversations (started_at, updated_at) VALUES (?, ?)'
    ).run(now, now) as { lastInsertRowid: number | bigint }
    return Number(result.lastInsertRowid)
  }

  /** add a column to an existing table if the schema predates it */
  private addColumnIfMissing(table: string, column: string, type: string): void {
    if (!this.db) return
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
    }
  }

  private persistJson(): void {
    try {
      writeFileSync(this.jsonFile, JSON.stringify(this.json), 'utf-8')
    } catch (err) {
      console.error('[memory] persist failed:', err)
    }
  }
}

function keywordScore(query: string, content: string): number {
  const tokens = query.toLowerCase().split(/\W+/).filter((t) => t.length > 3)
  if (tokens.length === 0) return 0
  const haystack = content.toLowerCase()
  return tokens.filter((t) => haystack.includes(t)).length
}
