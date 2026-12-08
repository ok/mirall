// The shape of the reference tree (reference-file-tree.js). Types only.
import type { FileStatus, ShareFileRow } from '../../src/renderer/types/types.js'

export type FileTreeStatusCategory = 'on-device' | 'downloading' | 'preparing' | 'available' | 'paused' | 'error'

export interface FileTreeFileNode {
  kind: 'file'
  name: string
  path: string
  depth: number
  entry: ShareFileRow
}

export interface FileTreeFolderNode {
  kind: 'folder'
  name: string
  path: string
  depth: number
  children: FileTreeNode[]
  fileCount: number
  folderCount: number
  totalBytes: number
  statusCounts: Record<FileTreeStatusCategory, number>
}

export type FileTreeNode = FileTreeFileNode | FileTreeFolderNode
