// The login service's switch: what the system says about the service, and turning it on or off.
// Nothing is kept between visits. The state is asked for when the screen opens, and after a switch
// it is whatever main answered, so a switch that did not happen shows the state it left.
import { useCallback, useEffect, useState } from 'react'
import { switchService } from '../ipc/ipc.js'
import type { ServiceStatus } from '../platform/global.js'

export function useServiceSwitch(): { status: ServiceStatus | null, switching: boolean, set: (on: boolean) => Promise<void> } {
  const [status, setStatus] = useState<ServiceStatus | null>(null)
  const [switching, setSwitching] = useState(false)

  useEffect(() => {
    let current = true
    window.bridge.getServiceStatus()
      .then((now) => { if (current) setStatus(now) })
      .catch((err) => console.error('service status failed:', err))
    return () => { current = false }
  }, [])

  const set = useCallback(async (on: boolean) => {
    setSwitching(true)
    try {
      setStatus(await switchService(on))
    } catch (err) {
      // A switch that failed may still have changed what is installed.
      setStatus(await window.bridge.getServiceStatus())
      throw err
    } finally {
      setSwitching(false)
    }
  }, [])

  return { status, switching, set }
}
