// One "Check a File" run: hash the picked file in the worker, follow its progress, and keep the
// result until the next check. Closing the dialog cancels a check that is still hashing.
import { useCallback, useEffect, useRef, useState } from 'react'
import { request, subscribe } from '../ipc/ipc.js'
import type { FileCheckProgress, FileCheckResult } from '../types/types.js'

export type FileCheckState =
  | { phase: 'idle' }
  | { phase: 'checking'; name: string; bytes: number; total: number }
  | { phase: 'done'; name: string; result: FileCheckResult }
  | { phase: 'failed'; name: string }

let checkSeq = 0

interface FileCheckHandle {
  state: FileCheckState
  start: (file: File) => void
  close: () => void
}

export function useFileCheck(): FileCheckHandle {
  const [state, setState] = useState<FileCheckState>({ phase: 'idle' })
  const running = useRef<string | null>(null)

  const cancelRunning = useCallback(() => {
    const checkId = running.current
    running.current = null
    if (checkId) void request('audit:cancel-check', { checkId }).catch(() => undefined)
  }, [])

  useEffect(() => cancelRunning, [cancelRunning])

  const start = useCallback((file: File) => {
    cancelRunning()
    const filePath = window.bridge.getPathForFile(file)
    const name = file.name
    if (!filePath) {
      setState({ phase: 'failed', name })
      return
    }
    const checkId = `fc-${++checkSeq}`
    running.current = checkId
    setState({ phase: 'checking', name, bytes: 0, total: file.size })
    const off = subscribe<FileCheckProgress>('event:file-check-progress', (m) => {
      if (m.checkId === checkId && running.current === checkId) setState({ phase: 'checking', name, bytes: m.bytes, total: m.total })
    })
    request('audit:check-file', { checkId, filePath }, 0)
      .then((result) => {
        if (running.current === checkId) setState({ phase: 'done', name, result })
      })
      .catch(() => {
        // A cancelled check is one this hook already moved on from; only a live one failed.
        if (running.current === checkId) setState({ phase: 'failed', name })
      })
      .finally(() => {
        off()
        if (running.current === checkId) running.current = null
      })
  }, [cancelRunning])

  const close = useCallback(() => {
    cancelRunning()
    setState({ phase: 'idle' })
  }, [cancelRunning])

  return { state, start, close }
}
