import test from 'brittle'
import { systemTool, sidFrom, icaclsArgs, OWNER_ACL_MARKER } from '../../src/shared/core/owner-acl.js'

const SID = 'S-1-5-21-1004336348-1177238915-682003330-1001'

test('the system tools are named by full path, never looked up along PATH', (t) => {
  t.is(systemTool('C:\\Windows', 'icacls.exe'), 'C:\\Windows\\System32\\icacls.exe')
  t.is(systemTool('D:\\WINNT\\', 'whoami.exe'), 'D:\\WINNT\\System32\\whoami.exe')
  t.is(systemTool(undefined, 'whoami.exe'), 'C:\\Windows\\System32\\whoami.exe')
})

test('the account is the SID whoami names, and the ACL grants it and SYSTEM only', (t) => {
  t.is(sidFrom(`"desktop-1\\\\a","${SID}"\r\n`), SID)
  t.is(sidFrom('no sid here'), null)
  t.alike(icaclsArgs('C:\\data', SID), ['C:\\data', '/inheritance:r', '/grant:r', `*${SID}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F'])
  t.is(OWNER_ACL_MARKER, '.owner-acl-v1', 'the app and a back end agree on the marker, so it is applied once')
})
