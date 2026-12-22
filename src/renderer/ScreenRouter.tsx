import type { AppNavigation } from './hooks/useAppNavigation.js'
import type { Screen } from './shell/navigation.js'
import type { AppDialog } from './components/modals/AppDialogs.js'
import type { Profile } from './types/types.js'
import SpacesScreen from './screens/SpacesScreen.js'
import SpaceScreen from './screens/SpaceScreen.js'
import RemovedSpaceScreen from './screens/RemovedSpaceScreen.js'
import { useRemovedSpaces } from './hooks/useRemovedSpaces.js'
import FolderScreen from './screens/FolderScreen.js'
import Settings from './screens/settings/SettingsScreen.js'
import StorageSettings from './screens/settings/StorageSettings.js'
import BackupSettings from './screens/settings/BackupSettings.js'
import NotificationSettings from './screens/settings/NotificationSettings.js'
import AppearanceSettings from './screens/settings/AppearanceSettings.js'
import GeneralSettings from './screens/settings/GeneralSettings.js'
import AdvancedSettings from './screens/settings/AdvancedSettings.js'
import NetworkSettings from './screens/settings/NetworkSettings.js'
import NetworkStatusScreen from './screens/NetworkStatusScreen.js'
import AboutScreen from './screens/AboutScreen.js'
import OrganizationScreen from './screens/OrganizationScreen.js'
import NetworkDiagnosticsScreen from './screens/NetworkDiagnosticsScreen.js'
import NetworkAdvancedScreen from './screens/NetworkAdvancedScreen.js'
import Account from './screens/AccountScreen.js'
import ActivityLog from './screens/ActivityLogScreen.js'
import TransfersScreen from './screens/TransfersScreen.js'
import ActivityLogSettings from './screens/settings/ActivityLogSettings.js'
import ConnectionProblemScreen from './screens/ConnectionProblemScreen.js'
import { useConnectionGate } from './hooks/useConnectionGate.js'
import { useShares } from './hooks/useShares.js'
import { folderRouteState } from './model/folder-route-state.js'
import { useEffect } from 'react'

// A space this person was removed from is gone from the device, so its screen has nothing to read:
// the notice takes its place.
function SpaceRoute(props: Parameters<typeof SpaceScreen>[0]) {
  const notice = useRemovedSpaces().removed.find((r) => r.spaceId === props.spaceId)
  return notice ? <RemovedSpaceScreen notice={notice} onBack={props.onBack} /> : <SpaceScreen {...props} />
}

interface ScreenRouterProps {
  nav: AppNavigation
  profile: Profile | null
  onSaveProfile: (data: { displayName: string; avatar: string | null }) => Promise<Profile>
  openDialog: (dialog: AppDialog) => void
}

// The folder screen reads its folder from the live listing rather than from the row that was
// clicked. A snapshot of that row goes stale the moment the folder is renamed or unmounted, which
// is why the router used to spread corrections back into it by hand.
function FolderViewRoute({ nav, profile, spaceId, shareId }: {
  nav: AppNavigation
  profile: Profile | null
  spaceId: string
  shareId: string
}) {
  const { shares, loading } = useShares(spaceId, profile?.personKey ?? null)
  const share = shares.find((s) => s.id === shareId) ?? null
  const state = folderRouteState({ found: share !== null, loading })
  const missing = state === 'missing'
  useEffect(() => {
    // Deleted under us, or the space was left: there is no folder to show, so leave the screen
    // rather than hold an empty one.
    if (missing) nav.goBack()
  }, [missing, nav])
  if (!share || state !== 'show') return null
  return (
    // Keyed, so a folder is a fresh mount rather than a reused instance carrying the previous one's
    // pages, expansion and filter. Load-bearing: useFolderListing, useFolderExpansion and
    // useShareFiles all assume a mount per share, and a re-target without this key carries one
    // folder's filter and open folders into another, silently.
    <FolderScreen
      key={share.id}
      spaceId={spaceId}
      share={share}
      onBack={nav.goBack}
      onMirror={(s) => nav.requestMirror(s.id)}
    />
  )
}

