import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { request } from '../ipc/ipc.js'
import { useToast } from '../components/toast/ToastProvider.js'
import { useErrorText } from './useErrorText.js'
import { fileName } from '../format/utils.js'
import type { FileEntry } from '../types/types.js'

// Re-pointing an own shared file whose folder is gone at a file the user picks, from its row. The
// file's counterpart of useLocateShare: a picker that returns nothing is a cancel, and a failure,
// the picker's included, has nowhere to go but a toast.
export function useLocateFile(spaceId: string) {
  const { t } = useTranslation()
  const toast = useToast()
  const errorText = useErrorText()

  const relocate = useCallback(async (file: FileEntry) => {
    const picked = await window.bridge.browseShareFile()
    if (!picked) return
    await request('files:relocate', { spaceId, path: file.path, sourcePath: picked })
    toast.success(t('share.locateSuccess', { name: fileName(file.path) }))
  }, [spaceId, toast, t])

  return useCallback((file: FileEntry) => {
    relocate(file).catch((err: unknown) => { toast.error(errorText(err)) })
  }, [relocate, toast, errorText])
}
