// "Learn more" card for the empty states and the screens that stop the app from opening. The documentation is English-only while the app
// ships five languages, so a non-English UI gets one note at the foot of the card rather
// than a language suffix on every link.
import { useId, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { docsUrl, type DocsTarget } from '../../shell/docs-links.js'
import Icon from '../primitives/Icon.js'
import type { IconName } from '../../types/ui.js'
import DocsLink from '../primitives/DocsLink.js'

interface DocsCardEntry {
  target: DocsTarget
  label: string
}

interface DocsCardProps {
  icon: IconName
  title: string
  body: string
  links?: DocsCardEntry[]
  children?: ReactNode
  className?: string
  /** One below the heading the card sits under. */
  headingLevel?: 'h2' | 'h3'
}

export default function DocsCard({ icon, title, body, links = [], children, className, headingLevel: Heading = 'h3' }: DocsCardProps) {
  const { t, i18n } = useTranslation()
  const headingId = useId()
  const showEnglishNote = links.length > 0 && !(i18n.language ?? 'en').startsWith('en')

  return (
    <section
      aria-labelledby={headingId}
      className={`bg-surface-container-low rounded-xl p-6 text-left${className ? ` ${className}` : ''}`}
    >
      <div className="flex items-start gap-4">
        <div className="w-10 h-10 rounded-full bg-icon-tile flex items-center justify-center text-on-icon-tile shrink-0">
          <Icon name={icon} size={20} />
        </div>
        <div className="min-w-0">
          <Heading id={headingId} className="font-headline font-bold text-accent mb-1">{title}</Heading>
          <p className="text-sm text-on-surface-variant leading-relaxed mb-4">{body}</p>
          {links.length > 0 && (
            <ul className="space-y-1">
              {links.map((link) => (
                <li key={docsUrl(link.target)}>
                  <DocsLink target={link.target} label={link.label} />
                </li>
              ))}
            </ul>
          )}
          {children}
          {showEnglishNote && (
            <p className="text-xs text-on-surface-variant mt-4">{t('docs.englishNote')}</p>
          )}
        </div>
      </div>
    </section>
  )
}
