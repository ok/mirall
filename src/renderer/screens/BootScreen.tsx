// The texts of the start screen, which assets/index.html draws and shows while #root is empty. They go
// through portals, so this component adds nothing to #root and the logo on screen is never replaced.
// The page hides the late text and link itself (.boot-late), counting from when the screen appeared.
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import DocsLink from '../components/primitives/DocsLink.js'

const slot = (id: string) => document.getElementById(id)!

export default function BootScreen() {
  const { t } = useTranslation()
  return (
    <>
      {createPortal(t('boot.starting'), slot('boot-starting'))}
      {createPortal(t('boot.slow'), slot('boot-slow'))}
      {createPortal(<DocsLink target={{ page: 'support' }} label={t('boot.getHelp')} />, slot('boot-help'))}
    </>
  )
}
