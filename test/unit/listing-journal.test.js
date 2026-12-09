import test from 'brittle'
import { createListingJournal } from '../../src/shared/shares/listing-journal.js'

const read = (changes) => changes && { paths: [...changes.paths], relisted: [...changes.relisted] }

test('listing journal: a reader gets what changed since its token, each file and folder once', (t) => {
  const journal = createListingJournal({ id: 'j1' })
  const start = journal.token()
  journal.touch('a/x')
  journal.touch('a/x')
  journal.relist('a')
  const mid = journal.token()
  journal.touch('b')
  t.alike(read(journal.since(start)), { paths: ['a/x', 'b'], relisted: ['a'] })
  t.alike(read(journal.since(mid)), { paths: ['b'], relisted: [] })
  t.alike(read(journal.since(journal.token())), { paths: [], relisted: [] }, 'nothing since the newest token')
})

test('listing journal: a token it cannot answer from reads as unknown', (t) => {
  const journal = createListingJournal({ id: 'j1', limit: 3 })
  const start = journal.token()
  t.is(journal.since(''), null, 'no token')
  t.is(journal.since('j2.0'), null, 'another journal\'s')
  t.is(journal.since('j1.7'), null, 'one from ahead of it')
  t.is(journal.since('j1.x'), null)
  for (const name of ['a', 'b', 'c']) journal.touch(name)
  t.alike(read(journal.since(start)).paths, ['a', 'b', 'c'], 'within its reach')
  journal.touch('d')
  t.is(journal.since(start), null, 'a reader further behind than it reaches')
  t.alike(read(journal.since('j1.1')).paths, ['b', 'c', 'd'])
})

test('listing journal: nobody follows across a change it could not name', (t) => {
  const journal = createListingJournal({ id: 'j1' })
  const before = journal.token()
  journal.touch('a')
  journal.forget()
  const after = journal.token()
  journal.touch('b')
  t.is(journal.since(before), null)
  t.alike(read(journal.since(after)).paths, ['b'])
})
