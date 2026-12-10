// A share's publish, list and download operations over the HyperOverlayV2 instance and the
// per-share catalog. Lifecycle (init/attach/teardown) is the OverlayBackend subsystem's, not this
// object's; sweepPresence is the periodic backstop worker/sweeps.js runs.
import { collectOwnShare, ownCatalogVersion, ownShareChanges, readOwnEntries, readOwnFolderNames } from '../../shares/own-catalog.js'
import { peerCatalogVersion } from '../../shares/peer-catalog.js'
import { folderPublishAdd, folderPublishDelete } from './folder-publish.js'
import { listPeerChanges, listPeerEntries, listPeerFolderNames, listPeerWithMeta, cancelListingDownloads, requestShareDownload, requestShareDownloads, watchedCatalogVersion } from './share-downloads.js'
import { sweepOwnedPresence } from './overlay-maintenance.js'

export const overlayBackend = {
  publishAdd: folderPublishAdd,
  publishDelete: folderPublishDelete,
  // One tolerant pass returns the capped rows AND the true {total, totalBytes} (folder-info passes
  // limit=0 to count only). A corrupt catalog core degrades to a partial result instead of blanking
  // the share; mutating callers keep listOwnShare and fail loud.
  listOwn: collectOwnShare,
  listPeerWithMeta,
  // The names of the files directly in a folder, the entries at given paths, and the catalog
  // version a folder summary is valid for (null for a peer whose append watch is not armed yet:
  // read it).
  listOwnNames: readOwnFolderNames,
  listPeerNames: listPeerFolderNames,
  ownEntries: readOwnEntries,
  peerEntries: listPeerEntries,
  ownVersion: ownCatalogVersion,
  watchedPeerVersion: watchedCatalogVersion,
  // What changed in a share since a version a summary was read at; null when it must be read whole.
  ownChanges: ownShareChanges,
  peerChanges: listPeerChanges,
  // A cheap head probe, so a mirror tick skips the full walk when the owner's catalog is unchanged.
  catalogVersion: peerCatalogVersion,
  requestDownload: requestShareDownload,
  requestDownloads: requestShareDownloads,
  cancelDownloads: cancelListingDownloads,
  sweepPresence: sweepOwnedPresence,
}
