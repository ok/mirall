// What the back end keeps sealed under the identity's key, sealed again under another: the identity
// and the relay's member seed. The identity goes first; a seed left behind is asked for again, an
// identity left behind is lost.
import { resealIdentity } from '../shared/core/identity.js'
import { readRelaySeed } from '../shared/core/key-files.js'
import { osKeychainProvider } from '../shared/core/unlock-provider.js'
import { storeRelaySeed } from '../shared/network/relay-seed-vault.js'

/** @param {{ storagePath: string, from: string, to: string }} keys */
export async function resealUnder({ storagePath, from, to }) {
  const relaySeed = readRelaySeed(storagePath, from, null)
  await resealIdentity({ storagePath, from: osKeychainProvider(from), to: osKeychainProvider(to) })
  if (relaySeed) await storeRelaySeed(storagePath, relaySeed, to)
}
