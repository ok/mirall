// @ts-check
// Feature tips: which one is due on the Spaces screen, the person's answer to it, and the two things
// only a client sees them do (open a space, open the Command Palette).

/** @import { WorkerIpc } from '../../shared/core/ipc.js' */
/** @import { Backup } from '../backup-service.js' */
import { requireHost } from '../../shared/core/client-trust.js'
import { TIP_ACTION } from '../../shared/contract/tips.js'
import { createTips } from '../tips-service.js'

/**
 * @param {WorkerIpc} ipc
 * @param {{ storagePath: string, backup: () => Backup | null, paused: () => boolean, log: { warn: (...args: unknown[]) => void } }} deps
 */
export function registerTips(ipc, { storagePath, backup, paused, log }) {
  // While a restore is catching up the backup has not started and the app has its own things to say.
  const backupPromptDue = async () => paused() || (await backup()?.duePrompt(Date.now())) != null
  const tips = createTips({ storagePath, backupPromptDue, log })

  ipc.handle('tips:due', async () => tips.due())

  ipc.handle('tips:answer', async ({ tip, action }, ctx) => {
    requireHost(ctx.client, 'only the host may answer a tip')
    const status = await tips.answer(tip, action)
    // Only a dismissal changes what a client shows; marking a tip shown leaves it where it is.
    if (action === TIP_ACTION.DISMISS) ipc.emit('event:storage-updated', {})
    return status
  })

  ipc.handle('tips:space-opened', async ({ spaceId }) => {
    await tips.spaceOpened(spaceId)
    return { ok: true }
  })

  ipc.handle('tips:palette-opened', async () => {
    await tips.paletteOpened()
    return { ok: true }
  })

  return tips
}
