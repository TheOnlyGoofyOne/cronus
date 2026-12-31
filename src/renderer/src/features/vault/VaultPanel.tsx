import { useEffect, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import type { AuditEntry, MemoryCategory, MemoryItem, ProjectFolderMeta } from '@shared/types'
import { useUIStore } from '@/core/stores/useUIStore'
import { Glass } from '@/shared/ui/Glass'

type Tab = 'memories' | 'permissions' | 'audit'

const CATEGORY_COLORS: Record<MemoryCategory, string> = {
  // CRN-29: the three live categories
  semantic: 'var(--accent)',
  episodic: 'var(--success)',
  procedural: 'var(--accent-bright)',
  // legacy values — migrated rows fold into semantic; kept so pre-migration
  // rows (if any surface) still paint
  preference: 'var(--accent)',
  project: 'var(--success)',
  fact: 'var(--text-dim)',
  goal: 'var(--accent-bright)'
}

/**
 * The Vault: everything CRONUS remembers and everything he has done.
 * Memories (browse/add/forget) · Permissions (revoke a project folder's
 * saved grants — CRN-4 SPINE 3: standing grants are folder-scoped now) ·
 * Audit (recent tool executions).
 */
export function VaultPanel(): React.JSX.Element {
  const activePanel = useUIStore((s) => s.activePanel)
  const setPanel = useUIStore((s) => s.setPanel)
  const open = activePanel === 'vault'

  const [tab, setTab] = useState<Tab>('memories')
  const [memories, setMemories] = useState<MemoryItem[]>([])
  const [audit, setAudit] = useState<AuditEntry[]>([])
  const [newMemory, setNewMemory] = useState('')
  // CRN-4 SPINE 3: the Permissions tab lists the FOLDERS' saved grants now
  const [folders, setFolders] = useState<ProjectFolderMeta[]>([])

  useEffect(() => {
    if (!open) return
    void window.cronus.vault.listMemories().then(setMemories)
    void window.cronus.vault.listAudit(100).then(setAudit)
    void window.cronus.folders.list().then(setFolders)
  }, [open, tab])

  const addMemory = async (): Promise<void> => {
    const content = newMemory.trim()
    if (!content) return
    setNewMemory('')
    await window.cronus.vault.addMemory(content, 'fact')
    setMemories(await window.cronus.vault.listMemories())
  }

  const forget = async (id: number): Promise<void> => {
    await window.cronus.vault.deleteMemory(id)
    setMemories((prev) => prev.filter((m) => m.id !== id))
  }

  const revokeGrant = (folderId: number, grant: string): void => {
    void window.cronus.folders.removeGrant(folderId, grant).then(() =>
      window.cronus.folders.list().then(setFolders)
    )
  }

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-30 flex items-center justify-center"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          style={{ background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(8px)' }}
          onClick={() => setPanel('none')}
        >
          <motion.div
            initial={{ scale: 0.97, y: 12 }}
            animate={{ scale: 1, y: 0 }}
            exit={{ scale: 0.98, opacity: 0 }}
            transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
            onClick={(e) => e.stopPropagation()}
          >
            <Glass brackets className="flex h-[580px] w-[720px] flex-col overflow-hidden">
              <div className="flex items-center justify-between border-b border-white/5 px-6 py-4">
                <h2 className="font-display text-sm font-bold uppercase tracking-[0.3em] text-body">
                  Vault
                </h2>
                <div className="flex gap-1">
                  {(['memories', 'permissions', 'audit'] as Tab[]).map((t) => (
                    <button
                      key={t}
                      onClick={() => setTab(t)}
                      className={`rounded-md px-3 py-1 font-ui text-xs font-semibold uppercase tracking-widest transition-colors ${
                        tab === t ? 'neon bg-white/5' : 'text-dim hover:bg-white/5 hover:text-body'
                      }`}
                    >
                      {t}
                    </button>
                  ))}
                </div>
                <button
                  onClick={() => setPanel('none')}
                  className="rounded-md px-2 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
                >
                  ESC
                </button>
              </div>

              {tab === 'memories' && (
                <>
                  <div className="flex gap-2 border-b border-white/5 px-6 py-3">
                    <input
                      value={newMemory}
                      onChange={(e) => setNewMemory(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && void addMemory()}
                      placeholder="Teach CRONUS a fact… (Enter to save)"
                      className="flex-1 bg-transparent font-ui text-sm text-body placeholder:text-dim focus:outline-none"
                    />
                  </div>
                  <div className="smooth-scroll flex-1 overflow-y-auto px-6 py-3">
                    {memories.length === 0 && (
                      <p className="py-10 text-center font-ui text-sm text-dim">
                        Nothing remembered yet. Tell CRONUS about yourself — durable facts get
                        saved automatically.
                      </p>
                    )}
                    {[...memories].reverse().map((m) => (
                      <div
                        key={m.id}
                        className="group flex items-start gap-3 border-b border-white/5 py-3 last:border-0"
                      >
                        <span
                          className="mt-1 rounded px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-widest"
                          style={{
                            color: CATEGORY_COLORS[m.category],
                            border: `1px solid color-mix(in srgb, ${CATEGORY_COLORS[m.category]} 40%, transparent)`
                          }}
                        >
                          {m.category}
                        </span>
                        <p className="flex-1 select-text font-body text-sm text-body">{m.content}</p>
                        <button
                          onClick={() => void forget(m.id)}
                          className="rounded px-2 py-0.5 font-mono text-[10px] uppercase tracking-widest text-dim opacity-0 transition-all hover:text-red-300 group-hover:opacity-100"
                        >
                          Forget
                        </button>
                      </div>
                    ))}
                  </div>
                </>
              )}

              {tab === 'permissions' && (
                <div className="smooth-scroll flex-1 overflow-y-auto px-6 py-4">
                  <p className="mb-4 font-ui text-xs text-dim">
                    Standing grants saved to project folders via “Allow for this folder”. Every
                    chat filed in that folder inherits them. Revoking makes the action ask again.
                  </p>
                  {folders.every((f) => f.grants.length === 0) && (
                    <p className="py-10 text-center font-ui text-sm text-dim">
                      No standing grants — every sensitive action asks for approval.
                    </p>
                  )}
                  {folders
                    .filter((f) => f.grants.length > 0)
                    .map((f) => (
                      <div key={f.id} className="mb-4">
                        <p className="mb-1 font-display text-[10px] uppercase tracking-[0.25em] text-dim">
                          {f.name}
                        </p>
                        {f.grants.map((grant) => (
                          <div
                            key={grant}
                            className="flex items-center justify-between border-b border-white/5 py-2 last:border-0"
                          >
                            <span className="break-all font-mono text-xs text-body">{grant}</span>
                            <button
                              onClick={() => revokeGrant(f.id, grant)}
                              className="ml-3 shrink-0 rounded-lg border border-white/15 px-3 py-1 font-ui text-[10px] font-bold uppercase tracking-widest text-dim transition-colors hover:border-red-400/40 hover:text-red-300"
                            >
                              Revoke
                            </button>
                          </div>
                        ))}
                      </div>
                    ))}
                </div>
              )}

              {tab === 'audit' && (
                <div className="flex-1 overflow-y-auto px-6 py-3">
                  {audit.length === 0 && (
                    <p className="py-10 text-center font-ui text-sm text-dim">
                      No tool activity recorded yet.
                    </p>
                  )}
                  {audit.map((a) => (
                    <div key={a.id} className="flex items-center gap-3 border-b border-white/5 py-2 last:border-0">
                      <span
                        className="font-mono text-xs"
                        style={{
                          color:
                            a.status === 'ok'
                              ? 'var(--success)'
                              : a.status === 'denied'
                                ? 'var(--danger)'
                                : 'var(--danger)'
                        }}
                      >
                        {a.status === 'ok' ? '✓' : a.status === 'denied' ? '⊘' : '✕'}
                      </span>
                      <span className="w-28 shrink-0 font-mono text-[11px] font-semibold text-body">
                        {a.tool}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-dim">
                        {a.summary}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-dim">
                        {new Date(a.ts).toLocaleTimeString()}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </Glass>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
