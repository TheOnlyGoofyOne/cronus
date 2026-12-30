import { create } from 'zustand'
import type { WindowMode } from '@shared/ipc'

type Phase = 'boot' | 'main'
type Panel =
  | 'none'
  | 'settings'
  | 'vault'
  | 'secrets'
  | 'dashboard'
  | 'apps'
  | 'studio'
  | 'personality'
  | 'cleaner'
  | 'schedules'
  | 'calendar'
  | 'eunomia'

interface UIState {
  phase: Phase
  paletteOpen: boolean
  activePanel: Panel
  mode: WindowMode
  /** false while the window is hidden to tray or minimised — visual loops park */
  windowVisible: boolean
  /** CRN-4 SPINE 4: the right-rail session library — present at all times,
   *  hideable; when open it moves the chat panel over to make space */
  libraryOpen: boolean
  /** CRN-4 SPINE 4: mirrored from ChatPanel — the library widens when the
   *  chat is on center stage (set by ChatPanel, read by SessionLibrary) */
  chatExpanded: boolean
  /** CRN-12: the embedded browser panel — right rail under the library rail;
   *  when open it shifts the chat over to make space (same reflow rule) */
  browserOpen: boolean
  init: () => void
  finishBoot: () => void
  togglePalette: (open?: boolean) => void
  setPanel: (panel: Panel) => void
  toggleLibrary: (open?: boolean) => void
  toggleBrowser: (open?: boolean) => void
  /** switch window presentation: full app / compact panel / floating orb */
  setMode: (mode: WindowMode) => void
  /** convenience: compact ⇄ full toggle */
  toggleCompact: () => void
}

let initialized = false

export const useUIStore = create<UIState>((set, get) => ({
  phase: 'boot',
  paletteOpen: false,
  activePanel: 'none',
  mode: 'full',
  windowVisible: true,
  libraryOpen: true,
  chatExpanded: false,
  browserOpen: false,

  init: () => {
    if (initialized) return
    initialized = true
    // main can change the mode too (tray, shortcuts) — mirror it
    window.cronus.app.onModeChanged((mode) => set({ mode }))
    // CRN-12: the agent opened the embedded browser — show Alan's panel
    window.cronus.browserPanel.onShow(() => set({ browserOpen: true }))
    // Chromium will not throttle us (backgroundThrottling is off, so voice
    // survives the tray), so main tells us when nobody can see the window and
    // the animation loops should stand down.
    window.cronus.app.onWindowHidden(() => set({ windowVisible: false }))
    window.cronus.app.onWindowShown(() => set({ windowVisible: true }))
  },

  finishBoot: () => set({ phase: 'main' }),
  togglePalette: (open) => set((s) => ({ paletteOpen: open ?? !s.paletteOpen })),
  setPanel: (panel) => set({ activePanel: panel }),
  toggleLibrary: (open) => set((s) => ({ libraryOpen: open ?? !s.libraryOpen })),
  toggleBrowser: (open) => set((s) => ({ browserOpen: open ?? !s.browserOpen })),

  setMode: (mode) => {
    void window.cronus.app.setMode(mode)
    set({ mode, activePanel: 'none', paletteOpen: false })
  },

  toggleCompact: () => get().setMode(get().mode === 'full' ? 'compact' : 'full')
}))
