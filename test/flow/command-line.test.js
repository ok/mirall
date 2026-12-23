import test from 'brittle'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { spawn } from 'child_process'
import { createRequire } from 'module'
import { spawnHeadless, connectClient, stopCleanly } from '../helpers/headless.js'
import { localTestnet } from '../helpers/testnet.js'
import { tmpDir } from '../helpers/tmp.js'
import { scaled } from '../helpers/timing.js'
import { waitFor } from '../helpers/poll.js'
import { LOCAL_ACTOR } from '../../src/shared/contract/ipc-frames.js'

const require = createRequire(import.meta.url)
const pkg = require('../../package.json')

// The built `mirall` command against back ends that run: the one place the command's own socket
// and pipe code, its discovery of a back end and the back end's answers meet outside a recording.
// The binary is `cargo build`'s, or the one MIRALL_COMMAND_LINE names. A checkout that has not built
// it skips this file; the command-line job of test.yml names it, and there a missing binary fails.
const BUILT = path.resolve('cli', 'target', 'debug', process.platform === 'win32' ? 'mirall.exe' : 'mirall')
const COMMAND = process.env.MIRALL_COMMAND_LINE ? path.resolve(process.env.MIRALL_COMMAND_LINE) : BUILT
const present = fs.existsSync(COMMAND)
if (!present && process.env.MIRALL_COMMAND_LINE) throw new Error(`MIRALL_COMMAND_LINE names ${COMMAND}, which is not there`)

const EXIT_FAILED = 1
const EXIT_NOT_RUNNING = 3
const EXIT_LOCKED = 6
const EXIT_REFUSED = 7

// MIRALL_TEST_ELEVATED says this run is elevated on Windows and has not taken an ordinary logon's
// ownership (scripts/ci/own-as-user.ps1): every pipe a back end makes is then the Administrators
// group's, which is the one case the last test is about and one the others cannot run in.
const elevated = process.env.MIRALL_TEST_ELEVATED === '1'

// One run of the command on a data folder: its exit code and what it printed, parsed.
function mirall(dir, args, { stdin = '' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(COMMAND, ['--storage', dir, '--json', ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
    const out = []
    const err = []
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => err.push(chunk))
    child.once('error', reject)
    child.once('close', (code) => {
      const text = Buffer.concat(out).toString().trim()
      let answer = null
      try { answer = JSON.parse(text) } catch {}
      resolve({ code, answer, said: text || Buffer.concat(err).toString().trim() })
    })
    // A command that needs no input can end before this write lands; its exit code says how it went.
    child.stdin.on('error', (e) => { if (e.code !== 'EPIPE') reject(e) })
    child.stdin.end(stdin)
  })
}

async function result(dir, ...args) {
  const run = await mirall(dir, args)
  if (run.code !== 0 || !run.answer || !('result' in run.answer)) throw new Error(`mirall ${args.join(' ')}: exit ${run.code}, ${run.said}`)
  return run.answer.result
}

async function startBackend(t, name, bootstrap) {
  const root = tmpDir(`mirall-cli-${name}`, t)
  const dir = path.join(root, 'profile')
  const downloads = path.join(root, 'downloads')
  fs.mkdirSync(downloads)
  return { name, dir, downloads, ...await serve(t, dir, downloads, bootstrap) }
}

async function serve(t, dir, downloads, bootstrap) {
  const run = spawnHeadless(['--storage', dir, '--dev', '--runtime-config', JSON.stringify({ downloadFolder: downloads }),
    '--dht-bootstrap', bootstrap.map((node) => `${node.host}:${node.port}`).join(',')])
  t.teardown(() => { run.child.kill('SIGKILL') })
  const socket = await run.listening(scaled(20000))
  return { run, socket }
}

// The key reaches a back end the way the desktop app hands it over; no command carries one.
async function unlock(backend, kek = crypto.randomBytes(32).toString('hex')) {
  const client = connectClient(backend.socket, { name: 'flow-command-line' })
  const answer = await client.call('identity:unlock', { kek })
  client.close()
  if (!answer.data?.ok) throw new Error(`unlock of ${backend.name}: ${answer.code}`)
}

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

