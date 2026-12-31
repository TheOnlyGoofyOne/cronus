import { execFile } from 'child_process'
import type { BrowserWindow } from 'electron'
import { IPC } from '@shared/ipc'
import type { TelemetrySnapshot } from '@shared/types'

/**
 * CRN-31: the LHM telemetry door for the floating panel.
 *
 * LibreHardwareMonitor runs as a sidecar (D:\Running_Tools\libre-hardware-
 * monitor, scheduled task at logon, remote web server on :8085). Its
 * /data.json exposes everything Windows hides from PDH — CPU package
 * temp/power/volts, GPU voltage/junction/fans/PCIe, DIMM temps, NVMe vitals —
 * in one JSON tree. We poll it on the director's 1 s cadence and push a flat,
 * null-safe snapshot to the renderer. The renderer never polls.
 *
 * House lessons baked in (CRN-31 probes, 2026-12-31):
 *  - NEVER match nodes by name for drives: LHM names unnamed NVMe nodes with
 *    40 NUL characters, and trim() does not strip NUL. Match by SENSOR
 *    SIGNATURE instead (a "Used Space" load sensor + a Levels group).
 *  - Values arrive as strings WITH units ("62.8 KB/s", "48.4 °C"). Parse the
 *    number, normalize the unit, keep the raw string when display wants it.
 *  - The feed is a guest: if :8085 does not answer, push ok:false and let the
 *    panel degrade VISIBLY. Never crash, never go silent.
 *  - The power cap is NOT in LHM. It rides a cheap nvidia-smi one-shot
 *    (power.limit) on its own 60 s cadence, cached in between — so whatever
 *    the director sets the cap to, the panel tells the truth.
 */

const LHM_URL = 'http://localhost:8085/data.json'
const TICK_MS = 1000
const FETCH_TIMEOUT_MS = 3000
const POWER_CAP_MS = 60_000

interface LhmNode {
  Text?: string
  Value?: string
  Children?: LhmNode[]
}

/** flatten the tree once per snapshot — 395 nodes is trivial */
function walk(node: LhmNode, out: LhmNode[]): void {
  out.push(node)
  for (const c of node.Children ?? []) walk(c, out)
}

function group(node: LhmNode | undefined, name: string): LhmNode | undefined {
  return node?.Children?.find((c) => c.Text === name)
}

function sensor(node: LhmNode | undefined, groupName: string, sensorName: string): LhmNode | undefined {
  return group(group(node, groupName), sensorName)
}

/** "48.4 °C" / "28498.0 MB" / "62.8 KB/s" -> number | null */
function num(s: string | undefined): number | null {
  if (s == null) return null
  const m = String(s).match(/-?\d+(\.\d+)?/)
  return m ? parseFloat(m[0]) : null
}

/** a rate string normalized to MB/s ("62.8 KB/s" -> 0.0613) */
function rateMbps(s: string | undefined): number | null {
  if (s == null) return null
  const m = String(s).match(/([\d.]+)\s*(B\/s|KB\/s|MB\/s|GB\/s)/i)
  if (!m) return null
  const v = parseFloat(m[1])
  const toMb: Record<string, number> = { 'B/S': 1 / 1048576, 'KB/S': 1 / 1024, 'MB/S': 1, 'GB/S': 1024 }
  return v * (toMb[m[2].toUpperCase()] ?? 1)
}

/** a rate string normalized to KB/s */
function rateKbps(s: string | undefined): number | null {
  const mb = rateMbps(s)
  return mb == null ? null : mb * 1024
}

function emptySnapshot(ok: boolean, at: number): TelemetrySnapshot {
  return {
    at,
    ok,
    cpu: { load: null, temp: null, clock: null, volts: null, watts: null },
    gpu: {
      load: null, d3d: null, temp: null, junction: null, clock: null, volts: null,
      watts: null, powerCap: null, fanRpm: null, fanDuty: null, pcieRx: null, pcieTx: null
    },
    vram: { usedMb: null, totalMb: null, sharedUsedMb: null, sharedTotalMb: null },
    mem: { usedGb: null, availGb: null, commitGb: null, dimmTemp: null },
    drives: [],
    net: null
  }
}

