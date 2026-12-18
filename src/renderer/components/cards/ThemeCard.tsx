// One theme family in the Appearance screen's radio group: a small preview of the app in that
// family's colours, its name, and a check on the preview when it is the one picked. The native radio carries the
// role, the state and the arrow keys; the card carries the look, as RadioCard does. The preview
// takes its colours from `data-theme`, so it shows its own family inside whichever one is in effect.
import type { Ref } from 'react'
import type { ThemeFamily } from '../../../shared/contract/themes.js'
import Badge from '../primitives/Badge.js'
import Icon from '../primitives/Icon.js'

interface ThemeCardProps {
  family: ThemeFamily
  label: string
  // A seasonal family says until when it is offered.
  badge?: string
  checked: boolean
  onSelect: () => void
  inputRef?: Ref<HTMLInputElement>
}

export default function ThemeCard({ family, label, badge, checked, onSelect, inputRef }: ThemeCardProps) {
  return (
    <label
      className={`block rounded-xl p-2 cursor-pointer ring-inset transition-colors bg-surface-container-lowest hover:bg-surface-container-highest has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-secondary has-[:focus-visible]:outline-offset-[-6px] ${checked ? 'ring-2 ring-secondary' : ''}`}
    >
      <input ref={inputRef} type="radio" name="theme-family" checked={checked} onChange={onSelect} className="sr-only" />
      <span aria-hidden="true" data-theme={family.id} className="relative block h-[76px] rounded-lg overflow-hidden bg-surface">
        <span className="flex items-center justify-between px-2 h-4 bg-surface-container-lowest">
          <span className="block h-1 w-7 rounded-full bg-accent" />
          <span className="block w-2 h-2 rounded-full bg-progress-track" />
        </span>
        <span className="block p-2">
          <span className="block rounded-md bg-surface-container-low p-1.5">
            <span className="block h-1 w-10 rounded-full bg-accent" />
            <span className="block h-1 w-14 rounded-full bg-on-surface-variant opacity-60 mt-1" />
            <span className="flex items-center justify-between mt-2">
              <span className="flex gap-1">
                <span className="block w-2 h-2 rounded-full bg-online" />
                <span className="block w-2 h-2 rounded-full bg-offline" />
                <span className="block w-2 h-2 rounded-full bg-warning" />
                <span className="block w-2 h-2 rounded-full bg-error" />
              </span>
              <span className="block h-3 w-8 rounded bg-primary" />
            </span>
          </span>
        </span>
        {family.effect === 'snow' && <span className="snow-preview" />}
        {checked && (
          <span className="absolute top-1.5 right-1.5 flex items-center justify-center w-5 h-5 rounded-full bg-secondary text-on-secondary">
            <Icon name="check" size={16} />
          </span>
        )}
      </span>
      <span className="flex items-center gap-2 px-1 pt-2 pb-0.5 min-h-8">
        <span className="text-sm font-semibold text-accent">{label}</span>
        {badge && <Badge label={badge} classes="bg-info text-accent" className="whitespace-nowrap" />}
      </span>
    </label>
  )
}
