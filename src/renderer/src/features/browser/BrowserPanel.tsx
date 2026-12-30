import { useEffect, useRef, useState } from 'react'
import { useUIStore } from '@/core/stores/useUIStore'
import type { BrowserNavState } from '@shared/ipc'

/**
 * CRN-12 M1 — the embedded browser panel: Alan's window into the real
 * Chromium engine (a WebContentsView in the shell's contentView). The panel
 * chrome (address bar + nav buttons) is React; the page itself is native and
 * tracks the viewport div's rect via IPC bounds pushes.
 *
 * Layout ruling (Alan, 2026-12-30): CENTERED overlay — 60% of the screen
 * width, 80% of its height — not a docked rail. Toggled by the globe icon in
 * the top bar (between Dashboard and Calendar). Closing detaches the view
 * WITHOUT destroying it — reopening keeps the page.
 */
export function BrowserPanel(): React.JSX.Element {
  const browserOpen = useUIStore((s) => s.browserOpen && s.mode === 'full')

  const [nav, setNav] = useState<BrowserNavState | null>(null)
  const [address, setAddress] = useState('')
  /** true while the user is typing — nav pushes must NOT clobber the input */
  const editingRef = useRef(false)
  const viewportRef = useRef<HTMLDivElement>(null)

  // navigation state pushes from main keep the chrome in sync
  useEffect(
    () =>
      window.cronus.browserPanel.onNavState((state) => {
        setNav(state)
        if (!editingRef.current) setAddress(state.url)
      }),
    []
  )

  // the native view tracks this div's rect; hidden → detach (page survives)
  useEffect(() => {
    const send = (): void => {
      const el = viewportRef.current
      if (!browserOpen || !el) {
        window.cronus.browserPanel.setBounds(null)
        return
      }
      const r = el.getBoundingClientRect()
      window.cronus.browserPanel.setBounds({
        x: r.left,
        y: r.top,
        width: r.width,
        height: r.height
      })
    }
    if (browserOpen) void window.cronus.browserPanel.open()
    // let the layout settle before measuring the fresh rect
    const raf = requestAnimationFrame(send)
    const ro = new ResizeObserver(send)
    if (viewportRef.current) ro.observe(viewportRef.current)
    window.addEventListener('resize', send)
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      window.removeEventListener('resize', send)
    }
  }, [browserOpen])

  const go = (): void => {
    const t = address.trim()
    if (!t) return
    editingRef.current = false
    void window.cronus.browserPanel.navigate(t)
  }

  const navBtn =
    'stage-press flex shrink-0 items-center rounded-md px-2 py-1 font-ui text-sm leading-none text-dim transition-colors hover:bg-white/5 hover:text-body disabled:pointer-events-none disabled:opacity-30'

  return (
    <div
      className={`pointer-events-none absolute inset-0 z-40 flex items-center justify-center transition-opacity duration-200 ${
        browserOpen ? '' : 'opacity-0'
      }`}
    >
      <div
        className={`flex h-[80vh] w-[60vw] flex-col overflow-hidden rounded-xl border border-white/10 bg-black/85 shadow-2xl backdrop-blur-md transition-transform duration-200 ${
          browserOpen ? 'pointer-events-auto' : ''
        }`}
        style={{ transform: browserOpen ? 'scale(1)' : 'scale(0.96)' }}
      >
        {/* the chrome — address bar + navigation */}
        <div className="flex items-center gap-1 border-b border-white/10 bg-black/40 px-2 py-1.5">
          <button
            onClick={() => window.cronus.browserPanel.back()}
            disabled={!nav?.canGoBack}
            title="Back"
            className={navBtn}
          >
            <span>‹</span>
          </button>
          <button
            onClick={() => window.cronus.browserPanel.forward()}
            disabled={!nav?.canGoForward}
            title="Forward"
            className={navBtn}
          >
            <span>›</span>
          </button>
          <button
            onClick={() => window.cronus.browserPanel.reload()}
            title="Reload"
            className={navBtn}
          >
            <span>{nav?.loading ? '×' : '⟳'}</span>
          </button>
          <input
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            onFocus={(e) => {
              editingRef.current = true
              e.target.select()
            }}
            onBlur={() => {
              editingRef.current = false
              if (nav) setAddress(nav.url)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') go()
              if (e.key === 'Escape') {
                editingRef.current = false
                if (nav) setAddress(nav.url)
                ;(e.target as HTMLInputElement).blur()
              }
            }}
            placeholder="Search or enter address"
            className="min-w-0 flex-1 rounded-md border border-white/5 bg-black/40 px-2 py-1 font-ui text-xs text-body placeholder:text-dim focus:border-[var(--accent-dim)] focus:outline-none"
          />
        </div>
        {/* the native view paints exactly here — nothing else in this div */}
        <div ref={viewportRef} className="min-h-0 flex-1 bg-white/95" />
      </div>
    </div>
  )
}