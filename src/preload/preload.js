// The renderer's entire native surface. The renderer runs sandboxed with
// contextIsolation, so window.bridge — defined here — is all it gets: vetted
// wrappers over named ipcMain channels (app/window/tray/config/notifications,
// updater control, worker spawn + raw NDJSON pipe access) plus event
// subscriptions that return their own unsubscribe function. No ipcRenderer,
// Node, or Electron API leaks past this file by design.
//
// Four of these are SYNCHRONOUS (sendSync): pkg, isDev, getLocale and getConfig. They block the
// renderer, which is only acceptable because each is read once during first render and a promise
// there would mean painting the wrong thing first — a wrong locale, or the light theme before the
// stored one arrives. Every other method is async, and a new one should be too.
//
// The non-obvious per-channel contracts: zoom:set returns the CLAMPED factor, so the caller must
// render what came back rather than what it sent; prefs:set has side effects beyond storing
// (applying the value is part of the call); downloads:set throws on a path it cannot use instead of
// reporting failure in its result; and relay:set answers with a code the renderer translates.
const { contextBridge, ipcRenderer, webUtils } = require('electron')

// Main refuses anything else outright (worker-entrypoints.js), so this is a boundary annotation and
// an earlier, clearer error — not a second security control: preload and main are not separated by
// a trust boundary. A literal because a sandboxed preload's `require` resolves only Electron
// builtins and cannot reach src/shared/contract; worker-entrypoints.test.js compares it against
// the contract.
const WORKER_SPECS = new Set(['/src/worker/main.js'])

