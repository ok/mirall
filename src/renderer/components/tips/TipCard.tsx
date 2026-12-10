// The feature tip the Spaces screen may show: one feature the person has not used, and the way to it.
// The worker decides which tip is due and when (tip-rules.js); it holds back while the backup question
// is due, so the two never show together. Never blocks the screen, never takes focus and is not
// announced on its own: it is read where it stands.
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { request } from '../../ipc/ipc.js'
import { useTip } from '../../hooks/useTip.js'
import { useMainQuery } from '../../store/useMainQuery.js'
import { useRunAction } from '../../hooks/useRunAction.js'
import { useKeyboard } from '../../keyboard/KeyboardProvider.js'
import { tipView, TIP_ACTIONS, type TipView } from '../../model/tip-view.js'
import { TIP_ACTION } from '../../../shared/contract/tips.js'
import Icon from '../primitives/Icon.js'
import Button from '../primitives/Button.js'
import TextButton from '../primitives/TextButton.js'

interface TipCardProps {
  onOpenSpace: (spaceId: string) => void
}

export default function TipCard({ onOpenSpace }: TipCardProps) {
  const { t } = useTranslation()
  const runAction = useRunAction()
  const { openPalette, runCommand } = useKeyboard()
  const { data: prefs, patch } = useMainQuery('main:prefs')
  const tip = tipView(useTip(), prefs?.showTips)
  const tipId = tip?.id ?? null

  // A tip counts as shown once it has been on screen; its week runs from here.
  useEffect(() => {
    if (!tipId) return
    request('tips:answer', { tip: tipId, action: TIP_ACTION.SHOWN }).catch((err: unknown) => console.error('tip not marked shown:', err))
  }, [tipId])

  if (!tip) return null

  const dismiss = () => request('tips:answer', { tip: tip.id, action: TIP_ACTION.DISMISS })

  // Following a tip answers it: the card leaves with the click that took its advice.
  async function follow(view: TipView) {
    await dismiss()
    if (view.action === TIP_ACTIONS.FAVORITE && view.spaceId) await request('space:toggle-favorite', { spaceId: view.spaceId })
    else if (view.action === TIP_ACTIONS.OPEN_SPACE && view.spaceId) onOpenSpace(view.spaceId)
    else if (view.action === TIP_ACTIONS.PALETTE) openPalette()
    else if (view.action === TIP_ACTIONS.ACTIVITY_LOG) runCommand('activity.open')
    else if (view.action === TIP_ACTIONS.NETWORK_SETTINGS) runCommand('settings.network')
  }

  return (
    <section aria-labelledby="tip-title" className="bg-surface-container-low rounded-xl p-6 shrink-0 mb-4">
      <div className="flex items-start gap-4">
        <div className="w-10 h-10 rounded-full bg-icon-tile flex items-center justify-center text-on-icon-tile shrink-0">
          <Icon name="tips_and_updates" size={20} />
        </div>
        <div className="min-w-0">
          <h2 id="tip-title" className="font-headline font-bold text-accent mb-1">{t(tip.titleKey)}</h2>
          <p className="text-sm text-on-surface-variant leading-relaxed mb-4 max-w-2xl">{t(tip.bodyKey, tip.params)}</p>
          <div className="flex flex-wrap items-center gap-4">
            <Button variant="secondary" onClick={() => runAction(() => follow(tip))}>{t(tip.actionKey, tip.params)}</Button>
            <TextButton onClick={() => runAction(dismiss)}>{t('tips.gotIt')}</TextButton>
            <TextButton onClick={() => runAction(() => patch({ showTips: false }))}>{t('tips.turnOff')}</TextButton>
          </div>
        </div>
      </div>
    </section>
  )
}
