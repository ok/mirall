// Puts the `mirall` command on the user's PATH and takes it away again, for this install. Plain
// Node, no Electron: main supplies the paths and the two things only it can do (ask for
// administrator rights, open the system's settings).
//
// Each system has its own way. macOS gets a link in /usr/local/bin to the binary inside the app,
// which follows every update. Linux gets a copy in ~/.local/bin, because an AppImage's files sit
// in a mount that moves with every start; the copy is refreshed at start when the bundled binary
// changed. Windows registers the package's own alias, which the user switches in Windows' settings,
// so nothing is installed there.
//
// The name is one on every channel and belongs to the install that put it there. A `mirall` that is
// no Mirall command is never replaced; another Mirall install's is replaced only when the caller says
// the person agreed to take the name over.
const fs = require('fs')
const path = require('path')

const MAC_LINK = '/usr/local/bin/mirall'
const BUNDLED_IN_APP = /\.app\/Contents\/Helpers\/mirall$/

/** @typedef {'off' | 'on' | 'broken' | 'other' | 'foreign'} CommandLineState */
/** @typedef {{ available: boolean, kind: 'link' | 'copy' | 'alias', state: CommandLineState, path: string | null, onPath: boolean }} CommandLineStatus */
/** @typedef {CommandLineStatus & { ok: boolean, code?: 'foreign' | 'other' | 'failed' }} CommandLineChange */

/** @param {string} file @returns {fs.Stats | null} */
function lstat(file) {
  try { return fs.lstatSync(file) } catch { return null }
}

/** @param {string} a @param {string} b */
function sameBytes(a, b) {
  try { return fs.readFileSync(a).equals(fs.readFileSync(b)) } catch { return false }
}

/** @param {string | undefined} pathEnv @param {string} dir */
function listsFolder(pathEnv, dir) {
  return (pathEnv || '').split(path.delimiter).some((entry) => entry.replace(/\/+$/, '') === dir)
}

/** @param {string} file */
function linesOf(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean) } catch { return [] }
}

/** @param {string} dir */
function namesIn(dir) {
  try { return fs.readdirSync(dir).sort() } catch { return [] }
}

/**
 * The PATH a macOS login shell has. An app opened from the Dock or Finder gets a short one, without
 * the folders the system adds for a shell (path_helper), /usr/local/bin among them.
 * @param {string | undefined} pathEnv @param {{ etc?: string }} [deps]
 */
function macShellPath(pathEnv, { etc = '/etc' } = {}) {
  const more = path.join(etc, 'paths.d')
  const added = [path.join(etc, 'paths'), ...namesIn(more).map((name) => path.join(more, name))].flatMap(linesOf)
  return [...added, ...(pathEnv ? [pathEnv] : [])].join(path.delimiter)
}

const shellQuote = (text) => `'${text.replace(/'/g, `'\\''`)}'`
const appleScriptQuote = (text) => `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

/**
 * The AppleScript that runs `script` with administrator rights, after the system's own prompt.
 * @param {string} script @param {string} prompt
 */
function elevatedAppleScript(script, prompt) {
  return `do shell script ${appleScriptQuote(script)} with prompt ${appleScriptQuote(prompt)} with administrator privileges`
}

/** @param {string} bundled @param {string} link */
const linkScript = (bundled, link) => `/bin/mkdir -p ${shellQuote(path.dirname(link))} && /bin/ln -sfn ${shellQuote(bundled)} ${shellQuote(link)}`
/** @param {string} link */
const unlinkScript = (link) => `/bin/rm -f ${shellQuote(link)}`

const needsRights = (err) => err?.code === 'EACCES' || err?.code === 'EPERM'

/**
 * @param {{ bundled: string, link?: string, pathEnv?: string, elevate: (script: string, prompt: string) => Promise<void> }} deps
 */
function macLink({ bundled, link = MAC_LINK, pathEnv, elevate }) {
  /** @returns {CommandLineState} */
  function state() {
    const stat = lstat(link)
    if (!stat) return 'off'
    if (!stat.isSymbolicLink()) return 'foreign'
    const target = path.resolve(path.dirname(link), fs.readlinkSync(link))
    if (target === bundled) return 'on'
    if (!BUNDLED_IN_APP.test(target)) return 'foreign'
    return fs.existsSync(target) ? 'other' : 'broken'
  }

  // The link is made beside its place and renamed over it, so there is never a moment without one.
  function writeLink() {
    fs.mkdirSync(path.dirname(link), { recursive: true })
    const partial = `${link}.${process.pid}.tmp`
    fs.rmSync(partial, { force: true })
    fs.symlinkSync(bundled, partial)
    fs.renameSync(partial, link)
  }

  /** @param {() => void} direct @param {string} script @param {string} prompt */
  async function withRights(direct, script, prompt) {
    try {
      direct()
    } catch (err) {
      if (!needsRights(err)) throw err
      await elevate(script, prompt)
    }
  }

  return {
    kind: /** @type {const} */ ('link'),
    path: link,
    onPath: () => listsFolder(pathEnv, path.dirname(link)),
    state,
    /** @param {string} prompt */
    install: (prompt) => withRights(writeLink, linkScript(bundled, link), prompt),
    /** @param {string} prompt */
    remove: (prompt) => withRights(() => fs.rmSync(link, { force: true }), unlinkScript(link), prompt),
    refresh: () => false,
  }
}