contextBridge.exposeInMainWorld('bridge', {
  pkg: () => ipcRenderer.sendSync('pkg'),
  isDev: () => ipcRenderer.sendSync('app:isDev'),
  getLocale: () => ipcRenderer.sendSync('app:getLocale'),
  getPlatform: () => process.platform,
  getPathForFile: (file) => webUtils.getPathForFile(file),

  checkForUpdate: () => ipcRenderer.invoke('pear:checkForUpdate'),
  installUpdate: () => ipcRenderer.invoke('pear:installUpdate'),
  setUpdateMode: (mode) => ipcRenderer.invoke('pear:setUpdateMode', mode),
  getUpdateStatus: () => ipcRenderer.invoke('pear:updateStatus'),
  onUpdateStatus: (listener) => {
    const wrap = (_evt, status) => listener(status)
    ipcRenderer.on('pear:event:update-status', wrap)
    return () => ipcRenderer.removeListener('pear:event:update-status', wrap)
  },
  relaunch: () => ipcRenderer.invoke('app:relaunch'),
  quitToUpdate: () => ipcRenderer.invoke('app:quitToUpdate'),
  getUpdateCacheInfo: () => ipcRenderer.invoke('updater:cache-info'),
  pruneUpdateCache: () => ipcRenderer.invoke('updater:prune'),
  appVersion: () => ipcRenderer.invoke('pear:appVersion'),
  getChangelog: () => ipcRenderer.invoke('app:getChangelog'),
  getIdentityProtection: () => ipcRenderer.invoke('app:identityProtection'),
  retryIdentityUnlock: () => ipcRenderer.invoke('identity:retry-unlock'),
  setVerbose: (on) => ipcRenderer.invoke('app:setVerbose', on),
  getDiagnosticLogs: (opts) => ipcRenderer.invoke('diagnostics:logs', opts),
  getLastApplyError: (opts) => ipcRenderer.invoke('diagnostics:lastApplyError', opts),
  getNetOnline: () => ipcRenderer.invoke('net:online'),
  onNetOnlineChange: (listener) => {
    const wrap = (_evt, online) => listener(online)
    ipcRenderer.on('net:online', wrap)
    return () => ipcRenderer.removeListener('net:online', wrap)
  },

  onMainLog: (listener) => {
    const wrap = (_evt, payload) => listener(payload)
    ipcRenderer.on('main:log', wrap)
    return () => ipcRenderer.removeListener('main:log', wrap)
  },

  startWorker: (specifier) => WORKER_SPECS.has(specifier)
    ? ipcRenderer.invoke('pear:startWorker', specifier)
    : Promise.reject(new Error('unknown worker specifier: ' + specifier)),
  workerRestartable: () => ipcRenderer.invoke('pear:workerRestartable'),
  restartWorker: (specifier) => WORKER_SPECS.has(specifier)
    ? ipcRenderer.invoke('pear:restartWorker', specifier)
    : Promise.reject(new Error('unknown worker specifier: ' + specifier)),

  // The worker channels carry bytes, which arrive as a Uint8Array: a sandboxed preload has no Buffer.
  onWorkerIPC: (specifier, listener) => {
    const wrap = (_evt, data) => listener(data)
    const channel = 'pear:worker:ipc:' + specifier
    ipcRenderer.on(channel, wrap)
    return () => ipcRenderer.removeListener(channel, wrap)
  },

  onWorkerStdout: (specifier, listener) => {
    const wrap = (_evt, data) => listener(data)
    const channel = 'pear:worker:stdout:' + specifier
    ipcRenderer.on(channel, wrap)
    return () => ipcRenderer.removeListener(channel, wrap)
  },

  onWorkerStderr: (specifier, listener) => {
    const wrap = (_evt, data) => listener(data)
    const channel = 'pear:worker:stderr:' + specifier
    ipcRenderer.on(channel, wrap)
    return () => ipcRenderer.removeListener(channel, wrap)
  },

  onWorkerExit: (specifier, listener) => {
    const wrap = (_evt, code) => listener(typeof code === 'number' ? code : 0)
    const channel = 'pear:worker:exit:' + specifier
    ipcRenderer.on(channel, wrap)
    return () => ipcRenderer.removeListener(channel, wrap)
  },

  writeWorkerIPC: (specifier, data) => ipcRenderer.invoke('pear:worker:writeIPC:' + specifier, data),

  getWindowBounds: () => ipcRenderer.invoke('window:getBounds'),
  setWindowBounds: (bounds) => ipcRenderer.invoke('window:setBounds', bounds),

  getZoom: () => ipcRenderer.invoke('zoom:get'),
  setZoom: (factor) => ipcRenderer.invoke('zoom:set', factor),

  setTheme: (mode, family) => ipcRenderer.invoke('theme:set', mode, family),

  browseDownloadFolder: (defaultPath) => ipcRenderer.invoke('downloads:browse', defaultPath),

  browseShareFolder: () => ipcRenderer.invoke('share:browseFolder'),
  browseShareFile: () => ipcRenderer.invoke('share:browseFile'),
  browseBackupFolder: (defaultPath) => ipcRenderer.invoke('backup:browse', defaultPath),
  inspectBackupFolder: (folder) => ipcRenderer.invoke('backup:inspect', folder),
  applyRestoredSettings: (json) => ipcRenderer.invoke('backup:apply-settings', json),
  onZoomChanged: (listener) => {
    const wrap = (_evt, factor) => listener(factor)
    ipcRenderer.on('pear:event:zoom-changed', wrap)
    return () => ipcRenderer.removeListener('pear:event:zoom-changed', wrap)
  },

  notify: (spec) => ipcRenderer.invoke('notify:show', spec),
  isWindowFocused: () => ipcRenderer.invoke('notify:isWindowFocused'),
  focusWindow: () => ipcRenderer.invoke('notify:focus'),
  closeNotification: (id) => ipcRenderer.invoke('notify:close', id),
  showInFolder: (target) => ipcRenderer.invoke('shell:showInFolder', target),
  onNotificationClick: (listener) => {
    const wrap = (_evt, data) => listener(data)
    ipcRenderer.on('notify:click', wrap)
    return () => ipcRenderer.removeListener('notify:click', wrap)
  },

  getPrefs: () => ipcRenderer.invoke('prefs:get'),
  setPrefs: (partial) => ipcRenderer.invoke('prefs:set', partial),
  getServiceStatus: () => ipcRenderer.invoke('service:status'),
  setService: (on) => ipcRenderer.invoke('service:set', on),
  getConfig: () => ipcRenderer.sendSync('config:get'),
  setConfig: (patch) => ipcRenderer.invoke('config:set', patch),
  parseRelayInput: (input) => ipcRenderer.invoke('relay:parse', input),
  setRelay: (payload) => ipcRenderer.invoke('relay:set', payload),
  setTrayLabels: (labels) => ipcRenderer.invoke('tray:setLabels', labels),
  menuContextChanged: (ctx) => ipcRenderer.invoke('menu:context-changed', ctx),
  onFirstHideNotice: (listener) => {
    const wrap = (_evt, data) => listener(data)
    ipcRenderer.on('pear:event:first-hide-notice', wrap)
    return () => ipcRenderer.removeListener('pear:event:first-hide-notice', wrap)
  },
  onHiddenToTray: (listener) => {
    const wrap = () => listener()
    ipcRenderer.on('pear:event:hidden-to-tray', wrap)
    return () => ipcRenderer.removeListener('pear:event:hidden-to-tray', wrap)
  },
  onKeyboardCommand: (listener) => {
    const wrap = (_evt, id) => listener(id)
    ipcRenderer.on('keyboard:command', wrap)
    return () => ipcRenderer.removeListener('keyboard:command', wrap)
  },

  deepLink: {
    subscribe: (listener) => {
      const wrap = (_evt, payload) => listener(payload)
      ipcRenderer.on('deeplink', wrap)
      ipcRenderer.invoke('deeplink:flush').then((queued) => {
        for (const link of queued) listener(link)
      }).catch((err) => console.error('deeplink:flush failed:', err))
      return () => ipcRenderer.removeListener('deeplink', wrap)
    },
  },
})
