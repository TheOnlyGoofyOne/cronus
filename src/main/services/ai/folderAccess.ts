import { normalize, sep } from 'path'
import { resolveUserPath } from '../userPaths'
import { userSkillsFolder } from '../skills/skillsPaths'
import type { ToolCall } from '@shared/tools'

/**
 * CRN-4 SPINE 2 — folder reach enforcement.
 *
 * A chat filed into a project folder may only touch paths inside its
 * territory (plus the standing kit) without an approval card. A chat that is
 * NOT filed has zero reach: conversation + web search only — path and
 * terminal tools are blocked at execution even if the model hallucinates a
 * call for a tool that was never offered.
 *
 * This is real enforcement, not prompt etiquette (ruling: "folder = territory,
 * enforced"). The prompt line teaches; this file makes it true.
 */

/** Tool name → the argument names that carry filesystem paths. */
const PATH_ARGS: Record<string, string[]> = {
  fs_list: ['path'],
  fs_read: ['path'],
  fs_write: ['path'],
  open_path: ['path'],
  fs_mkdir: ['path'],
  fs_search: ['directory'],
  fs_move: ['source', 'destination'],
  fs_delete: ['path'],
  fs_zip: ['source', 'zipPath'],
  fs_unzip: ['zipPath', 'destination'],
  project_tree: ['path'],
  read_file: ['path'],
  fs_edit: ['path'],
  search_code: ['path'],
  delegate: ['cwd']
}

/**
 * Tools blocked for an UNFILED chat even if the model invents a call. The
 * shell tools are here because a terminal can reach anywhere — they are the
 * path-blind backdoor around the territory check.
 */
export const UNFILED_BLOCKED = new Set<string>([
  ...Object.keys(PATH_ARGS),
  'run_command',
  'terminal_run'
])

/**
 * Standing kit (ruling 2): every filed chat may read/write the board-docs
 * folder without a card — tickets and build plans are app plumbing, not
 * another project's territory. CRN-20 (Alan's ruling): the skills home is
 * standing kit too — her own SKILL.md files are app plumbing, and a fresh
 * chat must never popup to read the very skill it was told to follow.
 */
export const STANDING_KIT = ['D:\\SashasFolder\\board-docs', userSkillsFolder()]

/**
 * CRN-24 M1 — the UNFILED-CHAT kit. An unfiled chat is no longer a dead end:
 * conversation + web search, PLUS the schedule tools (reminders are pure
 * board operations — no disk), the in-process read door (eunomia_digest —
 * state from rows, no disk), and the ticket allow-list from the project
 * peers (creating/updating tickets touches the record, not the machine).
 * Everything else still requires a project folder.
 */
export const UNFILED_CHAT_NATIVE = new Set<string>([
  'web_search',
  'schedule_add',
  'schedule_list',
  'schedule_cancel',
  'eunomia_digest',
  // CRN-41: "what did I miss?" is record-read, same class as eunomia_digest
  'notification_log'
])

/**
 * CRN-24 + CRN-26 — the record verbs an unfiled chat may reach through an
 * MCP peer. READS ARE OPEN unfiled (digest for state, bulk for rows — the
 * record is not the machine), and shaping runs through eunomia_ticket /
 * eunomia_receipt. The dead Taskboard names (create_ticket, update_ticket,
 * get_ticket, list_ticket_index) were scrubbed 2026-12-31: Cronus has ZERO
 * Taskboard knowledge (Alan's ruling). Board-ADMINISTRATION (projects,
 * folders, deletes) stays filed-gated. Bare names — peers advertise bare
 * names (McpClientService.findOwner accepts qualified too, but the kit
 * matches what we offer the model).
 */
export const UNFILED_MCP_KIT = new Set<string>([
  'eunomia_digest',
  'eunomia_bulk',
  'eunomia_ticket',
  'eunomia_receipt'
])

/**
 * CRN-24 ruling 3 — the terminal is NEVER available unfiled, not even to an
 * unfiled agent with its synthetic cache territory: a shell can reach
 * anywhere on the machine, and folder access is the grant for system reach.
 */
