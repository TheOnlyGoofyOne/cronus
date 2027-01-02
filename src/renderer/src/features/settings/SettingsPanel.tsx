import { useEffect, useMemo, useRef, useState } from 'react'
import { PushEventsSection } from './PushEventsSection'
import { motion, AnimatePresence, Reorder } from 'framer-motion'
import {
  VOICE_LANGUAGES,
  type GithubIdentity,
  type HudCardId,
  type LibraryModel,
  type ModelConnection,
  type ModelLibrary,
  type ProbeResult,
  type ReasoningLevel,
  type McpPeerInfo,
  type PortalStatus,
  type PortalSettings,
  type Settings,
  type SkillInfo,
  type ThemeId,
  type TtsProviderId,
  type VoiceLanguageId
} from '@shared/types'
import { TOOL_GROUPS, TOOL_GROUP_MEMBERS } from '@shared/tools'
// CRN-47: persona seeds + order for the Persona card.
import { PERSONA_ORDER, PERSONA_SEEDS } from '@shared/personas'
import { THEMES } from '@/core/theme/themes'
import { AVATAR_IDS, AVATARS } from '@/features/avatar/avatars'
import { useSettingsStore } from '@/core/stores/useSettingsStore'
import { useSystemStore } from '@/core/stores/useSystemStore'
import { CARD_CATALOG, cardEnabled, railOrder } from '@/features/hud/cards'
import { useUIStore } from '@/core/stores/useUIStore'
import { useNotificationStore } from '@/core/stores/useNotificationStore'
import { useVoiceStore } from '@/features/voice/useVoiceStore'
import { sound } from '@/core/sound/SoundEngine'
import { Glass } from '@/shared/ui/Glass'
import { Markdown } from '@/shared/ui/Markdown'

/** the settings categories shown in the sidebar, in display order */
type GroupId =
  | 'intelligence'
  | 'voice'
  | 'workspace'
  | 'tools'
  | 'skills'
  | 'mcp'
  | 'personal'
  | 'hud'
  | 'howto'
  | 'automation'

const GROUPS: { id: GroupId; label: string; icon: string; desc: string }[] = [
  {
    id: 'personal',
    label: 'Personalization',
    icon: '✦',
    desc: 'Your identity & the interface'
  },
  {
    id: 'workspace',
    label: 'Workspace',
    icon: '▨',
    desc: 'Agent projects & connected accounts'
  },
  {
    id: 'intelligence',
    label: 'Intelligence',
    icon: '◈',
    desc: 'Model provider, API keys & local runtime'
  },
  {
    id: 'voice',
    label: 'Voice & Speech',
    icon: '◉',
    desc: 'How CRONUS listens to and speaks with you'
  },
  {
    id: 'tools',
    label: 'Tools',
    icon: '⚙',
    desc: 'Capability groups CRONUS can reach into'
  },
  {
    id: 'skills',
    label: 'Skills',
    icon: '❖',
    desc: 'What she knows how to do — SKILL.md per folder'
  },
  {
    id: 'mcp',
    label: 'MCP',
    icon: '⧉',
    desc: 'Connected peers — UE5, anything that speaks MCP'
  },
  {
    id: 'hud',
    label: 'HUD Cards',
    icon: '▦',
    desc: 'The telemetry rail — which cards show, weather city & units'
  },
  {
    id: 'howto',
    label: 'House Vocabulary',
    icon: '✎',
    desc: 'How to talk to CRONUS — trigger words & disciplines'
  },
  {
    id: 'automation',
    label: 'Automation',
    icon: '◷',
    desc: 'The clock Cronus keeps — push events that fire natively'
  }
]

// CRN-47 UI rework (Alan 2027-01-01): one-line card blurbs for the five
// persona cards. The persona texts themselves live in @shared/personas.
const PERSONA_BLURBS: Record<string, string> = {
  custom: 'Sasha — the house voice. Her own words, kept verbatim.',
  darth: 'The Supreme Commander — cold, measured, imperious.',
  jarvis: 'The digital butler — refined, dry, addresses you as Sir.',
  kitt: 'The aristocratic machine — logical, protective, deadpan wit.',
  oscar: 'The grouch in the can — complains the whole time, still delivers.',
}

interface SettingRow {
  id: string
  label: string
  group: GroupId
  keywords: string
  /** optional helper shown under the label (string or JSX for line breaks) */
  hint?: React.ReactNode
  /** hide the row when false (engine-specific rows) */
  when?: boolean
  /** section sub-heading, e.g. "Core peers" / "Guest peers" — renders above the row */
  sub?: string
  render: () => React.JSX.Element
}

