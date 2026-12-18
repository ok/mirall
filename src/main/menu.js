// Native application menu template — a pure function of platform + UI context
// (inSpace gates the space-scoped items, organization adds its item) so it is testable without
// Electron.
// Menu items don't act directly: their handlers dispatch keyboard-command ids
// that main forwards to the renderer (see sendKeyboardCommand in main.js).
// Windows menus read a lone '&' as a mnemonic marker; '&&' renders one.
const menuLabel = (name) => String(name ?? '').replace(/&/g, '&&')

const STOP_SHARING_LABEL = 'Stop Sharing and Quit'

// The tray's menu. "Stop Sharing and Quit" sits directly above Quit, as in the app menu, and only
// while the login service is on.
function buildTrayTemplate({ labels, sharingService = false, handlers }) {
  return [
    { label: labels.show, click: handlers.show },
    { label: labels.settings, accelerator: 'CmdOrCtrl+,', registerAccelerator: false, click: handlers.openSettings },
    { type: 'separator' },
    ...(sharingService ? [{ label: labels.stopSharingQuit, click: handlers.stopSharingAndQuit }] : []),
    { label: labels.quit, click: handlers.quit },
  ]
}

// Only while an organization manages this install, beside Preferences on every platform. A menu
// item has no description, so the labels name the organization and who the Console is for.
function organizationItems(organization, handlers) {
  if (!organization) return []
  const submenu = [{ label: `Managed by ${menuLabel(organization.name)}…`, click: handlers.openOrganization }]
  if (organization.hasConsole) submenu.push({ label: 'Mirall Console for Administrators', click: handlers.openConsole })
  return [{ label: 'Organization', submenu }]
}

function buildAppMenuTemplate({ platform, isDev, inSpace, spaces = [], organization = null, sharingService = false, stopSharingLabel = STOP_SHARING_LABEL, appName, handlers }) {
  const isMac = platform === 'darwin'
  // Only while the login service is on: a plain quit then leaves sharing running, and this is the
  // command that stops it. With the service off, Quit already does.
  // The one item of this menu that carries the app's language: the fault screen's advice names it,
  // and must name what the menu shows.
  const stopSharing = sharingService ? [{ label: menuLabel(stopSharingLabel), click: handlers.stopSharingAndQuit }] : []
  const template = []

  if (isMac) {
    template.push({
      label: appName,
      submenu: [
        { label: `About ${appName}`, click: handlers.openAbout },
        { type: 'separator' },
        { label: 'Preferences…', accelerator: 'Cmd+,', click: handlers.openSettings },
        ...organizationItems(organization, handlers),
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        ...stopSharing,
        { role: 'quit' },
      ],
    })
  }

  const fileSubmenu = [
    { label: 'New Space', accelerator: 'CmdOrCtrl+N', click: handlers.newSpace },
    { label: 'Join Space', accelerator: 'CmdOrCtrl+J', click: handlers.joinSpace },
    { type: 'separator' },
    { label: 'Add Files…', accelerator: 'CmdOrCtrl+U', enabled: inSpace, click: handlers.addFiles },
    { label: 'Add Folder…', accelerator: 'CmdOrCtrl+Shift+U', enabled: inSpace, click: handlers.addFolder },
    { label: 'Invite People…', enabled: inSpace, click: handlers.invite },
  ]
  if (!isMac) {
    fileSubmenu.push(
      { type: 'separator' },
      { label: 'Preferences…', accelerator: 'CmdOrCtrl+,', click: handlers.openSettings },
      ...organizationItems(organization, handlers),
    )
  }
  fileSubmenu.push(
    { type: 'separator' },
    ...(isMac ? [{ role: 'close' }] : [...stopSharing, { role: 'quit', label: `Quit ${appName}`, accelerator: 'CmdOrCtrl+Q' }]),
  )
  template.push({ label: 'File', submenu: fileSubmenu })

  template.push({ role: 'editMenu' })

  const viewSubmenu = [
    { label: 'Back', accelerator: 'CmdOrCtrl+Left', click: handlers.navBack },
    { label: 'Home', accelerator: isMac ? 'Cmd+Shift+H' : 'Ctrl+H', click: handlers.navHome },
    { label: 'Profile', accelerator: 'CmdOrCtrl+Shift+P', click: handlers.openProfile },
    { label: 'Activity Log', accelerator: 'CmdOrCtrl+Shift+L', click: handlers.openActivityLog },
    { label: 'Transfers', accelerator: 'CmdOrCtrl+Shift+T', click: handlers.openTransfers },
  ]
  // macOS hands ⌘1-9 to Chromium's own tab accelerators before the webContents sees
  // them — neither the renderer's keydown listener nor before-input-event ever fires
  // (measured). A menu key equivalent is matched earlier, so the native menu is the
  // only place this chord can live. It doubles as the discoverable form of it.
  if (spaces.length > 0) {
    viewSubmenu.push({
      label: 'Go to Favorite',
      submenu: spaces.slice(0, 9).map((space, i) => ({
        label: menuLabel(space.name),
        accelerator: `CmdOrCtrl+${i + 1}`,
        click: () => handlers.openSpace(space.id),
      })),
    })
  }
  viewSubmenu.push(
    { type: 'separator' },
    { label: 'Command Palette', accelerator: 'CmdOrCtrl+K', click: handlers.openPalette },
    { label: 'Keyboard Shortcuts', accelerator: 'CmdOrCtrl+/', click: handlers.showShortcuts },
    { type: 'separator' },
    // Zoom is a click handler, not Electron's zoomIn/zoomOut/resetZoom role: a role writes
    // webContents.zoomLevel directly, which persists nothing and tells main nothing, so the
    // factor is lost on quit. registerAccelerator keeps the chord displayed but unregistered on
    // Windows/Linux (it is a no-op on macOS, where the window's key handler already claims the
    // chord first), so one press applies exactly one step.
    { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', registerAccelerator: false, click: handlers.zoomIn },
    { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', registerAccelerator: false, click: handlers.zoomOut },
    { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', registerAccelerator: false, click: handlers.zoomReset },
    { type: 'separator' },
    { role: 'togglefullscreen' },
    { type: 'separator' },
    { role: 'toggleDevTools' },
  )
  if (isDev) {
    viewSubmenu.push(
      { role: 'reload' },
      { role: 'forceReload' },
    )
  }
  template.push({ label: 'View', submenu: viewSubmenu })

  if (isMac) template.push({ role: 'windowMenu' })

  const helpSubmenu = [
    { label: "What's New…", click: handlers.whatsNew },
    { label: 'Documentation', click: handlers.openDocs },
    { type: 'separator' },
    { label: 'Send Feedback…', click: handlers.sendFeedback },
  ]
  if (!isMac) {
    helpSubmenu.push(
      { type: 'separator' },
      { label: `About ${appName}`, click: handlers.openAbout },
    )
  }
  template.push({ role: 'help', label: 'Help', submenu: helpSubmenu })

  return template
}

module.exports = { buildAppMenuTemplate, buildTrayTemplate, STOP_SHARING_LABEL }
