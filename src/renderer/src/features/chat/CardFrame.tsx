import { useEffect, useLayoutEffect, useRef, useState } from 'react'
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
 * FULLSCREEN is the primary affordance; game-ready — iframe focus on click,
 * chat never steals keys; html auto-resizes via postMessage (the V4 pattern);
 * parse/read failure falls back to plain text with the path. No "go to
 * folder" button — folder access has another way.
 *
 * 2026-12-30 fixes (Alan's eyes on the LEGO House):
 *  - SCALE: pages are designed for a desktop viewport. The iframe renders at
 *    DESIGN_W (1280) and is CSS-scaled to fit the card — the WHOLE page is
 *    always visible, and the inner canvas sizes itself like a real window.
 *  - FULLSCREEN: requestFullscreen() died silently in Electron (and in the
 *    portal on a phone). Now it's a fixed in-app overlay — deterministic,
 *    platform-free, Esc or the button closes it. Never fail quiet: no
 *    swallowed promises anywhere.
 */

const DESIGN_W = 1280 // the viewport pages are designed for; iframe renders here, we scale it
const MAX_CARD_H = 560
const DEFAULT_CARD_H = 380

const KIND_ICON: Record<string, string> = {
  html: '◫', image: '▣', audio: '♪', pdf: '▤', markdown: '¶', sheet: '⊞', file: '⎘'
}

/** what the frame needs: a title (optional) and the file's path */
export interface CardRef {
  title?: string
  path: string
}

/** split a LIVE tool summary: "title | path" → {title, path} ('|' illegal in Win paths) */
export function parseCardSummary(summary: string): CardRef {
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

/** track an element's width (RO) — the scale math needs it */
function useElementWidth<T extends HTMLElement>(ref: React.RefObject<T | null>): number {
  const [w, setW] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver((entries) => {
      const cw = entries[0]?.contentRect.width ?? 0
      setW(cw)
    })
    ro.observe(el)
    setW(el.getBoundingClientRect().width)
    return () => ro.disconnect()
  }, [ref])
  return w
}

