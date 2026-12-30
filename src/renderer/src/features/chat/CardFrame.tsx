import { useEffect, useRef, useState } from 'react'
import type { UIMessage } from '@/core/stores/useAssistantStore'
import type { CardLoadResult } from '@shared/tools'
import { Markdown } from '@/shared/ui/Markdown'

/**
 * CRN-9 M1 — the show_card visual bubble.
 *
 * The tool event carries "title | path" (or a bare path); the file on disk
 * is the truth — we pull it through CARDS_LOAD and render it here. Works
 * across reloads: the message re-renders the card from its path alone.
 *
 * Locked rulings (Alan): sandboxed iframe, NEVER allow-same-origin;
 * FULLSCREEN is the primary affordance (it's just a click); game-ready —
 * iframe takes focus on click, chat never steals keys; html auto-resizes
 * via postMessage (the V4 pattern); parse/read failure falls back to
 * plain text with the path. No "go to folder" button — folder access has
 * another way.
 */

const MAX_IFRAME_H = 560
const DEFAULT_IFRAME_H = 320

const KIND_ICON: Record<string, string> = {
  html: '◫', image: '▣', audio: '♪', pdf: '▤', markdown: '¶', sheet: '⊞', file: '⎘'
}

/** split the tool summary: "title | path" → {title, path} ('|' illegal in Win paths) */
function parseSummary(summary: string): { title?: string; path: string } {
  const i = summary.indexOf('|')
  if (i === -1) return { path: summary.trim() }
  return { title: summary.slice(0, i).trim() || undefined, path: summary.slice(i + 1).trim() }
}

/** append the auto-resize reporter to html before it rides in srcdoc */
function withResizeReporter(html: string): string {
  const script =
    '<script>(function(){function r(){try{parent.postMessage({__cronusCard:1,h:Math.ceil(document.documentElement.scrollHeight)},\'*\')}catch(e){}}' +
    'new ResizeObserver(r).observe(document.documentElement);addEventListener(\'load\',r);r()})()</script>'
  if (html.includes('</body>')) return html.replace('</body>', `${script}</body>`)
  return html + script
}

/** data: URL → blob: URL (Chromium won't iframe data: URLs; blob: works) */
async function dataUrlToBlobUrl(dataUrl: string): Promise<string> {
  const res = await fetch(dataUrl)
  return URL.createObjectURL(await res.blob())
}

