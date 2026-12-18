// The Appearance screen's theme choice: a radio group of the families offered today, each a card
// with a preview. Picking one applies it; nothing is confirmed.
import { useEffect, useId, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import type { ThemeFamily } from '../../../shared/contract/themes.js'
import { lastDayOf } from '../../model/theme-choice.js'
import SectionHeading from '../layout/SectionHeading.js'
import ThemeCard from './ThemeCard.js'

// A family is named by its own name, untranslated, except the ones that are ours to word.
const FAMILY_NAME_KEYS: Record<string, string> = {
  contrast: 'appearanceSettings.familyContrast',
  winter: 'appearanceSettings.familyWinter',
}

export function themeFamilyName(family: ThemeFamily, t: TFunction): string {
  return FAMILY_NAME_KEYS[family.id] ? t(FAMILY_NAME_KEYS[family.id]) : family.name
}

interface ThemePickerProps {
  families: ThemeFamily[]
  selected: ThemeFamily
  onSelect: (family: string) => void
  // The screen was opened to choose a theme: focus goes to the picked family.
  focus?: boolean
  onFocused?: () => void
}

export default function ThemePicker({ families, selected, onSelect, focus, onFocused }: ThemePickerProps) {
  const { t, i18n } = useTranslation()
  const headingId = useId()
  const descId = useId()
  const pickedRef = useRef<HTMLInputElement>(null)

  // After the route announcer has moved focus to the main landmark, which it does in an effect of
  // its own, later than this one.
  useEffect(() => {
    if (!focus) return
    const frame = requestAnimationFrame(() => {
      pickedRef.current?.focus()
      pickedRef.current?.closest('label')?.scrollIntoView({ block: 'center' })
      onFocused?.()
    })
    return () => cancelAnimationFrame(frame)
  }, [focus, onFocused])

  // A seasonal family says until when it is offered.
  const untilBadge = (family: ThemeFamily) => {
    const day = lastDayOf(family)
    if (!day) return undefined
    return t('appearanceSettings.themeUntil', { date: new Intl.DateTimeFormat(i18n.language, { month: 'short', day: 'numeric' }).format(day) })
  }

  return (
    <section>
      <SectionHeading id={headingId}>{t('appearanceSettings.theme')}</SectionHeading>
      <div className="bg-surface-container-low row-group">
        <p id={descId} className="px-6 pt-6 pb-5 text-sm text-on-surface-variant">{t('appearanceSettings.themeDesc')}</p>
        <div role="radiogroup" aria-labelledby={headingId} aria-describedby={descId} className="px-6 pb-6 grid grid-cols-3 gap-4">
          {families.map((f) => (
            <ThemeCard
              key={f.id}
              family={f}
              label={themeFamilyName(f, t)}
              badge={untilBadge(f)}
              checked={f.id === selected.id}
              inputRef={f.id === selected.id ? pickedRef : undefined}
              onSelect={() => onSelect(f.id)}
            />
          ))}
        </div>
      </div>
    </section>
  )
}
