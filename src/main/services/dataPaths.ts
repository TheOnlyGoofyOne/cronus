import { app } from 'electron'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * CRN-19 (2026-12-30): Cronus's own data home — the organs live in the app
 * root (D:\Running_Tools\cronus), NOT in the Electron profile.
 *
 * The profile (%APPDATA%\CRONUS) keeps only plumbing: caches, Chromium
 * storage, and Local State — the safeStorage key store. safeStorage blobs
 * are tied to the profile's Local State, NOT to where the data files sit,
 * so organs moved here stay decryptable across the move and across source
 * folder renames (that was the whole fear; the profile is the key's home).
 *
 * Dev-run assumption: `npm run dev` / `electron .` from the project root,
 * so app.getAppPath() IS the Cronus home. A packaged install would need a
 * userData-anchored layout instead — not a mode this machine uses.
 */

/** Cronus home — the folder this source tree lives in */
export function cronusRoot(): string {
  return app.getAppPath()
}

/** databases\ — every .db plus the machine-state files (settings, mcp.json) */
export function dataHome(): string {
  const dir = join(app.getAppPath(), 'databases')
  mkdirSync(dir, { recursive: true })
  return dir
}

/** briefs\ — logged briefs (CRN-22). Artifacts, not organs: one .md per fire. */
export function briefsHome(): string {
  const dir = join(app.getAppPath(), 'briefs')
  mkdirSync(dir, { recursive: true })
  return dir
}