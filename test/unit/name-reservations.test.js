import test from 'brittle'
import { createNameReservations } from '../../src/shared/folders/name-reservations.js'

const PAIRS = [
  ['Report.txt', 'report.TXT', 'case'],
  ['caf\u00e9.txt', 'cafe\u0301.txt', 'accent encoding'],
  ['stra\u00dfe.txt', 'STRASSE.txt', 'a letter whose capital is two letters'],
  ['name', 'name.', 'a trailing dot'],
  ['a.txt', 'a.txt.mirall.part', 'the partial of the same file'],
  ['a', 'a/b.txt', 'a file and a folder of one name'],
]

for (const [one, other, what] of PAIRS) {
  test(`one spot on disk: ${what}`, (t) => {
    const names = createNameReservations()
    const release = names.reserve('m', one)
    t.ok(names.taken('m', other))
    t.ok(names.blocking('m', other))
    t.absent(names.taken('m2', other), 'another mount is not held up')
    release()
    t.absent(names.taken('m', other))
    names.reserve('m', other)
    t.ok(names.taken('m', one), 'whichever came first')
  })
}

test('two files of one folder do not wait for each other', (t) => {
  const names = createNameReservations()
  names.reserve('m', 'd/a.txt')
  t.absent(names.blocking('m', 'd/b.txt'))
  t.absent(names.taken('m', 'd/b.txt'))
})

test('a folder spelled two ways waits, since the first file decides its spelling', (t) => {
  const names = createNameReservations()
  names.reserve('m', 'Photos/a.txt')
  t.absent(names.taken('m', 'photos/b.txt'), 'the names are free')
  t.ok(names.blocking('m', 'photos/b.txt'))
})

test('a waiter goes on when the name is released or its mount is dropped', async (t) => {
  const names = createNameReservations()
  const release = names.reserve('m', 'a')
  const first = names.blocking('m', 'A')
  release()
  await first
  names.reserve('m', 'a')
  const second = names.blocking('m', 'A')
  names.drop('m')
  await second
  t.absent(names.taken('m', 'a'))
})
