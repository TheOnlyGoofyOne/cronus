/**
 * Portal orb assets (CRN-5 phone portal, 2026-12-25).
 *
 * The phone page is self-contained, but the REAL orb needs three.js and the
 * orb's shader/state tables. Instead of copying any of it (two sources of
 * truth = drift), everything is generated from the SAME modules the desktop
 * rig uses:
 *
 *   /assets/three.module.js  ← three itself (?raw of the package module)
 *   /assets/glsl.js          ← generated from src/shared/orb/orbShaders.ts
 *   /assets/orbConfig.js     ← generated from src/shared/orb/orbConfig.ts
 *   /assets/portalOrb.js     ← the vanilla-three scene (?raw of the file)
 *
 * portalOrb.js resolves 'three' via the page's import map and pulls the
 * shaders/table via sibling-relative imports — all under /assets/.
 */
import threeRaw from 'three?raw'
// three.module.js does a RELATIVE `import ... from './three.core.js'` — the
// browser resolves that against /assets/, so the core file must be served
// under that exact name. Vendored copy of node_modules/three/build/
// three.core.js (three@0.178.0) — RE-COPY IT when three is upgraded.
import threeCoreRaw from './orb/vendor/three.core.js?raw'
import portalOrbRaw from './orb/portalOrb.js?raw'
import {
  CORE_VERTEX,
  CORE_FRAGMENT,
  NUCLEUS_VERTEX,
  NUCLEUS_FRAGMENT,
  PARTICLE_VERTEX,
  PARTICLE_FRAGMENT
} from '../../../shared/orb/orbShaders'
import { ORB_STATES, LERP_RATE, ORB_FPS } from '../../../shared/orb/orbConfig'

const JS: string = 'text/javascript; charset=utf-8'

function glslModule(): string {
  const entries: Array<[string, string]> = [
    ['CORE_VERTEX', CORE_VERTEX],
    ['CORE_FRAGMENT', CORE_FRAGMENT],
    ['NUCLEUS_VERTEX', NUCLEUS_VERTEX],
    ['NUCLEUS_FRAGMENT', NUCLEUS_FRAGMENT],
    ['PARTICLE_VERTEX', PARTICLE_VERTEX],
    ['PARTICLE_FRAGMENT', PARTICLE_FRAGMENT]
  ]
  return (
    '// GENERATED from src/shared/orb/orbShaders.ts — do not edit.\n' +
    entries.map(([name, src]) => `export const ${name} = ${JSON.stringify(src)};`).join('\n')
  )
}

function configModule(): string {
  return (
    '// GENERATED from src/shared/orb/orbConfig.ts — do not edit.\n' +
    `export const ORB_STATES = ${JSON.stringify(ORB_STATES)};\n` +
    `export const LERP_RATE = ${LERP_RATE};\n` +
    `export const ORB_FPS = ${ORB_FPS};\n`
  )
}

export interface PortalAsset {
  type: string
  body: string
}

/** pathname → asset. Served by PortalService.handleHttp before the 404. */
export const PORTAL_ASSETS: Record<string, PortalAsset> = {
  '/assets/three.module.js': { type: JS, body: threeRaw },
  '/assets/three.core.js': { type: JS, body: threeCoreRaw },
  '/assets/glsl.js': { type: JS, body: glslModule() },
  '/assets/orbConfig.js': { type: JS, body: configModule() },
  '/assets/portalOrb.js': { type: JS, body: portalOrbRaw }
}