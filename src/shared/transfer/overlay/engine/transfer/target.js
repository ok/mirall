// SPDX-License-Identifier: AGPL-3.0-only
// What sits at a receive's target: compared from the moment its caller judged the target until the
// received file takes its place, so a file saved there meanwhile is never replaced.
import fs from 'bare-fs'
import { codedError } from '../local-faults.js'

// null: nothing is there. A link is judged as the link it is, since that is what a rename replaces.
export function targetFingerprint(targetPath) {
  try {
    const st = fs.lstatSync(targetPath)
    return st.ino + ':' + st.size + ':' + st.mtimeMs
  } catch {
    return null
  }
}

// `expected` is a fingerprint, null for a free name, or undefined for a caller that did not judge
// the target and takes it as it is.
export function targetIsAs(targetPath, expected) {
  return expected === undefined || targetFingerprint(targetPath) === expected
}

// Copies bytes this device already holds to a target still as its caller judged it. The check and
// the copy run in one synchronous step.
export function copyToTarget(sourcePath, targetPath, expected) {
  if (!targetIsAs(targetPath, expected)) throw codedError('target changed before the copy', 'ETARGETCHANGED')
  fs.copyFileSync(sourcePath, targetPath)
}
