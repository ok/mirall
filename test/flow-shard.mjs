// Partition test/flow/*.test.js across CI shards by approximate runtime (greedy
// longest-processing-time) so heavy files land in different shards and the suite
// parallelises evenly. Weights are coarse CI-second hints; unmapped files use
// DEFAULT_WEIGHT. Usage: node test/flow-shard.mjs <1-based shardIndex> <shardTotal>
//
// The weights are the seconds a file takes on CI, rounded; every file from 20 s up is listed. The
// shard log prints each file's time. They go stale silently — a file that grows heavy keeps its old
// weight and unbalances a shard — so re-read them when one shard finishes well after the others.
import { readdirSync } from 'fs'
import path from 'path'

const index = Number(process.argv[2])
const total = Number(process.argv[3])
if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || index < 1 || index > total) {
  console.error('usage: node test/flow-shard.mjs <1-based shardIndex> <shardTotal>')
  process.exit(1)
}

const WEIGHTS = {
  'loose-source-unavailable.test.js': 200,
  'membership-control-sender.test.js': 180,
  'removal-mixed-versions.test.js': 145,
  'replication-gate.test.js': 135,
  'mirror-offline-idle.test.js': 125,
  'folder-source-unavailable.test.js': 120,
  'mirror-offline-delete-restore.test.js': 110,
  'impaired-interaction.test.js': 105,
  'loose-unshare-mid-download.test.js': 85,
  'identity-binding.test.js': 75,
  'topic-refs.test.js': 70,
  'download-folder-unblocked.test.js': 65,
  'folder-overlay-pause-resume.test.js': 65,
  'headless-backend.test.js': 65,
  'listener.test.js': 65,
  'share-wait-two-peer.test.js': 65,
  'member-removal.test.js': 60,
  'selection-download.test.js': 60,
  'loose-leave-mid-transfer.test.js': 55,
  'membership-approval.test.js': 55,
  'invite-owner-shell.test.js': 50,
  'loose-crash-mid-index.test.js': 50,
  'removal-notice-check.test.js': 50,
  'handshake-burst-cliff.test.js': 45,
  'approve-offline-joiner.test.js': 40,
  'content-plane-rescue.test.js': 40,
  'deny-offline-joiner.test.js': 40,
  'impaired-link.test.js': 40,
  'leave-while-alone.test.js': 40,
  'loose-pause-resume.test.js': 40,
  'loose-resume-reconnect.test.js': 40,
  'rejoin-after-leave.test.js': 40,
  'batch-download-resume.test.js': 35,
  'loose-inplace-two-peer.test.js': 35,
  'membership-presence.test.js': 35,
  'audit-attribution.test.js': 30,
  'audit-network-presence.test.js': 30,
  'backup-restore.test.js': 30,
  'loose-publish-lifecycle.test.js': 30,
  'owner-crash-mid-rehash.test.js': 30,
  'clean-stop.test.js': 25,
  'foreign-sync.test.js': 25,
  'identity-lockout.test.js': 25,
  'list-files-status.test.js': 25,
  'loose-remove-readd-no-resume.test.js': 25,
  'member-roles.test.js': 25,
  'deny-approved-member.test.js': 20,
  'event-resume.test.js': 20,
  'identity-twin.test.js': 20,
  'member-reach.test.js': 20,
  'mirror-participation.test.js': 20,
  'mirror-pause.test.js': 20,
  'offline-delete-guard.test.js': 20,
  'overlay-two-peer.test.js': 20,
  'pending-request-convergence.test.js': 20,
  'sck-rotation-readers.test.js': 20,
}
const DEFAULT_WEIGHT = 7
const weightOf = (f) => WEIGHTS[f] ?? DEFAULT_WEIGHT

const dir = 'test/flow'
const files = readdirSync(path.resolve(dir)).filter((f) => f.endsWith('.test.js')).sort()
const load = Array.from({ length: total }, () => 0)
const buckets = Array.from({ length: total }, () => [])
for (const f of [...files].sort((a, b) => weightOf(b) - weightOf(a))) {
  let lightest = 0
  for (let i = 1; i < total; i++) if (load[i] < load[lightest]) lightest = i
  buckets[lightest].push(f)
  load[lightest] += weightOf(f)
}

process.stdout.write(buckets[index - 1].map((f) => path.join(dir, f)).join(' '))
