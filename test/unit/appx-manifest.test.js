import test from 'brittle'
import fs from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { MSIX_BACKEND_ALIAS } = require('../../src/main/backend-service.js')
const { bundledCommandLine } = require('../../src/shared/core/command-line-path.js')

// The MSIX manifest is the only way a program outside the package may start the bundled back end
// (S-22), and the only firewall rules an update does not ask for again (S-23).

const xml = fs.readFileSync(new URL('../../resources/win32/AppxManifest.xml', import.meta.url), 'utf8')
const APP_EXE = 'app\\Mirall.exe'
const BARE_EXE = 'app\\resources\\app.asar.unpacked\\node_modules\\bare-sidecar\\prebuilds\\win32-x64\\bare.exe'
const applications = [...xml.matchAll(/<Application\s[\s\S]*?<\/Application>/g)].map((m) => m[0])

test('the app is the first Executable, which the MSIX maker takes as the app\'s name', (t) => {
  t.is(xml.match(/Executable="(.*?)"/)[1], APP_EXE)
})

test('the back end is a hidden application with a fixed execution alias', (t) => {
  const backend = applications.find((a) => a.includes(`Executable="${BARE_EXE}"`))
  t.ok(backend, 'bare.exe is declared where the packaged tree keeps it')
  t.ok(/EntryPoint="Windows\.FullTrustApplication"/.test(backend), 'full trust, like the app')
  t.ok(/AppListEntry="none"/.test(backend), 'no Start menu entry')
  const alias = backend.match(/<uap3:Extension Category="windows\.appExecutionAlias"[^>]*>[\s\S]*?<\/uap3:Extension>/)
  t.ok(alias, 'an execution alias')
  t.ok(alias[0].includes(`Executable="${BARE_EXE}"`), 'the alias starts bare.exe')
  t.ok(alias[0].includes(`<desktop:ExecutionAlias Alias="${MSIX_BACKEND_ALIAS}"`), 'under the name the service runs')
})

test('the command line is a hidden application of its own, under the alias mirall.exe, where the build places it', (t) => {
  const placed = bundledCommandLine({ resourcesPath: 'app\\resources', platform: 'win32' })
  t.is(placed, 'app\\resources\\cli\\mirall.exe')
  const command = applications.find((a) => a.includes(`Executable="${placed}"`))
  t.ok(command, 'declared where the packaged tree keeps it')
  t.absent(command.includes(BARE_EXE), 'not a second alias on the back end\'s application')
  t.ok(/AppListEntry="none"/.test(command), 'no Start menu entry')
  const alias = command.match(/<uap3:Extension Category="windows\.appExecutionAlias"[^>]*>[\s\S]*?<\/uap3:Extension>/)
  t.ok(alias[0].includes(`Executable="${placed}"`), 'the alias starts the command')
  t.ok(alias[0].includes('<desktop:ExecutionAlias Alias="mirall.exe"'))
  t.absent(/Subsystem=/i.test(command), 'a console program: it writes to the shell that called it')
})

test('the firewall rules are declared for both programs, incoming on private networks only', (t) => {
  const blocks = [...xml.matchAll(/<desktop2:Extension Category="windows\.firewallRules">([\s\S]*?)<\/desktop2:Extension>/g)]
  t.ok(blocks.length > 0, 'declared, so an update does not ask again')
  for (const [, body] of blocks) {
    t.is(body.match(/<desktop2:FirewallRules /g).length, 1, 'one FirewallRules per Extension, as the schema allows')
  }
  const rules = blocks.flatMap(([, body]) => [...body.matchAll(/<desktop2:FirewallRules Executable="(.*?)">([\s\S]*?)<\/desktop2:FirewallRules>/g)])
  t.alike(rules.map((r) => r[1]).sort(), [APP_EXE, BARE_EXE].sort())
  for (const [, exe, body] of rules) {
    const each = [...body.matchAll(/<desktop2:Rule ([^>]*)\/>/g)].map((r) => r[1])
    t.ok(each.length > 0, `${exe} has rules`)
    for (const r of each) {
      t.ok(r.includes('Direction="in"'), 'incoming')
      t.ok(r.includes('Profile="private"'), 'private networks only')
    }
    t.alike(each.map((r) => r.match(/IPProtocol="(\w+)"/)[1]).sort(), ['TCP', 'UDP'], `${exe}: TCP and UDP`)
  }
})
