import { useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import type { ReasoningLevel, Settings } from '@shared/types'
import { useSettingsStore } from '@/core/stores/useSettingsStore'
import { useAssistantStore } from '@/core/stores/useAssistantStore'
import { useUIStore } from '@/core/stores/useUIStore'

/** MODEL-1e: the brain switcher — ONE chip replaces the four provider tabs
 *  (Claude/GPT/Gemini/Ollama) in both ChatPanel and StudioChat. Click opens
 *  the popover: pinned brains (★ in Settings → Model Library), the Reasoning
 *  level picker (the one switch — Alan's ruling 4, Bionic-style), and a door
 *  to the full library. */

const LEVELS: { id: ReasoningLevel; label: string }[] = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra high' }
]

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: 'Claude',
  openai: 'GPT',
  gemini: 'Gemini',
  ollama: 'Ollama'
}

export interface BrainInfo {
  label: string
  sub: string
  /** tokens; 0 = unknown */
  contextWindow: number
  /** levels the endpoint/model actually advertises (probe-decided; [] = it didn't say) */
  levels: ReasoningLevel[]
  defaultLevel?: ReasoningLevel
}

/** The brain actually active RIGHT NOW — the library wins, legacy provider/
 *  model is the fallback until the legacy fields are retired. */
export function activeBrain(settings: Settings): BrainInfo {
  const lib = settings.modelLibrary
  const model = lib?.activeModelId
    ? lib.models.find((m) => m.id === lib.activeModelId)
    : undefined
  if (model) {
    return {
      label: model.label,
      sub: model.wireId,
      contextWindow: model.contextWindow,
      levels: model.reasoning.levels,
      defaultLevel: model.reasoning.defaultLevel
    }
  }
  return {
    label: `${PROVIDER_LABELS[settings.provider] ?? settings.provider} · ${settings.model}`,
    sub: 'legacy provider settings',
    contextWindow: 0,
    levels: [],
    defaultLevel: undefined
  }
}

export function BrainSwitcher({ compact = false }: { compact?: boolean }): React.JSX.Element {
  const { settings, update } = useSettingsStore()
  const setPanel = useUIStore((s) => s.setPanel)
  const messages = useAssistantStore((s) => s.messages)
  const sessionReasoning = useAssistantStore((s) => s.sessionReasoning)
  const setSessionReasoning = useAssistantStore((s) => s.setSessionReasoning)
  const [open, setOpen] = useState(false)

  const brain = activeBrain(settings)
  const lib = settings.modelLibrary
  const activeModel = lib?.activeModelId
    ? lib.models.find((m) => m.id === lib.activeModelId)
    : undefined
  // pinned brains + whatever is active now, deduped
  const shown = lib
    ? [
        ...lib.models.filter((m) => m.pinned && m.id !== lib.activeModelId),
        ...(activeModel ? [activeModel] : [])
      ]
    : []

  // 📐 meter: last round's tank vs the window (receipt first, library second)
  const lastUsage = [...messages].reverse().find((m) => m.usage)?.usage
  const tank = lastUsage ? (lastUsage.lastRoundPromptTokens ?? lastUsage.promptTokens) : 0
  const win = (lastUsage?.contextWindow ?? 0) || brain.contextWindow
  const pct = win > 0 && tank > 0 ? Math.min(100, Math.round((tank / win) * 100)) : null

  // the picker shows only levels the endpoint advertises; when the probe said
  // nothing (levels: []), all four show — the endpoint decides what it honors
  const offered = brain.levels.length > 0 ? LEVELS.filter((l) => brain.levels.includes(l.id)) : LEVELS
  const currentLevel = sessionReasoning ?? brain.defaultLevel ?? null

  return (
    <div className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        title="Switch brain — pinned models & reasoning"
        className={`flex items-center gap-2 rounded-md border border-white/10 bg-white/[0.03] transition-colors hover:border-[var(--accent-dim)] ${
          compact ? 'px-2 py-0.5' : 'px-2.5 py-1'
        }`}
      >
        <span className="max-w-[220px] truncate font-ui text-xs font-semibold text-body">
          🧠 {brain.label}
        </span>
        {pct !== null && (
          <span className="font-mono text-[10px] text-dim">
            📐 {pct}%
          </span>
        )}
        <span className="text-[9px] text-dim">▾</span>
      </button>

      <AnimatePresence>
        {open && (
          <>
            <div className="fixed inset-0 z-20" onClick={() => setOpen(false)} />
            <motion.div
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.15 }}
              className="absolute left-0 top-full z-30 mt-1 w-64 rounded-xl border border-white/10 bg-black/80 p-2 backdrop-blur-md"
            >
              {/* brains */}
              <p className="px-2 pb-1 font-ui text-[9px] font-bold uppercase tracking-[0.2em] text-dim">
                Brains {shown.length === 0 && '(pin some in Settings → Model Library)'}
              </p>
              <div className="flex flex-col gap-0.5">
                {shown.map((m) => {
                  const isActive = m.id === lib?.activeModelId
                  return (
                    <button
                      key={m.id}
                      onClick={() => {
                        if (!lib || isActive) return
                        void update({ modelLibrary: { ...lib, activeModelId: m.id } })
                        setOpen(false)
                      }}
                      className={`flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                        isActive ? 'bg-white/10' : 'hover:bg-white/5'
                      }`}
                    >
                      <span className="min-w-0">
                        <span className="block truncate font-ui text-xs font-semibold text-body">
                          {m.label}
                        </span>
                        <span className="block truncate font-mono text-[10px] text-dim">
                          {m.wireId}
                          {m.contextWindow > 0 ? ` · ${Math.round(m.contextWindow / 1024)}k` : ''}
                        </span>
                      </span>
                      {isActive && (
                        <span className="shrink-0 font-ui text-[9px] uppercase tracking-widest text-[var(--accent-bright)]">
                          active
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>

              {/* reasoning — the ONE switch */}
              <p className="px-2 pb-1 pt-2 font-ui text-[9px] font-bold uppercase tracking-[0.2em] text-dim">
                Reasoning
              </p>
              <div className="flex flex-wrap gap-1 px-1">
                <button
                  onClick={() => {
                    setSessionReasoning(null)
                    setOpen(false)
                  }}
                  className={`rounded-md border px-2 py-1 font-ui text-[10px] transition-colors ${
                    currentLevel === null
                      ? 'border-[var(--accent-dim)] text-[var(--accent-bright)]'
                      : 'border-white/10 text-dim hover:text-body'
                  }`}
                >
                  Default
                </button>
                {offered.map((l) => (
                  <button
                    key={l.id}
                    onClick={() => {
                      setSessionReasoning(l.id)
                      setOpen(false)
                    }}
                    className={`rounded-md border px-2 py-1 font-ui text-[10px] transition-colors ${
                      currentLevel === l.id
                        ? 'border-[var(--accent-dim)] text-[var(--accent-bright)]'
                        : 'border-white/10 text-dim hover:text-body'
                    }`}
                  >
                    {l.label}
                  </button>
                ))}
              </div>

              <button
                onClick={() => {
                  setOpen(false)
                  setPanel('settings')
                }}
                className="mt-2 w-full rounded-lg border border-white/10 px-2 py-1.5 font-ui text-[10px] uppercase tracking-widest text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
              >
                Open Model Library…
              </button>
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </div>
  )
}