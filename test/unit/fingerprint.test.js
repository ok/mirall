import test from 'brittle'
import { compareFingerprint, groupFingerprint } from '../../src/renderer/model/fingerprint.js'

const SHA = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'

test('a fingerprint reads in groups of four', (t) => {
  t.is(groupFingerprint(SHA), 'ba78 16bf 8f01 cfea 4141 40de 5dae 2223 b003 61a3 9617 7a9c b410 ff61 f200 15ad')
})

test('a pasted fingerprint matches regardless of spaces and case', (t) => {
  t.is(compareFingerprint(groupFingerprint(SHA).toUpperCase(), SHA), 'match')
  t.is(compareFingerprint(`  ${SHA}\n`, SHA), 'match')
})

test('a different, malformed or empty paste is told apart', (t) => {
  t.is(compareFingerprint('0'.repeat(64), SHA), 'mismatch')
  t.is(compareFingerprint(SHA.slice(0, 63), SHA), 'invalid', 'one character short')
  t.is(compareFingerprint('z'.repeat(64), SHA), 'invalid', 'not hex')
  t.is(compareFingerprint('   ', SHA), 'empty')
})
