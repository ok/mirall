// General settings: minimize-to-tray and open-at-login toggles persisted via main's app prefs, the
// login service's switch, and the update mode.
import { useTranslation } from 'react-i18next'
import { useHasVerticalOverflow } from '../../hooks/useHasVerticalOverflow.js'
import { useMainQuery } from '../../store/useMainQuery.js'
import { useRunAction } from '../../hooks/useRunAction.js'
import PageHeader from '../../components/layout/PageHeader.js'
import SectionHeading from '../../components/layout/SectionHeading.js'
import Toggle from '../../components/primitives/Toggle.js'
import { useUpdates } from '../../hooks/useUpdates.js'
import { useServiceSwitch } from '../../hooks/useServiceSwitch.js'
import { setUpdateMode } from '../../platform/updates.js'
import UpdateModeCard from './UpdateModeCard.js'

interface GeneralSettingsProps {
  onBack: () => void
}

export default function GeneralSettings({ onBack }: GeneralSettingsProps) {
  const { t } = useTranslation()
  const { data: prefs, patch: update } = useMainQuery('main:prefs')
  const runAction = useRunAction()
  const { status } = useUpdates()
  const service = useServiceSwitch()
  const { ref, hasOverflow } = useHasVerticalOverflow<HTMLDivElement>()
  const isMac = window.bridge.getPlatform() === 'darwin'
  const introKey = isMac ? 'generalSettings.introMac' : 'generalSettings.intro'
  const minimizeKey = isMac ? 'generalSettings.minimizeToTrayMac' : 'generalSettings.minimizeToTray'
  const minimizeDescKey = isMac ? 'generalSettings.minimizeToTrayDescMac' : 'generalSettings.minimizeToTrayDesc'
  // Why the service's switch cannot be used: a hand-over in flight, or a build with no installed
  // back end for a service to run.
  const serviceNote = service.switching
    ? t('generalSettings.keepSharingSwitching')
    : service.status && !service.status.available ? t('generalSettings.keepSharingUnavailable') : undefined

  return (
    <div
      ref={ref}
      className={`relative h-[calc(100vh-5.5rem-var(--banner-h,0px))] overflow-y-auto scrollbar-thin pb-8 mr-2 ${hasOverflow ? 'pr-4' : ''}`}
    >
      <div className="pt-8 px-8 max-w-2xl mx-auto">
        <PageHeader
          title={t('generalSettings.title')}
          subtitle={t(introKey)}
          onBack={onBack}
        />

        <div className="space-y-10">
          <section>
            <div className="bg-surface-container-low row-group">
              <Toggle
                label={t(minimizeKey)}
                description={t(minimizeDescKey)}
                checked={prefs?.minimizeToTray ?? true}
                disabled={!prefs}
                onChange={(v) => runAction(() => update({ minimizeToTray: v }))}
              />
              <Toggle
                label={t('generalSettings.openAtLogin')}
                description={t('generalSettings.openAtLoginDesc')}
                checked={prefs?.openAtLogin ?? false}
                disabled={!prefs}
                onChange={(v) => runAction(() => update({ openAtLogin: v }))}
              />
              <Toggle
                label={t('generalSettings.keepSharing')}
                description={t('generalSettings.keepSharingDesc')}
                note={serviceNote}
                checked={service.status?.on ?? false}
                disabled={!service.status?.available}
                locked={service.switching}
                onChange={(v) => runAction(() => service.set(v))}
              />
            </div>
          </section>
          <section>
            <SectionHeading>{t('generalSettings.tips')}</SectionHeading>
            <div className="bg-surface-container-low row-group">
              <Toggle
                label={t('generalSettings.showTips')}
                description={t('generalSettings.showTipsDesc')}
                checked={prefs?.showTips ?? true}
                disabled={!prefs}
                onChange={(v) => runAction(() => update({ showTips: v }))}
              />
            </div>
          </section>
          <section>
            <SectionHeading>{t('generalSettings.updates')}</SectionHeading>
            <UpdateModeCard status={status} onChange={setUpdateMode} />
          </section>
        </div>
      </div>
    </div>
  )
}
