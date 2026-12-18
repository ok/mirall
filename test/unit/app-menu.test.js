import test from 'brittle'
import { buildAppMenuTemplate, buildTrayTemplate } from '../../src/main/menu.js'

const noop = () => {}
const allHandlers = {
  openAbout: noop,
  openSettings: noop,
  newSpace: noop,
  joinSpace: noop,
  addFiles: noop,
  addFolder: noop,
  invite: noop,
  navBack: noop,
  navHome: noop,
  openProfile: noop,
  openActivityLog: noop,
  openTransfers: noop,
  openSpace: noop,
  openPalette: noop,
  showShortcuts: noop,
  whatsNew: noop,
  sendFeedback: noop,
  openDocs: noop,
  openOrganization: noop,
  openConsole: noop,
  zoomIn: noop,
  zoomOut: noop,
  zoomReset: noop,
}

const baseOpts = { isDev: false, inSpace: false, appName: 'Mirall', handlers: allHandlers }

function topLabels(template) {
  return template.map((t) => t.label || t.role)
}

function topRoles(template) {
  return template.map((t) => t.role || null)
}

function find(template, label) {
  return template.find((t) => t.label === label || t.role === label)
}

function findInSubmenu(submenu, label) {
  return submenu.find((t) => t.label === label || t.role === label)
}

test('darwin: app submenu, windowMenu, services/hide present', (t) => {
  const tpl = buildAppMenuTemplate({ ...baseOpts, platform: 'darwin' })
  const labels = topLabels(tpl)
  const roles = topRoles(tpl)
  t.is(labels[0], 'Mirall', 'first submenu is app menu')
  t.ok(labels.includes('File'), 'File present')
  t.ok(roles.includes('editMenu'), 'Edit role present')
  t.ok(labels.includes('View'), 'View present')
  t.ok(roles.includes('windowMenu'), 'Window role present on mac')
  t.ok(roles.includes('help'), 'Help role present')

  const appMenu = find(tpl, 'Mirall').submenu
  t.ok(findInSubmenu(appMenu, 'services'), 'services in app menu')
  t.ok(findInSubmenu(appMenu, 'hide'), 'hide in app menu')
  t.ok(findInSubmenu(appMenu, 'hideOthers'), 'hideOthers in app menu')
  t.ok(findInSubmenu(appMenu, 'unhide'), 'unhide in app menu')
  t.ok(findInSubmenu(appMenu, 'About Mirall'), 'About item in app menu')

  const help = find(tpl, 'help').submenu
  t.absent(findInSubmenu(help, 'About Mirall'), 'no About in Help on mac (it lives in app menu)')
})

test('win32 / linux: no mac-only roles, About in Help', (t) => {
  for (const platform of ['win32', 'linux']) {
    const tpl = buildAppMenuTemplate({ ...baseOpts, platform })
    const labels = topLabels(tpl)
    const roles = topRoles(tpl)
    t.absent(labels.includes('Mirall'), `${platform}: no app submenu`)
    t.absent(roles.includes('windowMenu'), `${platform}: no windowMenu role`)
    t.ok(labels.includes('File'), `${platform}: File present`)
    t.ok(roles.includes('editMenu'), `${platform}: Edit role present`)
    t.ok(labels.includes('View'), `${platform}: View present`)
    t.ok(roles.includes('help'), `${platform}: Help present`)

    const file = find(tpl, 'File').submenu
    t.ok(findInSubmenu(file, 'Preferences…'), `${platform}: Preferences moves to File menu`)

    const help = find(tpl, 'help').submenu
    t.ok(findInSubmenu(help, 'About Mirall'), `${platform}: About present in Help`)
  }
})

test('clicking About Mirall calls the openAbout handler on every platform', (t) => {
  for (const [platform, menu] of [['darwin', 'Mirall'], ['win32', 'help'], ['linux', 'help']]) {
    let opened = 0
    const handlers = { ...allHandlers, openAbout: () => { opened++ } }
    const submenu = find(buildAppMenuTemplate({ ...baseOpts, platform, handlers }), menu).submenu
    findInSubmenu(submenu, 'About Mirall').click()
    t.is(opened, 1, `${platform}: About invoked openAbout once`)
  }
})

