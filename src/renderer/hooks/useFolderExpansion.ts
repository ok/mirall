import { useCallback, useState } from 'react'
import { REVEAL_MAX_MATCHES } from '../model/folder-pages.js'

// Which folders are open, as a rule rather than a list: "all open" or "all closed", and the folders
// the user flipped since. The window does not know a share's folders until it has read them, so
// "Expand all" cannot be a walk; a folder read later is open because the rule says so.
interface Expansion { all: boolean, flipped: ReadonlySet<string> }

// Session-scoped, keyed by share: survives leaving a folder and coming back, resets on restart.
// Deliberately not persisted: expansion is view state.
const store = new Map<string, Expansion>()
const NONE: ReadonlySet<string> = new Set()
const CLOSED: Expansion = { all: false, flipped: NONE }

interface ExpansionInput {
  /** The filter in force, '' for none. */
  needle: string
  /** How many files the filter keeps; null until the top folder has been read. */
  matches: number | null
  /** The top folders of the unfiltered share, once read: the default opens them. */
  topFolders: readonly { path: string }[] | null
}

/**
 * A filter shows its matches by opening the folders they are in, without touching what the user
 * had open: the filtered view has an expansion of its own, dropped when the filter is cleared.
 */
export function useFolderExpansion(shareId: string, { needle, matches, topFolders }: ExpansionInput) {
  const [own, setOwn] = useState<Expansion | null>(() => store.get(shareId) ?? null)
  const [revealed, setRevealed] = useState<{ needle: string, state: Expansion } | null>(null)

  // The default, once: the top-level folders open. A share with an expansion stored keeps it.
  if (own === null && topFolders) {
    const seeded = { all: false, flipped: new Set(topFolders.map((f) => f.path)) }
    store.set(shareId, seeded)
    setOwn(seeded)
  }
  const base = own ?? CLOSED
  if (needle === '' && revealed) setRevealed(null)
  if (needle !== '' && matches !== null && revealed?.needle !== needle) {
    setRevealed({ needle, state: matches <= REVEAL_MAX_MATCHES ? { all: true, flipped: NONE } : base })
  }
  const filtering = needle !== '' && revealed?.needle === needle
  const state = filtering ? revealed.state : base

  const commit = useCallback((next: Expansion) => {
    if (filtering) { setRevealed({ needle, state: next }); return }
    store.set(shareId, next)
    setOwn(next)
  }, [filtering, needle, shareId])

  const isExpanded = useCallback((path: string) => state.all !== state.flipped.has(path), [state])
  const toggle = useCallback((path: string) => {
    const flipped = new Set(state.flipped)
    if (!flipped.delete(path)) flipped.add(path)
    commit({ all: state.all, flipped })
  }, [state, commit])
  const anyExpanded = state.all || state.flipped.size > 0
  const toggleAll = useCallback(() => commit({ all: !anyExpanded, flipped: NONE }), [anyExpanded, commit])

  return { isExpanded, toggle, toggleAll, anyExpanded }
}
