import test from 'brittle'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'
import { loadConfig } from '../helpers/forge-config.js'

// Windows shows the publisher's display name on the installer, in Settings → Apps and in the exe's
// file properties; that name is free to change. Identity Name and Publisher are not: together they
// form the package family name (Mirall.Mirall_5mzs17dyxby3c). Change either and Windows installs
// the next build beside the old one, with separate app data that holds the user's identity.
// Publisher must also match the signing certificate's subject exactly, or signing fails.

const PUBLISHER = 'Zsapping Software'
const IDENTITY_NAME = 'Mirall.Mirall'
const IDENTITY_PUBLISHER = 'CN=Oliver Kohl, O=Oliver Kohl, L=Berlin, S=Berlin, C=DE'

const here = path.dirname(fileURLToPath(import.meta.url))
const manifest = readFileSync(path.join(here, '..', '..', 'resources', 'win32', 'AppxManifest.xml'), 'utf8')

test('the MSIX names Zsapping Software as publisher and keeps its package identity', (t) => {
  t.is(manifest.match(/<PublisherDisplayName>([^<]*)<\/PublisherDisplayName>/)?.[1], PUBLISHER)

  const identity = manifest.match(/<Identity\b[^>]*>/)?.[0] ?? ''
  const fixed = 'is fixed: Identity Name and Publisher form the package family name, and a change installs a separate app'
  t.is(identity.match(/\bName="([^"]*)"/)?.[1], IDENTITY_NAME, `Identity Name ${fixed}`)
  t.is(identity.match(/\bPublisher="([^"]*)"/)?.[1], IDENTITY_PUBLISHER, `Identity Publisher ${fixed} (and must match the signing certificate)`)
})

test('the Windows exe names Zsapping Software as company and copyright holder', (t) => {
  const { packagerConfig } = loadConfig()
  t.is(packagerConfig.win32metadata?.CompanyName, PUBLISHER, 'set, so packager does not take CompanyName from package.json#author')
  t.is(packagerConfig.appCopyright, `© ${new Date().getFullYear()} ${PUBLISHER}`)
})
