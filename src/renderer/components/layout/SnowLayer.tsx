// The Winter theme's snow: canvases over the whole window that draw what the snow field holds, one
// for what is in the air and two for what has settled: the snow on what scrolls, which the
// scrolling itself carries along, and the rest.
// It is decoration only. It takes no pointer event, is hidden from assistive technology, and no
// component knows it exists: it finds the ledges snow can lie on by looking at the page. Under
// reduced motion nothing falls and the snow lies still; while the window is hidden or minimised
// the animation stops. A window that is in view keeps snowing, focused or not.
import { useEffect, useRef } from 'react'
import { createSnowField, ledgeTopAt, COLUMN, type Ledge, type LedgeRect } from '../../model/snow-field.js'

// What snow can settle on: the cards and controls of the screen, below the top bar, and an open
// dialog with the controls in it. A dialog covers the screen, so only its own ledges are in view.
const DIALOG = '[aria-modal="true"]'
const LEDGE_SELECTOR = `${DIALOG}, :is(main, ${DIALOG}) :is(button, label, .row-group, [class*="rounded-xl"], [class*="rounded-2xl"], [class*="rounded-full"])`
const MAX_LEDGES = 160
const MEASURE_EVERY_MS = 600
const WARM_UP_SECONDS = 60
// A change to the page is looked at this soon after it, so snow leaves with what it lay on.
const MEASURE_AFTER_CHANGE_MS = 60
// A flake that lands shows as snow where it hit by the next frame of the fall but one; a ledge that
// moves is redrawn at once. With nothing landing, the settled canvas is left alone.
const SETTLED_EVERY_MS = 60
// Every frame of the fall makes the whole window be put together again, whatever it draws, so the
// fall runs at a rate snow looks right at and no faster: the frames between belong to the page.
const FALL_FRAME_MS = 1000 / 30
// Soft dots need no more than one canvas pixel per CSS pixel; settled snow has edges and gets two.
const SETTLED_SCALE_MAX = 2
const FALLING_SCALE_MAX = 1
const TAU = Math.PI * 2
// Snow is white whatever the theme's tokens say; in light mode a blue-grey edge keeps it visible.
const SNOW = { dark: '#f2f7fd', light: '#ffffff', farFlake: 'rgba(126,154,186,0.7)', edge: 'rgba(74,108,150,0.42)', twig: '#6b4a2e', coal: '#1b2a3a', rimDark: 'rgba(0,0,0,0.28)', rimLight: 'rgba(40,72,112,0.3)' }

type Field = ReturnType<typeof createSnowField<Element>>

function isPainted(style: CSSStyleDeclaration): boolean {
  const bg = style.backgroundColor
  return bg !== 'transparent' && !bg.endsWith(', 0)')
}

// Where snow may begin: below the top bar, or at the top of the window for what is in a dialog.
function floorFor(el: Element): number {
  return el.closest(DIALOG) ? 0 : document.querySelector('nav')?.getBoundingClientRect().bottom ?? 0
}

function topInView(el: Element, r: DOMRect): boolean {
  return r.top >= floorFor(el) + 4 && r.top <= window.innerHeight - 8
}

// Snow falls off a ledge that left the screen, got hidden or got covered. One that scrolled out of
// view took its snow along.
function snowFalls(el: Element): boolean {
  if (!el.isConnected) return true
  const r = el.getBoundingClientRect()
  return (r.width === 0 && r.height === 0) || topInView(el, r)
}

// A ledge counts only where its top edge is in view and nothing lies over it.
function findLedges(): Array<[Element, LedgeRect]> {
  const out: Array<[Element, LedgeRect]> = []
  for (const el of document.querySelectorAll(LEDGE_SELECTOR)) {
    if (out.length >= MAX_LEDGES) break
    const r = el.getBoundingClientRect()
    if (r.width < 28 || r.height < 12 || !topInView(el, r)) continue
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + 1)
    if (!top || !(el === top || el.contains(top))) continue
    const style = getComputedStyle(el)
    if (!isPainted(style)) continue
    out.push([el, { left: r.left, top: r.top, width: r.width, height: r.height, radius: parseFloat(style.borderTopLeftRadius) || 0 }])
  }
  return out
}

