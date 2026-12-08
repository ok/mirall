// A space this person was removed from: its name, who removed them, and nothing to act on.
import EntityHeader from '../components/layout/EntityHeader.js'
import RemovedSpaceHero from '../components/space/RemovedSpaceHero.js'
import type { RemovedSpace } from '../../shared/contract/responses.js'

export default function RemovedSpaceScreen({ notice, onBack }: { notice: RemovedSpace; onBack: () => void }) {
  return (
    <div className="max-w-(--breakpoint-2xl) mx-auto px-8 flex flex-col h-[calc(100vh-5rem-var(--banner-h,0px))]">
      <EntityHeader name={notice.name} onBack={onBack} />
      <RemovedSpaceHero notice={notice} />
    </div>
  )
}
