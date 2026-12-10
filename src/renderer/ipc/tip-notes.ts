// What only this window sees the person do, told to the worker's tips record. A note that fails is
// logged and never shown: it is bookkeeping, not something the person asked for.
import { request } from './ipc.js'

const failed = (err: unknown): void => console.error('tip note failed:', err)

export function noteSpaceOpened(spaceId: string): void {
  request('tips:space-opened', { spaceId }).catch(failed)
}

export function notePaletteOpened(): void {
  request('tips:palette-opened').catch(failed)
}
