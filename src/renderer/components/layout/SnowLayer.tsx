// The Winter theme's snow: one canvas over the whole window that draws what the snow field holds.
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
const TAU = Math.PI * 2
// Snow is white whatever the theme's tokens say; in light mode a blue-grey edge keeps it visible.
const SNOW = { dark: '#f2f7fd', light: '#ffffff', farFlake: 'rgba(126,154,186,0.7)', edge: 'rgba(74,108,150,0.42)', twig: '#6b4a2e', coal: '#1b2a3a' }

type Field = ReturnType<typeof createSnowField<Element>>

function isPainted(el: Element): boolean {
  const bg = getComputedStyle(el).backgroundColor
  return bg !== 'transparent' && !bg.endsWith(', 0)')
}

// Whether an element's top edge is in the window, below the top bar unless it is in a dialog.
function topInView(el: Element, r: DOMRect): boolean {
  const floor = el.closest(DIALOG) ? 0 : document.querySelector('nav')?.getBoundingClientRect().bottom ?? 0
  return r.top >= floor + 4 && r.top <= window.innerHeight - 8
}

// Snow falls off a ledge that left the screen or got covered. One that scrolled out of view took
// its snow along.
function snowFalls(el: Element): boolean {
  return !el.isConnected || topInView(el, el.getBoundingClientRect())
}

// A ledge counts only where its top edge is in view and nothing lies over it.
function findLedges(): Array<[Element, LedgeRect]> {
  const out: Array<[Element, LedgeRect]> = []
  for (const el of document.querySelectorAll(LEDGE_SELECTOR)) {
    if (out.length >= MAX_LEDGES) break
    const r = el.getBoundingClientRect()
    if (r.width < 28 || r.height < 12 || !topInView(el, r)) continue
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + 1)
    if (!top || !(el === top || el.contains(top)) || !isPainted(el)) continue
    out.push([el, { left: r.left, top: r.top, width: r.width, height: r.height, radius: parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0 }])
  }
  return out
}

function drawPiles(ctx: CanvasRenderingContext2D, ledge: Ledge) {
  const h = ledge.heights
  let start = -1
  for (let i = 0; i <= h.length; i++) {
    const on = i < h.length && h[i] >= 0.3
    if (on && start < 0) start = i
    if (on || start < 0) continue
    if (i - start >= 2) {
      ctx.beginPath()
      for (let j = start; j < i; j++) { const x = ledge.left + (j + 0.5) * COLUMN; ctx.lineTo(x, ledgeTopAt(ledge, x) - h[j]) }
      for (let j = i - 1; j >= start; j--) { const x = ledge.left + (j + 0.5) * COLUMN; ctx.lineTo(x, ledgeTopAt(ledge, x) + Math.min(1.5, h[j] * 0.3)) }
      ctx.closePath()
      ctx.fill()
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
  dot(ctx, x, by, 13 * s)
  dot(ctx, x, hy, 8.5 * s)
  ctx.save()
  ctx.shadowColor = 'transparent'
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

function draw(ctx: CanvasRenderingContext2D, field: Field) {
  const dark = document.documentElement.classList.contains('dark')
  ctx.clearRect(0, 0, field.width, field.height)
  ctx.lineWidth = 0.6
  ctx.strokeStyle = SNOW.edge
  const flakes = (near: boolean) => {
    ctx.fillStyle = dark || near ? '#ffffff' : SNOW.farFlake
    for (const f of field.flakes) {
      if (f.lands !== near) continue
      ctx.globalAlpha = dark ? 0.4 + f.depth * 0.55 : 0.8 + f.depth * 0.2
      dot(ctx, f.x, f.y, f.radius)
      if (near && !dark) ctx.stroke()
    }
    ctx.globalAlpha = 1
  }
  flakes(false)

  ctx.save()
  ctx.shadowColor = dark ? 'rgba(0,0,0,0.5)' : 'rgba(40,72,112,0.4)'
  ctx.shadowBlur = dark ? 4 : 3
  ctx.shadowOffsetY = 1
  ctx.fillStyle = dark ? SNOW.dark : SNOW.light
  for (const ledge of field.ledges.values()) drawPiles(ctx, ledge)
  ctx.shadowOffsetY = -1
  ctx.beginPath()
  ctx.moveTo(0, field.height + 2)
  for (let i = 0; i < field.drift.length; i++) ctx.lineTo(i * COLUMN, field.height - field.drift[i])
  ctx.lineTo(field.width, field.height + 2)
  ctx.closePath()
  ctx.fill()
  if (field.snowman > 0) drawSnowman(ctx, field)
  ctx.restore()

  flakes(true)
  ctx.fillStyle = '#ffffff'
  for (const c of field.clumps) {
    ctx.globalAlpha = Math.max(0, Math.min(1, c.alpha))
    dot(ctx, c.x, c.y, c.radius)
    if (!dark) ctx.stroke()
  }
  ctx.globalAlpha = 1
}

function runSnow(canvas: HTMLCanvasElement): () => void {
  const ctx = canvas.getContext('2d')
  if (!ctx) return () => {}
  const field: Field = createSnowField<Element>()
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
  let pointer: { x: number; y: number } | null = null
  let frame = 0
  let last = 0
  let measured = 0

  const still = () => reducedMotion.matches
  const awake = () => !document.hidden

  function measure() {
    measured = performance.now()
    field.setLedges(findLedges(), still() ? undefined : snowFalls)
    if (still()) { field.layStill(); draw(ctx!, field) }
  }
  function resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    canvas.width = Math.round(window.innerWidth * dpr)
    canvas.height = Math.round(window.innerHeight * dpr)
    ctx!.setTransform(dpr, 0, 0, dpr, 0, 0)
    field.resize(window.innerWidth, window.innerHeight)
    measure()
  }
  function tick(now: number) {
    frame = 0
    if (still() || !awake()) return
    const dt = Math.min(0.05, (now - (last || now)) / 1000)
    last = now
    if (now - measured > MEASURE_EVERY_MS) measure()
    field.step(dt, true, pointer)
    draw(ctx!, field)
    frame = requestAnimationFrame(tick)
  }
  // Starts the animation when it may run; a stopped one leaves the snow as it was drawn.
  function wake() {
    last = 0
    if (still()) { measure(); return }
    if (!frame && awake()) frame = requestAnimationFrame(tick)
  }
  function onPointerMove(e: PointerEvent) {
    pointer = { x: e.clientX, y: e.clientY }
    if (!still()) field.brush(pointer)
  }
  function onPointerDown(e: PointerEvent) {
    if (still()) return
    for (let el = e.target instanceof Element ? e.target : null; el; el = el.parentElement) {
      if (field.ledges.has(el)) { field.shake(el); return }
    }
  }
  const onPointerLeave = () => { pointer = null }
  // A scroll moves every ledge: the snow goes with them at once, not at the next measuring.
  const onScroll = () => { if (performance.now() - measured > 50) measure() }
  // A screen that goes takes its ledges with it: their snow falls then, not at the next measuring.
  const departures = new MutationObserver(() => {
    for (const el of field.ledges.keys()) if (!el.isConnected) { measure(); return }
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
  departures.observe(document.body, { childList: true, subtree: true })
  return () => {
    departures.disconnect()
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

export default function SnowLayer() {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  useEffect(() => (canvasRef.current ? runSnow(canvasRef.current) : undefined), [])
  return <canvas ref={canvasRef} aria-hidden="true" data-testid="snow-layer" className="fixed inset-0 w-full h-full pointer-events-none z-[100]" />
}
