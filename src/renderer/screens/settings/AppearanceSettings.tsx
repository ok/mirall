// Appearance settings: theme mode (light/dark/system), theme family, language, and UI zoom.
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import i18n, { setLocale, SUPPORTED_LANGUAGES, type SupportedLanguage } from '../../platform/i18n.js'
import { applyTheme, applyThemeFamily, getStoredTheme, getThemeFamily, type ThemeMode } from '../../platform/theme.js'
import { themeChoiceView } from '../../model/theme-choice.js'
import ThemePicker, { themeFamilyName } from '../../components/cards/ThemePicker.js'
import { useHasVerticalOverflow } from '../../hooks/useHasVerticalOverflow.js'
import { useMainQuery } from '../../store/useMainQuery.js'
import { useZoom, ZOOM_LEVELS, nearestZoomLevel } from '../../hooks/useZoom.js'
import { useRunAction } from '../../hooks/useRunAction.js'
import Icon from '../../components/primitives/Icon.js'
import type { IconName } from '../../types/ui.js'
import PageHeader from '../../components/layout/PageHeader.js'
import SectionHeading from '../../components/layout/SectionHeading.js'
import SegmentedControl, { Segment } from '../../components/primitives/SegmentedControl.js'
import Toggle from '../../components/primitives/Toggle.js'

// How each theme mode is drawn in the selector; the order is the contract's.
const MODE_LOOK: Record<ThemeMode, { icon: IconName; labelKey: string }> = {
  light: { icon: 'light_mode', labelKey: 'appearanceSettings.themeLight' },
  system: { icon: 'computer', labelKey: 'appearanceSettings.themeSystem' },
  dark: { icon: 'dark_mode', labelKey: 'appearanceSettings.themeDark' },
}

interface AppearanceSettingsProps {
  onBack: () => void
  // The screen was opened to choose a theme: focus goes to the picked family.
  focusTheme?: boolean
  onThemeFocused?: () => void
}

export default function AppearanceSettings({ onBack, focusTheme, onThemeFocused }: AppearanceSettingsProps) {
  const { t } = useTranslation()
  const [theme, setTheme] = useState<ThemeMode>(() => getStoredTheme())
  const [family, setFamily] = useState<string>(() => getThemeFamily().id)
  const view = themeChoiceView({ mode: theme, family, now: new Date() })
  const modeNoteId = useId()
  const { zoom, setZoom } = useZoom()
  const runAction = useRunAction()
  const selectedZoomKey = nearestZoomLevel(zoom).key
  const { ref, hasOverflow } = useHasVerticalOverflow<HTMLDivElement>()
  const currentLang = i18n.language
  const showMenuBarToggle = window.bridge.getPlatform() !== 'darwin'
  // macOS has no menu-bar toggle, and prefs are read here for nothing else — so this screen does
  // not pull them there. Everywhere else it shares the one copy with GeneralSettings.
  const { data: prefs, patch: updatePrefs } = useMainQuery('main:prefs', { enabled: showMenuBarToggle })

  function handleTheme(mode: ThemeMode) {
    setTheme(mode)
    runAction(async () => {
      try {
        await applyTheme(mode)
      } finally {
        setTheme(getStoredTheme())
      }
    })
  }

  function handleFamily(next: string) {
    setFamily(next)
    runAction(async () => {
      try {
        await applyThemeFamily(next)
      } finally {
        setFamily(getThemeFamily().id)
      }
    })
  }

  return (
    <div
      ref={ref}
      className={`relative h-[calc(100vh-5.5rem-var(--banner-h,0px))] overflow-y-auto scrollbar-thin pb-8 mr-2 ${hasOverflow ? 'pr-4' : ''}`}
    >
      <div className="pt-8 px-8 max-w-2xl mx-auto">
        <PageHeader
          title={t('appearanceSettings.title')}
          subtitle={t('appearanceSettings.intro')}
          onBack={onBack}
        />

        <div className="space-y-10">
          <section>
            <SectionHeading>{t('appearanceSettings.lookAndFeel')}</SectionHeading>
            <div className="bg-surface-container-low rounded-xl p-6 space-y-6">
              <div className="flex items-center justify-between">
                <div className="pr-6">
                  <p className="font-semibold text-accent">{t('appearanceSettings.themeMode')}</p>
                  {view.only && (
                    <p id={modeNoteId} className="text-sm text-on-surface-variant mt-1">
                      {t(view.only === 'dark' ? 'appearanceSettings.themeOnlyDark' : 'appearanceSettings.themeOnlyLight', { family: themeFamilyName(view.selected, t) })}
                    </p>
                  )}
                </div>
                <SegmentedControl>
                  {view.segments.map((s) => (
                    <Segment
                      key={s.mode}
                      icon={MODE_LOOK[s.mode].icon}
                      label={t(MODE_LOOK[s.mode].labelKey)}
                      selected={s.selected}
                      locked={s.locked}
                      describedBy={view.only ? modeNoteId : undefined}
                      onSelect={() => handleTheme(s.mode)}
                    />
                  ))}
                </SegmentedControl>
              </div>
              <div className="flex items-center justify-between">
                <p className="font-semibold text-accent">{t('appearanceSettings.zoom')}</p>
                <SegmentedControl>
                  {ZOOM_LEVELS.map((level) => (
                    <Segment
                      key={level.key}
                      label={t(level.labelKey)}
                      selected={level.key === selectedZoomKey}
                      onSelect={() => runAction(() => setZoom(level.factor))}
                    />
                  ))}
                </SegmentedControl>
              </div>
            </div>
          </section>

          <ThemePicker families={view.families} selected={view.selected} onSelect={handleFamily} focus={focusTheme} onFocused={onThemeFocused} />

          {showMenuBarToggle && (
            <section>
              <SectionHeading>{t('appearanceSettings.menuBar')}</SectionHeading>
              <div className="bg-surface-container-low row-group">
                <Toggle
                  label={t('appearanceSettings.menuBarAutoHide')}
                  description={t('appearanceSettings.menuBarAutoHideDesc')}
                  checked={prefs?.appMenuAutoHide ?? false}
                  disabled={!prefs}
                  onChange={(v) => runAction(() => updatePrefs({ appMenuAutoHide: v }))}
                />
              </div>
            </section>
          )}

          <section>
            <SectionHeading>{t('appearanceSettings.language')}</SectionHeading>
            <div className="bg-surface-container-low row-group">
              {SUPPORTED_LANGUAGES.map((lang) => {
                const selected = lang.code === currentLang
                return (
                  <button
                    key={lang.code}
                    type="button"
                    onClick={() => runAction(() => setLocale(lang.code as SupportedLanguage))}
                    aria-pressed={selected}
                    className={`w-full p-6 flex items-center justify-between transition-colors row-focus ${
                      selected ? 'bg-surface-container-high/60' : 'hover:bg-surface-container-high/50'
                    }`}
                  >
                    <span className="font-semibold text-accent">{lang.nativeLabel}</span>
                    {selected && <Icon name="check" className="text-secondary" />}
                  </button>
                )
              })}
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
