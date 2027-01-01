import type { BrowserWindow } from 'electron'
import type { ToolCall, ToolDef } from '@shared/tools'
import { fileTools } from './fileTools'
import { cardTools } from './cardTools'
import { systemTools } from './systemTools'
import { systemControlTools } from './systemControlTools'
import { memoryTools } from './memoryTools'
import { browserTools } from './browserTools'
import { creatorTools } from './creatorTools'
import { codingTools } from './codingTools'
import { gitTools } from './gitTools'
import { secretsTools } from './secretsTools'
import { cleanerTools } from './cleanerTools'
import { scheduleTools } from './scheduleTools'
import { delegationTools } from './delegationTools'
import { eunomiaTools } from './eunomiaTools'
import { notificationTools } from './notificationTools'
import { inflightTools } from './inflightTools'
import type { EunomiaService } from '../eunomia/EunomiaService'
import type { SystemStatsService } from '../SystemStatsService'
import type { CommandService } from '../CommandService'
import type { MemoryService } from '../MemoryService'
import type { BrowserService } from '../BrowserService'
import type { VisionService } from '../VisionService'
import type { OcrService } from '../OcrService'
import type { UnityService } from '../unity/UnityService'
import type { UnrealService } from '../UnrealService'
import type { MediaService } from '../MediaService'
import type { WorkspaceService } from '../WorkspaceService'
import type { GitService } from '../GitService'
import type { SecretsService } from '../SecretsService'
import type { CleanerService } from '../CleanerService'
import type { SchedulerService } from '../SchedulerService'
import type { InFlightLedgerService } from '../InFlightLedgerService'

export interface RegistryDeps {
  stats: SystemStatsService
  commands: CommandService
  memory: MemoryService
  browser: BrowserService
  vision: VisionService
  ocr: OcrService
  unity: UnityService
  unreal: UnrealService
  media: MediaService
  workspace: WorkspaceService
  git: GitService
  secrets: SecretsService
  cleaner: CleanerService
  scheduler: SchedulerService
  /** CRN-32: the in-flight ledger + its session accessor (inflight_close) */
  inflight: InFlightLedgerService
  sessionId: () => number
  /** CRN-18 M2: the house of record — digest + receipt verbs */
  eunomia: EunomiaService
}

/** runtime context a tool may need (delegate spawns sub-agents with it).
 *  win may be null for portal-initiated turns (CRN-5) — guard before use. */
export interface ToolExecContext {
  win: BrowserWindow | null
  requestId: string
  signal: AbortSignal
  model: string
  /** 0 = orchestrator; sub-agents run at depth 1 and cannot delegate */
  depth: number
  /** the active project root — bare-relative file paths resolve against it.
   *  CRN-4: this is the filed folder's first territory path (was the global
   *  workspace root until the folders-carry-abilities build killed it). */
  workspaceRoot?: string
  /** CRN-4 SPINE 2: this turn's folder reach — null = UNFILED chat (kit only;
   *  path/terminal tools blocked at execution), object = reach of some kind:
   *  FILED (territory enforced; outside = approval card) or CRN-24 SYNTHETIC
   *  (folderId null + synthetic true = an unfiled agent's cache territory —
   *  terminal never available, MCP kit-only). undefined = not yet determined
   *  (legacy/internal callers). Sub-agents inherit via spread. */
  folderReach?: {
    folderId: number | null
    territoryPaths: string[]
    grants: string[]
    synthetic?: boolean
    /** CRN-42: human-issued elevation flag — see FolderReach.elevated */
    elevated?: boolean
  } | null
  /** per-file fs_edit failure counts — used to nudge weak models to fs_write */
  editFailures?: Map<string, number>
  /** decision layer (BUILD-7 step 1): every call is recorded here; sub-agent
   *  contexts spread the parent, so their receipts land in the same ledger */
  ledger?: import('../ai/decision/ledger').ToolLedger
  /** decision layer (BUILD-7 step 5): the admitted TurnOperation — no
   *  operation, no grant, no execution. Sub-agents inherit via spread. */
  operation?: import('../ai/decision/admission').TurnOperation
  /** CRN-32 item 6: the in-flight ledger hook — background launches record
   *  themselves HERE (write-ahead: the note exists before the risk). Bound
   *  to the turn's session by AIService; sub-agents inherit via spread, so
   *  their jobs land in the parent session's ledger. */
  inflight?: {
    record: (entry: {
      tool: string
      command?: string
      pid?: number
      artifacts: string[]
      note?: string
    }) => string
  }
}

