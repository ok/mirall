// The owner probe main starts before it uses a pipe it did not create: where its entry sits, and the
// one line it answers on its spawn pipe.

export const PIPE_OWNER_PROBE_SPEC = '/src/worker/pipe-owner-probe.js'

export const PIPE_OWNER_ANSWER = Object.freeze({ OWNED: 'owned', REFUSED: 'refused' })
