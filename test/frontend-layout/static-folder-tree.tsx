// The folder list over a fixed set of rows, for a harness that mounts the list on its own: what
// the worker answers a page at a time (share:list-folder) is worked out here from the whole list,
// every folder is open, and the pane is tall enough that every row is in view.
import { useMemo, useRef, type ComponentProps } from 'react'
import FolderTree from '../../src/renderer/components/folder/FolderTree.js'
import { buildSegments, itemAt, type FolderContents } from '../../src/renderer/model/folder-rows.js'
import { compareListingOrder } from '../../src/shared/contract/listing-order.js'
import type { ShareFileRow } from '../../src/renderer/types/types.js'
import type { ShareFolderRow } from '../../src/shared/contract/responses.js'

const ON_DEVICE = new Set(['downloaded', 'synced', 'modified'])
const FETCHING = new Set(['downloading', 'waiting', 'verifying'])

/** One folder of a flat listing: its subfolder rows with their numbers, and its own files in order. */
export function folderOf(files: readonly ShareFileRow[], dir: string): FolderContents & { files: ShareFileRow[] } {
  const base = dir ? dir + '/' : ''
  const rows = new Map<string, ShareFolderRow & { dirs: Set<string> }>()
  const own: ShareFileRow[] = []
  for (const file of files) {
    if (!file.relPath.startsWith(base)) continue
    const rest = file.relPath.slice(base.length)
    const cut = rest.indexOf('/')
    if (cut < 0) { own.push(file); continue }
    const name = rest.slice(0, cut)
    const row = rows.get(name) ?? { name, path: base + name, fileCount: 0, totalBytes: 0, folderCount: 0, preparing: 0, onDevice: 0, downloading: 0, dirs: new Set<string>() }
    rows.set(name, row)
    row.fileCount += 1
    row.totalBytes += file.size
    if (!file.hash) row.preparing += 1
    if (ON_DEVICE.has(file.status)) row.onDevice += 1
    if (FETCHING.has(file.status)) row.downloading += 1
    const below = rest.slice(cut + 1).split('/').slice(0, -1)
    below.forEach((_, i) => row.dirs.add(below.slice(0, i + 1).join('/')))
    row.folderCount = row.dirs.size
  }
  const folders = [...rows.values()].sort((a, b) => compareListingOrder(a.name, b.name)).map(({ dirs: _dirs, ...row }) => row)
  own.sort((a, b) => compareListingOrder(a.relPath, b.relPath))
  return { folders, count: own.length, files: own }
}

type TreeProps = ComponentProps<typeof FolderTree>
type StaticProps = Omit<TreeProps, 'length' | 'rowAt' | 'onRange' | 'onToggle' | 'scrollRef'> & { files: readonly ShareFileRow[] }

const noop = () => {}

export default function StaticFolderTree({ files, ...rest }: StaticProps) {
  const pane = useRef<HTMLDivElement>(null)
  const { segments, length } = useMemo(() => buildSegments((dir) => folderOf(files, dir), () => true), [files])
  const rowAt = (index: number) => {
    const item = itemAt(segments, index)
    if (!item || item.kind !== 'file') return item
    return { ...item, entry: folderOf(files, item.dir).files[item.at] ?? null }
  }
  return (
    <div ref={pane} style={{ height: 4000, overflowY: 'auto' }}>
      <FolderTree {...rest} length={length} rowAt={rowAt} onRange={noop} onToggle={noop} scrollRef={pane} />
    </div>
  )
}
