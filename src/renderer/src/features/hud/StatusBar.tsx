import { useEffect, useState } from 'react'
import { motion } from 'framer-motion'
import { useAssistantStore } from '@/core/stores/useAssistantStore'
import { useUIStore } from '@/core/stores/useUIStore'
import { useSettingsStore } from '@/core/stores/useSettingsStore'
import { useNotificationStore } from '@/core/stores/useNotificationStore'
import { StatusDot } from '@/shared/ui/StatusDot'

const STATE_LABELS: Record<string, string> = {
  idle: 'Standing by',
  listening: 'Listening',
  thinking: 'Processing',
  speaking: 'Responding'
}

/** Frameless-window titlebar: wordmark, assistant state, window controls. */
export function StatusBar(): React.JSX.Element {
  const state = useAssistantStore((s) => s.state)
  const setPanel = useUIStore((s) => s.setPanel)
  const setMode = useUIStore((s) => s.setMode)
  const toggleCompact = useUIStore((s) => s.toggleCompact)
  // CRN-12: the browser globe (top bar, between Dashboard and Calendar)
  const browserOpen = useUIStore((s) => s.browserOpen && s.mode === 'full')
  const toggleBrowser = useUIStore((s) => s.toggleBrowser)
  // kill switch: browser.enabled off hides the globe entirely
  const browserEnabled = useSettingsStore((s) => s.settings.browser.enabled)
  const unread = useNotificationStore((s) => s.items.filter((i) => !i.read).length)
  const toggleCenter = useNotificationStore((s) => s.toggleCenter)

  // Track the window's real maximize state so the control icon flips between
  // maximize (☐) and restore (⧉) instead of being hardcoded. Main owns the
  // truth; we refresh on mount and on every viewport resize.
  const [maximized, setMaximized] = useState(false)
  useEffect(() => {
    let live = true
    const refresh = (): void => {
      void window.cronus.app
        .windowState()
        .then((s) => {
          if (live) setMaximized(s.maximized)
        })
        .catch(() => {})
    }
    refresh()
    window.addEventListener('resize', refresh)
    return () => {
      live = false
      window.removeEventListener('resize', refresh)
    }
  }, [])

  return (
    <motion.header
      className="absolute inset-x-0 top-0 z-30 flex h-11 items-center justify-between px-4"
      style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      initial={{ opacity: 0, y: -12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.5 }}
    >
      <div className="flex items-center gap-3">
        <span className="neon font-display text-sm font-bold tracking-[0.35em]">CRONUS</span>
        <div className="flex items-center gap-1.5 rounded-full border border-white/5 bg-black/20 px-2.5 py-1">
          <StatusDot active={state !== 'idle'} />
          <span className="font-mono text-[10px] uppercase tracking-widest text-dim">
            {STATE_LABELS[state]}
          </span>
        </div>
      </div>

      <div
        className="flex items-center gap-1"
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        <button
          onClick={() => setPanel('dashboard')}
          className="rounded-md px-2.5 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
          title="Dashboard"
        >
          ▦
        </button>
        {/* CRN-12: the browser — globe between Dashboard and Calendar (Alan's ruling) */}
        {browserEnabled && (
        <button
          onClick={() => toggleBrowser()}
          className={`rounded-md px-2.5 py-1 transition-colors hover:bg-white/5 ${
            browserOpen ? 'text-body' : 'text-dim'
          }`}
          title="Browser — embedded web panel"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
            <circle cx="12" cy="12" r="9" />
            <ellipse cx="12" cy="12" rx="4" ry="9" />
            <path d="M3.5 9h17M3.5 15h17" />
          </svg>
        </button>
        )}
        {/* the panel close — one level UP, on the main window's top bar (Alan's
            ruling); only present while the browser panel is open */}
        {browserOpen && (
          <button
            onClick={() => toggleBrowser(false)}
            className="rounded-md px-2.5 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
            title="Close the browser panel"
          >
            ✕
          </button>
        )}
        <button
          onClick={() => setPanel('schedules')}
          className="rounded-md px-2.5 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
          title="Calendar — scheduled timers & daily jobs"
        >
          📅
        </button>
        {/* CRN-4 (ruling 9): the notes Workspace button is gone — notes are dead */}
        <button
          onClick={() => setPanel('studio')}
          className="rounded-md px-2.5 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
          title="Studio — code editor & terminal"
        >
          ⌨
        </button>
        <button
          onClick={() => setPanel('cleaner')}
          className="rounded-md px-2.5 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
          title="System Cleaner — scan, optimize & free space"
        >
          ✦
        </button>
        <button
          onClick={() => toggleCenter()}
          className="relative rounded-md px-2.5 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
          title="Notifications"
        >
          ◔
          {unread > 0 && (
            <span
              className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-0.5 font-mono text-[8px] font-bold"
              style={{ background: 'var(--accent)', color: 'var(--bg)' }}
            >
              {unread}
            </span>
          )}
        </button>
        <button
          onClick={() => setMode('orb')}
          className="rounded-md px-2.5 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
          title="Shrink to floating orb"
        >
          ◉
        </button>
        <button
          onClick={toggleCompact}
          className="rounded-md px-2.5 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
          title="Compact mode — floating Cronus"
        >
          ⧉
        </button>
        <button
          onClick={() => setPanel('vault')}
          className="rounded-md px-2.5 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
          title="Vault — memories, permissions, audit log"
        >
          ◈
        </button>
        <button
          onClick={() => setPanel('settings')}
          className="rounded-md px-2.5 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
          title="Settings"
        >
          ⚙
        </button>
        <button
          onClick={() => void window.cronus.app.windowControl('minimize')}
          className="rounded-md px-2.5 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
        >
          —
        </button>
        <button
          onClick={() => void window.cronus.app.windowControl('maximize')}
          className="rounded-md px-2.5 py-1 font-mono text-xs text-dim transition-colors hover:bg-white/5 hover:text-body"
          title={maximized ? 'Restore window' : 'Maximize window'}
        >
          {maximized ? '⧉' : '☐'}
        </button>
        <button
          onClick={() => void window.cronus.app.windowControl('close')}
          className="rounded-md px-2.5 py-1 font-mono text-xs text-dim transition-colors hover:bg-red-500/20 hover:text-red-300"
          title="Hide to tray (CRONUS keeps running — quit from the tray icon)"
        >
          ✕
        </button>
      </div>
    </motion.header>
  )
}