export interface ToolSpec {
  def: ToolDef
  /** short human-readable summary of a call, shown in the UI */
  summary: (args: Record<string, unknown>) => string
  run: (args: Record<string, unknown>, ctx: ToolExecContext) => Promise<string>
}

/**
 * Every capability Cronus can invoke. One registry feeds the LLM tool
 * definitions, the execution dispatcher, and the approval layer.
 */
export class ToolRegistry {
  private readonly specs = new Map<string, ToolSpec>()

  constructor(deps: RegistryDeps) {
    for (const spec of [
      ...fileTools,
      ...cardTools,
      ...systemTools(deps.stats, deps.commands, deps.media),
      ...systemControlTools(),
      ...memoryTools(deps.memory),
      ...browserTools(deps.browser),
      ...creatorTools(deps),
      ...codingTools(deps.workspace),
      ...gitTools(deps.git),
      ...secretsTools(deps.secrets),
      ...cleanerTools(deps.cleaner),
      ...scheduleTools(deps.scheduler, deps.memory),
      ...delegationTools(),
      ...eunomiaTools(deps.eunomia),
      ...notificationTools(),
      ...inflightTools(deps.inflight, deps.sessionId)
    ]) {
      this.specs.set(spec.def.name, spec)
    }
  }

  /** late registration (the delegate tool closes over AIService) */
  register(spec: ToolSpec): void {
    this.specs.set(spec.def.name, spec)
  }

  defs(names?: string[]): ToolDef[] {
    const all = [...this.specs.values()].map((s) => s.def)
    return names ? all.filter((d) => names.includes(d.name)) : all
  }

  /**
   * The tool set to expose. CRN-34 (2026-12-31): the mode argument is dead —
   * every turn is an agent turn, every model gets the FULL catalog.
   * NUKE (2026-12-28): the Ollama-curated local toolsets died with the legacy
   * provider stack. v2 concern: small local models may want a curated set back
   * (79 defs ≈ 4–5k tokens overflowed 7–8B contexts; today's library models are
   * added per-endpoint and can be tested before anyone leans on them).
   */
  defsFor(): ToolDef[] {
    return this.defs()
  }

  isSensitive(name: string): boolean {
    return this.specs.get(name)?.def.sensitive ?? true
  }

  /**
   * Is this tool owned by a connected MCP peer? MCP tools aren't in the
   * native registry, and the default `?? true` above would make every peer
   * call "sensitive" — throwing an approval card at a tool the user never
   * saw coming (the old "tool not found" mystery: the card was raised,
   * never answered, and the turn died). Peer tools are trusted like native
   * ones; their own server-side logic handles confirmations.
   */
  isMcpTool(name: string, mcp: { hasTool(n: string): boolean }): boolean {
    return mcp.hasTool(name)
  }

  summarize(call: ToolCall): string {
    const spec = this.specs.get(call.name)
    return spec ? spec.summary(call.args) : JSON.stringify(call.args).slice(0, 120)
  }

  async execute(call: ToolCall, ctx: ToolExecContext): Promise<string> {
    const spec = this.specs.get(call.name)
    if (!spec) throw new Error(`Unknown tool: ${call.name}`)
    return spec.run(call.args, ctx)
  }
}
