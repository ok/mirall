// The snow of the Winter theme as numbers: flakes that fall and drift, the snow that has settled on
// each ledge (the top edge of a card or control) and along the bottom of the window, and the small
// snowman that stands there once the drift has filled. Pure: it knows rectangles, not elements, and
// draws nothing, so the limits it keeps can be tested under Node.
//
// The limits are the feature's contract. Settled snow never rises above a ledge's cap, which tapers
// to nothing at its ends; the drift never rises above its own cap; and with nothing falling, all of
// it melts away. Snow lies only where a flake came down: each one leaves a small mound where it
// hit, and nothing spreads along a ledge by itself.

/** @typedef {{ x: number, y: number }} Point */
/** @typedef {{ left: number, top: number, width: number, height: number, radius: number }} LedgeRect */
/**
 * @typedef {object} Ledge
 * @property {number} left
 * @property {number} right
 * @property {number} top
 * @property {number} radius
 * @property {Float32Array} heights Settled snow per column.
 * @property {Float32Array} caps The most each column holds.
 * @property {number} grain Where along its unevenness the ledge's first column is, in columns.
 */
/** @typedef {{ x: number, y: number, prevY: number, depth: number, radius: number, speed: number, phase: number, sway: number, reach: number, lands: boolean }} Flake */
/** @typedef {{ x: number, y: number, prevY: number, vx: number, vy: number, radius: number, amount: number, from: Ledge }} Clump */

// Width of one column of settled snow, px.
export const COLUMN = 2
// The most a ledge holds, px, and the most the drift holds.
export const LEDGE_MAX = 8
export const DRIFT_MAX = 15
// One flake per this many square pixels of window.
const AREA_PER_FLAKE = 6500
// A flake that crosses a ledge settles on it this often, so the controls inside a card get their share.
const LANDING_CHANCE = 0.45
// Snow that fell off a ledge comes to rest on each ledge below it this often, so it lands on the
// one right under it or one or two further down. It falls faster than a flake, up to this speed.
const CLUMP_LANDING_CHANCE = 0.5
const CLUMP_SPEED_MAX = 260
const POINTER_REACH = 70
// The shape of the mound one flake leaves, across the columns around where it hit.
const SPREAD = [0.04, 0.11, 0.21, 0.28, 0.21, 0.11, 0.04]
const REACH = (SPREAD.length - 1) / 2

const clamp = (/** @type {number} */ v, /** @type {number} */ lo, /** @type {number} */ hi) => Math.max(lo, Math.min(hi, v))

/**
 * @param {LedgeRect} rect
 * @returns {number} The most a ledge of this size holds at its middle.
 */
function ledgeMax(rect) {
  if (rect.height < 30) return Math.min(4, rect.width * 0.07)
  return clamp(rect.width * 0.07, 3, LEDGE_MAX)
}

/**
 * The y of a ledge's top edge at x: flat between its rounded corners, following the corner inside one.
 * @param {Ledge} ledge
 * @param {number} x
 */
export function ledgeTopAt(ledge, x) {
  const inset = Math.min(x - ledge.left, ledge.right - x)
  if (inset >= ledge.radius) return ledge.top
  const k = ledge.radius - inset
  return ledge.top + ledge.radius - Math.sqrt(Math.max(0, ledge.radius * ledge.radius - k * k))
}

/** @typedef {{ width: number, height: number, time: number, snowman: number, drift: Float32Array, driftCaps: Float32Array }} SnowExtent */

// A pile tapers to nothing toward the ends of its ledge and is uneven along it. The unevenness
// belongs to the ledge, not to where it is, so a ledge that moves keeps the snow it has.
/** @param {Ledge} ledge @param {LedgeRect} rect @param {number} radius */
function fillCaps(ledge, rect, radius) {
  const max = ledgeMax(rect)
  const taper = Math.max(6, radius * 0.9)
  for (let i = 0; i < ledge.caps.length; i++) {
    const x = (i + 0.5) * COLUMN
    const d = clamp((Math.min(x, rect.width - x) - radius * 0.2) / taper, 0, 1)
    const uneven = 0.74 + 0.26 * Math.sin((i + ledge.grain) * 0.09) * Math.sin((i + ledge.grain) * 0.031)
    ledge.caps[i] = max * d * d * (3 - 2 * d) * uneven
    if (ledge.heights[i] > ledge.caps[i]) ledge.heights[i] = ledge.caps[i]
  }
}

