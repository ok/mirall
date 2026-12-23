import { useTranslation } from 'react-i18next'
import DocsCard from '../cards/DocsCard.js'
import type { SpaceMember } from '../../types/types.js'
import type { DocsTarget } from '../../shell/docs-links.js'

interface FolderEmptyStateProps {
  isOwn: boolean
  sourceMissing: boolean
  owner: SpaceMember | null | undefined
}

type HelpKind = 'missing' | 'mine' | 'other'

const HELP: Record<HelpKind, { title: string, body: string, links: { target: DocsTarget, label: string }[] }> = {
  missing: {
    title: 'folder.missingDocsTitle',
    body: 'folder.missingDocsBody',
    links: [
      { target: { page: 'guides', anchor: 'edit-a-folder' }, label: 'docs.editFolder' },
      { target: { page: 'explanation', anchor: 'sharing-in-place' }, label: 'docs.sharingInPlace' },
    ],
  },
  mine: {
    title: 'folder.emptyMineDocsTitle',
    body: 'folder.emptyMineDocsBody',
    links: [
      { target: { page: 'guides', anchor: 'share-a-folder' }, label: 'docs.shareFolder' },
      { target: { page: 'explanation', anchor: 'spaces-members-availability' }, label: 'docs.availability' },
    ],
  },
  other: {
    title: 'folder.emptyOtherDocsTitle',
    body: 'folder.emptyOtherDocsBody',
    links: [
      { target: { page: 'guides', anchor: 'mirror-a-folder-to-disk' }, label: 'docs.mirrorFolder' },
      { target: { page: 'explanation', anchor: 'mirroring-read-only' }, label: 'docs.mirroring' },
    ],
  },
}

/** A folder with no files to list: why, and the docs for whoever is looking at it. */
export default function FolderEmptyState({ isOwn, sourceMissing, owner }: FolderEmptyStateProps) {
  const { t } = useTranslation()
  const help = HELP[sourceMissing ? 'missing' : isOwn ? 'mine' : 'other']

  function hint() {
    if (sourceMissing) return t('folder.emptyHintMissing')
    if (isOwn) return t('folder.emptyHintMine')
    if (owner?.online === false) return t('folder.emptyHintOfflineOwner', { owner: owner.displayName })
    return t('folder.emptyHintOther', { owner: owner?.displayName ?? '?' })
  }

  return (
    <div className="p-12 flex flex-col items-center justify-center text-center">
      <h2 className="text-2xl font-headline font-bold text-accent mb-3">
        {sourceMissing ? t('share.mountPointGone') : t('folder.empty')}
      </h2>
      <p className="text-on-surface-variant max-w-md leading-relaxed">{hint()}</p>
      <DocsCard
        icon="menu_book"
        title={t(help.title)}
        body={t(help.body)}
        className="w-full max-w-md mt-8"
        links={help.links.map(({ target, label }) => ({ target, label: t(label) }))}
      />
    </div>
  )
}
