import { randomUUID } from 'node:crypto'
import type { AIProvider, TurnResult } from '../types'
import { sseEvents, raiseForStatus, splitAttachments, withDocuments } from '../types'
import type { AgentMessage, ToolCall } from '@shared/tools'

interface OpenAIStreamChunk {
  choices?: {
    delta?: {
      content?: string
      tool_calls?: {
        index: number
        id?: string
        function?: { name?: string; arguments?: string }
      }[]
    }
  }[]
  /** final chunk (empty choices) carries exact counts when include_usage */
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

/** context window of the configured local server (from GET /health), cached */
let cachedContextWindow: number | null = null

type OpenAIContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

type OpenAIMessage =
  | { role: 'system' | 'user' | 'assistant'; content: string }
  | { role: 'user'; content: OpenAIContentPart[] }
  | {
      role: 'assistant'
      content: string | null
      tool_calls: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
    }
  | { role: 'tool'; tool_call_id: string; content: string }

function toWire(system: string | undefined, messages: AgentMessage[]): OpenAIMessage[] {
  const out: OpenAIMessage[] = []
  if (system) out.push({ role: 'system', content: system })
  for (const m of messages) {
    if (m.role === 'assistant-tools') {
      out.push({
        role: 'assistant',
        content: m.text || null,
        tool_calls: m.calls.map((c) => ({
          id: c.id,
          type: 'function' as const,
          function: { name: c.name, arguments: JSON.stringify(c.args) }
        }))
      })
    } else if (m.role === 'tool-results') {
      for (const r of m.results) {
        out.push({ role: 'tool', tool_call_id: r.id, content: r.result })
      }
    } else if (m.role === 'user' && m.attachments?.length) {
      // GPT vision reads images inline; text docs are inlined; PDFs aren't
      // supported on the chat-completions path, so we note them instead
      const { media, docs } = splitAttachments(m.attachments)
      const pdfs = media.filter((a) => a.kind === 'pdf')
      let text = withDocuments(m.content, docs)
      if (pdfs.length) {
        const note = `[Attached PDF${pdfs.length > 1 ? 's' : ''}: ${pdfs
          .map((p) => p.name)
          .join(', ')} — the current model can't read PDFs directly. Switch to Claude or Gemini to analyze PDF files.]`
        text = text ? `${text}\n\n${note}` : note
      }
      const parts: OpenAIContentPart[] = []
      if (text) parts.push({ type: 'text', text })
      for (const a of media) {
        if (a.kind === 'image') {
          parts.push({ type: 'image_url', image_url: { url: `data:${a.mime};base64,${a.data ?? ''}` } })
        }
      }
      out.push(parts.length ? { role: 'user', content: parts } : { role: 'user', content: text })
    } else {
      out.push(m)
    }
  }
  return out
}

export const openaiProvider: AIProvider = {
  supportsTools: true,

  async streamChat(req, ctx, emit, signal) {
    // Custom base URL lets this provider talk to any OpenAI-compatible
    // server (Basalt on :8080, LM Studio, vLLM, ...). Local servers need
    // no API key; cloud OpenAI still needs one.
    const base = (ctx.baseUrl || 'https://api.openai.com').replace(/\/+$/, '')
    // Base-URL path rule (MODEL-1b): a bare host keeps the legacy /v1 append
    // (Basalt :8080, api.openai.com). An SDK-style base that already carries
    // an API-root path (.../v1 for Ollama, .../v1beta/openai for Gemini, the
    // Anthropic compat route) IS the root — append only the endpoint.
    let hasRootPath = false
    try {
      hasRootPath = new URL(base).pathname.replace(/\/+$/, '').length > 0
    } catch {
      /* unparseable — treat as bare host */
    }
    const url = hasRootPath ? `${base}/chat/completions` : `${base}/v1/chat/completions`
    if (!ctx.apiKey && !ctx.baseUrl) {
      throw new Error(
        'No connection configured — add a model connection in Settings → Intelligence (Model Library)'
      )
    }

    // local server: learn its real context window once (for the 📐 gauge)
    if (ctx.baseUrl && cachedContextWindow === null) {
      try {
        const h = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1500) })
        if (h.ok) {
          const hj = (await h.json()) as { max_context?: number }
          if (typeof hj.max_context === 'number') cachedContextWindow = hj.max_context
        }
      } catch {
        /* health not reachable — gauge simply stays hidden */
      }
    }

    const t0 = Date.now()
    const res = await fetch(url, {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        ...(ctx.apiKey ? { authorization: `Bearer ${ctx.apiKey}` } : {})
      },
      body: JSON.stringify({
        model: req.model,
        stream: true,
        messages: toWire(req.system, req.messages),
        stream_options: { include_usage: true },
        // MODEL-1e: the session reasoning override rides the wire as
        // reasoning_effort — Basalt/vLLM accept it natively (live-tested
        // 2026-12-28 with high + xhigh, both 200 OK). Endpoints that don't
        // speak it may reject the field; that's the probe data's job to guard.
        ...(req.reasoning ? { reasoning_effort: req.reasoning } : {}),
        tools: req.tools?.map((t) => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.inputSchema }
        }))
      })
    })
    await raiseForStatus(res, 'OpenAI')
    if (!res.body) throw new Error('OpenAI returned no stream body')

    const pending = new Map<number, { id: string; name: string; json: string }>()

    // Pure generation timing: first content/tool delta → last one. The wall
    // clock (t0) includes prompt prefill — with a 50k-token context that can
    // be seconds — so ⚡ t/s uses genDurationNs instead, and Basalt's receipt
    // reports her real generation speed instead of an amortized one.
    let firstTokAt = 0
    let lastTokAt = 0

    let usage: TurnResult['usage']
    for await (const data of sseEvents(res.body, signal)) {
      if (data === '[DONE]') break
      const chunk = JSON.parse(data) as OpenAIStreamChunk
      if (chunk.usage) {
        usage = {
          promptTokens: chunk.usage.prompt_tokens ?? 0,
          completionTokens: chunk.usage.completion_tokens ?? 0,
          durationNs: Math.round((Date.now() - t0) * 1e6),
          genDurationNs:
            firstTokAt > 0 && lastTokAt >= firstTokAt
              ? Math.round((lastTokAt - firstTokAt) * 1e6)
              : undefined,
          contextWindow: cachedContextWindow ?? 0
        }
      }
      const delta = chunk.choices?.[0]?.delta
      if (!delta) continue
      if (delta.content || delta.tool_calls) {
        const now = Date.now()
        if (firstTokAt === 0) firstTokAt = now
        lastTokAt = now
      }
      if (delta.content) emit(delta.content)
      for (const tc of delta.tool_calls ?? []) {
        const entry = pending.get(tc.index) ?? { id: '', name: '', json: '' }
        if (tc.id) entry.id = tc.id
        if (tc.function?.name) entry.name += tc.function.name
        if (tc.function?.arguments) entry.json += tc.function.arguments
        pending.set(tc.index, entry)
      }
    }

    const calls: ToolCall[] = [...pending.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, e]) => {
        let args: Record<string, unknown> = {}
        try {
          args = e.json ? (JSON.parse(e.json) as Record<string, unknown>) : {}
        } catch {
          /* malformed args → empty */
        }
        return { id: e.id || randomUUID(), name: e.name, args }
      })
    return { calls, usage }
  }
}
