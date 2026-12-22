#!/usr/bin/env node
// The socket contract as data, for a client that is not JavaScript: every request with its kind,
// arguments, deadline and host-only mark, the frames that are not requests, the error codes and the
// protocol window. Generated from src/shared/contract/ and committed as cli/contract/operations.json;
// a unit test fails when the committed file is not what this builds.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { REQUESTS } from '../../src/shared/contract/requests.js'
import { deadlineFor } from '../../src/shared/contract/request-deadlines.js'
import { CLIENT_KINDS, FRAME, IPC_PROTOCOL_MIN_SUPPORTED, IPC_PROTOCOL_VERSION, TRUST } from '../../src/shared/contract/ipc-frames.js'
import { CODE_NAMES, IDENTITY_LOCK_CODES } from '../../src/shared/contract/errors.js'
import { FOLDER_PAGE_MAX, IPC_MAX_FRAME_BYTES } from '../../src/shared/contract/limits.js'
import { RUN_RECORD_FILE, RUN_RECORD_VERSION } from '../../src/shared/contract/run-record.js'

export const OPERATIONS_FILE = fileURLToPath(new URL('../../cli/contract/operations.json', import.meta.url))

const sorted = (record) => Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))

function requestRow(spec) {
  return {
    kind: spec.kind,
    deadlineMs: deadlineFor(spec),
    hostOnly: spec.hostOnly === true,
    args: sorted(Object.fromEntries(Object.entries(spec.args).map(([name, rule]) => [name, { ...rule, optional: rule.optional === true }]))),
  }
}

export function buildOperations() {
  return {
    protocol: { version: IPC_PROTOCOL_VERSION, min: IPC_PROTOCOL_MIN_SUPPORTED, maxFrameBytes: IPC_MAX_FRAME_BYTES },
    limits: { folderPage: FOLDER_PAGE_MAX },
    clientKinds: [...CLIENT_KINDS],
    trust: Object.values(TRUST),
    frames: Object.values(FRAME),
    runRecord: { file: RUN_RECORD_FILE, version: RUN_RECORD_VERSION },
    errorCodes: [...CODE_NAMES].sort(),
    identityLockCodes: [...IDENTITY_LOCK_CODES],
    requests: sorted(Object.fromEntries(Object.entries(REQUESTS).map(([name, spec]) => [name, requestRow(spec)]))),
  }
}

export const renderOperations = () => JSON.stringify(buildOperations(), null, 2) + '\n'

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  fs.writeFileSync(OPERATIONS_FILE, renderOperations())
  console.log('wrote', path.relative(process.cwd(), OPERATIONS_FILE))
}
