// The window description-probe.mjs reads: one button whose description exists only through
// aria-describedby. Shown inactive and behind the user's windows, as the app's own background
// hook does, so probing never takes the desktop.
const { app, BrowserWindow, desktopCapturer } = require('electron')

const [name, description, userData] = process.argv.slice(2)
app.setPath('userData', userData)

const page = `<title>Mirall harness check</title>
<button aria-label="${name}" aria-describedby="about"><span id="about">${description}</span></button>`

app.whenReady().then(async () => {
  app.setAccessibilitySupportEnabled(true)
  const win = new BrowserWindow({ width: 320, height: 160, show: false, webPreferences: { backgroundThrottling: false } })
  await win.loadURL(`data:text/html,${encodeURIComponent(page)}`)
  win.showInactive()
  const own = win.getMediaSourceId()
  const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } })
  const bottom = sources.filter((s) => s.id !== own).at(-1)
  if (bottom) win.moveAbove(bottom.id)
})
