import test from 'brittle'
import { createSnowField, ledgeTopAt, LEDGE_MAX, DRIFT_MAX } from '../../src/renderer/model/snow-field.js'

// A fixed sequence, so a run is the same every time.
function seeded(seed = 7) {
  let s = seed
  return () => { s = (s * 16807) % 2147483647; return s / 2147483647 }
}
const CARD = { left: 100, top: 200, width: 300, height: 120, radius: 12 }
const CHIP = { left: 150, top: 240, width: 80, height: 22, radius: 11 }

function snowedIn(seconds = 240) {
  const field = createSnowField({ random: seeded() })
  field.resize(800, 600)
  field.setLedges([['card', CARD], ['chip', CHIP]])
  for (let i = 0; i < seconds * 30; i++) field.step(1 / 30, true)
  return field
}

test('snow settles on a ledge, never above its cap, and tapers to nothing at the ends', (t) => {
  const field = snowedIn()
  const card = field.ledges.get('card'), chip = field.ledges.get('chip')
  t.ok(Math.max(...card.heights) > 2, 'the card holds snow')
  t.ok(Math.max(...chip.heights) > 0.5, 'a control inside the card gets its share')
  for (const ledge of [card, chip]) {
    t.ok(ledge.heights.every((h, i) => h <= ledge.caps[i] + 1e-4), 'no column above its cap')
    t.ok(Math.max(...ledge.caps) <= LEDGE_MAX, 'no cap above the limit')
    t.ok(ledge.caps[0] < 0.2 && ledge.caps[ledge.caps.length - 1] < 0.2, 'nothing at the ends')
  }
  t.ok(Math.max(...chip.caps) <= 4, 'a low control holds a thin line only')
})

test('snow lies only where a flake came down: nothing settled changes in a step without a landing', (t) => {
  const field = snowedIn(5)
  const held = () => [...field.ledges.values()].map((l) => l.heights.join()).join('|') + field.drift.join() + field.snowman
  let quiet = 0, landings = 0
  for (let i = 0; i < 600; i++) {
    const before = held()
    const changed = field.step(1 / 30, true)
    if (changed) landings++
    else quiet++
    if (changed !== (held() !== before)) return t.fail(`step ${i} said ${changed}`)
  }
  t.ok(quiet > 0 && landings > 0, 'some steps add snow, some do not')
})

test('the drift along the bottom stays under its cap, and the snowman stands once it has filled', (t) => {
  const field = snowedIn()
  t.ok(field.drift.some((h) => h > 3))
  t.ok(field.drift.every((h, i) => h <= field.driftCaps[i] + 1e-4))
  t.ok(Math.max(...field.driftCaps) <= DRIFT_MAX)
  t.is(field.snowman, 1)
})

test('the number of flakes follows the window and stays bounded', (t) => {
  const field = snowedIn(30)
  t.ok(field.flakes.length > 20 && field.flakes.length <= Math.round(800 * 600 / 6500))
})

test('a pressed control drops its snow as clumps; a pointer along an edge brushes that stretch', (t) => {
  const field = snowedIn()
  field.shake('chip')
  t.ok(field.ledges.get('chip').heights.every((h) => h === 0))
  t.ok(field.clumps.length > 0)
  const card = field.ledges.get('card')
  const before = card.heights[100]
  field.brush({ x: CARD.left + 200, y: CARD.top - 1 })
  t.ok(card.heights[100] < before * 0.2, 'brushed where the pointer is')
  t.ok(card.heights[30] > 0.5, 'and not elsewhere')
})

test('a ledge that stays keeps its snow, a ledge that goes loses it', (t) => {
  const field = snowedIn()
  const held = Math.max(...field.ledges.get('card').heights)
  field.setLedges([['card', { ...CARD, top: 150 }]])
  t.is(field.ledges.size, 1)
  t.is(field.ledges.get('card').top, 150, 'it moved with the scroll')
  t.ok(Math.max(...field.ledges.get('card').heights) > held * 0.8)
})

test('a ledge that gets wider or narrower keeps its snow where it lies in the window', (t) => {
  const field = snowedIn()
  // Snow height at a window x, or 0 where the ledge does not reach.
  const at = (x) => { const l = field.ledges.get('card'); return x < l.left || x >= l.right ? 0 : l.heights[Math.floor((x - l.left) / 2)] }
  const xs = [140, 200, 250, 300, 360]
  const before = xs.map(at)
  t.ok(before.every((h) => h > 0.5), 'snow lies at every probe')
  // Wider to the right, wider to both sides, narrower from the left: the middle is far from every end.
  for (const [left, width] of [[100, 420], [40, 480], [120, 280]]) {
    field.setLedges([['card', { ...CARD, left, width }], ['chip', CHIP]])
    const card = field.ledges.get('card')
    t.alike(xs.map(at).map((h) => +h.toFixed(3)), before.map((h) => +h.toFixed(3)), `unmoved at left ${left}, width ${width}`)
    t.ok(card.heights.every((h, i) => h <= card.caps[i] + 1e-4), 'no column above its cap')
  }
  field.setLedges([['card', { ...CARD, left: 100, width: 600 }], ['chip', CHIP]])
  t.is(at(550), 0, 'the new stretch starts bare')
  field.setLedges([['card', { ...CARD, left: 160 }], ['chip', CHIP]])
  field.setLedges([['card', { ...CARD, left: 220 }], ['chip', CHIP]])
  t.ok(at(280) > 0, 'a ledge that only moves takes its snow along')
})