test('the command finds a back end by its data folder, and says when there is none or it is locked', { skip: !present || elevated, timeout: scaled(90000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const empty = path.join(tmpDir('mirall-cli-none', t), 'profile')
  const none = await mirall(empty, ['status'])
  t.is(none.code, EXIT_NOT_RUNNING, 'a data folder nothing runs on')
  t.is(none.answer?.error?.code, 'NOT_RUNNING', 'said as an error object on standard output')
  t.ok(none.answer && 'actor' in none.answer && none.answer.actor === null, 'with no actor, since no back end assigned one')

  const a = await startBackend(t, 'solo', bootstrap)
  const locked = await mirall(a.dir, ['spaces', 'list'])
  t.is(locked.code, EXIT_LOCKED, 'a back end that waits for its key')
  t.is(locked.answer?.error?.code, 'LOCKED')
  t.is(locked.answer?.actor, LOCAL_ACTOR, 'a locked back end has greeted, and named the actor')

  await unlock(a)
  const greeted = await mirall(a.dir, ['status'])
  t.is(greeted.code, 0, greeted.said)
  t.is(greeted.answer?.actor, LOCAL_ACTOR, 'a command over the local socket acts as the local user')
  const status = greeted.answer?.result
  t.is(fs.realpathSync(status.dataDir), fs.realpathSync(a.dir), 'it answers for the folder it was pointed at')
  t.is(status.commandVersion, pkg.version, 'the command is this checkout\'s version')
  t.is(status.socket, a.socket, 'over the socket the back end listens on')

  t.is((await result(a.dir, 'profile', 'set-name', 'Solo')).name, 'Solo')
  t.is((await result(a.dir, 'profile', 'show')).name, 'Solo', 'a change is there for the next command')
  t.alike(await result(a.dir, 'spaces', 'list'), [], 'no spaces yet')
  const missing = await mirall(a.dir, ['spaces', 'show', 'No Such Space'])
  t.is(missing.code, EXIT_FAILED, 'a space that is not there fails the command')
  t.ok(missing.answer?.error?.message, 'with a message')

  await stopCleanly(a.run.child, a.socket)
  t.is((await mirall(a.dir, ['status'])).code, EXIT_NOT_RUNNING, 'and once the back end is stopped, nothing runs there')
})

test('two people set up a space, share a folder and download it, by command alone', { skip: !present || elevated, timeout: scaled(240000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const ana = await startBackend(t, 'ana', bootstrap)
  const ben = await startBackend(t, 'ben', bootstrap)
  await Promise.all([unlock(ana), unlock(ben)])
  await result(ana.dir, 'profile', 'set-name', 'Ana')
  await result(ben.dir, 'profile', 'set-name', 'Ben')

  const space = await result(ana.dir, 'spaces', 'create', 'Studio')
  t.is(space.name, 'Studio')
  const invite = await result(ana.dir, 'members', 'invite', 'Studio')
  const joined = await mirall(ben.dir, ['spaces', 'join', '--code-stdin'], { stdin: invite.code + '\n' })
  t.is(joined.code, 0, 'the invite is taken from standard input')
  t.is(joined.answer.result.id, space.id, 'and leads to the same space')

  await waitFor(async () => (await result(ana.dir, 'members', 'pending', 'Studio')).some((p) => p.name === 'Ben'), scaled(60000))
  t.is((await result(ana.dir, 'members', 'approve', 'Studio', 'Ben')).approved, true)
  await waitFor(async () => (await result(ben.dir, 'spaces', 'list')).some((s) => s.id === space.id && s.status === 'approved'), scaled(60000))
  t.pass('Ben is a member once Ana approved him')

  const source = path.join(tmpDir('mirall-cli-source', t), 'Footage')
  fs.mkdirSync(path.join(source, 'day1'), { recursive: true })
  const files = { 'notes.txt': Buffer.from('take 3 is the one\n'), 'day1/a.bin': crypto.randomBytes(3 << 20) }
  for (const [rel, bytes] of Object.entries(files)) fs.writeFileSync(path.join(source, rel), bytes)
  t.is((await result(ana.dir, 'share', 'folder', 'add', 'Studio', source)).name, 'Footage')
  await waitFor(async () => {
    const listed = await result(ana.dir, 'share', 'files', 'Studio', 'Footage')
    return listed.complete && listed.total === 2
  }, scaled(60000))

  await waitFor(async () => (await result(ben.dir, 'share', 'list', 'Studio')).folders.some((f) => f.name === 'Footage' && !f.mine), scaled(60000))
  let offered = null
  await waitFor(async () => {
    offered = (await mirall(ben.dir, ['share', 'files', 'Studio', 'Footage'])).answer?.result
    return offered?.complete && offered.total === 2
  }, scaled(60000))
  const started = await result(ben.dir, 'share', 'download', 'Studio', 'Footage', ...offered.files.map((f) => f.path))
  t.is(started.started, 2, 'both files start')
  t.is(started.failed, 0)

  let here = []
  await waitFor(async () => {
    here = (await result(ben.dir, 'share', 'files', 'Studio', 'Footage')).files
    return here.every((f) => ['downloaded', 'synced'].includes(f.status) && f.localPath)
  }, scaled(120000))
  for (const file of here) {
    t.ok(file.localPath.startsWith(ben.downloads), `${file.path} landed in the download folder`)
    t.is(sha256(file.localPath), sha256(path.join(source, file.path)), `${file.path} is byte for byte the shared file`)
  }

  t.is((await result(ana.dir, 'share', 'folder', 'indexing', 'Studio', 'Footage')).missing, 0)
  t.is((await result(ana.dir, 'share', 'folder', 'remove-missing', 'Studio', 'Footage', '--yes')).missingRemoved, true)
  t.is((await result(ana.dir, 'share', 'folder', 'remove', 'Studio', 'Footage', '--yes')).removed, true)
  await waitFor(async () => !(await result(ben.dir, 'share', 'list', 'Studio')).folders.some((f) => f.name === 'Footage'), scaled(60000))
  t.pass('Ben no longer lists a folder Ana took out')
})

test('REGRESSION (FIX-CLI-FOREIGN: a back end started elevated was "not running"): the command says it is not this user\'s', { skip: !present || !elevated, timeout: scaled(60000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const a = await startBackend(t, 'elevated', bootstrap)
  const refused = await mirall(a.dir, ['status'])
  t.is(refused.code, EXIT_REFUSED, 'not the exit code of a back end that is not there')
  t.is(refused.answer?.error?.code, 'REFUSED')
  t.ok(refused.answer?.error?.message.includes('not as you'), 'and it says whose it is not')
})

// REGRESSION (FIX-CLI-RESTORE-STAGED: a restore over an unused identity was said to be done, and
// `backup run` ended well with nothing backed up)
test('a backup made by command is restored on a new computer at its next start', { skip: !present || elevated, timeout: scaled(180000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const old = await startBackend(t, 'old', bootstrap)
  await unlock(old)
  await result(old.dir, 'profile', 'set-name', 'Ana')
  t.is((await mirall(old.dir, ['backup', 'run'])).code, EXIT_FAILED, 'with no backup set up, a run fails')

  const folder = tmpDir('mirall-cli-backup', t)
  const passphrase = 'correct horse battery staple\n'
  const setUp = await mirall(old.dir, ['backup', 'setup', folder, '--same-disk', '--passphrase-stdin'], { stdin: passphrase })
  t.is(setUp.code, 0, setUp.said)
  const ran = await mirall(old.dir, ['backup', 'run'])
  t.is(ran.code, 0, ran.said)
  await stopCleanly(old.run.child, old.socket)

  const fresh = await startBackend(t, 'fresh', bootstrap)
  const kek = crypto.randomBytes(32).toString('hex')
  await unlock(fresh, kek)
  const restore = await mirall(fresh.dir, ['backup', 'restore', folder, '--old-computer-gone', '--passphrase-stdin'], { stdin: passphrase })
  t.is(restore.code, 0, restore.said)
  t.is(restore.answer?.result?.restored, false, 'not in place yet')
  t.is(restore.answer?.restartRequired, true, 'and it says what is owed')
  t.not((await result(fresh.dir, 'profile', 'show')).name, 'Ana')

  await stopCleanly(fresh.run.child, fresh.socket)
  const again = { ...fresh, ...await serve(t, fresh.dir, fresh.downloads, bootstrap) }
  await unlock(again, kek)
  t.is((await result(again.dir, 'profile', 'show')).name, 'Ana', 'the next start is on the restored data')
  await stopCleanly(again.run.child, again.socket)
})
