import { useEffect } from 'react'
import { useUIStore } from '@/core/stores/useUIStore'

/** Hot-zone width (px) along each window edge where resize engages. */
const EDGE = 6

type Edge = 'n' | 's' | 'e' | 'w'

/**
 * Frameless (`frame: false`) windows lose their native resize border on
 * Windows, so dragging the edges does nothing. This re-implements edge
 * resize with plain pointer math: the renderer viewport IS the window, so
 * hovering within EDGE px of a boundary swaps the cursor to a resize one;
 * pressing there starts a drag that streams cursor deltas to the main
 * process, which re-bounds the window (clamped to the 1100x700 minimum).
 * Same manual pointer→IPC pattern the floating orb uses for moving — the
 * native -webkit-app-region approach is avoided for the reasons documented
 * in OrbWidget (it fights the transparent compositor).
 *
 * Note: the titlebar is a native -webkit-app-region: drag zone, so the TOP
 * edge moves the window instead of resizing it. Left/right/bottom resize.
 *
 * Mount only in full mode; compact/orb windows are intentionally fixed-size.
 */
export function EdgeResize(): null {
  const mode = useUIStore((s) => s.mode)

  useEffect(() => {
    if (mode !== 'full') return

    let dragEdge: Edge | null = null
    let lastX = 0
    let lastY = 0

    const edgeAt = (x: number, y: number): Edge | null => {
      const w = window.innerWidth
      const h = window.innerHeight
      const n = y <= EDGE
      const s = y >= h - EDGE
      const e = x >= w - EDGE
      const wst = x <= EDGE
      // corners report the vertical edge so the cursor stays consistent
      // while dragging in from a corner
      if (n) return wst ? 'w' : e ? 'e' : 'n'
      if (s) return wst ? 'w' : e ? 'e' : 's'
      if (wst) return 'w'
      if (e) return 'e'
      return null
    }

    const cursorFor = (ed: Edge | null): string => {
      switch (ed) {
        case 'n':
        case 's':
          return 'ns-resize'
        case 'e':
        case 'w':
          return 'ew-resize'
        default:
          return ''
      }
    }

    const onMove = (ev: MouseEvent): void => {
      if (dragEdge) {
        const dx = ev.clientX - lastX
        const dy = ev.clientY - lastY
        lastX = ev.clientX
        lastY = ev.clientY
        window.cronus.app.resizeEdge(dragEdge, dx, dy)
        return
      }
      document.documentElement.style.cursor = cursorFor(edgeAt(ev.clientX, ev.clientY))
    }

    const onDown = (ev: MouseEvent): void => {
      const ed = edgeAt(ev.clientX, ev.clientY)
      if (!ed) return
      dragEdge = ed
      lastX = ev.clientX
      lastY = ev.clientY
      ev.preventDefault() // don't let an edge grab start a text selection
    }

    const onUp = (): void => {
      dragEdge = null
    }

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mousedown', onDown)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('mouseup', onUp)
      document.documentElement.style.cursor = ''
    }
  }, [mode])

  return null
}