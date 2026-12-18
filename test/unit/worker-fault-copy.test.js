import test from 'brittle'
import fs from 'node:fs'
import { workerFaultCopy } from '../../src/renderer/model/worker-fault-copy.js'

const en = JSON.parse(fs.readFileSync(new URL('../../src/renderer/locales/en/common.json', import.meta.url), 'utf8'))
const text = (key) => key.split('.').reduce((node, part) => node[part], en)

test('with the login service on, the advice names the command that stops sharing instead of a plain quit', (t) => {
  for (const kind of ['protocol', 'budget']) {
    t.ok(text(workerFaultCopy(kind, false).body).includes('Quit Mirall completely'), kind + ': off')
    const on = text(workerFaultCopy(kind, true).body)
    t.ok(on.includes(en.tray.stopSharingQuit), kind + ': on names the command as the menu labels it')
    t.absent(on.includes('Quit Mirall completely'), kind + ': and no longer advises the quit that leaves the back end running')
  }
  t.is(workerFaultCopy('already-running', true).body, workerFaultCopy('already-running', false).body, 'which no quit fixes')
})
