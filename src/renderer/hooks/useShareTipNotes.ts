// Sharing by drag and drop and by the Share… picker end in the same handlers; this tells the tips
// record which way each share came in.
import { noteTipUse } from '../ipc/tip-notes.js'
import { TIP_NOTE } from '../../shared/contract/tips.js'

interface ShareHandlers {
  addFiles: (files: File[]) => void | Promise<void>
  shareFolder: (path: string) => void
}

export function useShareTipNotes(spaceId: string, { addFiles, shareFolder }: ShareHandlers) {
  return {
    pickFiles: (files: File[]) => {
      noteTipUse(TIP_NOTE.SHARE_PICKED, { spaceId })
      return addFiles(files)
    },
    pickFolder: (path: string) => {
      if (!path) noteTipUse(TIP_NOTE.SHARE_PICKED, { spaceId })
      shareFolder(path)
    },
    dropFiles: (files: File[]) => {
      noteTipUse(TIP_NOTE.SHARE_DROPPED)
      return addFiles(files)
    },
    dropFolder: (path: string) => {
      noteTipUse(TIP_NOTE.SHARE_DROPPED)
      shareFolder(path)
    },
  }
}
