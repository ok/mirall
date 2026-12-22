// Real-Chromium harness for the join-request dialog's selection. Mounts the REAL <SpaceDialogs> over
// two requests, ticks both, denies one, and presses "Approve selected": only the request still
// listed may be approved, and a tick must not outlive the dialog it was made in.
import './harness-bootstrap.js'
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import i18n from '../../src/renderer/platform/i18n.js'
import { ToastProvider } from '../../src/renderer/components/toast/ToastProvider.js'
import { KeyboardProvider } from '../../src/renderer/keyboard/KeyboardProvider.js'
import SpaceDialogs from '../../src/renderer/components/modals/SpaceDialogs.js'
import type { JoinRequest } from '../../src/renderer/types/types.js'

const request = (key: string, displayName: string) => ({ publicKey: key, displayName, avatar: null }) as unknown as JoinRequest
const ANA = request('ana', 'Ana')
const BEN = request('ben', 'Ben')
const approved: string[][] = []
let show: (open: boolean, requests: JoinRequest[]) => void = () => {}

function Host() {
  const [state, setState] = useState<{ open: boolean; requests: JoinRequest[] }>({ open: true, requests: [ANA, BEN] })
  show = (open, requests) => setState({ open, requests })
  const none = async () => {}
  return (
    <SpaceDialogs
      dialog={state.open ? { kind: 'approval' } : null}
      onClose={() => setState((s) => ({ ...s, open: false }))}
      space={undefined}
      spaceId="s1"
      spaceName="Studio"
      requests={state.requests}
      busyKeys={new Set()}
      members={[]}
      existingShareNames={[]}
      onApproveMany={(keys) => { approved.push(keys) }}
      onDeny={(key) => setState((s) => ({ ...s, requests: s.requests.filter((r) => r.publicKey !== key) }))}
      onCreateInvite={async () => ''}
      onSaveSpace={async () => { throw new Error('not used') }}
      onLeave={none}
      onLeft={() => {}}
      onUnshareFile={none}
      onUnsharedFiles={() => {}}
      memberActions={{} as Parameters<typeof SpaceDialogs>[0]['memberActions']}
    />
  )
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <ToastProvider><KeyboardProvider currentScreen="space-view" selectedSpaceId="s1"><Host /></KeyboardProvider></ToastProvider>,
)

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
async function until<T>(read: () => T | null | undefined | false): Promise<T> {
  const deadline = Date.now() + 5000
  for (;;) {
    const value = read()
    if (value) return value
    if (Date.now() > deadline) throw new Error('timed out: ' + read.toString().slice(0, 120))
    await sleep(20)
  }
}
const tick = (name: string) => until(() => document.querySelector<HTMLElement>(`[role="checkbox"][aria-label="${i18n.t('space.selectNamed', { name })}"], input[type="checkbox"][aria-label="${i18n.t('space.selectNamed', { name })}"]`))
const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text))
const selectedLabel = (count: number) => i18n.t('space.approveSelected', { count })

async function run() {
  ;(await tick('Ana')).click()
  ;(await tick('Ben')).click()
  await until(() => button(selectedLabel(2)))
  document.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('member.denyNamed', { name: 'Ben' })}"]`)?.click()
  await until(() => !document.querySelector(`button[aria-label="${i18n.t('member.denyNamed', { name: 'Ben' })}"]`))
  const countsListed = !!button(selectedLabel(1))
  await until(() => button(i18n.t('space.approveSelected', { count: 1 })) ?? button(selectedLabel(2))).then((b) => b.click())
  await sleep(100)
  const deniedStaysOut = JSON.stringify(approved) === JSON.stringify([['ana']])

  // Ana ticks, the dialog is closed, and it opens again later.
  show(true, [ANA, BEN])
  ;(await tick('Ben')).click()
  await sleep(50)
  show(false, [ANA, BEN])
  await sleep(500)
  show(true, [ANA, BEN])
  await tick('Ben')
  await sleep(100)
  const startsUnticked = button(selectedLabel(0))?.disabled === true
  return { countsListed, deniedStaysOut, startsUnticked }
}

const out = window as unknown as { __results: unknown }
run().then(
  (r) => { out.__results = { ...r, pass: r.countsListed && r.deniedStaysOut && r.startsUnticked, error: null } },
  (err) => { out.__results = { pass: false, error: String(err) } },
)
