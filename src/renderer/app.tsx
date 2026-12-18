// Root: the boot gate (loading → locked identity → onboarding → shell), then the shell that composes providers,
// bridges, global dialogs, commands and the screen router.
import { useRemovedSpaces, useDismissSeenRemoval } from './hooks/useRemovedSpaces.js'
import { useState, useEffect, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { useChannelFault } from './hooks/useChannelFault.js'
import { useProfile } from './hooks/useProfile.js'
import { useIdentityStatus, type IdentityStatusView } from './hooks/useIdentityStatus.js'
import { restoreHoldView } from './model/restore-hold-view.js'
import { useUpdates, useInstallUpdate } from './hooks/useUpdates.js'
import { useSpaces } from './hooks/useSpaces.js'
import { useManaged } from './hooks/useManaged.js'
import { useAppNavigation, type AppNavigation } from './hooks/useAppNavigation.js'
import { useAppShellEffects } from './hooks/useAppShellEffects.js'
import { useAppCommands } from './hooks/useAppCommands.js'
import { useSpaceCommands } from './hooks/useSpaceCommands.js'
import { useCanGoBack } from './hooks/useCanGoBack.js'
import { useDeepLinkQueue, useDeepLinkRouter, type DeepLinkQueue } from './hooks/useDeepLinks.js'
import { useRouteAnnouncer } from './hooks/useRouteAnnouncer.js'
import { useSkipLinkFocusGuard } from './hooks/useSkipLinkFocusGuard.js'
import { useNotificationClickRouter } from './notifications/click-router.js'
import { checkChangelogOnBoot } from './platform/changelog.js'
import * as whatsNew from './platform/whats-new.js'
import OnboardingScreen from './screens/OnboardingScreen.js'
import WorkerFaultScreen from './screens/WorkerFaultScreen.js'
import IdentityLockedScreen from './screens/IdentityLockedScreen.js'
import RestoreBanner from './components/layout/RestoreBanner.js'
import TwinBanner from './components/layout/TwinBanner.js'
import RestoreToastBridge from './components/toast/bridges/RestoreToastBridge.js'
import ScreenRouter from './ScreenRouter.js'
import TopNav from './components/layout/TopNav.js'
import SnowLayer from './components/layout/SnowLayer.js'
import { useThemeFamily } from './hooks/useThemeFamily.js'
import AppDialogs, { type AppDialog } from './components/modals/AppDialogs.js'
import { KeyboardProvider } from './keyboard/KeyboardProvider.js'
import CommandPalette from './keyboard/CommandPalette.js'
import ShortcutsHint from './keyboard/ShortcutsHint.js'
import { ToastProvider } from './components/toast/ToastProvider.js'
import { ConnectionStatusProvider } from './hooks/useConnectionStatus.js'
import ConnectivityToastBridge from './components/toast/bridges/ConnectivityToastBridge.js'
import WorkerToastBridge from './components/toast/bridges/WorkerToastBridge.js'
import DownloadFolderToastBridge from './components/toast/bridges/DownloadFolderToastBridge.js'
import DownloadToToastBridge from './components/toast/bridges/DownloadToToastBridge.js'
import JoinRequestToastBridge from './components/toast/bridges/JoinRequestToastBridge.js'
import BackupToastBridge from './components/toast/bridges/BackupToastBridge.js'
import RelayRestartToastBridge from './components/toast/bridges/RelayRestartToastBridge.js'
import { shortcutOrder } from './model/space-shortcut-order.js'
import type { Profile } from './types/types.js'

function BootScreen({ label }: { label: string }) {
  return (
    <main className="min-h-screen bg-surface flex items-center justify-center">
      <h1 className="sr-only">{label}</h1>
      <p role="status" className="text-on-surface text-lg">{label}</p>
    </main>
  )
}

export default function App() {
  const { t } = useTranslation()
  const fault = useChannelFault()
  const identity = useIdentityStatus()
  const { profile, needsSetup, loading, saveProfile } = useProfile()
  const { spaces } = useSpaces()
  const nav = useAppNavigation()
  const deepLinks = useDeepLinkQueue()

  useAppShellEffects(spaces)

  useEffect(() => {
    if (loading) return
    checkChangelogOnBoot(!needsSetup).then((entries) => {
      if (entries) whatsNew.open(entries)
    }, (err) => console.error('changelog check failed:', err))
  }, [loading, needsSetup])

  // Above the boot and onboarding gates on purpose: with no worker, profile:get fails, and a failed
  // read is indistinguishable from "no profile" (profile-gate.js) — which opens onboarding over an
  // identity that exists and can then be overwritten.
  if (fault) return <WorkerFaultScreen kind={fault} />
  // Above the profile gates for the same reason: a locked worker serves no profile, which would
  // read as "no profile yet" and open onboarding over the identity it holds.
  if (!identity.known) return <BootScreen label={t('boot.loading')} />
  if (identity.locked) return <IdentityLockedScreen code={identity.code} />
  if (loading) return <BootScreen label={t('boot.loading')} />
  // A restored profile reads as "no profile yet" until it has caught up, and onboarding would write it:
  // the app opens read-only instead.
  if (needsSetup && !identity.restore?.profile) return <OnboardingScreen onComplete={saveProfile} />

  return (
    <ToastProvider>
      <ConnectionStatusProvider>
        <KeyboardProvider currentScreen={nav.currentScreen} selectedSpaceId={nav.selectedSpaceId}>
          <AppShell nav={nav} profile={profile} onSaveProfile={saveProfile} deepLinks={deepLinks} identity={identity} />
        </KeyboardProvider>
      </ConnectionStatusProvider>
    </ToastProvider>
  )
}

interface AppShellProps {
  nav: AppNavigation
  profile: Profile | null
  onSaveProfile: (data: { displayName: string; avatar: string | null }) => Promise<Profile>
  deepLinks: DeepLinkQueue
  identity: IdentityStatusView
}

function AppShell({ nav, profile, onSaveProfile, deepLinks, identity }: AppShellProps) {
  const { t } = useTranslation()
  const hold = restoreHoldView(identity.restore)
  const { spaces, loading: spacesLoading, createSpace, joinSpace, toggleFavorite } = useSpaces()
  const managed = useManaged()
  const organizationName = managed?.organization.name ?? null
  const hasConsole = managed?.consoleUrl != null
  const { banner, dismissed, dismiss } = useUpdates()
  const installFromBanner = useInstallUpdate(() => nav.setCurrentScreen('about'))
  const [dialog, setDialog] = useState<AppDialog | null>(null)
  const closeDialog = useCallback(() => setDialog(null), [])
  const canGoBack = useCanGoBack(nav.currentScreen)
  const { mainRef, announcement } = useRouteAnnouncer(nav.currentScreen)
  const themeFamily = useThemeFamily()
  const onSkipLinkFocus = useSkipLinkFocusGuard()

  useAppCommands({ nav, spaces, canGoBack, openDialog: setDialog })
  useSpaceCommands({ nav, spaces, toggleFavorite })
  useDeepLinkRouter({ queue: deepLinks, spaces, navigateToSpace: nav.navigateToSpace, openDialog: setDialog })
  useNotificationClickRouter(nav.navigateToSpace)

  // If the space we're viewing vanishes (e.g. a pending join was denied and the worker dropped it),
  // don't leave the user staring at a dead view.
  // A space we were removed from is the exception: it stays up to say so (RemovedSpaceScreen), and
  // both reads are waited for, since the removal re-reads them together.
  const { removed, loading: removedLoading } = useRemovedSpaces()
  const viewingSpace = nav.currentScreen === 'space-view' ? nav.selectedSpaceId : null
  const viewingRemoved = viewingSpace && removed.some((r) => r.spaceId === viewingSpace) ? viewingSpace : null
  useEffect(() => {
    if (spacesLoading || removedLoading) return
    if (viewingSpace && !viewingRemoved && !spaces.some((s) => s.spaceId === viewingSpace)) nav.goHome()
  }, [spacesLoading, removedLoading, viewingSpace, viewingRemoved, spaces, nav.goHome])
  useDismissSeenRemoval(viewingRemoved)

  useEffect(() => {
    return window.bridge.onHiddenToTray(() => {
      nav.resetToRoot()
      setDialog(null)
    })
  }, [nav.resetToRoot])

  // The favorites ride along because the native menu owns the ⌘1-9 chords: macOS resolves a menu
  // key equivalent before Chromium's own digit accelerators, which otherwise swallow them before the
  // webContents ever sees the key.
  useEffect(() => {
    window.bridge.menuContextChanged({
      inSpace: nav.currentScreen === 'space-view' || nav.currentScreen === 'folder-view',
      spaces: shortcutOrder(spaces).slice(0, 9).map((s) => ({ id: s.spaceId, name: s.name })),
      organization: organizationName === null ? null : { name: organizationName, hasConsole },
    }).catch((err) => console.error('menuContextChanged failed:', err))
  }, [nav.currentScreen, spaces, organizationName, hasConsole])

  return (
    <>
      <ConnectivityToastBridge onShowDetails={() => nav.setCurrentScreen('network-status')} onShowHelp={() => nav.setCurrentScreen('connection-problem')} />
      <DownloadFolderToastBridge spaces={spaces} onOpenSpace={nav.navigateToSpace} />
      <DownloadToToastBridge spaces={spaces} />
      <WorkerToastBridge />
      <JoinRequestToastBridge navigateToSpace={nav.navigateToSpace} selfKey={profile?.personKey ?? null} openSpaceId={viewingSpace} />
      <BackupToastBridge onOpen={() => nav.setCurrentScreen('backup-settings')} />
      <RestoreToastBridge active={hold.active} />
      <RelayRestartToastBridge />
      <div className="min-h-screen bg-surface">
        {themeFamily.effect === 'snow' && <SnowLayer />}
        <a
          href="#main-content"
          onFocus={onSkipLinkFocus}
          className="sr-only focus:not-sr-only focus:fixed focus:z-[100] focus:top-4 focus:left-4 focus:px-4 focus:py-2 focus:rounded-lg focus:bg-primary focus:text-on-primary focus:shadow-lg"
        >
          {t('a11y.skipToContent')}
        </a>
        <div aria-live="polite" className="sr-only">{announcement}</div>
        <TopNav
          profile={profile}
          onLogoClick={nav.goHome}
          onSettingsClick={nav.openSettings}
          onAccountClick={nav.openAccount}
          onFeedbackClick={() => setDialog({ kind: 'feedback' })}
          onTransfersClick={nav.openTransfers}
          transfersCurrent={nav.currentScreen === 'transfers'}
          update={dismissed ? null : banner}
          onDismissUpdate={dismiss}
          onInstallUpdate={installFromBanner}
          restoreBanner={identity.twin ? <TwinBanner twin={identity.twin} /> : hold.active ? (
            <RestoreBanner
              hold={hold}
              restartFailed={identity.restartFailed}
              restartElsewhere={identity.restartElsewhere}
              onRetryRestart={identity.retryRestart}
              onDetails={() => nav.setCurrentScreen('backup-settings')}
            />
          ) : undefined}
        />
        <AppDialogs
          dialog={dialog}
          onClose={closeDialog}
          onCreate={createSpace}
          onJoin={joinSpace}
          onEntered={nav.navigateToSpace}
        />
        <CommandPalette />
        <ShortcutsHint />
        <main id="main-content" ref={mainRef} tabIndex={-1} className="pt-[calc(5rem+var(--banner-h,0px))] focus:outline-none">
          <ScreenRouter nav={nav} profile={profile} onSaveProfile={onSaveProfile} openDialog={setDialog} />
        </main>
      </div>
    </>
  )
}