test('Help submenu always carries the cross-platform items', (t) => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const tpl = buildAppMenuTemplate({ ...baseOpts, platform })
    const help = find(tpl, 'help').submenu
    t.ok(findInSubmenu(help, "What's New…"), `${platform}: What's New present`)
    t.ok(findInSubmenu(help, 'Documentation'), `${platform}: Documentation present`)
    t.ok(findInSubmenu(help, 'Send Feedback…'), `${platform}: Send Feedback present`)
  }
})

test('Help submenu does NOT carry reveal-folder or check-for-updates items', (t) => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const tpl = buildAppMenuTemplate({ ...baseOpts, platform })
    const help = find(tpl, 'help').submenu
    t.absent(findInSubmenu(help, 'Reveal Downloads Folder'), `${platform}: no Reveal Downloads`)
    t.absent(findInSubmenu(help, 'Reveal Storage Folder'), `${platform}: no Reveal Storage`)
    t.absent(findInSubmenu(help, 'Check for Updates…'), `${platform}: no Check for Updates in Help`)
  }
  const mac = buildAppMenuTemplate({ ...baseOpts, platform: 'darwin' })
  const appMenu = find(mac, 'Mirall').submenu
  t.absent(findInSubmenu(appMenu, 'Check for Updates…'), 'no Check for Updates in mac app menu either')
})

test('Reload / Force Reload visible only in dev; DevTools always visible', (t) => {
  const prod = buildAppMenuTemplate({ ...baseOpts, platform: 'darwin', isDev: false })
  const prodView = find(prod, 'View').submenu
  t.absent(findInSubmenu(prodView, 'reload'), 'no Reload in prod')
  t.absent(findInSubmenu(prodView, 'forceReload'), 'no Force Reload in prod')
  t.ok(findInSubmenu(prodView, 'toggleDevTools'), 'DevTools in prod')

  const dev = buildAppMenuTemplate({ ...baseOpts, platform: 'darwin', isDev: true })
  const devView = find(dev, 'View').submenu
  t.ok(findInSubmenu(devView, 'reload'), 'Reload in dev')
  t.ok(findInSubmenu(devView, 'forceReload'), 'Force Reload in dev')
  t.ok(findInSubmenu(devView, 'toggleDevTools'), 'DevTools in dev')
})

test('View submenu has the zoom items and their chords', (t) => {
  const tpl = buildAppMenuTemplate({ ...baseOpts, platform: 'darwin' })
  const view = find(tpl, 'View').submenu
  const chords = { 'Zoom In': 'CmdOrCtrl+Plus', 'Zoom Out': 'CmdOrCtrl+-', 'Actual Size': 'CmdOrCtrl+0' }
  for (const [label, accelerator] of Object.entries(chords)) {
    const item = findInSubmenu(view, label)
    t.ok(item, `${label} item present`)
    t.is(item.accelerator, accelerator, `${label} shows ${accelerator}`)
  }
  t.ok(findInSubmenu(view, 'togglefullscreen'), 'togglefullscreen role present')
  t.ok(findInSubmenu(view, 'Back'), 'Back item present')
  t.ok(findInSubmenu(view, 'Home'), 'Home item present')
})

