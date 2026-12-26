# Tests that have caught something

Tests that failed between 2026-11-25 and 2026-12-25, in CI or in a local run, on a mistake that was
then fixed. Each was already on main when it failed, so a test written red-first for its own fix is
not here. Leave these out of any clean-up. A test missing from this list is not a weak one: the
window is a month, and most guards wait longer than that.

## test/flow/audit-coverage.test.js

- **the expected-kind manifest accounts for the whole vocabulary, exactly** The new audit kind file.share_failed was missing from the manifest (#834).
- **one realistic session produces every expected kind, and nothing else** Its intermittent failure was an app bug: an mtime refresh dropped a member's download (#823).

## test/flow/headless-backend.test.js

- **started without a pipe, the back end listens beside its own store and says where** The pear-runtime 1.5 update made the back end exit when its pipe closed; the worker was fixed (#947).
- **a back end waits for its key, unlocks over the socket, and never prints a key** The pear-runtime 1.5 update made the back end exit when its pipe closed; the worker was fixed (#947).
- **a back end stores the key a client handed it, and the next start opens with no client** The pear-runtime 1.5 update made the back end exit when its pipe closed; the worker was fixed (#947).
- **a stored key that no longer fits locks the back end; the client's key opens it and replaces the stored one** The pear-runtime 1.5 update made the back end exit when its pipe closed; the worker was fixed (#947).
- **REGRESSION (FIX-UNLOCK-8: a boot that fails after the key ends the back end)** The pear-runtime 1.5 update made the back end exit when its pipe closed; the worker was fixed (#947).
- **SIGTERM and SIGINT stop a back end cleanly, waiting or unlocked** The pear-runtime 1.5 update made the back end exit when its pipe closed; the worker was fixed (#947).
- **headless back ends share a space, and one outlives its last client** The pear-runtime 1.5 update made the back end exit when its pipe closed; the worker was fixed (#947).
- **the app finds a running back end by its record, and tells another build apart** The pear-runtime 1.5 update made the back end exit when its pipe closed; the worker was fixed (#947).
- **a real back end answers main’s kept connection, silent at first, for as long as it runs** The pear-runtime 1.5 update made the back end exit when its pipe closed; the worker was fixed (#947).
- **a client the back end did not spawn opens it and leaves it running** The pear-runtime 1.5 update made the back end exit when its pipe closed; the worker was fixed (#947).

## test/flow/listener.test.js

- **the host going stops the worker even with a socket client attached** After the pear-runtime 1.5 update an orphaned worker left with the wrong exit code; the worker was fixed (#947).
- **the host going stops a worker still waiting for its key** The pear-runtime 1.5 update cut an orphaned worker's stop short; the worker was fixed (#947).

## test/flow/member-roles.test.js

- **an owner takes the role back, steps down, and removes a member** A member never received the role-change event; role-changes.js was fixed.

## test/flow/owner-crash-mid-rehash.test.js

- **owner killed mid-rehash: the download parks instead of dying, and resumes when the owner returns** A first cut of progress throttling stalled the download; publish-progress.js was reworked.

## test/flow/rejoin-same-session-shares.test.js

- **REGRESSION (FIX-REJOIN-4: after a leave and rejoin in one session, the other members' folders stayed missing until a restart)** A fresh approval after a rejoin was revoked by the old leave (#821).

## test/flow/share-prepare-progress.test.js

- **owner broadcasts indexing progress; receiver sees a preparing decoration while the file is still hashing** A first cut of progress throttling hid the indexing progress from members; publish-progress.js was reworked.

## test/integration/backup-protect.test.js

- **after setup the verdict says why it is at risk: a new folder, then a folder that is gone** Its intermittent failure was a real race: a requested backup joined an earlier run for the old folder (#819).

## test/integration/import-time.test.js

- **REGRESSION (LIFECYCLE-1d): importing every src/shared module creates zero timers** A new module imported Node's path, which the Bare back end cannot load (#965).
- **no module in the data layer sits in an import cycle** A change introduced an import cycle in the data layer (#914).

## test/integration/loose-overlay.test.js

- **looseShareFile emits publish decoration carrying an eta field, then a terminal done** The same first cut showed no progress for a single file.

## test/integration/loose-publish-lane.test.js

- **REGRESSION (FIX-LOOSE-STALL-SILENT): a stalled loose add fails with its code, without waiting for the executor** The stalled add still waited on the running executor, and publish-queue.js was changed until the test passed.

## test/integration/managed-forwarding.test.js

- **losing the lock drops the position: a later lock sends nothing recorded in between; Leave drops it too** Leave did not wait for the forwarding position to be removed; managed-config.js was fixed.

## test/invariants/ack-responses.test.js

- **every request typed Ack returns exactly { ok: true }** Caught role and removal handlers whose response could not be read (#855).

## test/invariants/engine-boundaries.test.js

- **app code enters the engine only through an allowlisted module and importer** Caught an unlisted importer of the engine.

## test/invariants/field-contrast.test.js

- **REGRESSION (FIELD-1): the field placeholder clears 4.5:1 on every field fill, both themes** New theme colours left the placeholder below 4.5:1 (catppuccin, solarized, rosepine) and the colours were retuned.

## test/invariants/handler-args-declared.test.js

- **every field a handler reads is declared, and no handler forwards the whole frame** Caught new handlers that read undeclared fields.

## test/invariants/listing-change-cause.test.js

- **every share-files-updated site says where its change is recorded, or is listed as changing the whole listing** Caught new listing-change emitters that said nothing about their cause.

## test/invariants/main-env-reads.test.js

- **REGRESSION (MIR-54: a packaged build honoured MIRALL_* levers): main reads the environment only through the gate** Caught new environment reads that a packaged build would have honoured (#965).

## test/invariants/network-boundary-ratchet.test.js

- **network/swarm.js stays a composition root** A shutdown change grew swarm.js past its line ceiling, and the code was reshaped to bring the module back to 208 lines.

## test/invariants/no-subprocess-in-src.test.js

- **nothing outside src/main spawns a subprocess** Caught a new subprocess spawn outside src/main.

## test/invariants/poll-helper.test.js

- **REGRESSION: nothing rebuilds the poll loop** Caught a hand-built poll loop in a new test (#809).

## test/invariants/progress-bar-contrast.test.js

- **REGRESSION (FIX-1): on-info fill clears 3:1 vs track AND both hover lifts, both themes** A new theme's on-info fill was under 3:1 against the hover pill (gruvbox dark 2.97) and the colour was fixed.
- **REGRESSION (FIX-6): track token clears every host surface, both themes** New themes' track tokens did not clear host surfaces and the theme colours were corrected.
- **peer dropdown pills stand off the card at rest and under its hover lift, both themes** New themes' peer pills did not stand off the card (solarized, rosepine) and the colours were fixed.

## test/invariants/release-lockfile-install.test.js

- **no workflow or action re-resolves the project tree with npm install** Caught a new workflow step that used npm install.

## test/invariants/renderer-primitive-single-source.test.js

- **no renderer file hand-rolls what a primitive owns** Caught a hand-rolled inline error in a new component.

## test/invariants/renderer-promise-lint.test.js

- **exempt files swallow exactly their listed rejections** Caught a new swallowed rejection in the renderer.
- **allowlisted files hold exactly their listed unhandled promises** Caught an unhandled promise in new locate code.

## test/invariants/request-args-ratchet.test.js

- **optional request fields do not grow** Caught new optional request fields with no stated meaning when absent.

## test/invariants/script-repo-root.test.js

- **every script that climbs to the repo root lands on it** New scripts (the keyring install script and the service prototype) resolved the wrong repo root or did not follow the convention, and the scripts were corrected.

## test/raw/update-mode.test.js

- **notify reports a newer version and fetches none of it until it is approved** Its intermittent failure was an app bug: the updater downloaded an already staged version again (#822).

## test/unit/audit-kinds.test.js

- **every kind either makes its space active or deliberately does not** The guard flagged new audit kinds (file.share_failed, then the removal kinds) not registered as space activity or excluded, and each was then registered.

## test/unit/config-store.test.js

- **fresh install writes config.json with defaults** The config defaults assertion flagged a newly added commandLine section in config-store.js, which was removed from the app code.

## test/unit/contract-errors.test.js

- **REGRESSION (FIX-CODES-1): the renderer maps every code a user can see** The new SERVICE_NOT_STARTED error code had no renderer message, so the mapping and five locale strings were added.

## test/unit/event-taxonomy.test.js

- **no file outside the space-wide emitters spells event:files-updated** The guard flagged a files-updated event name spelled in folder-summary-cache.js, and the app code was rewired to an onPoke scope hook.

## test/unit/file-dedupe.test.js

- **every file status has a rank and every rank names a file status** The new status source-missing had no rank (#914).

## test/unit/membership-roles.test.js

- **an owner who stepped down keeps what they did before, and nothing after** Actions of an owner before they stepped down were no longer read; roles.js was fixed.
