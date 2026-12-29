import type { HudCardId } from '@shared/types'

/**
 * The HUD card catalog — ONE list that feeds both the Settings → HUD Cards
 * rows and the HudLayer rail. Add a card here and its enable/disable switch
 * appears in Settings automatically; the rail renders it when enabled.
 * Order = rail order, top to bottom.
 */
export const CARD_CATALOG: { id: HudCardId; label: string }[] = [
  { id: 'cpu', label: 'CPU' },
  { id: 'gpu', label: 'GPU' },
  { id: 'memory', label: 'Memory' },
  { id: 'network', label: 'Network' },
  { id: 'clock', label: 'Clock' },
  { id: 'usage', label: 'Usage' },
  { id: 'weather', label: 'Weather' },
  { id: 'battery', label: 'Battery' }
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