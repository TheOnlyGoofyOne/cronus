import { stat } from 'fs/promises'
import { extname } from 'path'
import type { CardEnvelope, CardKind } from '@shared/tools'
import type { ToolSpec } from './ToolRegistry'
import { resolveUserPath } from '../userPaths'

/**
 * CRN-9 M1 — `show_card`: FILE-ONLY visual delivery.
 *
 * The agent never pastes HTML/code into chat (code must never ride the
 * transcript). It writes a file (usually into <project>/cards/) and calls
 * show_card with the path; the renderer picks the JSON envelope out of the
 * tool result and renders the file in a sandboxed iframe card with a
 * fullscreen affordance. The file on disk is the truth — reloads re-render
 * from it.
 *
 * Locked rulings (Alan, 2026-12-30):
 *  - file-only, no inline-HTML sugar, ever
 *  - extension → kind dispatch; unknown extension → 'file' (metadata card)
 *  - HTML over 256 KB → human-readable error, never a quiet failure
 *  - result is a small JSON envelope, not the file content
 *  - display-only: deliberately NOT in folderAccess PATH_ARGS — the sandboxed
 *    iframe renders straight to the user; file content never enters the
 *    model's context, so there is no territory to enforce. Unfiled chats may
 *    still render (Dec 25 ruling).
 */

const MAX_HTML_BYTES = 256 * 1024

const KIND_BY_EXT: Record<string, CardKind> = {
  '.html': 'html', '.htm': 'html',
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.gif': 'image',
  '.webp': 'image', '.svg': 'image',
  '.mp3': 'audio', '.wav': 'audio', '.ogg': 'audio', '.m4a': 'audio',
  '.mp4': 'video', '.mov': 'video', '.mkv': 'video', '.webm': 'video', '.avi': 'video',
  '.pdf': 'pdf',
  '.md': 'markdown',
  '.csv': 'sheet', '.xlsx': 'sheet', '.xls': 'sheet'
}

export function cardKindFor(filePath: string): CardKind {
  return KIND_BY_EXT[extname(filePath).toLowerCase()] ?? 'file'
}

export { KIND_BY_EXT as CARD_KIND_BY_EXT, MAX_HTML_BYTES }

export const cardTools: ToolSpec[] = [
  {
    def: {
      name: 'show_card',
      description:
        'Display a file (HTML page, image, video, audio, PDF, markdown, sheet, or any file) as a visual card in the chat — the way to SHOW your work, never paste code into chat. Videos play in-card with controls. Write the file first (project cards/ folder is a good home for generated visuals), then call this with its path. Optional title names the card.',
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Absolute path to the file to display (e.g. a .html in the project cards/ folder)'
          },
          title: {
            type: 'string',
            description: 'Optional card title shown above the render'
          }
        },
        required: ['path']
      },
      sensitive: false
    },
    // "title | path" — '|' is ILLEGAL in Windows filenames, so the first pipe
    // is an unambiguous separator; the renderer's CardFrame splits it back.
    // No title → bare path.
    summary: (a) => {
      const path = String(a.path ?? '')
      const title = String(a.title ?? '').trim()
      return title ? `${title} | ${path}` : path
    },
    run: async (a, ctx) => {
      const raw = String(a.path ?? '').trim()
      if (!raw) return 'Error: show_card needs a path. Write the file first, then pass its path.'
      const resolved = resolveUserPath(raw, ctx.workspaceRoot)
      const st = await stat(resolved) // ENOENT / EPERM propagate — never fail quiet
      if (st.isDirectory()) {
        return `Error: ${resolved} is a folder. show_card displays FILES only — point it at a specific file (e.g. index.html inside it).`
      }
      const kind = cardKindFor(resolved)
      if (kind === 'html' && st.size > MAX_HTML_BYTES) {
        return (
          `Error: ${resolved} is ${(st.size / 1024).toFixed(0)} KB — HTML cards cap at ` +
          `${MAX_HTML_BYTES / 1024} KB so the chat stays light. Split the page, inline less, ` +
          `or reference external assets instead.`
        )
      }
      const title = String(a.title ?? '').trim() || resolved.split(/[\\/]/).pop() || resolved
      const envelope: CardEnvelope = {
        type: 'cronus-card',
        kind,
        title,
        path: resolved,
        sizeBytes: st.size
      }
      return JSON.stringify(envelope)
    }
  }
]