// Preference and status screens with nothing to wire but Back (which walks the screen graph) and their
// fixed cross-links.
const PREFERENCE_SCREENS = ['appearance-settings', 'notification-settings', 'general-settings', 'advanced-settings', 'backup-settings'] as const

type PreferenceScreen = (typeof PREFERENCE_SCREENS)[number]

function isPreferenceScreen(screen: Screen): screen is PreferenceScreen {
  return (PREFERENCE_SCREENS as readonly Screen[]).includes(screen)
}

function preferenceRoute(screen: PreferenceScreen, nav: AppNavigation) {
  switch (screen) {
    case 'appearance-settings':
      return <AppearanceSettings onBack={nav.goBack} focusTheme={nav.themeChoiceRequested} onThemeFocused={nav.clearThemeChoiceRequest} />
    case 'notification-settings':
      return <NotificationSettings onBack={nav.goBack} />
    case 'general-settings':
      return <GeneralSettings onBack={nav.goBack} />
    case 'advanced-settings':
      return <AdvancedSettings onBack={nav.goBack} />
    case 'backup-settings':
      return <BackupSettings onBack={nav.goBack} />
  }
}

// Network status and the two screens below it. They share one rule — both children back out to
// Network status, never to the screen it was opened from — so they route together.
const NETWORK_SCREENS = ['network-status', 'network-diagnostics', 'network-advanced'] as const

type NetworkScreen = (typeof NETWORK_SCREENS)[number]

function isNetworkScreen(screen: Screen): screen is NetworkScreen {
  return (NETWORK_SCREENS as readonly Screen[]).includes(screen)
}

function networkRoute(screen: NetworkScreen, nav: AppNavigation) {
  const toStatus = () => nav.setCurrentScreen('network-status')
  switch (screen) {
    case 'network-status':
      return (
        <NetworkStatusScreen
          onBack={() => nav.setCurrentScreen('account')}
          onShowHistory={() => nav.openActivityLog({ categories: ['network'] })}
          onOpenSettings={() => nav.setCurrentScreen('network-settings')}
          onOpenDiagnostics={() => nav.setCurrentScreen('network-diagnostics')}
          onOpenAdvanced={() => nav.setCurrentScreen('network-advanced')}
        />
      )
    case 'network-diagnostics':
      return <NetworkDiagnosticsScreen onBack={toStatus} />
    case 'network-advanced':
      return <NetworkAdvancedScreen onBack={toStatus} />
  }
}

// Screens opened from anywhere in the app, whose Back returns to the screen they were opened from.
const CROSS_LINKED_SCREENS = ['activity-log', 'activity-log-settings', 'transfers'] as const

type CrossLinkedScreen = (typeof CROSS_LINKED_SCREENS)[number]

function isCrossLinkedScreen(screen: Screen): screen is CrossLinkedScreen {
  return (CROSS_LINKED_SCREENS as readonly Screen[]).includes(screen)
}

function crossLinkedRoute(screen: CrossLinkedScreen, nav: AppNavigation, selfKey: string | null) {
  switch (screen) {
    case 'activity-log':
      return (
        <ActivityLog
          onBack={nav.goBack}
          onOpenSettings={nav.openActivityLogSettings}
          initialFilters={nav.activityLogPreset ?? undefined}
        />
      )
    case 'activity-log-settings':
      return (
        <ActivityLogSettings
          onBack={nav.goBack}
          onOpenLog={() => nav.openActivityLog()}
        />
      )
    case 'transfers':
      return <TransfersScreen selfKey={selfKey} onBack={nav.goBack} onOpenSpace={nav.navigateToSpace} onOpenFolder={nav.openFolder} onOpenNetworkSettings={nav.openNetworkSettingsFromTransfers} />
  }
}

