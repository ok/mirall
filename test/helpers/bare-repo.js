// The repo and its src folder as paths, for the Bare suites that read source text or the shipped
// files. A file URL becomes a path through fileURLToPath only: its pathname is `/C:/…` on Windows,
// which resolves to a path that does not exist. test/unit/tmp-dir-suffix-hygiene.test.js pins it.
import path from 'bare-path'
import url from 'bare-url'

export const REPO = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..', '..')
export const SRC = path.join(REPO, 'src')
