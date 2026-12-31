import { app, clipboard, Menu, type BrowserWindow, type MenuItemConstructorOptions } from 'electron'

/**
 * Right-click text menu — spell suggestions + standard edit actions.
 *
 * Alan, 2026-12-31: "right click and select the proper spelling is not
 * native to Cronus? It knows the word is misspelled" — the Chromium
 * spellchecker runs (Electron 9+ enables it by default; Windows/Linux use
 * Hunspell dictionaries) and underlines typos, but ELECTRON NEVER POPS ITS
 * OWN CONTEXT MENU. The app must listen for the webContents 'context-menu'
 * event, which carries params.misspelledWord + params.dictionarySuggestions,
 * and build the Menu itself. Cronus had no handler, so suggestions arrived
 * at a house with nobody living in it.
 *
 * This is the standard Electron pattern (OpenWork, j3-bots, Craft all
 * shipped the same fix for the same wall). Surfaces in EVERY text field of
 * the main window — chat composer, prompt editor, settings inputs:
 *   - up to 8 spelling suggestions (click applies via replaceMisspelling)
 *   - Add to Dictionary
 *   - Copy Link when right-clicking a link
 *   - undo/redo/cut/copy/paste/delete/select-all, each shown only when the
 *     platform editFlags say it applies
 *
 * No double menus: the renderer's custom DOM menus (browser tab strip,
 * session library rows) call preventDefault(), which stops Chromium from
 * ever emitting 'context-menu' to the main process — those keep owning
 * their own right-clicks.
 */
export function installTextContextMenu(win: BrowserWindow): void {
  ensureSpellcheckLanguage(win)

  win.webContents.on('context-menu', (_event, params) => {
    if (win.isDestroyed()) return
    const ses = win.webContents.session
    const template: MenuItemConstructorOptions[] = []

    // 1. spelling — the whole point of this file
    if (params.misspelledWord) {
      const suggestions = params.dictionarySuggestions.slice(0, 8)
      if (suggestions.length > 0) {
        for (const s of suggestions) {
          template.push({
            label: s,
            click: () => {
              if (!win.isDestroyed()) win.webContents.replaceMisspelling(s)
            }
          })
        }
      } else {
        template.push({ label: 'No spelling suggestions', enabled: false })
      }
      template.push({ type: 'separator' })
      template.push({
        label: 'Add to Dictionary',
        click: () => {
          if (!win.isDestroyed()) ses.addWordToSpellCheckerDictionary(params.misspelledWord)
        }
      })
      template.push({ type: 'separator' })
    }

    // 2. links
    if (params.linkURL) {
      template.push({ label: 'Copy Link', click: () => clipboard.writeText(params.linkURL) })
      template.push({ type: 'separator' })
    }

    // 3. edit actions — only the ones that actually apply right now
    const f = params.editFlags
    if (f.canUndo) template.push({ role: 'undo' })
    if (f.canRedo) template.push({ role: 'redo' })
    if (f.canUndo || f.canRedo) template.push({ type: 'separator' })
    if (f.canCut) template.push({ role: 'cut' })
    if (f.canCopy) template.push({ role: 'copy' })
    if (f.canPaste) template.push({ role: 'paste' })
    if (f.canDelete) template.push({ role: 'delete' })
    if (f.canSelectAll) {
      template.push({ type: 'separator' })
      template.push({ role: 'selectAll' })
    }

    // nothing to offer (blank space, no selection, no typo, no link)?
    // stay silent — do not pop an empty menu
    if (template.length === 0) return

    const menu = Menu.buildFromTemplate(template)
    menu.popup({ window: win, x: params.x, y: params.y })
  })
}

/**
 * Make sure a dictionary is actually loaded. On Windows/Linux Electron only
 * enables the language matching the OS locale by default, and a failed or
 * missing dictionary is SILENT (no words ever flagged). Pick the system's
 * preferred languages, fall back to en-US, and let a missing dictionary
 * trigger its download. macOS uses the native system spellchecker and does
 * not need (or want) this call.
 */
function ensureSpellcheckLanguage(win: BrowserWindow): void {
  if (process.platform === 'darwin') return
  try {
    const ses = win.webContents.session
    const available = ses.availableSpellCheckerLanguages
    const preferred = app.getPreferredSystemLanguages().filter((l) => available.includes(l))
    const langs = preferred.length > 0 ? preferred : available.includes('en-US') ? ['en-US'] : []
    if (langs.length > 0) ses.setSpellCheckerLanguages(langs)
  } catch {
    // a spellchecker that cannot configure itself must never take the app down
  }
}