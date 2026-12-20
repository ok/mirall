// The `mirall` command's install: what main finds on this computer, and installing or removing it.
// Nothing is kept between visits. The state is asked for when the screen opens and whenever the
// window gets the focus back, since on Windows the switch is in the system's own settings.
import { useCallback, useEffect, useState } from 'react'
import type { CommandLineStatus } from '../platform/global.js'

type Change = Awaited<ReturnType<typeof window.bridge.setCommandLine>>

interface CommandLineInstall {
  status: CommandLineStatus | null
  changing: boolean
  set: (on: boolean, opts?: { takeOver?: boolean, prompt?: string }) => Promise<Change>
}

export function useCommandLineInstall(): CommandLineInstall {
  const [status, setStatus] = useState<CommandLineStatus | null>(null)
  const [changing, setChanging] = useState(false)

  useEffect(() => {
    let current = true
    const read = () => {
      window.bridge.getCommandLineStatus()
        .then((now) => { if (current) setStatus(now) })
        .catch((err) => console.error('command line status failed:', err))
    }
    read()
    window.addEventListener('focus', read)
    return () => {
      current = false
      window.removeEventListener('focus', read)
    }
  }, [])

  const set = useCallback(async (on: boolean, opts?: { takeOver?: boolean, prompt?: string }) => {
    setChanging(true)
    try {
      const { ok, code, ...now } = await window.bridge.setCommandLine(on, opts)
      setStatus(now)
      return { ok, code, ...now }
    } finally {
      setChanging(false)
    }
  }, [])

  return { status, changing, set }
}