// Adds the outline of a ledge's piles to the current path.
function tracePiles(ctx: CanvasRenderingContext2D, ledge: Ledge) {
  const h = ledge.heights
  let start = -1
  for (let i = 0; i <= h.length; i++) {
    const on = i < h.length && h[i] >= 0.3
    if (on && start < 0) start = i
    if (on || start < 0) continue
    if (i - start >= 2) {
      for (let j = start; j < i; j++) { const x = ledge.left + (j + 0.5) * COLUMN; const y = ledgeTopAt(ledge, x) - h[j]; if (j === start) ctx.moveTo(x, y); else ctx.lineTo(x, y) }
      for (let j = i - 1; j >= start; j--) { const x = ledge.left + (j + 0.5) * COLUMN; ctx.lineTo(x, ledgeTopAt(ledge, x) + Math.min(1.5, h[j] * 0.3)) }
      ctx.closePath()
    }
    start = -1
  }
}

function dot(ctx: CanvasRenderingContext2D, x: number, y: number, r: number) {
  ctx.beginPath()
  ctx.arc(x, y, r, 0, TAU)
  ctx.fill()
}

function drawSnowman(ctx: CanvasRenderingContext2D, field: Field) {
  const e = field.snowman, s = e * e * (3 - 2 * e)
  const x = field.width - 62
  const column = Math.max(0, Math.min(field.drift.length - 1, Math.floor(x / COLUMN)))
  const by = field.height - field.drift[column] + 3 - 12 * s, hy = by - 17 * s
  const css = getComputedStyle(document.documentElement)
  for (const [cy, r] of [[by, 13 * s], [hy, 8.5 * s]]) { ctx.beginPath(); ctx.arc(x, cy, r, 0, TAU); ctx.stroke(); ctx.fill() }
  ctx.save()
  ctx.strokeStyle = SNOW.twig
  ctx.lineWidth = 1.4 * s
  ctx.lineCap = 'round'
  ctx.beginPath()
  ctx.moveTo(x - 11 * s, by - 5 * s); ctx.lineTo(x - 23 * s, by - 14 * s)
  ctx.moveTo(x - 19 * s, by - 11 * s); ctx.lineTo(x - 22 * s, by - 7 * s)
  ctx.moveTo(x + 11 * s, by - 5 * s); ctx.lineTo(x + 22 * s, by - 16 * s)
  ctx.stroke()
  ctx.strokeStyle = css.getPropertyValue('--color-primary').trim()
  ctx.lineWidth = 3 * s
  ctx.beginPath(); ctx.arc(x, hy, 8.6 * s, 0.45, 2.7); ctx.stroke()
  ctx.fillStyle = SNOW.coal
  for (const dx of [-3, 3]) dot(ctx, x + dx * s, hy - 2 * s, 1.1 * s)
  for (const dy of [-4, 1, 6]) dot(ctx, x, by + dy * s, 1.1 * s)
  ctx.fillStyle = css.getPropertyValue('--color-secondary-container').trim()
  ctx.beginPath(); ctx.moveTo(x, hy - 0.2 * s); ctx.lineTo(x + 8 * s, hy + 1.4 * s); ctx.lineTo(x, hy + 2.6 * s); ctx.closePath(); ctx.fill()
  ctx.restore()
}

// What has settled: the piles on the given ledges and, with `ground`, the drift and the snowman. It
// changes only when a flake lands or a ledge moves, so it is redrawn then and not with every frame
// of the fall.
// The dark rim that lifts snow off a pale surface is a line, not a blurred shadow: a blur over the
// whole window is the dearest thing a canvas can be asked for.
function drawSettled(ctx: CanvasRenderingContext2D, field: Field, ledges: Ledge[], ground: boolean) {
  const dark = document.documentElement.classList.contains('dark')
  ctx.clearRect(0, 0, field.width, field.height)
  ctx.save()
  ctx.lineJoin = 'round'
  ctx.lineWidth = 2
  ctx.strokeStyle = dark ? SNOW.rimDark : SNOW.rimLight
  ctx.fillStyle = dark ? SNOW.dark : SNOW.light
  ctx.beginPath()
  for (const ledge of ledges) tracePiles(ctx, ledge)
  if (ground) {
    ctx.moveTo(-4, field.height + 4)
    for (let i = 0; i < field.drift.length; i++) ctx.lineTo(i * COLUMN, field.height - field.drift[i])
    ctx.lineTo(field.width + 4, field.height + 4)
    ctx.closePath()
  }
  ctx.stroke()
  ctx.fill()
  if (ground && field.snowman > 0) drawSnowman(ctx, field)
  ctx.restore()
}

