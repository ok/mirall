import { useEffect, useRef } from 'react'
import i18n from '../platform/i18n.js'
import { applyTheme, getStoredTheme, refreshThemeFamily } from '../platform/theme.js'
import { trackWindowBounds } from '../platform/window-bounds.js'
import { startNotifications } from '../notifications/dispatcher.js'
import type { Space } from '../types/types.js'

// Boot-time side effects that depend on nothing but `spaces`: theme + window bounds,
// stray file-drop swallowing, the first-hide tray notice, and member-name resolution
// for notifications.
export function useAppShellEffects(spaces: Space[]) {
  const spacesRef = useRef(spaces)
  spacesRef.current = spaces

  useEffect(() => {
    applyTheme(getStoredTheme()).catch((err) => console.error('theme sync failed:', err))
    trackWindowBounds()
    window.addEventListener('focus', refreshThemeFamily)
    return () => window.removeEventListener('focus', refreshThemeFamily)
  }, [])

  // A file dropped outside a registered drop target would otherwise make the
  // window navigate to it; swallow stray file drags app-wide while leaving other
  // native drops (e.g. dragging text into an input) untouched.
  useEffect(() => {
    const prevent = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes('Files')) e.preventDefault()
    }
    window.addEventListener('dragover', prevent)
    window.addEventListener('drop', prevent)
    return () => {
      window.removeEventListener('dragover', prevent)
      window.removeEventListener('drop', prevent)
    }
  }, [])

  useEffect(() => {
    return window.bridge.onFirstHideNotice((payload) => {
      const body = payload.platform === 'darwin'
        ? i18n.t('tray.firstHide.bodyMac')
        : i18n.t('tray.firstHide.bodyOther')
      window.bridge.notify({
        id: 'first-hide-notice',
        title: i18n.t('tray.firstHide.title'),
        body,
        silent: true,
      }).catch((err) => console.error('first-hide notice failed:', err))
    })
  }, [])

  useEffect(() => {
    return startNotifications({
      getMember: (id, publicKey) => {
        const space = spacesRef.current.find((s) => s.spaceId === id)
        return space?.members.find((m) => m.publicKey === publicKey) ?? null
      },
      getSpaceName: (id) => spacesRef.current.find((s) => s.spaceId === id)?.name ?? '',
    })
  }, [])
}
