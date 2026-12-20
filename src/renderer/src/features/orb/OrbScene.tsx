import { useMemo, useRef } from 'react'
import { Canvas, useFrame } from '@react-three/fiber'
import * as THREE from 'three'
import { useAssistantStore } from '@/core/stores/useAssistantStore'
import { useSettingsStore } from '@/core/stores/useSettingsStore'
import { useUIStore } from '@/core/stores/useUIStore'
import { useVoiceStore } from '@/features/voice/useVoiceStore'
import { voiceSignal } from '@/core/voice/voiceSignal'
import { FrameDriver } from '@/shared/three/FrameDriver'
import { CANVAS_GL, MsaaRender } from '@/shared/three/MsaaRender'
import { THEMES } from '@/core/theme/themes'
import { LERP_RATE, ORB_FPS, ORB_STATES, type OrbParams } from './orbConfig'
import {
  CORE_FRAGMENT,
  CORE_VERTEX,
  NUCLEUS_FRAGMENT,
  NUCLEUS_VERTEX,
  PARTICLE_FRAGMENT,
  PARTICLE_VERTEX
} from './shaders'

const PARTICLE_COUNT = 600

/** true while the cursor is over the orb canvas (gates the hover reaction) */
const pointerSignal = { inside: false }

/** smooth anatomical falloff helper — gaussian bump in normalised UV space */
function gaussian2D(x: number, y: number, cx: number, cy: number, sx: number, sy: number): number {
  const dx = (x - cx) / sx
  const dy = (y - cy) / sy
  return Math.exp(-0.5 * (dx * dx + dy * dy))
}

/** smoothstep — clamped Hermite interpolation, for soft feature boundaries */
function smoothstep(min: number, max: number, value: number): number {
  const x = Math.max(0, Math.min(1, (value - min) / (max - min)))
  return x * x * (3 - 2 * x)
}

/**
 * THE FACE IN THE CLOUDS — procedural anatomical face mesh (Gemini, Dec 20).
 * A high-res plane tapered into a head silhouette (wide cranium, tapered jaw),
 * then sculpted with gaussian reliefs: brow ridge, eye sockets (with eyeball
 * mounds so they read as eyes, not voids), nose bridge/tip/wings, cheekbones
 * and hollows, lips and chin, temple and jawline definition. Edges curve
 * backward in Z so the perimeter stays tucked inside the membrane and only the
 * features (nose, brow) break through when the face surfaces.
 */
