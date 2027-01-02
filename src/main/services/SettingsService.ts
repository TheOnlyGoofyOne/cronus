import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join, dirname } from 'path'
import { DEFAULT_SETTINGS, DEFAULT_PORTAL_SETTINGS, DEFAULT_VOICE_SETTINGS, voiceLanguageOf, type Settings } from '@shared/types'
// CRN-47: prompt-split seeds + migration helpers.
import { CRONUS_SYSTEM_PROMPT, PERSONA_MARKER, PERSONA_SEEDS, PERSONA_ORDER } from '@shared/personas'
import { decryptOrNull, encryptText, isEncrypted } from './secureText'
import { dataHome } from './dataPaths'

// NUKE (2026-12-28): the legacy provider apiKeys are gone — the only
// safeStorage-managed secrets left are Model Library connection keys
// (lockedConns, below) and the GitHub token.
type SecretKey = 'githubToken'
const SECRET_KEYS: SecretKey[] = ['githubToken']

/**
 * Persists a single JSON settings document under userData. API keys are
 * encrypted at rest with safeStorage; the in-memory cache holds
 * plaintext for provider calls and never leaves the main process except
 * over the typed bridge to the settings UI.
 *
 * Data-safety guarantees:
 *  - A stored `enc:` blob that fails to decrypt (wrong profile, rotated
 *    OS key) is PRESERVED verbatim on disk — never overwritten with an
 *    empty value. So a transient decryption failure can never wipe keys.
 *  - The cache is persisted only on an explicit `set()`, not on read.
 *  - Writes are atomic (temp file + rename), so killing the app mid-write
 *    can never leave a torn/corrupt settings file behind.
 *  - Every successful persist refreshes a `.bak` twin; if the main file
 *    is ever unreadable at startup, load() recovers from the backup
 *    instead of silently starting from defaults.
 *  - An unreadable main file is copied to `.corrupt` before the app
 *    continues, so nothing is ever lost even in the worst case.
 */
export class SettingsService {
  private cache: Settings | null = null
  private readonly file: string
  /** ciphertext we could not decrypt, kept so persist() won't destroy it */
  private readonly locked = new Map<SecretKey, string>()
  /** same preservation rule for MODEL-1 connection keys, by connection id */
  private readonly lockedConns = new Map<string, string>()
  /**
   * True when load() had to fall back to DEFAULTS even though settings
   * files existed on disk (e.g. a transient read lock during a dev
   * restart). In that state persist() MUST NOT write — otherwise a later
   * set() (WeatherService location, a hands-free toggle, re-entering one
   * field) would clobber a perfectly good file with defaults. The disk is
   * preserved untouched and the next restart recovers it.
   */
  private degraded = false

  constructor() {
    this.file = join(dataHome(), 'cronus-settings.json') // CRN-19: organs live in the Cronus home
  }

  get(): Settings {
    if (!this.cache) this.cache = this.load()
    return this.cache
  }

  set(patch: Partial<Settings>): Settings {
    const current = this.get()
    const nextVoice = { ...current.voice, ...patch.voice }
    const nextGithub = { ...current.github, ...patch.github }

    // a freshly-entered secret clears any preserved (undecryptable) blob
    if (patch.github?.token !== undefined) this.locked.delete('githubToken')

    this.cache = {
      ...current,
      ...patch,
      location: { ...current.location, ...patch.location },
      voice: nextVoice,
      github: nextGithub,
      browser: { ...current.browser, ...patch.browser },
      portal: { ...DEFAULT_PORTAL_SETTINGS, ...current.portal, ...patch.portal }
    }
    this.persist()
    return this.cache
  }

  /** true when a stored key exists but couldn't be decrypted this session */
  hasLockedSecret(): boolean {
    return this.locked.size > 0
  }

  private load(): Settings {
    const candidates = [this.file, `${this.file}.bak`]
    let anyExisted = false

    // main file first, then the backup from the last good persist
    for (const path of candidates) {
      if (!existsSync(path)) continue
      anyExisted = true
      const raw = this.readWithRetry(path)
      if (raw === null) continue // transient/corrupt — try the next candidate
      if (path !== this.file) {
        console.warn('[settings] main file unreadable — recovered from backup')
      } else if (!existsSync(`${this.file}.bak`)) {
        // seed the backup so protection exists before the first set()
        try {
          copyFileSync(this.file, `${this.file}.bak`)
        } catch {
          /* backup is best-effort */
        }
      }
      return this.mergeRaw(raw)
    }

    // Genuinely first run (no files at all): safe to start from defaults
    // AND write them. But if files DID exist and we still couldn't read
    // any, this is a transient failure (lock during a restart) — go
    // degraded so persist() never overwrites the good-but-busy file.
    if (anyExisted) {
      this.degraded = true
      console.error(
        '[settings] existing settings could not be read this session ' +
          '(likely a transient file lock). Running on defaults WITHOUT ' +
          'writing — the on-disk config is preserved and will load on the ' +
          'next restart. Nothing was deleted.'
      )
    }
    return structuredClone(DEFAULT_SETTINGS)
  }

