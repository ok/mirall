// Confirm-gone-twice: a path must be missing on two consecutive looks before its catalog entry is
// retired, so an atomic-save window (an editor's rename-over, a delete+recreate) cannot transiently
// tombstone a still-present file — which would cascade the deletion to every mirror peer. The second
// look is the next sweep, or a re-check later in the same pass for a kind that opts in.
//
// One policy, one Set, both owned-content sweeps. Pure (no bare-* imports): the caller supplies the
// key function, the in-flight probe, the presence probe and the retire.
export function createPresenceSweeper({ keyOf, isPending, presentAt, retire }) {
  const gone = new Set()

  return {
    reset: () => gone.clear(),
    size: () => gone.size,

    // True when this entry was retired on THIS pass. `presentAt` returns null for an entry with no
    // recorded source — not ours to reclaim — and a boolean otherwise.
    // A first miss on a pass that carries `deferred` is collected there for confirmInPass instead
    // of waiting for the next pass.
    async consider(ctx, entry) {
      const key = keyOf(ctx, entry)
      if (isPending(ctx, entry)) { gone.delete(key); return false }
      const present = await presentAt(ctx, entry)
      if (present !== false) { gone.delete(key); return false }
      if (!gone.has(key)) {
        gone.add(key)
        ctx.deferred?.push({ ctx, entry })
        return false
      }
      gone.delete(key)
      await retire(ctx, entry)
      return true
    },

    // The second look at this pass's collected misses, taken by the caller once the atomic-save
    // window has passed: a path still missing is retired now, one that is back is forgotten.
    async confirmInPass(deferred) {
      let retired = 0
      for (const { ctx, entry } of deferred) {
        const key = keyOf(ctx, entry)
        if (!gone.has(key)) continue
        if (isPending(ctx, entry) || await presentAt(ctx, entry) !== false) { gone.delete(key); continue }
        gone.delete(key)
        await retire(ctx, entry)
        retired++
      }
      return retired
    },
  }
}