function buildFaceGeometry(height: number, segX = 96, segY = 128): THREE.BufferGeometry {
  const width = height * 0.72
  const geo = new THREE.PlaneGeometry(width, height, segX, segY)
  const pos = geo.attributes.position as THREE.BufferAttribute

  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i)
    let y = pos.getY(i)

    // normalised coords in [-1, 1]
    const nx = x / (width * 0.5)
    const ny = y / (height * 0.5)

    // 1. taper the grid into a head silhouette (wider cranium, tapered jaw)
    const jawTaper = ny < 0 ? 1.0 - 0.38 * Math.pow(Math.abs(ny), 1.45) : 1.0 - 0.14 * Math.pow(ny, 2.2)
    x *= jawTaper

    // pull the bottom corners up slightly to round the chin
    const chinCurve = Math.pow(Math.abs(nx), 2.2) * (ny < -0.3 ? (ny + 0.3) * 0.25 : 0)
    y -= chinCurve * (height * 0.5)

    // re-evaluate normalised X after tapering
    const anx = Math.abs(x / (width * 0.5))

    // 2. cranial + facial base curvature (edges bow backward, -Z)
    const radialDist = Math.min(1.2, Math.hypot(anx * 1.05, ny * 0.92))
    let z = Math.cos(radialDist * Math.PI * 0.46) * 0.34

    // 3. forehead + brow ridge (incl. glabella between the brows)
    const forehead = gaussian2D(anx, ny, 0.0, 0.52, 0.55, 0.28) * 0.06
    const browRidge =
      gaussian2D(anx, ny, 0.24, 0.25, 0.28, 0.075) * 0.065 +
      gaussian2D(anx, ny, 0.0, 0.23, 0.14, 0.06) * 0.045

    // 4. eye sockets (deep stylized recesses) + eyeball mound so it reads as an eye
    const eyeSocket = gaussian2D(anx, ny, 0.32, 0.12, 0.16, 0.095) * -0.115
    const eyeMound = gaussian2D(anx, ny, 0.31, 0.115, 0.085, 0.055) * 0.032

    // 5. nose bridge, tip & wings, philtrum
    const noseVerticalMask = smoothstep(0.28, 0.15, ny) * smoothstep(-0.22, -0.1, ny)
    const noseBridge = Math.exp(-0.5 * Math.pow(anx / 0.085, 2)) * noseVerticalMask * 0.11
    const noseTip = gaussian2D(anx, ny, 0.0, -0.11, 0.095, 0.075) * 0.095
    const noseWings = gaussian2D(anx, ny, 0.115, -0.13, 0.065, 0.05) * 0.035
    const philtrum = gaussian2D(anx, ny, 0.0, -0.22, 0.045, 0.06) * -0.015

    // 6. cheekbones + hollows
    const cheekbone = gaussian2D(anx, ny, 0.44, -0.03, 0.2, 0.13) * 0.068
    const cheekHollow = gaussian2D(anx, ny, 0.42, -0.32, 0.18, 0.18) * -0.035

    // 7. lips + chin
    const upperLip = gaussian2D(anx, ny, 0.0, -0.31, 0.17, 0.045) * 0.038
    const lipPart = gaussian2D(anx, ny, 0.0, -0.36, 0.16, 0.022) * -0.022
    const lowerLip = gaussian2D(anx, ny, 0.0, -0.41, 0.14, 0.045) * 0.034
    const chin = gaussian2D(anx, ny, 0.0, -0.62, 0.18, 0.13) * 0.055

    // 8. temple + jawline definition
    const temple = gaussian2D(anx, ny, 0.68, 0.25, 0.18, 0.22) * -0.03

    // combine all anatomical reliefs
    z +=
      forehead + browRidge + eyeSocket + eyeMound + noseBridge + noseTip +
      noseWings + philtrum + cheekbone + cheekHollow + upperLip + lipPart +
      lowerLip + chin + temple

    // scale Z depth proportionally to face height
    z *= height * 0.72

    pos.setXYZ(i, x, y, z)
  }

  // center Z-origin so the nose tip sits around z = +0.32 * height
  geo.computeBoundingBox()
  const zOffset = (geo.boundingBox.max.z + geo.boundingBox.min.z) * 0.5
  geo.translate(0, 0, -zOffset)

  // smooth vertex normals — lighting/Fresnel flows like liquid vapor
  geo.computeVertexNormals()
  return geo
}

/**
 * THE FACE'S SKIN — holographic GLSL: fresnel rim glow (strongest at grazing
 * angles: nose ridge, cheekbones, brow), soft subsurface body sheen so the
 * nucleus glows faintly through it, UV edge feathering so the mask dissolves
 * organically into vapor instead of cutting off hard, and micro scan-lines +
 * vapor pulse for hologram shimmer.
 */
const FACE_VERTEX = /* glsl */ `
  varying vec3 vNormalView;
  varying vec3 vViewPosition;
  varying vec3 vLocalPos;
  varying vec2 vUv;

  void main() {
    vUv = uv;
    vLocalPos = position;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    vViewPosition = -mvPosition.xyz;
    vNormalView = normalize(normalMatrix * normal);
    gl_Position = projectionMatrix * mvPosition;
  }
`

const FACE_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform vec3 uCoreColor;
  uniform vec3 uRimColor;
  uniform float uOpacity;
  uniform float uRimPower;

  varying vec3 vNormalView;
  varying vec3 vViewPosition;
  varying vec3 vLocalPos;
  varying vec2 vUv;

  void main() {
    vec3 normal = normalize(vNormalView);
    vec3 viewDir = normalize(vViewPosition);

    // fresnel rim glow — strongest at grazing angles
    float NdotV = clamp(dot(normal, viewDir), 0.0, 1.0);
    float fresnel = pow(1.0 - NdotV, uRimPower);

    // subsurface body sheen — keeps the face readable as translucent skin
    // while letting the nucleus show through
    float bodySheen = smoothstep(0.0, 0.85, NdotV) * 0.28;

    // edge feathering — the mask perimeter dissolves into vapor
    float edgeDist = length(vUv - vec2(0.5)) * 2.0;
    float edgeFade = 1.0 - smoothstep(0.62, 0.98, edgeDist);

    // holographic shimmer + micro scan-lines
    float scanline = sin(vLocalPos.y * 140.0 - uTime * 2.2) * 0.04 + 0.96;
    float vaporPulse = sin(vLocalPos.y * 6.0 + vLocalPos.x * 4.0 - uTime * 1.4) * 0.06 + 0.94;

    vec3 color = mix(uCoreColor, uRimColor, fresnel * 0.85 + 0.15);
    color *= (1.0 + fresnel * 1.45) * scanline * vaporPulse;

    float alpha = (max(fresnel, 0.45) * 0.85 + bodySheen) * edgeFade * uOpacity;

    gl_FragColor = vec4(color, clamp(alpha, 0.0, 1.0));
  }
