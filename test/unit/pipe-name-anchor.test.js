import test from 'brittle'
import net from 'net'
import crypto from 'crypto'

// The two facts about a Windows pipe's name that the owner check rests on (src/main/pipe-owner.js).
// They are the system's, not ours, so they are run on the system: a release of Windows or of the
// runtime that changed either would make the check prove less than it says.

const WINDOWS = process.platform === 'win32'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const name = () => '\\\\.\\pipe\\mirall-test-' + crypto.randomBytes(16).toString('hex')

// Whether `pipeName` can be made a new pipe now.
const binds = (pipeName) => new Promise((resolve) => {
  const server = net.createServer()
  server.once('error', () => resolve(false))
  server.listen(pipeName, () => server.close(() => resolve(true)))
})

async function served(t, pipeName) {
  const ends = []
  const server = net.createServer((sock) => { ends.push(sock); sock.on('error', () => {}) })
  await new Promise((resolve) => server.listen(pipeName, resolve))
  // Half-open, so the client keeps its handle when the server's end closes.
  const client = net.connect({ path: pipeName, allowHalfOpen: true })
  client.on('error', () => {})
  await new Promise((resolve) => client.once('connect', resolve))
  await sleep(100)
  t.teardown(() => { client.destroy(); for (const sock of ends) sock.destroy(); server.close() })
  return { server, ends, client }
}

test('a client’s open connection does not keep a pipe’s name: once the server holds nothing, the name can be taken', { skip: !WINDOWS }, async (t) => {
  const pipeName = name()
  const { server, ends, client } = await served(t, pipeName)
  t.absent(await binds(pipeName), 'control: taken while it is served')
  server.close()
  for (const sock of ends) sock.destroy()
  await sleep(300)
  t.absent(client.destroyed, 'the client still holds its connection')
  t.ok(await binds(pipeName), 'and the name is free all the same')
})

test('the server’s end of one connection keeps the name, with the listener closed', { skip: !WINDOWS }, async (t) => {
  const pipeName = name()
  const { server, ends } = await served(t, pipeName)
  server.close()
  await sleep(300)
  t.absent(await binds(pipeName), 'the name cannot be taken while the server’s end is open')
  for (const sock of ends) sock.destroy()
  await sleep(300)
  t.ok(await binds(pipeName), 'and can once it is closed')
})