// REGRESSION (FIX-219: the zoom items carried Electron's zoomIn/zoomOut/resetZoom roles, which
// write webContents.zoomLevel behind main's back — the factor was never persisted, no
// zoom-changed event was emitted, and main's cached factor went stale). The items must dispatch
// through the handlers, and must not register their chord a second time on Windows/Linux, where
// the window's own key handler already applies one step per press.
test('REGRESSION (FIX-219): zoom items call the handlers instead of the Electron roles', (t) => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const calls = []
    const handlers = {
      ...allHandlers,
      zoomIn: () => calls.push('in'),
      zoomOut: () => calls.push('out'),
      zoomReset: () => calls.push('reset'),
    }
    const view = find(buildAppMenuTemplate({ ...baseOpts, platform, handlers }), 'View').submenu
    for (const [label, expected] of [['Zoom In', 'in'], ['Zoom Out', 'out'], ['Actual Size', 'reset']]) {
      const item = findInSubmenu(view, label)
      t.absent(item.role, `${platform}: ${label} carries no Electron role`)
      t.is(item.registerAccelerator, false, `${platform}: ${label} does not register its chord`)
      item.click()
      t.is(calls.at(-1), expected, `${platform}: ${label} invoked the ${expected} handler`)
    }
  }
  const roles = ['zoomIn', 'zoomOut', 'resetZoom']
  const view = find(buildAppMenuTemplate({ ...baseOpts, platform: 'darwin' }), 'View').submenu
  for (const role of roles) t.absent(findInSubmenu(view, role), `no ${role} role in the View menu`)
})

test('View submenu exposes Profile, Activity Log and Transfers with their chords', (t) => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const view = find(buildAppMenuTemplate({ ...baseOpts, platform }), 'View').submenu
    const profile = findInSubmenu(view, 'Profile')
    const activity = findInSubmenu(view, 'Activity Log')
    const transfers = findInSubmenu(view, 'Transfers')
    t.ok(profile, `${platform}: Profile item present`)
    t.ok(activity, `${platform}: Activity Log item present`)
    t.ok(transfers, `${platform}: Transfers item present`)
    t.is(profile.accelerator, 'CmdOrCtrl+Shift+P', `${platform}: Profile bound to mod+shift+P`)
    t.is(activity.accelerator, 'CmdOrCtrl+Shift+L', `${platform}: Activity Log bound to mod+shift+L`)
    t.is(transfers.accelerator, 'CmdOrCtrl+Shift+T', `${platform}: Transfers bound to mod+shift+T`)
  }
})

test('the Activity Log Find chord stays out of the native menu', (t) => {
  // mod+F is scoped to the Activity Log, so a menu accelerator would claim it
  // app-wide and fire the command on screens that have nothing to search.
  const json = JSON.stringify(buildAppMenuTemplate({ ...baseOpts, platform: 'darwin' }))
  t.absent(json.includes('CmdOrCtrl+F'), 'no global Find accelerator')
})

test('Go to Favorite lists the favorites it is given and binds them to mod+1..9', (t) => {
  const spaces = Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, name: `Space ${i}` }))
  const view = find(buildAppMenuTemplate({ ...baseOpts, platform: 'darwin', spaces }), 'View').submenu
  const go = findInSubmenu(view, 'Go to Favorite')
  t.ok(go, 'Go to Favorite submenu present')
  t.is(go.submenu.length, 9, 'only the first nine spaces get a chord')
  t.is(go.submenu[0].label, 'Space 0', 'first item is the first space')
  t.is(go.submenu[0].accelerator, 'CmdOrCtrl+1', 'first space bound to mod+1')
  t.is(go.submenu[8].accelerator, 'CmdOrCtrl+9', 'ninth space bound to mod+9')
})

test('Go to Favorite is omitted with no favorites and escapes Windows mnemonics', (t) => {
  const empty = find(buildAppMenuTemplate({ ...baseOpts, platform: 'darwin' }), 'View').submenu
  t.absent(findInSubmenu(empty, 'Go to Favorite'), 'no empty submenu when there are no favorites')

  const view = find(buildAppMenuTemplate({ ...baseOpts, platform: 'win32', spaces: [{ id: 'a', name: 'R&D' }] }), 'View').submenu
  t.is(findInSubmenu(view, 'Go to Favorite').submenu[0].label, 'R&&D', 'a lone & is escaped so it renders')
})

