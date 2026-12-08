// The visible order and the per-folder keys of a whole tree, as the folder screen worked them out
// before it selected by rule. Kept to build the fixtures of test/unit/batch-selection.test.js.
import { dirId } from '../../src/renderer/model/batch-selection.js'

/** @import { FileTreeNode } from './reference-tree-types.js' */

/**
 * The visible order of a filtered tree: depth-first, collapsed folders skipped. Folder ids are
 * prefixed so a range that crosses a folder row takes that folder's matching files.
 * @param {readonly FileTreeNode[]} nodes @param {(path: string) => boolean} isExpanded @param {string[]} [out]
 * @returns {string[]}
 */
export function visibleOrder(nodes, isExpanded, out = []) {
  for (const n of nodes) {
    if (n.kind === 'folder') {
      out.push(dirId(n.path))
      if (isExpanded(n.path)) visibleOrder(n.children, isExpanded, out)
    } else out.push(n.path)
  }
  return out
}

/**
 * Every file key in a tree, the selectable ones among them, and per folder path the selectable
 * keys below it. One walk answers the top box, each folder box and a range across a folder row.
 * @param {readonly FileTreeNode[]} nodes @param {(key: string) => boolean} [selectable]
 * @returns {{ shown: Set<string>, keys: Set<string>, under: Map<string, string[]> }}
 */
export function collectTreeKeys(nodes, selectable = () => true) {
  /** @type {Set<string>} */
  const shown = new Set()
  /** @type {Set<string>} */
  const keys = new Set()
  /** @type {Map<string, string[]>} */
  const under = new Map()
  /** @param {readonly FileTreeNode[]} list @returns {string[]} */
  const walk = (list) => {
    /** @type {string[]} */
    const out = []
    for (const n of list) {
      if (n.kind === 'folder') {
        const below = walk(n.children)
        under.set(n.path, below)
        out.push(...below)
        continue
      }
      shown.add(n.path)
      if (selectable(n.path)) {
        keys.add(n.path)
        out.push(n.path)
      }
    }
    return out
  }
  walk(nodes)
  return { shown, keys, under }
}