export default function ScreenRouter({ nav, profile, onSaveProfile, openDialog }: ScreenRouterProps) {
  const { currentScreen, selectedSpaceId, selectedShareId } = nav
  const gate = useConnectionGate()
  if (isNetworkScreen(currentScreen)) return networkRoute(currentScreen, nav)
  if (isPreferenceScreen(currentScreen)) return preferenceRoute(currentScreen, nav)
  if (isCrossLinkedScreen(currentScreen)) return crossLinkedRoute(currentScreen, nav, profile?.personKey ?? null)
  switch (currentScreen) {
    case 'spaces':
      return gate.showConnectionProblem ? (
        <ConnectionProblemScreen
          onContinue={gate.dismiss}
          onShowDetails={() => nav.setCurrentScreen('network-status')}
          onShowHistory={() => nav.openActivityLog({ categories: ['network'] })}
        />
      ) : (
        <SpacesScreen
          onSelectSpace={nav.navigateToSpace}
          onOpenFolder={nav.openFolder}
          onSpaceAction={(spaceId, action) => { nav.navigateToSpace(spaceId); nav.requestSpaceAction(action) }}
          onShowCreate={() => openDialog({ kind: 'create' })}
          onShowJoin={() => openDialog({ kind: 'join' })}
        />
      )
    case 'connection-problem':
      return (
        <ConnectionProblemScreen
          onBack={() => nav.setCurrentScreen('spaces')}
          onContinue={() => nav.setCurrentScreen('spaces')}
          onShowDetails={() => nav.setCurrentScreen('network-status')}
          onShowHistory={() => nav.openActivityLog({ categories: ['network'] })}
        />
      )
    case 'space-view':
      return selectedSpaceId ? (
        <SpaceRoute
          key={selectedSpaceId}
          spaceId={selectedSpaceId}
          pendingAction={nav.pendingSpaceAction}
          onActionConsumed={nav.clearPendingSpaceAction}
          onBack={() => nav.setCurrentScreen('spaces')}
          onManageStorage={() => nav.openStorageSettings('space-view')}
          onOpenShare={(share) => {
            nav.setSelectedShareId(share.id)
            nav.setCurrentScreen('folder-view')
          }}
        />
      ) : null
    case 'folder-view':
      return selectedSpaceId && selectedShareId ? (
        <FolderViewRoute
          nav={nav}
          profile={profile}
          spaceId={selectedSpaceId}
          shareId={selectedShareId}
        />
      ) : null
    case 'settings':
      return (
        <Settings
          onBack={() => nav.setCurrentScreen(nav.preSettingsScreen)}
          onNavigate={nav.openFromSettings}
        />
      )
    case 'account':
      return (
        <Account
          profile={profile}
          onSave={onSaveProfile}
          onBack={() => nav.setCurrentScreen(nav.preAccountScreen)}
          onOpenNetworkStatus={() => nav.setCurrentScreen('network-status')}
          onOpenActivityLog={() => nav.openActivityLog()}
          onOpenBackup={() => nav.setCurrentScreen('backup-settings')}
          onOpenAbout={() => nav.setCurrentScreen('about')}
          onFeedback={() => openDialog({ kind: 'feedback' })}
        />
      )
    case 'about':
      return <AboutScreen onBack={() => nav.setCurrentScreen('account')} onOpenOrganization={() => nav.setCurrentScreen('organization')} />
    case 'organization':
      return <OrganizationScreen onBack={() => nav.setCurrentScreen('about')} onOpenPage={nav.openFromOrganization} />
    case 'storage-settings':
      return (
        <StorageSettings
          onBack={() => nav.setCurrentScreen(nav.storageBackTarget)}
          onOpenActivityLogSettings={nav.openActivityLogSettings}
          onOpenSpace={nav.navigateToSpace}
        />
      )
    case 'network-settings':
      return (
        <NetworkSettings
          onBack={nav.goBack}
          onOpenStatus={() => nav.setCurrentScreen('network-status')}
        />
      )
  }
  // Every screen in the graph has a branch above, and TypeScript is what says so: a screen added to
  // `navigation.ts` with no case here fails to compile rather than rendering a blank window.
  const unrendered: never = currentScreen
  return unrendered
}
