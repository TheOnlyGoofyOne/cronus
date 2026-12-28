import type { LibraryModel, ModelConnection, ModelLibrary, Settings } from '@shared/types'

/**
 * MODEL-1a — legacy-settings → Model Library migration. PURE: no Electron,
 * no I/O, no clock dependence beyond ids — unit-testable and safe to run
 * inside SettingsService.mergeRaw once (gated by `seeded`).
 *
 * Zero-preset philosophy (Alan's ruling 2026-12-28): the library starts
 * EMPTY for a new user. Migration only carries over what the user actually
 * configured — evidence of use, not the DEFAULT_MODELS wish-list:
 *  - a connection is seeded for a provider when that provider shows proof
 *    of use (it was the active provider, or a custom base URL was set);
 *  - only the ACTIVE model becomes a library entry — the full model list
 *    belongs to the probe (MODEL-1b), which fills real context windows.
 *
 * API keys: the legacy blobs are copied VERBATIM (they are still
 * safeStorage ciphertext at migration time — mergeRaw decrypts only the
 * legacy apiKeys afterwards). SettingsService runs the same decrypt/
 * preserve/encrypt path over connection.apiKey, so a locked blob survives
 * exactly like a locked legacy key.
 */

let seq = 0
const newId = (): string =>
  `m1-${Date.now().toString(36)}-${(seq++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`

/** "http://127.0.0.1:8080/" → "127.0.0.1:8080" — a readable default name */
const nameFromUrl = (url: string): string => {
  try {
    const u = new URL(url)
    return u.host || url
  } catch {
    return url.replace(/^https?:\/\//, '').replace(/\/+$/, '') || url
  }
}

const trimUrl = (url: string): string => (url || '').trim().replace(/\/+$/, '')

/** Cloud endpoints that speak the OpenAI dialect (zero-preset ship means
 *  these are only ever seeded from keys the user already entered). */
const COMPAT_URLS = {
  anthropic: 'https://api.anthropic.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  openai: 'https://api.openai.com/v1'
} as const

export function seedLibraryFromLegacy(
  s: Settings,
  existing?: ModelLibrary | null
): ModelLibrary {
  const lib: ModelLibrary = {
    seeded: true,
    connections: existing?.connections ? [...existing.connections] : [],
    models: existing?.models ? [...existing.models] : [],
    activeModelId: existing?.activeModelId
  }

  const addConnection = (
    name: string,
    baseUrl: string,
    apiKey?: string
  ): ModelConnection | null => {
    const url = trimUrl(baseUrl)
    if (!url) return null
    // dedupe by normalized URL — one endpoint, one connection, ever
    const hit = lib.connections.find((c) => trimUrl(c.baseUrl) === url)
    if (hit) {
      if (apiKey && !hit.apiKey) hit.apiKey = apiKey
      return hit
    }
    const conn: ModelConnection = {
      id: newId(),
      name,
      baseUrl: url,
      dialect: 'openai-compat'
    }
    if (apiKey) conn.apiKey = apiKey
    lib.connections.push(conn)
    return conn
  }

  const addModel = (
    conn: ModelConnection,
    wireId: string,
    pinned: boolean
  ): LibraryModel | null => {
    const wire = (wireId || '').trim()
    if (!wire) return null
    const id = `${conn.id}::${wire}`
    const hit = lib.models.find((m) => m.id === id)
    if (hit) {
      if (pinned) hit.pinned = true
      return hit
    }
    const model: LibraryModel = {
      id,
      connectionId: conn.id,
      wireId: wire,
      label: wire,
      contextWindow: 0, // unknown until the probe (MODEL-1b) fills it
      reasoning: { supported: false, levels: [] },
      pinned,
      notes: 'migrated from pre-library settings — probe to fill the context window'
    }
    lib.models.push(model)
    return model
  }

  // --- OpenAI dialect: custom base URL (Basalt/LM Studio/vLLM) or real OpenAI
  const customUrl = trimUrl(s.openaiBaseUrl || '')
  const useOpenai = s.provider === 'openai' || customUrl !== ''
  if (useOpenai) {
    const url = customUrl || COMPAT_URLS.openai
    const conn = addConnection(
      customUrl ? nameFromUrl(url) : 'OpenAI',
      url,
      s.apiKeys?.openai || undefined
    )
    if (conn && s.provider === 'openai' && s.model) {
      const m = addModel(conn, s.model, true)
      if (m) lib.activeModelId = m.id
    }
  }

  // --- Ollama: only when it was the active provider (its URL default is
  // always present, so URL alone is NOT evidence of use)
  if (s.provider === 'ollama') {
    const conn = addConnection('Ollama', trimUrl(s.ollamaUrl || '') || 'http://localhost:11434', undefined)
    if (conn && s.model) {
      const m = addModel(conn, s.model, true)
      if (m) lib.activeModelId = m.id
    }
  }

  // --- Cloud native providers: seeded ONLY from a key the user entered
  if (s.apiKeys?.anthropic) {
    const conn = addConnection('Anthropic', COMPAT_URLS.anthropic, s.apiKeys.anthropic)
    if (conn && s.provider === 'anthropic' && s.model) {
      const m = addModel(conn, s.model, true)
      if (m) lib.activeModelId = m.id
    }
  }
  if (s.apiKeys?.gemini) {
    const conn = addConnection('Gemini', COMPAT_URLS.gemini, s.apiKeys.gemini)
    if (conn && s.provider === 'gemini' && s.model) {
      const m = addModel(conn, s.model, true)
      if (m) lib.activeModelId = m.id
    }
  }

  // fallback: if no active model got seeded but the library has entries,
  // point at the first one so the switcher always has a brain to show
  if (!lib.activeModelId && lib.models.length > 0) {
    lib.activeModelId = lib.models[0].id
  }

  return lib
}