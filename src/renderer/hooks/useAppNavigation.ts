import { useCallback, useEffect, useMemo, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { AuditFilters } from '../types/types.js'
import { backsThrough, parentOf, type BackTargets, type Screen } from '../shell/navigation.js'
import type { SpaceAction, PendingSpaceAction } from '../shell/space-actions.js'
import { noteSpaceOpened, noteTipUse } from '../ipc/tip-notes.js'
import { TIP_NOTE, type TipNote } from '../../shared/contract/tips.js'

const SCREEN_NOTES: Partial<Record<Screen, TipNote>> = {
  'transfers': TIP_NOTE.TRANSFERS_OPENED,
  'activity-log': TIP_NOTE.ACTIVITY_OPENED,
  'notification-settings': TIP_NOTE.NOTIFICATION_SETTINGS_OPENED,
  'storage-settings': TIP_NOTE.STORAGE_SETTINGS_OPENED,
}

export interface AppNavigation {
  currentScreen: Screen
  selectedSpaceId: string | null
  selectedShareId: string | null
  preSettingsScreen: 'spaces' | 'space-view'
  preAccountScreen: 'spaces' | 'space-view'
  storageBackTarget: 'settings' | 'space-view'
  activityLogPreset: Partial<AuditFilters> | null
  pendingSpaceAction: PendingSpaceAction | null
  themeChoiceRequested: boolean
  setCurrentScreen: Dispatch<SetStateAction<Screen>>
  setSelectedShareId: Dispatch<SetStateAction<string | null>>
  navigateToSpace: (spaceId: string) => void
  openFolder: (spaceId: string, shareId: string) => void
  requestSpaceAction: (action: SpaceAction) => void
  requestMirror: (shareId: string) => void
  clearPendingSpaceAction: () => void
  openSettings: () => void
  openAccount: () => void
  openStorageSettings: (from: 'settings' | 'space-view') => void
  openThemeChoice: () => void
  clearThemeChoiceRequest: () => void
  openFromSettings: (screen: Screen) => void
  openActivityLog: (preset?: Partial<AuditFilters> | null) => void
  openActivityLogSettings: () => void
  openTransfers: () => void
  openNetworkSettingsFromTransfers: () => void
  openFromOrganization: (screen: 'network-settings' | 'activity-log-settings' | 'backup-settings') => void
  goBack: () => void
  goHome: () => void
  resetToRoot: () => void
}

export function useAppNavigation(): AppNavigation {
  const [currentScreen, setCurrentScreen] = useState<Screen>('spaces')
  const [preSettingsScreen, setPreSettingsScreen] = useState<'spaces' | 'space-view'>('spaces')
  const [preAccountScreen, setPreAccountScreen] = useState<'spaces' | 'space-view'>('spaces')
  const [storageBackTarget, setStorageBackTarget] = useState<'settings' | 'space-view'>('settings')
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null)
  // The id, not the folder: the folder screen resolves it against the live listing, so a rename
  // or an unmount is reflected rather than patched back into a snapshot by hand.
  const [selectedShareId, setSelectedShareId] = useState<string | null>(null)
  const [activityLogPreset, setActivityLogPreset] = useState<Partial<AuditFilters> | null>(null)
  const [pendingSpaceAction, setPendingSpaceAction] = useState<PendingSpaceAction | null>(null)
  // Set by the command that opens Appearance to choose a theme; the screen clears it once focus is there.
  const [themeChoiceRequested, setThemeChoiceRequested] = useState(false)
  // The viewer hangs off Account, but the connectivity screens now cross-link into it too, so Back
  // has to return where the user came from rather than always to Account.
  const [activityLogBackTarget, setActivityLogBackTarget] = useState<Screen>('account')
  // Storage links here from its Activity Log row, and Back returns to it; every other way in is
  // under Settings.
  const [activityLogSettingsBackTarget, setActivityLogSettingsBackTarget] = useState<'settings' | 'storage-settings' | 'organization'>('settings')
  // The Organization page's rows open the settings page that holds each managed value, and the
  // transfers page opens Network settings; Back returns to the page that opened it. Every other way
  // in is under Settings.
  const [settingsPageBackTarget, setSettingsPageBackTarget] = useState<'settings' | 'organization' | 'transfers'>('settings')
  // The transfers page is opened from the header on any screen, and Back returns to that screen.
  const [transfersBackTarget, setTransfersBackTarget] = useState<Screen>('spaces')
  const backTargets: BackTargets = useMemo(() => ({
    preSettingsScreen, preAccountScreen, storageBackTarget, activityLogBackTarget, activityLogSettingsBackTarget, settingsPageBackTarget, transfersBackTarget,
  }), [preSettingsScreen, preAccountScreen, storageBackTarget, activityLogBackTarget, activityLogSettingsBackTarget, settingsPageBackTarget, transfersBackTarget])

  const openSettings = useCallback(() => {
    setPreSettingsScreen((prev) => {
      if (currentScreen === 'spaces' || currentScreen === 'space-view') return currentScreen
      return prev
    })
    setCurrentScreen('settings')
  }, [currentScreen])

  const openAccount = useCallback(() => {
    setPreAccountScreen((prev) => {
      if (currentScreen === 'spaces' || currentScreen === 'space-view') return currentScreen
      return prev
    })
    setCurrentScreen('account')
  }, [currentScreen])

  const openStorageSettings = useCallback((from: 'settings' | 'space-view') => {
    setStorageBackTarget(from)
    setCurrentScreen('storage-settings')
  }, [])

  const openThemeChoice = useCallback(() => {
    setThemeChoiceRequested(true)
    setCurrentScreen('appearance-settings')
  }, [])
  const clearThemeChoiceRequest = useCallback(() => setThemeChoiceRequested(false), [])

  // A row on the Settings list: Storage remembers that it was opened from here.
  const openFromSettings = useCallback((screen: Screen) => {
    if (screen === 'storage-settings') openStorageSettings('settings')
    else setCurrentScreen(screen)
  }, [openStorageSettings])

  const openActivityLog = useCallback((preset: Partial<AuditFilters> | null = null) => {
    setActivityLogPreset(preset)
    // The viewer/config cross-link stays a lateral jump, not a history step: following it and
    // pressing Back returns to THAT screen's own parent, which is the shipped convention.
    const lateral = currentScreen === 'activity-log' || currentScreen === 'activity-log-settings'
    if (lateral) setActivityLogBackTarget('account')
    else if (!backsThrough(currentScreen, 'activity-log', backTargets)) setActivityLogBackTarget(currentScreen)
    setCurrentScreen('activity-log')
  }, [currentScreen, backTargets])
  const openTransfers = useCallback(() => {
    if (!backsThrough(currentScreen, 'transfers', backTargets)) setTransfersBackTarget(currentScreen)
    setCurrentScreen('transfers')
  }, [currentScreen, backTargets])
  const openActivityLogSettings = useCallback(() => {
    setActivityLogSettingsBackTarget(currentScreen === 'storage-settings' ? 'storage-settings' : 'settings')
    setCurrentScreen('activity-log-settings')
  }, [currentScreen])
  // The Settings list and the shortcut open the log's settings directly, so the Storage return holds
  // only while the user stays between the two screens.
  useEffect(() => {
    if (currentScreen !== 'activity-log-settings' && currentScreen !== 'storage-settings') setActivityLogSettingsBackTarget('settings')
    if (currentScreen !== 'network-settings' && currentScreen !== 'backup-settings') setSettingsPageBackTarget('settings')
  }, [currentScreen])

  const openFromOrganization = useCallback((screen: 'network-settings' | 'activity-log-settings' | 'backup-settings') => {
    if (screen === 'activity-log-settings') setActivityLogSettingsBackTarget('organization')
    else setSettingsPageBackTarget('organization')
    setCurrentScreen(screen)
  }, [])

  const openNetworkSettingsFromTransfers = useCallback(() => {
    if (!backsThrough('transfers', 'network-settings', backTargets)) setSettingsPageBackTarget('transfers')
    setCurrentScreen('network-settings')
  }, [backTargets])

  useEffect(() => {
    const note = SCREEN_NOTES[currentScreen]
    if (note) noteTipUse(note)
  }, [currentScreen])

  const navigateToSpace = useCallback((spaceId: string) => {
    noteSpaceOpened(spaceId)
    setSelectedSpaceId(spaceId)
    setCurrentScreen('space-view')
  }, [])

  // A folder opened from outside its space. Back from it leads to that space, the folder screen's
  // one parent.
  const openFolder = useCallback((spaceId: string, shareId: string) => {
    setSelectedSpaceId(spaceId)
    setSelectedShareId(shareId)
    setCurrentScreen('folder-view')
  }, [])

  // Both of these go to the space screen first — from the folder screen it is not mounted, and
  // from the space screen the pending action is picked up on the same render.
  const toSpaceView = useCallback((pending: PendingSpaceAction) => {
    setSelectedShareId(null)
    setCurrentScreen('space-view')
    setPendingSpaceAction(pending)
  }, [])
  const requestSpaceAction = useCallback((action: SpaceAction) => toSpaceView({ kind: 'action', action }), [toSpaceView])
  const requestMirror = useCallback((shareId: string) => toSpaceView({ kind: 'mirror', shareId }), [toSpaceView])
  const clearPendingSpaceAction = useCallback(() => setPendingSpaceAction(null), [])

  // Single source of truth for "go up one screen", mirroring each screen's
  // on-screen back button. Wired to the OS-level back affordances (mouse back
  // button, Windows browser-backward app-command, macOS swipe, mod+←) so they
  // behave like a browser back button. 'spaces' is the root — nothing above it.
  const goBack = useCallback(() => {
    const parent = parentOf(currentScreen, backTargets)
    if (!parent) return
    if (currentScreen === 'folder-view') setSelectedShareId(null)
    setCurrentScreen(parent)
  }, [currentScreen, backTargets])

  const goHome = useCallback(() => {
    setSelectedShareId(null)
    setSelectedSpaceId(null)
    setCurrentScreen('spaces')
  }, [])

  const resetToRoot = useCallback(() => {
    setCurrentScreen('spaces')
    setPreSettingsScreen('spaces')
    setSelectedSpaceId(null)
  }, [])

  return {
    currentScreen,
    selectedSpaceId,
    selectedShareId,
    preSettingsScreen,
    preAccountScreen,
    storageBackTarget,
    activityLogPreset,
    pendingSpaceAction,
    themeChoiceRequested,
    setCurrentScreen,
    setSelectedShareId,
    navigateToSpace,
    openFolder,
    requestSpaceAction,
    requestMirror,
    clearPendingSpaceAction,
    openSettings,
    openAccount,
    openStorageSettings,
    openThemeChoice,
    clearThemeChoiceRequest,
    openFromSettings,
    openActivityLog,
    openActivityLogSettings,
    openTransfers,
    openNetworkSettingsFromTransfers,
    openFromOrganization,
    goBack,
    goHome,
    resetToRoot,
  }
}
