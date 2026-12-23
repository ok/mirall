// The banner under the top nav while another installation running this identity stopped this one's
// changes: why they wait, and the way back once the other computer no longer runs Mirall. It takes the
// restore and update banners' place while shown, and cannot be dismissed — it is the reason the
// disabled controls give.
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useBannerHeight } from '../../hooks/useBannerHeight.js'
import { HELD_REASON_ID } from '../../hooks/useHeldControl.js'
import { useErrorText } from '../../hooks/useErrorText.js'
import { request } from '../../ipc/ipc.js'
import { TWIN_REASON } from '../../../shared/contract/twin-reason.js'
import type { TwinStatus } from '../../../shared/contract/responses.js'
import Icon from '../primitives/Icon.js'
import { docsUrl } from '../../shell/docs-links.js'

const DETAIL_ID = 'twin-banner-detail'

interface TwinBannerProps {
  twin: TwinStatus
}

function detailKey(twin: TwinStatus) {
  if (twin.connected) return 'twin.detailConnected'
  return twin.reason === TWIN_REASON.SPLIT ? 'twin.detailSplit' : 'twin.detailGone'
}

export default function TwinBanner({ twin }: TwinBannerProps) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const ref = useRef<HTMLDivElement>(null)
  useBannerHeight(ref, true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const blocked = twin.connected || busy

  function keepHere() {
    if (blocked) return
    setBusy(true)
    setError(null)
    request('identity:twin-resume', {}).then(() => setBusy(false), (err: Error) => {
      setError(errorText(err))
      setBusy(false)
    })
  }

  return (
    <div ref={ref} role="status" aria-live="polite" className="bg-secondary-container px-8 py-2 flex items-center justify-between gap-4" style={{ WebkitAppRegion: 'no-drag' }}>
      <span id={HELD_REASON_ID} className="sr-only">{t('twin.heldReason')}</span>
      <div className="flex items-center gap-2 min-w-0">
        <Icon name="computer" size={16} className="text-on-secondary-container shrink-0" />
        <span className="text-sm font-semibold text-on-secondary-container">
          {t(twin.reason === TWIN_REASON.SPLIT ? 'twin.splitLead' : 'twin.lead')}
          <span id={DETAIL_ID} className="ml-2 opacity-80">— {error ?? t(detailKey(twin))}</span>
          <a
            href={docsUrl({ page: 'explanation', anchor: 'backups' })}
            className="relative ml-2 inline-flex items-center gap-1 rounded underline focus-ring"
          >
            {t('twin.docsLink')}
            <Icon name="open_in_new" size={16} className="shrink-0" />
            <span className="sr-only">{t('docs.opensInBrowser')}</span>
          </a>
        </span>
      </div>
      <button
        type="button"
        onClick={keepHere}
        aria-disabled={blocked}
        aria-describedby={DETAIL_ID}
        className="bg-secondary text-on-secondary text-xs font-bold px-3 py-1 rounded shadow-lg hover:opacity-90 active:scale-95 transition-all focus-ring-on-secondary shrink-0 aria-disabled:opacity-50 aria-disabled:cursor-default"
      >
        {t('twin.keepHere')}
      </button>
    </div>
  )
}