test('snow that falls off a ledge comes to rest on a ledge below it or on the ground', (t) => {
  const field = createSnowField()
  field.resize(800, 600)
  const shelf = (top) => ({ left: 100, top, width: 300, height: 60, radius: 8 })
  field.setLedges([['top', shelf(100)], ['a', shelf(250)], ['b', shelf(400)]])
  field.ledges.get('top').heights.set(field.ledges.get('top').caps)
  const held = (key) => field.ledges.get(key).heights.reduce((sum, h) => sum + h, 0)
  const ground = () => field.drift.reduce((sum, h) => sum + h, 0)
  field.shake('top')
  t.ok(field.clumps.length > 10 && held('top') === 0, 'the top ledge dropped its snow')
  for (let i = 0; i < 300 && field.clumps.length; i++) field.step(1 / 30, false)
  t.is(field.clumps.length, 0, 'every clump came to rest')
  t.is(held('top'), 0, 'none on the ledge it fell off')
  t.ok(held('a') > 0 && held('b') > 0, 'some on the ledge right below, some one further down')
  t.ok(ground() > 0, 'the rest on the ground')
})

test('snow falls off a ledge that goes when told to, from where it lay, and is gone otherwise', (t) => {
  const falling = snowedIn()
  falling.setLedges([['chip', CHIP]], (key) => key === 'card')
  t.ok(falling.clumps.length > 10, 'the card\'s snow became clumps')
  t.ok(falling.clumps.every((c) => c.x > CARD.left && c.x < CARD.left + CARD.width && c.y <= CARD.top + CARD.radius), 'they start on its top edge')
  for (let i = 0; i < 90; i++) falling.step(1 / 30, true)
  t.is(falling.clumps.length, 0, 'and have fallen away')

  const gone = snowedIn()
  gone.setLedges([['chip', CHIP]], () => false)
  t.is(gone.clumps.length, 0)
})

test('setting the ledges says whether any came, went or moved; brushing says whether snow came off', (t) => {
  const field = snowedIn()
  t.is(field.setLedges([['card', CARD], ['chip', CHIP]]), false, 'the same ledges in the same place')
  t.is(field.setLedges([['card', { ...CARD, top: 150 }], ['chip', CHIP]]), true, 'one moved')
  t.is(field.setLedges([['card', { ...CARD, top: 150 }]]), true, 'one went')
  t.is(field.setLedges([['card', { ...CARD, top: 150 }], ['chip', CHIP]]), true, 'one came')

  t.is(field.brush({ x: 5, y: 5 }), false, 'nowhere near a ledge')
  const card = field.ledges.get('card')
  const column = card.heights.indexOf(Math.max(...card.heights))
  t.is(field.brush({ x: card.left + column * 2 + 1, y: card.top - 1 }), true, 'along a snowy edge')
})

test('with nothing falling, everything melts away', (t) => {
  const field = snowedIn()
  for (let i = 0; i < 30 * 30 && !field.isEmpty(); i++) field.step(1 / 30, false)
  t.ok(field.isEmpty())
})

test('lying still: no flake moves, the snow is there, within the same limits', (t) => {
  const field = createSnowField({ random: seeded() })
  field.resize(800, 600)
  field.setLedges([['card', CARD]])
  field.layStill()
  const card = field.ledges.get('card')
  t.is(field.flakes.length, 0)
  t.ok(Math.max(...card.heights) > 2)
  t.ok(card.heights.every((h, i) => h <= card.caps[i]))
  t.ok(field.drift.every((h, i) => h <= field.driftCaps[i]))
  field.clear()
  t.ok(field.isEmpty())
})

test('a ledge\'s top edge follows its rounded corner', (t) => {
  const ledge = { left: 0, right: 100, top: 50, radius: 10, heights: new Float32Array(0), caps: new Float32Array(0) }
  t.is(ledgeTopAt(ledge, 50), 50)
  t.is(ledgeTopAt(ledge, 0), 60)
  t.ok(ledgeTopAt(ledge, 3) > 50 && ledgeTopAt(ledge, 3) < 60)
})

test('the snow is shown as if it had been falling a while: flakes all over the window, some settled', (t) => {
  const field = createSnowField({ random: seeded() })
  field.resize(800, 600)
  field.setLedges([['card', CARD]])
  field.warmUp(60)
  const bands = [0, 1, 2, 3].map((b) => field.flakes.filter((f) => f.y >= b * 150 && f.y < (b + 1) * 150).length)
  t.ok(field.flakes.length > 50)
  t.ok(bands.every((n) => n >= field.flakes.length / 10), `no gap from top to bottom: ${bands}`)
  t.ok(Math.max(...field.ledges.get('card').heights) > 1)
})