`

function OrbRig(): React.JSX.Element {
  const coreMat = useRef<THREE.ShaderMaterial>(null)
  const nucleusMat = useRef<THREE.ShaderMaterial>(null)
  const nucleusMesh = useRef<THREE.Mesh>(null)
  const lattice = useRef<THREE.LineSegments>(null)
  const particleMat = useRef<THREE.ShaderMaterial>(null)
  const coreMesh = useRef<THREE.Mesh>(null)
  const ringA = useRef<THREE.Mesh>(null)
  const ringB = useRef<THREE.Mesh>(null)
  const face = useRef<THREE.Group>(null)
  /** slow pulse cycle for the face manifest — surfaces through the membrane,
   *  holds, recedes back into the cloud (Alan's vision, Dec 20) */
  const facePulse = useRef(0)

  // live params lerped toward the current assistant state each frame
  const current = useRef<OrbParams>({ ...ORB_STATES.idle })
  /** 0..1 hover intensity — the orb leans toward and brightens near the cursor */
  const hover = useRef(0)
  /** smoothed voice envelope — quick attack, gentle release, so the orb
   *  breathes with speech instead of jittering frame-to-frame */
  const smoothLevel = useRef(0)
  /** smoothed voice pitch/brightness — drives the hue shimmer + rim, so the
   *  orb shifts colour with pitch, not just size with volume */
  const smoothPitch = useRef(0)
  /** time-integrated animation phases. Accumulating phase at the current speed
   *  (rather than multiplying elapsed time by a changing speed in the shader)
   *  keeps motion continuous when the speed changes — no teleport/jitter. */
  const flowPhase = useRef(0)
  const spinPhase = useRef(0)
  const ringPhase = useRef(0)

  const theme = useSettingsStore((s) => s.settings.theme)
  const { accent, accentBright } = useMemo(() => {
    const t = THEMES[theme].tokens
    return {
      accent: new THREE.Color(t.accent),
      accentBright: new THREE.Color(t.accentBright)
    }
  }, [theme])
  // scratch colour reused each frame for the pitch-driven hue shimmer (no
  // per-frame allocation)
  const voiceColor = useMemo(() => new THREE.Color(), [])

  const coreUniforms = useMemo(
    () => ({
      uTime: { value: 0 },
      uAmp: { value: ORB_STATES.idle.amp },
      uFlow: { value: 0 },
      uPulse: { value: 0 },
      uRim: { value: 1 },
      uColor: { value: new THREE.Color() },
      uColorBright: { value: new THREE.Color() }
    }),
    []
  )

  const nucleusUniforms = useMemo(
    () => ({
      uTime: { value: 0 },
      uAmp: { value: ORB_STATES.idle.amp },
      uPulse: { value: 0 },
      uGlow: { value: 0.8 },
      uColor: { value: new THREE.Color() },
      uColorBright: { value: new THREE.Color() }
    }),
    []
  )

  // a geometric energy lattice suspended between the nucleus and the shell
  const latticeGeometry = useMemo(
    () => new THREE.WireframeGeometry(new THREE.IcosahedronGeometry(0.82, 1)),
    []
  )

  const particleUniforms = useMemo(
    () => ({
      uTime: { value: 0 },
      uRadiusScale: { value: 1 },
      uSpin: { value: 0 },
      uSize: { value: 9 },
      uColor: { value: new THREE.Color() }
    }),
    []
  )

  // THE FACE IN THE CLOUDS — anatomical face mesh (Gemini sculpt, Dec 20).
  // Sized at ~85% of orb height so the full face sits just behind the
  // membrane; the pulse carries it forward until only nose/brow break through.
  // (Alan, Dec 20: size +25% — the ghost face needed to actually read.)
  const faceGeometry = useMemo(() => buildFaceGeometry(0.85, 96, 128), [])

  // the face's skin — time drives the holographic shimmer/scanlines
  const faceMat = useRef<THREE.ShaderMaterial>(null)
  const faceUniforms = useMemo(
    () => ({
      uTime: { value: 0 },
      uCoreColor: { value: accent.clone() },
      uRimColor: { value: accentBright.clone() },
      uOpacity: { value: 0.85 },
      uRimPower: { value: 2.35 }
    }),
    [accent, accentBright]
  )

  const particleGeometry = useMemo(() => {
    const geo = new THREE.BufferGeometry()
    const positions = new Float32Array(PARTICLE_COUNT * 3) // computed in shader
    const seeds = new Float32Array(PARTICLE_COUNT)
    const shells = new Float32Array(PARTICLE_COUNT)
    for (let i = 0; i < PARTICLE_COUNT; i++) {
      seeds[i] = Math.random()
      shells[i] = 1.7 + Math.random() * 1.6
    }
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1))
    geo.setAttribute('aShell', new THREE.BufferAttribute(shells, 1))
    // positions are shader-generated; give the GPU an infinite-ish bound
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 10)
    return geo
  }, [])

  useFrame((state, delta) => {
    const st = useAssistantStore.getState().state
    const target = ORB_STATES[st]
    const c = current.current
    const k = Math.min(delta * LERP_RATE, 1)

    c.amp += (target.amp - c.amp) * k
    c.speed += (target.speed - c.speed) * k
    c.rim += (target.rim - c.rim) * k
    c.pulse += (target.pulse - c.pulse) * k
    c.particleRadius += (target.particleRadius - c.particleRadius) * k
    c.particleSpeed += (target.particleSpeed - c.particleSpeed) * k
    c.ringSpeed += (target.ringSpeed - c.ringSpeed) * k

    const t = state.clock.elapsedTime

    // real audio envelope (mic while listening, TTS while speaking), smoothed
    // like a VU meter: rises quickly, falls gently — reads as calm breathing
    // rather than a twitchy reaction to every syllable.
    const raw = voiceSignal.level
    const sl = smoothLevel.current
    smoothLevel.current += (raw - sl) * Math.min(delta * (raw > sl ? 11 : 3.5), 1)
    // the voice is the star. Apply the strong listening reaction whenever the
    // mic is actively capturing — that includes HANDS-FREE passive listening,
    // where the assistant state is still 'idle' while it waits for the wake
    // word, so the orb clearly reacts to "Cronus…". Lift the envelope with a
    // perceptual curve (pow < 1) so even QUIET speech is visible, then a strong
    // gain. Speaking (its own reply) reacts too, a touch softer.
    const micLive = useVoiceStore.getState().micMode !== 'off'
    const activelyListening = st === 'listening' || (micLive && st === 'idle')
    let env = smoothLevel.current
    let voiceGain = 1.0
    if (st === 'speaking') {
      voiceGain = 1.4
    } else if (activelyListening) {
      env = Math.pow(env, 0.5) // quiet speech → much more visible
      voiceGain = 2.15
    }
    const level = Math.min(1.5, env * voiceGain)

    // smoothed pitch (spectral brightness), gated by how live the voice is so it
    // only tints while actually speaking/listening — snappier attack than the
    // volume envelope so pitch changes read instantly.
    const rawPitch = voiceSignal.pitch
    const sp = smoothPitch.current
    smoothPitch.current += (rawPitch - sp) * Math.min(delta * (rawPitch > sp ? 14 : 6), 1)
    const voicePitch = smoothPitch.current * Math.min(1, level * 2.2)

    // Advance the integrated animation phases at the current speeds. Clamp the
    // step so a stalled/backgrounded frame (large delta) can't jump the phase.
    // The particle field quickens a little with the voice (louder + higher →
    // livelier), but because we integrate the RATE the transition is seamless.
    const dt = Math.min(delta, 0.05)
    flowPhase.current += dt * c.speed
    const particleSpeed = c.particleSpeed * (1 + level * 0.28 + voicePitch * 0.18)
    spinPhase.current += dt * particleSpeed
    ringPhase.current += dt * c.ringSpeed

    // pointer proximity to the orb (screen centre) → premium hover reaction
    const px = state.pointer.x
    const py = state.pointer.y
    // only react while the cursor is actually over the canvas (pointer
    // defaults to centre before any move — this avoids a false boost)
    const proximity = pointerSignal.inside
      ? Math.max(0, 1 - Math.hypot(px, py) / 0.6)
      : 0
    // ease in/out gently so the reaction feels calm, not twitchy
    hover.current += (proximity - hover.current) * Math.min(delta * 2, 1)
    const hv = hover.current

    // pitch shimmer: lean the core hue toward the bright accent as the voice
    // rises in pitch, so timbre — not just loudness — moves the orb
    voiceColor.copy(accent).lerp(accentBright, Math.min(0.7, voicePitch * 0.7))

    if (coreMat.current) {
      const u = coreMat.current.uniforms
      u.uTime.value = t
      // the voice drives LIGHT (rim glow) most, plus a lively wave — the orb
      // visibly lights up and ripples to the audio, pitch adding extra rim
      u.uAmp.value = c.amp * (1 + level * 0.6)
      u.uFlow.value = flowPhase.current
      u.uPulse.value = c.pulse * 0.3 + level * 1.05
      u.uRim.value = c.rim + level * 1.1 + voicePitch * 0.5 + hv * 0.28
      ;(u.uColor.value as THREE.Color).copy(voiceColor)
      ;(u.uColorBright.value as THREE.Color).copy(accentBright)
    }
    if (nucleusMat.current) {
      const u = nucleusMat.current.uniforms
      u.uTime.value = t
      u.uAmp.value = c.amp
      // the hot core flares with the voice — the most eye-catching reaction
      u.uPulse.value = c.pulse + level * 0.7
      u.uGlow.value = 0.72 + level * 1.1 + c.pulse * 0.2 + hv * 0.15
      ;(u.uColor.value as THREE.Color).copy(voiceColor)
      ;(u.uColorBright.value as THREE.Color).copy(accentBright)
    }
    if (nucleusMesh.current) {
      // slow tumble; a swell on the voice, kept controlled so it reads premium
      nucleusMesh.current.rotation.y = t * 0.18
      nucleusMesh.current.rotation.x = t * 0.1
      nucleusMesh.current.scale.setScalar(1 + c.pulse * 0.02 + level * 0.08)
    }
    if (lattice.current) {
      // the lattice counter-rotates against the core for a gyroscopic feel
      lattice.current.rotation.y = -t * 0.22 + px * 0.1 * hv
      lattice.current.rotation.x = t * 0.14 - py * 0.1 * hv
      lattice.current.rotation.z = t * 0.06
    }
    if (particleMat.current) {
      const u = particleMat.current.uniforms
      u.uTime.value = t
      u.uRadiusScale.value = c.particleRadius
      // orbital motion comes from the integrated spin phase (see above); size
      // brightens a little with volume for a responsive shimmer
      u.uSpin.value = spinPhase.current
      u.uSize.value = 3 * (1 + level * 0.18)
      ;(u.uColor.value as THREE.Color).copy(voiceColor)
    }
    if (coreMesh.current) {
      // gentle parallax lean toward the cursor — small and smooth
      coreMesh.current.rotation.y = t * 0.12 + px * 0.12 * hv
      coreMesh.current.rotation.x = -py * 0.12 * hv
      coreMesh.current.scale.setScalar(1 + hv * 0.02)
    }
    if (ringA.current) {
      // spin from the integrated ring phase so a state change in ringSpeed
      // eases in instead of jumping (same reason as the particle spin)
      ringA.current.rotation.z = ringPhase.current * 0.4
      ringA.current.rotation.x = Math.PI / 2.6 + Math.sin(t * 0.3) * 0.15
    }
    if (ringB.current) {
      ringB.current.rotation.z = -ringPhase.current * 0.28
      ringB.current.rotation.x = -Math.PI / 3.2 + Math.cos(t * 0.25) * 0.12
    }
    if (face.current) {
      // THE FACE IN THE CLOUDS: a slow pulse cycle — the skull surfaces forward
      // through the membrane, holds long enough to read, then sinks back into
      // the nucleus glow. sin² of a slowly advancing phase gives a smooth
      // surface/hold/recede with dwell at the surface (Alan's vision, Dec 20).
      facePulse.current += dt * 0.35 // full cycle ≈ 18 s
      const s = Math.max(0, Math.sin(facePulse.current))
      const surf = s * s
      face.current.position.z = -0.6 + 1.25 * surf
    }
    if (faceMat.current) {
      faceMat.current.uniforms.uTime.value = t
      // slow breathing light pulse — the face surfaces and sinks in LIGHT.
      // (Alan, Dec 20) Full range: every breath starts AND ends at absolute 0,
      // then she sits DARK for a full second before the next breath. The sine
      // is phase-shifted to begin at its trough (sin=-PI/2) so the pulse
      // fades up from black instead of popping in at half brightness.
      const PULSE_PERIOD = (Math.PI * 2) / 1.4 // same ~4.5 s rhythm he approved
      const DARK_HOLD = 1.0 // one full second of true nothing
      const local = t % (PULSE_PERIOD + DARK_HOLD)
      const breathe =
        local < DARK_HOLD
          ? 0
          : 0.5 + 0.5 * Math.sin((local - DARK_HOLD) * 1.4 - Math.PI / 2)
      faceMat.current.uniforms.uOpacity.value = breathe
    }
  })

  return (
    <>
      {/* glowing plasma nucleus — the hot heart of the core */}
      <mesh ref={nucleusMesh}>
        <sphereGeometry args={[0.55, 32, 32]} />
        <shaderMaterial
          ref={nucleusMat}
          vertexShader={NUCLEUS_VERTEX}
          fragmentShader={NUCLEUS_FRAGMENT}
          uniforms={nucleusUniforms}
          transparent
          depthWrite={false}
          blending={THREE.AdditiveBlending}
        />
      </mesh>

      {/* geometric energy lattice around the nucleus */}
      <lineSegments ref={lattice} geometry={latticeGeometry}>
        <lineBasicMaterial
          color={accentBright}
          transparent
          opacity={0.32}
          depthWrite={false}
          blending={THREE.AdditiveBlending}
        />
      </lineSegments>

      {/* the outer holographic membrane */}
      <mesh ref={coreMesh}>
        <icosahedronGeometry args={[1.15, 24]} />
        <shaderMaterial
          ref={coreMat}
          vertexShader={CORE_VERTEX}
          fragmentShader={CORE_FRAGMENT}
          uniforms={coreUniforms}
          transparent
          depthWrite={false}
          blending={THREE.AdditiveBlending}
        />
      </mesh>

      {/* orbiting particle field */}
      <points geometry={particleGeometry}>
        <shaderMaterial
          ref={particleMat}
          vertexShader={PARTICLE_VERTEX}
          fragmentShader={PARTICLE_FRAGMENT}
          uniforms={particleUniforms}
          transparent
          depthWrite={false}
          blending={THREE.AdditiveBlending}
        />
      </points>

      {/* THE FACE — an anatomical holographic face with real SKIN (not a lattice)
          that pulses forward through the membrane and recedes behind it (Alan's
          vision: Sasha trying to get out of the clouds). Gemini sculpt, Dec 20. */}
      {/* 10px down on screen ≈ 0.045 world units at this camera (z=6, fov 42) */}
      <group ref={face} position={[0, 0.005, -0.6]}>
        <mesh geometry={faceGeometry} renderOrder={2}>
          <shaderMaterial
            ref={faceMat}
            vertexShader={FACE_VERTEX}
            fragmentShader={FACE_FRAGMENT}
            uniforms={faceUniforms}
            transparent
            depthWrite={false}
            side={THREE.FrontSide}
            blending={THREE.AdditiveBlending}
          />
        </mesh>
      </group>

      {/* gyroscope rings */}
      <mesh ref={ringA}>
        <torusGeometry args={[1.75, 0.012, 8, 128]} />
        <meshBasicMaterial color={accent} transparent opacity={0.55} />
      </mesh>
      <mesh ref={ringB}>
        <torusGeometry args={[2.05, 0.008, 8, 128]} />
        <meshBasicMaterial color={accentBright} transparent opacity={0.3} />
      </mesh>
    </>
  )
}

/** The AI Core canvas — mounted once, animating whenever it can be seen. */
export function OrbScene(): React.JSX.Element {
  // Hidden to tray / minimised, the scene renders for nobody. Chromium will not
  // throttle it for us (backgroundThrottling is off so voice survives the tray),
  // so park the render loop explicitly and resume it untouched on the way back.
  const visible = useUIStore((s) => s.windowVisible)
  return (
    <Canvas
      frameloop="never"
      camera={{ position: [0, 0, 6], fov: 42 }}
      dpr={[1, 1.75]}
      gl={CANVAS_GL}
      style={{ background: 'transparent' }}
      onPointerMove={() => {
        pointerSignal.inside = true
      }}
      onPointerLeave={() => {
        pointerSignal.inside = false
      }}
    >
      <FrameDriver fps={visible ? ORB_FPS : null} />
      <MsaaRender parked={!visible} />
      <OrbRig />
    </Canvas>
  )
}
