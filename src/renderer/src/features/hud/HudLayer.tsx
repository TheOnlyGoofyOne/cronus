import { Fragment, useEffect, useState } from 'react'
import type { GpuInfo, HudCardId } from '@shared/types'
import { useSystemStore } from '@/core/stores/useSystemStore'
import { useSettingsStore } from '@/core/stores/useSettingsStore'
import { cardEnabled, formatTemp, railOrder } from './cards'
import { CalendarCard } from './CalendarCard'
import { BigValue, MeterBar, StatCard, SubValue } from './StatCard'
import { UsageCard } from './UsageCard'

/** One GPU's live status — name, load bar (or temp/VRAM when load is N/A). */
function GpuRow({ gpu, tempUnit }: { gpu: GpuInfo; tempUnit: 'C' | 'F' }): React.JSX.Element {
  const meta = [
    gpu.temp != null ? formatTemp(gpu.temp, tempUnit) : null,
    gpu.vramTotal
      ? `${(((gpu.vramUsed ?? 0) / gpu.vramTotal) * 100).toFixed(0)}% VRAM`
      : null
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="truncate font-ui text-xs font-semibold text-body">
          {gpu.vendor && <span className="text-dim">{gpu.vendor} </span>}
          {gpu.model.replace(new RegExp(`^${gpu.vendor}\\s*`, 'i'), '')}
        </span>
        <span className="tabular shrink-0 font-mono text-sm font-semibold text-body">
          {gpu.load != null ? `${gpu.load.toFixed(0)}%` : '—'}
        </span>
      </div>
      {gpu.load != null ? (
        <MeterBar value={gpu.load} danger={gpu.load > 95} />
      ) : (
        <div className="mt-1 h-1 w-full rounded-full bg-white/5" />
      )}
      {meta && <div className="tabular mt-1 font-mono text-[10px] text-dim">{meta}</div>}
    </div>
  )
}

function formatBytes(bytes: number): string {
  const gb = bytes / 1024 ** 3
  if (gb >= 1) return `${gb.toFixed(1)} GB`
  return `${(bytes / 1024 ** 2).toFixed(0)} MB`
}

function formatRate(bytesPerSec: number): string {
  const mbps = (bytesPerSec * 8) / 1_000_000
  if (mbps >= 1) return `${mbps.toFixed(1)} Mbps`
  return `${((bytesPerSec * 8) / 1000).toFixed(0)} Kbps`
}

/** Human-readable OS uptime: 3d 4h / 12h 34m / 45m — the card says ONE thing. */
function formatUptime(seconds: number): string {
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

function Clock(): React.JSX.Element {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(id)
  }, [])
  return (
    <>
      <BigValue>
        {now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
      </BigValue>
      <SubValue>
        {now.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })}
      </SubValue>
    </>
  )
}

/** Left column of live holographic telemetry. Cards are draggable, and their
 *  order in the stack is the user's — Settings → HUD Cards drag-reorder writes
 *  settings.hudOrder; unknown/missing ids fall back to catalog order. Which
 *  cards show is settings.hudCards (missing switches default ON). */