export const TERMINAL_TOOLS = new Set<string>(['run_command', 'terminal_run'])

/**
 * The reach shape a turn carries (CRN-4 + CRN-24): filed folder reach, an
 * unfiled agent's SYNTHETIC cache reach (folderId null, synthetic true), or
 * null = unfiled chat. One type, three states — ToolExecContext and the
 * prompt layer share it.
 */
export interface FolderReach {
  folderId: number | null
  territoryPaths: string[]
  grants: string[]
  synthetic?: boolean
  /** CRN-42: human-issued elevation — sensitive-tool cards skip in this
   *  folder; outside-territory path cards NEVER ride on it */
  elevated?: boolean
}

export function isPathTool(name: string): boolean {
  return name in PATH_ARGS
}

/**
 * CRN-42: absolute Windows paths (drive-letter or UNC) found INSIDE a shell
 * command string. A command is not a path arg, so this is a heuristic — but
 * its failure mode is safe: a false positive raises an approval card, never
 * a silent grant. Quoted paths with spaces are only caught up to the quote
 * (e.g. "C:\Program Files\..." scans as C:\Program) — again, card-not-grant.
 */
const CMD_PATH_RE = /(?:[A-Za-z]:[\\/]|\\\\)[^\s"'`|;<>()]+/g

/**
 * The absolute paths in a shell command (plus an optional cwd) that fall
 * OUTSIDE every territory root. Used at the chokepoint so terminal tools —
 * the path-blind backdoor — still raise walls inside an ELEVATED folder:
 * elevation opens the toolbox, never the (Alan ruling 2027-01-01).
 */
export function commandOutsideTerritory(
  command: string,
  cwd: string | undefined,
  base: string | undefined,
  roots: string[]
): string[] {
  const outside: string[] = []
  const push = (raw: string): void => {
    const cleaned = raw.replace(/[.,;:!?)\]'"}]+$/, '')
    if (!cleaned) return
    const abs =
      /^[A-Za-z]:/.test(cleaned) || cleaned.startsWith('\\\\')
        ? normalize(cleaned)
        : resolveUserPath(cleaned, base)
    if (!roots.some((r) => isInside(abs, r))) outside.push(abs)
  }
  for (const m of command.matchAll(CMD_PATH_RE)) push(m[0])
  if (cwd) push(cwd)
  return [...new Set(outside)]
}

/** Windows case-insensitive prefix check with a real path-separator boundary */
function isInside(absPath: string, root: string): boolean {
  const p = normalize(absPath).toLowerCase()
  const r = normalize(root).toLowerCase().replace(/[\\/]+$/, '')
  if (p === r) return true
  return p.startsWith(r + sep) || p.startsWith(r + '/')
}

/**
 * The resolved path arguments of this call that fall OUTSIDE every territory
 * root. Returns [] when the tool carries no paths or everything is inside.
 * `base` is the bare-relative anchor (the folder's first territory path).
 */
export function pathsOutsideTerritory(
  call: ToolCall,
  base: string | undefined,
  roots: string[]
): string[] {
  const argNames = PATH_ARGS[call.name]
  if (!argNames) return []
  const outside: string[] = []
  for (const arg of argNames) {
    const raw = call.args[arg]
    if (typeof raw !== 'string' || !raw.trim()) continue
    const abs = resolveUserPath(raw, base)
    if (!roots.some((r) => isInside(abs, r))) outside.push(abs)
  }
  return outside
}

/**
 * The full set of roots a filed chat may write inside without a card:
 * territory + standing kit + persisted "path:" grants (SPINE 3 writes them;
 * "Allow for this folder" path grants read back through the same list).
 */
export function effectiveRoots(territoryPaths: string[], grants: string[]): string[] {
  const roots = [...territoryPaths, ...STANDING_KIT]
  for (const g of grants) {
    if (g.startsWith('path:')) {
      const p = g.slice('path:'.length).trim()
      if (p) roots.push(p)
    }
  }
  return roots
}