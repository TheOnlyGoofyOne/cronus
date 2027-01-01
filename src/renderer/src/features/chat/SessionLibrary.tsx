import { useEffect, useRef, useState } from 'react'
import { useAssistantStore } from '@/core/stores/useAssistantStore'
import { useUIStore } from '@/core/stores/useUIStore'
import { Glass } from '@/shared/ui/Glass'

/** compact relative time: "just now", "5m", "3h", "2d", else a date */
function ago(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime()
  const m = Math.floor(diff / 60000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h`
  const d = Math.floor(h / 24)
  if (d < 7) return `${d}d`
  return new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' })
}

/** widths shared with ChatPanel so the chat shifts exactly into place */
export const LIBRARY_W = 264
export const LIBRARY_W_EXPANDED = 340

interface MenuState {
  x: number
  y: number
  kind: 'chat' | 'folder'
  id: number
}

/**
 * CRN-4 SPINE 4 — the Session Library: the right-rail folders + sessions
 * browser, present at ALL TIMES (ruling 10, Alan: Bionic's sidebar is the
 * model, mirrored to the right side). Clicking any chat focuses it into the
 * chat window — that is the ONE switching mechanism. Right-click a chat:
 * Rename · Move to… · Delete. Right-click a folder: New chat in this project
 * · Rename · Delete
 * (DESTRUCTIVE — takes its chats with it). Unfiled chats sit at the bottom.
 */
export function SessionLibrary(): React.JSX.Element {
  const sessions = useAssistantStore((s) => s.sessions)
  const folders = useAssistantStore((s) => s.folders)
  const currentId = useAssistantStore((s) => s.currentSessionId)
  const { loadSessions, loadFolders, switchSession, deleteSession, renameSession, moveSession } =
    useAssistantStore()
  const libraryOpen = useUIStore((s) => s.libraryOpen && s.mode === 'full')
  const toggleLibrary = useUIStore((s) => s.toggleLibrary)
  const chatExpanded = useUIStore((s) => s.chatExpanded)
  const clear = useAssistantStore((s) => s.clear)

  const [collapsed, setCollapsed] = useState<Set<number>>(new Set())
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [renamingId, setRenamingId] = useState<number | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [confirmFolderId, setConfirmFolderId] = useState<number | null>(null)
  // CRN-42: the Folder rights modal — elevate toggle + rights list + remove
  const [rightsFolderId, setRightsFolderId] = useState<number | null>(null)
  const [elevateConfirm, setElevateConfirm] = useState<'elevate' | 'revoke' | null>(null)
  const [projectOpen, setProjectOpen] = useState(false)
  const [projectName, setProjectName] = useState('')
  const [projectPath, setProjectPath] = useState('')
  const [projectError, setProjectError] = useState('')
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    void loadSessions()
    void loadFolders()
  }, [loadSessions, loadFolders])

  // click anywhere closes the context menu
  useEffect(() => {
    if (!menu) return
    const close = (): void => setMenu(null)
    window.addEventListener('click', close)
    window.addEventListener('contextmenu', close)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('contextmenu', close)
    }
  }, [menu])

  const width = chatExpanded ? LIBRARY_W_EXPANDED : LIBRARY_W

  const startRename = (id: number, title: string): void => {
    setMenu(null)
    setRenamingId(id)
    setRenameValue(title)
  }
  const commitRename = (kind: 'chat' | 'folder', id: number): void => {
    const next = renameValue.trim()
    setRenamingId(null)
    if (!next) return
    if (kind === 'chat') void renameSession(id, next)
    else void useAssistantStore.getState().renameFolder(id, next)
  }

  const createProject = async (): Promise<void> => {
    const name = projectName.trim()
    if (!name || !projectPath) {
      setProjectError('Give the project a name and pick its folder.')
      return
    }
    setProjectError('')
    await useAssistantStore.getState().createFolder(name, [projectPath])
    setProjectName('')
    setProjectPath('')
    setProjectOpen(false)
  }

  const chatRow = (s: (typeof sessions)[number]): React.JSX.Element => (
    <div
      key={s.id}
      onClick={() => {
        if (renamingId !== s.id) void switchSession(s.id)
      }}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        setMenu({ x: e.clientX, y: e.clientY, kind: 'chat', id: s.id })
      }}
      className={`group relative flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 transition-colors ${
        s.id === currentId ? 'bg-white/10' : 'hover:bg-white/5'
      }`}
      style={s.id === currentId ? { boxShadow: 'inset 2px 0 0 var(--accent)' } : undefined}
    >
      <div className="min-w-0 flex-1">
        {renamingId === s.id ? (
          <input
            autoFocus
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onBlur={() => commitRename('chat', s.id)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitRename('chat', s.id)
              if (e.key === 'Escape') setRenamingId(null)
            }}
            className="w-full rounded border border-[var(--accent-dim)] bg-black/40 px-1.5 py-0.5 font-ui text-[13px] text-body focus:outline-none"
          />
        ) : (
          <p className="truncate font-ui text-sm text-body">{s.title}</p>
        )}
        <p className="truncate font-mono text-[11px] text-dim">
          {ago(s.updatedAt)} · {s.messageCount} msg{s.messageCount === 1 ? '' : 's'}
        </p>
      </div>
    </div>
  )

  return (
    <>
      {/* the rail — hidden collapses to the edge tab. Glass surface, same as
          every other Cronus panel (Alan 2026-12-30); full height, level with
          the chat dock (top-11 → bottom-0) */}
      <Glass
        className={`absolute bottom-[15px] right-0 top-11 z-10 flex flex-col brackets transition-all duration-300 ${
          libraryOpen ? '' : 'pointer-events-none translate-x-full opacity-0'
        }`}
        style={{ width }}
      >
        {/* header */}
        <div className="flex shrink-0 items-center gap-1.5 border-b border-white/5 px-3 py-2">
          <span className="font-display text-[11px] font-bold uppercase tracking-[0.25em] text-body">
            Sessions
          </span>
          <div className="ml-auto flex items-center gap-1">
            <button
              onClick={() => {
                clear()
                void loadSessions()
              }}
              title="New chat"
              className="rounded-md border border-[var(--accent-dim)] px-1.5 py-0.5 font-ui text-[10px] font-bold uppercase tracking-widest text-[var(--accent-bright)] transition-colors hover:bg-white/5"
            >
              + Chat
            </button>
            <button
              onClick={() => setProjectOpen((v) => !v)}
              title="New project — a folder whose chats inherit its territory"
              className="rounded-md border border-white/15 px-1.5 py-0.5 font-ui text-[10px] font-bold uppercase tracking-widest text-dim transition-colors hover:bg-white/5 hover:text-body"
            >
              + Project
            </button>
          </div>
        </div>

        {/* new project flow */}
        {projectOpen && (
          <div className="shrink-0 space-y-1.5 border-b border-white/5 bg-black/30 px-3 py-2">
            <input
              value={projectName}
              onChange={(e) => setProjectName(e.target.value)}
              placeholder="Project name"
              className="w-full rounded border border-white/10 bg-black/40 px-2 py-1 font-ui text-xs text-body placeholder:text-dim focus:border-[var(--accent-dim)] focus:outline-none"
            />
            <div className="flex items-center gap-1.5">
              <button
                onClick={() =>
                  void window.cronus.app.pickDirectory().then((p) => {
                    if (p) {
                      setProjectPath(p)
                      if (!projectName.trim()) {
                        setProjectName(p.split(/[\\/]+/).filter(Boolean).pop() ?? 'Project')
                      }
                    }
                  })
                }
                className="shrink-0 rounded border border-white/15 px-2 py-1 font-ui text-[10px] font-bold uppercase tracking-widest text-dim transition-colors hover:bg-white/5 hover:text-body"
              >
                Folder…
              </button>
              <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-dim" title={projectPath}>
                {projectPath || 'no folder picked'}
              </span>
            </div>
            {projectError && <p className="font-ui text-[10px] text-red-300">{projectError}</p>}
            <div className="flex items-center gap-1.5">
              <button
                onClick={() => void createProject()}
                className="rounded border border-[var(--accent-dim)] px-2 py-1 font-ui text-[10px] font-bold uppercase tracking-widest text-[var(--accent-bright)] transition-colors hover:bg-white/5"
              >
                Create
              </button>
              <button
                onClick={() => {
                  setProjectOpen(false)
                  setProjectError('')
                }}
                className="rounded px-2 py-1 font-ui text-[10px] uppercase tracking-widest text-dim hover:text-body"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* list: folders first, unfiled at the bottom */}
        <div className="smooth-scroll min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {folders.length === 0 && sessions.filter((s) => s.folderId !== null).length === 0 && (
            <p className="px-2 py-4 text-center font-ui text-[11px] leading-relaxed text-dim">
              No projects yet. A project is a folder — its chats inherit the
              folder's reach. Click + Project to create one.
            </p>
          )}
          {folders.map((f) => {
            const isCollapsed = collapsed.has(f.id)
            const inside = sessions.filter((s) => s.folderId === f.id)
            return (
              <div key={f.id} className="mb-1">
                <div
                  onClick={() =>
                    setCollapsed((prev) => {
                      const next = new Set(prev)
                      if (next.has(f.id)) next.delete(f.id)
                      else next.add(f.id)
                      return next
                    })
                  }
                  onContextMenu={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    // CRN-44 (director ruling): the lane has NO menu — it is
                    // infrastructure for event fires only. No new chats, no
                    // rename, no rights, no delete.
                    if (f.protected) return
                    setMenu({ x: e.clientX, y: e.clientY, kind: 'folder', id: f.id })
                  }}
                  className="flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 transition-colors hover:bg-white/5"
                >
                  <span className="font-mono text-[10px] text-dim">{isCollapsed ? '▸' : '▾'}</span>
                  {renamingId === f.id ? (
                    <input
                      autoFocus
                      value={renameValue}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setRenameValue(e.target.value)}
                      onBlur={() => commitRename('folder', f.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitRename('folder', f.id)
                        if (e.key === 'Escape') setRenamingId(null)
                      }}
                      className="min-w-0 flex-1 rounded border border-[var(--accent-dim)] bg-black/40 px-1.5 py-0.5 font-ui text-xs text-body focus:outline-none"
                    />
                  ) : (
                    <span className="min-w-0 flex-1 truncate font-display text-xs font-bold uppercase tracking-[0.15em] text-body">
                      {f.name}
                    </span>
                  )}
                  {f.protected && (
                    <span
                      className="shrink-0 rounded border border-[var(--accent-dim)] px-1 font-mono text-[8px] uppercase tracking-widest text-[var(--accent)]"
                      title="Protected lane — deletions are refused, unattended fires land here"
                    >
                      protected
                    </span>
                  )}
                  {f.elevated && (
                    <span
                      className="shrink-0 rounded border border-[var(--accent-dim)] px-1 font-mono text-[8px] uppercase tracking-widest text-[var(--accent)]"
                      title="Elevated — this folder's chats run sensitive tools card-free"
                    >
                      elevated
                    </span>
                  )}
                  <span className="shrink-0 font-mono text-[11px] text-dim">
                    {f.chatCount || inside.length}
                  </span>
                </div>
                {confirmFolderId === f.id && (
                  <div className="mx-2 mb-1 rounded-md border border-red-400/30 bg-red-500/5 px-2 py-1.5">
                    <p className="font-ui text-[10px] leading-snug text-red-200">
                      Deleting this project deletes the {f.chatCount || inside.length} chat
                      {f.chatCount === 1 ? '' : 's'} inside. There is no undo.
                    </p>
                    <div className="mt-1 flex gap-1.5">
                      <button
                        onClick={() => {
                          void useAssistantStore.getState().deleteFolder(f.id)
                          setConfirmFolderId(null)
                        }}
                        className="rounded border border-red-400/40 px-1.5 py-0.5 font-ui text-[10px] font-bold uppercase tracking-widest text-red-300 hover:bg-red-500/10"
                      >
                        Delete
                      </button>
                      <button
                        onClick={() => setConfirmFolderId(null)}
                        className="rounded px-1.5 py-0.5 font-ui text-[10px] uppercase tracking-widest text-dim hover:text-body"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
                {!isCollapsed && (
                  <div className="ml-2 border-l border-white/5 pl-1.5">
                    {inside.length === 0 && (
                      <p className="px-2 py-1 font-ui text-[11px] italic text-dim">
                        no chats filed — right-click a chat → Move to
                      </p>
                    )}
                    {inside.map(chatRow)}
                  </div>
                )}
              </div>
            )
          })}

          {/* unfiled — bottom of the list (ruling 10) */}
          <div className="mt-2">
            <p className="px-2 py-1 font-display text-[11px] font-bold uppercase tracking-[0.2em] text-dim">
              Unfiled
            </p>
            {sessions
              .filter((s) => s.folderId === null)
              .map(chatRow)}
          </div>
        </div>

        <div className="shrink-0 border-t border-white/5 px-3 py-1.5">
          <p className="truncate font-mono text-[10px] text-dim/70" title={folders.map((f) => f.name).join(', ')}>
            {folders.length} project{folders.length === 1 ? '' : 's'} · {sessions.length} chat
            {sessions.length === 1 ? '' : 's'}
          </p>
        </div>
      </Glass>

      {/* edge tab — always reachable, even when hidden (ruling 10) */}
      {!libraryOpen && (
        <button
          onClick={() => toggleLibrary(true)}
          title="Show the session library"
          className="absolute right-0 top-1/2 z-30 -translate-y-1/2 rounded-l-md border border-r-0 border-white/10 bg-black/40 px-1 py-3 font-mono text-[11px] text-dim backdrop-blur-md transition-colors hover:bg-white/5 hover:text-body"
        >
          ◂
        </button>
      )}
      {/* close arrow — rides the panel's LEFT edge as it expands (Alan
          2026-12-30: not pinned to the screen right — it sits on the side
          of the panel, center, mirrored ▸) */}
      {libraryOpen && (
        <button
          onClick={() => toggleLibrary(false)}
          title="Hide the session library"
          className="absolute top-1/2 z-30 -translate-y-1/2 rounded-l-md border border-r-0 border-white/10 bg-black/40 px-1 py-3 font-mono text-[11px] text-dim backdrop-blur-md transition-colors hover:bg-white/5 hover:text-body"
          style={{ right: width }}
        >
          ▸
        </button>
      )}

      {/* context menu */}
      {menu && (
        <div
          ref={menuRef}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 min-w-[150px] rounded-lg border border-white/10 bg-[color-mix(in_srgb,var(--bg)_94%,black)] py-1 shadow-2xl backdrop-blur-xl"
          style={{ left: Math.min(menu.x, window.innerWidth - 220), top: Math.min(menu.y, window.innerHeight - 200) }}
        >
          {menu.kind === 'chat' && (
            <>
              <MenuItem
                label="Rename"
                onClick={() => {
                  const s = sessions.find((x) => x.id === menu.id)
                  if (s) startRename(s.id, s.title)
                }}
              />
              <p className="px-3 pb-0.5 pt-1.5 font-display text-[9px] uppercase tracking-[0.2em] text-dim">
                Move to
              </p>
              <MenuItem
                label="Unfiled (chat + search only)"
                onClick={() => {
                  void moveSession(menu.id, null)
                  setMenu(null)
                }}
              />
              {/* CRN-44: chats move OUT of the lane fine, but the lane is
                  never a destination — it takes event fires only */}
              {folders
                .filter((f) => !f.protected)
                .map((f) => (
                  <MenuItem
                    key={f.id}
                    label={f.name}
                    onClick={() => {
                      void moveSession(menu.id, f.id)
                      setMenu(null)
                    }}
                  />
                ))}
              <div className="my-1 border-t border-white/5" />
              <MenuItem
                label="Delete"
                danger
                onClick={() => {
                  void deleteSession(menu.id)
                  setMenu(null)
                }}
              />
            </>
          )}
          {menu.kind === 'folder' && (
            <>
              <MenuItem
                label="New chat in this project"
                onClick={() => {
                  void useAssistantStore.getState().newChatInFolder(menu.id)
                  setMenu(null)
                }}
              />
              <MenuItem
                label="Rename"
                onClick={() => {
                  const f = folders.find((x) => x.id === menu.id)
                  if (f) startRename(f.id, f.name)
                }}
              />
              {/* CRN-42: the human-issued elevation door */}
              <MenuItem
                label="Folder rights…"
                onClick={() => {
                  setRightsFolderId(menu.id)
                  setElevateConfirm(null)
                  setMenu(null)
                }}
              />
              {/* CRN-44: the protected lane has no delete door — the backend
                  refuses it too, but the menu never offers what cannot work */}
              {!folders.find((x) => x.id === menu.id)?.protected && (
                <MenuItem
                  label="Delete (takes its chats)"
                  danger
                  onClick={() => {
                    setConfirmFolderId(menu.id)
                    setMenu(null)
                  }}
                />
              )}
            </>
          )}
        </div>
      )}

      {/* CRN-42: Folder rights — elevate toggle (confirm both ways) + the
          folder's standing grants with remove buttons. The agent never
          reaches this door; it is Alan's hand and only. */}
      {rightsFolderId !== null &&
        (() => {
          const f = folders.find((x) => x.id === rightsFolderId)
          if (!f) return null
          return (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
              onClick={() => {
                setRightsFolderId(null)
                setElevateConfirm(null)
              }}
            >
              <div
                onClick={(e) => e.stopPropagation()}
                className="w-80 rounded-lg border border-white/10 bg-[color-mix(in_srgb,var(--bg)_94%,black)] p-3 shadow-2xl backdrop-blur-xl"
              >
                <p className="font-display text-xs font-bold uppercase tracking-[0.15em] text-body">
                  {f.name} — rights
                </p>

                {/* the elevate flag */}
                <div className="mt-2 rounded-md border border-white/10 bg-white/[0.03] px-2 py-1.5">
                  <p className="font-ui text-[10px] leading-snug text-dim">
                    {f.elevated
                      ? 'ELEVATED — chats in this folder run sensitive tools card-free. Work outside the folder still asks, per path.'
                      : 'Not elevated. Elevating lets this folder\u2019s chats run sensitive tools (terminal, file writes, git) without approval cards. Outside-folder paths still ask, per path.'}
                  </p>
                  {elevateConfirm === null ? (
                    <button
                      onClick={() => setElevateConfirm(f.elevated ? 'revoke' : 'elevate')}
                      className={`mt-1.5 rounded border px-2 py-0.5 font-ui text-[10px] font-bold uppercase tracking-widest ${
                        f.elevated
                          ? 'border-red-400/40 text-red-300 hover:bg-red-500/10'
                          : 'border-[var(--accent-dim)] text-[var(--accent)] hover:bg-white/5'
                      }`}
                    >
                      {f.elevated ? 'Revoke elevation' : 'Elevate this folder'}
                    </button>
                  ) : (
                    <div className="mt-1.5">
                      <p className="font-ui text-[10px] leading-snug text-body">
                        {elevateConfirm === 'elevate'
                          ? 'This folder\u2019s chats will run without asking. Elevate?' 
                          : 'Remove elevation — sensitive tools will ask for approval again. Revoke?'}
                      </p>
                      <div className="mt-1 flex gap-1.5">
                        <button
                          onClick={async () => {
                            await window.cronus.folders.setElevation(f.id, elevateConfirm === 'elevate')
                            setElevateConfirm(null)
                            await loadFolders()
                          }}
                          className={`rounded border px-1.5 py-0.5 font-ui text-[10px] font-bold uppercase tracking-widest ${
                            elevateConfirm === 'elevate'
                              ? 'border-[var(--accent-dim)] text-[var(--accent)] hover:bg-white/5'
                              : 'border-red-400/40 text-red-300 hover:bg-red-500/10'
                          }`}
                        >
                          {elevateConfirm === 'elevate' ? 'Elevate' : 'Revoke'}
                        </button>
                        <button
                          onClick={() => setElevateConfirm(null)}
                          className="rounded px-1.5 py-0.5 font-ui text-[10px] uppercase tracking-widest text-dim hover:text-body"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* the standing grants */}
                <p className="mt-2 font-display text-[9px] uppercase tracking-[0.2em] text-dim">
                  Standing grants
                </p>
                {f.grants.length === 0 ? (
                  <p className="mt-1 font-ui text-[10px] italic text-dim">
                    none — every sensitive action asks for approval
                  </p>
                ) : (
                  <div className="mt-1 space-y-1">
                    {f.grants.map((g) => (
                      <div
                        key={g}
                        className="flex items-center justify-between gap-1.5 rounded border border-white/5 bg-white/[0.02] px-1.5 py-0.5"
                      >
                        <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-body" title={g}>
                          {g}
                        </span>
                        <button
                          onClick={async () => {
                            await window.cronus.folders.removeGrant(f.id, g)
                            await loadFolders()
                          }}
                          className="shrink-0 rounded px-1 font-ui text-[10px] uppercase tracking-widest text-red-300 hover:bg-red-500/10"
                        >
                          remove
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="mt-2 flex justify-end">
                  <button
                    onClick={() => {
                      setRightsFolderId(null)
                      setElevateConfirm(null)
                    }}
                    className="rounded px-2 py-0.5 font-ui text-[10px] uppercase tracking-widest text-dim hover:text-body"
                  >
                    Close
                  </button>
                </div>
              </div>
            </div>
          )
        })()}
    </>
  )
}

function MenuItem({
  label,
  onClick,
  danger
}: {
  label: string
  onClick: () => void
  danger?: boolean
}): React.JSX.Element {
  return (
    <button
      onClick={onClick}
      className={`block w-full px-3 py-1.5 text-left font-ui text-xs transition-colors hover:bg-white/5 ${
        danger ? 'text-red-300' : 'text-body'
      }`}
    >
      {label}
    </button>
  )
}