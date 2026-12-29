import { useState } from 'react'
import { compactBudgets } from '@shared/compaction'
import { useTokenWatchStore } from '@/core/stores/useTokenWatchStore'
import { fmtTokens } from './UsageCard'
import { BigValue, MeterBar, StatCard, SubValue } from './StatCard'

/** TOKEN-WATCH + CONTEXT GAUGE (CRN-3 card #2, ONE stacked card — locked
 *  layout 2026-12-24: token numbers on top, context gauge underneath).
 *  At rest the card says ONE thing: last-turn speed. SubValue carries TTFT +
 *  the session total; the MeterBar IS the context gauge with a red tick at
 *  the compaction budget line. Curiosity gets the hover popover (compaction
 *  count, longest turn, in/out split, avg speed, per-turn speed sparkline) —
 *  the Usage card's popover pattern and solid-background ruling. */

/** sparkline: last N turn speeds */
const SPARK_TURNS = 60

export function TokenWatchCard({ delay = 0.4 }: { delay?: number }): React.JSX.Element {
  const tw = useTokenWatchStore()
  const [hover, setHover] = useState(false)

  const sessionTotal = tw.promptTotal + tw.completionTotal
  const lastSpeed = tw.speeds.length > 0 ? tw.speeds[tw.speeds.length - 1] : null
  const avgSpeed = tw.genNsTotal > 0 ? tw.completionTotal / (tw.genNsTotal / 1e9) : 0

  // context gauge: newest turn's TANK vs the window; the red tick sits at the
  // history budget line — compactBudgets is the same module the trim/enforce
  // paths use, so the tick is truthful, not a guessed percentage
  const win = tw.lastContextWindow
  const tank = tw.lastTank
  const fillPct = win > 0 && tank > 0 ? (tank / win) * 100 : 0
  const tickPct = win > 0 ? (compactBudgets(win).budget / win) * 100 : null

  // sparkline points (viewBox-normalized; stroke stays 1px via non-scaling)
  const pts = tw.speeds.slice(-SPARK_TURNS)
  const sparkMax = Math.max(1, ...pts)
  const sparkPoints =
    pts.length >= 2
      ? pts
          .map(
            (s, i) =>
              `${(i / (pts.length - 1)) * 100},${26 - (s / sparkMax) * 24}`
          )
          .join(' ')
      : null

  return (
    // same stacking lift as the Usage card: the popover must open ABOVE the
    // transformed siblings below it
    <div className={`relative ${hover ? 'z-50' : ''}`}>
      <StatCard title="Token Watch" delay={delay}>
        <div
          className="relative"
          onMouseEnter={() => setHover(true)}
          onMouseLeave={() => setHover(false)}
        >
          {tw.turns === 0 ? (
            <>
              <BigValue>--</BigValue>
              <SubValue>waiting for first turn</SubValue>
            </>
          ) : (
            <>
              <BigValue>{lastSpeed != null ? `${lastSpeed.toFixed(0)} t/s` : '--'}</BigValue>
              <SubValue>
                {tw.lastTtftMs != null ? `ttft ${(tw.lastTtftMs / 1000).toFixed(1)}s · ` : ''}
                {fmtTokens(sessionTotal)} session
              </SubValue>
              {tickPct != null && (
                <MeterBar value={fillPct} danger={fillPct >= 85} tick={tickPct} />
              )}
            </>
          )}

          {hover && (
            <div
              className="absolute left-0 top-full z-50 mt-1.5 w-52 rounded-2xl border p-3 shadow-2xl"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--accent-dim)' }}
            >
              <div className="flex flex-col gap-1 font-mono text-[10px] text-dim">
                <div>
                  ⬆︎ {fmtTokens(tw.promptTotal)} in · ⬇︎ {fmtTokens(tw.completionTotal)} out
                </div>
                <div>
                  avg {avgSpeed.toFixed(1)} t/s · longest turn {fmtTokens(tw.longestTurn)}
                </div>
                <div>
                  compactions {tw.compactions}
                  {win > 0 && tank > 0 ? ` · context ${fillPct.toFixed(0)}%` : ''}
                </div>
              </div>
              {sparkPoints ? (
                <svg
                  viewBox="0 0 100 28"
                  preserveAspectRatio="none"
                  className="mt-1.5 h-7 w-full"
                >
                  <polyline
                    points={sparkPoints}
                    fill="none"
                    stroke="var(--accent)"
                    strokeWidth="1.5"
                    vectorEffect="non-scaling-stroke"
                  />
                </svg>
              ) : (
                <p className="mt-1.5 font-mono text-[9px] text-dim">
                  speed graph builds over turns
                </p>
              )}
              <p className="mt-1 font-mono text-[9px] text-dim">
                speed per turn · in-memory, clears on restart
              </p>
            </div>
          )}
        </div>
      </StatCard>
    </div>
  )
}