export function CardFrame({ card }: { card: CardRef }): React.JSX.Element {
  const { path, title } = card
  const [result, setResult] = useState<CardLoadResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [contentH, setContentH] = useState(DEFAULT_CARD_H) // reported inner height (design px)
  const [fsOpen, setFsOpen] = useState(false)
  const cardRef = useRef<HTMLDivElement>(null)
  const fsRef = useRef<HTMLDivElement>(null)
  const blobRef = useRef<string | null>(null)

  const cardW = useElementWidth(cardRef)
  const fsW = useElementWidth(fsRef)
  const [fsH, setFsH] = useState(0)
  useLayoutEffect(() => {
    const el = fsRef.current
    if (!el || !fsOpen) return
    const ro = new ResizeObserver((entries) => setFsH(entries[0]?.contentRect.height ?? 0))
    ro.observe(el)
    setFsH(el.getBoundingClientRect().height)
    return () => ro.disconnect()
  }, [fsOpen])

  // Esc closes the overlay (the card is never trapped)
  useEffect(() => {
    if (!fsOpen) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setFsOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [fsOpen])

  // pull the file whenever the path changes (or a remount after reload)
  useEffect(() => {
    if (!path) return
    let alive = true
    setResult(null)
    setError(null)
    setContentH(DEFAULT_CARD_H)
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
        setContentH(Math.min(Math.max(d.h, 200), 4000))
      }
    }
    window.addEventListener('message', onMsg)
    return () => window.removeEventListener('message', onMsg)
  }, [])

  /** the scale geometry for html: render at DESIGN_W, shrink to fit `availW`,
   *  display height follows the reported content height at that scale */
  const htmlGeometry = (availW: number, availH: number | null): { scale: number; innerH: number; displayH: number } => {
    const w = availW > 0 ? availW : DESIGN_W
    const scale = w / DESIGN_W
    const contentDisplayH = contentH * scale
    const maxH = availH ?? MAX_CARD_H
    const displayH = Math.min(Math.max(contentDisplayH, 200), maxH)
    const innerH = displayH / scale
    return { scale, innerH, displayH }
  }

  const header = (onFsToggle: () => void): React.JSX.Element => (
    <div className="flex items-center gap-2 border-b border-white/5 px-3 py-1.5">
      <span className="font-mono text-xs" style={{ color: 'var(--accent-bright)' }}>
        {KIND_ICON[result?.kind ?? 'file'] ?? '⎘'}
      </span>
      <span className="min-w-0 flex-1 truncate font-display text-[11px] font-semibold uppercase tracking-[0.15em] text-body">
        {title ?? result?.title ?? path}
      </span>
      <button
        onClick={onFsToggle}
        title={fsOpen ? 'Exit fullscreen (Esc)' : 'Fullscreen'}
        className="rounded px-1.5 py-0.5 font-mono text-[12px] text-dim transition-colors hover:bg-white/5 hover:text-body"
      >
        {fsOpen ? '⤡' : '⛶'}
      </button>
    </div>
  )

  // loading / failure states — never fail quiet
  if (error) {
    return (
      <div className="rounded-lg border border-white/5 bg-black/25">
        {header(() => {})}
        <p className="px-3 py-2 font-mono text-[11px]" style={{ color: 'var(--danger)' }}>
          {error}
        </p>
        <p className="px-3 pb-2 font-mono text-[10px] text-dim">{path}</p>
      </div>
    )
  }
  if (!result) {
    return (
      <div className="rounded-lg border border-white/5 bg-black/25 px-3 py-2">
        <p className="font-mono text-[11px] text-dim">loading card…</p>
      </div>
    )
  }

  const body = (fullscreen: boolean): React.JSX.Element => {
    switch (result.kind) {
      case 'html': {
        const g = htmlGeometry(
          fullscreen ? fsW : cardW,
          fullscreen ? (fsH > 0 ? fsH - 34 : null) : null
        )
        return (
          <div
            className="relative overflow-hidden bg-white"
            style={{ height: fullscreen ? '100%' : g.displayH }}
          >
            <iframe
              title={title ?? result.title}
              srcDoc={withResizeReporter(result.text ?? '')}
              sandbox="allow-scripts allow-popups allow-forms"
              // NEVER allow-same-origin: the frame gets a null origin and cannot
              // touch the app. Click gives it focus — chat never steals keys.
              className="absolute left-0 top-0 border-0 bg-white"
              style={{
                width: DESIGN_W,
                height: fullscreen ? g.innerH : g.innerH,
                transform: `scale(${g.scale})`,
                transformOrigin: '0 0'
              }}
            />
          </div>
        )
      }
      case 'image':
        return (
          <img
            src={result.dataUrl}
            alt={title ?? result.title}
            className={
              fullscreen
                ? 'mx-auto block h-full max-w-full object-contain'
                : 'mx-auto block max-h-[70vh] max-w-full object-contain'
            }
          />
        )
      case 'audio':
        return <audio controls src={result.dataUrl} className="block w-full px-3 py-2"><track kind="captions" /></audio>
      case 'pdf':
        return <PdfEmbed dataUrl={result.dataUrl} blobRef={blobRef} fullscreen={fullscreen} />
      case 'markdown':
        return (
          <div
            className={
              fullscreen
                ? 'h-full overflow-y-auto px-4 py-3 text-[14px] leading-relaxed text-body'
                : 'max-h-[70vh] overflow-y-auto px-3 py-2 text-[13px] leading-relaxed text-body'
            }
          >
            <Markdown>{result.text ?? ''}</Markdown>
          </div>
        )
      case 'sheet':
        return result.text !== undefined ? (
          <pre className={fullscreen ? 'h-full overflow-auto px-4 py-3 font-mono text-[12px] text-body' : 'max-h-[70vh] overflow-auto px-3 py-2 font-mono text-[11px] text-body'}>
            {result.text}
          </pre>
        ) : (
          <p className="px-3 py-2 font-mono text-[11px] text-dim">{result.note}</p>
        )
      default:
        return <p className="px-3 py-2 font-mono text-[11px] text-dim">{result.note ?? path}</p>
    }
  }

  return (
    <>
      <div ref={cardRef} className="my-1 overflow-hidden rounded-lg border border-white/5 bg-black/25">
        {header(() => setFsOpen(true))}
        {body(false)}
      </div>
      {fsOpen && (
        <div className="fixed inset-0 z-[120] flex flex-col bg-black">
          <div ref={fsRef} className="flex min-h-0 flex-1 flex-col">
            {header(() => setFsOpen(false))}
            <div className="min-h-0 flex-1">{body(true)}</div>
          </div>
        </div>
      )}
    </>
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