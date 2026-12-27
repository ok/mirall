import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { waitFor } from './assert.mjs'

// The process holding the profile's lock: the worker. A worker that is replaced is a different pid,
// so a scenario that says "nothing restarted" compares this before and after.
export function workerPid(store) {
  const out = execFileSync('lsof', ['-t', path.join(store, 'run', 'daemon.lock')], { encoding: 'utf8' }).trim()
  return Number(out.split('\n')[0])
}

// kek.enc sits beside the store the app was given with --storage; found rather than assumed. lstat,
// because Electron leaves Singleton* symlinks in the profile that dangle once it has quit.
export function findKek(dir, depth = 3) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name)
    if (name === 'kek.enc') return p
    if (depth > 0 && lstatSync(p).isDirectory()) {
      const hit = findKek(p, depth - 1)
      if (hit) return hit
    }
  }
  return null
}

// Mint an invite from INSIDE a space. The modal now configures the link first (auto-approve off by
// default, default expiry) and reveals it only after "Create invite link"; we then copy the
// `mirall://join/<code>` app link and strip the prefix to the bare code. Caller must already be in
// the space view.
export async function copyInvite(A) {
  await A.openInviteModal()
  await A.click({ role: 'button', name: 'Create invite link' })
  await A.waitText('Invite Link Ready', 8000)
  const raw = await A.copyFrom({ role: 'button', name: 'Copy' })
  await A.click({ role: 'button', name: 'Done' })
  return raw.replace(/^mirall:\/\/join\//, '')
}

// Create a space on A and return a bare invite code minted from the in-space Invite modal.
export async function createSpaceWithInvite(A, { name = 'Aurora' } = {}) {
  await A.click({ role: 'button', name: 'Create Space' })
  await A.waitText('Create a New Space')
  await A.type({ role: 'textfield' }, name)
  await A.click({ role: 'button', name: 'Initialize Space' })
  await A.waitText('Space Created')
  await A.click({ role: 'button', name: 'Done' })
  await A.waitText(name)
  return copyInvite(A)
}

// Join a space by code and stop at the pending "Waiting to be let in" state (membership approval is
// on, so a plain join leaves the joiner pending until a member approves).
export async function joinPending(B, code) {
  await B.click({ role: 'button', name: 'Join Space' })
  await B.waitText('Join a Space')
  await B.type({ role: 'textfield', name: 'Invite Code' }, code)
  await B.click({ role: 'button', name: 'Join Space', last: true })
  await B.waitText('Waiting to be let in', 30000)
}

// Create a space on A, join it on B, and admit B so it is a full member (membership approval is on,
// so a plain join leaves B pending — the owner approves it here). Returns the invite code; leaves
// both instances inside the space-view of the new space. (The approval-flow scenarios s54–s59
// deliberately drive the pending path themselves.)
export async function connectInSpace(A, B, { name = 'Aurora' } = {}) {
  const code = await createSpaceWithInvite(A, { name })
  await joinPending(B, code)

  // Approve B so it becomes a full member (B.name is its display name).
  await A.focus()
  await A.waitText('wants to join', 30000)
  await A.click({ role: 'button', name: `Approve ${B.name}` })
  await B.waitText('Drop to Share', 30000)
  return code
}

// Open the approval dialog for `count` pending joiners from the space's banner. The button is matched by
// its full name: each request's toast has a Review button too, and that one opens no dialog.
export async function openJoinRequests(A, count) {
  const review = { role: 'button', name: `Review ${count} requests` }
  await waitFor(() => A.has(review), 30000, `${count} requests to reach the banner`)
  await A.click(review)
  await A.waitText('Requests to Join', 10000)
}

// Through the setup dialog, once it is open: a folder on this computer's disk (so the same-disk
// warning is confirmed), then the passphrase twice. Setup ends in a toast.
export async function setUpBackup(A, folder, passphrase) {
  await A.waitText('Step 1 of 2', 8000)
  await A.nativeChoosePath(folder, { trigger: () => A.click({ role: 'button', name: 'Browse… (backup folder)' }) })
  await A.waitText('Same disk as this computer', 8000)
  await A.click({ role: 'button', name: 'Use it anyway' })
  await A.waitText('Step 2 of 2', 8000)
  await A.setRaw({ role: 'textfield', name: 'Choose a passphrase' }, passphrase)
  await A.setRaw({ role: 'textfield', name: 'Confirm passphrase' }, passphrase)
  const turnOn = { role: 'button', name: 'Turn on backup' }
  await waitFor(async () => !(await A.isDisabled(turnOn)), 8000, 'Turn on backup available')
  await A.click(turnOn)
  await A.waitText('Backup is on', 120000)
}

// Setup closes once the passphrase is checked and the first backup runs on behind it. A scenario
// that quits the app and restores from the folder waits here first: a folder with a key and no
// finished backup lists nothing to restore.
export async function firstBackupDone(A) {
  await A.gotoSettings('Backup')
  await A.waitText("You're protected", 120000)
}

// A download that outlasts the steps taken while it runs, however fast the machine: before its launch the
// instance is capped to 4 MB/s, so SLOW_FILE_BYTES takes about twelve seconds.
export const SLOW_FILE_BYTES = 48 * 1024 * 1024

export function capDownloads(instance) {
  mkdirSync(instance.store, { recursive: true })
  writeFileSync(path.join(instance.store, 'settings.json'), JSON.stringify({ network: { downloadKBps: 4096 } }))
}
