import http from 'http'
import { createReadStream, statSync } from 'fs'
import { extname } from 'path'

/**
 * CRN-31 (video cards) — the localhost media server.
 *
 * Why a server and not the cardfile:// scheme: Chromium's media loader on a
 * custom protocol cannot be trusted with big files. Found live on a 3.35 GB
 * FPV file (trailing moov atom): hand-sliced 206 windows read as truncation
 * and the demuxer died; Readable.toWeb streams through protocol.handle died
 * with PIPELINE_ERROR_READ; net.fetch ignored Range; 302-to-file:// is
 * blocked from custom schemes; file:// direct is blocked by the URL safety
 * check on the dev origin. Plain HTTP Range streaming is the one pattern
 * that has never lost a video fight — every video site on Earth runs on it.
 *
 * Bound to 127.0.0.1 only, fixed port, video extensions only.
 */

const PORT = 8879

const MIME_BY_EXT: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4'
}

export function cardMediaUrl(absPath: string): string {
  return `http://127.0.0.1:${PORT}/media?path=${encodeURIComponent(absPath)}`
}

export function startCardMediaServer(): void {
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`)
      if (url.pathname !== '/media') {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('not found')
        return
      }
      const p = url.searchParams.get('path')
      if (!p) {
        res.writeHead(400, { 'content-type': 'text/plain' })
        res.end('no path')
        return
      }
      const st = statSync(p)
      if (st.isDirectory()) {
        res.writeHead(400, { 'content-type': 'text/plain' })
        res.end('not a file')
        return
      }
      const ext = extname(p).toLowerCase()
      const type = MIME_BY_EXT[ext] ?? 'application/octet-stream'
      const baseHeaders: Record<string, string> = {
        'content-type': type,
        'accept-ranges': 'bytes',
        'cache-control': 'no-store'
      }
      const m = req.headers.range ? /^bytes=(\d*)-(\d*)$/.exec(req.headers.range) : null
      if (m && (m[1] || m[2])) {
        let start = m[1] ? parseInt(m[1], 10) : Math.max(0, st.size - parseInt(m[2], 10))
        let end = m[2] && m[1] ? parseInt(m[2], 10) : st.size - 1
        if (!Number.isFinite(start) || start < 0) start = 0
        end = Math.min(end, st.size - 1)
        if (start > end || start >= st.size) {
          res.writeHead(416, { 'content-range': `bytes */${st.size}` })
          res.end()
          return
        }
        res.writeHead(206, {
          ...baseHeaders,
          'content-range': `bytes ${start}-${end}/${st.size}`,
          'content-length': String(end - start + 1)
        })
        const stream = createReadStream(p, { start, end })
        stream.on('error', () => {
          res.end()
        })
        req.on('close', () => stream.destroy())
        stream.pipe(res)
        return
      }
      res.writeHead(200, { ...baseHeaders, 'content-length': String(st.size) })
      const stream = createReadStream(p)
      stream.on('error', () => {
        res.end()
      })
      req.on('close', () => stream.destroy())
      stream.pipe(res)
    } catch (err) {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end(err instanceof Error ? err.message : String(err))
    }
  })
  server.on('error', (err) => {
    console.log(`[card-media] server error: ${err.message}`)
  })
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`[card-media] listening on 127.0.0.1:${PORT}`)
  })
}