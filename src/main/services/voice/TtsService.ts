import { app } from 'electron'
import { execFile } from 'child_process'
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  existsSync
} from 'fs'
import { basename, join } from 'path'
import { createHash, randomUUID } from 'crypto'
import type { CustomTtsEngine, SynthesisResult, VoiceSettings } from '@shared/types'
import type { SettingsService } from '../SettingsService'

/**
 * Text-to-speech — CUSTOM ENGINES + two survivors (Alan's ruling,
 * 2026-12-28, same doctrine as STT): ElevenLabs and Piper are gone. What's
 * left:
 *  - windows  — SAPI via PowerShell; zero-setup offline fallback
 *  - cosyvoice — the built-in GPU Sasha mouth (:8001, OpenAI-compatible)
 *  - custom   — resolve voice.customTtsEngineId against voice.customTtsEngines
 *               (seeded Kokoro + whatever the user adds, e.g. Pocket TTS)
 * Three custom wire formats:
 *  - kokoro — POST {baseUrl}/v1/audio/speech JSON {input, voice} → {data: base64 wav}
 *  - openai — POST {baseUrl}/v1/audio/speech JSON {input, voice} → raw wav bytes
 *  - pocket — multipart POST {baseUrl}/tts (text + voice_wav/voice_url) → raw wav bytes
 * The renderer decodes the returned buffer with WebAudio and drives the
 * orb's speaking amplitude from an AnalyserNode.
 */
export class TtsService {
  constructor(private readonly settings: SettingsService) {}

  async synthesize(text: string): Promise<SynthesisResult> {
    const clean = text.trim()
    if (!clean) return { data: new ArrayBuffer(0), mime: 'audio/wav' }

    const voice = this.settings.get().voice
    // Reuse previously-synthesized audio for identical lines (the launch
    // greeting, acknowledgements, repeated phrases). Keyed by the exact
    // engine + voice so switching voices never returns stale audio.
    const ext = 'wav'
    const key = this.cacheKey(clean, voice.ttsProvider, voice)
    const cached = this.readCache(key, ext)
    if (cached) return cached

    let result: SynthesisResult
    switch (voice.ttsProvider) {
      case 'cosyvoice':
        result = await this.cosyVoice(clean, voice)
        break
      case 'custom':
        result = await this.customTts(clean, voice)
        break
      case 'windows':
      default:
        result = await this.windowsSapi(clean)
        break
    }
    this.writeCache(key, ext, clean, result)
    return result
  }

  // ── synthesis cache (LRU, size-capped) ─────────────────────────────────────

  /** longest line we bother caching — repeated lines are short; unique long
   *  replies rarely recur and would just churn the cache */
  private static readonly CACHE_MAX_TEXT = 600
  private static readonly CACHE_MAX_BYTES = 40 * 1024 * 1024
  private static readonly CACHE_MAX_FILES = 400

  private cacheDir(): string {
    const dir = join(app.getPath('userData'), 'tts-cache')
    mkdirSync(dir, { recursive: true })
    return dir
  }

  private cacheKey(text: string, provider: string, voice: VoiceSettings): string {
    // engine + voice id MUST be in the key for every provider that has one —
    // 2026-12-25 gap found prepping the config-truth test: kokoro/cosy fell
    // through to 'sapi', so switching voices + repeating a short line
    // returned STALE audio from the old voice.
    const id =
      provider === 'cosyvoice'
        ? voice.cosyVoiceId
        : provider === 'custom'
          ? (() => {
              const e = voice.customTtsEngines.find((x) => x.id === voice.customTtsEngineId)
              return e ? `${e.id}:${e.voiceId}` : voice.customTtsEngineId
            })()
          : 'sapi'
    return createHash('sha1').update(`${provider}|${id}|wav|${text}`).digest('hex')
  }

  private readCache(key: string, ext: string): SynthesisResult | null {
    const file = join(this.cacheDir(), `${key}.${ext}`)
    if (!existsSync(file)) return null
    try {
      const data = readFileSync(file)
      const now = new Date() // touch mtime → LRU keeps hot lines
      try {
        utimesSync(file, now, now)
      } catch {
        /* touch is best-effort */
      }
      return { data: bufferToArrayBuffer(data), mime: 'audio/wav' }
    } catch {
      return null
    }
  }

  private writeCache(key: string, ext: string, text: string, result: SynthesisResult): void {
    if (text.length > TtsService.CACHE_MAX_TEXT) return
    if (result.data.byteLength === 0) return
    try {
      writeFileSync(join(this.cacheDir(), `${key}.${ext}`), Buffer.from(result.data))
      this.enforceCacheCap()
    } catch {
      /* cache is best-effort — never let it break playback */
    }
  }

