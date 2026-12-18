// The command line of a back end started without a host, turned into the bootstrap a host would
// have sent on the spawn pipe: the same keys, read by the same assembleRuntimeConfig. What a host
// knows and a command line cannot — the identity KEK and the relay seed — is absent, and the worker
// waits for a client to hand it over (identity:unlock), or reads the key from its key store
// (key-store.js). Pure, so a unit test drives it under Node.
//
// Started from a source checkout, the back end is what the desktop app calls a dev build: `dev` is
// true, so the release channel is dev. Started from an installed app (the login service runs the
// bundle's own back end), it is that build: its version, channel and upgrade key, so the app accepts
// it as its own. Which of the two is read from where the entry lives (isInstalledRoot), never from a
// flag, so no command line can claim a channel. The --dev flag is a separate thing: it admits the
// test levers (a local DHT, flag and runtime-config overrides), which an installed build refuses, as
// the packaged desktop app does.
import { command, flag, bail } from 'paparam'
import { defaultDataDir, joinFor, STORE_DIR } from '../shared/core/default-data-dir.js'
import { WORKER_EXIT_ALREADY_RUNNING } from '../shared/contract/exit-codes.js'

export const USAGE = 'usage: bare src/worker/main.js [--storage <dir>] [--verbose] [--service] ' +
  '[--dev [--dht-bootstrap <host:port,...>] [--feature-flags <json>] [--runtime-config <json>] [--key-store <system|file>]]'

// The keys a runtime-config override may not carry: the store has its own flag, and the secrets
// only ever arrive over the socket.
const KEY_STORES = ['system', 'file']

const NOT_OVERRIDABLE = new Set(['type', 'storage', 'identityKEK', 'relaySeed'])

function parseFlags(argv) {
  let refusal = null
  const cmd = command('mirall-backend',
    bail((b) => { refusal = `${String(b?.reason || 'invalid arguments').toLowerCase()}: ${b?.flag?.name || b?.arg?.value || ''}` }),
    flag('--storage <dir>', 'the data folder (default: the desktop app\'s)'),
    flag('--verbose', 'log at debug level'),
    flag('--service', 'started by the login service: another back end already running ends this one cleanly'),
    flag('--dev', 'admit the test levers below'),
    flag('--dht-bootstrap <list>', 'comma-separated host:port DHT bootstrap nodes'),
    flag('--feature-flags <json>', 'feature-flag overrides'),
    flag('--runtime-config <json>', 'runtime-config overrides'),
    flag('--key-store <kind>', 'where the identity key is kept: system or file'),
  )
  const parsed = cmd.parse(argv, { sync: true, silent: true, run: false })
  if (parsed) return { flags: cmd.flags }
  return { refusal: refusal || 'help' }
}

function jsonObject(text, name) {
  let value
  try { value = JSON.parse(text) } catch { return { refusal: `${name} is not JSON` } }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { refusal: `${name} is not a JSON object` }
  return { value }
}

function devLevers(flags) {
  const levers = {}
  if (flags.dhtBootstrap) levers.dhtBootstrap = flags.dhtBootstrap.split(',').map((s) => s.trim()).filter(Boolean)
  if (flags.featureFlags) {
    const parsed = jsonObject(flags.featureFlags, '--feature-flags')
    if (parsed.refusal) return parsed
    levers.featureFlags = parsed.value
  }
  if (flags.runtimeConfig) {
    const parsed = jsonObject(flags.runtimeConfig, '--runtime-config')
    if (parsed.refusal) return parsed
    const refused = Object.keys(parsed.value).filter((key) => NOT_OVERRIDABLE.has(key))
    if (refused.length) return { refusal: `--runtime-config may not set ${refused.join(', ')}` }
    Object.assign(levers, parsed.value)
  }
  return { levers }
}

// Only an installed build's login service keeps its key in the system store: a back end started any
// other way has a host to hand it the key, and a read of a locked store can put the system's unlock
// prompt in front of someone who never turned the service on. A checkout keeps none unless told to,
// so it never touches the item an installed app wrote for the same data folder.
/** @returns {{ keyStore: string | null, refusal?: undefined } | { refusal: string }} */
function keyStoreFor(flags, installed) {
  if (installed) return { keyStore: flags.service ? 'system' : null }
  if (!flags.keyStore) return { keyStore: null }
  if (!KEY_STORES.includes(flags.keyStore)) return { refusal: `--key-store is ${KEY_STORES.join(' or ')}` }
  return { keyStore: flags.keyStore }
}

// Electron's packager puts everything the back end reads in app.asar.unpacked, inside the bundle,
// AppImage, .deb or MSIX; a source checkout has no such folder.
const INSTALLED_ROOT = 'app.asar.unpacked'

/** @param {string} packageRoot */
export function isInstalledRoot(packageRoot) {
  return packageRoot.split(/[\\/]/).filter(Boolean).pop() === INSTALLED_ROOT
}

/**
 * @param {{ argv: string[], env: Record<string, string | undefined>, platform: string, homedir: string,
 *   pkg: { version?: string, productName?: string, name?: string, upgrade?: string }, installed?: boolean }} input
 * @returns {{ bootstrap: Record<string, unknown>, service: boolean, keyStore: string | null } | { refusal: string }}
 */
export function headlessBootstrap({ argv, env, platform, homedir, pkg, installed = false }) {
  const { flags, refusal } = parseFlags(argv)
  if (refusal) return { refusal }
  if (installed && flags.dev) return { refusal: 'an installed build has no test levers: --dev' }
  const wantsLevers = flags.dhtBootstrap || flags.featureFlags || flags.runtimeConfig || flags.keyStore
  if (wantsLevers && !flags.dev) return { refusal: 'test levers need --dev' }
  const { levers, refusal: badLever } = flags.dev ? devLevers(flags) : { levers: {}, refusal: null }
  if (badLever) return { refusal: badLever }
  const kept = keyStoreFor(flags, installed)
  if (kept.refusal) return { refusal: kept.refusal }
  const dataDir = flags.storage || defaultDataDir({ platform, env, homedir, productName: pkg.productName || pkg.name })
  return {
    bootstrap: {
      storage: joinFor(platform, dataDir, STORE_DIR),
      appVersion: pkg.version || null,
      upgradeKey: installed ? pkg.upgrade || null : null,
      dev: !installed,
      // The flag, then the environment the desktop app also reads; neither leaves the stored choice.
      verbose: flags.verbose || env.MIRALL_VERBOSE === '1' ? true : undefined,
      // A journal stamps every line it collects; anywhere else the worker's own output is the log.
      logTimestamps: !env.JOURNAL_STREAM,
      ...levers,
    },
    service: !!flags.service,
    keyStore: kept.keyStore,
  }
}

// A service manager starts the back end again after any exit it reads as a failure (launchd, the
// Task Scheduler). "Another back end already has this data folder" is not one: started by the
// service it ends with 0, so the service stops trying without a wrapper script to translate the
// code. Anywhere else it keeps its own code, which the app and a terminal read.
/** @param {{ service: boolean }} start */
export function alreadyRunningExitCode({ service }) {
  return service ? 0 : WORKER_EXIT_ALREADY_RUNNING
}
