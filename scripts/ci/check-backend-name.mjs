// Asserts that a packaged macOS or Linux back end carries Mirall's name, on the artifact rather
// than forge.config.js: under its published name Activity Monitor and `ps` show only `bare`. Also
// that bare-sidecar's own map points at the renamed file, or the app could not start its back end.
//   node scripts/ci/check-backend-name.mjs <resources dir> <platform> <arch>
import fs from 'fs'
import path from 'path'
import { PUBLISHED_NAME, packagedBackEndName } from '../../src/shared/core/back-end-program.js'

const [resources, platform, arch] = process.argv.slice(2)
const name = packagedBackEndName(platform)
if (!resources || !arch || !name) {
  console.error('usage: check-backend-name.mjs <resources dir> <darwin|linux> <arch>')
  process.exit(2)
}

const sidecar = path.join(resources, 'app.asar.unpacked', 'node_modules', 'bare-sidecar')
const folder = path.join(sidecar, 'prebuilds', platform === 'darwin' ? 'darwin-universal' : `${platform}-${arch}`)
const fail = (message) => { console.error(message); process.exit(1) }

const program = path.join(folder, name)
if (!fs.existsSync(program)) fail(`${program} is missing: the back end was not renamed`)
if (fs.existsSync(path.join(folder, PUBLISHED_NAME))) fail(`${folder} still holds ${PUBLISHED_NAME}`)
try { fs.accessSync(program, fs.constants.X_OK) } catch { fail(`${program} is not executable`) }

const leaves = (entry) => (typeof entry === 'string' ? [entry] : Object.values(entry).flatMap(leaves))
const mapped = leaves(JSON.parse(fs.readFileSync(path.join(sidecar, 'package.json'), 'utf8')).imports['#bare'][platform])
const stale = mapped.filter((file) => path.posix.basename(file) !== name)
if (stale.length) fail(`bare-sidecar's map still names ${stale.join(', ')}`)
console.log(`${program} carries Mirall's name, and bare-sidecar's map points at it`)
