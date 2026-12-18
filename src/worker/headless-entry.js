// What the worker entry does differently when nothing spawned it: no fd 3, so `Bare.IPC` is null and
// no host sends a bootstrap. The command line stands in for it (headless-args.js), the data folder
// is protected the way the desktop app protects it (prepareStorageDir), and the socket's path goes to
// stdout as the frame a host would have been sent, so whoever started the process can wait for it.
import fs from 'bare-fs'
import os from 'bare-os'
import path from 'bare-path'
import Signal from 'bare-signals'
import b4a from 'b4a'
import { spawnSync } from 'bare-subprocess'
import { OWNER_ACL_MARKER, WHOAMI_ARGS, systemTool, sidFrom, icaclsArgs } from '../shared/core/owner-acl.js'
import { headlessBootstrap, isInstalledRoot, USAGE } from './headless-args.js'
import { MAIN_REQUEST_FRAME, MAIN_REQUEST } from '../shared/contract/main-requests.js'

const ENV_READ = ['XDG_CONFIG_HOME', 'APPDATA', 'MIRALL_VERBOSE', 'JOURNAL_STREAM']

/** @param {string} packageRoot @returns {{ bootstrap: Record<string, unknown>, service: boolean, keyStore: string | null } | { refusal: string }} */
export function readHeadlessBootstrap(packageRoot) {
  const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
  const env = Object.fromEntries(ENV_READ.map((key) => [key, os.hasEnv(key) ? os.getEnv(key) : undefined]))
  const installed = isInstalledRoot(packageRoot)
  const out = headlessBootstrap({ argv: Bare.argv.slice(2), env, platform: os.platform(), homedir: os.homedir(), pkg, installed })
  if ('refusal' in out) return out
  return { bootstrap: { ...out.bootstrap, storage: path.resolve(String(out.bootstrap.storage)) }, service: out.service, keyStore: out.keyStore }
}

/** @param {string} refusal */
export function printUsage(refusal) {
  if (refusal === 'help') console.log(USAGE)
  else console.error(refusal + '\n' + USAGE)
}

// The same owner-only protection the desktop app gives the data folder (src/main/storage-perms.js),
// since a back end started by the service may be the first to open it: mode 0700 on the store
// directory, and on Windows the owner-and-SYSTEM ACL, once. Best effort, as in the app: every secret
// there is already encrypted, so a failure is logged and the back end starts.
/** @param {string} storage @param {{ spawn?: typeof spawnSync, log?: Pick<Console, 'error'> }} [deps] */
export function prepareStorageDir(storage, { spawn = spawnSync, log = console } = {}) {
  try {
    fs.mkdirSync(storage, { recursive: true, mode: 0o700 })
    if (os.platform() !== 'win32') {
      fs.chmodSync(storage, 0o700)
      return
    }
    const dataDir = path.dirname(storage)
    const marker = path.join(dataDir, OWNER_ACL_MARKER)
    if (fs.existsSync(marker)) return
    const systemRoot = os.hasEnv('SystemRoot') ? os.getEnv('SystemRoot') : undefined
    const whoami = spawn(systemTool(systemRoot, 'whoami.exe'), WHOAMI_ARGS, { windowsHide: true })
    const sid = whoami.status === 0 && whoami.stdout ? sidFrom(b4a.toString(whoami.stdout)) : null
    if (!sid) throw new Error('whoami named no SID')
    const icacls = spawn(systemTool(systemRoot, 'icacls.exe'), icaclsArgs(dataDir, sid), { windowsHide: true })
    if (icacls.status !== 0) throw new Error(`icacls exited with ${icacls.status}`)
    fs.writeFileSync(marker, `${new Date().toISOString()}\n`)
  } catch (err) {
    log.error('[identity] storage perms failed:', err?.message ?? err)
  }
}

/** @param {string} socketPath */
export function announceListening(socketPath) {
  console.log(JSON.stringify({ type: MAIN_REQUEST_FRAME, command: MAIN_REQUEST.SOCKET_LISTENING, args: { path: socketPath } }))
}

// The sidecar build of bare — the one the desktop app ships — opens fd 3 as its host pipe whatever
// is there. Started from a command line, the pipe is nobody's: it is closed here. That close does not
// end the process only because the entry took the runtime's close listener off first
// (connection-lifecycle.js, claimPipeClose).
/** @param {{ on: Function, destroy: Function } | null} pipe */
export function releaseUnusedPipe(pipe) {
  if (!pipe) return
  pipe.on('error', () => {})
  pipe.destroy()
}

// Nobody quits a headless worker through a window, so the terminal and the service manager stop it
// the way they stop any process: SIGTERM and SIGINT (Ctrl+C, on Windows too), and SIGBREAK
// (Ctrl+Break) where Windows has it. Unref'd: a handler alone never keeps the worker alive.
/** @param {(signal: string) => void} stop */
export function installStopSignals(stop) {
  const names = os.platform() === 'win32' ? ['SIGINT', 'SIGBREAK'] : ['SIGTERM', 'SIGINT']
  for (const name of names) {
    if (!(name in Signal.constants)) continue
    const signal = new Signal(name)
    signal.on('signal', () => stop(name))
    signal.start()
    signal.unref()
  }
}
