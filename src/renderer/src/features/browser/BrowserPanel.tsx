import { useEffect, useRef, useState } from 'react'
import { useUIStore } from '@/core/stores/useUIStore'
import { useSettingsStore } from '@/core/stores/useSettingsStore'
import type { BrowserNavState } from '@shared/ipc'

/**
 * CRN-12 — the embedded browser panel: Alan's window into the real Chromium
 * engine (WebContentsViews in the shell's contentView). The chrome (tab strip
 * + address bar + nav buttons) is React; the page itself is native and tracks
 * the viewport div's rect via IPC bounds pushes.
 *
 * Layout ruling (Alan, 2026-12-30): CENTERED overlay — 60% width × 80%
 * height — AND draggable (grab the chrome bar; double-click re-centers).
 * Styling ruling (same day): the signature Cronus surface — `glass brackets`,
 * same coloring as the HUD cards, no white anywhere.
 * Tab strip (M4, pulled forward by Alan): every tab is an independent engine
 * view; the active tab is what the agent tools drive too.
 */
export function BrowserPanel(): React.JSX.Element {
  const browserOpen = useUIStore((s) => s.browserOpen && s.mode === 'full')
  const toggleBrowser = useUIStore((s) => s.toggleBrowser)
  // home is a SETTING now (Settings → Workspace), not hardcoded google (Alan)
  const homeUrl = useSettingsStore((s) => s.settings.browser.home)

  const [nav, setNav] = useState<BrowserNavState | null>(null)
  const [address, setAddress] = useState('')
  /** domain-gate refusal banner — a blocked navigation says WHY, right here */
  const [blockedMsg, setBlockedMsg] = useState<string | null>(null)
  /** true while the user is typing — nav pushes must NOT clobber the input */
  const editingRef = useRef(false)
  const viewportRef = useRef<HTMLDivElement>(null)

  // ── drag (Alan: "movable/draggable") ──
  // LAZY capture: the pointer is only captured after a 5px move, so a plain
  // click on a tab always reaches it (eager capture re-targeted the click —
  // Alan: "I cant click on the first tab").
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const dragRef = useRef<{
    sx: number
    sy: number
    ox: number
    oy: number
    pointerId: number
    started: boolean
  } | null>(null)
  const sendRef = useRef<() => void>(() => {})

  // navigation state pushes from main keep the chrome in sync
  useEffect(
    () =>
      window.cronus.browserPanel.onNavState((state) => {
        setNav(state)
        if (!editingRef.current) setAddress(state.url)
      }),
    []
  )

  // pull the CURRENT state once at mount — boot-time tab restore pushed its
  // state before this renderer existed, so the strip rendered empty until
  // the first event (Alan: "my tabs from before show up, but only when I
  // hit the plus sign")
  useEffect(() => {
    void window.cronus.browserPanel.state().then((state) => {
      setNav(state)
      if (!editingRef.current) setAddress(state.url)
    })
  }, [])

  // domain-gate refusals surface in the chrome row — never fail quiet
  useEffect(
    () =>
      window.cronus.browserPanel.onBlocked((url) => {
        setBlockedMsg(url)
        window.setTimeout(() => setBlockedMsg((m) => (m === url ? null : m)), 8000)
      }),
    []
  )

  // a tab switch changes WHICH native view is attached — re-push its rect
  // immediately or the new tab paints nothing (Alan: black second tab)
  useEffect(() => {
    if (!browserOpen) return
    const raf = requestAnimationFrame(() => requestAnimationFrame(() => sendRef.current()))
    return () => cancelAnimationFrame(raf)
  }, [browserOpen, nav?.activeTabId])

  // the native view tracks this div's rect; hidden → detach (pages survive)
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
    sendRef.current = send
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

  // drag: pointer down on the chrome (not on a button/input) moves the panel;
  // the rect push rides a rAF so the native view follows 1:1 with the cursor
  const dragRaf = useRef(0)
  const onDragStart = (e: React.PointerEvent<HTMLDivElement>): void => {
    const t = e.target as HTMLElement
    if (t.closest('button, input')) return
    dragRef.current = {
      sx: e.clientX,
      sy: e.clientY,
      ox: offset.x,
      oy: offset.y,
      pointerId: e.pointerId,
      started: false
    }
  }
  const onDragMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current
    if (!d) return
    const dx = e.clientX - d.sx
    const dy = e.clientY - d.sy
    if (!d.started) {
      if (Math.hypot(dx, dy) < 5) return // below threshold — this is a click, not a drag
      d.started = true
      e.currentTarget.setPointerCapture(d.pointerId)
    }
    setOffset({ x: d.ox + dx, y: d.oy + dy })
    cancelAnimationFrame(dragRaf.current)
    dragRaf.current = requestAnimationFrame(() => sendRef.current())
  }
  const onDragEnd = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current
    dragRef.current = null
    if (d?.started) {
      try {
        e.currentTarget.releasePointerCapture(d.pointerId)
      } catch {
        /* capture already gone */
      }
      sendRef.current()
    }
  }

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
        className={`glass brackets flex h-[80vh] w-[60vw] flex-col overflow-hidden transition-transform duration-150 ${
          browserOpen ? 'pointer-events-auto' : ''
        }`}
        style={{
          transform: `translate(${offset.x}px, ${offset.y}px) scale(${browserOpen ? 1 : 0.96})`
        }}
      >
        {/* ── the tab strip (M4) — drag handle lives on this whole row ── */}
        <div
          className="flex cursor-grab items-center gap-1 border-b border-white/10 bg-black/30 px-2 pt-1.5 active:cursor-grabbing"
          onPointerDown={onDragStart}
          onPointerMove={onDragMove}
          onPointerUp={onDragEnd}
          onDoubleClick={() => {
            setOffset({ x: 0, y: 0 })
            requestAnimationFrame(() => sendRef.current())
          }}
          title="Drag to move — double-click to re-center"
        >
          <div className="flex min-w-0 items-center gap-1 overflow-hidden">
            {(nav?.tabs ?? []).map((t) => (
              <div
                key={t.id}
                onClick={() => window.cronus.browserPanel.selectTab(t.id)}
                title={t.url}
                className={`group flex min-w-0 max-w-[170px] cursor-pointer items-center gap-1 rounded-t-md border-b-2 px-2 py-1 transition-colors ${
                  t.id === nav?.activeTabId
                    ? 'border-[var(--accent)] bg-white/5 text-body'
                    : 'border-transparent text-dim hover:bg-white/5 hover:text-body'
                }`}
              >
                {t.owner === 'agent' && (
                  /* her tab, marked — Alan always knows which one Cronus lives in */
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ background: 'var(--accent)' }}
                    title="Cronus's tab"
                  />
                )}
                <span className="truncate font-ui text-[11px]">{t.title}</span>
                <button
                  onClick={(e) => {
                    e.stopPropagation()
                    window.cronus.browserPanel.closeTab(t.id)
                  }}
                  title="Close tab"
                  className="shrink-0 rounded px-0.5 text-[11px] leading-none text-dim opacity-0 transition-opacity hover:text-body group-hover:opacity-100"
                >
                  ×
                </button>
              </div>
            ))}
          </div>
          {/* the + rides immediately after the last tab, styled as its own
              small tab — where your hand already is (Alan's ruling) */}
          <button
            onClick={() => void window.cronus.browserPanel.newTab()}
            title="New tab"
            className="shrink-0 rounded-t-md border-b-2 border-transparent px-2 py-1 font-ui text-[13px] leading-none text-dim transition-colors hover:bg-white/5 hover:text-body"
          >
            +
          </button>
          <div className="flex-1" />
          {/* escape hatch (Alan: "open current tab in Chrome Desktop") — the
              real Chrome mark, riding next to the close X */}
          <button
            onClick={() => void window.cronus.app.openExternal(nav?.url || homeUrl)}
            title="Open current tab in Chrome Desktop"
            className={navBtn}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
              {/* three wedges: red top, green lower-left, yellow lower-right */}
              <path d="M12 12 L20.66 7 A10 10 0 0 0 3.34 7 Z" fill="#EA4335" />
              <path d="M12 12 L3.34 7 A10 10 0 0 0 12 22 Z" fill="#34A853" />
              <path d="M12 12 L12 22 A10 10 0 0 0 20.66 7 Z" fill="#FBBC05" />
              {/* white gap + blue core */}
              <circle cx="12" cy="12" r="5.3" fill="#fff" />
              <circle cx="12" cy="12" r="4.4" fill="#4285F4" />
            </svg>
          </button>
          {/* close — TOP RIGHT of the panel window, one level above the address
              bar (Alan's ruling: "up one level" from the chrome row) */}
          <button
            onClick={() => toggleBrowser(false)}
            title="Close the browser panel"
            className={navBtn}
          >
            <span>✕</span>
          </button>
        </div>

        {/* ── the chrome — address bar + navigation ── */}
        <div
          className="flex cursor-grab items-center gap-1 border-b border-white/10 bg-black/20 px-2 py-1.5 active:cursor-grabbing"
          onPointerDown={onDragStart}
          onPointerMove={onDragMove}
          onPointerUp={onDragEnd}
          onDoubleClick={() => {
            setOffset({ x: 0, y: 0 })
            requestAnimationFrame(() => sendRef.current())
          }}
        >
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
          {/* home — left of reload (Alan's ruling); target is the browser.home setting */}
          <button
            onClick={() => void window.cronus.browserPanel.navigate(homeUrl)}
            title="Home"
            className={navBtn}
          >
            {/* ~20% bigger glyph than the nav row's text-sm (14px → 17px) — Alan's ruling */}
          <span className="text-[17px] leading-none">⌂</span>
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
            className="min-w-0 flex-1 rounded-md border border-white/10 bg-black/40 px-2 py-1 font-ui text-xs text-body placeholder:text-dim focus:border-[var(--accent-dim)] focus:outline-none"
          />
          {/* domain-gate refusal — rides the address bar until it fades (Alan:
              never fail quiet) */}
          {blockedMsg && (
            <span
              className="shrink-0 max-w-[280px] truncate rounded-md border border-red-400/30 bg-red-500/10 px-2 py-1 font-ui text-[10px] text-red-300"
              title={blockedMsg}
            >
              blocked by your gate — {blockedMsg}
            </span>
          )}
        </div>
        {/* the native view paints exactly here — dark, never white */}
        <div ref={viewportRef} className="min-h-0 flex-1 bg-[#0b1020]" />
      </div>
    </div>
  )
}