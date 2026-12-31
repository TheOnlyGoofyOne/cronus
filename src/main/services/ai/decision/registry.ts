/**
 * PROTECTED REGISTRY — decision layer (BUILD-7 core build, step 2).
 *
 * The table governs what Cronus may SAY without proof: a completion claim
 * touching a protected verb needs a ledger receipt before the sentence
 * reaches Alan unqualified. It does NOT govern what she may DO — the loop
 * records every call at the chokepoint regardless.
 *
 * Entry list CONFIRMED by Alan 2026-12-29 ("start with those and expand as
 * we refine"). Growing the list is a DATA EDIT, never a rebuild.
 *
 * Dangerous verbs pair the call with a verification PROBE — the claim is
 * done only when call AND probe evidence are both in the ledger:
 *   - git.push   -> push call + a fresh `ls-remote` read afterwards
 *   - file.delete -> delete call + a path-absence check afterwards
 */

export interface RegistryProbe {
  /** human-readable description for the settlement line */
  description: string
  /** tools whose summary may carry the probe evidence */
  tools: string[]
  /** matched against the ledger entry's summary (args digest) */
  pattern: RegExp
}

export interface ProtectedVerb {
  verb: string
  /** words for the settlement line — words, not glyphs */
  label: string
  /** tool names that satisfy this verb (native + MCP, by exact name) */
  tools: string[]
  probe?: RegistryProbe
}

export const PROTECTED_REGISTRY: ProtectedVerb[] = [
  // eunomia_ticket is the consolidated door (create | update | subtask by
  // arguments), so it satisfies all three ticket verbs — the old split names
  // produced false CLAIM FLAGS after the Eunomia build (found live on FAMS-1).
  { verb: 'ticket.create', label: 'created a ticket', tools: ['create_ticket', 'eunomia_ticket'] },
  { verb: 'ticket.update', label: 'updated a ticket', tools: ['update_ticket', 'eunomia_ticket'] },
  {
    // the MCP result IS the board echo — a successful toggle_subtask call
    // carries its own confirmation, so no separate probe is needed
    verb: 'subtask.toggle',
    label: 'toggled a subtask',
    tools: ['toggle_subtask', 'eunomia_ticket']
  },
  { verb: 'file.write', label: 'wrote a file', tools: ['fs_write'] },
  { verb: 'file.edit', label: 'edited a file', tools: ['fs_edit'] },
  {
    verb: 'file.delete',
    label: 'deleted a file',
    tools: ['fs_delete'],
    probe: {
      description: 'path-absence check',
      tools: ['terminal_run', 'fs_list'],
      pattern: /Test-Path|Get-ChildItem|\bls\b/i
    }
  },
  { verb: 'git.commit', label: 'committed', tools: ['git_commit'] },
  {
    verb: 'git.push',
    label: 'pushed to the remote',
    tools: ['git_push', 'github_publish'],
    probe: {
      description: 'fresh ls-remote verification',
      tools: ['terminal_run'],
      pattern: /ls-remote/i
    }
  }
]

/** the registry entry a tool name satisfies, if any */
export function registryEntryForTool(tool: string): ProtectedVerb | undefined {
  return PROTECTED_REGISTRY.find((v) => v.tools.includes(tool))
}