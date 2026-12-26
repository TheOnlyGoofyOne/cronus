/**
 * Re-export — the state table + rates now live in src/shared/orb/orbConfig.ts
 * so the phone portal orb can serve the SAME table (single source of truth,
 * 2026-12-25). OrbScene.tsx keeps importing from here, unchanged.
 */
export * from '../../../../shared/orb/orbConfig'