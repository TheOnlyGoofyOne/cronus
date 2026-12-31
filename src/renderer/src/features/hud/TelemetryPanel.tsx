import { motion, useMotionValue } from 'framer-motion'
import { useEffect, useRef, useState } from 'react'
import type { TelemetrySnapshot } from '@shared/types'
import { useSettingsStore } from '@/core/stores/useSettingsStore'
import { formatTemp } from './cards'

/**
 * CRN-31: the floating telemetry panel — the Task Manager retirement plan.
 *
 * Rulings locked 2026-12-31 (see board-docs CRN-31 build plan):
 *  - TRUE SIZE: 520 x 216 CSS px, the footprint of the placeholder window the
 *    director parked bottom-left. Not a catalog card (no cards.ts entry) —
 *    a separate floating window with its own Settings row.
 *  - Four time-graphs on top (CPU, GPU, dedicated VRAM, shared VRAM), one
 *    sample per second, 60 samples = the 60-second rolling window; the
 *    oldest value falls off after a minute.
 *  - Value chips below in column groups; SSD C/D and the busiest adapter in
 *    a right stack — short data in front, live transfer-rate graph at the end.
 *  - Drag anywhere; the offset persists through restarts (settings write on
 *    drag-end, same discipline as the rail cards).
 *  - The feed is the LHM sidecar via LhmTelemetryService. When it goes quiet
 *    the panel says so — degradation is visible, never silent.
 */

const SAMPLES = 60

const COLOR = {
  cpu: '#7dd3fc',
  gpu: '#a78bfa',
  vram: '#34d399',
  shared: '#f472b6',
  read: '#34d399',
  write: '#fbbf24',
  down: '#7dd3fc',
  up: '#f472b6'
}

type Buf = (number | null)[]

interface Series {
  buf: Buf
  color: string
}

/** one canvas, one or two thin lines, auto-scaled with a floor */
function drawLines(cv: HTMLCanvasElement | null, series: Series[], floor: number): void {
  if (!cv) return
  const dpr = window.devicePixelRatio || 1
  const w = cv.clientWidth
  const h = cv.clientHeight
  if (!w || !h) return
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr)
    cv.height = Math.round(h * dpr)
  }
  const ctx = cv.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  let mx = floor
  for (const s of series) for (const v of s.buf) if (v != null && v > mx) mx = v
  const scale = mx * 1.15
  const n = Math.max(1, ...series.map((s) => s.buf.length))
  const px = (i: number): number => (i / (n - 1)) * w
  const py = (v: number): number => h - 1 - (Math.min(v, scale) / scale) * (h - 3)
  for (const s of series) {
    let started = false
    ctx.beginPath()
    for (let i = 0; i < s.buf.length; i++) {
      const v = s.buf[i]
      if (v == null) continue
      if (!started) {
        ctx.moveTo(px(i), py(v))
        started = true
      } else ctx.lineTo(px(i), py(v))
    }
    if (!started) continue
    ctx.strokeStyle = s.color
    ctx.lineWidth = 1.2
    ctx.stroke()
  }
}

/** the big graphs: translucent fill under the curve, ~25% opacity (locked style) */
function drawArea(cv: HTMLCanvasElement | null, series: Series, floor: number, fixedScale?: number | null): void {
  if (!cv) return
  const dpr = window.devicePixelRatio || 1
  const w = cv.clientWidth
  const h = cv.clientHeight
  if (!w || !h) return
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr)
    cv.height = Math.round(h * dpr)
  }
  const ctx = cv.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  let mx = floor
  for (const v of series.buf) if (v != null && v > mx) mx = v
  const scale = fixedScale != null && fixedScale > 0 ? fixedScale : mx * 1.15
  const n = Math.max(1, series.buf.length)
  const px = (i: number): number => (i / (n - 1)) * w
  const py = (v: number): number => h - 1 - (Math.min(v, scale) / scale) * (h - 3)
  let started = false
  ctx.beginPath()
  for (let i = 0; i < series.buf.length; i++) {
    const v = series.buf[i]
    if (v == null) continue
    if (!started) {
      ctx.moveTo(px(i), py(v))
      started = true
    } else ctx.lineTo(px(i), py(v))
  }
  if (!started) return
  ctx.save()
  ctx.lineTo(px(series.buf.length - 1), h)
  ctx.lineTo(px(0), h)
  ctx.closePath()
  ctx.fillStyle = series.color + '40'
  ctx.fill()
  ctx.restore()
  ctx.beginPath()
  started = false
  for (let i = 0; i < series.buf.length; i++) {
    const v = series.buf[i]
    if (v == null) continue
    if (!started) {
      ctx.moveTo(px(i), py(v))
      started = true
    } else ctx.lineTo(px(i), py(v))
  }
  ctx.strokeStyle = series.color
  ctx.lineWidth = 1.2
  ctx.stroke()
}