  /** evict oldest files until under the size/count caps */
  private enforceCacheCap(): void {
    try {
      const dir = this.cacheDir()
      const files = readdirSync(dir).map((name) => {
        const st = statSync(join(dir, name))
        return { path: join(dir, name), size: st.size, mtime: st.mtimeMs }
      })
      let total = files.reduce((s, f) => s + f.size, 0)
      if (total <= TtsService.CACHE_MAX_BYTES && files.length <= TtsService.CACHE_MAX_FILES) return
      files.sort((a, b) => a.mtime - b.mtime) // oldest first
      let count = files.length
      for (const f of files) {
        if (total <= TtsService.CACHE_MAX_BYTES && count <= TtsService.CACHE_MAX_FILES) break
        try {
          unlinkSync(f.path)
          total -= f.size
          count--
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }

  /**
   * CosyVoice — the built-in GPU mouth (OpenAI-compatible /v1/audio/speech
   * API). Voice ids are file pairs in the engine's voices dir (e.g. 'sasha').
   */
  private async cosyVoice(text: string, voice: VoiceSettings): Promise<SynthesisResult> {
    const baseUrl = (voice.cosyUrl || 'http://127.0.0.1:8001').replace(/\/+$/, '')
    const res = await fetch(`${baseUrl}/v1/audio/speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        input: text,
        voice: voice.cosyVoiceId || 'sasha',
        response_format: 'wav'
      }),
      signal: AbortSignal.timeout(60_000)
    })
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300)
      throw new Error(`CosyVoice error ${res.status}: ${detail || res.statusText}`)
    }
    return { data: await res.arrayBuffer(), mime: 'audio/wav' }
  }

  /**
   * Local voice-catalog listing for the settings dropdown (2026-12-31, Alan:
   * "any way to ping the model for its voices available and populate a drop
   * down list?"). The Kyutai server exposes no voices endpoint, but the
   * catalog is a plain folder on this machine — Pocket TTS voices live in
   * D:\Running_Tools\pocket-tts\voices (mounted at /voices in the container).
   * dirHint lets the renderer steer (e.g. the folder of the current voiceId
   * path); without it we fall back to the house Pocket TTS catalog.
   */
  listCatalogVoices(dirHint?: string): { name: string; path: string }[] {
    const fallback = 'D:\\Running_Tools\\pocket-tts\\voices'
    const dir = dirHint && existsSync(dirHint) ? dirHint : fallback
    if (!existsSync(dir)) return []
    const out: { name: string; path: string }[] = []
    try {
      const files = readdirSync(dir).filter((f) => /\.(safetensors|wav)$/i.test(f))
      const stems = new Set(
        files
          .filter((f) => f.toLowerCase().endsWith('.safetensors'))
          .map((f) => f.replace(/\.safetensors$/i, '').toLowerCase())
      )
      for (const f of files) {
        const isSt = f.toLowerCase().endsWith('.safetensors')
        // a raw ref wav whose frozen safetensors sibling exists is plumbing,
        // not a pickable voice — hide it so the chip row shows real voices only
        if (!isSt && stems.has(f.replace(/\.wav$/i, '').toLowerCase())) continue
        const full = join(dir, f)
        try {
          if (!statSync(full).isFile()) continue
        } catch {
          continue
        }
        out.push({ name: f.replace(/\.(safetensors|wav)$/i, ''), path: full })
      }
    } catch {
      return []
    }
    // safetensors (frozen, instant-load) first, raw refs after
    out.sort((a, b) => {
      const sa = a.path.toLowerCase().endsWith('.safetensors') ? 0 : 1
      const sb = b.path.toLowerCase().endsWith('.safetensors') ? 0 : 1
      return sa !== sb ? sa - sb : a.name.localeCompare(b.name)
    })
    return out
  }

  /** Resolve voice.customTtsEngineId and dispatch on its wire format. */
  private async customTts(text: string, voice: VoiceSettings): Promise<SynthesisResult> {
    const engine = voice.customTtsEngines.find((e) => e.id === voice.customTtsEngineId)
    if (!engine) {
      throw new Error('No voice engine selected — add or pick one in Settings → Voice & Speech')
    }
    switch (engine.format) {
      case 'pocket':
        return this.pocketEngine(text, engine)
      case 'kokoro':
        return this.kokoroEngine(text, engine)
      case 'openai':
      default:
        return this.openaiEngine(text, engine)
    }
  }

  /** Kokoro wire — the fast CPU mouth (:8002). JSON in, base64 wav out. */
  private async kokoroEngine(text: string, e: CustomTtsEngine): Promise<SynthesisResult> {
    const base = e.baseUrl.replace(/\/+$/, '')
    const res = await fetch(`${base}/v1/audio/speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: text, voice: e.voiceId || 'af_heart' }),
      signal: AbortSignal.timeout(60_000)
    })
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300)
      throw new Error(`${e.name} TTS error ${res.status}: ${detail || res.statusText}`)
    }
    const body = (await res.json()) as { data?: string }
    const b64 = body.data ?? ''
    const data = b64
      ? (Buffer.from(b64, 'base64').buffer as ArrayBuffer)
      : new ArrayBuffer(0)
    return { data, mime: 'audio/wav' }
  }

  /** OpenAI-compatible wire — JSON in, raw wav bytes out (CosyVoice style). */
  private async openaiEngine(text: string, e: CustomTtsEngine): Promise<SynthesisResult> {
    const base = e.baseUrl.replace(/\/+$/, '')
    const res = await fetch(`${base}/v1/audio/speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        input: text,
        voice: e.voiceId || 'sasha',
        response_format: 'wav'
      }),
      signal: AbortSignal.timeout(60_000)
    })
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300)
      throw new Error(`${e.name} TTS error ${res.status}: ${detail || res.statusText}`)
    }
    return { data: await res.arrayBuffer(), mime: 'audio/wav' }
  }

  /**
   * Pocket TTS wire (Kyutai Pocket TTS 100M, :8094, CPU-only) — MULTIPART
   * POST /tts with a `text` part plus the voice: a local .safetensors state
   * or .wav reference rides as the `voice_wav` file upload; anything else
   * (preset name like 'vera', or an http(s) wav URL) rides as `voice_url`.
   * Raw wav bytes come back. Same hand-built contract as the Oscar proxy.
   */
  private async pocketEngine(text: string, e: CustomTtsEngine): Promise<SynthesisResult> {
    const base = e.baseUrl.replace(/\/+$/, '')
    const form = new FormData()
    form.append('text', text)
    const vid = e.voiceId.trim()
    if (vid && /\.(safetensors|wav)$/i.test(vid)) {
      if (!existsSync(vid)) {
        throw new Error(`${e.name}: voice file not found — ${vid}`)
      }
      const bytes = readFileSync(vid)
      form.append(
        'voice_wav',
        new Blob([bytes], { type: 'application/octet-stream' }),
        basename(vid)
      )
    } else if (vid) {
      form.append('voice_url', vid)
    }
    const res = await fetch(`${base}/tts`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(60_000)
    })
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300)
      throw new Error(`${e.name} TTS error ${res.status}: ${detail || res.statusText}`)
    }
    return { data: await res.arrayBuffer(), mime: 'audio/wav' }
  }

  private windowsSapi(text: string): Promise<SynthesisResult> {
    const textFile = this.tempFile('txt')
    const outFile = this.tempFile('wav')
    // text goes through a temp file so quoting can never break the command
    writeFileSync(textFile, text, 'utf-8')
    const script = [
      'Add-Type -AssemblyName System.Speech;',
      '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;',
      `$s.SetOutputToWaveFile('${outFile.replace(/'/g, "''")}');`,
      `$t = Get-Content -Raw -Encoding UTF8 '${textFile.replace(/'/g, "''")}';`,
      '$s.Rate = 1;',
      '$s.Speak($t);',
      '$s.Dispose();'
    ].join(' ')

    return new Promise((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, timeout: 30_000 },
        (err) => {
          rmSync(textFile, { force: true })
          if (err) {
            rmSync(outFile, { force: true })
            return reject(new Error(`Windows TTS failed: ${err.message}`))
          }
          try {
            const data = readFileSync(outFile)
            rmSync(outFile, { force: true })
            resolve({ data: bufferToArrayBuffer(data), mime: 'audio/wav' })
          } catch (readErr) {
            reject(readErr instanceof Error ? readErr : new Error(String(readErr)))
          }
        }
      )
    })
  }

  private tempFile(ext: string): string {
    const dir = join(app.getPath('temp'), 'cronus-tts')
    mkdirSync(dir, { recursive: true })
    return join(dir, `${randomUUID()}.${ext}`)
  }
}

function bufferToArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer
}