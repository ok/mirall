import test from 'brittle'
import Protomux from 'protomux'
import crypto from 'hypercore-crypto'
import { Duplex } from 'streamx'
import { tmpStore, tmpDir, fs, path } from './overlay-engine-helpers.js'
import { makeOverlay } from '../helpers/overlay-engine.js'
import { scaled } from '../helpers/bare-timing.js'
import { link, overlay } from './overlay-link-helpers.js'

function makeDuplex() {
  let aWrite, bWrite
  const a = new Duplex({ write(d, cb) { bWrite(d); cb() }, read() {} })
  const b = new Duplex({ write(d, cb) { aWrite(d); cb() }, read() {} })
  aWrite = (d) => a.push(d)
  bWrite = (d) => b.push(d)
  return [a, b]
}
const settle = (ms = 800) => new Promise((r) => setTimeout(r, scaled(ms)))

// REGRESSION (FIX: multi-second stall before a large overlay download starts):
// the owner re-chunked the whole file on every serve because the serve key
// ('content:<hash>') differed from the publish key ('/mir/<hash>'), so the
// publish-time chunk-map cache always missed. For a multi-GB file that is a
// full-file read of latency BEFORE the first byte ships. The chunk map is
// content-addressed, so publish and serve must share it — a publish-then-serve
// must NOT re-chunk.
test('owner reuses the publish-time chunk map at serve (no re-chunk)', async (t) => {
  const pub = makeOverlay(tmpStore('cm-pub'), { namespace: 'mirall-overlay' })
  await pub.ready()
  t.teardown(async () => { try { await pub.close() } catch {} })

  const content = crypto.randomBytes(2 * 1024 * 1024) // 2MB → >1MB, so a chunk map persists
  const oid = crypto.data(content).toString('hex')
  const src = path.join(tmpDir('cm-src'), 'big.bin')
  fs.writeFileSync(src, content)

  // Publish — chunks the file exactly once.
  await pub.prepareForServe(src)
  await pub.registerFile(src, { contentHash: oid, size: content.length })
  t.ok(await pub.index.getChunkMapByHash(oid), 'publish populated the content-addressed chunk map')

  // Spy AFTER publish: from here, any prepareFile call is a serve-time re-chunk.
  let reChunks = 0
  const realPrepare = pub.transfer.prepareFile.bind(pub.transfer)
  pub.transfer.prepareFile = (...a) => { reChunks++; return realPrepare(...a) }

  const con = makeOverlay(tmpStore('cm-con'), { namespace: 'mirall-overlay' })
  await con.ready()
  t.teardown(async () => { try { await con.close() } catch {} })
  const [pa, pb] = makeDuplex()
  pub.attachProtocol(Protomux.from(pa))
  con.attachProtocol(Protomux.from(pb))
  await settle()

  const got = await con.fetchFile(oid, { destPath: path.join(tmpDir('cm-con-d'), 'big.bin'), timeout: 8000 })
  t.ok(got, 'consumer fetched the file')
  t.is(Buffer.compare(fs.readFileSync(got.destPath), content), 0, 'bytes match')
  t.is(reChunks, 0, 'owner did NOT re-chunk at serve — the publish-time map was reused')
})

test('REGRESSION (FIX-3): registerFile returns null (no throw) when the source is gone', async (t) => {
  const ov = makeOverlay(tmpStore('rf-gone'), { namespace: 'mirall-overlay' })
  await ov.ready()
  t.teardown(async () => { try { await ov.close() } catch {} })

  // Source moved out between prepare and register (narrow TOCTOU). Pre-fix this throws
  // ENOENT out of makeServable; post-fix it bails with null.
  const res = await ov.registerFile(path.join(tmpDir('rf-gone-src'), 'nope.bin'), {
    contentHash: 'deadbeef', size: 123,
  })
  t.is(res, null, 'missing source → null, not a thrown ENOENT')
})

const mapBytes = (chunks) => chunks.reduce((sum, c) => sum + c.length, 0)

// A holder that registered `held` under the hash of `original`, linked to a peer that asks for it.
async function staleHolder(t, { original, held }) {
  const holder = await overlay(t, 'cm-stale-holder')
  const asker = await overlay(t, 'cm-stale-asker')
  const oid = crypto.data(original).toString('hex')
  const src = path.join(tmpDir('cm-stale-src'), 'report.bin')
  fs.writeFileSync(src, held)
  await holder.registerFile(src, { contentHash: oid, size: original.length })
  link(holder, asker)
  await settle(100)
  const ask = () => asker.fetchFile(oid, { destPath: path.join(tmpDir('cm-stale-dest'), 'report.bin'), size: original.length, timeout: 1500 }).catch(() => null)
  return { holder, src, oid, ask }
}

test('REGRESSION (an edited file poisoned its old hash): bytes that do not match the hash leave no chunk map behind', async (t) => {
  const original = crypto.randomBytes(200000)
  const { holder, src, oid, ask } = await staleHolder(t, { original, held: crypto.randomBytes(201000) })
  t.absent(await ask(), 'the edited file is not served as the old one')
  t.absent(await holder.index.getChunkMapByHash(oid), 'and nothing is stored under the old hash')

  fs.writeFileSync(src, original)
  const got = await ask()
  t.ok(got, 'once the right bytes are there the hash is served')
  t.is(got && Buffer.compare(fs.readFileSync(got.destPath), original), 0)
})

test('REGRESSION (an edited file poisoned its old hash): a wrong map stored earlier is replaced', async (t) => {
  const original = crypto.randomBytes(200000)
  const { holder, oid, ask } = await staleHolder(t, { original, held: original })
  const other = path.join(tmpDir('cm-stale-other'), 'x.bin')
  fs.writeFileSync(other, crypto.randomBytes(201000))
  await holder.index.putChunkMapByHash(oid, (await holder.transfer.prepareFile(other)).chunks)

  t.ok(await ask(), 'the file is served in spite of it')
  t.is(mapBytes(await holder.index.getChunkMapByHash(oid)), original.length, 'and the stored map now describes the file')
})
