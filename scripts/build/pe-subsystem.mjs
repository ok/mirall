// The subsystem a Windows program declares in its header, which decides whether Windows gives it a
// console when it starts: read from a program's bytes, and set on them.

export const SUBSYSTEM = { WINDOWED: 2, CONSOLE: 3 }

const PE_POINTER = 0x3c
const OPTIONAL_HEADER = 24
const SUBSYSTEM_FIELD = 68
const PE32_PLUS = 0x20b
// The data directories follow the optional header's fixed part, eight bytes each; the fifth is the
// certificate table, whose size is its second word.
const CERTIFICATE_SIZE = { [PE32_PLUS]: 112 + 4 * 8 + 4, 0x10b: 96 + 4 * 8 + 4 }

/** @param {Uint8Array} bytes @returns {{ view: DataView, optional: number, magic: number }} */
function header(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const isProgram = bytes.length > PE_POINTER + 4 && view.getUint16(0, true) === 0x5a4d
  const pe = isProgram ? view.getUint32(PE_POINTER, true) : 0
  if (!isProgram || pe + OPTIONAL_HEADER + 160 > bytes.length || view.getUint32(pe, true) !== 0x4550) {
    throw new Error('not a Windows program')
  }
  const magic = view.getUint16(pe + OPTIONAL_HEADER, true)
  if (!(magic in CERTIFICATE_SIZE)) throw new Error('not a Windows program')
  return { view, optional: pe + OPTIONAL_HEADER, magic }
}

/** @param {Uint8Array} bytes */
export function readSubsystem(bytes) {
  const { view, optional } = header(bytes)
  return view.getUint16(optional + SUBSYSTEM_FIELD, true)
}

/** True when the program carries a signature, which any edit to its bytes would break. @param {Uint8Array} bytes */
export function isSigned(bytes) {
  const { view, optional, magic } = header(bytes)
  return view.getUint32(optional + CERTIFICATE_SIZE[magic], true) !== 0
}

/** A copy of the program declaring `subsystem`. @param {Uint8Array} bytes @param {number} subsystem */
export function withSubsystem(bytes, subsystem) {
  const copy = Uint8Array.from(bytes)
  const { view, optional } = header(copy)
  view.setUint16(optional + SUBSYSTEM_FIELD, subsystem, true)
  return copy
}
