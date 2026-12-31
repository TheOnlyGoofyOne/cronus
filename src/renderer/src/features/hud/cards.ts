import type { HudCardId } from '@shared/types'

/**
 * The HUD card catalog — ONE list that feeds both the Settings → HUD Cards
 * rows and the HudLayer rail. Add a card here and its enable/disable switch
 * appears in Settings automatically; the rail renders it when enabled.
 * Order = rail order, top to bottom.
 */
export const CARD_CATALOG: { id: HudCardId; label: string }[] = [
  // CRN-30: the monitor rides top — the front page asks one question first:
  // is everything healthy?
  { id: 'monitor', label: 'Monitor' },
  { id: 'cpu', label: 'CPU' },
  { id: 'gpu', label: 'GPU' },
  { id: 'memory', label: 'Memory' },
  { id: 'network', label: 'Network' },
  { id: 'clock', label: 'Clock' },
  { id: 'calendar', label: 'Calendar' },
  { id: 'usage', label: 'Usage' },
  { id: 'tokens', label: 'Token Watch' },
  { id: 'weather', label: 'Weather' },
  { id: 'battery', label: 'Battery' },
  { id: 'uptime', label: 'Uptime' }
]

/** A card is on unless its switch was explicitly flipped off. */
export function cardEnabled(
  hudCards: Partial<Record<HudCardId, boolean>> | undefined,
  id: HudCardId
): boolean {
  return hudCards?.[id] !== false
}

/** Display a Celsius reading in the user's chosen unit (services stay °C). */
export function formatTemp(tempC: number, unit: 'C' | 'F'): string {
  return unit === 'F'
    ? `${Math.round((tempC * 9) / 5 + 32)}°F`
    : `${Math.round(tempC)}°C`
}

/**
 * The effective rail order: the user's saved order first (unknown and
 * duplicated ids dropped), then any catalog cards they have never ordered —
 * so a card added in a later build slots in without touching saved orders.
 */
export function railOrder(hudOrder: HudCardId[] | undefined): HudCardId[] {
  const known = new Set(CARD_CATALOG.map((c) => c.id))
  const ordered: HudCardId[] = []
  for (const id of hudOrder ?? []) {
    if (known.has(id) && !ordered.includes(id)) ordered.push(id)
  }
  const missing = CARD_CATALOG.map((c) => c.id).filter((id) => !ordered.includes(id))
  return [...ordered, ...missing]
}