test('inSpace: false → Add Files / Add Folder / Invite disabled', (t) => {
  const tpl = buildAppMenuTemplate({ ...baseOpts, platform: 'darwin', inSpace: false })
  const file = find(tpl, 'File').submenu
  t.is(findInSubmenu(file, 'Add Files…').enabled, false, 'Add Files disabled')
  t.is(findInSubmenu(file, 'Add Folder…').enabled, false, 'Add Folder disabled')
  t.is(findInSubmenu(file, 'Invite People…').enabled, false, 'Invite disabled')
})

test('inSpace: true → Add Files / Add Folder / Invite enabled', (t) => {
  const tpl = buildAppMenuTemplate({ ...baseOpts, platform: 'darwin', inSpace: true })
  const file = find(tpl, 'File').submenu
  t.is(findInSubmenu(file, 'Add Files…').enabled, true, 'Add Files enabled')
  t.is(findInSubmenu(file, 'Add Folder…').enabled, true, 'Add Folder enabled')
  t.is(findInSubmenu(file, 'Invite People…').enabled, true, 'Invite enabled')
})

test('win32 / linux: File menu ends with Quit (Ctrl+Q), no Close Window', (t) => {
  for (const platform of ['win32', 'linux']) {
    const tpl = buildAppMenuTemplate({ ...baseOpts, platform, appName: 'Mirall' })
    const file = find(tpl, 'File').submenu
    const quit = findInSubmenu(file, 'quit')
    t.ok(quit, `${platform}: Quit item present`)
    t.is(quit.label, 'Quit Mirall', `${platform}: Quit label uses appName`)
    t.is(quit.accelerator, 'CmdOrCtrl+Q', `${platform}: Quit bound to Ctrl+Q`)
    t.absent(findInSubmenu(file, 'close'), `${platform}: no Close Window in File menu`)
  }
})

test('darwin: File keeps Close Window; Quit stays in app menu', (t) => {
  const tpl = buildAppMenuTemplate({ ...baseOpts, platform: 'darwin' })
  const file = find(tpl, 'File').submenu
  t.ok(findInSubmenu(file, 'close'), 'Close Window present in mac File menu')
  t.absent(findInSubmenu(file, 'quit'), 'no Quit in mac File menu')
  const appMenu = find(tpl, 'Mirall').submenu
  t.ok(findInSubmenu(appMenu, 'quit'), 'Quit remains in mac app menu')
})

test('appName flows into About item and app submenu label', (t) => {
  const tpl = buildAppMenuTemplate({ ...baseOpts, platform: 'darwin', appName: 'Acme' })
  t.is(tpl[0].label, 'Acme', 'top-level app menu uses appName')
  const appMenu = tpl[0].submenu
  t.ok(findInSubmenu(appMenu, 'About Acme'), 'About item uses appName')

  const winLinux = buildAppMenuTemplate({ ...baseOpts, platform: 'win32', appName: 'Acme' })
  const help = find(winLinux, 'help').submenu
  t.ok(findInSubmenu(help, 'About Acme'), 'About in Help uses appName')
})

const organizationSubmenu = (tpl, parent) => findInSubmenu(find(tpl, parent).submenu, 'Organization')?.submenu.map((item) => item.label)

test('an unmanaged install has no Organization item on any platform', (t) => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const tpl = buildAppMenuTemplate({ ...baseOpts, platform })
    for (const top of tpl) t.absent((top.submenu ?? []).some?.((item) => item.label === 'Organization'), `${platform}: ${top.label ?? top.role}`)
  }
})

test('a managed install has Organization directly after Preferences: app menu on macOS, File elsewhere', (t) => {
  const organization = { name: 'Acme GmbH', hasConsole: true }
  for (const [platform, parent] of [['darwin', 'Mirall'], ['win32', 'File'], ['linux', 'File']]) {
    const tpl = buildAppMenuTemplate({ ...baseOpts, platform, organization })
    const labels = find(tpl, parent).submenu.map((item) => item.label)
    t.is(labels.indexOf('Organization'), labels.indexOf('Preferences…') + 1, `${platform}: beside Preferences`)
    t.alike(organizationSubmenu(tpl, parent), ['Managed by Acme GmbH…', 'Mirall Console for Administrators'], `${platform}: the page, then the Console`)
  }
  const mac = buildAppMenuTemplate({ ...baseOpts, platform: 'darwin', organization })
  t.absent(findInSubmenu(find(mac, 'File').submenu, 'Organization'), 'not repeated in File on macOS')
})