export class LhmTelemetryService {
  private timer: NodeJS.Timeout | null = null
  private getWindow: (() => BrowserWindow | null) | null = null
  private running = false
  private paused = false
  private powerCap: number | null = null
  private powerCapAt = 0
  private fails = 0

  async start(getWindow: () => BrowserWindow | null): Promise<void> {
    if (this.running) return
    this.running = true
    this.paused = false
    this.getWindow = getWindow
    void this.tick()
    void this.refreshPowerCap()
  }

  stop(): void {
    this.running = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  /** mirror SystemStatsService: a hidden window nobody can see polls nobody */
  pause(): void {
    this.paused = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  resume(): void {
    if (!this.paused) return
    this.paused = false
    if (this.running && !this.timer) void this.tick()
  }

  private async tick(): Promise<void> {
    this.timer = null
    if (!this.running || this.paused) return

    const win = this.getWindow?.()
    if (win && !win.isDestroyed()) {
      let snap: TelemetrySnapshot
      try {
        const ctrl = new AbortController()
        const guard = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS)
        let data: LhmNode
        try {
          const res = await fetch(LHM_URL, { signal: ctrl.signal })
          if (!res.ok) throw new Error(`lhm http ${res.status}`)
          data = (await res.json()) as LhmNode
        } finally {
          clearTimeout(guard)
        }
        snap = this.map(data)
        this.fails = 0
      } catch (err) {
        // the feed is a guest — degrade visibly, keep the cached power cap
        this.fails++
        if (this.fails === 1 || this.fails % 30 === 0) {
          console.error(`[telemetry] LHM feed unreachable (fail #${this.fails}):`, err)
        }
        snap = emptySnapshot(false, Date.now())
      }
      snap.gpu.powerCap = this.powerCap
      if (!win.isDestroyed()) win.webContents.send(IPC.TELEMETRY, snap)
    }

    if (Date.now() - this.powerCapAt >= POWER_CAP_MS) void this.refreshPowerCap()
    if (this.running && !this.paused) this.timer = setTimeout(() => void this.tick(), TICK_MS)
  }

  /** nvidia-smi power.limit — the cap the watts chip renders against */
  private refreshPowerCap(): void {
    this.powerCapAt = Date.now()
    execFile(
      'nvidia-smi',
      ['--query-gpu=power.limit', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 4000 },
      (err, stdout) => {
        if (err) return // keep the last known cap; absence is not an error
        const v = num(stdout.trim().split(/\r?\n/)[0])
        if (v != null) this.powerCap = v
      }
    )
  }

  /** map the LHM tree into the flat snapshot — every lookup by signature */
  private map(data: LhmNode): TelemetrySnapshot {
    const nodes: LhmNode[] = []
    walk(data, nodes)
    const snap = emptySnapshot(true, Date.now())

    const has = (n: LhmNode, g: string, s: string): boolean => sensor(n, g, s) != null
    const val = (n: LhmNode | undefined, g: string, s: string): number | null =>
      num(sensor(n, g, s)?.Value)
    const raw = (n: LhmNode | undefined, g: string, s: string): string | undefined =>
      sensor(n, g, s)?.Value

    // CPU node: the one carrying a "CPU Total" load sensor
    const cpu = nodes.find((n) => has(n, 'Load', 'CPU Total'))
    if (cpu) {
      snap.cpu.load = val(cpu, 'Load', 'CPU Total')
      snap.cpu.temp = val(cpu, 'Temperatures', 'CPU Package')
      snap.cpu.volts = val(cpu, 'Voltages', 'CPU Core')
      snap.cpu.watts = val(cpu, 'Powers', 'CPU Package')
      // fastest core clock, bus speed excluded
      const clocks = group(cpu, 'Clocks')?.Children ?? []
      let best: number | null = null
      for (const c of clocks) {
        if (/bus/i.test(c.Text ?? '')) continue
        const v = num(c.Value)
        if (v != null && (best == null || v > best)) best = v
      }
      snap.cpu.clock = best
    }

    // GPU node: the one carrying D3D dedicated-memory data
    const gpu = nodes.find((n) => has(n, 'Data', 'D3D Dedicated Memory Used'))
    if (gpu) {
      snap.gpu.load = val(gpu, 'Load', 'GPU Core')
      snap.gpu.d3d = val(gpu, 'Load', 'D3D 3D')
      snap.gpu.temp = val(gpu, 'Temperatures', 'GPU Core')
      snap.gpu.junction = val(gpu, 'Temperatures', 'GPU Memory Junction')
      snap.gpu.clock = val(gpu, 'Clocks', 'GPU Core')
      snap.gpu.volts = val(gpu, 'Voltages', 'GPU Core Voltage')
      snap.gpu.watts = val(gpu, 'Powers', 'GPU Package')
      snap.gpu.fanRpm = val(gpu, 'Fans', 'GPU Fan 1')
      snap.gpu.fanDuty = val(gpu, 'Controls', 'GPU Fan 1')
      snap.gpu.pcieRx = val(gpu, 'Throughput', 'GPU PCIe Rx')
      snap.gpu.pcieTx = val(gpu, 'Throughput', 'GPU PCIe Tx')
      snap.vram.usedMb = val(gpu, 'Data', 'D3D Dedicated Memory Used')
      snap.vram.totalMb = val(gpu, 'Data', 'GPU Memory Total')
      snap.vram.sharedUsedMb = val(gpu, 'Data', 'D3D Shared Memory Used')
    }
    // shared VRAM capacity lives on the iGPU node (half of system RAM)
    const sharedTotalNode = nodes.find((n) => n !== gpu && has(n, 'Data', 'D3D Shared Memory Total'))
    if (sharedTotalNode) snap.vram.sharedTotalMb = val(sharedTotalNode, 'Data', 'D3D Shared Memory Total')

    // memory groups carry stable LHM names
    const tm = nodes.find((n) => n.Text === 'Total Memory')
    const vm = nodes.find((n) => n.Text === 'Virtual Memory')
    if (tm) {
      snap.mem.usedGb = val(tm, 'Data', 'Memory Used')
      snap.mem.availGb = val(tm, 'Data', 'Memory Available')
    }
    if (vm) snap.mem.commitGb = val(vm, 'Data', 'Memory Used')

    // hottest DIMM across every module node
    let dimm: number | null = null
    for (const n of nodes) {
      for (const c of group(n, 'Temperatures')?.Children ?? []) {
        if (!/^DIMM/.test(c.Text ?? '')) continue
        const v = num(c.Value)
        if (v != null && (dimm == null || v > dimm)) dimm = v
      }
    }
    snap.mem.dimmTemp = dimm

    // drives BY SIGNATURE — names are NUL garbage, never trusted
    const drives = nodes
      .filter((n) => has(n, 'Load', 'Used Space') && group(n, 'Levels') != null)
      .map((n) => ({
        usedPct: val(n, 'Load', 'Used Space'),
        freeGb: val(n, 'Data', 'Free Space'),
        totalGb: val(n, 'Data', 'Total Space'),
        readMbps: rateMbps(raw(n, 'Throughput', 'Read Rate')),
        writeMbps: rateMbps(raw(n, 'Throughput', 'Write Rate')),
        activityPct: val(n, 'Load', 'Total Activity')
      }))
    // least-free first — the C:/D: letters are cosmetic; if the director ever
    // fills D: past C: the letters swap. WMI model mapping is the future polish.
    drives.sort((a, b) => (a.freeGb ?? Infinity) - (b.freeGb ?? Infinity))
    snap.drives = drives

    // busiest adapter by cumulative download
    let bestNic: LhmNode | undefined
    let bestDl = -1
    for (const n of nodes) {
      if (!has(n, 'Throughput', 'Download Speed') || !has(n, 'Data', 'Data Downloaded')) continue
      const dl = val(n, 'Data', 'Data Downloaded') ?? 0
      if (dl > bestDl) {
        bestDl = dl
        bestNic = n
      }
    }
    if (bestNic) {
      snap.net = {
        label: (bestNic.Text ?? '').replace(/\u0000/g, '').trim() || 'Network',
        downKbps: rateKbps(raw(bestNic, 'Throughput', 'Download Speed')),
        upKbps: rateKbps(raw(bestNic, 'Throughput', 'Upload Speed'))
      }
    }

    return snap
  }
}