const dash = '—'
const f0 = (v: number | null | undefined): string => (v == null ? dash : String(Math.round(v)))
const f1 = (v: number | null | undefined): string => (v == null ? dash : v.toFixed(1))
const f2 = (v: number | null | undefined): string => (v == null ? dash : v.toFixed(2))

function GraphCell({
  title,
  color,
  value,
  sub,
  canvasKey,
  canv
}: {
  title: string
  color: string
  value: string
  sub: string
  canvasKey: string
  canv: React.RefObject<Record<string, HTMLCanvasElement | null>>
}): React.JSX.Element {
  return (
    <div className="flex min-w-0 flex-col overflow-hidden rounded-[3px] border border-white/10 bg-white/[0.04] px-[5px] pt-[3px] pb-[2px]">
      <div className="flex items-center justify-between gap-1">
        <span className="truncate font-display text-[7.5px] font-medium uppercase tracking-[0.1em] text-dim">
          {title}
        </span>
        <span className="h-[5px] w-[5px] shrink-0 rounded-full" style={{ background: color }} />
      </div>
      <div className="tabular my-[1px] truncate font-mono text-[12px] font-semibold text-body">
        {value} <span className="text-[8px] font-normal text-dim">{sub}</span>
      </div>
      <canvas
        ref={(el) => {
          canv.current[canvasKey] = el
        }}
        className="min-h-0 w-full flex-1"
      />
    </div>
  )
}

function Chip({ k, v, u }: { k: string; v: string; u?: string }): React.JSX.Element {
  return (
    <div className="flex min-w-0 flex-col justify-center overflow-hidden rounded-[3px] border border-white/10 bg-white/[0.04] px-[5px] py-[2px]">
      <span className="truncate font-display text-[7px] font-medium uppercase tracking-[0.08em] text-dim">
        {k}
      </span>
      <span className="tabular truncate font-mono text-[11px] font-semibold text-body">
        {v}
        {u ? <span className="text-[8px] font-normal text-dim"> {u}</span> : null}
      </span>
    </div>
  )
}

function StackCell({
  title,
  value,
  u,
  canvasKey,
  canv
}: {
  title: string
  value: string
  u?: string
  canvasKey: string
  canv: React.RefObject<Record<string, HTMLCanvasElement | null>>
}): React.JSX.Element {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden rounded-[3px] border border-white/10 bg-white/[0.04] px-[5px] py-[2px]">
      <div className="flex min-w-0 flex-1 flex-col justify-center">
        <span className="truncate font-display text-[7px] font-medium uppercase tracking-[0.08em] text-dim">
          {title}
        </span>
        <span className="tabular truncate font-mono text-[9.5px] font-semibold text-body">
          {value}
          {u ? <span className="text-[7.5px] font-normal text-dim"> {u}</span> : null}
        </span>
      </div>
      <canvas
        ref={(el) => {
          canv.current[canvasKey] = el
        }}
        className="h-[26px] w-[62px] shrink-0"
      />
    </div>
  )
}

