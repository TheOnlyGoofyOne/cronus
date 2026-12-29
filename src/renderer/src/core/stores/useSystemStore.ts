import { create } from 'zustand'
import type { SystemStats, WeatherInfo } from '@shared/types'

interface SystemState {
  stats: SystemStats | null
  weather: WeatherInfo | null
  init: () => void
  /** pull weather right now (after a location change — no waiting for the poll) */
  refreshWeather: () => Promise<void>
}

let initialized = false

export const useSystemStore = create<SystemState>((set) => ({
  stats: null,
  weather: null,

  init: () => {
    if (initialized) return
    initialized = true

    window.cronus.system.onStats((stats) => set({ stats }))

    const loadWeather = async (): Promise<void> => {
      const weather = await window.cronus.weather.get()
      if (weather) set({ weather })
    }
    void loadWeather()
    setInterval(() => void loadWeather(), 10 * 60_000)
  },

  refreshWeather: async () => {
    const weather = await window.cronus.weather.get()
    if (weather) set({ weather })
  }
}))