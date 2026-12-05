// The overlay content hash of a file on disk: size-bound and wire-compatible with registerFile and
// the consumer's per-chunk verify. A plain blake2b never matches a catalog contentHash, so every
// comparison against one goes through here. `signal` is polled per chunk so a cancelled publish
// does not hold its slot for the rest of a multi-gigabyte read; rejects with ECANCELLED like
// prepareForServe.
import fs from 'bare-fs'
import sodium from 'sodium-universal'
import { createStreamingHasher } from './engine/chunker.js'

function readEachChunk(absPath, onChunk, signal) {
  return new Promise((resolve, reject) => {
    const rs = fs.createReadStream(absPath)
    rs.on('data', (c) => {
      if (signal?.aborted) {
        const err = new Error('hash aborted')
        err.code = 'ECANCELLED'
        rs.destroy(err)
        return
      }
      onChunk(c)
    })
    rs.on('end', resolve)
    rs.on('error', reject)
  })
}

export async function overlayHashFile(absPath, onProgress, signal) {
  const h = createStreamingHasher({ size: fs.statSync(absPath).size })
  await readEachChunk(absPath, (c) => {
    h.update(c)
    onProgress?.(c.length)
  }, signal)
  return h.digest()
}

/**
 * The overlay content hash and a plain SHA-256 of one file, from a single read. The SHA-256 is the
 * fingerprint a person can reproduce with any standard tool; the content hash is what the Activity
 * Log's transfer rows carry.
 * @param {string} absPath
 * @param {{ onProgress?: ((bytes: number) => void) | null, signal?: { aborted: boolean } | null }} [opts]
 * @returns {Promise<{ contentHash: string, sha256: string, size: number }>}
 */
export async function hashFileWithSha256(absPath, { onProgress = null, signal = null } = {}) {
  const size = fs.statSync(absPath).size
  const overlay = createStreamingHasher({ size })
  const state = Buffer.alloc(sodium.crypto_hash_sha256_STATEBYTES)
  sodium.crypto_hash_sha256_init(state)
  await readEachChunk(absPath, (c) => {
    overlay.update(c)
    sodium.crypto_hash_sha256_update(state, c)
    onProgress?.(c.length)
  }, signal)
  const sha = Buffer.alloc(sodium.crypto_hash_sha256_BYTES)
  sodium.crypto_hash_sha256_final(state, sha)
  return { contentHash: overlay.digest(), sha256: sha.toString('hex'), size }
}
