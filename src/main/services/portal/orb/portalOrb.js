/**
 * CRONUS Phone Portal — THE REAL ORB (stage 1: "the center cloud brain").
 *
 * A vanilla three.js twin of the desktop rig (src/renderer/src/features/orb/
 * OrbScene.tsx): plasma nucleus + energy lattice + holographic membrane, with
 * the SAME shaders (served from /assets/glsl.js — generated from
 * src/shared/orb/orbShaders.ts, single source of truth) and the SAME state
 * table (/assets/orbConfig.js, from src/shared/orb/orbConfig.ts).
 *
 * Build order (Alan, 2026-12-25): start with the center cloud brain, build
 * up. Stage 2 SHIPPED: orbiting particle field (600) + gyro rings A/B.
 * Stage 3 next: the face in the clouds (buildFaceGeometry + FACE_* shaders
 * from OrbScene.tsx, extracted to shared when we get there).
 *
 * Voice hooks are staged and intentionally unwired: setState('listening'|
 * 'speaking') and voice(level 0..1) exist so the phone orb reacts exactly
 * like the desktop the day phase-2 voice ships.
 */
// RELATIVE import, not the bare 'three' specifier: an import map would resolve
// 'three', but import maps need Safari 16.4+ — and the portal fell back to the
// 2D orb on an older iPhone (Alan, 2026-12-25 night). A relative path to the
// sibling asset resolves natively on every module-capable browser (Safari 11+).
import * as THREE from './three.module.js'
import {
  CORE_VERTEX,
  CORE_FRAGMENT,
  NUCLEUS_VERTEX,
  NUCLEUS_FRAGMENT,
  PARTICLE_VERTEX,
  PARTICLE_FRAGMENT
} from './glsl.js'
import { ORB_STATES, LERP_RATE, ORB_FPS } from './orbConfig.js'

export const ORB_STAGE = 'stage-2-particles-rings'

/* The phone page palette (phone.html :root). The desktop rig reads theme
   tokens instead; these match the portal's fixed theme. */
const ACCENT = '#7c6cff'
const ACCENT_BRIGHT = '#a89dff'

