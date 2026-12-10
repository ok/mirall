// @ts-check
// Settings. The worker is the only writer of settings.json: every setter writes the file first,
// then patches the live config, then pokes every client to re-read. The app's download folder seeds
// spaces created or joined from now on; no download reads it, and changing it moves no space.

/** @import { WorkerIpc } from '../../shared/core/ipc.js' */
/** @import { WorkerRoot } from '../boot.js' */
import os from 'bare-os'
import path from 'bare-path'
import { createVerbosePolicy } from '../../shared/core/verbose-policy.js'
import {
  setVerbose,
  setDownloadFolder,
  setBandwidthLimits,
} from '../../shared/core/runtime-config.js'
import { getSettings, updateSettings } from '../../shared/core/settings-store.js'
import { getNewSpaceDownloadDir, hostFoldsCase } from '../../shared/core/paths.js'
import { daemonPaths } from '../../shared/contract/paths.js'
import { requireHost } from '../../shared/core/client-trust.js'
import { Scope } from '../../shared/contract/scope.js'
import { validateDownloadFolderAgainstMounts } from '../../shared/folders/mount-validate.js'
import { effectiveNetwork } from '../../shared/core/managed-effective.js'
import { getManagedOverlay, getOrgRelayTest } from '../../shared/core/managed-overlay.js'
import { tipHint, TIP_HINT } from '../../shared/tips/tip-hints.js'

/** @param {unknown} value */
function validCap(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

// How this host writes a path, so a client can show and compare the paths it is sent.
function hostPaths() {
  return { home: os.homedir(), sep: path.sep, caseFolds: hostFoldsCase() }
}

// The relay mode and slot are the effective ones: an organization's locked values over the person's.
export function settingsView() {
  const { downloads, network, links } = getSettings()
  const relay = effectiveNetwork(network, getManagedOverlay(), getOrgRelayTest())
  return {
    downloads: { folder: getNewSpaceDownloadDir(), isDefault: downloads.folder === null, recent: [...downloads.recent] },
    network: { downloadKBps: network.downloadKBps, uploadKBps: network.uploadKBps, relayMode: relay.relayMode, relay: relay.relay },
    links: { baseUrl: links.baseUrl },
    hostPaths: hostPaths(),
  }
}

/**
 * @param {WorkerIpc} ipc
 * @param {{ mounts: WorkerRoot['mounts'], publishRevealRoots: () => void, revealRoots: () => Promise<string[]> }} deps
 */
export function registerSettings(ipc, { mounts, publishRevealRoots, revealRoots }) {
  const verbose = createVerbosePolicy({ apply: setVerbose })
  ipc.onClientDisconnect((client) => verbose.release(client.id))
  const poke = () => ipc.emit('event:reconcile', { scope: Scope.settings() })

  // Re-probing, rather than returning the cached set, is what makes a second call worth making:
  // every unavailable root is re-checked so the banner can appear at once rather than next tick.
  ipc.handle('downloads:roots-status', async () => {
    mounts.probeDownloadRoots()
    return daemonPaths({ unavailable: mounts.unavailableRoots })
  })

  // The set publishRevealRoots pushes to the host that spawned this worker, for a host that did not
  // and so never receives the push: it asks at the moment it authorizes a reveal.
  ipc.handle('folders:reveal-roots', async (_msg, ctx) => {
    requireHost(ctx.client, 'only the host authorizes a reveal')
    return daemonPaths({ roots: await revealRoots() })
  })

  ipc.handle('settings:get', async () => settingsView())

  // An omitted folder returns to the host's default. Same mount-overlap rejection as a space's
  // folder: a space seeded with a folder the user shares or mirrors would publish its downloads.
  ipc.handle('settings:set-download-folder', async (msg) => {
    const folder = msg?.folder ? await validateDownloadFolderAgainstMounts(msg.folder) : null
    await updateSettings((s) => { s.downloads.folder = folder; return s })
    setDownloadFolder(folder)
    publishRevealRoots()
    poke()
    return settingsView()
  })

  // The limiters read their rate per call, so this reaches in-flight transfers with no
  // further plumbing. A direction that is omitted or corrupt keeps the cap the user last set.
  ipc.handle('settings:set-bandwidth', async (msg) => {
    const { network } = await updateSettings((s) => {
      s.network.downloadKBps = validCap(msg?.downloadKBps) ?? s.network.downloadKBps
      s.network.uploadKBps = validCap(msg?.uploadKBps) ?? s.network.uploadKBps
      return s
    })
    setBandwidthLimits({ downloadKBps: network.downloadKBps, uploadKBps: network.uploadKBps })
    if (network.downloadKBps > 0 || network.uploadKBps > 0) tipHint(TIP_HINT.LIMIT_SET)
    poke()
    return settingsView()
  })

  // Live verbose-logging toggle, driven from the renderer dev console (window.mirall.verbose).
  // The logger reads the config on every call, so flipping it here takes effect with no relaunch.
  // The reply is the EFFECTIVE state, not the requested one: another client may still want it on.
  ipc.handle('setVerbose', async (msg, ctx) => ({ verbose: verbose.set(ctx.client.id, !!msg.verbose) }))
}