export function SettingsPanel(): React.JSX.Element {
  const activePanel = useUIStore((s) => s.activePanel)
  const setPanel = useUIStore((s) => s.setPanel)
  const { settings, update } = useSettingsStore()
  const [search, setSearch] = useState('')
  const [activeGroup, setActiveGroup] = useState<GroupId>('personal') // matches GROUPS[0] — Personalization leads
  // CRN-4 SPINE 2 (rulings 5, 9): the workspaceRoot / notesFolder settings are
  // dead — a filed chat's reach is its project folder; notes are project-based.
  const [skills, setSkills] = useState<SkillInfo[]>([])
  // full tool catalog (name + description) for the Tools-group detail modal
  const [toolCatalog, setToolCatalog] = useState<{ name: string; description: string }[]>([])
  // which tool group's detail modal is open (null = closed)
  const [toolCardGroup, setToolCardGroup] = useState<string | null>(null)
  // CRN-5 Phone Portal row: live status (running/url/clients) polled on demand
  const [portalStatus, setPortalStatus] = useState<PortalStatus | null>(null)
  // Editable system prompt (LEARN-59 #59, Alan 2026-12-30): editor modal +
  // draft text. Seeded with the saved override, or the built-in default when
  // there is none — he tunes rules, he does not write from scratch.
  const [promptEditorOpen, setPromptEditorOpen] = useState(false)
  const [promptDraft, setPromptDraft] = useState('')
  // House vocabulary how-to card (Alan 2026-12-30): a persistent readable
  // card at the BOTTOM of the settings content pane. Content is read from
  // docs\HOW-TO-TALK-TO-CRONUS.md in the app root — one source of truth,
  // editable in any editor, no popup, no separate page.
  const [howto, setHowto] = useState('')
  useEffect(() => {
    void (async () => {
      try {
        setHowto(await window.cronus.docs.howto())
      } catch {
        setHowto('')
      }
    })()
  }, [])
  const openPromptEditor = (): void => {
    void (async () => {
      const current = settings.systemPrompt?.trim()
      try {
        const def = await window.cronus.prompt.getDefault()
        setPromptDraft(current ? settings.systemPrompt! : def)
      } catch {
        setPromptDraft(settings.systemPrompt ?? '')
      }
      setPromptEditorOpen(true)
    })()
  }
  const openPersonaEditor = (p: string): void => {
    setPersonaEditName(p)
    setPersonaEditDraft(settings.personas?.[p] ?? PERSONA_SEEDS[p] ?? '')
    setPersonaEditOpen(true)
  }
  // CRN-47 UI rework (Alan 2027-01-01): each persona is its OWN card with
  // Enable + Edit. Edit opens the large working window (persona editor modal)
  // seeded from the saved text or the shipped seed. Enabling stays separate:
  // activePersona is the single enabled slot; enabling one disables the last.
  const [personaEditOpen, setPersonaEditOpen] = useState(false)
  const [personaEditName, setPersonaEditName] = useState<string>('custom')
  const [personaEditDraft, setPersonaEditDraft] = useState<string>('')
  // HUD Cards section (CRN-3): weather city geocoding state
  const [cityQuery, setCityQuery] = useState('')
  const [geocodeBusy, setGeocodeBusy] = useState(false)
  const [geocodeError, setGeocodeError] = useState<string | null>(null)
  // HUD drag-reorder (Alan, 2026-12-29): local copy of the order while a drag
  // is in flight; committed to settings.hudOrder on drop. Ruling: drag, not
  // typed numbers — "if we make someone type it in, 100% someone types in
  // more than one 2".
  const [hudDragIds, setHudDragIds] = useState<HudCardId[]>([])
  const [hudDragging, setHudDragging] = useState(false)
  const hudDragIdsRef = useRef<HudCardId[]>([])
  const refreshPortal = (): void => {
    void window.cronus.portal.status().then(setPortalStatus)
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    refreshPortal()
  }, [])

  // ESC closes the tool detail modal (capture phase — it owns the key while open)
  useEffect(() => {
    if (!toolCardGroup) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setToolCardGroup(null)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [toolCardGroup])
  const [mcpPeers, setMcpPeers] = useState<McpPeerInfo[]>([])
  // add-peer form state
  const [mcpForm, setMcpForm] = useState<{
    id: string
    name: string
    transport: 'stdio' | 'http'
    command: string
    url: string
    cwd: string
  } | null>(null)
  /** id of the peer being edited (Edit button) — null = adding new / closed */
  const [mcpFormEditing, setMcpFormEditing] = useState<string | null>(null)
  /** the form needs full width whether adding or editing */
  const mcpFormOpen = mcpForm !== null
  const [mcpAddError, setMcpAddError] = useState('')
  // custom STT engine form state (mirrors the add-peer pattern above)
  const [sttForm, setSttForm] = useState<{
    name: string
    url: string
    format: 'raw' | 'openai'
  } | null>(null)
  /** id of the engine being edited (Edit button) — null = adding new / closed */
  const [sttFormEditing, setSttFormEditing] = useState<string | null>(null)
  /** the form needs full width whether adding or editing */
  const sttFormOpen = sttForm !== null
  const [sttAddError, setSttAddError] = useState('')
  /** per-engine Test results keyed by engine id */
  const [sttTests, setSttTests] = useState<Record<string, { ok: boolean; detail: string }>>({})
  // custom TTS engine form state (mirrors the STT form pattern exactly)
  const [ttsForm, setTtsForm] = useState<{
    name: string
    url: string
    voice: string
    format: 'kokoro' | 'openai' | 'pocket'
  } | null>(null)
  /** id of the engine being edited (Edit button) — null = adding new / closed */
  const [ttsFormEditing, setTtsFormEditing] = useState<string | null>(null)
  /** the form needs full width whether adding or editing */
  const ttsFormOpen = ttsForm !== null
  const [ttsAddError, setTtsAddError] = useState('')
  /** per-engine Test results keyed by engine id */
  const [ttsTests, setTtsTests] = useState<Record<string, { ok: boolean; detail: string }>>({})
  /** local voice-catalog chips for the pocket engine form (Alan 2026-12-31:
   *  "any way to ping the model for its voices available and populate a drop
   *  down list?" — the Kyutai server has no voices endpoint, so main reads
   *  the catalog folder instead) */
  const [pocketVoices, setPocketVoices] = useState<{ name: string; path: string }[]>([])
  const refreshPocketVoices = (voicePath?: string): void => {
    // steer by the folder of the current voice path; main falls back to the
    // house Pocket TTS catalog when there is none
    const m = voicePath?.match(/^(.*[\\/])[^\\/]+$/)
    void window.cronus.voice.listCatalog(m ? m[1] : undefined).then(setPocketVoices)
  }
  // MODEL-1c: model-connection form state (mirrors the STT/TTS engine pattern)
  const [connForm, setConnForm] = useState<{ name: string; baseUrl: string; apiKey: string } | null>(
    null
  )
  /** id of the connection being edited (Edit button) — null = adding new / closed */
  const [connFormEditing, setConnFormEditing] = useState<string | null>(null)
  /** the form needs full width whether adding or editing */
  const connFormOpen = connForm !== null
  const [connAddError, setConnAddError] = useState('')
  /** probe-test results keyed by connection id */
  const [connTests, setConnTests] = useState<Record<string, { ok: boolean; detail: string }>>({})
  /** id of the connection whose probe is running (button busy) */
  const [connTesting, setConnTesting] = useState<string | null>(null)
  // MODEL-1d: Model Library form state (add/edit a library model entry)
  const [libForm, setLibForm] = useState<{
    connectionId: string
    wireId: string
    label: string
    contextWindow: string
    defaultLevel: ReasoningLevel | ''
    pinned: boolean
    notes: string
  } | null>(null)
  /** id of the model being edited — null = adding new / closed */
  const [libFormEditing, setLibFormEditing] = useState<string | null>(null)
  const libFormOpen = libForm !== null
  const [libAddError, setLibAddError] = useState('')
  const [ghIdentity, setGhIdentity] = useState<GithubIdentity | null>(null)
  const [ghToken, setGhToken] = useState('')
  const [ghBusy, setGhBusy] = useState(false)
  const [ghError, setGhError] = useState('')

  // skills are rebuilt from disk on every call — refetch each time the panel
  // opens so a SKILL.md she saved mid-session shows up here right away
  useEffect(() => {
    if (activePanel === 'settings') {
      void window.cronus.skills.list().then(setSkills)
      void window.cronus.mcp.list().then(setMcpPeers)
      void window.cronus.tools.list().then(setToolCatalog)
    }
  }, [activePanel])

  // live MCP status pushes (a peer dies or comes up mid-session → row updates)
  useEffect(() => {
    if (activePanel !== 'settings') return
    return window.cronus.mcp.onPeerStatus(setMcpPeers)
  }, [activePanel])

  const settingsOpen = activePanel === 'settings'

  // reflect the connected GitHub account
  useEffect(() => {
    if (settingsOpen) void window.cronus.github.identity().then(setGhIdentity)
  }, [settingsOpen])

  const connectGithub = (): void => {
    setGhBusy(true)
    setGhError('')
    void window.cronus.github
      .connect(ghToken)
      .then((id) => {
        setGhIdentity(id)
        setGhToken('')
      })
      .catch((e: Error) => setGhError(e.message))
      .finally(() => setGhBusy(false))
  }

  const disconnectGithub = (): void => {
    void window.cronus.github.disconnect().then(() => {
      setGhIdentity(null)
      setGhToken('')
      // refresh the store from main: a stale github.login in the store would
      // keep the saved-state line (and its Edit/Remove buttons) painted after
      // a clean remove
      void useSettingsStore.getState().init()
    })
  }

  // MODEL-1c: Test-probe a connection and seed the discovered models into the
  // library (Alan's ruling 3: probing fills real context windows). Takes the
  // conn object directly so the add→auto-probe chain never races a stale
  // closure; seeding reads FRESH settings via getState(), not the memo capture.
  const probeAndSeed = (conn: ModelConnection): void => {
    setConnTesting(conn.id)
    void window.cronus.ai
      .probe(conn.baseUrl, conn.apiKey || undefined)
      .then((r: ProbeResult) => {
        setConnTests((prev) => ({
          ...prev,
          [conn.id]: r.ok
            ? {
                ok: true,
                detail: `${r.dialect} · ${r.models.length} model${r.models.length === 1 ? '' : 's'} discovered`
              }
            : { ok: false, detail: r.error ?? 'probe failed' }
        }))
        if (!r.ok) return
        const lib = useSettingsStore.getState().settings.modelLibrary
        if (!lib) return
        const found = new Set(r.models.map((m) => m.wireId))
        // refresh this connection's auto-added entries; keep user-owned ones
        const fresh = lib.models.filter((m) => m.connectionId !== conn.id || !found.has(m.wireId))
        const seeded: LibraryModel[] = r.models.map((m) => ({
          id: `${conn.id}:${m.wireId}`,
          connectionId: conn.id,
          wireId: m.wireId,
          label: m.wireId,
          // 0 = the endpoint didn't say; the library row (1d) allows a manual override
          contextWindow: m.contextWindow ?? 0,
          reasoning: { supported: false, levels: [] },
          pinned: false
        }))
        const models = [...fresh, ...seeded]
        const keepActive = lib.activeModelId && models.some((m) => m.id === lib.activeModelId)
        void update({
          modelLibrary: {
            ...lib,
            models,
            activeModelId: keepActive
              ? lib.activeModelId
              : models.length > 0
                ? models[0].id
                : lib.activeModelId
          }
        })
      })
      .catch((e: Error) =>
        setConnTests((prev) => ({ ...prev, [conn.id]: { ok: false, detail: e.message } }))
      )
      .finally(() => setConnTesting(null))
  }

  const lang = settings.voice.language

  // unified language: sets both STT transcription and the reply language
  const selectLanguage = (next: VoiceLanguageId): void =>
    void update({ voice: { ...settings.voice, language: next } })

  // CRN-3 weather city geocode: lifted to component scope (Alan, 2026-12-29 —
  // "needs to be in the card that drags") so the catalog Weather row can carry
  // its controls inline instead of a separate row below the drag list.
  const applyCity = (): void => {
    const q = cityQuery.trim()
    if (!q || geocodeBusy) return
    setGeocodeBusy(true)
    setGeocodeError(null)
    window.cronus.weather
      .geocode(q)
      .then((found) => {
        if (!found) {
          setGeocodeError(`No match for "${q}" — try the city name in English.`)
          return
        }
        return update({ location: found })
          .then(() => {
            setCityQuery('')
            // pull the new city right away — don't wait for the 10-min poll
            void useSystemStore.getState().refreshWeather()
          })
          .catch(() => setGeocodeError('Could not save the location.'))
      })
      .catch(() => setGeocodeError('Geocoding failed — check the connection.'))
      .finally(() => setGeocodeBusy(false))
  }

  const rows = useMemo((): SettingRow[] => {
    const textInput = (
      value: string,
      onChange: (v: string) => void,
      placeholder: string,
      password = false
    ): React.JSX.Element => (
      <input
        // key on the value so a programmatic fill (e.g. Detect) remounts
        // the uncontrolled input and shows the new path
        key={value}
        type={password ? 'password' : 'text'}
        defaultValue={value}
        onBlur={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-64 rounded-lg border border-white/10 bg-black/30 px-3 py-2 font-mono text-xs text-body placeholder:text-dim focus:border-[var(--accent)] focus:outline-none"
      />
    )

    const toggle = (value: boolean, onChange: (v: boolean) => void): React.JSX.Element => (
      <button
        onClick={() => onChange(!value)}
        className={`rounded-lg border px-4 py-2 font-ui text-xs font-bold uppercase tracking-widest transition-colors ${
          value
            ? 'border-[var(--accent-dim)] text-[var(--accent-bright)]'
            : 'border-white/10 text-dim'
        }`}
      >
        {value ? 'Enabled' : 'Disabled'}
      </button>
    )

    return [
      {
        id: 'automation',
        label: 'Push Events',
        group: 'automation',
        keywords:
          'automation push events cron schedule morning brief ntfy clock timer daily heartbeat fires',
        render: () => <PushEventsSection />
      },
      {
        id: 'connections',
        label: 'Model Connections',
        group: 'intelligence',
        sub: 'Model Library — MODEL-1',
        hint: (
          <>
            Endpoints CRONUS can think through. Zero presets — you add every one
            yourself. One dialect: OpenAI-compatible (Basalt, Ollama, vLLM, and
            any cloud endpoint that speaks it). Test probes the endpoint and
            fills the library with the models it finds.
          </>
        ),
        keywords:
          'connection endpoints base url api key basalt ollama probe test model library intelligence',
        render: () => {
          const lib = settings.modelLibrary
          const conns = lib?.connections ?? []
          const models = lib?.models ?? []
          if (conns.length === 0)
            return (
              <p className="font-ui text-[11px] leading-snug text-dim">
                No connections yet — add your first endpoint below.
              </p>
            )
          return (
            <div className="flex w-full flex-col gap-2">
              {conns.map((c) => {
                const count = models.filter((m) => m.connectionId === c.id).length
                const t = connTests[c.id]
                const busy = connTesting === c.id
                return (
                  <div
                    key={c.id}
                    className="flex items-center justify-between gap-3 rounded-lg border border-white/5 bg-black/20 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="flex items-baseline gap-2">
                        <span className="font-ui text-xs font-semibold text-body">{c.name}</span>
                        <span className="font-mono text-[10px] text-dim">
                          {count} model{count === 1 ? '' : 's'}
                        </span>
                        {c.apiKey ? (
                          <span className="font-ui text-[9px] uppercase tracking-widest text-[var(--accent-dim)]">
                            key set
                          </span>
                        ) : null}
                      </div>
                      <p className="truncate font-mono text-[10px] text-dim">{c.baseUrl}</p>
                      {t && (
                        <p
                          className={`font-ui text-[10px] ${
                            t.ok ? 'text-emerald-300' : 'text-red-300'
                          }`}
                        >
                          {t.detail}
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 gap-1.5">
                      <button
                        onClick={() => probeAndSeed(c)}
                        disabled={busy}
                        className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body disabled:opacity-50"
                      >
                        {busy ? 'Probing…' : 'Test'}
                      </button>
                      <button
                        onClick={() => {
                          setConnFormEditing(c.id)
                          setConnForm({ name: c.name, baseUrl: c.baseUrl, apiKey: '' })
                          setConnAddError('')
                        }}
                        className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
                      >
                        Edit
                      </button>
                      <button
                        onClick={() => {
                          if (!lib) return
                          const connections = lib.connections.filter((x) => x.id !== c.id)
                          const rest = lib.models.filter((m) => m.connectionId !== c.id)
                          void update({
                            modelLibrary: {
                              ...lib,
                              connections,
                              models: rest,
                              activeModelId: rest.some((m) => m.id === lib.activeModelId)
                                ? lib.activeModelId
                                : undefined
                            }
                          })
                          setConnTests((prev) =>
                            Object.fromEntries(Object.entries(prev).filter(([k]) => k !== c.id))
                          )
                        }}
                        className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-red-400/40 hover:text-red-300"
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )
        }
      },
      {
        id: 'library',
        label: 'Model Library',
        group: 'intelligence',
        hint: (
          <>
            Every brain CRONUS knows, grouped by connection. ★ pins a model into
            the brain-switcher popover (max 5). "Set active" points CRONUS at it —
            the compaction budgets follow its context window. The model set active is also the brain the orchestrator wakes to run scheduled calendar tasks.
          </>
        ),
        keywords:
          'model library models brain active pinned pin context window reasoning notes wire id',
        render: () => {
          const lib = settings.modelLibrary
          const models = lib?.models ?? []
          const conns = lib?.connections ?? []
          if (models.length === 0)
            return (
              <p className="font-ui text-[11px] leading-snug text-dim">
                The library is empty — probe a connection above and its models
                land here.
              </p>
            )
          const pinnedCount = models.filter((m) => m.pinned).length
          const groups: { name: string; rows: LibraryModel[] }[] = conns
            .map((c) => ({ name: c.name, rows: models.filter((m) => m.connectionId === c.id) }))
            .filter((g) => g.rows.length > 0)
          const orphans = models.filter((m) => !conns.some((c) => c.id === m.connectionId))
          if (orphans.length > 0) groups.push({ name: 'Unassigned', rows: orphans })
          return (
            <div className="flex w-full flex-col gap-3">
              {groups.map((g) => (
                <div key={g.name} className="flex flex-col gap-1.5">
                  <p className="font-ui text-[9px] font-bold uppercase tracking-[0.2em] text-dim">
                    {g.name}
                  </p>
                  {g.rows.map((m) => {
                    const isActive = lib?.activeModelId === m.id
                    return (
                      <div
                        key={m.id}
                        className="flex items-center justify-between gap-3 rounded-lg border border-white/5 bg-black/20 px-3 py-2"
                      >
                        <div className="min-w-0">
                          <div className="flex items-baseline gap-2">
                            <span className="font-ui text-xs font-semibold text-body">
                              {m.label}
                            </span>
                            {isActive && (
                              <span className="font-ui text-[9px] uppercase tracking-widest text-[var(--accent-bright)]">
                                active
                              </span>
                            )}
                          </div>
                          <p className="truncate font-mono text-[10px] text-dim">
                            {m.wireId} ·{' '}
                            {m.contextWindow > 0
                              ? `${Math.round(m.contextWindow / 1024)}k ctx`
                              : 'ctx unknown'}
                            {m.reasoning.levels.length > 0
                              ? ` · reasoning: ${m.reasoning.levels.join('/')}`
                              : ''}
                            {m.reasoning.defaultLevel ? ` (default: ${m.reasoning.defaultLevel})` : ''}
                          </p>
                          {m.notes && (
                            <p className="font-ui text-[10px] text-dim">{m.notes}</p>
                          )}
                        </div>
                        <div className="flex shrink-0 gap-1.5">
                          <button
                            onClick={() => {
                              if (!lib) return
                              // pin cap: 5 (blueprint) — unpin one first
                              if (!m.pinned && pinnedCount >= 5) return
                              const next = lib.models.map((x) =>
                                x.id === m.id ? { ...x, pinned: !x.pinned } : x
                              )
                              void update({ modelLibrary: { ...lib, models: next } })
                            }}
                            title={
                              !m.pinned && pinnedCount >= 5
                                ? 'Pins capped at 5 — unpin one first'
                                : m.pinned
                                  ? 'Unpin from the switcher popover'
                                  : 'Pin into the switcher popover'
                            }
                            className={`rounded-lg border px-2 py-1 font-ui text-[10px] transition-colors ${
                              m.pinned
                                ? 'border-[var(--accent-dim)] text-[var(--accent-bright)]'
                                : 'border-white/10 text-dim hover:border-[var(--accent-dim)] hover:text-body'
                            }`}
                          >
                            {m.pinned ? '★' : '☆'}
                          </button>
                          {!isActive && (
                            <button
                              onClick={() => {
                                if (!lib) return
                                void update({
                                  modelLibrary: { ...lib, activeModelId: m.id }
                                })
                              }}
                              className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
                            >
                              Set active
                            </button>
                          )}
                          <button
                            onClick={() => {
                              setLibFormEditing(m.id)
                              setLibForm({
                                connectionId: m.connectionId,
                                wireId: m.wireId,
                                label: m.label,
                                contextWindow: m.contextWindow > 0 ? String(m.contextWindow) : '',
                                defaultLevel: m.reasoning.defaultLevel ?? '',
                                pinned: m.pinned,
                                notes: m.notes ?? ''
                              })
                              setLibAddError('')
                            }}
                            className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
                          >
                            Edit
                          </button>
                          <button
                            onClick={() => {
                              if (!lib) return
                              const rest = lib.models.filter((x) => x.id !== m.id)
                              void update({
                                modelLibrary: {
                                  ...lib,
                                  models: rest,
                                  activeModelId: lib.activeModelId === m.id ? undefined : lib.activeModelId
                                }
                              })
                            }}
                            className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-red-400/40 hover:text-red-300"
                          >
                            Delete
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              ))}
            </div>
          )
        }
      },
      {
        id: 'conn-add',
        label: 'Add Connection',
        group: 'intelligence',
        hint: (
          <>
            Name + base URL + optional API key. Adding one auto-probes it and
            fills the Model Library with whatever it serves.
          </>
        ),
        keywords: 'add connection endpoint base url api key new openai compatible',
        render: () => {
          if (!connForm) {
            return (
              <button
                onClick={() => {
                  setConnFormEditing(null)
                  setConnForm({ name: '', baseUrl: '', apiKey: '' })
                  setConnAddError('')
                }}
                className="rounded-lg border border-[var(--accent-dim)] px-3 py-2 font-ui text-[10px] font-bold uppercase tracking-widest text-[var(--accent-bright)] transition-colors hover:bg-white/5"
              >
                + Add Connection
              </button>
            )
          }
          const submit = (): void => {
            const name = connForm.name.trim()
            const baseUrl = connForm.baseUrl.trim().replace(/\/+$/, '')
            if (!name) return setConnAddError('Give the connection a name.')
            if (!/^https?:\/\//i.test(baseUrl))
              return setConnAddError('Base URL must start with http:// or https://')
            setConnAddError('')
            const lib: ModelLibrary = settings.modelLibrary ?? {
              seeded: true,
              connections: [],
              models: []
            }
            const key = connForm.apiKey.trim()
            if (connFormEditing) {
              const next = lib.connections.map((c) =>
                c.id === connFormEditing
                  ? { ...c, name, baseUrl, apiKey: key || c.apiKey || '' }
                  : c
              )
              void update({ modelLibrary: { ...lib, connections: next } })
            } else {
              const slug = name
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, '-')
                .replace(/^-+|-+$/g, '')
              const conn: ModelConnection = {
                id: slug || 'conn',
                name,
                baseUrl,
                apiKey: key,
                dialect: 'openai-compat'
              }
              void update({ modelLibrary: { ...lib, connections: [...lib.connections, conn] } })
              // ruling 3: first connect auto-probes
              probeAndSeed(conn)
            }
            setConnForm(null)
            setConnFormEditing(null)
          }
          const inputCls =
            'w-full rounded-lg border border-white/10 bg-black/20 px-3 py-2 font-mono text-xs text-body outline-none focus:border-[var(--accent-dim)]'
          const field = (label: string, el: React.JSX.Element): React.JSX.Element => (
            <label className="flex flex-col gap-1">
              <span className="font-ui text-[10px] font-bold uppercase tracking-widest text-dim">
                {label}
              </span>
              {el}
            </label>
          )
          return (
            <div className="flex w-full flex-col gap-3 pt-1">
              <div className="flex gap-3">
                {field(
                  'Name',
                  <input
                    className={inputCls}
                    placeholder="Basalt"
                    value={connForm.name}
                    onChange={(e) => setConnForm({ ...connForm, name: e.target.value })}
                  />
                )}
                {field(
                  'Base URL',
                  <input
                    className={inputCls}
                    placeholder="http://127.0.0.1:8080"
                    value={connForm.baseUrl}
                    onChange={(e) => setConnForm({ ...connForm, baseUrl: e.target.value })}
                  />
                )}
                {field(
                  'API Key',
                  <input
                    className={inputCls}
                    type="password"
                    placeholder={connFormEditing ? 'leave blank to keep current key' : 'optional'}
                    value={connForm.apiKey}
                    onChange={(e) => setConnForm({ ...connForm, apiKey: e.target.value })}
                  />
                )}
              </div>
              {connAddError && <p className="font-ui text-[11px] text-red-300">{connAddError}</p>}
              <div className="flex gap-2">
                <button
                  onClick={submit}
                  className="rounded-lg border border-[var(--accent-dim)] px-3 py-2 font-ui text-[10px] font-bold uppercase tracking-widest text-[var(--accent-bright)] transition-colors hover:bg-white/5"
                >
                  {connFormEditing ? 'Save Connection' : 'Add Connection'}
                </button>
                <button
                  onClick={() => {
                    setConnForm(null)
                    setConnFormEditing(null)
                    setConnAddError('')
                  }}
                  className="rounded-lg border border-white/10 px-3 py-2 font-ui text-[10px] text-dim transition-colors hover:text-body"
                >
                  Cancel
                </button>
              </div>
            </div>
          )
        }
      },
      {
        id: 'lib-add',
        label: 'Add Model',
        group: 'intelligence',
        hint: (
          <>
            Manual entry for stubborn endpoints — pick the connection, type the
            wire id, and override the context window when the probe missed it.
          </>
        ),
        keywords: 'add model manual library wire id context window label pin notes reasoning',
        render: () => {
          if (!libForm) {
            return (
              <button
                onClick={() => {
                  const conns = settings.modelLibrary?.connections ?? []
                  setLibFormEditing(null)
                  setLibForm({
                    connectionId: libFormEditing ?? conns[0]?.id ?? '',
                    wireId: '',
                    label: '',
                    contextWindow: '',
                    defaultLevel: '',
                    pinned: false,
                    notes: ''
                  })
                  setLibAddError('')
                }}
                className="rounded-lg border border-[var(--accent-dim)] px-3 py-2 font-ui text-[10px] font-bold uppercase tracking-widest text-[var(--accent-bright)] transition-colors hover:bg-white/5"
              >
                + Add Model
              </button>
            )
          }
          const submit = (): void => {
            const wireId = libForm.wireId.trim()
            const lib = settings.modelLibrary
            if (!lib) return setLibAddError('No library yet — add a connection first.')
            if (!libForm.connectionId)
              return setLibAddError('Pick the connection this model lives on.')
            if (!wireId)
              return setLibAddError('Wire ID is the model name on the endpoint — required.')
            if (
              !libFormEditing &&
              lib.models.some((m) => m.connectionId === libForm.connectionId && m.wireId === wireId)
            )
              return setLibAddError('A model with that wire id already exists on this connection.')
            let contextWindow = 0
            const cwRaw = libForm.contextWindow.trim()
            if (cwRaw) {
              contextWindow = parseInt(cwRaw, 10)
              if (!Number.isFinite(contextWindow) || contextWindow <= 0)
                return setLibAddError(
                  'Context window must be a positive number of tokens (or blank = unknown).'
                )
            }
            setLibAddError('')
            const defaultLevel = libForm.defaultLevel === '' ? undefined : libForm.defaultLevel
            if (libFormEditing) {
              const next = lib.models.map((m) =>
                m.id === libFormEditing
                  ? {
                      ...m,
                      wireId,
                      label: libForm.label.trim() || wireId,
                      contextWindow,
                      pinned: libForm.pinned,
                      notes: libForm.notes.trim() || undefined,
                      reasoning: {
                        ...m.reasoning,
                        levels:
                          defaultLevel && !m.reasoning.levels.includes(defaultLevel)
                            ? [...m.reasoning.levels, defaultLevel]
                            : m.reasoning.levels,
                        defaultLevel
                      }
                    }
                  : m
              )
              void update({ modelLibrary: { ...lib, models: next } })
            } else {
              const model: LibraryModel = {
                id: `${libForm.connectionId}:${wireId}`,
                connectionId: libForm.connectionId,
                wireId,
                label: libForm.label.trim() || wireId,
                contextWindow,
                reasoning: {
                  supported: defaultLevel !== undefined,
                  levels: defaultLevel ? [defaultLevel] : [],
                  defaultLevel
                },
                pinned: libForm.pinned,
                notes: libForm.notes.trim() || undefined
              }
              void update({ modelLibrary: { ...lib, models: [...lib.models, model] } })
            }
            setLibForm(null)
            setLibFormEditing(null)
          }
          const inputCls =
            'w-full rounded-lg border border-white/10 bg-black/20 px-3 py-2 font-mono text-xs text-body outline-none focus:border-[var(--accent-dim)]'
          const field = (label: string, el: React.JSX.Element): React.JSX.Element => (
            <label className="flex flex-col gap-1">
              <span className="font-ui text-[10px] font-bold uppercase tracking-widest text-dim">
                {label}
              </span>
              {el}
            </label>
          )
          const conns = settings.modelLibrary?.connections ?? []
          return (
            <div className="flex w-full flex-col gap-3 pt-1">
              <div className="flex gap-3">
                {field(
                  'Connection',
                  <select
                    className={inputCls}
                    value={libForm.connectionId}
                    disabled={libFormEditing !== null}
                    onChange={(e) => setLibForm({ ...libForm, connectionId: e.target.value })}
                  >
                    {conns.length === 0 && <option value="">— no connections —</option>}
                    {conns.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                )}
                {field(
                  'Wire ID',
                  <input
                    className={inputCls}
                    placeholder="qwen4-35b-a3b"
                    value={libForm.wireId}
                    onChange={(e) => setLibForm({ ...libForm, wireId: e.target.value })}
                  />
                )}
                {field(
                  'Label',
                  <input
                    className={inputCls}
                    placeholder="Basalt Qwen4 35B NVFP4"
                    value={libForm.label}
                    onChange={(e) => setLibForm({ ...libForm, label: e.target.value })}
                  />
                )}
                {field(
                  'Context Window',
                  <input
                    className={inputCls}
                    placeholder="262144 (blank = unknown)"
                    value={libForm.contextWindow}
                    onChange={(e) => setLibForm({ ...libForm, contextWindow: e.target.value })}
                  />
                )}
              </div>
              <div className="flex items-end gap-3">
                {field(
                  'Default Reasoning',
                  <select
                    className={inputCls}
                    value={libForm.defaultLevel}
                    onChange={(e) =>
                      setLibForm({ ...libForm, defaultLevel: e.target.value as ReasoningLevel | '' })
                    }
                  >
                    <option value="">—</option>
                    <option value="low">low</option>
                    <option value="medium">medium</option>
                    <option value="high">high</option>
                    <option value="xhigh">xhigh</option>
                  </select>
                )}
                {field(
                  'Pin',
                  <button
                    onClick={() => setLibForm({ ...libForm, pinned: !libForm.pinned })}
                    className={`rounded-lg border px-3 py-2 font-ui text-xs transition-colors ${
                      libForm.pinned
                        ? 'border-[var(--accent-dim)] text-[var(--accent-bright)]'
                        : 'border-white/10 text-dim'
                    }`}
                  >
                    {libForm.pinned ? '★ pinned' : '☆ unpinned'}
                  </button>
                )}
                <div className="min-w-0 flex-1">
                  {field(
                    'Notes',
                    <input
                      className={inputCls}
                      placeholder="optional — what this brain is for"
                      value={libForm.notes}
                      onChange={(e) => setLibForm({ ...libForm, notes: e.target.value })}
                    />
                  )}
                </div>
              </div>
              {libAddError && <p className="font-ui text-[11px] text-red-300">{libAddError}</p>}
              <div className="flex gap-2">
                <button
                  onClick={submit}
                  className="rounded-lg border border-[var(--accent-dim)] px-3 py-2 font-ui text-[10px] font-bold uppercase tracking-widest text-[var(--accent-bright)] transition-colors hover:bg-white/5"
                >
                  {libFormEditing ? 'Save Model' : 'Add Model'}
                </button>
                <button
                  onClick={() => {
                    setLibForm(null)
                    setLibFormEditing(null)
                    setLibAddError('')
                  }}
                  className="rounded-lg border border-white/10 px-3 py-2 font-ui text-[10px] text-dim transition-colors hover:text-body"
                >
                  Cancel
                </button>
              </div>
            </div>
          )
        }
      },
      {
        id: 'voice-replies',
        label: 'Voice Replies',
        group: 'voice',
        hint: 'Speak responses aloud',
        keywords: 'voice speak tts replies speech talk audio',
        render: () =>
          toggle(settings.voice.voiceReplies, (v) =>
            void update({ voice: { ...settings.voice, voiceReplies: v } })
          )
      },
      {
        id: 'hands-free',
        label: 'Hands-Free ("Sasha…")',
        group: 'voice',
        hint: 'Always-on wake word listening',
        keywords: 'voice wake word cronus hands free always listening mic',
        render: () =>
          toggle(settings.voice.handsFree, (v) => void useVoiceStore.getState().setHandsFree(v))
      },
      {
        id: 'voice-language',
        label: 'Conversation Language',
        group: 'voice',
        hint: 'Sets both speech input and replies',
        keywords: 'voice language english hindi हिंदी conversation speech stt reply unified',
        render: () => (
          <select
            value={lang}
            onChange={(e) => selectLanguage(e.target.value as VoiceLanguageId)}
            className="w-64 rounded-lg border border-white/10 bg-black/30 px-3 py-2 font-ui text-sm text-body focus:border-[var(--accent)] focus:outline-none"
          >
            {VOICE_LANGUAGES.map((l) => (
              <option key={l.id} value={l.id}>
                {l.label}
              </option>
            ))}
          </select>
        )
      },
      {
        id: 'stt-provider',
        label: 'Speech-to-Text Engine',
        group: 'voice',
        keywords:
          'speech to text stt transcription mic whisper source voice input dictation custom engine local server',
        render: () => {
          // custom-only (Alan's ruling 2026-12-27): no built-in cloud
          // providers — the dropdown IS the custom engine list
          const engines = settings.voice.customSttEngines
          return (
            <select
              value={settings.voice.customSttEngineId}
              onChange={(e) =>
                void update({
                  voice: {
                    ...settings.voice,
                    sttProvider: 'custom',
                    customSttEngineId: e.target.value
                  }
                })
              }
              className="w-64 rounded-lg border border-white/10 bg-black/30 px-3 py-2 font-ui text-sm text-body focus:border-[var(--accent)] focus:outline-none"
            >
              {engines.length === 0 && <option value="">No engines — add one below</option>}
              {engines.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                </option>
              ))}
            </select>
          )
        }
      },
      {
        id: 'stt-custom-list',
        label: 'Custom STT Engines',
        group: 'voice',
        hint: (
          <>
            Engines you added yourself. <b>raw</b> posts the audio to {'{url}'}/transcribe (house
            contract, same as Cohere Nano); <b>openai</b> uses multipart {'{url}'}/audio/transcriptions.
          </>
        ),
        keywords: 'custom stt engine speech to text whisper url test voice transcribe cohere nano',
        render: () => {
          const engines = settings.voice.customSttEngines
          if (engines.length === 0) {
            return <span className="font-ui text-[11px] text-dim">none yet — add one below</span>
          }
          return (
            <div className="flex flex-col gap-2 pt-1">
              {engines.map((e) => {
                const test = sttTests[e.id]
                return (
                  <div key={e.id} className="flex items-center gap-2">
                    <span className="font-ui text-xs font-semibold text-body">{e.name}</span>
                    <span className="max-w-52 truncate font-mono text-[10px] text-dim">
                      {e.baseUrl} · {e.format}
                    </span>
                    {test && (
                      <span
                        className={
                          test.ok
                            ? 'font-ui text-[10px] text-emerald-300'
                            : 'font-ui text-[10px] text-red-300'
                        }
                      >
                        {test.detail}
                      </span>
                    )}
                    <button
                      onClick={() => {
                        setSttTests((prev) => ({
                          ...prev,
                          [e.id]: { ok: false, detail: 'testing…' }
                        }))
                        void window.cronus.voice
                          .testStt(e.baseUrl)
                          .then((r) =>
                            setSttTests((prev) => ({
                              ...prev,
                              [e.id]: { ok: r.ok, detail: r.detail }
                            }))
                          )
                      }}
                      className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
                    >
                      Test
                    </button>
                    <button
                      onClick={() => {
                        setSttForm({ name: e.name, url: e.baseUrl, format: e.format })
                        setSttFormEditing(e.id)
                        setSttAddError('')
                      }}
                      className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
                    >
                      Edit
                    </button>
                    <button
                      onClick={() => {
                        const remaining = settings.voice.customSttEngines.filter((x) => x.id !== e.id)
                        void update({
                          voice: {
                            ...settings.voice,
                            customSttEngines: remaining,
                            customSttEngineId:
                              settings.voice.customSttEngineId === e.id
                                ? (remaining[0]?.id ?? '')
                                : settings.voice.customSttEngineId
                          }
                        })
                        setSttTests((prev) =>
                          Object.fromEntries(Object.entries(prev).filter(([k]) => k !== e.id))
                        )
                      }}
                      className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-red-400/40 hover:text-red-300"
                    >
                      Remove
                    </button>
                  </div>
                )
              })}
            </div>
          )
        }
      },
      {
        id: 'stt-custom-add',
        label: 'Add Custom STT Engine',
        group: 'voice',
        hint: (
          <>
            Name + base URL + wire format. Test probes {'{url}'}/health from the main process.
          </>
        ),
        keywords: 'custom stt engine add url format raw openai test voice speech to text',
        render: () => {
          if (!sttForm) {
            return (
              <button
                onClick={() => {
                  setSttFormEditing(null)
                  setSttForm({ name: '', url: '', format: 'raw' })
                  setSttAddError('')
                }}
                className="rounded-lg border border-[var(--accent-dim)] px-3 py-2 font-ui text-[10px] font-bold uppercase tracking-widest text-[var(--accent-bright)] transition-colors hover:bg-white/5"
              >
                + Add Engine
              </button>
            )
          }
          const submit = (): void => {
            const name = sttForm.name.trim()
            const url = sttForm.url.trim().replace(/\/+$/, '')
            if (!name) return setSttAddError('Give the engine a name.')
            if (!/^https?:\/\//i.test(url))
              return setSttAddError('Base URL must start with http:// or https://')
            setSttAddError('')
            const slug = name
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-')
              .replace(/^-+|-+$/g, '')
            const id = sttFormEditing ?? (slug || 'engine')
            const list = settings.voice.customSttEngines
            const next = sttFormEditing
              ? list.map((e) =>
                  e.id === sttFormEditing
                    ? { ...e, id, name, baseUrl: url, format: sttForm.format }
                    : e
                )
              : [...list, { id, name, baseUrl: url, format: sttForm.format }]
            void update({ voice: { ...settings.voice, customSttEngines: next } })
            setSttForm(null)
            setSttFormEditing(null)
          }
          const inputCls =
            'w-full rounded-lg border border-white/10 bg-black/20 px-3 py-2 font-mono text-xs text-body outline-none focus:border-[var(--accent-dim)]'
          const field = (label: string, el: React.JSX.Element): React.JSX.Element => (
            <label className="flex flex-col gap-1">
              <span className="font-ui text-[10px] font-bold uppercase tracking-widest text-dim">
                {label}
              </span>
              {el}
            </label>
          )
          return (
            <div className="flex w-full flex-col gap-3 pt-1">
              <div className="flex gap-3">
                {field(
                  'Name',
                  <input
                    className={inputCls}
                    placeholder="NAS Whisper"
                    value={sttForm.name}
                    onChange={(e) => setSttForm({ ...sttForm, name: e.target.value })}
                  />
                )}
                {field(
                  'Base URL',
                  <input
                    className={inputCls}
                    placeholder="http://127.0.0.1:8902"
                    value={sttForm.url}
                    onChange={(e) => setSttForm({ ...sttForm, url: e.target.value })}
                  />
                )}
                {field(
                  'Format',
                  <select
                    className={inputCls}
                    value={sttForm.format}
                    onChange={(e) =>
                      setSttForm({ ...sttForm, format: e.target.value as 'raw' | 'openai' })
                    }
                  >
                    <option value="raw">raw — POST /transcribe</option>
                    <option value="openai">openai — multipart /audio/transcriptions</option>
                  </select>
                )}
              </div>
              {sttAddError && <p className="font-ui text-[11px] text-red-300">{sttAddError}</p>}
              <div className="flex gap-2">
                <button
                  onClick={submit}
                  className="rounded-lg border border-[var(--accent-dim)] px-3 py-2 font-ui text-[10px] font-bold uppercase tracking-widest text-[var(--accent-bright)] transition-colors hover:bg-white/5"
                >
                  {sttFormEditing ? 'Save Engine' : 'Add Engine'}
                </button>
                <button
                  onClick={() => {
                    setSttForm(null)
                    setSttFormEditing(null)
                    setSttAddError('')
                  }}
                  className="rounded-lg border border-white/10 px-3 py-2 font-ui text-[10px] text-dim transition-colors hover:text-body"
                >
                  Cancel
                </button>
              </div>
            </div>
          )
        }
      },
      {
        id: 'tts-provider',
        label: 'Voice Engine',
        group: 'voice',
        keywords:
          'voice tts engine windows sapi cosyvoice sasha kokoro pocket custom speech synthesis mouth',
        render: () => {
          // custom-engines ruling (same as STT): built-ins + the custom engine
          // list; picking a custom engine switches ttsProvider to 'custom'
          const engines = settings.voice.customTtsEngines
          const selected =
            settings.voice.ttsProvider === 'custom'
              ? `custom:${settings.voice.customTtsEngineId}`
              : settings.voice.ttsProvider
          return (
            <select
              value={selected}
              onChange={(e) => {
                const v = e.target.value
                if (v.startsWith('custom:')) {
                  void update({
                    voice: {
                      ...settings.voice,
                      ttsProvider: 'custom',
                      customTtsEngineId: v.slice('custom:'.length)
                    }
                  })
                } else {
                  void update({
                    voice: { ...settings.voice, ttsProvider: v as TtsProviderId }
                  })
                }
              }}
              className="w-64 rounded-lg border border-white/10 bg-black/30 px-3 py-2 font-ui text-sm text-body focus:border-[var(--accent)] focus:outline-none"
            >
              <option value="windows">Windows — built-in (offline)</option>
              <option value="cosyvoice">CosyVoice — Sasha (local GPU, :8001)</option>
              {engines.length > 0 && <option disabled>──────────</option>}
              {engines.map((e) => (
                <option key={e.id} value={`custom:${e.id}`}>
                  {e.name}
                </option>
              ))}
            </select>
          )
        }
      },
      {
        id: 'tts-custom-list',
        label: 'Custom Voice Engines',
        group: 'voice',
        hint: (
          <>
            Engines you added yourself. <b>kokoro</b> posts {'{url}'}/v1/audio/speech (JSON → base64
            wav); <b>openai</b> same route, raw wav back; <b>pocket</b> posts multipart {'{url}'}/tts
            (text + voice file/preset — Kyutai Pocket TTS style).
          </>
        ),
        keywords:
          'custom tts voice engine kokoro pocket openai url test speech synthesis mouth vera',
        render: () => {
          const engines = settings.voice.customTtsEngines
          if (engines.length === 0) {
            return <span className="font-ui text-[11px] text-dim">none yet — add one below</span>
          }
          return (
            <div className="flex flex-col gap-2 pt-1">
              {engines.map((e) => {
                const test = ttsTests[e.id]
                return (
                  <div key={e.id} className="flex items-center gap-2">
                    <span className="font-ui text-xs font-semibold text-body">{e.name}</span>
                    <span className="max-w-52 truncate font-mono text-[10px] text-dim">
                      {e.baseUrl} · {e.format}
                      {e.voiceId ? ` · ${e.voiceId}` : ''}
                    </span>
                    {test && (
                      <span
                        className={
                          test.ok
                            ? 'font-ui text-[10px] text-emerald-300'
                            : 'font-ui text-[10px] text-red-300'
                        }
                      >
                        {test.detail}
                      </span>
                    )}
                    <button
                      onClick={() => {
                        setTtsTests((prev) => ({
                          ...prev,
                          [e.id]: { ok: false, detail: 'testing…' }
                        }))
                        void window.cronus.voice
                          .testStt(e.baseUrl)
                          .then((r) =>
                            setTtsTests((prev) => ({
                              ...prev,
                              [e.id]: { ok: r.ok, detail: r.detail }
                            }))
                          )
                      }}
                      className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
                    >
                      Test
                    </button>
                    <button
                      onClick={() => {
                        setTtsForm({ name: e.name, url: e.baseUrl, voice: e.voiceId, format: e.format })
                        setTtsFormEditing(e.id)
                        setTtsAddError('')
                        if (e.format === 'pocket') refreshPocketVoices(e.voiceId)
                      }}
                      className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
                    >
                      Edit
                    </button>
                    <button
                      onClick={() => {
                        const remaining = settings.voice.customTtsEngines.filter((x) => x.id !== e.id)
                        void update({
                          voice: {
                            ...settings.voice,
                            customTtsEngines: remaining,
                            customTtsEngineId:
                              settings.voice.customTtsEngineId === e.id
                                ? (remaining[0]?.id ?? '')
                                : settings.voice.customTtsEngineId
                          }
                        })
                        setTtsTests((prev) =>
                          Object.fromEntries(Object.entries(prev).filter(([k]) => k !== e.id))
                        )
                      }}
                      className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-red-400/40 hover:text-red-300"
                    >
                      Remove
                    </button>
                  </div>
                )
              })}
            </div>
          )
        }
      },
      {
        id: 'tts-custom-add',
        label: 'Add Custom Voice Engine',
        group: 'voice',
        hint: (
          <>
            Name + base URL + voice + wire format. Test probes {'{url}'}/health from the main
            process.
          </>
        ),
        keywords: 'custom tts voice engine add url format kokoro openai pocket test speech synthesize',
        render: () => {
          if (!ttsForm) {
            return (
              <button
                onClick={() => {
                  setTtsFormEditing(null)
                  setTtsForm({ name: '', url: '', voice: '', format: 'kokoro' })
                  setTtsAddError('')
                  refreshPocketVoices()
                }}
                className="rounded-lg border border-[var(--accent-dim)] px-3 py-2 font-ui text-[10px] font-bold uppercase tracking-widest text-[var(--accent-bright)] transition-colors hover:bg-white/5"
              >
                + Add Engine
              </button>
            )
          }
          const submit = (): void => {
            const name = ttsForm.name.trim()
            const url = ttsForm.url.trim().replace(/\/+$/, '')
            const voice = ttsForm.voice.trim()
            if (!name) return setTtsAddError('Give the engine a name.')
            if (!/^https?:\/\//i.test(url))
              return setTtsAddError('Base URL must start with http:// or https://')
            setTtsAddError('')
            const slug = name
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-')
              .replace(/^-+|-+$/g, '')
            const id = ttsFormEditing ?? (slug || 'engine')
            const list = settings.voice.customTtsEngines
            const next = ttsFormEditing
              ? list.map((e) =>
                  e.id === ttsFormEditing
                    ? { ...e, id, name, baseUrl: url, voiceId: voice, format: ttsForm.format }
                    : e
                )
              : [...list, { id, name, baseUrl: url, voiceId: voice, format: ttsForm.format }]
            void update({ voice: { ...settings.voice, customTtsEngines: next } })
            setTtsForm(null)
            setTtsFormEditing(null)
          }
          const inputCls =
            'w-full rounded-lg border border-white/10 bg-black/20 px-3 py-2 font-mono text-xs text-body outline-none focus:border-[var(--accent-dim)]'
          const field = (label: string, el: React.JSX.Element): React.JSX.Element => (
            <label className="flex flex-col gap-1">
              <span className="font-ui text-[10px] font-bold uppercase tracking-widest text-dim">
                {label}
              </span>
              {el}
            </label>
          )
          return (
            <div className="flex w-full flex-col gap-3 pt-1">
              <div className="flex gap-3">
                {field(
                  'Name',
                  <input
                    className={inputCls}
                    placeholder="Pocket TTS"
                    value={ttsForm.name}
                    onChange={(e) => setTtsForm({ ...ttsForm, name: e.target.value })}
                  />
                )}
                {field(
                  'Base URL',
                  <input
                    className={inputCls}
                    placeholder="http://127.0.0.1:8094"
                    value={ttsForm.url}
                    onChange={(e) => setTtsForm({ ...ttsForm, url: e.target.value })}
                  />
                )}
                {field(
                  'Voice',
                  <input
                    className={inputCls}
                    placeholder="af_heart · vera · C:\\voices\\oscar.safetensors"
                    value={ttsForm.voice}
                    onChange={(e) => setTtsForm({ ...ttsForm, voice: e.target.value })}
                  />
                )}
                {field(
                  'Format',
                  <select
                    className={inputCls}
                    value={ttsForm.format}
                    onChange={(e) => {
                      const fmt = e.target.value as 'kokoro' | 'openai' | 'pocket'
                      setTtsForm({ ...ttsForm, format: fmt })
                      if (fmt === 'pocket') refreshPocketVoices(ttsForm.voice)
                    }}
                  >
                    <option value="kokoro">kokoro — JSON /v1/audio/speech → base64</option>
                    <option value="openai">openai — JSON /v1/audio/speech → raw wav</option>
                    <option value="pocket">pocket — multipart /tts (voice file or preset)</option>
                  </select>
                )}
              </div>
              {ttsForm.format === 'pocket' && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-ui text-[10px] font-bold uppercase tracking-widest text-dim">
                    catalog
                  </span>
                  {pocketVoices.length === 0 && (
                    <span className="font-ui text-[10px] text-dim">no voices found in the folder</span>
                  )}
                  {pocketVoices.map((v) => {
                    const active = ttsForm.voice.trim() === v.path
                    return (
                      <button
                        key={v.path}
                        title={v.path}
                        onClick={() => setTtsForm({ ...ttsForm, voice: v.path })}
                        className={
                          active
                            ? 'rounded-lg border border-[var(--accent-dim)] bg-white/5 px-2 py-1 font-mono text-[10px] text-[var(--accent-bright)]'
                            : 'rounded-lg border border-white/10 px-2 py-1 font-mono text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body'
                        }
                      >
                        {v.name}
                      </button>
                    )
                  })}
                  <button
                    onClick={() => refreshPocketVoices(ttsForm.voice)}
                    title="Re-scan the voices folder"
                    className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
                  >
                    refresh
                  </button>
                </div>
              )}
              {ttsAddError && <p className="font-ui text-[11px] text-red-300">{ttsAddError}</p>}
              <div className="flex gap-2">
                <button
                  onClick={submit}
                  className="rounded-lg border border-[var(--accent-dim)] px-3 py-2 font-ui text-[10px] font-bold uppercase tracking-widest text-[var(--accent-bright)] transition-colors hover:bg-white/5"
                >
                  {ttsFormEditing ? 'Save Engine' : 'Add Engine'}
                </button>
                <button
                  onClick={() => {
                    setTtsForm(null)
                    setTtsFormEditing(null)
                    setTtsAddError('')
                  }}
                  className="rounded-lg border border-white/10 px-3 py-2 font-ui text-[10px] text-dim transition-colors hover:text-body"
                >
                  Cancel
                </button>
              </div>
            </div>
          )
        }
      },
      // ── CRN-12: the embedded browser (Alan: "a chrome setting here in the
      // workspace area. Sets home and gates?") — kill switch, home URL, domain gates
      {
        id: 'browser-enabled',
        label: 'Embedded Browser',
        group: 'workspace',
        hint: 'The panel behind the globe — engine, tabs & agent browsing. Off hides everything.',
        keywords: 'browser chrome web panel globe enabled kill switch crn-12 internet',
        render: () =>
          toggle(settings.browser.enabled, (v) =>
            void update({ browser: { ...settings.browser, enabled: v } })
          )
      },
      {
        id: 'browser-home',
        label: 'Browser Home',
        group: 'workspace',
        hint: 'Where the home button (⌂) and new tabs land — your search engine of choice',
        keywords: 'browser home page url start searxng brave duckduckgo mojeek search engine default',
        render: () =>
          textInput(settings.browser.home, (v) => {
            const url = v.trim()
            void update({ browser: { ...settings.browser, home: url || 'https://www.google.com' } })
          }, 'https://...')
      },
      {
        id: 'browser-gates',
        label: 'Blocked Sites',
        group: 'workspace',
        hint: 'Comma-separated domains — subdomains blocked too. The agent hits the same wall.',
        keywords: 'browser gate block domain deny sites filter security walls parental',
        render: () =>
          textInput(
            (settings.browser.blockList ?? []).join(', '),
            (v) =>
              void update({
                browser: {
                  ...settings.browser,
                  blockList: v
                    .split(',')
                    .map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
                    .filter(Boolean)
                }
              }),
            'bank.com, example.org'
          )
      },
      // CRN-24 ruling 4: the cache mechanic is noted IN WORDS — no toggle,
      // cannot be switched off. Ruling 7: silent by design — no UI ever opens
      // a chat's cache; this row only teaches the law.
      {
        id: 'chat-cache',
        label: 'Chat Cache',
        group: 'workspace',
        hint: 'Read-only note — the unfiled-chat cache territory. No toggle exists; it cannot be switched off.',
        keywords: 'cache unfiled chats territory 30 day ttl ephemeral scratch crn-24 thinking kit',
        render: () => (
          <p className="font-ui text-[11px] leading-snug text-dim">
            Every unfiled chat gets its own cache folder under the Cronus home
            (cache, then chats, keyed by chat id). An unfiled agent may draft,
            save work-in-progress, and show work there. The folder is deleted
            the moment the chat is deleted, and anything untouched for 30 days
            is swept at startup and daily while running. This is not a setting:
            there is no toggle — the cache cannot be switched off, and no panel
            ever opens it. Work that must survive a chat belongs in board-docs
            or memory; real folder reach means filing the chat into a project.
          </p>
        )
      },
      // CRN-4 SPINE 2 (rulings 5, 6, 9): the Agent Workspace, Notes Folder and
      // Autonomous Builder rows are dead — project folders carry the reach,
      // scoped approval rides the approval card, notes are project-based.
      {
        id: 'github',
        label: 'GitHub Account',
        group: 'workspace',
        hint: 'Commit, push & clone from the agent',
        keywords: 'github git connect account commit push pull clone token pat repository version control source',
        render: () =>
          ghIdentity ? (
            <div className="flex items-center gap-3">
              {ghIdentity.avatarUrl && (
                <img
                  src={ghIdentity.avatarUrl}
                  alt=""
                  className="h-8 w-8 rounded-full border border-white/10"
                />
              )}
              <div className="min-w-0">
                <p className="truncate font-ui text-sm text-body">
                  {ghIdentity.name || ghIdentity.login}
                </p>
                <p className="truncate font-mono text-[10px] text-[var(--accent-bright)]">
                  @{ghIdentity.login} · connected
                </p>
              </div>
              <button
                onClick={disconnectGithub}
                className="ml-auto shrink-0 rounded-lg border border-white/10 px-3 py-2 font-ui text-[10px] font-bold uppercase tracking-widest text-dim transition-colors hover:border-red-400/40 hover:text-red-300"
              >
                Disconnect
              </button>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              {/* SAVED-STATE TRUTH (Alan, 2026-12-28): when an account is stored
                  but the token can't be decrypted (key mismatch), the row used
                  to render "never connected" — a lie. Now it shows the saved
                  identity under the re-entry form so the user KNOWS it's there. */}
              {(settings.github.login || settings.github.token) && (
                <div className="flex max-w-[760px] items-start gap-3">
                  <p className="font-ui text-[10px] leading-relaxed text-[var(--accent-bright)]">
                    {settings.github.token
                      ? `Token stored for ${settings.github.name || settings.github.login} (@${settings.github.login}) — finish connecting to activate.`
                      : `Saved: ${settings.github.name || settings.github.login} (@${settings.github.login}) — token is stored but unreadable (encryption key mismatch). Re-enter it below to reconnect. Nothing was deleted.`}
                  </p>
                  {/* per-row actions (Alan, 2026-12-28): Edit = re-enter the credential;
                      Remove = wipe the saved account (disconnect clears token+identity,
                      and the empty-token patch drops the preserved locked blob too) */}
                  <div className="flex shrink-0 gap-2">
                    <button
                      onClick={() => document.getElementById('gh-pat-input')?.focus()}
                      className="rounded-lg border border-white/10 px-3 py-1.5 font-ui text-[10px] font-bold uppercase tracking-widest text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
                    >
                      Edit
                    </button>
                    <button
                      onClick={disconnectGithub}
                      className="rounded-lg border border-white/10 px-3 py-1.5 font-ui text-[10px] font-bold uppercase tracking-widest text-dim transition-colors hover:border-red-400/40 hover:text-red-300"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              )}
              <div className="flex items-center gap-2">
                <input
                  id="gh-pat-input"
                  type="password"
                  value={ghToken}
                  onChange={(e) => setGhToken(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && ghToken.trim() && !ghBusy) connectGithub()
                  }}
                  placeholder="ghp_… Personal Access Token"
                  className="w-64 rounded-lg border border-white/10 bg-black/30 px-3 py-2 font-mono text-xs text-body placeholder:text-dim focus:border-[var(--accent)] focus:outline-none"
                />
                <button
                  onClick={connectGithub}
                  disabled={ghBusy || !ghToken.trim()}
                  className="shrink-0 rounded-lg border border-[var(--accent-dim)] px-3 py-2 font-ui text-[10px] font-bold uppercase tracking-widest text-[var(--accent-bright)] transition-colors hover:bg-white/5 disabled:opacity-40"
                >
                  {ghBusy ? 'Connecting…' : 'Connect'}
                </button>
              </div>
              {ghError && <p className="font-ui text-[10px] text-red-300">{ghError}</p>}
              <button
                onClick={() =>
                  void window.cronus.commands.run(
                    'open-url',
                    'https://github.com/settings/tokens/new?scopes=repo&description=CRONUS'
                  )
                }
                className="self-start font-ui text-[10px] text-dim underline-offset-2 hover:text-body hover:underline"
              >
                Create a token (needs the “repo” scope) →
              </button>
            </div>
          )
      },
      // ── Tools: one toggle row per capability group ──
      ...TOOL_GROUPS.map((g) => ({
        id: `tool-group-${g.id}`,
        label: g.label,
        group: 'tools' as const,
        hint: g.desc,
        keywords: `tools capabilities groups ${g.id} ${g.label} enable disable off on ${Object.keys(
          TOOL_GROUP_MEMBERS
        )
          .filter((n) => TOOL_GROUP_MEMBERS[n] === g.id)
          .join(' ')}`,
        render: (): React.JSX.Element => {
          const enabled = settings.toolGroups?.[g.id] !== false
          return (
            <div className="flex items-center gap-3">
              <span className="font-mono text-sm text-[var(--accent-bright)]">{g.icon}</span>
              <span className="shrink-0 font-mono text-[10px] text-dim">
                {Object.values(TOOL_GROUP_MEMBERS).filter((m) => m === g.id).length} tools
              </span>
              {toggle(enabled, (v) =>
                void update({
                  toolGroups: { ...settings.toolGroups, [g.id]: v }
                })
              )}
            </div>
          )
        }
      })),
      {
        id: 'tool-telemetry',
        label: 'Usage Receipts',
        group: 'tools',
        hint: 'Token, speed, context & 5090 cost stats under each reply',
        keywords: 'telemetry receipt usage tokens cost speed tps context 5090 stats plugin tool',
        render: () => {
          const enabled = settings.showUsageReceipts !== false
          return (
            <div className="flex items-center gap-3">
              <span className="font-mono text-sm text-[var(--accent-bright)]">⌁</span>
              {toggle(enabled, (v) => void update({ showUsageReceipts: v }))}
            </div>
          )
        }
      },
      // ── CRN-5 Phone Portal: the door Alan walks through from his phone ──
      {
        id: 'portal',
        label: 'Phone Portal',
        group: 'tools',
        hint: (
          <>
            Token-gated web door to the main chat — open it from any device on
            your Tailscale network or LAN. Bind stays on 127.0.0.1 (this PC
            only) until you widen it yourself.
          </>
        ),
        keywords:
          'portal phone remote tailscale mobile token web chat away crn-5 http ws bind port rotate',
        render: () => {
          const p: PortalSettings = settings.portal ?? {
            enabled: false,
            bind: '127.0.0.1',
            port: 8877,
            token: ''
          }
          const setP = (patch: Partial<PortalSettings>): void => {
            void update({ portal: { ...p, ...patch } })
            setTimeout(refreshPortal, 350)
          }
          const copy = (text: string): void => {
            void navigator.clipboard.writeText(text)
          }
          return (
            <div className="flex flex-col gap-2.5">
              <div className="flex items-center gap-3">
                <span className="font-mono text-sm text-[var(--accent-bright)]">⇄</span>
                {toggle(p.enabled, (v) => setP({ enabled: v }))}
                {portalStatus?.running && (
                  <span className="font-mono text-[10px] text-dim">
                    ● up · {portalStatus.clients} client{portalStatus.clients === 1 ? '' : 's'}
                  </span>
                )}
              </div>
              {p.enabled && (
                <>
                  <div className="flex items-center gap-2">
                    <span className="w-14 font-ui text-[10px] uppercase tracking-widest text-dim">bind</span>
                    <input
                      type="text"
                      defaultValue={p.bind}
                      onBlur={(e) => setP({ bind: e.target.value.trim() || '127.0.0.1' })}
                      className="w-44 rounded-lg border border-white/10 bg-black/30 px-3 py-1.5 font-mono text-xs text-body focus:border-[var(--accent)] focus:outline-none"
                      placeholder="127.0.0.1"
                    />
                    <span className="w-10 font-ui text-[10px] uppercase tracking-widest text-dim">port</span>
                    <input
                      type="number"
                      defaultValue={p.port}
                      onBlur={(e) => setP({ port: Math.max(1, Math.min(65535, Number(e.target.value) || 8877)) })}
                      className="w-24 rounded-lg border border-white/10 bg-black/30 px-3 py-1.5 font-mono text-xs text-body focus:border-[var(--accent)] focus:outline-none"
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="w-14 font-ui text-[10px] uppercase tracking-widest text-dim">token</span>
                    <span className="max-w-56 truncate rounded-lg border border-white/10 bg-black/30 px-3 py-1.5 font-mono text-xs text-[var(--accent-bright)]">
                      {p.token || '— minted on first enable —'}
                    </span>
                    <button
                      onClick={() => p.token && copy(p.token)}
                      className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
                    >
                      Copy
                    </button>
                    <button
                      onClick={() => {
                        void window.cronus.portal.rotateToken().then(() => refreshPortal())
                      }}
                      className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
                    >
                      Rotate
                    </button>
                  </div>
                  {portalStatus?.url && (
                    <div className="flex items-center gap-2">
                      <span className="w-14 font-ui text-[10px] uppercase tracking-widest text-dim">url</span>
                      <span className="truncate font-mono text-xs text-dim">{portalStatus.url}</span>
                      <button
                        onClick={() => copy(portalStatus.url ?? '')}
                        className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
                      >
                        Copy
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )
        }
      },
      // ── Skills: one row per skill folder, plus the add-more affordance ──
      ...skills.map((s) => ({
        id: `skill-${s.id}`,
        label: s.name,
        group: 'skills' as const,
        hint: s.description || 'No activation trigger — add a `description:` front-matter line',
        keywords: `skills ${s.id} ${s.name} ${s.description}`,
        render: () => (
          <div className="flex items-center gap-2">
            <span className="font-mono text-[10px] text-[var(--accent-bright)]">❖</span>
            <span className="font-mono text-[10px] text-dim">{s.id}</span>
            <button
              onClick={() => void window.cronus.skills.reveal(s.path)}
              title="Show SKILL.md in Explorer"
              className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
            >
              Reveal
            </button>
          </div>
        )
      })),
      {
        id: 'skills-add',
        label: 'Add More Skills',
        group: 'skills',
        hint: 'Stored in %APPDATA%\\CRONUS\\SKILLS — one folder per skill, each with a SKILL.md. Open it, drop one in, and she sees it on her next turn — no restart.',
        keywords: 'skills add more create new skill folder teach lesson workflow rule save md',
        render: () => (
          <button
            onClick={() => void window.cronus.skills.revealFolder()}
            className="rounded-lg border border-[var(--accent-dim)] px-3 py-2 font-ui text-[10px] font-bold uppercase tracking-widest text-[var(--accent-bright)] transition-colors hover:bg-white/5"
          >
            Open Skills Folder
          </button>
        )
      },
      // ── MCP: CORE peers first (body parts — hands, future eyes) in their
      // own section under the MCP heading: Test + on/off flag only, no
      // Edit/Remove. Guests follow, each with the full button row.
      ...mcpPeers
        .filter((p) => p.core)
        .map((p) => ({
        id: `mcp-${p.id}`,
        label: p.name,
        group: 'mcp' as const,
        sub: 'CORE PEERS',
        hint:
          p.enabled === false
            ? 'disabled — tools hidden from the model (Enable to restore)'
            : p.status === 'offline'
              ? p.error || 'offline — press Test to retry'
              : p.status === 'connected'
                ? `connected · ${p.toolCount ?? 0} tools · ${p.transport}`
                : 'connecting…',
        keywords: `mcp core ${p.id} ${p.name} ${p.transport}`,
        render: () => (
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="font-mono text-[10px]"
              style={{
                color:
                  p.enabled === false
                    ? '#6b7280'
                    : p.status === 'connected'
                      ? 'var(--accent-bright)'
                      : p.status === 'offline'
                        ? '#f87171'
                        : '#facc15'
              }}
              title={p.enabled === false ? 'disabled' : p.status}
            >
              ● {p.id}
            </span>
            <span className="font-mono text-[10px] text-dim">{p.transport}</span>
            {p.enabled !== false && p.status === 'connected' && (
              <span className="font-mono text-[10px] text-dim">{p.toolCount ?? 0} tools</span>
            )}
            {p.enabled !== false && (
              <button
                onClick={() =>
                  void window.cronus.mcp.test(p.id).then((state) => {
                    setMcpPeers((prev) => prev.map((x) => (x.id === state.id ? state : x)))
                  })
                }
                title="Reconnect and count its tools"
                className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
              >
                Test
              </button>
            )}
            <button
              onClick={() =>
                void window.cronus.mcp.setEnabled(p.id, p.enabled === false).then(() => {
                  void window.cronus.mcp.list().then(setMcpPeers)
                })
              }
              title={p.enabled === false ? 'Expose this peer\'s tools to the model' : 'Hide this peer\'s tools from the model'}
              className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
            >
              {p.enabled === false ? 'Enable' : 'Disable'}
            </button>
          </div>
        )
      })),
      ...mcpPeers
        .filter((p) => !p.core)
        .map((p) => ({
        id: `mcp-${p.id}`,
        label: p.name,
        group: 'mcp' as const,
        sub: 'GUEST PEERS',
        hint:
          p.enabled === false
            ? 'disabled — tools hidden from the model (Enable to restore)'
            : p.status === 'offline'
              ? p.error || 'offline — press Test to retry'
              : p.status === 'connected'
                ? `connected · ${p.toolCount ?? 0} tools · ${p.transport}`
                : 'connecting…',
        keywords: `mcp guest ${p.id} ${p.name} ${p.transport}`,
        render: () => (
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="font-mono text-[10px]"
              style={{
                color:
                  p.enabled === false
                    ? '#6b7280'
                    : p.status === 'connected'
                      ? 'var(--accent-bright)'
                      : p.status === 'offline'
                        ? '#f87171'
                        : '#facc15'
              }}
              title={p.enabled === false ? 'disabled' : p.status}
            >
              ● {p.id}
            </span>
            <span className="font-mono text-[10px] text-dim">{p.transport}</span>
            {p.enabled !== false && p.status === 'connected' && (
              <span className="font-mono text-[10px] text-dim">{p.toolCount ?? 0} tools</span>
            )}
            {p.enabled !== false && (
              <button
                onClick={() =>
                  void window.cronus.mcp.test(p.id).then((state) => {
                    setMcpPeers((prev) => prev.map((x) => (x.id === state.id ? state : x)))
                  })
                }
                title="Reconnect and count its tools"
                className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
              >
                Test
              </button>
            )}
            <button
              onClick={() =>
                void window.cronus.mcp.setEnabled(p.id, p.enabled === false).then(() => {
                  void window.cronus.mcp.list().then(setMcpPeers)
                })
              }
              title={p.enabled === false ? 'Expose this peer\'s tools to the model' : 'Hide this peer\'s tools from the model'}
              className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
            >
              {p.enabled === false ? 'Enable' : 'Disable'}
            </button>
            <button
              onClick={() => {
                setMcpFormEditing(p.id)
                setMcpForm({
                  id: p.id,
                  name: p.name,
                  transport: p.transport,
                  command: p.command ?? '',
                  url: p.url ?? '',
                  cwd: p.cwd ?? ''
                })
              }}
              title="Edit this peer's settings — id, command, cwd, URL"
              className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
            >
              Edit
            </button>
            <button
              onClick={() => void window.cronus.mcp.remove(p.id).then(() => setMcpPeers((prev) => prev.filter((x) => x.id !== p.id)))}
              title="Remove this peer"
              className="rounded-lg border border-white/10 px-2 py-1 font-ui text-[10px] text-dim transition-colors hover:border-red-400/40 hover:text-red-300"
            >
              Remove
            </button>
          </div>
        )
      })),
      {
        id: 'mcp-add',
        label: 'Add MCP Peer',
        group: 'mcp',
        hint: (
          <>
            stdio peers are spawned as processes; http peers are lazy-connected.
            <br />
            Adding connects + counts tools immediately.
          </>
        ),
        keywords: 'mcp add peer connect test tools stdio http ue5 unreal',
        render: () => {
          if (!mcpForm) {
            return (
              <button
                onClick={() => {
                  setMcpFormEditing(null)
                  setMcpForm({ id: '', name: '', transport: 'stdio', command: '', url: '', cwd: '' })
                }}
                className="rounded-lg border border-[var(--accent-dim)] px-3 py-2 font-ui text-[10px] font-bold uppercase tracking-widest text-[var(--accent-bright)] transition-colors hover:bg-white/5"
              >
                + Add MCP Peer
              </button>
            )
          }
          const submit = (): void => {
            const id = mcpForm.id.trim() || mcpForm.name.trim().toLowerCase().replace(/\s+/g, '-')
            if (!id) return setMcpAddError('Give the peer an id or a name.')
          if (mcpFormEditing && id !== mcpFormEditing) {
            // Id changed on an existing peer — remove the old entry, then add fresh.
            void window.cronus.mcp
              .remove(mcpFormEditing)
              .then(() => setMcpPeers((prev) => prev.filter((x) => x.id !== mcpFormEditing)))
          }
            if (mcpForm.transport === 'stdio' && !mcpForm.command.trim())
              return setMcpAddError('stdio peers need a command line.')
            if (mcpForm.transport === 'http' && !mcpForm.url.trim())
              return setMcpAddError('http peers need a URL.')
            setMcpAddError('')
            void window.cronus.mcp
              .add({
                id,
                name: mcpForm.name.trim() || id,
                transport: mcpForm.transport,
                command: mcpForm.transport === 'stdio' ? mcpForm.command.trim() : undefined,
                url: mcpForm.transport === 'http' ? mcpForm.url.trim() : undefined,
                cwd: mcpForm.transport === 'stdio' && mcpForm.cwd.trim() ? mcpForm.cwd.trim() : undefined
              })
              .then((state) => {
                setMcpPeers((prev) => [...prev.filter((x) => x.id !== state.id), state])
                setMcpForm(null)
                setMcpFormEditing(null)
              })
              .catch((e) => setMcpAddError(String(e)))
          }
          const inputCls =
            'w-full rounded-lg border border-white/10 bg-black/20 px-3 py-2 font-mono text-xs text-body outline-none focus:border-[var(--accent-dim)]'
          // Full-width card (not the label|hints+control shell) — the form is
          // too wide for the shrink-0 right cell and would collapse there.
          const field = (label: string, el: React.JSX.Element): React.JSX.Element => (
            <label className="flex flex-col gap-1">
              <span className="font-ui text-[10px] font-bold uppercase tracking-widest text-dim">
                {label}
              </span>
              {el}
            </label>
          )
          return (
              <div className="flex w-full flex-col gap-3 pt-1">
                <div className="flex gap-3">
                  {field(
                    'Id',
                    <input
                      className={inputCls}
                      placeholder="my-tool"
                      value={mcpForm.id}
                      onChange={(e) => setMcpForm({ ...mcpForm, id: e.target.value })}
                    />
                  )}
                  {field(
                    'Display Name',
                    <input
                      className={inputCls}
                      placeholder="My MCP Tool"
                      value={mcpForm.name}
                      onChange={(e) => setMcpForm({ ...mcpForm, name: e.target.value })}
                    />
                  )}
                  {field(
                    'Transport',
                    <select
                      className={inputCls}
                      value={mcpForm.transport}
                      onChange={(e) =>
                        setMcpForm({ ...mcpForm, transport: e.target.value as 'stdio' | 'http' })
                      }
                    >
                      <option value="stdio">stdio (spawn)</option>
                      <option value="http">http (lazy)</option>
                    </select>
                  )}
                </div>
                {mcpForm.transport === 'stdio' ? (
                  <>
                    {field(
                      'Command Line',
                      <input
                        className={inputCls}
                        placeholder="C:\\tools\\my-mcp.exe --stdio"
                        value={mcpForm.command}
                        onChange={(e) => setMcpForm({ ...mcpForm, command: e.target.value })}
                      />
                    )}
                    {field(
                      'Working Directory (optional)',
                      <input
                        className={inputCls}
                        placeholder="C:\\tools\\my-mcp — needed when the exe resolves relative paths"
                        value={mcpForm.cwd}
                        onChange={(e) => setMcpForm({ ...mcpForm, cwd: e.target.value })}
                      />
                    )}
                  </>
                ) : (
                  field(
                    'Endpoint URL',
                    <input
                      className={inputCls}
                      placeholder="http://127.0.0.1:8000/mcp"
                      value={mcpForm.url}
                      onChange={(e) => setMcpForm({ ...mcpForm, url: e.target.value })}
                    />
                  )
                )}
                {mcpAddError && <span className="font-ui text-[10px] text-red-300">{mcpAddError}</span>}
                <div className="flex gap-2">
                  <button
                    onClick={submit}
                    className="rounded-lg border border-[var(--accent-dim)] px-3 py-2 font-ui text-[10px] font-bold uppercase tracking-widest text-[var(--accent-bright)] transition-colors hover:bg-white/5"
                  >
                    {mcpFormEditing ? 'Save & Reconnect' : 'Add & Test Connection'}
                  </button>
                  <button
                    onClick={() => {
                      setMcpForm(null)
                      setMcpFormEditing(null)
                      setMcpAddError('')
                    }}
                    className="rounded-lg border border-white/10 px-3 py-2 font-ui text-[10px] text-dim transition-colors hover:text-body"
                  >
                    Cancel
                </button>
              </div>
            </div>
          )
        }
      },
      {
        id: 'name',
        label: 'Your Name',
        group: 'personal',
        hint: 'How CRONUS addresses you',
        keywords: 'name user identity call me',
        render: () =>
          textInput(settings.userName, (v) => void update({ userName: v }), 'How CRONUS addresses you')
      },
      {
        id: 'greeting',
        label: 'Startup Greeting',
        group: 'personal',
        hint: 'What she says at boot after your name — empty uses the default line',
        keywords: 'greeting boot welcome startup hello online salutation',
        render: () =>
          textInput(
            settings.bootGreeting ?? '',
            (v) => void update({ bootGreeting: v }),
            "e.g. I'm online and ready."
          )
      },
      {
        id: 'theme',
        label: 'Theme',
        group: 'personal',
        hint: 'Accent color across the interface',
        keywords: 'theme appearance color blue red purple emerald white',
        render: () => (
          <div className="flex gap-2">
            {(Object.keys(THEMES) as ThemeId[]).map((id) => (
              <button
                key={id}
                title={THEMES[id].label}
                onClick={() => void update({ theme: id })}
                className="h-8 w-8 rounded-full border-2 transition-transform hover:scale-110"
                style={{
                  background: THEMES[id].tokens.accent,
                  borderColor:
                    settings.theme === id ? 'var(--text)' : 'transparent',
                  boxShadow: settings.theme === id ? `0 0 12px ${THEMES[id].tokens.glow}` : 'none'
                }}
              />
            ))}
          </div>
        )
      },
      {
        id: 'core-visual',
        label: 'Assistant Presence',
        group: 'personal',
        hint: 'A 3D anime avatar — or the classic AI core orb',
        keywords: 'avatar sasha tsunade anime girl character orb core visual 3d model presence play idle playful widgets',
        render: () => {
          const options = [
            ...AVATAR_IDS.map((id) => ({
              key: id,
              label: AVATARS[id]?.label ?? id,
              active: settings.coreVisual === 'avatar' && settings.avatarId === id,
              patch: { coreVisual: 'avatar', avatarId: id } as Partial<Settings>
            })),
            { key: 'orb', label: 'Core Orb', active: settings.coreVisual === 'orb', patch: { coreVisual: 'orb' } as Partial<Settings> }
          ]
          return (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap gap-2">
                {options.map((o) => (
                  <button
                    key={o.key}
                    onClick={() => void update(o.patch)}
                    className={`rounded-lg border px-4 py-2 font-ui text-xs font-bold uppercase tracking-widest transition-colors ${
                      o.active
                        ? 'border-[var(--accent-dim)] bg-white/5 text-[var(--accent-bright)]'
                        : 'border-white/10 text-dim hover:text-body'
                    }`}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
              {settings.coreVisual === 'avatar' && (
                <div
                  className="flex items-center justify-end gap-3"
                  title="Left alone for a while, she wanders over and plays with the HUD cards"
                >
                  <span className="font-ui text-xs text-dim">Plays with the HUD when idle</span>
                  {toggle(settings.avatarPlay, (v) => void update({ avatarPlay: v }))}
                </div>
              )}
            </div>
          )
        }
      },
      {
        id: 'sound',
        label: 'Interface Sounds',
        group: 'personal',
        hint: 'UI clicks, chimes & feedback',
        keywords: 'sound audio mute volume effects',
        render: () => (
          <button
            onClick={() => {
              const next = !settings.soundEnabled
              sound.enabled = next
              void update({ soundEnabled: next })
            }}
            className={`rounded-lg border px-4 py-2 font-ui text-xs font-bold uppercase tracking-widest transition-colors ${
              settings.soundEnabled
                ? 'border-[var(--accent-dim)] text-[var(--accent-bright)]'
                : 'border-white/10 text-dim'
            }`}
          >
            {settings.soundEnabled ? 'Enabled' : 'Muted'}
          </button>
        )
      },
      {
        id: 'media-player',
        label: 'Media Playback',
        group: 'personal',
        hint: 'Dedicated = own player window she can control (pause, volume, stop). Browser = opens in your default browser, no remote.',
        keywords: 'media music video youtube play browser default dedicated autoplay',
        render: () => (
          <select
            value={settings.mediaPlayer}
            onChange={(e) => void update({ mediaPlayer: e.target.value as 'dedicated' | 'default' })}
            className="w-64 rounded-lg border border-white/10 bg-black/30 px-3 py-2 font-ui text-sm text-body focus:border-[var(--accent)] focus:outline-none"
          >
            <option value="dedicated">Player window — she controls playback</option>
            <option value="default">Your browser — no playback controls</option>
          </select>
        )
      },
      // ── System prompt (LEARN-59 #59) — END of Personalization (Alan:
      // "think the prompt should be in personalization ... put it at the end").
      // Collapsed: first few words of the saved prompt (or 'Built-in default')
      // + Edit. Edit opens the large working window; Save closes.
      {
        id: 'system-prompt',
        label: 'System Prompt',
        group: 'personal',
        hint: 'The SYSTEM half — what she does: harness rules and behavior. Who she is lives on the Persona cards below. Edits save to your settings and apply on her next turn.',
        keywords: 'system prompt core rules edit editable override aiservice behavior instructions',
        // CRN-47 rework (Alan 2027-01-01): Edit only — no prompt text on the
        // card. The snippet belonged to the old one-prompt world.
        render: () => (
          <div className="flex min-w-0 items-center gap-2">
            <button
              onClick={openPromptEditor}
              className="shrink-0 rounded-lg border border-white/10 px-4 py-2 font-ui text-xs font-bold uppercase tracking-widest text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-[var(--accent-bright)]"
            >
              Edit
            </button>
          </div>
        )
      },
      // ── CRN-47 UI rework (Alan 2027-01-01): the WHO half, one card PER
      // persona — Enable + Edit on each. Enabling one disables the last;
      // Edit opens the large working window. The persona shapes how she acts,
      // never what she does.
      ...PERSONA_ORDER.map((p) => ({
        id: `persona-${p}`,
        label: p.charAt(0).toUpperCase() + p.slice(1),
        group: 'personal' as const,
        hint: PERSONA_BLURBS[p] ?? '',
        keywords: `persona character ${p} enable identity who speaks edit`,
        render: () => {
          const on = settings.activePersona === p
          return (
            <div className="flex min-w-0 items-center gap-2">
              {toggle(on, (v) => void update({ activePersona: v ? p : '' }))}
              <button
                onClick={() => openPersonaEditor(p)}
                className="rounded-lg border border-white/10 px-4 py-2 font-ui text-xs font-bold uppercase tracking-widest text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-[var(--accent-bright)]"
              >
                Edit
              </button>
            </div>
          )
        },
      })),
      // ── HUD Cards (CRN-3) ─ one row per catalog card, in RAIL order (the
      // saved hudOrder, same list the rail renders). The catalog
      // (features/hud/cards.ts) is the single source: a future card gets its
      // switch here for free, the rail picks it up in HudLayer.
      ...railOrder(settings.hudOrder).map((id) => {
        const card = CARD_CATALOG.find((c) => c.id === id)!
        return {
          id: `hud-${card.id}`,
          label: card.label,
          group: 'hud' as const,
          hint:
            card.id === 'weather'
              ? 'Live conditions for your city. Until you set one, it geolocates by IP.'
              : card.id === 'gpu'
                ? 'iGPU toggles the motherboard-graphics row on the card — Windows lists the Intel chip but reports no live load or temp.'
                : card.id === 'tokens'
                  ? 'Session speed, TTFT, token totals and the context gauge with the compaction line. In-memory — clears on restart.'
                  : undefined,
          keywords: `hud card ${card.id} telemetry rail widget show hide toggle reorder drag order igpu motherboard intel`,
          // the GPU row carries a second control (Alan, 2026-12-29): the iGPU
          // button sits in the row itself, between the label and the card toggle
          render: () =>
            card.id === 'gpu' ? (
              <div className="flex items-center gap-2">
                <button
                  onClick={() =>
                    void update({ hudShowIntegratedGpu: settings.hudShowIntegratedGpu === false })
                  }
                  title={
                    settings.hudShowIntegratedGpu !== false
                      ? 'Hide the motherboard-graphics row on the GPU card'
                      : 'Show the motherboard-graphics row on the GPU card'
                  }
                  className={`rounded-lg border px-4 py-2 font-ui text-xs font-bold uppercase tracking-widest transition-colors ${
                    settings.hudShowIntegratedGpu !== false
                      ? 'border-[var(--accent-dim)] text-[var(--accent-bright)]'
                      : 'border-white/10 text-dim'
                  }`}
                >
                  iGPU {settings.hudShowIntegratedGpu !== false ? 'on' : 'off'}
                </button>
                {toggle(cardEnabled(settings.hudCards, card.id), (v) =>
                  void update({ hudCards: { ...settings.hudCards, [card.id]: v } })
                )}
              </div>
            ) : card.id === 'weather' ? (
              // Alan, 2026-12-29: label + hint left, ENABLED flush right on
              // line one (aligned with every other card's toggle); the city
              // controls get their own full-width line below. renderRow
              // renders this row bare inside the card silhouette so it owns
              // its layout. stopPropagation on pointerdown keeps the Reorder
              // drag from hijacking the input/buttons.
              <div
                className="flex flex-col gap-2.5"
                onPointerDown={(e) => e.stopPropagation()}
              >
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <span className="font-ui text-sm font-semibold text-body">{card.label}</span>
                    <p className="mt-0.5 font-ui text-[11px] leading-tight text-dim">
                      Live conditions for your city. Until you set one, it geolocates by IP.
                    </p>
                  </div>
                  <div className="shrink-0">
                    {toggle(cardEnabled(settings.hudCards, card.id), (v) =>
                      void update({ hudCards: { ...settings.hudCards, [card.id]: v } })
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    value={cityQuery}
                    onChange={(e) => setCityQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') applyCity()
                    }}
                    placeholder={settings.location.label || 'City name (e.g. Detroit)'}
                    className="w-64 rounded-lg border border-white/10 bg-black/30 px-3 py-2 font-ui text-xs text-body placeholder:text-dim focus:border-[var(--accent)] focus:outline-none"
                  />
                  <button
                    onClick={applyCity}
                    disabled={geocodeBusy || cityQuery.trim().length === 0}
                    className="rounded-lg border border-white/10 px-3 py-2 font-ui text-xs font-bold uppercase tracking-widest text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body disabled:opacity-50"
                  >
                    {geocodeBusy ? 'Looking…' : 'Set'}
                  </button>
                  {(['C', 'F'] as const).map((u) => (
                    <button
                      key={u}
                      onClick={() => void update({ tempUnit: u })}
                      className={`rounded-lg border px-3 py-1 font-ui text-xs font-bold uppercase tracking-widest transition-colors ${
                        (settings.tempUnit ?? 'C') === u
                          ? 'border-[var(--accent-dim)] text-[var(--accent-bright)]'
                          : 'border-white/10 text-dim'
                      }`}
                    >
                      {u === 'C' ? '°C' : '°F'}
                    </button>
                  ))}
                </div>
                {geocodeError && (
                  <p className="font-ui text-[10px] text-red-300">{geocodeError}</p>
                )}
              </div>
            ) : (
              toggle(cardEnabled(settings.hudCards, card.id), (v) =>
                void update({ hudCards: { ...settings.hudCards, [card.id]: v } })
              )
            )
        }
      }),
      // CRN-31: the floating hardware panel — NOT a rail card (ruling
      // 2026-12-31) and NOT part of the HUD drag list (ruling 2026-12-31,
      // director): it rides the TOP of the HUD Cards section as a static
      // row, enable/disable only. Position is wherever the panel is dragged;
      // that persists on its own.
      {
        id: 'hud-telemetry',
        label: 'Floating Hardware Monitor',
        group: 'hud' as const,
        hint: 'Powered by Libre Hardware Monitor — four live graphs plus CPU, GPU, drives and network at a glance. Retires the Task Manager window. The spot it is dragged to is remembered across restarts.',
        keywords: 'telemetry panel hardware floating gpu cpu vram ssd disk network task manager graphs retire hud crn-31 libre hardware monitor',
        // ruling 2026-12-31 (director): the monitor's temp unit is its OWN
        // setting, unlinked from the weather toggle — one small button next
        // to Enabled showing the active unit (C or F), click to flip.
        render: () => (
          <div className="flex items-center gap-2" onPointerDown={(e) => e.stopPropagation()}>
            <button
              onClick={() =>
                void update({
                  monitorTempUnit: (settings.monitorTempUnit ?? 'C') === 'C' ? 'F' : 'C',
                })
              }
              title="Hardware monitor temperature unit — click to flip C/F"
              className="rounded-lg border border-white/10 px-3 py-2 font-ui text-xs font-bold uppercase tracking-widest text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-body"
            >
              {settings.monitorTempUnit ?? 'C'}
            </button>
            {toggle(settings.telemetryPanel?.visible !== false, (v) =>
              void update({ telemetryPanel: { ...settings.telemetryPanel, visible: v } })
            )}
          </div>
        )
      },
    ]
    // EVERY value a row's closure reads must be a dep. This memo is a closure
    // factory — a missing dep freezes that row's captured state forever (the
    // "Add MCP Peer" button froze its form to null and painted nothing). The
    // eslint-disable stays ONLY as a guard against future accidental deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings, update, ghIdentity, ghToken, ghBusy, ghError, skills, mcpPeers, mcpForm, mcpAddError, sttForm, sttFormEditing, sttAddError, sttTests, ttsForm, ttsFormEditing, ttsAddError, ttsTests, pocketVoices, connForm, connFormEditing, connAddError, connTests, connTesting, libForm, libFormEditing, libAddError, cityQuery, geocodeBusy, geocodeError])

  const query = search.trim().toLowerCase()
  const searching = query.length > 0

  // rows visible after the engine-specific `when` gate and the text search
  const visibleRows = rows.filter(
    (r) =>
      r.when !== false &&
      (!searching || `${r.label} ${r.keywords}`.toLowerCase().includes(query))
  )

  // when searching we surface every matching group; otherwise just the one
  // the user selected in the sidebar
  const shownGroups = searching
    ? GROUPS.filter((g) => visibleRows.some((r) => r.group === g.id))
    : GROUPS.filter((g) => g.id === activeGroup)

  // a live count per group for the sidebar (respects `when` gating)
  const countFor = (id: GroupId): number => rows.filter((r) => r.group === id && r.when !== false).length

  /** sub-heading helper — paints a "CORE PEERS" / "GUEST PEERS" label above a
   *  row the first time its `sub` group appears (rows within a group share the
   *  same sub value, so only the first match renders the heading). */
  const subHeadingFor = (groupRows: SettingRow[], idx: number): string | null => {
    const row = groupRows[idx]
    if (!row.sub) return null
    // heading renders only on the first row of this sub-section
    if (idx > 0 && groupRows[idx - 1].sub === row.sub) return null
    return row.sub
  }

  const renderRow = (row: SettingRow): React.JSX.Element => {
    const content = row.render()
    // Tools group rows are click-to-open: hovering shows a "click for
    // details" affordance, clicking opens the stationary detail modal with
    // the full tool list (names + descriptions, straight from the live
    // registry via tools:list). The toggle keeps its own click.
    if (row.id.startsWith('tool-group-')) {
      const groupId = row.id.slice('tool-group-'.length)
      return (
        <div
          key={row.id}
          onClick={() => setToolCardGroup(groupId)}
          className="group/tool flex cursor-pointer items-center justify-between gap-4 border-b border-white/5 px-4 py-3.5 transition-colors last:border-0 hover:bg-white/[0.04]"
        >
          <div className="min-w-0">
            <span className="font-ui text-sm font-semibold text-body">{row.label}</span>
            {row.hint && (
              <p className="mt-0.5 font-ui text-[11px] leading-tight text-dim">{row.hint}</p>
            )}
          </div>
          <div
            className="flex shrink-0 items-center gap-3"
            onClick={(e) => e.stopPropagation()}
          >
            <span className="hidden font-ui text-[10px] uppercase tracking-widest text-dim group-hover/tool:inline">
              ⓘ click for details
            </span>
            {content}
          </div>
        </div>
      )
    }
    // HUD card rows (Alan, 2026-12-29): every drag target gets a card
    // silhouette — rounded background + breathing room — so you can see
    // where each card starts/ends before grabbing it.
    if (row.id.startsWith('hud-')) {
      // weather composes its own layout (label/hint left, toggle flush right
      // on line one, city controls on their own line below), so it renders
      // bare inside the same silhouette
      if (row.id === 'hud-weather') {
        return (
          <div
            key={row.id}
            className="mb-2 rounded-xl border border-white/[0.07] bg-white/[0.04] px-4 py-3 last:mb-0"
          >
            {content}
          </div>
        )
      }
      return (
        <div
          key={row.id}
          className="mb-2 flex items-center justify-between gap-4 rounded-xl border border-white/[0.07] bg-white/[0.04] px-4 py-3 last:mb-0"
        >
          <div className="min-w-0">
            <span className="font-ui text-sm font-semibold text-body">{row.label}</span>
            {row.hint && (
              <p className="mt-0.5 font-ui text-[11px] leading-tight text-dim">{row.hint}</p>
            )}
          </div>
          <div className="shrink-0">{content}</div>
        </div>
      )
    }
    // The expanded Add/Edit MCP Peer form needs the full row width — the standard
    // label|hint|shrink-0-control shell crushes it into a vertical ribbon. Same
    // for the custom STT/TTS engine lists: full-width card so the label + format
    // explanation sit ABOVE the servers and the list pins left (Alan, 2026-12-27,
    // TTS 2026-12-28).
    if (
      row.id === 'stt-custom-list' ||
      row.id === 'tts-custom-list' ||
      row.id === 'connections' ||
      row.id === 'library' ||
      (row.id === 'mcp-add' && mcpFormOpen) ||
      (row.id === 'stt-custom-add' && sttFormOpen) ||
      (row.id === 'tts-custom-add' && ttsFormOpen) ||
      (row.id === 'conn-add' && connFormOpen) ||
      (row.id === 'lib-add' && libFormOpen) ||
      // the GitHub row shows the PAT form + saved-state line when not connected —
      // same full-width treatment (label/hint ABOVE, form below), Alan 2026-12-28:
      // the standard shrink-0 shell strangled the label column
      (row.id === 'github' && !ghIdentity)
    ) {
      return (
        <div
          key={row.id}
          className="flex flex-col gap-2 border-b border-white/5 px-4 py-3.5 last:border-0"
        >
          <span className="font-ui text-sm font-semibold text-body">
            {row.id === 'mcp-add' && mcpFormEditing
              ? `Edit MCP Peer: ${mcpFormEditing}`
              : row.id === 'conn-add' && connFormEditing
                ? `Edit Connection: ${connFormEditing}`
                : row.id === 'lib-add' && libFormEditing
                  ? `Edit Model: ${libFormEditing}`
                  : row.label}
          </span>
          {row.hint && (
            <p className="font-ui text-[11px] leading-tight text-dim">{row.hint}</p>
          )}
          {content}
        </div>
      )
    }
    return (
      <div
        key={row.id}
        className="flex items-center justify-between gap-4 border-b border-white/5 px-4 py-3.5 last:border-0"
      >
        <div className="min-w-0">
          <span className="font-ui text-sm font-semibold text-body">{row.label}</span>
          {row.hint && (
            <p className="mt-0.5 font-ui text-[11px] leading-tight text-dim">{row.hint}</p>
          )}
        </div>
        <div className="shrink-0">{content}</div>
      </div>
    )
  }

  return (
    <>
    <AnimatePresence>
      {activePanel === 'settings' && (
        <motion.div
          className="fixed inset-0 z-30 flex items-center justify-center"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          style={{ background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(8px)' }}
          onClick={() => setPanel('none')}
        >
          <motion.div
            initial={{ scale: 0.97, y: 12 }}
            animate={{ scale: 1, y: 0 }}
            exit={{ scale: 0.98, opacity: 0 }}
            transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
            onClick={(e) => e.stopPropagation()}
          >
            <Glass brackets className="flex h-[600px] w-[820px] flex-col overflow-hidden">
              {/* header */}
              <div className="flex items-center justify-between border-b border-white/5 px-6 py-4">
                <div>
                  <h2 className="font-display text-sm font-bold uppercase tracking-[0.3em] text-body">
                    System Settings
                  </h2>
                  <p className="mt-1 font-ui text-[11px] text-dim">
                    Configure CRONUS — every change saves instantly
                  </p>
                </div>
                <button
                  onClick={() => setPanel('none')}
                  className="rounded-md px-2 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
                >
                  ESC
                </button>
              </div>

              {/* body: sidebar + content */}
              <div className="flex min-h-0 flex-1">
                {/* sidebar nav */}
                <nav className="flex w-56 shrink-0 flex-col gap-1 border-r border-white/5 p-3">
                  {GROUPS.map((g) => {
                    const active = !searching && g.id === activeGroup
                    return (
                      <button
                        key={g.id}
                        onClick={() => {
                          setSearch('')
                          setActiveGroup(g.id)
                        }}
                        className={`group flex items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors ${
                          active
                            ? 'border-[var(--accent-dim)] bg-[var(--accent)]/10'
                            : 'border-transparent hover:bg-white/5'
                        }`}
                      >
                        <span
                          className={`text-base leading-none transition-colors ${
                            active ? 'text-[var(--accent-bright)]' : 'text-dim group-hover:text-body'
                          }`}
                        >
                          {g.icon}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span
                            className={`block truncate font-ui text-xs font-bold uppercase tracking-widest ${
                              active ? 'text-[var(--accent-bright)]' : 'text-body'
                            }`}
                          >
                            {g.label}
                          </span>
                        </span>
                        <span className="font-mono text-[10px] text-dim">
                          {g.id === 'howto' ? '' : countFor(g.id)}
                        </span>
                      </button>
                    )
                  })}

                  <div className="mt-auto px-1 pt-3">
                    <input
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder="Search settings…"
                      className="w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2 font-ui text-xs text-body placeholder:text-dim focus:border-[var(--accent)] focus:outline-none"
                    />
                  </div>
                </nav>

                {/* content */}
                <div className="smooth-scroll min-w-0 flex-1 overflow-y-auto px-6 py-5">
                  {/* House Vocabulary — its own sidebar entry (Alan 2026-12-30,
                      under HUD Cards): selecting it renders the how-to doc,
                      read from docs\HOW-TO-TALK-TO-CRONUS.md in the app root */}
                  {!searching && activeGroup === 'howto' ? (
                    <section className="mb-6">
                      <div className="mb-3 flex items-baseline gap-3">
                        <span className="text-base text-[var(--accent-bright)]">✎</span>
                        <div>
                          <h3 className="font-display text-xs font-bold uppercase tracking-[0.25em] text-body">
                            House Vocabulary
                          </h3>
                          <p className="mt-0.5 font-ui text-[11px] text-dim">
                            How to talk to CRONUS — trigger words & disciplines
                          </p>
                        </div>
                      </div>
                      <div className="rounded-2xl border border-white/5 bg-white/[0.02] p-4 font-ui text-[13px] leading-relaxed text-body">
                        {howto.trim() ? (
                          <Markdown>{howto}</Markdown>
                        ) : (
                          <p className="py-8 text-center font-ui text-sm text-dim">
                            The how-to doc was not found in the app root.
                          </p>
                        )}
                      </div>
                    </section>
                  ) : (
                  shownGroups.map((g) => {
                    const groupRows = visibleRows.filter((r) => r.group === g.id)
                    if (groupRows.length === 0) return null
                    return (
                      <section key={g.id} className="mb-6 last:mb-0">
                        <div className="mb-3 flex items-baseline gap-3">
                          <span className="text-base text-[var(--accent-bright)]">{g.icon}</span>
                          <div>
                            <h3 className="font-display text-xs font-bold uppercase tracking-[0.25em] text-body">
                              {g.label}
                            </h3>
                            <p className="mt-0.5 font-ui text-[11px] text-dim">{g.desc}</p>
                          </div>
                        </div>
                        <div className="rounded-2xl border border-white/5 bg-white/[0.02]">
                          {g.id === 'hud' && !searching ? (
                            (() => {
                              // drag-reorder (Alan, 2026-12-29): the card rows are
                              // a Reorder list in rail order — every row carries its
                              // own controls inline now (Alan, 2026-12-29). Drag is
                              // disabled while searching — reordering a filtered
                              // list is how orders get corrupted.
                              const rowById = new Map(rows.map((r) => [r.id, r]))
                              const values =
                                hudDragging && hudDragIds.length > 0
                                  ? hudDragIds
                                  : railOrder(settings.hudOrder)
                              return (
                                <>
                                  {rowById.get('hud-telemetry') &&
                                    renderRow(rowById.get('hud-telemetry')!)}
                                  <Reorder.Group
                                    as="div"
                                    axis="y"
                                    values={values}
                                    onReorder={(ids) => {
                                      const next = ids as HudCardId[]
                                      setHudDragIds(next)
                                      hudDragIdsRef.current = next
                                    }}
                                  >
                                    {values.map((id) => {
                                      const row = rowById.get(`hud-${id}`)
                                      if (!row) return null
                                      return (
                                        <Reorder.Item
                                          key={id}
                                          value={id}
                                          as="div"
                                          onDragStart={() => setHudDragging(true)}
                                          onDragEnd={() => {
                                            setHudDragging(false)
                                            void update({ hudOrder: hudDragIdsRef.current })
                                          }}
                                          className="cursor-grab active:cursor-grabbing"
                                        >
                                          {renderRow(row)}
                                        </Reorder.Item>
                                      )
                                    })}
                                  </Reorder.Group>
                                </>
                              )
                            })()
                          ) : (
                            (() => {
                              const shownRows = groupRows.filter(
                                (r) =>
                                  !(r.id === 'mcp-add' && mcpFormOpen) &&
                                  !(r.id === `mcp-${mcpFormEditing}` && mcpFormOpen) &&
                                  !(r.id === 'stt-custom-add' && sttFormOpen) &&
                                  !(r.id === 'tts-custom-add' && ttsFormOpen) &&
                                  !(r.id === 'conn-add' && connFormOpen) &&
                                  !(r.id === 'lib-add' && libFormOpen)
                              )
                              return shownRows.map((r, i) => (
                                <div key={r.id}>
                                  {subHeadingFor(shownRows, i) && (
                                    <p className="border-b border-white/5 px-4 pb-1.5 pt-3 font-ui text-[9px] font-bold uppercase tracking-[0.2em] text-dim">
                                      {subHeadingFor(shownRows, i)}
                                    </p>
                                  )}
                                  {renderRow(r)}
                                </div>
                              ))
                            })()
                          )}
                        </div>
                        {groupRows.some((r) => r.id === 'mcp-add' && mcpFormOpen) &&
                          renderRow(groupRows.find((r) => r.id === 'mcp-add')!)}
                        {groupRows.some((r) => r.id === 'stt-custom-add' && sttFormOpen) &&
                          renderRow(groupRows.find((r) => r.id === 'stt-custom-add')!)}
                        {groupRows.some((r) => r.id === 'tts-custom-add' && ttsFormOpen) &&
                          renderRow(groupRows.find((r) => r.id === 'tts-custom-add')!)}
                        {groupRows.some((r) => r.id === 'conn-add' && connFormOpen) &&
                          renderRow(groupRows.find((r) => r.id === 'conn-add')!)}
                        {groupRows.some((r) => r.id === 'lib-add' && libFormOpen) &&
                          renderRow(groupRows.find((r) => r.id === 'lib-add')!)}
                      </section>
                    )
                  })
                  )}
                  {visibleRows.length === 0 && (
                    <p className="py-16 text-center font-ui text-sm text-dim">
                      No settings match “{search.trim()}”
                    </p>
                  )}
                </div>
              </div>
            </Glass>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>

    {/* tool group detail modal — stationary, scrollable, closes on ESC /
        backdrop click / the ESC button, same pattern as the settings panel */}
    <AnimatePresence>
      {toolCardGroup &&
        (() => {
          const g = TOOL_GROUPS.find((x) => x.id === toolCardGroup)
          if (!g) return null
          const members = Object.keys(TOOL_GROUP_MEMBERS)
            .filter((n) => TOOL_GROUP_MEMBERS[n] === toolCardGroup)
            .sort()
          const descByName = new Map(toolCatalog.map((t) => [t.name, t.description]))
          return (
            <motion.div
              key="tool-card"
              className="fixed inset-0 z-40 flex items-center justify-center"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              style={{ background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(8px)' }}
              onClick={() => setToolCardGroup(null)}
            >
              <motion.div
                initial={{ scale: 0.97, y: 12 }}
                animate={{ scale: 1, y: 0 }}
                exit={{ scale: 0.98, opacity: 0 }}
                transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
                onClick={(e) => e.stopPropagation()}
                className="flex max-h-[75vh] w-[680px] flex-col"
              >
                <Glass brackets className="flex min-h-0 flex-col overflow-hidden">
                  <div className="flex items-center justify-between border-b border-white/5 px-6 py-4">
                    <div className="flex items-center gap-3">
                      <span className="text-base text-[var(--accent-bright)]">{g.icon}</span>
                      <div>
                        <h2 className="font-display text-sm font-bold uppercase tracking-[0.3em] text-body">
                          {g.label}
                        </h2>
                        <p className="mt-1 font-ui text-[11px] text-dim">
                          {members.length} tools — {g.desc}
                        </p>
                      </div>
                    </div>
                    <button
                      onClick={() => setToolCardGroup(null)}
                      className="rounded-md px-2 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
                    >
                      ESC
                    </button>
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto p-4">
                    <ul className="space-y-3">
                      {members.map((n) => (
                        <li
                          key={n}
                          className="rounded-xl border border-white/5 bg-white/[0.02] px-4 py-3"
                        >
                          <p className="font-mono text-[12px] font-semibold text-[var(--accent-bright)]">
                            {n}
                          </p>
                          <p className="mt-1 font-ui text-[11px] leading-snug text-dim">
                            {descByName.get(n) ?? 'No description registered.'}
                          </p>
                        </li>
                      ))}
                    </ul>
                  </div>
                </Glass>
              </motion.div>
            </motion.div>
          )
        })()}
    </AnimatePresence>

    {/* System prompt editor — the LARGE working window (Alan 2026-12-30):
        seeded with the built-in default or the saved override; Save closes;
        backdrop/ESC closes WITHOUT saving; Restore default wipes the override
        (empty = shipped prompt is back in force). */}
    <AnimatePresence>
      {promptEditorOpen && (
        <motion.div
          key="prompt-editor"
          className="fixed inset-0 z-40 flex items-center justify-center"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          style={{ background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(8px)' }}
          onClick={() => setPromptEditorOpen(false)}
        >
          <motion.div
            initial={{ scale: 0.97, y: 12 }}
            animate={{ scale: 1, y: 0 }}
            exit={{ scale: 0.98, opacity: 0 }}
            transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
            onClick={(e) => e.stopPropagation()}
            className="flex h-[94vh] w-[860px] flex-col"
          >
            <Glass brackets className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="flex items-center justify-between border-b border-white/5 px-6 py-4">
                <div>
                  <h2 className="font-display text-sm font-bold uppercase tracking-[0.3em] text-body">
                    System Prompt
                  </h2>
                  <p className="mt-1 font-ui text-[11px] text-dim">
                    The SYSTEM half of her prompt — harness rules and behavior only; who she is
                    lives on the Persona cards. Save applies on her next turn; name, clock,
                    language, mode and skills still ride on top. Restore default regenerates it
                    from the shipped harness base.
                  </p>
                </div>
                <button
                  onClick={() => setPromptEditorOpen(false)}
                  className="rounded-md px-2 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
                >
                  ESC
                </button>
              </div>
              <div className="flex min-h-0 flex-1 flex-col p-4">
                <textarea
                  value={promptDraft}
                  onChange={(e) => setPromptDraft(e.target.value)}
                  spellCheck={false}
                  className="smooth-scroll min-h-0 flex-1 resize-none rounded-xl border border-white/10 bg-black/30 p-4 font-mono text-[12px] leading-relaxed text-body focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
              <div className="flex items-center justify-end gap-2 border-t border-white/5 px-6 py-3">
                <button
                  onClick={() => {
                    void (async () => {
                      try {
                        // regenerate the shipped harness base into the override —
                        // one prompt, never empty (Alan 2026-12-30)
                        const def = await window.cronus.prompt.getDefault()
                        await update({ systemPrompt: def })
                      } catch {
                        await update({ systemPrompt: '' })
                      }
                      setPromptEditorOpen(false)
                    })()
                  }}
                  className="rounded-lg border border-white/10 px-4 py-2 font-ui text-xs font-bold uppercase tracking-widest text-dim transition-colors hover:border-[var(--danger)] hover:text-red-300"
                  title="Regenerate from the shipped harness base"
                >
                  Restore default
                </button>
                <button
                  onClick={() => setPromptEditorOpen(false)}
                  className="rounded-lg border border-white/10 px-4 py-2 font-ui text-xs font-bold uppercase tracking-widest text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-[var(--accent-bright)]"
                >
                  Cancel
                </button>
                <button
                  onClick={() => {
                    void update({ systemPrompt: promptDraft })
                    setPromptEditorOpen(false)
                  }}
                  className="rounded-lg border border-[var(--accent-dim)] bg-white/5 px-4 py-2 font-ui text-xs font-bold uppercase tracking-widest text-[var(--accent-bright)] transition-colors hover:bg-white/10"
                >
                  Save
                </button>
              </div>
            </Glass>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>

    {/* Persona editor — the LARGE working window (CRN-47 rework, Alan
        2027-01-01): seeded from the saved persona text or the shipped seed;
        Save writes that persona's slot and closes; backdrop/ESC closes WITHOUT
        saving; Restore seed resets the draft to the shipped text. */}
    <AnimatePresence>
      {personaEditOpen && (
        <motion.div
          key="persona-editor"
          className="fixed inset-0 z-40 flex items-center justify-center"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          style={{ background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(8px)' }}
          onClick={() => setPersonaEditOpen(false)}
        >
          <motion.div
            initial={{ scale: 0.97, y: 12 }}
            animate={{ scale: 1, y: 0 }}
            exit={{ scale: 0.98, opacity: 0 }}
            transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
            onClick={(e) => e.stopPropagation()}
            className="flex h-[94vh] w-[860px] flex-col"
          >
            <Glass brackets className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="flex items-center justify-between border-b border-white/5 px-6 py-4">
                <div>
                  <h2 className="font-display text-sm font-bold uppercase tracking-[0.3em] text-body">
                    Persona — {personaEditName}
                  </h2>
                  <p className="mt-1 font-ui text-[11px] text-dim">
                    Who speaks — tone and manner only. The System Prompt card owns what she does.
                    Save applies on her next turn; the system prompt, name, clock, language, mode
                    and skills still ride on top.
                  </p>
                </div>
                <button
                  onClick={() => setPersonaEditOpen(false)}
                  className="rounded-md px-2 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
                >
                  ESC
                </button>
              </div>
              <div className="flex min-h-0 flex-1 flex-col p-4">
                <textarea
                  value={personaEditDraft}
                  onChange={(e) => setPersonaEditDraft(e.target.value)}
                  spellCheck={false}
                  className="smooth-scroll min-h-0 flex-1 resize-none rounded-xl border border-white/10 bg-black/30 p-4 font-mono text-[12px] leading-relaxed text-body focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
              <div className="flex items-center justify-end gap-2 border-t border-white/5 px-6 py-3">
                <button
                  onClick={() => setPersonaEditDraft(PERSONA_SEEDS[personaEditName] ?? '')}
                  className="rounded-lg border border-white/10 px-4 py-2 font-ui text-xs font-bold uppercase tracking-widest text-dim transition-colors hover:border-[var(--danger)] hover:text-red-300"
                  title="Reset this draft to the shipped seed text (Save to keep)"
                >
                  Restore seed
                </button>
                <button
                  onClick={() => setPersonaEditOpen(false)}
                  className="rounded-lg border border-white/10 px-4 py-2 font-ui text-xs font-bold uppercase tracking-widest text-dim transition-colors hover:border-[var(--accent-dim)] hover:text-[var(--accent-bright)]"
                >
                  Cancel
                </button>
                <button
                  onClick={() => {
                    void update({
                      personas: {
                        ...PERSONA_SEEDS,
                        ...(settings.personas ?? {}),
                        [personaEditName]: personaEditDraft,
                      },
                    })
                    setPersonaEditOpen(false)
                  }}
                  className="rounded-lg border border-[var(--accent-dim)] bg-white/5 px-4 py-2 font-ui text-xs font-bold uppercase tracking-widest text-[var(--accent-bright)] transition-colors hover:bg-white/10"
                >
                  Save
                </button>
              </div>
            </Glass>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
    </>
  )
}
