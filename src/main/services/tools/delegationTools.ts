import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolSpec } from './ToolRegistry'

/** npm-global shim targets — the shims are .cmd wrappers, but the real
 *  binaries are native .exe and node can spawn those DIRECTLY: no cmd.exe,
 *  no quoting layer, argv arrives intact (cmd /c + node's backslash escaping
 *  was silently mangling the task prompt — found by smoke test 2026-12-29). */
function workerExe(pkgBin: string): string {
  const appData = process.env.APPDATA ?? ''
  const exe = join(appData, 'npm', 'node_modules', pkgBin)
  return existsSync(exe) ? exe : ''
}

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

/** Basalt brain for workers — the SAME resident model Cronus rides (:8080).
 *  Never let a worker pull a second model onto the GPU (VRAM law, Alan
 *  2026-12-29): opencode got a `basalt` provider added to its global config;
 *  claude rides the LiteLLM bridge at D:\Running_Tools\claude-bridge (:4000)
 *  which translates Anthropic wire format to Basalt's OpenAI format. */
const WORKER_BRAIN = { opencodeModel: 'basalt/qwen4', claudeBaseUrl: 'http://127.0.0.1:4000', claudeKey: 'sk-local-bridge', claudeModel: 'qwen4' }
const BRIDGE_DOWN =
  'Error: the claude bridge is not running (http://127.0.0.1:4000). Start it with \n' +
  'D:\\Running_Tools\\claude-bridge\\start-bridge.bat (LiteLLM :4000 -> Basalt :8080, resident brain).\n' +
  'Do NOT fall back to any other model — a worker must never load a second model onto the GPU.'

async function bridgeUp(): Promise<boolean> {
  try {
    const res = await fetch(WORKER_BRAIN.claudeBaseUrl + '/health/liveness', {
      signal: AbortSignal.timeout(3000)
    })
    return res.ok
  } catch {
    return false
  }
}

/** argv arrays — the exe is spawned directly, so the task rides as ONE clean argument */
function buildArgs(
  harness: 'opencode' | 'claude',
  task: string
): { exe: string; args: string[]; env?: NodeJS.ProcessEnv } | { error: string } {
  if (harness === 'opencode') {
    const exe = workerExe('@opencode/cli/bin/opencode.exe')
    if (!exe) return { error: 'Error: opencode.exe not found in the npm global tree — is opencode-ai installed?' }
    return { exe, args: ['run', '--model', WORKER_BRAIN.opencodeModel, task] }
  }
  const exe = workerExe('@anthropic-ai/claude-code/bin/claude.exe')
  if (!exe) return { error: 'Error: claude.exe not found in the npm global tree — is @anthropic-ai/claude-code installed?' }
  return {
    exe,
    args: ['-p', task],
    env: {
      ...process.env,
      ANTHROPIC_BASE_URL: WORKER_BRAIN.claudeBaseUrl,
      ANTHROPIC_API_KEY: WORKER_BRAIN.claudeKey,
      ANTHROPIC_MODEL: WORKER_BRAIN.claudeModel
    }
  }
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
        if (harness === 'claude' && !(await bridgeUp())) return BRIDGE_DOWN
        const cwd = String(a.cwd ?? '').trim() || ctx.workspaceRoot || process.cwd()
        if (!existsSync(cwd)) return `Error: cwd does not exist: ${cwd}`
        if (!existsSync(LOG_DIR)) mkdirSync(LOG_DIR, { recursive: true })
        const id = randomUUID().slice(0, 8)
        const logPath = join(LOG_DIR, `${harness}-${id}.log`)
        writeFileSync(logPath, `# ${harness} delegation ${id}\n# cwd: ${cwd}\n# task: ${task}\n\n`, 'utf8')
        const built = buildArgs(harness, task)
        if ('error' in built) return built.error
        const child = spawn(built.exe, built.args, {
          cwd,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env: built.env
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