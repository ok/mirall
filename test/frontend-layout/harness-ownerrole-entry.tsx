// Real-Chromium harness for the members card while the roles are still on their way. Mounts the REAL
// <SpaceScreen> with the roles answer held back, watches every frame, and asserts the owner's row is
// never drawn without its role: the list waits for the roles, then shows the owner as owner.
import './harness-bootstrap.js'
import { createRoot } from 'react-dom/client'
import i18n from '../../src/renderer/platform/i18n.js'
import { ToastProvider } from '../../src/renderer/components/toast/ToastProvider.js'
import { KeyboardProvider } from '../../src/renderer/keyboard/KeyboardProvider.js'
import SpaceScreen from '../../src/renderer/screens/SpaceScreen.js'

interface FakeDriver {
  SPACE_ID: string
}

interface HarnessResults {
  framesWithOwnerRow: number
  framesWithoutRole: number
  finalLine: string
  pass: boolean
  error: string | null
}

declare global {
  interface Window {
    __fake: FakeDriver
    __results: HarnessResults
  }
}

const f = window.__fake

const container = document.getElementById('root') as HTMLElement
createRoot(container).render(
  <div className="min-h-screen bg-surface">
    <main className="pt-[calc(5rem+var(--banner-h,0px))]">
      <ToastProvider>
        <KeyboardProvider currentScreen="space-view" selectedSpaceId={f.SPACE_ID}>
          <SpaceScreen spaceId={f.SPACE_ID} onBack={() => {}} onManageStorage={() => {}} />
        </KeyboardProvider>
      </ToastProvider>
    </main>
  </div>,
)

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()))

// The card starts collapsed to faces; the list is what carries the roles, so it is opened as soon
// as it can be, before the roles arrive.
function expandMembers(): void {
  const label = i18n.t('space.showAllMembers')
  Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) => (b.textContent ?? '').trim() === label)?.click()
}

// The presence line of the owner's row in the members list, or null while no such row is drawn.
function ownerLine(): string | null {
  const list = document.querySelector(`[aria-label="${i18n.t('space.membersList')}"]`)
  if (!list) return null
  const row = Array.from(list.querySelectorAll<HTMLElement>('[role=img][aria-label]')).find((img) => img.getAttribute('aria-label') === 'Vhinz')
  const line = row?.parentElement?.nextElementSibling?.querySelectorAll('p')[1]
  return line ? (line.textContent ?? '') : null
}

async function run() {
  const owner = i18n.t('member.ownerPresence', { presence: '' }).trim()
  let framesWithOwnerRow = 0
  let framesWithoutRole = 0
  let finalLine = ''
  const until = performance.now() + 2500
  while (performance.now() < until) {
    await nextFrame()
    const line = ownerLine()
    if (line === null) { expandMembers(); continue }
    framesWithOwnerRow++
    finalLine = line
    if (!line.startsWith(owner)) framesWithoutRole++
  }
  const pass = framesWithOwnerRow > 0 && framesWithoutRole === 0
  window.__results = {
    framesWithOwnerRow,
    framesWithoutRole,
    finalLine,
    pass,
    error: framesWithOwnerRow === 0 ? "the owner's row never rendered" : null,
  }
}

run()