// Snow on what scrolls has to move with it in the very frame the scrolling is shown, and a page
// hears of a scroll only after that frame. So the canvas for that snow sits in an element the
// scrolling itself moves, by a scroll-driven animation, and the canvas is set back by the scroll
// position its drawing was measured at: between two drawings the snow stays on its ledges.
function followScroll(canvas: HTMLCanvasElement) {
  const mover = canvas.parentElement!
  const clip = mover.parentElement!
  let source: Element | null = null
  let animation: Animation | null = null
  let range = -1

  function release() {
    animation?.cancel()
    animation = null
    source = null
    range = -1
  }
  // Follows the element that scrolled, or keeps to the one it follows. Returns whether that changed.
  function follow(scrolled: Element | null): boolean {
    const before = animation
    if (scrolled && scrolled !== source) { release(); source = scrolled }
    if (source && !source.isConnected) release()
    if (!source || typeof ScrollTimeline !== 'function') return animation !== before
    const now = source.scrollHeight - source.clientHeight
    if (now !== range) {
      range = now
      animation?.cancel()
      animation = now > 0
        ? mover.animate({ transform: ['translateY(0)', `translateY(${-now}px)`] }, { timeline: new ScrollTimeline({ source, axis: 'block' }), fill: 'both' })
        : null
    }
    return animation !== before
  }
  // Called with each measuring: what is drawn next is drawn for this scroll position.
  function measured() {
    const floor = source && animation ? floorFor(source) : 0
    clip.style.top = `${floor}px`
    canvas.style.top = `${-floor}px`
    canvas.style.transform = source && animation ? `translateY(${source.scrollTop}px)` : ''
  }
  return { follow, measured, release, carries: (el: Element) => !!animation && !!source && source.contains(el) }
}

// What is in the air: redrawn with every frame of the fall, so it carries no shadow.
function drawFalling(ctx: CanvasRenderingContext2D, field: Field) {
  const dark = document.documentElement.classList.contains('dark')
  ctx.clearRect(0, 0, field.width, field.height)
  ctx.lineWidth = 0.6
  ctx.strokeStyle = SNOW.edge
  for (const f of field.flakes) {
    ctx.fillStyle = dark || f.lands ? '#ffffff' : SNOW.farFlake
    ctx.globalAlpha = dark ? 0.4 + f.depth * 0.55 : 0.8 + f.depth * 0.2
    dot(ctx, f.x, f.y, f.radius)
    if (f.lands && !dark) ctx.stroke()
  }
  ctx.fillStyle = '#ffffff'
  ctx.globalAlpha = 1
  for (const c of field.clumps) {
    dot(ctx, c.x, c.y, c.radius)
    if (!dark) ctx.stroke()
  }
  ctx.globalAlpha = 1
}

