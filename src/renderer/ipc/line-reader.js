// The text half of the renderer's NDJSON channel: decoded text in, complete lines out. It knows
// nothing about what a line means, and an empty line is handed on like any other.
//
// An answer can be tens of megabytes and arrives in chunks of a few kilobytes, so only the new text
// is ever searched: what came before a line's end is held as pieces and joined once, at the end.

/**
 * @returns {{ push: (text: string) => string[], reset: () => void }}
 */
export function createLineReader() {
  /** @type {string[]} */
  let pieces = []

  return {
    // The leftover is committed before the caller sees a line, so a reset from inside the delivery
    // of one drops the half-line behind it.
    push(text) {
      const lines = text.split('\n')
      const tail = lines.pop()
      if (lines.length > 0) {
        pieces.push(lines[0])
        lines[0] = pieces.join('')
        pieces = []
      }
      if (tail) pieces.push(tail)
      return lines
    },

    reset() { pieces = [] },
  }
}