test('the Console item is absent when the organization names no Console address', (t) => {
  const tpl = buildAppMenuTemplate({ ...baseOpts, platform: 'darwin', organization: { name: 'Acme GmbH', hasConsole: false } })
  t.alike(organizationSubmenu(tpl, 'Mirall'), ['Managed by Acme GmbH…'])
})

test('the Organization items run their handlers, and an ampersand in the name is not a mnemonic', (t) => {
  const ran = []
  const handlers = { ...allHandlers, openOrganization: () => ran.push('page'), openConsole: () => ran.push('console') }
  const tpl = buildAppMenuTemplate({ ...baseOpts, handlers, platform: 'win32', organization: { name: 'R&D', hasConsole: true } })
  const submenu = findInSubmenu(find(tpl, 'File').submenu, 'Organization').submenu
  t.is(submenu[0].label, 'Managed by R&&D…')
  for (const item of submenu) item.click()
  t.alike(ran, ['page', 'console'])
})

// With the login service on, a plain quit leaves sharing running, so stopping it is a command of its
// own, where Quit is found.
const labelsOf = (template, top) => template.find((t) => (t.label || t.role) === top).submenu.map((i) => i.label || i.role || i.type)

test('"Stop Sharing and Quit" sits directly above Quit while the login service is on, and nowhere without it', (t) => {
  for (const [platform, top] of [['darwin', 'Mirall'], ['linux', 'File'], ['win32', 'File']]) {
    let stopped = 0
    const on = buildAppMenuTemplate({ ...baseOpts, platform, handlers: { ...allHandlers, stopSharingAndQuit: () => { stopped++ } }, sharingService: true })
    const items = labelsOf(on, top)
    t.is(items.at(-2), 'Stop Sharing and Quit', platform)
    t.ok(/quit/i.test(items.at(-1)), platform + ': Quit stays last')
    on.find((x) => (x.label || x.role) === top).submenu.at(-2).click()
    t.is(stopped, 1)
    const off = buildAppMenuTemplate({ ...baseOpts, platform, handlers: allHandlers })
    t.absent(labelsOf(off, top).includes('Stop Sharing and Quit'), platform + ': not shown with the service off')
  }
})

// The fault screen's advice names this command in the app's language, so both menus show it in that
// language: the one item of the app menu that is not English everywhere.
test('the app menu shows "Stop Sharing and Quit" under the label it is given, and the tray shows it above Quit only with the service on', (t) => {
  const german = buildAppMenuTemplate({ ...baseOpts, platform: 'win32', handlers: allHandlers, sharingService: true, stopSharingLabel: 'Freigabe stoppen und beenden' })
  t.is(labelsOf(german, 'File').at(-2), 'Freigabe stoppen und beenden')

  const labels = { show: 'Show Mirall', settings: 'Settings…', stopSharingQuit: 'Stop Sharing and Quit', quit: 'Quit Mirall' }
  let stopped = 0
  const handlers = { show: noop, openSettings: noop, quit: noop, stopSharingAndQuit: () => { stopped++ } }
  const on = buildTrayTemplate({ labels, sharingService: true, handlers })
  t.alike(on.map((i) => i.label || i.type), ['Show Mirall', 'Settings…', 'separator', 'Stop Sharing and Quit', 'Quit Mirall'])
  on.at(-2).click()
  t.is(stopped, 1)
  t.alike(buildTrayTemplate({ labels, handlers }).map((i) => i.label || i.type), ['Show Mirall', 'Settings…', 'separator', 'Quit Mirall'])
})
