import { useSyncExternalStore } from 'react'
import { getThemeFamily, subscribeThemeFamily } from '../platform/theme.js'
import type { ThemeFamily } from '../../shared/contract/themes.js'

// The theme family in effect, re-rendering when it changes.
export function useThemeFamily(): ThemeFamily {
  return useSyncExternalStore(subscribeThemeFamily, getThemeFamily)
}