/**
 * @param {{ bundled: string, copy: string, pathEnv?: string, owner: string, getOwner: () => string | null, setOwner: (owner: string | null) => void }} deps
 */
function linuxCopy({ bundled, copy, pathEnv, owner, getOwner, setOwner }) {
  const ours = () => getOwner() === owner

  /** @returns {CommandLineState} */
  function state() {
    const stat = lstat(copy)
    if (!stat) return 'off'
    if (!stat.isFile()) return 'foreign'
    if (sameBytes(copy, bundled)) return 'on'
    if (ours()) return 'broken'
    return getOwner() ? 'other' : 'foreign'
  }

  // Written beside its place and renamed over it: a copy that is running cannot be written to, and
  // a rename leaves the running one alone.
  function install() {
    fs.mkdirSync(path.dirname(copy), { recursive: true })
    const partial = `${copy}.${process.pid}.tmp`
    fs.copyFileSync(bundled, partial)
    fs.chmodSync(partial, 0o755)
    fs.renameSync(partial, copy)
    setOwner(owner)
  }

  return {
    kind: /** @type {const} */ ('copy'),
    path: copy,
    onPath: () => listsFolder(pathEnv, path.dirname(copy)),
    state,
    install: async () => install(),
    remove: async () => {
      fs.rmSync(copy, { force: true })
      setOwner(null)
    },
    // This install's copy follows the bundled binary; anyone else's is left as it is.
    refresh() {
      if (state() !== 'broken') return false
      install()
      return true
    },
  }
}

/** @param {{ alias: string | null, openAliasSettings: () => Promise<void> }} deps */
function windowsAlias({ alias, openAliasSettings }) {
  return {
    kind: /** @type {const} */ ('alias'),
    path: alias,
    onPath: () => true,
    state: () => /** @type {CommandLineState} */ (alias && lstat(alias) ? 'on' : 'off'),
    install: openAliasSettings,
    remove: openAliasSettings,
    refresh: () => false,
  }
}

/**
 * @param {{
 *   way: ReturnType<typeof macLink> | ReturnType<typeof linuxCopy> | ReturnType<typeof windowsAlias> | null,
 *   bundled: string | null,
 *   log?: Pick<Console, 'log' | 'error'>,
 * }} deps
 */
function createCommandLineInstall({ way, bundled, log = console }) {
  const available = !!way && !!bundled && fs.existsSync(bundled) && (way.kind !== 'alias' || way.path !== null)

  /** @returns {CommandLineStatus} */
  function status() {
    if (!way || !available) return { available: false, kind: way?.kind ?? 'link', state: 'off', path: null, onPath: true }
    return { available: true, kind: way.kind, state: way.state(), path: way.path, onPath: way.onPath() }
  }

  /** @param {CommandLineChange['code']} [code] @returns {CommandLineChange} */
  const answer = (code) => ({ ...status(), ok: !code, ...(code ? { code } : {}) })

  /**
   * `takeOver` says the person agreed to replace another Mirall install's command; `prompt` is the
   * sentence the system shows when it asks for administrator rights.
   * @param {boolean} on @param {{ takeOver?: boolean, prompt?: string }} [opts]
   * @returns {Promise<CommandLineChange>}
   */
  async function set(on, { takeOver = false, prompt = '' } = {}) {
    if (!way || !available) return answer('failed')
    const now = way.state()
    try {
      if (!on) {
        if (now === 'foreign' || now === 'other') return answer('foreign')
        await way.remove(prompt)
        return answer()
      }
      if (now === 'foreign') return answer('foreign')
      if (now === 'other' && !takeOver) return answer('other')
      await way.install(prompt)
      return answer()
    } catch (err) {
      log.error('[command-line] could not change the command:', err?.message ?? err)
      return answer('failed')
    }
  }

  // At start: a copy this install made follows the bundled binary. Errors are logged, never thrown.
  function recheck() {
    try {
      if (way && available && way.refresh()) log.log('[command-line] refreshed the installed command')
    } catch (err) {
      log.error('[command-line] could not refresh the installed command:', err?.message ?? err)
    }
    return status()
  }

  return { status, set, recheck }
}

module.exports = { createCommandLineInstall, macLink, linuxCopy, windowsAlias, elevatedAppleScript, linkScript, macShellPath, MAC_LINK }
