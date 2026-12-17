// What the folder screen tells the tips record: a folder large enough for filtering to pay was
// opened, and a filter was typed.
import { useEffect } from 'react'
import { noteTipUse } from '../ipc/tip-notes.js'
import { TIP_NOTE, LARGE_FOLDER_FILES } from '../../shared/contract/tips.js'

export function useFolderTipNotes(spaceId: string, shareId: string, total: number, filter: string): void {
  const isLarge = total >= LARGE_FOLDER_FILES
  const filtering = filter.trim() !== ''
  useEffect(() => {
    if (isLarge) noteTipUse(TIP_NOTE.LARGE_FOLDER_OPENED, { spaceId, shareId })
  }, [isLarge, spaceId, shareId])
  useEffect(() => {
    if (filtering) noteTipUse(TIP_NOTE.FOLDER_FILTERED)
  }, [filtering])
}
