import test from 'brittle'
import { readFileSync, readdirSync } from 'fs'
import { leftOutOfSubject, leftOutSplit } from '../../src/renderer/model/left-out.js'
import { metaParts } from '../../src/renderer/model/audit-row.js'

test('the split names only the reasons that have a number, in a fixed order, and adds them up', (t) => {
  const { total, reasons } = leftOutSplit({ links: 3, special: 0, unreadable: 1, names: 2 })
  t.is(total, 6)
  t.alike(reasons, [{ key: 'leftOut.links', count: 3 }, { key: 'leftOut.unreadable', count: 1 }, { key: 'leftOut.names', count: 2 }])
})

test('nothing left out, a mirror\'s null and a malformed number all read as zero', (t) => {
  t.alike(leftOutSplit({ links: 0, special: 0, unreadable: 0, names: 0 }), { total: 0, reasons: [] })
  t.alike(leftOutSplit(null), { total: 0, reasons: [] })
  t.alike(leftOutSplit({ links: -2, special: NaN, unreadable: '4' }), { total: 0, reasons: [] })
})

test('the Activity Log entry for a shared folder says the same number and split', (t) => {
  const subject = { fileCount: 1204, leftOut: 6, leftOutLinks: 3, leftOutSpecial: 1, leftOutUnreadable: 1, leftOutNames: 1 }
  t.is(leftOutSplit(leftOutOfSubject(subject)).total, subject.leftOut, 'the stored total is the sum of the stored reasons')
  const parts = metaParts({ kind: 'share.mounted', ts: 0, subject })
  const keys = parts.map((p) => p.key).filter(Boolean)
  const at = keys.indexOf('activityLog.metaLeftOut')
  t.is(keys[at - 1], 'activityLog.metaFiles', 'the left-out number follows the file count')
  t.alike(keys.slice(at + 1, at + 5), ['leftOut.links', 'leftOut.special', 'leftOut.unreadable', 'leftOut.names'])
  t.is(parts.find((p) => p.key === 'leftOut.links').values.count, 3)
})

test('an entry for a folder shared whole says nothing about left-out entries', (t) => {
  const parts = metaParts({ kind: 'share.mounted', ts: 0, subject: { fileCount: 3 } })
  t.absent(parts.some((p) => p.key === 'activityLog.metaLeftOut'))
})

test('every language has each left-out string, singular and plural', (t) => {
  const dir = new URL('../../src/renderer/locales/', import.meta.url)
  for (const lang of readdirSync(dir)) {
    const strings = JSON.parse(readFileSync(new URL(lang + '/common.json', dir), 'utf8'))
    for (const reason of ['links', 'special', 'unreadable', 'names']) {
      t.ok(strings.leftOut?.[reason + '_one'] && strings.leftOut?.[reason + '_other'], lang + ': ' + reason)
    }
    t.ok(strings.scanPreview.leftOut_one && strings.scanPreview.leftOut_other && strings.scanPreview.leftOutDetail.includes('{{split}}'), lang + ': preview')
    t.ok(strings.activityLog.metaLeftOut.includes('{{formatted}}'), lang + ': activity log')
  }
})
