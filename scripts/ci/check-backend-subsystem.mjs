// Asserts that a packaged Windows back end is a windowed program, on the artifact rather than
// forge.config.js: a console one opens a window at every sign-in once the login service starts it.
//   node scripts/ci/check-backend-subsystem.mjs <path to the packaged bare.exe>
import fs from 'fs'
import { SUBSYSTEM, readSubsystem } from '../build/pe-subsystem.mjs'

const target = process.argv[2]
if (!target) {
  console.error('usage: check-backend-subsystem.mjs <path to the packaged bare.exe>')
  process.exit(2)
}

const subsystem = readSubsystem(fs.readFileSync(target))
if (subsystem !== SUBSYSTEM.WINDOWED) {
  console.error(`${target} declares subsystem ${subsystem}, expected ${SUBSYSTEM.WINDOWED} (windowed)`)
  process.exit(1)
}
console.log(`${target} is a windowed program`)
