import type { CronusApi } from '../../preload/index'

declare global {
  interface Window {
    cronus: CronusApi
  }
}

export {}
