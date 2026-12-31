import { readFile, stat } from 'fs/promises'
import { extname } from 'path'
import type { CardLoadResult } from '@shared/tools'
import { CARD_KIND_BY_EXT, MAX_HTML_BYTES } from './tools/cardTools'
import { resolveUserPath } from './userPaths'

/**
 * CRN-9 M1 — card file delivery for `show_card`.
 *
 * The renderer asks for the file the agent displayed; this service reads it
 * and returns text or a data URL. html rides as TEXT (the renderer puts it in
 * a sandboxed srcdoc iframe — fully origin-isolated). Never fail quiet: every
 * error rejects with a human-readable message the card shows verbatim.
 *
 * Caps: text kinds (html/md/csv) at 2 MB; binary kinds (image/audio/pdf) at
 * 64 MB. xlsx/xls are metadata-only in M1 (SheetJS preview = M2).
 */

const MAX_TEXT_BYTES = 2 * 1024 * 1024
const MAX_BINARY_BYTES = 64 * 1024 * 1024

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.avi': 'video/x-msvideo',
  '.pdf': 'application/pdf'
}

export class CardService {
  async load(absPath: string): Promise<CardLoadResult> {
    const p = resolveUserPath(String(absPath ?? ''))
    if (!p) throw new Error('show_card: no path given.')

    let st: Awaited<ReturnType<typeof stat>>
    try {
      st = await stat(p)
    } catch {
      throw new Error(`Card file not found: ${p}`)
    }
    if (st.isDirectory()) {
      throw new Error(`Card path is a folder, not a file: ${p}`)
    }

    const ext = extname(p).toLowerCase()
    const kind = CARD_KIND_BY_EXT[ext] ?? 'file'
    const title = p.split(/[\\/]/).pop() || p
    const base = { kind, title, path: p, sizeBytes: st.size }

    // ── text kinds ──
    if (kind === 'html' || kind === 'markdown' || (kind === 'sheet' && ext === '.csv')) {
      if (st.size > MAX_TEXT_BYTES) {
        throw new Error(
          `Card file too large to display as text: ${(st.size / 1024 / 1024).toFixed(1)} MB ` +
            `(cap ${MAX_TEXT_BYTES / 1024 / 1024} MB).`
        )
      }
      const buf = await readFile(p)
      return { ...base, text: buf.toString('utf-8') }
    }

    // ── video: NEVER base64 (the 64 MB cap and the RAM both choke on real
    // video) — the renderer points a <video> straight at cardfile://, which
    // serves it Range-aware with seeking. Stat-only here.
    if (kind === 'video') {
      return { ...base, mime: MIME_BY_EXT[ext] ?? 'video/mp4' }
    }

    // ── binary kinds (data URL) ──
    if (kind === 'image' || kind === 'audio' || kind === 'pdf') {
      if (st.size > MAX_BINARY_BYTES) {
        throw new Error(
          `Card file too large to embed: ${(st.size / 1024 / 1024).toFixed(1)} MB ` +
            `(cap ${MAX_BINARY_BYTES / 1024 / 1024} MB).`
        )
      }
      const buf = await readFile(p)
      const mime = MIME_BY_EXT[ext] ?? 'application/octet-stream'
      return { ...base, mime, dataUrl: `data:${mime};base64,${buf.toString('base64')}` }
    }

    // ── sheet xlsx/xls: metadata-only in M1 ──
    if (kind === 'sheet') {
      return {
        ...base,
        note: 'Sheet preview (xlsx) arrives in M2 — this card shows file info for now.'
      }
    }

    // ── file: metadata-only ──
    return { ...base, note: `File card: ${p}` }
  }
}