export function TelemetryPanel(): React.JSX.Element | null {
  const settings = useSettingsStore((s) => s.settings)
  const loaded = useSettingsStore((s) => s.loaded)
  const update = useSettingsStore((s) => s.update)

  const [snap, setSnap] = useState<TelemetrySnapshot | null>(null)
  const x = useMotionValue(0)
  const y = useMotionValue(0)
  const canv = useRef<Record<string, HTMLCanvasElement | null>>({})
  const bufs = useRef<{
    cpu: Buf
    gpu: Buf
    vram: Buf
    shared: Buf
    ssd: { r: Buf; w: Buf }[]
    net: { dn: Buf; up: Buf }
  }>({
    cpu: [],
    gpu: [],
    vram: [],
    shared: [],
    ssd: [
      { r: [], w: [] },
      { r: [], w: [] }
    ],
    net: { dn: [], up: [] }
  })

  // the 1 s feed — subscription lives as long as the panel does
  useEffect(() => window.cronus.system.onTelemetry(setSnap), [])

  // restore the dragged-to spot once settings have loaded (they load async)
  useEffect(() => {
    if (!loaded) return
    const p = useSettingsStore.getState().settings.telemetryPanel
    if (p?.x != null) x.set(p.x)
    if (p?.y != null) y.set(p.y)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded])

  // every push: roll the buffers, then paint the canvases imperatively
  useEffect(() => {
    if (!snap) return
    const b = bufs.current
    const push = (arr: Buf, v: number | null | undefined): void => {
      arr.push(v ?? null)
      if (arr.length > SAMPLES) arr.shift()
    }
    push(b.cpu, snap.cpu.load)
    push(b.gpu, snap.gpu.load)
    push(b.vram, snap.vram.usedMb == null ? null : snap.vram.usedMb / 1024)
    push(b.shared, snap.vram.sharedUsedMb == null ? null : snap.vram.sharedUsedMb / 1024)
    for (let i = 0; i < 2; i++) {
      const d = snap.drives[i]
      push(b.ssd[i].r, d?.readMbps)
      push(b.ssd[i].w, d?.writeMbps)
    }
    push(b.net.dn, snap.net?.downKbps)
    push(b.net.up, snap.net?.upKbps)

    drawArea(canv.current['tp-cpu'], { buf: b.cpu, color: COLOR.cpu }, 20, 100)
    drawArea(canv.current['tp-gpu'], { buf: b.gpu, color: COLOR.gpu }, 20, 100)
    drawArea(canv.current['tp-vram'], { buf: b.vram, color: COLOR.vram }, 8,
      snap.vram.totalMb != null ? snap.vram.totalMb / 1024 : null)
    drawArea(canv.current['tp-shared'], { buf: b.shared, color: COLOR.shared }, 8,
      snap.vram.sharedTotalMb != null ? snap.vram.sharedTotalMb / 1024 : null)
    for (let i = 0; i < 2; i++) {
      drawLines(canv.current[`tp-ssd-${i}`], [
        { buf: b.ssd[i].r, color: COLOR.read },
        { buf: b.ssd[i].w, color: COLOR.write }
      ], 1)
    }
    drawLines(canv.current['tp-net'], [
      { buf: b.net.dn, color: COLOR.down },
      { buf: b.net.up, color: COLOR.up }
    ], 10)
  }, [snap])

  if (settings.telemetryPanel?.visible === false) return null

  // ruling 2026-12-31: the monitor owns its own unit, unlinked from weather
  const unit = settings.monitorTempUnit ?? 'C'
  const gb = (mb: number | null | undefined): string => (mb == null ? dash : (mb / 1024).toFixed(1))
  const cpu = snap?.cpu
  const gpu = snap?.gpu
  const vram = snap?.vram
  const mem = snap?.mem
  const d0 = snap?.drives[0]
  const d1 = snap?.drives[1]
  const net = snap?.net
  const offline = snap != null && !snap.ok

  return (
    <motion.div
      drag
      dragMomentum={false}
      style={{ x, y }}
      onDragEnd={() =>
        void update({
          telemetryPanel: { ...settings.telemetryPanel, x: x.get(), y: y.get() }
        })
      }
      className="glass brackets pointer-events-auto absolute bottom-6 left-6 z-20 cursor-grab rounded-[5px] px-2 py-[7px] active:cursor-grabbing"
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
    >
      <div className="relative flex flex-col gap-[5px]" style={{ width: 504, height: 202 }}>
        {offline && (
          <span className="absolute -top-[1px] right-1 z-10 font-display text-[7px] uppercase tracking-[0.1em] text-red-300">
            feed offline — waiting for the sidecar
          </span>
        )}
        {/* four time-graphs */}
        <div className="grid h-[74px] shrink-0 grid-cols-4 gap-[5px]">
          <GraphCell
            title="CPU"
            color={COLOR.cpu}
            value={f0(cpu?.load)}
            sub="%"
            canvasKey="tp-cpu"
            canv={canv}
          />
          <GraphCell
            title="GPU"
            color={COLOR.gpu}
            value={f0(gpu?.load)}
            sub={gpu?.d3d != null ? `% · 3D ${Math.round(gpu.d3d)}` : '%'}
            canvasKey="tp-gpu"
            canv={canv}
          />
          <GraphCell
            title="VRAM"
            color={COLOR.vram}
            value={gb(vram?.usedMb)}
            sub={vram?.totalMb != null ? `of ${gb(vram.totalMb)} GB` : 'GB'}
            canvasKey="tp-vram"
            canv={canv}
          />
          <GraphCell
            title="Shared"
            color={COLOR.shared}
            value={gb(vram?.sharedUsedMb)}
            sub={vram?.sharedTotalMb != null ? `of ${gb(vram.sharedTotalMb)} GB` : 'GB'}
            canvasKey="tp-shared"
            canv={canv}
          />
        </div>
        {/* chips + stack */}
        <div className="grid min-h-0 flex-1 grid-cols-[1fr_148px] gap-[5px]">
          <div className="grid grid-cols-4 grid-rows-3 gap-1">
            <Chip k="CPU temp" v={cpu?.temp != null ? formatTemp(cpu.temp, unit) : dash} />
            <Chip k="CPU clock" v={f0(cpu?.clock)} u="MHz" />
            <Chip k="CPU volts" v={f2(cpu?.volts)} u="V" />
            <Chip k="CPU watts" v={f0(cpu?.watts)} u="W" />
            <Chip k="GPU temp" v={gpu?.temp != null ? formatTemp(gpu.temp, unit) : dash} />
            <Chip k="GPU junc" v={gpu?.junction != null ? formatTemp(gpu.junction, unit) : dash} />
            <Chip k="GPU clock" v={f0(gpu?.clock)} u="MHz" />
            <Chip k="GPU volts" v={f2(gpu?.volts)} u="V" />
            <Chip
              k="GPU watts"
              v={gpu?.watts == null ? dash : `${Math.round(gpu.watts)}${gpu.powerCap != null ? ` / ${Math.round(gpu.powerCap)}` : ''}`}
              u="W"
            />
            <Chip
              k="GPU fan"
              v={gpu?.fanRpm == null ? dash : `${Math.round(gpu.fanRpm)}${gpu.fanDuty != null ? ` ${Math.round(gpu.fanDuty)}%` : ''}`}
            />
            <Chip
              k="PCIe"
              v={gpu?.pcieRx == null ? dash : `${Math.round(gpu.pcieRx)}/${gpu.pcieTx != null ? Math.round(gpu.pcieTx) : '?'}`}
              u="MB/s"
            />
            <Chip
              k="RAM"
              v={
                mem?.usedGb == null
                  ? dash
                  : `${mem.usedGb.toFixed(1)}/${mem.availGb != null ? Math.round(mem.usedGb + mem.availGb) : '?'}`
              }
              u="GB"
            />
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <StackCell
              title={`SSD C${d0?.totalGb != null ? ` · ${Math.round(d0.totalGb / 1024)} TB` : ''}`}
              value={d0?.usedPct != null ? `${Math.round(d0.usedPct)} %` : dash}
              canvasKey="tp-ssd-0"
              canv={canv}
            />
            <StackCell
              title={`SSD D${d1?.totalGb != null ? ` · ${Math.round(d1.totalGb / 1024)} TB` : ''}`}
              value={d1?.usedPct != null ? `${Math.round(d1.usedPct)} %` : dash}
              canvasKey="tp-ssd-1"
              canv={canv}
            />
            <StackCell
              title={net?.label ?? 'Network'}
              value={
                net?.downKbps != null
                  ? `dn ${net.downKbps.toFixed(1)} · up ${net.upKbps != null ? net.upKbps.toFixed(1) : '?'}`
                  : dash
              }
              u="KB/s"
              canvasKey="tp-net"
              canv={canv}
            />
          </div>
        </div>
      </div>
    </motion.div>
  )
}