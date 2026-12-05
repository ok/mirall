// A SHA-256 fingerprint as people read and paste it. Shown in groups of four so it can be read out
// on a call; compared ignoring spaces and case, because a pasted copy may carry either.

const SHA256_HEX = /^[0-9a-f]{64}$/

/** @param {string} hex @returns {string} */
export function groupFingerprint(hex) {
  return hex.match(/.{1,4}/g)?.join(' ') ?? ''
}

/**
 * @param {string} pasted what the person typed or pasted
 * @param {string} sha256 this file's fingerprint, lowercase hex
 * @returns {'empty' | 'invalid' | 'match' | 'mismatch'}
 */
export function compareFingerprint(pasted, sha256) {
  const value = pasted.replace(/\s+/g, '').toLowerCase()
  if (!value) return 'empty'
  if (!SHA256_HEX.test(value)) return 'invalid'
  return value === sha256 ? 'match' : 'mismatch'
}
