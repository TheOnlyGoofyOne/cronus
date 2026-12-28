import type { TranscriptionResult, VoiceLanguageId, VoiceSettings } from '@shared/types'
import type { SettingsService } from '../SettingsService'

/**
 * Speech-to-text — CUSTOM ENGINES ONLY (Alan's ruling, 2026-12-27: "yank all
 * 3, even ElevenLabs, custom only, no API keys"). Every engine lives in
 * `voice.customSttEngines` (seeded house defaults + user-added servers);
 * `voice.customSttEngineId` picks the active one. Two wire formats:
 *  - raw    — POST audio bytes to {baseUrl}/transcribe, expect {"text"}
 *             (house contract, e.g. cohere-nano-cpu :8902)
 *  - openai — multipart POST {baseUrl}/audio/transcriptions (whisper3cuda
 *             :8901 style), keyless by design — LAN/Tailscale engines only
 *
 * The old hardcoded cloud providers (OpenAI / Groq / ElevenLabs Scribe) were
 * removed; SettingsService migrates any legacy selection onto a seeded
 * custom engine. Language routing note: custom engines transcribe in the
 * spoken language; the assistant store translates the reply downstream.
 *
 * Audio arrives from the renderer as an encoded webm/opus buffer straight
 * off MediaRecorder. Engines slot in behind the same `transcribe` call,
 * so the renderer never changes.
 */
export class SttService {
  constructor(private readonly settings: SettingsService) {}

  async transcribe(audio: ArrayBuffer, mime: string): Promise<TranscriptionResult> {
    const voice = this.settings.get().voice
    const target = voice.language // the conversation language (en | hi)
    return this.customEngine(audio, mime, target, voice)
  }

  /**
   * House raw contract (cohere-nano-cpu and any custom engine with
   * format='raw'): POST the audio bytes to {baseUrl}/transcribe, expect
   * {"text": ...}. Engines detect the language themselves.
   */
  private async rawEngine(
    audio: ArrayBuffer,
    _mime: string,
    _target: VoiceLanguageId,
    t: { name: string; baseUrl: string }
  ): Promise<TranscriptionResult> {
    const res = await fetch(`${t.baseUrl.replace(/\/+$/, '')}/transcribe`, {
      method: 'POST',
      body: audio,
      signal: AbortSignal.timeout(30_000)
    })
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300)
      throw new Error(`${t.name} STT error ${res.status}: ${detail || res.statusText}`)
    }
    const body = (await res.json()) as { text?: string }
    return { text: (body.text ?? '').trim() }
  }

  /** OpenAI-compatible multipart engine: {baseUrl}/audio/transcriptions. */
  private async openaiEngine(
    audio: ArrayBuffer,
    mime: string,
    _target: VoiceLanguageId,
    t: { name: string; baseUrl: string }
  ): Promise<TranscriptionResult> {
    const form = new FormData()
    form.append('file', new Blob([audio], { type: mime }), `speech.${extFor(mime)}`)
    const res = await fetch(`${t.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(30_000)
    })
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300)
      throw new Error(`${t.name} STT error ${res.status}: ${detail || res.statusText}`)
    }
    const body = (await res.json()) as { text?: string }
    return { text: (body.text ?? '').trim() }
  }

  /** Resolve voice.customSttEngineId and dispatch on its wire format. */
  private async customEngine(
    audio: ArrayBuffer,
    mime: string,
    target: VoiceLanguageId,
    voice: VoiceSettings
  ): Promise<TranscriptionResult> {
    const engine = voice.customSttEngines.find((e) => e.id === voice.customSttEngineId)
    if (!engine) {
      throw new Error('No STT engine selected — add or pick one in Settings → Voice & Speech')
    }
    return engine.format === 'openai'
      ? this.openaiEngine(audio, mime, target, engine)
      : this.rawEngine(audio, mime, target, engine)
  }

  /**
   * Settings "Test" button — probe {baseUrl}/health from MAIN (a renderer
   * fetch would be CORS-blocked by engines without CORS headers). Reports
   * reachability + latency; sends no audio.
   */
  async testEngine(baseUrl: string): Promise<{ ok: boolean; ms: number; detail: string }> {
    const t0 = Date.now()
    try {
      const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/health`, {
        signal: AbortSignal.timeout(8_000)
      })
      const ms = Date.now() - t0
      return res.ok
        ? { ok: true, ms, detail: `healthy — ${ms} ms` }
        : { ok: false, ms, detail: `server up, /health answered ${res.status} — ${ms} ms` }
    } catch (e) {
      return { ok: false, ms: Date.now() - t0, detail: e instanceof Error ? e.message : String(e) }
    }
  }
}

/** file extension MediaRecorder's mime implies, for the upload filename */
function extFor(mime: string): string {
  return mime.includes('webm') ? 'webm' : mime.includes('ogg') ? 'ogg' : 'wav'
}
