import type { SettingsService } from './SettingsService'

const MAX_TOKENS = 1024

/**
 * "Cronus can see": one-shot multimodal analysis of a PNG through the
 * Model Library's ACTIVE brain. Separate from the streaming agent loop — a
 * vision call is a tool, its answer a tool result.
 *
 * NUKE (2026-12-28): one path, the OpenAI dialect (image_url content parts).
 * The three native-provider methods (Claude/GPT/Gemini) died with the legacy
 * stack — vision now rides the same connection + wire id as chat, so any
 * library model that accepts image parts can see. If the active brain can't,
 * the error says so honestly.
 */
export class VisionService {
  constructor(private readonly settings: SettingsService) {}

  async analyze(pngBase64: string, question: string): Promise<string> {
    const q = question.trim() || 'Describe what you see on this screen, concisely.'
    const s = this.settings.get()
    const lib = s.modelLibrary
    const model = lib?.activeModelId
      ? lib.models.find((m) => m.id === lib.activeModelId)
      : undefined
    const conn = model ? lib?.connections.find((c) => c.id === model.connectionId) : undefined
    if (!model || !conn) {
      throw new Error(
        'Vision needs an active brain — add and activate a model in Settings → Intelligence (Model Library).'
      )
    }
    // same base-URL path rule as the chat client: a bare host keeps the
    // legacy /v1 append; an SDK-style base that already carries an API-root
    // path (.../v1 etc.) IS the root — append only the endpoint.
    const base = (conn.baseUrl || '').replace(/\/+$/, '')
    let hasRootPath = false
    try {
      hasRootPath = new URL(base).pathname.replace(/\/+$/, '').length > 0
    } catch {
      /* unparseable — treat as bare host */
    }
    const url = `${base}/${hasRootPath ? '' : 'v1/'}chat/completions`
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(conn.apiKey ? { authorization: `Bearer ${conn.apiKey}` } : {})
      },
      body: JSON.stringify({
        model: model.wireId,
        max_tokens: MAX_TOKENS,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image_url', image_url: { url: `data:image/png;base64,${pngBase64}` } },
              { type: 'text', text: q }
            ]
          }
        ]
      }),
      signal: AbortSignal.timeout(60_000)
    })
    if (!res.ok) throw new Error(`Vision error ${res.status} from ${model.label} — the model may not accept images`)
    const body = (await res.json()) as { choices?: { message?: { content?: string } }[] }
    return body.choices?.[0]?.message?.content ?? '(no answer)'
  }
}