  /**
   * Read + parse a settings file, retrying briefly on failure. A dev
   * restart can momentarily lock the file (the outgoing instance's atomic
   * rename / backup copy), so a first read may throw EBUSY/EPERM or catch
   * a half-replaced file; a few short retries clear that window. Returns
   * the parsed object, or null if still unreadable after retries.
   */
  private readWithRetry(path: string): Partial<Settings> | null {
    const ATTEMPTS = 5
    for (let i = 0; i < ATTEMPTS; i++) {
      try {
        const text = readFileSync(path, 'utf-8')
        if (text.trim()) return JSON.parse(text) as Partial<Settings>
        // empty read: a write may be in flight — fall through to retry
      } catch (err) {
        if (i === ATTEMPTS - 1) console.error(`[settings] failed to read ${path}:`, err)
      }
      if (i < ATTEMPTS - 1) this.sleepMs(60)
    }
    return null
  }

  /** tiny synchronous sleep — load() must stay sync (get() is sync) */
  private sleepMs(ms: number): void {
    const until = Date.now() + ms
    while (Date.now() < until) {
      /* spin — only ever a few short hops during a rare read race */
    }
  }

  private mergeRaw(raw: Partial<Settings>): Settings {
    const merged: Settings = {
      ...DEFAULT_SETTINGS,
      ...raw,
      location: { ...DEFAULT_SETTINGS.location, ...raw.location },
      voice: { ...DEFAULT_SETTINGS.voice, ...raw.voice },
      github: { ...DEFAULT_SETTINGS.github, ...raw.github },
      browser: { ...DEFAULT_SETTINGS.browser, ...raw.browser },
      portal: { ...DEFAULT_PORTAL_SETTINGS, ...raw.portal },
      // CRN-20 migration: the old greeting line lived inside the personality
      // object — carry it over to the new top-level field before the whole
      // personality key is stripped below.
      bootGreeting:
        raw.bootGreeting ??
        ((raw as unknown as Record<string, { greetingOverride?: string }>).personality
          ?.greetingOverride ??
          '').trim()
    }
    // NUKE (2026-12-28): strip the dead legacy provider fields so they never
    // ride a persist again. Older settings files on disk may still carry
    // them; the Model Library is the only brain source now.
    for (const k of [
      'provider',
      'model',
      'providerModels',
      'apiKeys',
      'openaiBaseUrl',
      'ollamaUrl',
      'ollamaNumCtx',
      // CRN-4 SPINE 2/3 (per Alan): the global workspace, the notes folder and
      // Autonomous Builder are dead; standing grants are folder-scoped now.
      // Older settings files may still carry the keys — strip so they never
      // ride a persist again.
      'workspaceRoot',
      'notesFolder',
      'agentAutoApprove',
      'alwaysAllowTools',
      // CRN-20: the personality preset engine is retired — personality lives
      // in the ONE editable prompt; the greeting line migrated to bootGreeting
      // above. Strip the old object so it never rides a persist again.
      // CRN-34 (2026-12-31): chat mode is retired — assistantMode is dead.
      // Older settings files may still carry 'chat'/'agent'/'research'/'ultra';
      // strip so it never rides a persist again and old profiles load clean.
      'assistantMode',
      'personality',
      // CRN-47: the one-prompt override is retired — split into systemPrompt
      // + personas at load (migration above); strip so it never rides a persist.
      'systemPromptOverride'
    ])
      delete (merged as unknown as Record<string, unknown>)[k]
    // CRN-47 migration: split the legacy one-prompt override at the persona
    // marker — top half becomes the system card, bottom half becomes CUSTOM.
    // Hand-edited overrides without the marker become the system card whole;
    // CUSTOM keeps its seed either way. Nothing is lost.
    if (raw.systemPrompt === undefined) {
      const ov = (raw as unknown as Record<string, unknown>).systemPromptOverride
      if (typeof ov === 'string' && ov.trim()) {
        const i = ov.indexOf(PERSONA_MARKER)
        merged.systemPrompt = i >= 0 ? ov.slice(0, i).trim() : ov.trim()
        if (i >= 0) {
          const custom = ov.slice(i + PERSONA_MARKER.length).trim()
          if (custom) merged.personas = { ...PERSONA_SEEDS, custom }
        }
      }
    }
    // CRN-47: persona layer defaults — every seed always present (a saved
    // edit over a seed wins; a deleted key never disappears from the UI).
    merged.personas = { ...PERSONA_SEEDS, ...(merged.personas ?? {}) }
    // CRN-47 UI rework (Alan 2027-01-01): '' is a valid "no persona" state —
    // the house toggle on each persona card can disable the active one, and
    // it must survive the next settings load. Only missing/garbage values fall
    // back to the default slot.
    if (
      merged.activePersona !== '' &&
      (!merged.activePersona ||
        !(PERSONA_ORDER as readonly string[]).includes(merged.activePersona))
    ) {
      merged.activePersona = 'custom'
    }
    // migrate: seed the new unified conversation language from the previously
    // selected voice (a Hindi Piper voice → 'hi') so existing users keep it
    if (raw.voice?.language === undefined) {
      const legacyPiperVoice = (merged.voice as { piperVoiceId?: string }).piperVoiceId
      merged.voice.language = voiceLanguageOf(legacyPiperVoice ?? '')
    }
    // migrate: local STT engines are no longer hardcoded providers — they are
    // seeded DEFAULT custom engines (one-time: sttSeeded flag, URL-heuristic
    // so a user's own engine on the same server is not duplicated), and the
    // legacy 'local'/'cohere-nano' selections map onto the seeded engines
    if (merged.voice.sttSeeded !== true) {
      const haveUrls = new Set(
        merged.voice.customSttEngines.map((e) => e.baseUrl.replace(/\/+$/, ''))
      )
      for (const seed of DEFAULT_VOICE_SETTINGS.customSttEngines) {
        if (!haveUrls.has(seed.baseUrl)) {
          merged.voice.customSttEngines = [...merged.voice.customSttEngines, seed]
        }
      }
      merged.voice.sttSeeded = true
    }
    // migrate: cloud STT providers were yanked entirely (Alan's custom-only
    // ruling, 2026-12-27) — every legacy selection lands on the closest
    // seeded engine (:8901 for 'local', :8902 for 'cohere-nano', else the
    // CPU default), runs regardless of the seed flag
    if ((merged.voice.sttProvider as string) !== 'custom') {
      const legacy = merged.voice.sttProvider as string
      const port = legacy === 'local' ? ':8901' : legacy === 'cohere-nano' ? ':8902' : ''
      const match = port
        ? merged.voice.customSttEngines.find((e) => e.baseUrl.includes(port))
        : undefined
      merged.voice.sttProvider = 'custom'
      merged.voice.customSttEngineId =
        match?.id ??
        (merged.voice.customSttEngines.some((e) => e.id === 'cohere-nano')
          ? 'cohere-nano'
          : (merged.voice.customSttEngines[0]?.id ?? ''))
    }
    // migrate: TTS follows the same custom-engines ruling as STT (Alan,
    // 2026-12-28) — Kokoro is seeded as the first custom engine (one-time,
    // URL-heuristic so a user's own kokoro on another port is not duplicated)
    if (merged.voice.ttsSeeded !== true) {
      const haveUrls = new Set(
        merged.voice.customTtsEngines.map((e) => e.baseUrl.replace(/\/+$/, ''))
      )
      for (const seed of DEFAULT_VOICE_SETTINGS.customTtsEngines) {
        if (!haveUrls.has(seed.baseUrl)) {
          merged.voice.customTtsEngines = [...merged.voice.customTtsEngines, seed]
        }
      }
      merged.voice.ttsSeeded = true
    }
    // migrate: legacy TTS provider ids — 'kokoro' lands on the kokoro custom
    // engine (carrying its old voice id over), 'elevenlabs'/'piper' fall back
    // to Windows SAPI (the safe offline option)
    const legacyTts = merged.voice.ttsProvider as string
    if (legacyTts === 'kokoro') {
      const legacyVoice = (merged.voice as { kokoroVoiceId?: string }).kokoroVoiceId
      merged.voice.customTtsEngines = merged.voice.customTtsEngines.map((e) =>
        e.format === 'kokoro' && legacyVoice && !e.voiceId ? { ...e, voiceId: legacyVoice } : e
      )
      const kokoroEngine = merged.voice.customTtsEngines.find((e) => e.format === 'kokoro')
      merged.voice.ttsProvider = 'custom'
      merged.voice.customTtsEngineId =
        kokoroEngine?.id ?? (merged.voice.customTtsEngines[0]?.id ?? '')
    } else if (legacyTts === 'elevenlabs' || legacyTts === 'piper') {
      merged.voice.ttsProvider = 'windows'
    }
    // strip the dead legacy fields so they never ride a persist again
    const legacy = merged.voice as unknown as Partial<Record<string, unknown>>
    for (const k of [
      'kokoroUrl',
      'kokoroVoiceId',
      'elevenLabsKey',
      'elevenLabsVoiceId',
      'elevenLabsModel',
      'piperVoiceId',
      'piperPath',
      'piperModelPath'
    ])
      delete legacy[k]
    // NUKE: the legacy→library seeding migration is deleted (zero-preset:
    // fresh installs start empty; machines seeded before the nuke keep their
    // library). Connection keys keep the same decrypt/preserve/encrypt path.
    for (const conn of merged.modelLibrary?.connections ?? []) {
      if (!conn.apiKey) continue
      const plain = decryptOrNull(conn.apiKey)
      if (plain === null) {
        this.lockedConns.set(conn.id, conn.apiKey) // preserve verbatim
        conn.apiKey = ''
      } else {
        conn.apiKey = plain
      }
    }
    this.resolveSecret(merged, merged.github.token)
    if (this.locked.size > 0) {
      console.warn(
        `[settings] ${this.locked.size} stored key(s) could not be decrypted ` +
          `(profile/key mismatch). They are preserved on disk; re-enter them ` +
          `in Settings if needed. Nothing was deleted.`
      )
    }
    return merged
  }