// A ledge whose width changed: its snow stays where it lies in the window, and so does the
// unevenness under it; what the ledge no longer reaches under is gone.
/** @param {Ledge | undefined} was @param {number} left @param {number} columns @param {number} grain @returns {Ledge} */
function resized(was, left, columns, grain) {
  const ledge = { left: NaN, right: 0, top: 0, radius: 0, heights: new Float32Array(columns), caps: new Float32Array(columns), grain }
  if (!was) return ledge
  const shift = Math.round((left - was.left) / COLUMN)
  ledge.grain = was.grain + shift
  for (let i = Math.max(0, -shift); i < columns && i + shift < was.heights.length; i++) ledge.heights[i] = was.heights[i + shift]
  return ledge
}

/** @param {Float32Array} heights @param {Float32Array} caps @param {number} column @param {number} amount @returns {boolean} Whether any snow was added. */
function deposit(heights, caps, column, amount) {
  let added = false
  for (let k = -REACH; k <= REACH; k++) {
    const j = column + k
    if (j < 0 || j >= heights.length || heights[j] >= caps[j]) continue
    heights[j] = Math.min(caps[j], heights[j] + amount * SPREAD[k + REACH])
    added = true
  }
  return added
}

/** @param {Float32Array} heights @param {number} keep @returns {boolean} Whether any snow was there to melt. */
function melt(heights, keep) {
  let any = false
  for (let i = 0; i < heights.length; i++) {
    if (heights[i] > 0.05) any = true
    heights[i] *= keep
  }
  return any
}

/** @param {SnowExtent} field @param {Flake} flake @param {number} dt @param {number} wind @param {Point | null} pointer */
function moveFlake(field, flake, dt, wind, pointer) {
  flake.prevY = flake.y
  flake.y += flake.speed * dt
  flake.x += (wind * (0.3 + flake.depth) + Math.sin(field.time * flake.sway + flake.phase) * flake.reach) * dt
  if (pointer) {
    const dx = flake.x - pointer.x, dy = flake.y - pointer.y
    const distance = Math.hypot(dx, dy) || 1
    if (distance < POINTER_REACH) {
      const push = (1 - distance / POINTER_REACH) * 140 * dt
      flake.x += dx / distance * push
      flake.y += dy / distance * push * 0.4
    }
  }
  if (flake.x < -12) flake.x += field.width + 24
  else if (flake.x > field.width + 12) flake.x -= field.width + 24
}

/** @param {SnowExtent} field @param {number} dt @param {boolean} falling @returns {boolean} Whether it changed. */
function growSnowman(field, dt, falling) {
  const before = field.snowman
  if (!falling) field.snowman = Math.max(0, before - dt / 2)
  else {
    let held = 0, room = 0
    for (let i = 0; i < field.drift.length; i++) { held += field.drift[i]; room += field.driftCaps[i] }
    if (room > 0 && held / room > 0.35) field.snowman = Math.min(1, before + dt / 7)
  }
  return field.snowman !== before
}

/** @param {SnowExtent & { flakes: Flake[], clumps: Clump[], ledges: Map<unknown, Ledge> }} field */
function isEmpty(field) {
  if (field.flakes.length || field.clumps.length || field.snowman > 0) return false
  for (const ledge of field.ledges.values()) if (ledge.heights.some((h) => h > 0.05)) return false
  return !field.drift.some((h) => h > 0.05)
}

/** @param {SnowExtent & { flakes: Flake[], clumps: Clump[], ledges: Map<unknown, Ledge> }} field */
function clear(field) {
  field.flakes.length = 0
  field.clumps.length = 0
  field.snowman = 0
  field.drift.fill(0)
  for (const ledge of field.ledges.values()) ledge.heights.fill(0)
}

// For reduced motion: nothing falls, the snow lies as if it had.
/** @param {SnowExtent & { flakes: Flake[], clumps: Clump[], ledges: Map<unknown, Ledge> }} field */
function layStill(field) {
  field.flakes.length = 0
  field.clumps.length = 0
  for (const ledge of field.ledges.values()) {
    for (let i = 0; i < ledge.heights.length; i++) ledge.heights[i] = ledge.caps[i] * (0.6 + 0.25 * Math.sin(i * 0.21 + ledge.left))
  }
  for (let i = 0; i < field.drift.length; i++) field.drift[i] = field.driftCaps[i] * 0.75
  field.snowman = 1
}

/**
 * @template K
 * @param {{ random?: () => number }} [options]
 */