export function HudLayer(): React.JSX.Element {
  const stats = useSystemStore((s) => s.stats)
  const weather = useSystemStore((s) => s.weather)
  const settings = useSettingsStore((s) => s.settings)

  const unit = settings.tempUnit ?? 'C'
  const on = (id: HudCardId): boolean => cardEnabled(settings.hudCards, id)

  const cpuLoad = stats?.cpu.load ?? 0
  const memPct = stats ? (stats.mem.used / stats.mem.total) * 100 : 0

  // one factory per card — the rail maps settings.hudOrder over these
  const factories: Partial<Record<HudCardId, (delay: number) => React.JSX.Element | null>> = {
    cpu: (delay) => (
      <StatCard title="CPU" delay={delay}>
        <BigValue>{cpuLoad.toFixed(1)}%</BigValue>
        <SubValue>
          {stats?.cpu.cores ?? '—'} cores
          {stats?.cpu.temp != null ? ` · ${formatTemp(stats.cpu.temp, unit)}` : ''}
        </SubValue>
        <MeterBar value={cpuLoad} danger={cpuLoad > 90} />
      </StatCard>
    ),
    gpu: (delay) => {
      // settings.hudShowIntegratedGpu (missing = ON): when off, adapters with no
      // live readings at all (no load AND no temp — e.g. the Intel motherboard
      // iGPU, which WMI lists but never measures) drop off the card. The 5090
      // always has live nvidia-smi data, so it can never be filtered out.
      const showIGPU = settings.hudShowIntegratedGpu !== false
      const gpus = showIGPU
        ? stats?.gpus ?? []
        : (stats?.gpus ?? []).filter((g) => g.load != null || g.temp != null)
      return (
        <StatCard
          title="GPU"
          delay={delay}
          headerAction={
            <button
              onClick={() =>
                void useSettingsStore.getState().update({ hudShowIntegratedGpu: !showIGPU })
              }
              title={
                showIGPU
                  ? 'Motherboard graphics shown — click to hide the integrated row (Windows lists the iGPU but reports no live load or temp)'
                  : 'Motherboard graphics hidden — click to show the integrated row'
              }
              className={`rounded border px-1.5 py-0.5 font-ui text-[9px] font-bold uppercase tracking-widest transition-colors ${
                showIGPU
                  ? 'border-[var(--accent-dim)] text-[var(--accent-bright)]'
                  : 'border-white/10 text-dim'
              }`}
            >
              iGPU {showIGPU ? 'on' : 'off'}
            </button>
          }
        >
          {!stats || gpus.length === 0 ? (
            <SubValue>detecting…</SubValue>
          ) : (
            <div className="flex flex-col gap-2.5">
              {gpus.map((gpu, i) => (
                <GpuRow key={`${gpu.model}-${i}`} gpu={gpu} tempUnit={unit} />
              ))}
            </div>
          )}
        </StatCard>
      )
    },
    memory: (delay) => (
      <StatCard title="Memory" delay={delay}>
        <BigValue>{stats ? formatBytes(stats.mem.used) : '—'}</BigValue>
        <SubValue>of {stats ? formatBytes(stats.mem.total) : '—'}</SubValue>
        <MeterBar value={memPct} danger={memPct > 92} />
      </StatCard>
    ),
    network: (delay) => (
      <StatCard title="Network" delay={delay}>
        <BigValue>{stats ? formatRate(stats.net.rxSec) : '—'}</BigValue>
        <SubValue>↑ {stats ? formatRate(stats.net.txSec) : '—'}</SubValue>
      </StatCard>
    ),
    clock: (delay) => (
      <StatCard title="Clock" delay={delay}>
        <Clock />
      </StatCard>
    ),
    calendar: (delay) => <CalendarCard delay={delay} />,
    // USAGE-CARD (Alan 2026-12-30): monthly token ledger
    usage: (delay) => <UsageCard delay={delay} />,
    weather: (delay) =>
      weather ? (
        <StatCard title="Weather" delay={delay}>
          <BigValue>{formatTemp(weather.tempC, unit)}</BigValue>
          <SubValue>
            {weather.description} · {weather.location}
          </SubValue>
        </StatCard>
      ) : null,
    // UPTIME-CARD (CRN-3): data was collected every poll, never rendered —
    // until now. BigValue = how long the box has been up; SubValue = boot time.
    uptime: (delay) =>
      stats ? (
        <StatCard title="Uptime" delay={delay}>
          <BigValue>{formatUptime(stats.uptime)}</BigValue>
          <SubValue>
            up since{' '}
            {new Date(Date.now() - stats.uptime * 1000).toLocaleString([], {
              month: 'short',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit'
            })}
          </SubValue>
        </StatCard>
      ) : null,
    battery: (delay) =>
      stats?.battery.hasBattery ? (
        <StatCard title="Battery" delay={delay}>
          <BigValue>
            {stats.battery.percent}%{stats.battery.isCharging ? ' ⚡' : ''}
          </BigValue>
          <MeterBar value={stats.battery.percent} danger={stats.battery.percent < 15} />
        </StatCard>
      ) : null
  }

  const order = railOrder(settings.hudOrder).filter(on)

  return (
    <div className="pointer-events-none absolute inset-y-0 left-0 z-20 flex flex-col justify-center gap-4 pl-6">
      <div className="pointer-events-auto flex flex-col gap-4">
        {order.map((id, i) => {
          const factory = factories[id]
          if (!factory) return null
          return <Fragment key={id}>{factory(0.05 + i * 0.07)}</Fragment>
        })}
      </div>
    </div>
  )
}