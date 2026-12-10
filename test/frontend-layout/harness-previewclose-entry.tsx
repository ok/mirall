// REGRESSION harness (FIX-804: Close on a folder wizard's preview went back a step). Mounts the
// REAL <AddFolderShareModal>, walks it to its preview, and asserts that (1) Close there closes the
// dialog, (2) Escape there closes it too, and (3) Cancel there is the step back: the dialog stays
// open on its first step, and has not asked to close.
import './harness-bootstrap.js'
import '../../src/renderer/platform/i18n.js'
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import AddFolderShareModal from '../../src/renderer/components/modals/AddFolderShareModal.js'
import { ToastProvider } from '../../src/renderer/components/toast/ToastProvider.js'

interface HarnessResults {
  pass: boolean
  error: string | null
  closeClosed: boolean
  closeNamed: boolean
  escapeClosed: boolean
  cancelWentBack: boolean
  cancelKeptOpen: boolean
}

declare global {
  interface Window {
    __results: HarnessResults
    __reopen: () => void
    __closes: number
  }
}

window.__closes = 0

function Host() {
  const [open, setOpen] = useState(true)
  window.__reopen = () => setOpen(true)
  return (
    <AddFolderShareModal
      isOpen={open}
      spaceId="space1"
      spaceName="Aurora"
      existingShareNames={[]}
      initialMountPath="/Users/you/Solo"
      onClose={() => { window.__closes += 1; setOpen(false) }}
      onCreated={() => {}}
    />
  )
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <ToastProvider>
    <Host />
  </ToastProvider>,
)

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

async function until<T>(read: () => T | null | undefined | false, what: string): Promise<T> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const got = read()
    if (got) return got
    await sleep(40)
  }
  throw new Error('timed out waiting for ' + what)
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
const button = (text: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
    (b) => (b.textContent ?? '').trim() === text && !b.disabled,
  )
const closeButton = () => document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]')
const onPreview = () => (dialog()?.textContent ?? '').includes('Upload 1 file')

async function toPreview(): Promise<void> {
  const next = await until(() => button('Next: Preview'), 'an enabled Next: Preview')
  next.click()
  await until(onPreview, 'the preview summary')
}

async function run(): Promise<void> {
  await toPreview()
  const close = await until(closeButton, 'the Close control on the preview')
  const closeNamed = close.getAttribute('aria-label') === 'Close'
  close.click()
  await sleep(300)
  const closeClosed = !dialog() && window.__closes === 1

  if (!dialog()) window.__reopen()
  await toPreview()
  const closesBeforeEscape = window.__closes
  ;(document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await sleep(300)
  const escapeClosed = !dialog() && window.__closes === closesBeforeEscape + 1

  if (!dialog()) window.__reopen()
  await toPreview()
  const closesBeforeCancel = window.__closes
  ;(await until(() => button('Cancel'), 'Cancel on the preview')).click()
  await sleep(300)
  const cancelWentBack = !!button('Next: Preview') && !onPreview()
  const cancelKeptOpen = !!dialog() && window.__closes === closesBeforeCancel

  window.__results = {
    pass: closeClosed && closeNamed && escapeClosed && cancelWentBack && cancelKeptOpen,
    error: null,
    closeClosed,
    closeNamed,
    escapeClosed,
    cancelWentBack,
    cancelKeptOpen,
  }
}

run().catch((err: unknown) => {
  window.__results = {
    pass: false,
    error: err instanceof Error ? err.message : String(err),
    closeClosed: false,
    closeNamed: false,
    escapeClosed: false,
    cancelWentBack: false,
    cancelKeptOpen: false,
  }
})