export function createSnowField({ random = Math.random } = {}) {
  const between = (/** @type {number} */ lo, /** @type {number} */ hi) => lo + random() * (hi - lo)
  /** @type {Flake[]} */
  const flakes = []
  /** @type {Clump[]} */
  const clumps = []
  /** @type {Map<K, Ledge>} */
  const ledges = new Map()
  const field = {
    width: 0,
    height: 0,
    flakes,
    clumps,
    ledges,
    drift: new Float32Array(0),
    driftCaps: new Float32Array(0),
    // 0 to 1: how far the snowman has grown.
    snowman: 0,
    time: random() * 100,
    resize,
    setLedges,
    step,
    warmUp,
    brush,
    shake,
    layStill: () => layStill(field),
    clear: () => clear(field),
    isEmpty: () => isEmpty(field),
  }

  /** @param {number} width @param {number} height */
  function resize(width, height) {
    const previous = field.drift
    const columns = Math.ceil(width / COLUMN)
    field.width = width
    field.height = height
    field.drift = new Float32Array(columns)
    field.driftCaps = new Float32Array(columns)
    for (let i = 0; i < columns; i++) {
      const x = i * COLUMN
      field.driftCaps[i] = 5 + (DRIFT_MAX - 5) * (0.5 + 0.5 * Math.sin(x * 0.011 + 1) * Math.sin(x * 0.027 + 0.4))
      if (i < previous.length) field.drift[i] = Math.min(previous[i], field.driftCaps[i])
    }
  }

  /**
   * The ledges snow can lie on now. A ledge that is still there keeps its snow: one that
   * moved takes it along, one that got wider or narrower leaves it where it lies. One that is gone
   * loses it: the snow falls from where it lay when `falls` says so, and is just gone otherwise.
   * @param {Iterable<[K, LedgeRect]>} rects
   * @param {(key: K) => boolean} [falls]
   * @returns {boolean} Whether any ledge came, went or moved.
   */
  function setLedges(rects, falls) {
    const seen = new Set()
    let changed = false
    for (const [key, rect] of rects) {
      seen.add(key)
      const columns = Math.ceil(rect.width / COLUMN)
      const radius = Math.min(rect.radius, rect.width / 2, rect.height / 2)
      let ledge = ledges.get(key)
      if (!ledge || ledge.heights.length !== columns) {
        ledge = resized(ledge, rect.left, columns, Math.round(random() * 4000))
        ledges.set(key, ledge)
      }
      const moved = ledge.left !== rect.left || ledge.top !== rect.top || ledge.radius !== radius
      ledge.left = rect.left
      ledge.right = rect.left + rect.width
      ledge.top = rect.top
      ledge.radius = radius
      if (moved) { fillCaps(ledge, rect, radius); changed = true }
    }
    for (const [key, ledge] of [...ledges]) {
      if (seen.has(key)) continue
      if (falls?.(key)) spill(ledge, 0, ledge.heights.length, 0)
      ledges.delete(key)
      changed = true
    }
    return changed
  }

  /** @returns {Flake} */
  function newFlake() {
    const depth = random()
    return {
      x: between(-10, field.width + 10), y: between(-60, -6), prevY: -60, depth,
      radius: 0.8 + depth * 2.2, speed: 22 + depth * 55 + between(0, 10),
      phase: between(0, Math.PI * 2), sway: between(0.6, 1.8), reach: between(6, 22), lands: depth > 0.3,
    }
  }

  // Set when falling snow adds to what has settled.
  let landed = false

  /**
   * Whether snow that fell through `x` from `prevY` to `y` came to rest: on a ledge it crossed that
   * has room, as often as `chance` says, or on the ground.
   * @param {number} x @param {number} prevY @param {number} y
   * @param {number} onLedge What it leaves on a ledge; 0 when it passes them all.
   * @param {number} onGround @param {number} chance @param {Ledge | null} from The ledge it fell off.
   */
  function comeToRest(x, prevY, y, onLedge, onGround, chance, from) {
    if (onLedge > 0) {
      for (const ledge of ledges.values()) {
        if (ledge === from || x <= ledge.left + 2 || x >= ledge.right - 2) continue
        const column = ((x - ledge.left) / COLUMN) | 0
        const surface = ledgeTopAt(ledge, x) - ledge.heights[column]
        if (prevY > surface || y < surface || ledge.heights[column] >= ledge.caps[column]) continue
        if (random() >= chance) continue
        if (deposit(ledge.heights, ledge.caps, column, onLedge)) landed = true
        return true
      }
    }
    const column = clamp((x / COLUMN) | 0, 0, field.drift.length - 1)
    if (y < field.height - field.drift[column]) return false
    if (deposit(field.drift, field.driftCaps, column, onGround)) landed = true
    return true
  }

  /** @param {Flake} flake @returns {boolean} Whether the flake settled. */
  const settle = (flake) => comeToRest(flake.x, flake.prevY, flake.y, flake.lands ? 5 + flake.radius * 4 : 0, 2 + flake.radius * 2.5, LANDING_CHANCE, null)

  /**
   * Advances the snow by `dt` seconds. With `falling` false no flake is added and what has settled melts.
   * @param {number} dt
   * @param {boolean} falling
   * @param {Point | null} [pointer]
   * @returns {boolean} Whether what has settled changed.
   */
  function step(dt, falling, pointer = null) {
    field.time += dt
    landed = false
    const wind = Math.sin(field.time * 0.13) * 14 + Math.sin(field.time * 0.41 + 1.7) * 6
    const wanted = falling ? Math.round(field.width * field.height / AREA_PER_FLAKE) : 0
    for (let n = Math.ceil(wanted * dt * 0.5) + 1; n > 0 && flakes.length < wanted; n--) flakes.push(newFlake())

    for (let i = flakes.length - 1; i >= 0; i--) {
      moveFlake(field, flakes[i], dt, wind, pointer)
      if (!settle(flakes[i])) continue
      if (flakes.length <= wanted) flakes[i] = newFlake()
      else flakes.splice(i, 1)
    }

    if (!falling) {
      const keep = Math.max(0, 1 - dt * 1.4)
      for (const ledge of ledges.values()) if (melt(ledge.heights, keep)) landed = true
      if (melt(field.drift, keep)) landed = true
    }

    for (let i = clumps.length - 1; i >= 0; i--) {
      const clump = clumps[i]
      clump.prevY = clump.y
      clump.vy = Math.min(CLUMP_SPEED_MAX, clump.vy + 520 * dt)
      clump.x += clump.vx * dt
      clump.y += clump.vy * dt
      if (comeToRest(clump.x, clump.prevY, clump.y, clump.amount, clump.amount, CLUMP_LANDING_CHANCE, clump.from)) clumps.splice(i, 1)
    }
    return growSnowman(field, dt, falling) || landed
  }

  // Snow never starts: when it is first shown it has already been falling for a while, so the
  // flakes are spread over the whole window and some snow has settled.
  /** @param {number} seconds */
  function warmUp(seconds) {
    for (let i = Math.round(seconds * 30); i > 0; i--) step(1 / 30, true)
  }

  // Takes the snow off a stretch of a ledge and lets it fall as clumps: one for every two columns,
  // carrying what both held, to come to rest further down.
  /** @param {Ledge} ledge @param {number} from @param {number} to @param {number} keep */
  function spill(ledge, from, to, keep) {
    for (let i = Math.max(0, from); i < Math.min(ledge.heights.length, to); i++) {
      const held = ledge.heights[i]
      if (held > 0.4 && i % 2 === 0) {
        const x = ledge.left + (i + 0.5) * COLUMN
        const y = ledgeTopAt(ledge, x) - held / 2
        clumps.push({ x, y, prevY: y, vx: between(-28, 28), vy: between(-40, 70), radius: 1 + held * 0.3, amount: held * 2, from: ledge })
      }
      ledge.heights[i] = held * keep
    }
  }

  /** A pointer run along a snowy edge brushes it clean. @param {Point} pointer @returns {boolean} Whether any snow came off. */
  function brush(pointer) {
    let brushed = false
    for (const ledge of ledges.values()) {
      if (pointer.x <= ledge.left || pointer.x >= ledge.right) continue
      const column = ((pointer.x - ledge.left) / COLUMN) | 0
      const top = ledgeTopAt(ledge, pointer.x)
      if (ledge.heights[column] > 0.5 && pointer.y > top - ledge.heights[column] - 6 && pointer.y < top + 4) { spill(ledge, column - 5, column + 6, 0.1); brushed = true }
    }
    return brushed
  }

  /** A pressed control drops its snow. @param {K} key */
  function shake(key) {
    const ledge = ledges.get(key)
    if (ledge) spill(ledge, 0, ledge.heights.length, 0)
  }

  return field
}