export function mount(canvas) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true })
  renderer.setClearColor(0x000000, 0)

  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 100)
  camera.position.set(0, 0, 6) // same camera as the desktop Canvas

  const accent = new THREE.Color(ACCENT)
  const accentBright = new THREE.Color(ACCENT_BRIGHT)

  // ── the nucleus: hot plasma heart ──
  const nucleusUniforms = {
    uTime: { value: 0 },
    uAmp: { value: ORB_STATES.idle.amp },
    uPulse: { value: 0 },
    uGlow: { value: 0.8 },
    uColor: { value: new THREE.Color() },
    uColorBright: { value: new THREE.Color() }
  }
  const nucleus = new THREE.Mesh(
    new THREE.SphereGeometry(0.55, 32, 32),
    new THREE.ShaderMaterial({
      vertexShader: NUCLEUS_VERTEX,
      fragmentShader: NUCLEUS_FRAGMENT,
      uniforms: nucleusUniforms,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending
    })
  )
  scene.add(nucleus)

  // ── the lattice: counter-rotating wireframe between nucleus and shell ──
  const lattice = new THREE.LineSegments(
    new THREE.WireframeGeometry(new THREE.IcosahedronGeometry(0.82, 1)),
    new THREE.LineBasicMaterial({
      color: accentBright,
      transparent: true,
      opacity: 0.32,
      depthWrite: false,
      blending: THREE.AdditiveBlending
    })
  )
  scene.add(lattice)

  // ── the membrane: outer holographic shell ──
  const coreUniforms = {
    uTime: { value: 0 },
    uAmp: { value: ORB_STATES.idle.amp },
    uFlow: { value: 0 },
    uPulse: { value: 0 },
    uRim: { value: 1 },
    uColor: { value: new THREE.Color() },
    uColorBright: { value: new THREE.Color() }
  }
  // membrane — the "pulsing cell" around lattice + nucleus. Desktop uses 1.15;
  // the phone shrinks it (Alan, 2026-12-25 night: −10%, then another −10%)
  // so the whole core fits a portrait screen with the rings.
  const membrane = new THREE.Mesh(
    new THREE.IcosahedronGeometry(0.93, 24),
    new THREE.ShaderMaterial({
      vertexShader: CORE_VERTEX,
      fragmentShader: CORE_FRAGMENT,
      uniforms: coreUniforms,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending
    })
  )
  scene.add(membrane)

  // ── particle field: 600 orbiting motes (positions computed in the shader) ──
  const PARTICLE_COUNT = 600
  const particleGeometry = new THREE.BufferGeometry()
  {
    const positions = new Float32Array(PARTICLE_COUNT * 3) // computed in shader
    const seeds = new Float32Array(PARTICLE_COUNT)
    const shells = new Float32Array(PARTICLE_COUNT)
    for (let i = 0; i < PARTICLE_COUNT; i++) {
      seeds[i] = Math.random()
      shells[i] = 1.7 + Math.random() * 1.6
    }
    particleGeometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    particleGeometry.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1))
    particleGeometry.setAttribute('aShell', new THREE.BufferAttribute(shells, 1))
    // positions are shader-generated; give the GPU an infinite-ish bound
    particleGeometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 10)
  }
  const particleUniforms = {
    uTime: { value: 0 },
    uRadiusScale: { value: 1 },
    uSpin: { value: 0 },
    uSize: { value: 9 },
    uColor: { value: new THREE.Color() }
  }
  const particles = new THREE.Points(
    particleGeometry,
    new THREE.ShaderMaterial({
      vertexShader: PARTICLE_VERTEX,
      fragmentShader: PARTICLE_FRAGMENT,
      uniforms: particleUniforms,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending
    })
  )
  scene.add(particles)

  // ── gyro rings — desktop radii 1.75 / 2.05, reduced for the phone (Alan,
  // 2026-12-25 night: A −25% then −10%; B −25% then −10% then −5%) so they
  // ride inside the portrait frame ──
  const ringA = new THREE.Mesh(
    new THREE.TorusGeometry(1.18, 0.012, 8, 128),
    new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0.55 })
  )
  const ringB = new THREE.Mesh(
    new THREE.TorusGeometry(1.32, 0.008, 8, 128),
    new THREE.MeshBasicMaterial({ color: accentBright, transparent: true, opacity: 0.3 })
  )
  scene.add(ringA, ringB)

  // ── state lerp — same table, same rate as the desktop ──
  const cur = Object.assign({}, ORB_STATES.idle)
  let target = ORB_STATES.idle
  let voiceLevel = 0 // stage-2 hook: the mic/TTS envelope feeds `level`
  let flowPhase = 0
  let spinPhase = 0
  let ringPhase = 0
  let lastT = 0
  let lastRender = 0
  let lastW = 0
  let lastH = 0

  function setState(s) {
    if (ORB_STATES[s]) target = ORB_STATES[s]
  }
  function voice(level) {
    voiceLevel = Math.max(0, Math.min(1, level || 0))
  }

  function frame(ts) {
    requestAnimationFrame(frame)
    // 60fps cap like the desktop ORB_FPS — nothing in the rig needs 120
    if (ts - lastRender < 1000 / ORB_FPS - 1) return
    const dt = Math.min((ts - lastT) / 1000 || 0, 0.05)
    lastT = ts
    lastRender = ts
    const t = ts / 1000

    const w = canvas.clientWidth
    const h = canvas.clientHeight
    if (!w || !h) return
    if (w !== lastW || h !== lastH) {
      lastW = w
      lastH = h
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75))
      renderer.setSize(w, h, false)
      camera.aspect = w / h
      camera.updateProjectionMatrix()
    }

    const k = Math.min(dt * LERP_RATE, 1)
    for (const key in cur) cur[key] += (target[key] - cur[key]) * k
    // integrated phase — same trick as the desktop: a speed change never
    // teleports the noise field (uFlow accumulates at the CURRENT speed)
    flowPhase += dt * cur.speed
    const level = voiceLevel
    // the particle field quickens a little with the voice (desktop formula —
    // the pitch term joins when voice lands). Rate integrated, so a speed
    // change eases in instead of teleporting every mote.
    const particleSpeed = cur.particleSpeed * (1 + level * 0.28)
    spinPhase += dt * particleSpeed
    ringPhase += dt * cur.ringSpeed

    // nucleus — slow tumble; voice flare formulas kept ready (level=0 until voice)
    nucleusUniforms.uTime.value = t
    nucleusUniforms.uAmp.value = cur.amp
    nucleusUniforms.uPulse.value = cur.pulse + level * 0.7
    nucleusUniforms.uGlow.value = 0.72 + level * 1.1 + cur.pulse * 0.2
    nucleusUniforms.uColor.value.copy(accent)
    nucleusUniforms.uColorBright.value.copy(accentBright)
    nucleus.rotation.y = t * 0.18
    nucleus.rotation.x = t * 0.1
    nucleus.scale.setScalar(1 + cur.pulse * 0.02 + level * 0.08)

    // lattice — gyroscopic counter-rotation
    lattice.rotation.y = -t * 0.22
    lattice.rotation.x = t * 0.14
    lattice.rotation.z = t * 0.06

    // membrane — flowing noise phase + rim light
    coreUniforms.uTime.value = t
    coreUniforms.uAmp.value = cur.amp * (1 + level * 0.6)
    coreUniforms.uFlow.value = flowPhase
    coreUniforms.uPulse.value = cur.pulse * 0.3 + level * 1.05
    coreUniforms.uRim.value = cur.rim + level * 1.1
    coreUniforms.uColor.value.copy(accent)
    coreUniforms.uColorBright.value.copy(accentBright)
    membrane.rotation.y = t * 0.12

    // particles — orbit phase + radius scale straight from the state table
    particleUniforms.uTime.value = t
    particleUniforms.uRadiusScale.value = cur.particleRadius
    particleUniforms.uSpin.value = spinPhase
    particleUniforms.uSize.value = 3 * (1 + level * 0.18)
    particleUniforms.uColor.value.copy(accent)

    // rings — spin from the integrated phase; slow wobble on the tilt
    ringA.rotation.z = ringPhase * 0.4
    ringA.rotation.x = Math.PI / 2.6 + Math.sin(t * 0.3) * 0.15
    ringB.rotation.z = -ringPhase * 0.28
    ringB.rotation.x = -Math.PI / 3.2 + Math.cos(t * 0.25) * 0.12

    renderer.render(scene, camera)
  }
  requestAnimationFrame(frame)

  return { setState, voice }
}