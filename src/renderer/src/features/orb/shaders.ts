/**
 * GLSL re-export — the shader strings now live in src/shared/orb/orbShaders.ts
 * so the phone portal can serve the SAME shaders to its vanilla-three orb
 * (single source of truth, 2026-12-25). OrbScene.tsx keeps importing from
 * here, unchanged.
 */
export * from '../../../../shared/orb/orbShaders'