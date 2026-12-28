import type { SettingsService } from './SettingsService'

/** NUKE (2026-12-28): the legacy OpenAI-key branch died with the provider
 *  stack. Embeddings are now INFRASTRUCTURE, not a brain: nomic-embed-text
 *  on the local Ollama server (LEARN-59 design) — the localhost constant is
 *  deliberate, not "hardcoded provider stuff". When Ollama or the model is
 *  absent, embed() returns null and memory recall falls back to keyword
 *  scoring, so the app works keyless and serverless. */
const OLLAMA_BASE = 'http://127.0.0.1:11434'

export class EmbeddingService {
  private ollamaBroken = false

  constructor(private readonly settings: SettingsService) {}

  async embed(text: string): Promise<number[] | null> {
    if (this.ollamaBroken) return null
    try {
      const res = await fetch(`${OLLAMA_BASE}/api/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'nomic-embed-text', prompt: text.slice(0, 8000) }),
        signal: AbortSignal.timeout(15_000)
      })
      if (res.ok) {
        const body = (await res.json()) as { embedding?: number[] }
        if (body.embedding?.length) return body.embedding
      }
      this.ollamaBroken = true // model missing or server absent; stop retrying
    } catch {
      this.ollamaBroken = true
    }
    return null
  }
}

export function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb)
  return denom === 0 ? 0 : dot / denom
}