import test from 'brittle'

// Holds the thread, so brittle's own timeout cannot fire. It ends by itself after a minute: a
// runner that fails to kill it leaves nothing behind.
test('never yields', (t) => {
  const end = Date.now() + 60_000
  while (Date.now() < end) {}
  t.pass()
})
