// Renderless bridge saying, until dismissed, that Mirall reconnected for a relay change the person did
// not make here.
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { useToast } from '../ToastProvider.js'
import { useRelayRestart } from '../../../hooks/useRelayRestart.js'

const TOAST_ID = 'relay-restart'

export default function RelayRestartToastBridge() {
  const { t } = useTranslation()
  const toast = useToast()
  const onRestarted = useCallback(() => {
    toast.info(t('networkSettings.relays.organizationReconnected'), { id: TOAST_ID, duration: 0 })
  }, [t, toast])
  useRelayRestart(onRestarted)
  return null
}
