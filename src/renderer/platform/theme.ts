// Applies the theme: the family (`data-theme` on <html>) and its light or dark version (the `dark`
// class and CSS color-scheme), mirrored to main for the native window background.
import { getThemePref, setThemePref, getThemeFamilyPref, setThemeFamilyPref } from './config-client.js'
import { effectiveFamily, themeVersion, type ThemeFamily, type ThemeMode } from '../../shared/contract/themes.js'

export type { ThemeMode }

interface ThemeChoice {
  mode: ThemeMode
  family: string
}

const mql = window.matchMedia('(prefers-color-scheme: dark)')
let systemListener: (() => void) | null = null
let inEffect: ThemeFamily = effectiveFamily(getThemeFamilyPref(), new Date())
const listeners = new Set<() => void>()

function setScheme(family: ThemeFamily, mode: ThemeMode) {
  const dark = themeVersion(family, mode, mql.matches) === 'dark'
  document.documentElement.classList.toggle('dark', dark)
  // Tell Chromium which scheme we're in so native UI (scrollbars, form
  // controls) renders dark instead of the light default bleeding through.
  // Without this the OS overlay scrollbar shows as a light pill on the
  // dark UI; it also lets the standard scrollbar-color styling resolve.
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
}

export function getStoredTheme(): ThemeMode {
  return getThemePref()
}

// The family in effect: the stored choice while it is offered, the default family otherwise.
export function getThemeFamily(): ThemeFamily {
  return inEffect
}

export function subscribeThemeFamily(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function paintTheme({ mode, family }: ThemeChoice) {
  if (systemListener) {
    mql.removeEventListener('change', systemListener)
    systemListener = null
  }
  const next = effectiveFamily(family, new Date())
  document.documentElement.dataset.theme = next.id
  setScheme(next, mode)
  if (mode === 'system') {
    systemListener = () => setScheme(next, mode)
    mql.addEventListener('change', systemListener)
  }
  // Keeps the renderer's config cache in sync so the settings screen re-reads the choice on remount.
  setThemePref(mode)
  setThemeFamilyPref(next.id)
  if (next !== inEffect) {
    inEffect = next
    for (const listener of listeners) listener()
  }
}

let confirmed: ThemeChoice = { mode: getThemePref(), family: getThemeFamilyPref() }
let themeSeq = 0

// Painted at once, then persisted through main's theme:set channel, which also matches the native
// window background to the rendered body so a fast OS resize shows no edge of the wrong color. A
// refusal paints back the last theme main accepted; only the latest choice owns that outcome.
async function apply(choice: ThemeChoice): Promise<void> {
  const mine = ++themeSeq
  paintTheme(choice)
  const painted = { mode: choice.mode, family: getThemeFamilyPref() }
  try {
    await window.bridge?.setTheme?.(painted.mode, painted.family)
    if (mine === themeSeq) confirmed = painted
  } catch (err) {
    if (mine !== themeSeq) return
    paintTheme(confirmed)
    throw err
  }
}

export function applyTheme(mode: ThemeMode): Promise<void> {
  return apply({ mode, family: getThemeFamilyPref() })
}

export function applyThemeFamily(family: string): Promise<void> {
  return apply({ mode: getThemePref(), family })
}

// A seasonal family ends on a date, which can pass while the app is open: the stored choice is
// resolved again, and the theme is applied only if the family in effect changed.
export function refreshThemeFamily(): void {
  if (effectiveFamily(getThemeFamilyPref(), new Date()) === inEffect) return
  applyTheme(getThemePref()).catch((err) => console.error('theme sync failed:', err))
}
