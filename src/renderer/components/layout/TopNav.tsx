// Fixed top bar doubling as the window drag region: logo, transfers/feedback/settings/account
// controls (the avatar ring reflects connection status), with the update banner beneath.
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import UpdateBanner from './UpdateBanner.js'
import type { Profile } from '../../types/types.js'
import type { BannerUpdate } from '../../platform/update-state.js'
import { useConnectionStatus } from '../../hooks/useConnectionStatus.js'
import TransfersButton from './TransfersButton.js'
import IconButton from '../primitives/IconButton.js'
import Avatar from '../primitives/Avatar.js'
import Logo from '../primitives/Logo.js'
import { useThemeFamily } from '../../hooks/useThemeFamily.js'

interface TopNavProps {
  profile: Profile | null
  onLogoClick: () => void
  onSettingsClick: () => void
  onAccountClick: () => void
  onFeedbackClick: () => void
  onTransfersClick: () => void
  /** The transfers page is the current screen. */
  transfersCurrent: boolean
  update: BannerUpdate | null
  onDismissUpdate: () => void
  onInstallUpdate: () => void
  // Shown in the update banner's place while a restore is being confirmed.
  restoreBanner?: ReactNode
}

export default function TopNav({ profile, onLogoClick, onSettingsClick, onAccountClick, onFeedbackClick, onTransfersClick, transfersCurrent, update, onDismissUpdate, onInstallUpdate, restoreBanner }: TopNavProps) {
  const { t } = useTranslation()
  const { state } = useConnectionStatus()
  const snowing = useThemeFamily().effect === 'snow'
  const hasIssue = state === 'offline' || state === 'connecting' || state === 'limited'
  const statusVariant = state === 'offline' ? 'offline' : hasIssue ? 'connecting' : 'ok'

  return (
    <nav className="fixed top-0 w-full z-50" style={{ WebkitAppRegion: 'drag' }}>
      {/* Snow passing over a blurred bar makes the blur be worked out again with every frame of the
          fall, so while it snows the bar is solid. */}
      <div className={`${snowing ? 'bg-surface-container-lowest' : 'bg-surface-container-lowest/70 backdrop-blur-xl'} shadow-[0_12px_40px_rgba(74,59,82,0.06)] dark:shadow-none`}>
        <div className="flex items-center py-4 px-8 w-full max-w-(--breakpoint-2xl) mx-auto relative">
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <button
              type="button"
              onClick={onLogoClick}
              aria-label={t('shortcuts.home')}
              title={t('shortcuts.home')}
              style={{ WebkitAppRegion: 'no-drag' }}
              className="pointer-events-auto flex h-8 items-center text-black dark:text-white rounded-lg px-2 active:scale-95 transition-all focus-ring"
            >
              <Logo className="h-[26px] w-auto" santaHat={snowing} />
            </button>
          </div>
          <div className="flex items-center gap-4 ml-auto" style={{ WebkitAppRegion: 'no-drag' }}>
            <TransfersButton onClick={onTransfersClick} current={transfersCurrent} />
            <IconButton
              icon="feedback"
              onClick={onFeedbackClick}
              ariaLabel={t('topnav.feedback')}
              title={t('topnav.feedback')}
            />
            <IconButton
              icon="settings"
              onClick={onSettingsClick}
              ariaLabel={t('topnav.settings')}
              title={t('topnav.settings')}
            />
            <button
              type="button"
              onClick={onAccountClick}
              aria-label={hasIssue ? t('topnav.accountWithIssue') : t('topnav.account')}
              title={hasIssue ? t('topnav.accountWithIssue') : t('topnav.account')}
              className="w-10 h-10 rounded-full flex items-center justify-center hover:opacity-90 active:scale-95 transition-all focus-ring"
            >
              <Avatar src={profile?.avatar} displayName={profile?.displayName} size="md" ring="status" statusVariant={statusVariant} decorative />
            </button>
          </div>
        </div>
      </div>
      {restoreBanner ?? <UpdateBanner update={update} onDismiss={onDismissUpdate} onInstall={onInstallUpdate} />}
    </nav>
  )
}
