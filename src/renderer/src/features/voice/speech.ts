/** Text utilities for the voice pipeline. */

// emoji / pictographic ranges — spoken engines mangle these, so drop them
const EMOJI_RE =
  /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}]/gu

/** Strip markdown and other unspeakable syntax before TTS. */
export function toSpeakable(text: string): string {
  return (
    text
      // reasoning models (via Ollama) leak <think>…</think> chain-of-thought —
      // the provider strips it, but never let a stray tag reach the voice engine
      .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
      .replace(/<\/?think>/gi, ' ')
      .replace(/```[\s\S]*?```/g, ' Code block omitted. ') // fenced code
      .replace(/`([^`]+)`/g, '$1') // inline code → its text
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ') // images → nothing
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // links → link text only
      .replace(/https?:\/\/\S+/g, 'link') // bare URLs → "link"
      .replace(/^\s{0,3}#{1,6}\s+/gm, '') // heading markers
      .replace(/^\s*>\s?/gm, '') // blockquote markers
      .replace(/^(\s*(?:[-*+•]|\d+[.)])\s+[^\n]*[^\s.!?,;:…])$/gm, '$1.') // list items end like sentences
      .replace(/^\s*[-*+•]\s+/gm, '') // bullet list markers
      .replace(/^\s*\d+\.\s+/gm, '') // numbered list markers
      .replace(/^\s*\|.*\|\s*$/gm, ' ') // table rows
      .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1') // bold/italic/strike
      .replace(/[*_#>|`~]+/g, ' ') // any stray markers
      .replace(EMOJI_RE, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{2,}/g, '. ') // paragraph breaks → sentence pause
      .replace(/([^\s.!?,;:…—–-])\n/g, '$1,\n') // unpunctuated line ends → brief comma pause
      .replace(/\n/g, ' ')
      .replace(/\s+([.,!?;:])/g, '$1') // tidy spacing before punctuation
      .replace(/([.!?])\s*\.+/g, '$1') // collapse doubled sentence-ends
      .replace(/\s+/g, ' ')
      .trim()
  )
}

/** What kind of break ended a speech chunk — drives the pause after it. */
export type ChunkBoundary = 'paragraph' | 'line' | 'sentence' | 'flush'

/**
 * Silence to insert after a chunk, in ms, modeled on human pacing:
 * paragraphs get a full breath, headings announce and settle, questions
 * hang slightly longer than statements, commas barely register. Longer
 * sentences earn a longer breath, and ±15% jitter keeps the rhythm from
 * sounding metronomic.
 */