function runSnow(settledCanvas: HTMLCanvasElement, scrolledCanvas: HTMLCanvasElement, fallingCanvas: HTMLCanvasElement): () => void {
  const settled = settledCanvas.getContext('2d')
  const scrolled = scrolledCanvas.getContext('2d')
  const falling = fallingCanvas.getContext('2d')
  if (!settled || !scrolled || !falling) return () => {}
  const scroll = followScroll(scrolledCanvas)
  const field: Field = createSnowField<Element>()
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
  let pointer: { x: number; y: number } | null = null
  let frame = 0
  let last = 0
  let measured = 0
  let settledDrawn = 0
  let settledStale = true
  let settledGrew = false
  let measureTimer = 0
  let timer = 0

  const still = () => reducedMotion.matches
  const awake = () => !document.hidden

  function measure() {
    measured = performance.now()
    clearTimeout(measureTimer)
    measureTimer = 0
    if (scroll.follow(null)) settledStale = true
    if (field.setLedges(findLedges(), still() ? undefined : snowFalls)) settledStale = true
    if (still()) { field.layStill(); settledStale = true; drawFalling(falling!, field) }
    // Ledges that moved are drawn with the scroll position they were measured at, at once.
    scroll.measured()
    if (settledStale) paintSettled(measured)
  }
  function paintSettled(now: number) {
    settledStale = false
    settledGrew = false
    settledDrawn = now
    const carried: Ledge[] = [], fixed: Ledge[] = []
    for (const [el, ledge] of field.ledges) (scroll.carries(el) ? carried : fixed).push(ledge)
    drawSettled(settled!, field, fixed, true)
    drawSettled(scrolled!, field, carried, false)
  }
  function size(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D, scale: number) {
    canvas.width = Math.round(window.innerWidth * scale)
    canvas.height = Math.round(window.innerHeight * scale)
    ctx.setTransform(scale, 0, 0, scale, 0, 0)
  }
  function resize() {
    const dpr = window.devicePixelRatio || 1
    size(settledCanvas, settled!, Math.min(SETTLED_SCALE_MAX, dpr))
    size(scrolledCanvas, scrolled!, Math.min(SETTLED_SCALE_MAX, dpr))
    size(fallingCanvas, falling!, Math.min(FALLING_SCALE_MAX, dpr))
    field.resize(window.innerWidth, window.innerHeight)
    // Sizing a canvas empties it.
    settledStale = true
    measure()
  }
  // The fall is drawn every time; what has settled only when a ledge moved or a flake added to it.
  function paint(now: number) {
    drawFalling(falling!, field)
    if (settledStale || (settledGrew && now - settledDrawn >= SETTLED_EVERY_MS)) paintSettled(now)
  }
  function tick(now: number) {
    frame = 0
    if (still() || !awake()) return
    // The next frame is asked for only when it is due, so the page is not woken in between.
    timer = window.setTimeout(() => { timer = 0; frame = requestAnimationFrame(tick) }, FALL_FRAME_MS - 12)
    const dt = Math.min(0.05, (now - (last || now)) / 1000)
    last = now
    if (now - measured > MEASURE_EVERY_MS) measure()
    if (field.step(dt, true, pointer)) settledGrew = true
    paint(now)
  }
  // Starts the animation when it may run; a stopped one leaves the snow as it was drawn.
  function wake() {
    last = 0
    if (still()) { measure(); return }
    if (!frame && !timer && awake()) frame = requestAnimationFrame(tick)
  }
  function onPointerMove(e: PointerEvent) {
    pointer = { x: e.clientX, y: e.clientY }
    if (!still() && field.brush(pointer)) settledStale = true
  }
  function onPointerDown(e: PointerEvent) {
    if (still()) return
    for (let el = e.target instanceof Element ? e.target : null; el; el = el.parentElement) {
      if (field.ledges.has(el)) { field.shake(el); settledStale = true; return }
    }
  }
  const onPointerLeave = () => { pointer = null }
  // What scrolls carries its snow along by itself; measuring during a scroll is for the ledges that
  // come into view and go out of it.
  function onScroll(e: Event) {
    const target = e.target === document ? document.scrollingElement : e.target
    if (scroll.follow(target instanceof Element ? target : null)) measure()
    else if (performance.now() - measured > 50) measure()
  }
  // The page changed. A ledge that left the document drops its snow now; anything else (a dialog
  // over the screen, a section that folds) is looked at shortly, once for a burst of changes.
  const changes = new MutationObserver(() => {
    for (const el of field.ledges.keys()) if (!el.isConnected) { measure(); return }
    if (!measureTimer) measureTimer = window.setTimeout(measure, MEASURE_AFTER_CHANGE_MS)
  })

  resize()
  if (!still()) field.warmUp(WARM_UP_SECONDS)
  wake()
  window.addEventListener('resize', resize)
  document.addEventListener('visibilitychange', wake)
  reducedMotion.addEventListener('change', wake)
  window.addEventListener('pointermove', onPointerMove, { passive: true })
  window.addEventListener('pointerdown', onPointerDown, { passive: true })
  document.documentElement.addEventListener('pointerleave', onPointerLeave)
  document.addEventListener('scroll', onScroll, { passive: true, capture: true })
  changes.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden', 'open'] })
  return () => {
    changes.disconnect()
    scroll.release()
    clearTimeout(measureTimer)
    clearTimeout(timer)
    cancelAnimationFrame(frame)
    window.removeEventListener('resize', resize)
    document.removeEventListener('visibilitychange', wake)
    reducedMotion.removeEventListener('change', wake)
    window.removeEventListener('pointermove', onPointerMove)
    window.removeEventListener('pointerdown', onPointerDown)
    document.documentElement.removeEventListener('pointerleave', onPointerLeave)
    document.removeEventListener('scroll', onScroll, { capture: true })
  }
}

const CANVAS = 'fixed inset-0 w-full h-full pointer-events-none z-[100]'

export default function SnowLayer() {
  const settledRef = useRef<HTMLCanvasElement>(null)
  const scrolledRef = useRef<HTMLCanvasElement>(null)
  const fallingRef = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const [settled, scrolled, falling] = [settledRef.current, scrolledRef.current, fallingRef.current]
    return settled && scrolled && falling ? runSnow(settled, scrolled, falling) : undefined
  }, [])
  return (
    <>
      <canvas ref={settledRef} aria-hidden="true" data-testid="snow-layer" className={CANVAS} />
      <div aria-hidden="true" className="fixed inset-0 overflow-hidden pointer-events-none z-[100]">
        <div className="absolute inset-0">
          <canvas ref={scrolledRef} className="absolute left-0 w-screen h-screen" />
        </div>
      </div>
      <canvas ref={fallingRef} aria-hidden="true" className={CANVAS} />
    </>
  )
}
