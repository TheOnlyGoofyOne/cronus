import { useEffect, useRef, useState } from 'react'
import { useUIStore } from '@/core/stores/useUIStore'
import type { BrowserNavState } from '@shared/ipc'
import { LIBRARY_W, LIBRARY_W_EXPANDED } from '../chat/SessionLibrary'

/** CRN-12 M1 — panel width; ChatPanel shifts by exactly this when it is open */
export const BROWSER_W = 460

/**
 * CRN-12 M1 — the embedded browser panel: Alan's window into the real
 * Chromium engine (a WebContentsView in the shell's contentView). The panel
 * chrome (address bar + nav buttons) is React; the page itself is native and
 * tracks the viewport div's rect via IPC bounds pushes.
 *
 * Docking rule (mirrors the session library): docks right, ABOVE the library
 * rail when both are open; opening it shifts the chat over to make space.
 * Closing detaches the view WITHOUT destroying it — reopening keeps the page.
 */
export function BrowserPanel(): React.JSX.Element {
  const browserOpen = useUIStore((s) => s.browserOpen && s.mode === 'full')
  const libraryOpen = useUIStore((s) => s.libraryOpen && s.mode === 'full')
  const chatExpanded = useUIStore((s) => s.chatExpanded)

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
  }, [browserOpen, libraryOpen, chatExpanded])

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
      className={`absolute bottom-0 right-0 top-11 z-20 flex flex-col border-l border-white/5 bg-black/25 backdrop-blur-md transition-all duration-300 ${
        browserOpen ? '' : 'pointer-events-none translate-x-full opacity-0'
      }`}
      style={{
        width: BROWSER_W,
        right: libraryOpen ? (chatExpanded ? LIBRARY_W_EXPANDED : LIBRARY_W) : 0
      }}
    >
      {/* the chrome — address bar + navigation */}
      <div className="flex items-center gap-1 border-b border-white/5 px-2 py-1.5">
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
      <div ref={viewportRef} className="min-h-0 flex-1" />
    </div>
  )
}