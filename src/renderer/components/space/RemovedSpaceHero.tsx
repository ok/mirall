import { useTranslation } from 'react-i18next'
import Avatar from '../primitives/Avatar.js'
import DocsCard from '../cards/DocsCard.js'
import type { RemovedSpace } from '../../../shared/contract/responses.js'

/**
 * What a space looks like to the person an owner removed from it. The waiting screen's layout: who
 * is on the other side, a heading, one paragraph and the docs. No content and no button: nothing is
 * left here to do, and the space leaves the list once this was seen.
 */
export default function RemovedSpaceHero({ notice }: { notice: RemovedSpace }) {
  const { t } = useTranslation()
  const by = notice.removedBy
  return (
    <div className="flex-1 flex flex-col items-center justify-center text-center pb-8">
      {by ? <Avatar className="mb-5" src={by.avatar} displayName={by.displayName ?? ''} size="xl" /> : null}
      <div role="status" aria-live="polite" className="flex flex-col items-center">
        <h2 className="text-2xl font-headline font-bold text-accent mb-3">{t('space.removedTitle', { name: notice.name })}</h2>
        <p className="text-on-surface-variant max-w-md leading-relaxed">
          {by?.displayName ? t('space.removedBody', { by: by.displayName }) : t('space.removedBodyUnnamed')}
        </p>
      </div>
      <DocsCard
        icon="group"
        title={t('space.removedDocsTitle')}
        body={t('space.removedDocsBody')}
        className="w-full max-w-lg mt-8"
        links={[
          { target: { page: 'guides', anchor: 'remove-a-member' }, label: t('docs.removeMember') },
          { target: { page: 'explanation', anchor: 'membership-approval' }, label: t('docs.membershipApproval') },
        ]}
      />
    </div>
  )
}
