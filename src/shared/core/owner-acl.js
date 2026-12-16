// Owner-only access to the data folder on Windows, which has no file mode: an ACL of the running
// account (its token SID, read from whoami, never a name from the environment) and SYSTEM, with
// inheritance removed. Applied once, by the app (src/main/storage-perms.js) or by a back end started
// without it (src/worker/headless-entry.js), whichever comes first: the ACL is inheritable, and
// applying it on every start would push it down every file again. The marker beside the store
// records it.
export const SYSTEM_SID = '*S-1-5-18'
export const OWNER_ACL_MARKER = '.owner-acl-v1'
const SID = /S-1-[0-9]+(?:-[0-9]+)+/

// The system's own tools by full path. A bare name is looked up in the working folder and along PATH,
// where another program of that name can come first and be run in their place.
/** @param {string | undefined} systemRoot @param {string} name */
export function systemTool(systemRoot, name) {
  return `${(systemRoot || 'C:\\Windows').replace(/\\+$/, '')}\\System32\\${name}`
}

export const WHOAMI_ARGS = ['/user', '/fo', 'csv', '/nh']

/** @param {string} stdout @returns {string | null} */
export function sidFrom(stdout) {
  return String(stdout).match(SID)?.[0] ?? null
}

/** @param {string} dir @param {string} sid */
export function icaclsArgs(dir, sid) {
  return [dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, `${SYSTEM_SID}:(OI)(CI)F`]
}
