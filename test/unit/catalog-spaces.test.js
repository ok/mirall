import test from 'brittle'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { noteCatalogCore, noteCatalogKey, spacesOfCore, forgetSpaceCatalogs, resetCatalogSpaces } from '../../src/shared/shares/catalog-spaces.js'

const hex = (buf) => b4a.toString(buf, 'hex')
const newKey = () => hex(crypto.keyPair().publicKey)
const dkOf = (keyHex) => hex(crypto.discoveryKey(b4a.from(keyHex, 'hex')))

test('a catalog noted by key is found by its discovery key, never by the key itself', (t) => {
  t.teardown(resetCatalogSpaces)
  const key = newKey()
  noteCatalogKey('space-a', key)

  t.alike(spacesOfCore(dkOf(key)), ['space-a'], 'the discovery key names the space')
  t.alike(spacesOfCore(key), [], 'the key is not what replication asks by')
})

test('a core no space names belongs to none', (t) => {
  t.teardown(resetCatalogSpaces)
  noteCatalogKey('space-a', newKey())
  t.alike(spacesOfCore(dkOf(newKey())), [], 'an unknown core has no spaces')
})

test('every claim on one core is kept, once each', (t) => {
  t.teardown(resetCatalogSpaces)
  const key = newKey()
  noteCatalogKey('space-a', key)
  noteCatalogKey('space-b', key)
  noteCatalogCore('space-a', dkOf(key))

  t.alike(spacesOfCore(dkOf(key)).sort(), ['space-a', 'space-b'], 'both spaces name it and neither twice')
})

test('a malformed key, a malformed discovery key and a missing space note nothing', (t) => {
  t.teardown(resetCatalogSpaces)
  const key = newKey()
  for (const bad of [null, undefined, '', 'not-a-key', key.slice(2), key.toUpperCase(), 42]) noteCatalogKey('space-a', bad)
  noteCatalogCore('space-a', 'not-a-discovery-key')
  noteCatalogCore('', dkOf(key))
  noteCatalogKey(null, key)

  t.alike(spacesOfCore(dkOf(key)), [], 'the well-formed core was never named')
  t.alike(spacesOfCore(dkOf(key.slice(2) + 'ab')), [])
  t.alike(spacesOfCore('not-a-discovery-key'), [])
})

test('forgetting a space drops its claims and leaves every other space\'s', (t) => {
  t.teardown(resetCatalogSpaces)
  const [own, shared, other] = [newKey(), newKey(), newKey()]
  noteCatalogKey('space-a', own)
  noteCatalogKey('space-a', shared)
  noteCatalogKey('space-b', shared)
  noteCatalogKey('space-b', other)

  forgetSpaceCatalogs('space-a')
  t.alike(spacesOfCore(dkOf(own)), [], 'a core only the forgotten space named is unknown again')
  t.alike(spacesOfCore(dkOf(shared)), ['space-b'], 'a core two spaces named keeps the other')
  t.alike(spacesOfCore(dkOf(other)), ['space-b'], 'and an unrelated core is untouched')

  forgetSpaceCatalogs('space-a')
  t.alike(spacesOfCore(dkOf(shared)), ['space-b'], 'forgetting twice changes nothing')
})

test('a reset forgets every space', (t) => {
  const key = newKey()
  noteCatalogKey('space-a', key)
  resetCatalogSpaces()
  t.alike(spacesOfCore(dkOf(key)), [])
})