export function pauseAfterMs(raw: string, boundary: ChunkBoundary): number {
  const text = raw.trimEnd()
  let base: number
  if (boundary === 'paragraph') base = 650
  else if (/^\s{0,3}#{1,6}\s/.test(raw)) base = 550
  else if (boundary === 'line') base = 320
  else base = punctuationPause(text)
  const words = text.split(/\s+/).length
  const scaled = base + Math.min(150, words * 5)
  return Math.round(scaled * (0.85 + Math.random() * 0.3))
}

function punctuationPause(text: string): number {
  const bare = text.replace(/["')\]]+$/, '')
  if (bare.endsWith('...') || bare.endsWith('…')) return 600 // trailing off
  switch (bare.slice(-1)) {
    case '?':
      return 480
    case '!':
      return 410
    case '।': // Devanagari danda — a full stop in Hindi
    case '॥':
      return 360
    case '.':
      return 360
    case ':':
      return 300
    case ';':
      return 280
    case ',':
      return 190
    default:
      return 240 // cut mid-thought (flush) — just a beat
  }
}

const LIST_ITEM_RE = /^\s*(?:[-*+•]|\d+[.)])\s/

// Latin forms of the wake word. Whisper mishears "Cronus" constantly — cosmus,
// kozmos, cronuss, gosmos, "cos mos", "cause mos"… — and a rigid alternation
// (cronus|kosmos|…) let every near-miss slip through as "not addressed", so the
// user had to repeat themselves. Instead we match the STABLE consonant skeleton
// the way the Devanagari matcher below does: an initial hard-C sound ([ckg]),
// an s/z, an m, then an optional closing s/z — with the vowels and an optional
// t/space/hyphen in the middle left loose. Anchored + a trailing word boundary
// so "customs", "cosmic", "gizmos", "cosmetic" don't false-trigger.
// Alan's ask (Dec 20): the wake word should be HER name, not theirs — so we
// also accept "Sasha". Same skeleton discipline, but the stable consonants of
// "Sasha" are s – s/sh/z – h – s/sh/z – a: the h sits in the MIDDLE of the
// name (Sasha = S-a-s-h-a), so the skeleton is s[aszʃ][aszʃh][aszʃh]a. Tested:
// "Sasha"/"sasha"/"Sazha" match; "sass this", "assassin", "sausage" don't.
// (Gotcha logged: my first attempt put the h at the END of the skeleton —
// 14/14 tests caught it before ship.)
const WAKE_RE =
  /^\s*(?:hey|hi|ok|okay|yo|so|um|uh|hello|हे|अरे|ओके)?[,\s]*(?:(?:[ckg]o[sz]t?[-\s]?m[ou][sz]?s?)|(?:s[aszʃ][aszʃh][aszʃh]a))[\s,!.?।'’]*/i

// When transcribing Hindi, Whisper writes the spoken English "Cronus" in
// Devanagari and the exact vowel signs vary wildly (क्रोनस, कोसमोस, कॉस्मॉस,
// कॉज़मॉस, कासमास…). Rather than enumerate spellings, match the STABLE consonant
// skeleton क–[स/श/ष/ज]–म–[स/श/ष/ज] with any combining marks between/after.
const DVM = '[\\u0900-\\u0903\\u093C\\u093E-\\u094F]' // Devanagari combining marks
const DEVA_WAKE_RE = new RegExp(
  // up to two short leading interjections (अरे/हाँ/ओके/नमस्ते…) then the
  // क–स–म–स consonant skeleton (क or ग — Whisper wobbles on the hard C).
  // The prefix class spans the whole block incl. combining marks (हाँ has ँ).
  `^\\s*(?:[\\u0900-\\u097F]{1,8}[\\s,।]+){0,2}[कग]${DVM}*[सशषज]${DVM}*म${DVM}*[सशषज]${DVM}*[\\s,।!.?]*`
)

/**
 * Hands-free wake check: the utterance must address Cronus.
 * Returns the command with the wake phrase stripped, or null.
 */
export function extractWakeCommand(transcript: string): string | null {
  const match = WAKE_RE.exec(transcript) ?? DEVA_WAKE_RE.exec(transcript)
  if (!match) return null
  return transcript.slice(match[0].length).trim()
}

/** the "Yes?"/"जी?" prompt echoing back into the mic — ignore as a follow-up */
const ECHO_RE = /^(yes|yeah|yep|ok|okay|जी|हाँ|हां|हा)[.!?।]?$/i

const ECHO_WINDOW_MS = 30_000

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[।॥.!?,;:"'“”‘’()\-–—]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
}

/**
 * Content-based echo detection. The mic inevitably picks up the assistant's
 * own TTS (AEC is imperfect for WebAudio output), but we KNOW what it said —
 * so instead of blindly dropping every segment that overlaps playback (which
 * also swallowed the user's real speech and made hands-free feel deaf at the
 * wrong moment), we transcribe and drop only transcripts whose words mostly
 * match recently spoken text. Genuine user speech over playback passes
 * through — enabling wake-word barge-in.
 */
export class EchoTracker {
  private entries: { tokens: string[]; at: number }[] = []

  /** record text the assistant is about to speak */
  note(text: string): void {
    const tokens = tokenize(text)
    const cutoff = Date.now() - ECHO_WINDOW_MS
    this.entries = this.entries.filter((e) => e.at >= cutoff)
    if (tokens.length) this.entries.push({ tokens, at: Date.now() })
  }

  /** does this transcript look like our own speech leaking back in? */
  isEcho(transcript: string): boolean {
    const tokens = tokenize(transcript)
    if (tokens.length === 0) return true // captured noise → nothing to act on
    const cutoff = Date.now() - ECHO_WINDOW_MS
    const spoken = new Set<string>()
    for (const e of this.entries) {
      if (e.at >= cutoff) for (const t of e.tokens) spoken.add(t)
    }
    if (spoken.size === 0) return false
    let hits = 0
    for (const t of tokens) if (spoken.has(t)) hits++
    // 1-2 words must ALL be recently-spoken to count as echo; longer
    // transcripts count as echo when they're mostly our own words
    return tokens.length <= 2 ? hits === tokens.length : hits / tokens.length >= 0.6
  }
}

export type HandsFreeAction =
  | { kind: 'ignore' }
  | { kind: 'prompt' } // bare "Cronus" → answer "Yes?" and open a follow-up window
  | { kind: 'command'; text: string }

/**
 * Decide what a hands-free transcript means. `inFollowUp` is true when we just
 * answered a bare "Cronus" with "Yes?" — in that window the next utterance is
 * the command even without the wake word (the VAD usually splits "Cronus …
 * command" into two segments). The "Yes?" echo is ignored so it doesn't get
 * mistaken for the command.
 */
export function resolveHandsFree(transcript: string, inFollowUp: boolean): HandsFreeAction {
  const wake = extractWakeCommand(transcript)
  if (wake === null) {
    if (!inFollowUp) return { kind: 'ignore' }
    const t = transcript.trim()
    if (!t || ECHO_RE.test(t)) return { kind: 'ignore' } // echo/empty → keep waiting
    return { kind: 'command', text: t }
  }
  return wake ? { kind: 'command', text: wake } : { kind: 'prompt' }
}

/**
 * Accumulates streaming deltas and emits complete sentences. The first
 * sentence is released early so speech starts fast; later ones batch a
 * little larger so playback sounds natural.
 */
export class SentenceChunker {
  private buffer = ''
  private emitted = 0

  constructor(private readonly emit: (sentence: string, boundary: ChunkBoundary) => void) {}

  add(delta: string): void {
    this.buffer += delta
    const minLen = this.emitted === 0 ? 24 : 60

    for (;;) {
      const cut = this.findCut(minLen)
      if (!cut) break
      const sentence = this.buffer.slice(0, cut.at).trim()
      this.buffer = this.buffer.slice(cut.at)
      if (sentence) {
        this.emitted++
        this.emit(sentence, cut.boundary)
      }
    }
  }

  flush(): void {
    const rest = this.buffer.trim()
    this.buffer = ''
    this.emitted = 0
    if (rest) this.emit(rest, 'flush')
  }

  reset(): void {
    this.buffer = ''
    this.emitted = 0
  }

  private findCut(minLen: number): { at: number; boundary: ChunkBoundary } | null {
    // never split inside an unclosed code fence — wait for it to close
    const fences = (this.buffer.match(/```/g) ?? []).length
    if (fences % 2 === 1) return null

    // line breaks are the strongest pause signal: \n\n is a paragraph,
    // a single \n a list item or heading line
    const nl = /\n/g
    let brk: RegExpExecArray | null
    while ((brk = nl.exec(this.buffer)) !== null) {
      // a run touching the buffer's end may still be growing — wait for
      // the next delta to learn whether this is \n or \n\n
      const next = this.buffer[brk.index + 1]
      if (next === undefined) break
      // paragraphs and completed list items are always their own chunks —
      // batching them makes distinct thoughts read as one continuous run
      const lineStart = this.buffer.lastIndexOf('\n', brk.index - 1) + 1
      const isListItem = LIST_ITEM_RE.test(this.buffer.slice(lineStart, brk.index))
      const isParagraph = next === '\n'
      if (brk.index < (isListItem || isParagraph ? 12 : minLen)) continue
      if (isParagraph) return { at: brk.index + 2, boundary: 'paragraph' }
      return { at: brk.index + 1, boundary: 'line' }
    }

    // sentence enders: Latin .!?… plus the Devanagari danda ।/॥ (Hindi). The
    // danda may or may not be followed by whitespace, so it also ends a chunk
    // on its own.
    const re = /(?:[.!?…][)"']?(?:\s|$)|[।॥]\s*)/g
    let match: RegExpExecArray | null
    while ((match = re.exec(this.buffer)) !== null) {
      const end = match.index + match[0].length
      if (end < minLen || end >= this.buffer.length) continue
      // never split inside a list item — it stays whole until its
      // newline arrives and the line cut above takes it as one chunk
      const lineStart = this.buffer.lastIndexOf('\n', match.index) + 1
      if (LIST_ITEM_RE.test(this.buffer.slice(lineStart, match.index))) continue
      return { at: end, boundary: 'sentence' }
    }

    // nothing spoken yet: cut at the first clause boundary so audio can
    // start while the rest of the sentence is still streaming in
    if (this.emitted === 0) {
      const clause = /[,;:—–][)"']?\s/g
      let cm: RegExpExecArray | null
      while ((cm = clause.exec(this.buffer)) !== null) {
        const end = cm.index + cm[0].length
        if (end < 12 || end >= this.buffer.length) continue
        const lineStart = this.buffer.lastIndexOf('\n', cm.index) + 1
        if (LIST_ITEM_RE.test(this.buffer.slice(lineStart, cm.index))) continue
        return { at: end, boundary: 'sentence' }
      }
    }
    return null
  }
}
