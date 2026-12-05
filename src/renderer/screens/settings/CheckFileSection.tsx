import { useId, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import SectionHeading from '../../components/layout/SectionHeading.js'
import Button from '../../components/primitives/Button.js'
import HiddenFileInput from '../../components/primitives/HiddenFileInput.js'
import CheckFileModal from '../../components/activity/CheckFileModal.js'
import { useFileCheck } from '../../hooks/useFileCheck.js'
import type { AuditConfig } from '../../types/types.js'

/**
 * "Check a File": picks one local file and opens the dialog that says which transfer in the log it
 * is identical to. It sits beside Export because it is an audit tool, not an everyday action.
 */
export default function CheckFileSection({ config }: { config: AuditConfig | null | undefined }) {
  const { t } = useTranslation()
  const fileCheck = useFileCheck()
  const pickRef = useRef<HTMLInputElement>(null)
  const descId = useId()
  const pick = () => pickRef.current?.click()
  return (
    <section>
      <SectionHeading>{t('activityLogSettings.check')}</SectionHeading>
      <div className="bg-surface-container-low rounded-xl p-6 flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="font-semibold text-accent">{t('activityLogSettings.checkTitle')}</p>
          <p id={descId} className="text-xs text-on-surface-variant mt-0.5">{t('activityLogSettings.checkDesc')}</p>
        </div>
        <Button variant="secondary" onClick={pick} ariaDescribedBy={descId} className="shrink-0">
          {t('activityLogSettings.checkAction')}
        </Button>
      </div>
      <HiddenFileInput ref={pickRef} multiple={false} onFiles={([file]) => { if (file) fileCheck.start(file) }} />
      <CheckFileModal state={fileCheck.state} config={config} onCheckAnother={pick} onClose={fileCheck.close} />
    </section>
  )
}
