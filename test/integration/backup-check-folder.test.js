import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { tmpDir } from '../helpers/bare-tmp.js'
import { checkBackupFolder } from '../../src/shared/storage/backup/folder-check.js'
import { BACKUP_HEADER } from '../../src/shared/contract/backup-folder.js'

test('a folder offered for a backup says whether it shares the data disk and holds other files', async (t) => {
  const dataDir = tmpDir('mirall-test-backup-data')
  const empty = tmpDir('mirall-test-backup-empty')
  const cluttered = tmpDir('mirall-test-backup-cluttered')
  const existing = tmpDir('mirall-test-backup-existing')
  fs.writeFileSync(path.join(cluttered, 'notes.txt'), 'x')
  fs.writeFileSync(path.join(existing, BACKUP_HEADER), '{}')
  fs.writeFileSync(path.join(empty, '.DS_Store'), '')

  t.alike(await checkBackupFolder(empty, dataDir), { folder: empty, sameDisk: true, otherFiles: false })
  t.is((await checkBackupFolder(cluttered, dataDir)).otherFiles, true)
  t.is((await checkBackupFolder(existing, dataDir)).otherFiles, false, 'a folder that holds a backup already')
  t.is((await checkBackupFolder(empty, path.join(dataDir, 'gone'))).sameDisk, false, 'an unreadable data folder is no match')
})

test('a path that is not an existing folder is no backup folder', async (t) => {
  const dir = tmpDir('mirall-test-backup-nofolder')
  const file = path.join(dir, 'file.txt')
  fs.writeFileSync(file, 'x')

  for (const folder of [path.join(dir, 'missing'), file, 'relative/folder', '']) {
    t.is(await checkBackupFolder(folder, dir), null, folder)
  }
})
