const fs = require('fs')
const path = require('path')
const { promisify } = require('util')
const childProcess = require('child_process')

const { OWNER_ACL_MARKER, WHOAMI_ARGS, systemTool, sidFrom, icaclsArgs } = require('../shared/core/owner-acl.js')

// Owner-only access to the profile. POSIX: mode 0700 on the store directory. Windows: the ACL in
// shared/core/owner-acl.js on the user data folder, the store and the envelopes beside it. Best
// effort — every secret there is already encrypted — so a failure is logged and never stops the
// app, and nothing here blocks the main thread on Windows.
async function hardenStorageDirs(storagePath, {
  platform = process.platform,
  chmodSync = fs.chmodSync,
  execFile = promisify(childProcess.execFile),
  env = process.env,
  log = console,
} = {}) {
  try {
    if (platform !== 'win32') {
      chmodSync(storagePath, 0o700)
      return
    }
    const dataDir = path.dirname(storagePath)
    const marker = path.join(dataDir, OWNER_ACL_MARKER)
    if (fs.existsSync(marker)) return
    const { stdout } = await execFile(systemTool(env.SystemRoot, 'whoami.exe'), WHOAMI_ARGS, { windowsHide: true })
    const sid = sidFrom(stdout)
    if (!sid) throw new Error('whoami named no SID')
    await execFile(systemTool(env.SystemRoot, 'icacls.exe'), icaclsArgs(dataDir, sid), { windowsHide: true })
    await fs.promises.writeFile(marker, `${new Date().toISOString()}\n`)
  } catch (err) {
    log.error('[identity] storage perms failed:', err && err.message ? err.message : err)
  }
}

module.exports = { hardenStorageDirs }
