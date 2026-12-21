// Advanced settings: tools most people never need, such as the `mirall` command for terminals and scripts.
import { useTranslation } from 'react-i18next'
import { useHasVerticalOverflow } from '../../hooks/useHasVerticalOverflow.js'
import PageHeader from '../../components/layout/PageHeader.js'
import SectionHeading from '../../components/layout/SectionHeading.js'
import CommandLineCard from './CommandLineCard.js'

interface AdvancedSettingsProps {
  onBack: () => void
}

export default function AdvancedSettings({ onBack }: AdvancedSettingsProps) {
  const { t } = useTranslation()
  const { ref, hasOverflow } = useHasVerticalOverflow<HTMLDivElement>()

  return (
    <div
      ref={ref}
      className={`relative h-[calc(100vh-5.5rem-var(--banner-h,0px))] overflow-y-auto scrollbar-thin pb-8 mr-2 ${hasOverflow ? 'pr-4' : ''}`}
    >
      <div className="pt-8 px-8 max-w-2xl mx-auto">
        <PageHeader
          title={t('advancedSettings.title')}
          subtitle={t('advancedSettings.intro')}
          onBack={onBack}
        />

        <div className="space-y-10">
          <section>
            <SectionHeading>{t('advancedSettings.commandLine.title')}</SectionHeading>
            <CommandLineCard />
          </section>
        </div>
      </div>
    </div>
  )
}