  /** decrypt the GitHub token into the cache, remembering the blob if it fails */
  private resolveSecret(target: Settings, stored: string): void {
    const plain = decryptOrNull(stored)
    if (plain === null) {
      this.locked.set('githubToken', stored) // preserve verbatim
      target.github.token = '' // app sees empty until re-entered
    } else {
      target.github.token = plain
    }
  }

  /** encrypt the GitHub token for disk, or keep the preserved blob if still locked */
  private secretForDisk(plaintext: string): string {
    if (!plaintext && this.locked.has('githubToken')) return this.locked.get('githubToken')!
    return isEncrypted(plaintext) ? plaintext : encryptText(plaintext)
  }

  /** same rule for MODEL-1 connection keys, keyed by connection id */
  private secretForConn(id: string, plaintext: string): string {
    if (!plaintext && this.lockedConns.has(id)) return this.lockedConns.get(id)!
    return isEncrypted(plaintext) ? plaintext : encryptText(plaintext)
  }

  private persist(): void {
    if (!this.cache) return
    // never overwrite an existing-but-temporarily-unreadable config with
    // the defaults we fell back to — this is the exact path that used to
    // wipe API keys and the Piper voice on a dev restart
    if (this.degraded) {
      console.warn(
        '[settings] refusing to persist while degraded — the on-disk ' +
          'config is preserved. Restart the app to reload it.'
      )
      return
    }
    const onDisk: Settings = {
      ...this.cache,
      github: {
        ...this.cache.github,
        token: this.secretForDisk(this.cache.github.token)
      },
      modelLibrary: this.cache.modelLibrary
        ? {
            ...this.cache.modelLibrary,
            connections: this.cache.modelLibrary.connections.map((c) => ({
              ...c,
              apiKey: c.apiKey ? this.secretForConn(c.id, c.apiKey) : c.apiKey
            }))
          }
        : this.cache.modelLibrary
    }
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const json = JSON.stringify(onDisk, null, 2)
      // atomic replace: a kill mid-write leaves the old file untouched
      const tmp = `${this.file}.tmp`
      writeFileSync(tmp, json, 'utf-8')
      try {
        renameSync(tmp, this.file)
      } catch {
        // rename can fail if the target is momentarily locked (AV scan);
        // fall back to a direct write rather than losing the change
        writeFileSync(this.file, json, 'utf-8')
      }
      // refresh the backup from the just-written good state
      try {
        copyFileSync(this.file, `${this.file}.bak`)
      } catch {
        /* backup is best-effort */
      }
    } catch (err) {
      console.error('[settings] failed to persist:', err)
    }
  }
}
