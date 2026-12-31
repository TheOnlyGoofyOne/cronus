import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { cardFileUrl, type CardLoadResult } from '@shared/tools'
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
  html: '◫', image: '▣', video: '▶', audio: '♪', pdf: '▤', markdown: '¶', sheet: '⊞', file: '⎘'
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

/** data: URL → blob: URL (Chromium won't iframe data: URLs; blob: works) */
async function dataUrlToBlobUrl(dataUrl: string): Promise<string> {
  const res = await fetch(dataUrl)
  return URL.createObjectURL(await res.blob())
}

/**
 * Track an element's size (RO). CALLBACK-REF based on purpose: the old
 * ref-object version ran its effect once on mount while the card was still
 * in its loading branch (ref not attached yet) — deps [ref] are stable, so
 * it never re-ran when the real card mounted, and the width stayed 0.
 * Callback refs fire whenever the node actually attaches.
 */
function useElementSize<T extends HTMLElement>(): [(node: T | null) => void, { w: number; h: number }] {
  const [el, setEl] = useState<T | null>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  useLayoutEffect(() => {
    if (!el) return
    const update = (): void => {
      const r = el.getBoundingClientRect()
      setSize({ w: r.width, h: r.height })
    }
    const ro = new ResizeObserver(update)
    ro.observe(el)
    update()
    return () => ro.disconnect()
  }, [el])
  return [setEl, size]
}

export function CardFrame({ card }: { card: CardRef }): React.JSX.Element {
  const { path, title } = card
  const [result, setResult] = useState<CardLoadResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [contentH, setContentH] = useState(DEFAULT_CARD_H) // reported inner height (design px)
  const [fsOpen, setFsOpen] = useState(false)
  const blobRef = useRef<string | null>(null)
  const htmlFrameRef = useRef<HTMLIFrameElement | null>(null)

  const [cardSetRef, cardSize] = useElementSize<HTMLDivElement>()
  const [fsSetRef, fsSize] = useElementSize<HTMLDivElement>()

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

  // the cardfile reporter: height for auto-resize + honest page errors
  // (CDN blocked, script threw — the card SAYS so instead of showing blue)
  useEffect(() => {
    const onMsg = (e: MessageEvent): void => {
      // source validation: ONLY this card's own frame may speak. Sibling
      // cards, test probes, or any other iframe in the window must never
      // be able to set our error state or height (battery-run lesson).
      if (!htmlFrameRef.current || e.source !== htmlFrameRef.current.contentWindow) return
      const d = e.data as { __cronusCard?: number; h?: number; __cronusCardErr?: number; msg?: string } | null
      if (!d) return
      if (d.__cronusCardErr && typeof d.msg === 'string') {
        setError(`The page reported an error: ${d.msg}`)
        return
      }
      if (d.__cronusCard && typeof d.h === 'number') {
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
    const displayH = Math.min(Math.max(contentDisplayH, 300), maxH)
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
        title={fsOpen ? 'Close fullscreen (Esc or this button)' : 'Fullscreen'}
        className={
          'rounded px-2 py-0.5 font-mono text-[12px] transition-colors ' +
          (fsOpen
            ? 'font-bold text-body hover:bg-white/10'
            : 'text-dim hover:bg-white/5 hover:text-body')
        }
      >
        {fsOpen ? '✕ close' : '⛶'}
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
        // cardfile:// is its OWN document — no inherited app CSP (that was
        // killing three.js/CDN inside srcdoc), still sandboxed + opaque.
        // Fullscreen fills the overlay height; the card view follows the
        // reported content height.
        const scale = (fullscreen ? fsSize.w : cardSize.w || DESIGN_W) / DESIGN_W
        const innerH = fullscreen
          ? Math.max((fsSize.h > 0 ? fsSize.h - 34 : 600) / scale, 200)
          : htmlGeometry(cardSize.w, null).innerH
        return (
          <div
            className="relative overflow-hidden bg-white"
            style={{ height: fullscreen ? '100%' : htmlGeometry(cardSize.w, null).displayH }}
          >
            <iframe
              ref={htmlFrameRef}
              title={title ?? result.title}
              src={cardFileUrl(path)}
              sandbox="allow-scripts allow-popups allow-forms"
              // NEVER allow-same-origin: the frame gets a null origin and cannot
              // touch the app. Click gives it focus — chat never steals keys.
              className="absolute left-0 top-0 border-0 bg-white"
              style={{
                width: DESIGN_W,
                height: innerH,
                transform: `scale(${scale})`,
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
      case 'video':
        // localhost HTTP Range server (CardMediaServer in main) — the one
        // delivery pattern that has never lost a video fight; custom-scheme
        // streams, file:// direct, and 302-to-file all died on the 3.35 GB
        // FPV file with a trailing moov atom
        return (
          <video
            controls
            preload="metadata"
            src={`http://127.0.0.1:8879/media?path=${encodeURIComponent(path)}`}
            className={
              fullscreen
                ? 'mx-auto block h-full max-w-full object-contain'
                : 'mx-auto block max-h-[70vh] w-full'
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
      <div ref={cardSetRef} className="my-1 overflow-hidden rounded-lg border border-white/5 bg-black/25">
        {header(() => setFsOpen(true))}
        {body(false)}
      </div>
      {fsOpen &&
        // PORTAL to document.body on purpose: a `fixed` overlay inside a
        // transformed ancestor (framer-motion, the chat column) traps itself
        // in that ancestor instead of covering the viewport — that was the
        // "fullscreen opened inside the chat" bug.
        createPortal(
          <div className="fixed inset-0 z-[9999] flex flex-col bg-black">
            <div ref={fsSetRef} className="flex min-h-0 flex-1 flex-col">
              {header(() => setFsOpen(false))}
              <div className="min-h-0 flex-1">{body(true)}</div>
            </div>
          </div>,
          document.body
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