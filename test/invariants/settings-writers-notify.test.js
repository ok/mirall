import test from 'brittle'
import { readFileSync, readdirSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'
import { emitSites } from '../helpers/emit-sites.js'

// settings.json changes only inside the back end, one setting at a time, and every connected client
// is then told to read again: a window must show a change another client made. Each module that
// writes the settings is listed with the event its readers listen to, or with the reason it tells
// nobody. A new writer fails here until it is listed.
const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..', '..')

const WRITERS = {
  'src/worker/ipc/settings.js': { emits: 'event:reconcile' },
  'src/worker/ipc/network.js': { emits: 'event:reconcile' },
  'src/worker/ipc/backup-restore.js': { emits: 'event:reconcile' },
  // The backup folder is shown by the backup status, which listens to the storage event.
  'src/worker/backup-service.js': { emits: 'event:storage-updated' },
  'src/shared/transfer/download-folder-choice.js': { silent: 'the recent download folders are this device\'s bookkeeping; the request that used a folder notifies' },
}
const STORE = 'src/shared/core/settings-store.js'

function sourceFiles(dir) {
  return readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = path.posix.join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(rel)
    return /\.(js|ts|tsx)$/.test(entry.name) ? [rel] : []
  })
}

const read = (rel) => readFileSync(path.join(root, rel), 'utf8')

test('every module that writes the settings is listed, and tells the clients', (t) => {
  const writers = sourceFiles('src').filter((rel) => rel !== STORE && /\bupdateSettings\(/.test(read(rel)))
  t.alike(writers.sort(), Object.keys(WRITERS).sort(), 'the writers are the listed ones')
  for (const [rel, rule] of Object.entries(WRITERS)) {
    if (rule.silent) continue
    t.ok(emitSites(read(rel), path.join(root, rel)).has(rule.emits), `${rel} emits ${rule.emits}`)
  }
})

test('the settings file has one writer and no whole-settings request', (t) => {
  const named = sourceFiles('src').filter((rel) => rel !== STORE && /\bSETTINGS_FILE\b/.test(read(rel)))
  t.alike(named.sort(), ['src/main/config-store.js', 'src/shared/contract/settings-file.js'], 'only the store writes it; main only checks that it exists')
  const requests = read('src/shared/contract/requests.js')
  t.absent(/'settings:(set|put|replace|import)'/.test(requests), 'a change names the setting it changes')
})
