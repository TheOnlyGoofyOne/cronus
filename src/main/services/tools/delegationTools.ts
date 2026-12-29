import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolSpec } from './ToolRegistry'

/**
 * DELEGATION HANDS — BUILD-7 spine steps 8-9. Cronus is the orchestrator,
 * not the hand-typist: OpenCode and Claude Code are the WORKERS she fires
 * and watches (Alan's vision ruling, 2026-12-28 night).
 *
 * Fire-and-watch lifecycle (the generic executeWithTimeout cap is 90s — a
 * delegated build outlives it, so the tools split in two):
 *   delegate_launch { harness, task, cwd? }  -> spawns detached, returns id
 *   delegate_poll   { id }                   -> running/exited + output tail
 * Every launch/poll is a real tool call — so delegation claims ride the
 * decision-layer ledger like everything else.
 *
 * Worker brains are the harnesses' OWN configured providers (opencode.json
 * / Claude settings) — Cronus watches, it does not re-brain them.
 */

interface DelegationJob {
  id: string
  harness: 'opencode' | 'claude'
  task: string
  cwd: string
  logPath: string
  startedAt: number
  exited: boolean
  exitCode: number | null
}

const jobs = new Map<string, DelegationJob>()
const LOG_DIR = join(tmpdir(), 'cronus-delegations')
const TAIL_BYTES = 6_000

function tailOf(text: string): string {
  return text.length > TAIL_BYTES ? text.slice(-TAIL_BYTES) : text
}

/** Windows-safe command line: the task is one quoted argument, inner quotes doubled */
function buildCommand(harness: 'opencode' | 'claude', task: string): string {
  const quoted = `"${task.replace(/"/g, '""')}"`
  return harness === 'opencode' ? `opencode run ${quoted}` : `claude -p ${quoted}`
}

export function delegationTools(): ToolSpec[] {
  return [
    {
      def: {
        name: 'delegate_launch',
        description:
          'Fire a coding worker and let it run: harness "opencode" (opencode run) or ' +
          '"claude" (claude -p). Give a COMPLETE, self-contained task brief — the worker ' +
          'cannot see the conversation. Returns a job id; watch it with delegate_poll. ' +
          'Use for multi-step coding/build work; handle quick actions yourself.',
        inputSchema: {
          type: 'object',
          properties: {
            harness: { type: 'string', enum: ['opencode', 'claude'] },
            task: { type: 'string', description: 'Complete, self-contained brief' },
            cwd: { type: 'string', description: 'Working directory for the worker (defaults to the workspace root)' }
          },
          required: ['harness', 'task']
        },
        sensitive: false
      },
      summary: (a) => `${String(a.harness ?? '?')}: ${String(a.task ?? '').slice(0, 90)}`,
      run: async (a, ctx) => {
        const harness = a.harness === 'claude' ? 'claude' : 'opencode'
        const task = String(a.task ?? '').trim()
        if (!task) return 'Error: task is required.'
        const cwd = String(a.cwd ?? '').trim() || ctx.workspaceRoot || process.cwd()
        if (!existsSync(cwd)) return `Error: cwd does not exist: ${cwd}`
        if (!existsSync(LOG_DIR)) mkdirSync(LOG_DIR, { recursive: true })
        const id = randomUUID().slice(0, 8)
        const logPath = join(LOG_DIR, `${harness}-${id}.log`)
        writeFileSync(logPath, `# ${harness} delegation ${id}\n# cwd: ${cwd}\n# task: ${task}\n\n`, 'utf8')
        const child = spawn('cmd.exe', ['/c', buildCommand(harness, task)], {
          cwd,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        })
        const job: DelegationJob = {
          id,
          harness,
          task,
          cwd,
          logPath,
          startedAt: Date.now(),
          exited: false,
          exitCode: null
        }
        jobs.set(id, job)
        const append = (chunk: Buffer): void => {
          try {
            appendFileSync(logPath, chunk)
          } catch {
            /* a lost log line never kills the job */
          }
        }
        child.stdout?.on('data', append)
        child.stderr?.on('data', append)
        child.on('exit', (code) => {
          job.exited = true
          job.exitCode = code
        })
        child.unref()
        return (
          `Launched ${harness} worker.\n` +
          `jobId: ${id}\ncwd: ${cwd}\nlog: ${logPath}\n` +
          `Watch it with delegate_poll { id: "${id}" }. Do NOT claim it finished before the poll says exited.`
        )
      }
    },
    {
      def: {
        name: 'delegate_poll',
        description:
          'Check a delegated worker: status (running/exited), exit code, and the tail of its output. ' +
          'Poll until exited, then report what the worker ACTUALLY produced — relay the tail honestly.',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string', description: 'Job id from delegate_launch' } },
          required: ['id']
        },
        sensitive: false
      },
      summary: (a) => `poll ${String(a.id ?? '?')}`,
      run: async (a) => {
        const job = jobs.get(String(a.id ?? ''))
        if (!job) return `Error: unknown delegation id "${String(a.id ?? '')}".`
        const elapsed = Math.round((Date.now() - job.startedAt) / 1000)
        let out = ''
        try {
          out = readFileSync(job.logPath, 'utf8')
        } catch {
          /* log gone — status still reports */
        }
        const status = job.exited ? `exited (code ${job.exitCode ?? 'unknown'})` : 'running'
        return (
          `job ${job.id} [${job.harness}] — ${status}, ${elapsed}s elapsed\ncwd: ${job.cwd}\n` +
          `--- output tail ---\n${tailOf(out)}`
        )
      }
    }
  ]
}