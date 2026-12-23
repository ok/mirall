import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ChannelFault } from '../ipc/ipc.js'
import { workerFaultCopy } from '../model/worker-fault-copy.js'
import DocsCard from '../components/cards/DocsCard.js'

// Whether the login service is on, asked of main once. Null until it answers, so the advice is not
// announced in one wording and then in the other; an unanswered question reads as off.
function useServiceOn(): boolean | null {
  const [on, setOn] = useState<boolean | null>(null)
  useEffect(() => {
    let current = true
    // Inside the chain: this screen is what is left when the rest failed, so a bridge that throws
    // must read as "off" too.
    Promise.resolve()
      .then(() => window.bridge.getServiceStatus())
      .then((status) => { if (current) setOn(status?.on === true) })
      .catch(() => { if (current) setOn(false) })
    return () => { current = false }
  }, [])
  return on
}

// The worker is terminally unreachable. Nothing on this screen can fix that, so it offers no action
// that pretends to, only where to read more — and it renders ABOVE the boot gate, because the alternative is onboarding
// opening over an identity the app simply cannot read.
export default function WorkerFaultScreen({ kind }: { kind: ChannelFault }) {
  const { t } = useTranslation()
  const headingRef = useRef<HTMLHeadingElement>(null)
  const serviceOn = useServiceOn()
  const copy = workerFaultCopy(kind, serviceOn === true)

  useEffect(() => {
    headingRef.current?.focus()
  }, [])

  return (
    <main className="min-h-screen bg-surface flex flex-col items-center justify-center p-8">
      <div role="alert" className="max-w-md text-center">
        <h1
          ref={headingRef}
          tabIndex={-1}
          className="text-4xl font-headline font-extrabold text-accent tracking-tight focus:outline-none"
        >
          {t(copy.title)}
        </h1>
        <p className="mt-4 text-lg text-on-surface-variant leading-relaxed">
          {serviceOn === null ? null : t(copy.body)}
        </p>
      </div>
      {/* Outside the alert, which would otherwise read the whole card out with the fault. */}
      <DocsCard
        icon="menu_book"
        headingLevel="h2"
        title={t('workerFault.docsTitle')}
        body={t('workerFault.docsBody')}
        className="w-full max-w-md mt-8"
        links={[
          { target: { page: 'support' }, label: t('docs.support') },
          { target: { page: 'guides', anchor: 'update-mirall' }, label: t('docs.updateMirall') },
        ]}
      />
    </main>
  )
}
