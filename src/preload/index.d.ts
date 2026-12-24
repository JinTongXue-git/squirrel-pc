import type { NimaApi } from '../shared/types'

declare global {
  interface Window {
    nima: NimaApi
  }
}

export {}
