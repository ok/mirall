// One row per harness. Adding a harness is one row plus one entry .tsx: the HTML, the bundle and
// the npm script all follow from here. The HTML used to be 19 committed files that differed only
// in <title> and the bundle src.
// A 1x1 PNG, for the harnesses whose canned worker hands out an avatar.
const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

export const CASES = [
  {
    name: "approval",
    title: "Mirall approval in-flight harness",
    // One pending request + a delayed approve reply so the in-flight disable is observable.
    cfg: `      pendingRequests: [{ publicKey: 'joiner00000000000000000000000000000000000000000000000000000000ab', displayName: 'Bob', avatar: null }],
      rpcDelayMs: 400,
      delayTypes: ['space:approve-member'],`,
  },
  {
    name: "denyapproved",
    title: "Mirall deny-on-approved-member harness",
    // A co-member approved Bob first, so the delayed deny resolves already-approved; a second deny
    // finds nothing open.
    cfg: `      pendingRequests: [{ publicKey: 'joiner00000000000000000000000000000000000000000000000000000000ab', displayName: 'Bob', avatar: null }],
      denyReplies: [{ outcome: 'already-approved' }, { outcome: 'not-applicable' }],
      rpcDelayMs: 400,
      delayTypes: ['space:deny-member'],`,
  },
  { name: "approvalselect", title: "Mirall join-request selection harness" },
  // Mounts every avatar the app draws and sweeps for one that is not recessed.
  // The Activity Log reads its faces from the profile and the space roster, so both carry one here.
  {
    name: "avatars",
    title: "Mirall avatar recess harness",
    cfg: `      profile: { displayName: 'You', avatar: '${PIXEL}', personKey: 'self', deviceKey: 'self', orgKey: null },
      members: [{ publicKey: 'owner-pk-0000000000000000000000000000000000000000000000000000000000', displayName: 'Vhinz', avatar: '${PIXEL}' }],`,
  },
  // This one sweeps computed box-shadows in both themes.
  { name: "darkshadow", title: "Mirall dark-mode chrome shadow harness" },
  // This one compares computed backgrounds against token probes in both themes.
  { name: "callouts", title: "Mirall callout tone harness" },
  // This one composites computed colours onto a canvas and measures contrast in both themes.
  { name: "fields", title: "Mirall field contrast harness" },
  // This one composites the busy strips' painted colours onto a canvas in both themes.
  { name: "infostrip", title: "Mirall info strip contrast harness" },
  { name: "dropoverlay", title: "Mirall drop-overlay layout harness" },
  { name: "actionmenu", title: "Mirall single-choice action-menu harness" },
  { name: "errorassoc", title: "Mirall dialog error-association harness" },
  { name: "failpaths", title: "Mirall action failure-path harness" },
  { name: "filecard", title: "Mirall file-row error-state / toast-width layout harness" },
  // This one measures painted colour in both themes, and scans the stylesheet for the hover fill.
  { name: "facepile", title: "Mirall facepile ring harness" },
  { name: "focusring", title: "Mirall focus-ring clearance harness" },
  { name: "lanefocus", title: "Mirall row action-swap focus harness" },
  { name: "folderselecting", title: "Mirall folder selection-column layout harness" },
  { name: "foldertree", title: "Mirall folder list rows harness" },
  { name: "spaceselecting", title: "Mirall space selection-column layout harness" },
  { name: "rowfocus", title: "Mirall grouped-row focus harness" },
  { name: "indexing", title: "Mirall indexing-labels harness" },
  // This one scans the stylesheet rather than rendering against it.
  { name: "logohover", title: "Mirall top bar logo hover harness", note: "The REAL built stylesheet, so the harness scans the app's actual CSS." },
  { name: "members", title: "Mirall members layout harness" },
  {
    name: "memberreach",
    title: "Mirall member reach label harness",
    // One relayed member beside self, so the relayed and the plain line render in the same list.
    // The key is written out because this block runs before fake-bridge.js defines OWNER_PK.
    cfg: `      reach: { members: { 'owner-pk-0000000000000000000000000000000000000000000000000000000000': 'relayed' } },`,
  },
  { name: "memberunverified", title: "Mirall unverified member pill harness" },
  {
    name: "ownerrole",
    title: "Mirall owner role on first paint harness",
    // The roles answer late, as they can after a start; the owner's row must never show without them.
    cfg: `      replies: { 'space:member-roles': { viewerIsOwner: false, leave: null, members: [
        { publicKey: 'owner-pk-0000000000000000000000000000000000000000000000000000000000', role: 'owner', enforcesRemoval: false },
        { publicKey: 'self-pk-00000000000000000000000000000000000000000000000000000000000', role: 'member', enforcesRemoval: false },
      ] } },
      rpcDelayMs: 800,
      delayTypes: ['space:member-roles'],`,
  },
  { name: "memo", title: "Mirall row memo / render-count harness" },
  { name: "mirrorers", title: "Mirall mirrored-by facepile layout harness" },
  { name: "modaltitle", title: "Mirall confirm-modal title overflow layout harness" },
  // Production React, like the shipped app: the render loop this case guards against reached the
  // nested-update limit there, not in the development runtime the other cases bundle.
  { name: "overflowloop", title: "Mirall scroll-gutter render-loop harness", production: true },
  {
    name: "peerdownload",
    title: "Mirall peer-download serve UI harness",
    // One live peer per state for the expanded list: moving, paused, waiting for indexing, offline,
    // and offline while paused. Presence comes from the members the entry passes in.
    cfg: `      detail: [
        { personKey: 'mo', bytes: 50, total: 100, paused: false, waiting: false },
        { personKey: 'pia', bytes: 20, total: 100, paused: true, waiting: false },
        { personKey: 'wes', bytes: 0, total: 0, paused: false, waiting: true },
        { personKey: 'otto', bytes: 30, total: 100, paused: false, waiting: false },
        { personKey: 'opal', bytes: 10, total: 100, paused: true, waiting: false },
      ],`,
  },
  { name: "pokescope", title: "Mirall listing poke-scope harness" },
  {
    name: "previewclose",
    title: "Mirall folder-wizard preview close harness",
    // A folder that validates and scans to a one-file summary, so the wizard reaches its preview.
    cfg: `      replies: {
        'owned-folder:validate': { ok: true },
        'owned-folder:preview': { flow: 'add-owned-folder', toUpload: 1, toDownload: 0, conflicts: 0, existingAtDestination: 0, totalBytes: 64, perFile: [], totalFiles: 1, fileLimit: 50000, overFileLimit: false, complete: true },
      },`,
  },
  { name: "progress", title: "Mirall progress-lane ARIA harness" },
  { name: "segments", title: "Mirall segmented-control harness" },
  { name: "sharecard", title: "Mirall ShareCard hit-area layout harness" },
  { name: "spaceoverflow", title: "Mirall space document-overflow harness" },
  { name: "toastdedupe", title: "Mirall retry-toast dedupe harness" },
  { name: "toaststack", title: "Mirall sticky-toast eviction harness" },
  { name: "transferfaults", title: "Mirall transfer-fault burst harness" },
  { name: "notifications", title: "Mirall notification dispatcher harness" },
  { name: "stickyheader", title: "Mirall space sticky-header harness" },
  { name: "truncation", title: "Mirall text-truncation harness" },
  { name: "updateprogress", title: "Mirall update-card download harness" },
  { name: "updatemode", title: "Mirall update-mode harness" },
  { name: "waiting", title: "Mirall owner-row waiting-cluster harness" },
  { name: "recipients", title: "Mirall owner-row recipients-cluster harness" },
  { name: "harness", title: "Mirall layout harness" },
]
