// Background mode's promise about the desktop: a test window opens behind the user's windows and never
// comes to the front of one. `ids` lists every on-screen window front to back, `ours` the test windows.

const foreignIn = (ids, ours) => ids.filter((id) => !ours.has(id))

// The app opens a test window above the bottom-most window only, so at most one of the user's is below.
export function opensBehind({ own, ids }, ours) {
  const at = ids.indexOf(own)
  return at < 0 || foreignIn(ids.slice(at + 1), ours).length <= 1
}

export function windowsInFront({ own, ids }) {
  return ids.slice(0, Math.max(0, ids.indexOf(own)))
}

// The user's windows that were in front of the test window and are behind it now. One that only turned
// up behind it (the user switched spaces, opened or unhid something) was not passed. `ours` is read
// when this is asked: a window another worker had just opened is registered by then.
export function passedWindows({ own, ids }, wereInFront, ours) {
  const at = ids.indexOf(own)
  return at < 0 ? [] : foreignIn(wereInFront, ours).filter((id) => ids.indexOf(id) > at)
}
