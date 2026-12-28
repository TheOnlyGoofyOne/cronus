/**
 * MODEL-1b — connection probe (auto-probe on first connect, Alan's ruling).
 * PURE: fetch + parsing only, no Electron imports — unit-testable with node.
 *
 * Given a connection's base URL, discover what the endpoint actually serves:
 *  1. OpenAI-compatible: GET {base}/models → data[].id (the wire model ids)
 *  2. Ollama: GET {origin}/api/tags → models[].name, then best-effort
 *     /api/show per model for its context length
 *  3. Best-effort context window from {origin}/health (vLLM/Basalt report
 *     max_context there — the same source openai.ts already trusts for 📐)
 *
 * Base-URL path rule (matches openai.ts routing):
 *  - bare host (no path): OpenAI dialect lives under /v1 → probe /v1/models
 *  - host WITH a path (SDK-style, e.g. .../v1 or .../v1beta/openai):
 *    the path IS the API root → probe {base}/models directly
 *
 * Everything is best-effort: an unreachable or weird endpoint returns
 * ok:false with the error string — the UI shows it, nothing crashes.
 */

import type { ProbeModel, ProbeResult } from '@shared/types'

export type { ProbeModel, ProbeResult }

const TIMEOUT_MS = 5000

/** strip trailing slashes; never mutate the stored baseUrl, just compare */
const trim = (url: string): string => (url || '').trim().replace(/\/+$/, '')

/** does this base carry an explicit API-root path beyond the host? */
const hasPath = (base: string): boolean => {
  try {
    const u = new URL(base)
    return u.pathname.replace(/\/+$/, '').length > 0
  } catch {
    return false
  }
}

const origin = (base: string): string => {
  try {
    return new URL(base).origin
  } catch {
    return trim(base)
  }
}

/** the models-list URL under the base-URL path rule above */
const modelsUrl = (base: string): string =>
  hasPath(base) ? `${trim(base)}/models` : `${trim(base)}/v1/models`

const getJson = async (url: string, apiKey?: string): Promise<unknown> => {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`)
  return res.json()
}

/** vLLM/Basalt-style /health receipt: max_context or context_length */
const probeHealthContext = async (base: string): Promise<number | undefined> => {
  try {
    const j = (await getJson(`${origin(base)}/health`)) as Record<string, unknown>
    const v = j.max_context ?? j.context_length ?? j.contextLength
    return typeof v === 'number' && v > 0 ? v : undefined
  } catch {
    return undefined
  }
}

/** Ollama /api/show: hunt any *.context_length in model_info, else num_ctx */
const probeOllamaShow = async (
  baseOrigin: string,
  name: string
): Promise<number | undefined> => {
  try {
    const res = await fetch(`${baseOrigin}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    })
    if (!res.ok) return undefined
    const j = (await res.json()) as Record<string, unknown>
    const info = (j.model_info ?? {}) as Record<string, unknown>
    for (const [k, v] of Object.entries(info)) {
      if (k.endsWith('.context_length') && typeof v === 'number' && v > 0) return v
    }
    const params = (j.parameters ?? '') as string
    const m = /num_ctx\s+(\d+)/.exec(params)
    if (m) return parseInt(m[1], 10)
    return undefined
  } catch {
    return undefined
  }
}

/** short, silent /api/show sweep for endpoints that answer BOTH dialects */
const augmentOllamaContexts = async (base: string, models: ProbeModel[]): Promise<ProbeModel[]> => {
  const o = origin(base)
  try {
    const tags = (await getJson(`${o}/api/tags`)) as { models?: { name?: string }[] }
    const known = new Set((tags.models ?? []).map((m) => m.name))
    if (known.size === 0) return models
    const out: ProbeModel[] = []
    for (const m of models) {
      if (m.contextWindow || !known.has(m.wireId)) {
        out.push(m)
        continue
      }
      const ctx = await probeOllamaShow(o, m.wireId)
      out.push(ctx ? { wireId: m.wireId, contextWindow: ctx } : m)
      if (out.length >= 8) out.push(...models.slice(out.length))
    }
    return out
  } catch {
    return models // not Ollama, or unreachable — keep what /v1/models said
  }
}

export async function probeConnection(baseUrl: string, apiKey?: string): Promise<ProbeResult> {
  const base = trim(baseUrl)
  if (!base) return { ok: false, dialect: 'unknown', models: [], error: 'empty base URL' }

  // 1. OpenAI-compatible listing
  try {
    const j = (await getJson(modelsUrl(base), apiKey)) as { data?: { id?: string }[] }
    const ids = (j.data ?? []).map((m) => m.id).filter((id): id is string => !!id)
    if (ids.length > 0) {
      const ctx = await probeHealthContext(base)
      let models: ProbeModel[] = ids.map((id) => (ctx ? { wireId: id, contextWindow: ctx } : { wireId: id }))
      // Ollama ALSO answers /v1/models but without windows — when /health
      // said nothing, give the native /api/show path a short chance to fill
      // them in (capped fan-out, short timeout, silent on failure).
      if (!ctx) models = await augmentOllamaContexts(base, models)
      return { ok: true, dialect: 'openai-compat', models }
    }
  } catch {
    /* fall through to the Ollama attempt — some servers 404 /v1/models */
  }

  // 2. Ollama native listing
  try {
    const o = origin(base)
    const j = (await getJson(`${o}/api/tags`)) as { models?: { name?: string }[] }
    const names = (j.models ?? []).map((m) => m.name).filter((n): n is string => !!n)
    if (names.length > 0) {
      const models: ProbeModel[] = []
      // context windows are best-effort; cap the /api/show fan-out at 8
      for (const name of names.slice(0, 8)) {
        const ctx = await probeOllamaShow(o, name)
        models.push(ctx ? { wireId: name, contextWindow: ctx } : { wireId: name })
      }
      return { ok: true, dialect: 'ollama', models }
    }
    return {
      ok: false,
      dialect: 'ollama',
      models: [],
      error: `${base}: reachable but reports no models`
    }
  } catch (err) {
    return {
      ok: false,
      dialect: 'unknown',
      models: [],
      error: `${base}: no /v1/models and no /api/tags — ${err instanceof Error ? err.message : String(err)}`
    }
  }
}