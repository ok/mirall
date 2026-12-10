import './platform/platform.js'
import './platform/updates.js'
import './platform/i18n.js'
import './platform/dev-console.js'
import { createRoot } from 'react-dom/client'
import App from './app.js'
import { request } from './ipc/ipc.js'
import { configureQueryStore } from './store/query-store.js'
import { configureMainStore, installMainPushBridge } from './store/main-store.js'
import { installPushBridges, installReconcileBridge } from './store/reconcile.js'
import { installDownloadBatchBridge } from './hooks/useDownloadBatch.js'

// Before the first render: both stores' transports, the single reconcile subscription every
// worker-backed view re-derives from, and the one subscription per pushing main fact.
configureQueryStore({ request: (type, params, opts) => request(type, params, undefined, opts) })
configureMainStore(window.bridge)
installMainPushBridge()
installReconcileBridge()
installPushBridges()
installDownloadBatchBridge()

if (__DEV__ && window.bridge?.isDev?.()) {
  void (async () => {
    try {
      // axe-core/react instruments by overwriting React.createElement, so it
      // needs the mutable CommonJS module object — the ESM namespace exposes
      // createElement as a getter-only prop and the patch throws.
      const [{ default: axe }, { default: React }, { default: ReactDOM }] = await Promise.all([
        import('@axe-core/react'),
        import('react'),
        import('react-dom'),
      ])
      axe(React, ReactDOM, 1000)
    } catch (err) {
      console.warn('axe-core/react unavailable:', err)
    }
  })()
}

createRoot(document.getElementById('root')!).render(<App />)