export function CardFrame({ tool }: { tool: NonNullable<UIMessage['tool']> }): React.JSX.Element {
  const { path, title } = parseSummary(tool.summary)
  const [result, setResult] = useState<CardLoadResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [frameH, setFrameH] = useState(DEFAULT_IFRAME_H)
  const [isFs, setIsFs] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const blobRef = useRef<string | null>(null)

  // pull the file whenever the path changes (or a remount after reload)
  useEffect(() => {
    if (!path) return
    let alive = true
    setResult(null)
    setError(null)
    window.cronus.cards
      .load(path)
      .then((r) => alive && setResult(r))
      .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)))
    return () => {
      alive = false
      if (blobRef.current) {
        URL.revokeObjectURL(blobRef.current)
        blobRef.current = null
      }
    }
  }, [path])

  // html auto-resize reporter (posted from inside the sandboxed iframe)
  useEffect(() => {
    const onMsg = (e: MessageEvent): void => {
      const d = e.data as { __cronusCard?: number; h?: number } | null
      if (d && d.__cronusCard && typeof d.h === 'number') {
        setFrameH(Math.min(Math.max(d.h, 80), MAX_IFRAME_H))
      }
    }
    window.addEventListener('message', onMsg)
    return () => window.removeEventListener('message', onMsg)
  }, [])

  // fullscreen tracking (the wrapper goes fullscreen; iframe fills it)
  useEffect(() => {
    const onFs = (): void => setIsFs(document.fullscreenElement === wrapRef.current)
    document.addEventListener('fullscreenchange', onFs)
    return () => document.removeEventListener('fullscreenchange', onFs)
  }, [])

  const goFullscreen = (): void => {
    if (document.fullscreenElement === wrapRef.current) void document.exitFullscreen()
    else void wrapRef.current?.requestFullscreen().catch(() => {})
  }

  const header = (
    <div className="flex items-center gap-2 border-b border-white/5 px-3 py-1.5">
      <span className="font-mono text-xs" style={{ color: 'var(--accent-bright)' }}>
        {KIND_ICON[result?.kind ?? 'file'] ?? '⎘'}
      </span>
      <span className="min-w-0 flex-1 truncate font-display text-[11px] font-semibold uppercase tracking-[0.15em] text-body">
        {title ?? result?.title ?? path}
      </span>
      <button
        onClick={goFullscreen}
        title={isFs ? 'Exit fullscreen' : 'Fullscreen'}
        className="rounded px-1.5 py-0.5 font-mono text-[11px] text-dim transition-colors hover:bg-white/5 hover:text-body"
      >
        {isFs ? '⤡' : '⛶'}
      </button>
    </div>
  )

  // loading / failure states — never fail quiet
  if (error) {
    return (
      <div ref={wrapRef} className="rounded-lg border border-white/5 bg-black/25">
        {header}
        <p className="px-3 py-2 font-mono text-[11px]" style={{ color: 'var(--danger)' }}>
          {error}
        </p>
        <p className="px-3 pb-2 font-mono text-[10px] text-dim">{path}</p>
      </div>
    )
  }
  if (!result) {
    return (
      <div ref={wrapRef} className="rounded-lg border border-white/5 bg-black/25 px-3 py-2">
        <p className="font-mono text-[11px] text-dim">loading card…</p>
      </div>
    )
  }

  const body = (() => {
    switch (result.kind) {
      case 'html':
        return (
          <iframe
            title={title ?? result.title}
            srcDoc={withResizeReporter(result.text ?? '')}
            sandbox="allow-scripts allow-popups allow-forms"
            // NEVER allow-same-origin: the frame gets a null origin and cannot
            // touch the app. Click gives it focus — chat never steals keys.
            className="block w-full border-0 bg-white"
            style={{ height: isFs ? '100%' : frameH }}
            onMouseDown={() => {
              /* let the iframe take focus natively — nothing to stop */
            }}
          />
        )
      case 'image':
        return (
          <img
            src={result.dataUrl}
            alt={title ?? result.title}
            className="mx-auto block max-h-[70vh] max-w-full object-contain"
          />
        )
      case 'audio':
        return (
          <audio controls src={result.dataUrl} className="block w-full px-3 py-2">
            <track kind="captions" />
          </audio>
        )
      case 'pdf':
        return <PdfEmbed dataUrl={result.dataUrl} blobRef={blobRef} fullscreen={isFs} />
      case 'markdown':
        return (
          <div className="max-h-[70vh] overflow-y-auto px-3 py-2 text-[13px] leading-relaxed text-body">
            <Markdown>{result.text ?? ''}</Markdown>
          </div>
        )
      case 'sheet':
        return result.text !== undefined ? (
          <pre className="max-h-[70vh] overflow-auto px-3 py-2 font-mono text-[11px] text-body">
            {result.text}
          </pre>
        ) : (
          <p className="px-3 py-2 font-mono text-[11px] text-dim">{result.note}</p>
        )
      default:
        return <p className="px-3 py-2 font-mono text-[11px] text-dim">{result.note ?? path}</p>
    }
  })()

  return (
    <div
      ref={wrapRef}
      className={
        'rounded-lg border border-white/5 bg-black/25 ' +
        (isFs ? 'flex h-full w-full flex-col rounded-none' : 'my-1 overflow-hidden')
      }
    >
      {header}
      <div className={isFs ? 'min-h-0 flex-1 overflow-hidden' : ''}>{body}</div>
    </div>
  )
}

/** pdf rides as a data URL; Chromium only iframes blob: — convert once */
function PdfEmbed({
  dataUrl,
  blobRef,
  fullscreen
}: {
  dataUrl?: string
  blobRef: React.MutableRefObject<string | null>
  fullscreen: boolean
}): React.JSX.Element {
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!dataUrl) return
    let alive = true
    void dataUrlToBlobUrl(dataUrl).then((u) => {
      if (!alive) {
        URL.revokeObjectURL(u)
        return
      }
      blobRef.current = u
      setBlobUrl(u)
    })
    return () => {
      alive = false
    }
  }, [dataUrl, blobRef])
  if (!blobUrl) {
    return <p className="px-3 py-2 font-mono text-[11px] text-dim">loading pdf…</p>
  }
  return (
    <iframe
      title="pdf card"
      src={blobUrl}
      className="block w-full border-0 bg-white"
      style={{ height: fullscreen ? '100%' : 480 }}
    />
  )
}