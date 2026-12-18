// The tray and the application menu — the two surfaces the renderer does not draw.
//
// Both are rebuilt rather than mutated: Electron's Menu is immutable once set, so a label change,
// a locale change or a space appearing means a new menu. revealWindow and targetWindow are
// injected because a menu item acts on the window, and the window knows nothing about menus.

const path = require('path')
const { app, Menu, Tray, ipcMain, nativeImage } = require('electron')
const { isMac, isWindows } = require('which-runtime')
const { getPrefs } = require('./prefs.js')
const { markQuitting } = require('./quit-state.js')
const { buildAppMenuTemplate, buildTrayTemplate, STOP_SHARING_LABEL } = require('./menu.js')

const trayLabels = { show: 'Show Mirall', settings: 'Settings…', stopSharingQuit: STOP_SHARING_LABEL, quit: 'Quit Mirall', tooltip: 'Mirall' }
let tray = null
let menuCtx = { inSpace: false, spaces: [], organization: null }

let revealWindow = null
let targetWindow = null
let zoomByDirection = null
let appName = null
let isDev = false
// The login service as the menus need it: whether it is on, and the command that stops sharing and
// quits. Both menus show that command only while it is on.
let sharingService = { on: () => false, stopAndQuit: () => {} }

function initMenus(deps) {
  sharingService = deps.sharingService ?? sharingService
  revealWindow = deps.revealWindow
  targetWindow = deps.targetWindow
  zoomByDirection = deps.zoomByDirection
  appName = deps.appName
  isDev = deps.isDev
}

function trayIconPath() {
  if (isMac) return path.join(__dirname, '..', '..', 'resources', 'tray', 'mirallTrayTemplate.png')
  if (isWindows) return path.join(__dirname, '..', '..', 'resources', 'tray', 'tray.ico')
  return path.join(__dirname, '..', '..', 'resources', 'tray', 'tray.png')
}

function buildTrayMenu() {
  return Menu.buildFromTemplate(buildTrayTemplate({
    labels: trayLabels,
    sharingService: sharingService.on(),
    handlers: {
      show: () => { revealWindow().catch((err) => console.error('revealWindow failed:', err)) },
      openSettings: () => {
        revealWindow()
          .then(() => sendKeyboardCommand('settings.open'))
          .catch((err) => console.error('settings reveal failed:', err))
      },
      stopSharingAndQuit: () => sharingService.stopAndQuit(),
      quit: () => { markQuitting(); app.quit() },
    },
  }))
}

function createTray() {
  if (tray) return tray
  const img = nativeImage.createFromPath(trayIconPath())
  if (img.isEmpty()) {
    console.error('tray icon not found:', trayIconPath())
    return null
  }
  if (isMac) img.setTemplateImage(true)
  tray = new Tray(img)
  tray.setToolTip(trayLabels.tooltip)
  tray.setContextMenu(buildTrayMenu())
  if (!isMac) tray.on('click', () => { revealWindow().catch((err) => console.error('revealWindow failed:', err)) })
  if (isWindows) tray.on('double-click', () => { revealWindow().catch((err) => console.error('revealWindow failed:', err)) })
  return tray
}

function refreshTrayMenu() {
  if (!tray) return
  tray.setToolTip(trayLabels.tooltip)
  tray.setContextMenu(buildTrayMenu())
}

function destroyTray() {
  if (!tray) return
  tray.destroy()
  tray = null
}

function sendKeyboardCommand(id, win = targetWindow()) {
  if (!win || win.isDestroyed()) return
  win.webContents.send('keyboard:command', id)
}

function buildAppMenu() {
  const send = (id) => () => sendKeyboardCommand(id)
  const template = buildAppMenuTemplate({
    platform: process.platform,
    isDev,
    inSpace: menuCtx.inSpace,
    spaces: menuCtx.spaces,
    organization: menuCtx.organization,
    sharingService: sharingService.on(),
    stopSharingLabel: trayLabels.stopSharingQuit,
    appName,
    handlers: {
      stopSharingAndQuit: () => sharingService.stopAndQuit(),
      openAbout: send('about.open'),
      openProfile: send('profile.open'),
      openActivityLog: send('activity.open'),
      openTransfers: send('transfers.open'),
      openSpace: (spaceId) => sendKeyboardCommand(`space.open.${spaceId}`),
      openSettings: send('settings.open'),
      newSpace: send('space.new'),
      joinSpace: send('space.join'),
      addFiles: send('space.addFiles'),
      addFolder: send('space.addFolder'),
      invite: send('space.invite'),
      navBack: send('nav.back'),
      navHome: send('nav.home'),
      openPalette: send('palette.open'),
      showShortcuts: send('shortcuts.show'),
      whatsNew: send('help.whatsNew'),
      sendFeedback: send('help.feedback'),
      openDocs: send('help.docs'),
      openOrganization: send('organization.open'),
      openConsole: send('organization.console'),
      zoomIn: () => zoomByDirection('in'),
      zoomOut: () => zoomByDirection('out'),
      zoomReset: () => zoomByDirection('reset'),
    },
  })
  return Menu.buildFromTemplate(template)
}

function refreshAppMenu() {
  Menu.setApplicationMenu(buildAppMenu())
}

function applyAppMenuVisibility(win) {
  if (isMac || !win || win.isDestroyed()) return
  const autoHide = !!getPrefs().appMenuAutoHide
  win.setAutoHideMenuBar(autoHide)
  win.setMenuBarVisibility(!autoHide)
}

function registerMenus() {
  ipcMain.handle('menu:context-changed', (_evt, ctx) => {
    const inSpace = !!(ctx && ctx.inSpace)
    const spaces = Array.isArray(ctx && ctx.spaces) ? ctx.spaces : []
    const sameSpaces = spaces.length === menuCtx.spaces.length &&
      spaces.every((s, i) => s.id === menuCtx.spaces[i].id && s.name === menuCtx.spaces[i].name)
    const organization = typeof ctx?.organization?.name === 'string'
      ? { name: ctx.organization.name, hasConsole: ctx.organization.hasConsole === true }
      : null
    const sameOrganization = organization?.name === menuCtx.organization?.name &&
      organization?.hasConsole === menuCtx.organization?.hasConsole
    if (inSpace === menuCtx.inSpace && sameSpaces && sameOrganization) return
    menuCtx = { inSpace, spaces, organization }
    refreshAppMenu()
  })

  ipcMain.handle('tray:setLabels', (_evt, labels) => {
    if (!labels || typeof labels !== 'object') return
    if (typeof labels.show === 'string' && labels.show.length > 0) trayLabels.show = labels.show
    if (typeof labels.settings === 'string' && labels.settings.length > 0) trayLabels.settings = labels.settings
    if (typeof labels.quit === 'string' && labels.quit.length > 0) trayLabels.quit = labels.quit
    // The app menu shows this one label too, so it follows the language with the tray.
    if (typeof labels.stopSharingQuit === 'string' && labels.stopSharingQuit.length > 0 && labels.stopSharingQuit !== trayLabels.stopSharingQuit) {
      trayLabels.stopSharingQuit = labels.stopSharingQuit
      refreshAppMenu()
    }
    if (typeof labels.tooltip === 'string' && labels.tooltip.length > 0) trayLabels.tooltip = labels.tooltip
    refreshTrayMenu()
  })
}

module.exports = {
  initMenus,
  registerMenus,
  createTray,
  destroyTray,
  refreshTrayMenu,
  refreshAppMenu,
  applyAppMenuVisibility,
  sendKeyboardCommand,
}
