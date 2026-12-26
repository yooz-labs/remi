# ADR 0055: Grant authority checks

- Status: Accepted for #1999
- Issue: [#1999](https://github.com/yooz-labs/remi/issues/1999)

## Notification authority

A captured grant and enrollment pair must stay retired once it stops being current.
The combined secure push authority fails that requirement even when each file is replaced atomically and each check owns the grant lock.

1. With grant `G`, enroll the device for notifications and capture authority `(G, N)`.
2. `RelayDeviceStore.add` writes full enrollment `R` and leaves the notification row `N` in place.
   `SecurePushStore.enrollmentCurrent` selects `R` first and refuses `(G, N)`.
3. `RelayDeviceStore.remove` deletes `R` from the relay file only.
   With `G` and `N` still present, the same check accepts exactly `(G, N)` again.

The usual `HubRelay.revoke` sequence removes the direct grant first, then deletes the full enrollment and the notification enrollment.
Those are three separate lock transactions, and the last two delete by fingerprint.
If the first transaction removes a grant for a device without full enrollment, another process can grant the same key and enroll it for notifications while the revoke is between transactions.
If full pairing then supersedes that new notification authority before the first process resumes, the full enrollment deletion exposes the new notification row again until the separate notification deletion.
A deterministic probe ran the regrant, notification enrollment and full enrollment in separate Bun writer processes, between the same store calls made by `HubRelay.revoke`.
On Bun 1.5.0 and 1.4.2, the captured pair was current, superseded, current again after full enrollment removal, and refused after notification enrollment removal.
The probe exercised the durable authority predicate. READY channel behavior was outside the probe.

Relevant callers are `HubRelay.enrollNotifications`, the pairing branch in `HubRelay.openPeer`, and `HubRelay.revoke` in [hub-relay.ts](../../packages/daemon/src/remote/hub-relay.ts).
The writers are `RelayDeviceStore.add` and `remove` in [relay-device-store.ts](../../packages/daemon/src/remote/relay-device-store.ts).
The predicate is `SecurePushStore.enrollmentCurrent` in [secure-push-store.ts](../../packages/daemon/src/notifications/secure-push-store.ts).

## Decision

Read the full relay enrollment `R` first and the captured grant `G` last.
The writers allocate fresh epochs, so a removed `R` or `G` cannot become current again.
A matching `G` on the second read establishes that it was also current at the first read, and the final grant read observes a completed revocation because revoke removes `G` before cleaning up either enrollment.
A grant-only look reads `G` once. A missing epoch is a refusal for that captured authority.
Legacy epoch migration is a capture-time effect under the lock.

A notification-only look takes the grant lock without waiting.
A busy lock or unreadable store yields an unknown result and the affected channel retries asynchronously, in order, for at most two seconds.
A continuous unknown result of two seconds ends the channel as an unreadable authority store.
A child request has a separate two-second allowance for authority waits.
Time spent opening the child does not use this allowance, and recovery preserves the remaining allowance.
Exhausting only the request allowance refuses that request.
A refused message that the child counts also ends the channel, because the child takes no later number after a missing one.
Answer and list receipts settle at their own deadlines, and the child writer drops requests whose original receipt has settled.
A confirmed revocation ends the channel immediately.
An affirmative result is valid only for the synchronous step that uses it.
The emitter looks and calls `ws.send` in one such step: a revocation that was committed before the look stops the frame, and one at the same moment has no order with it.

Effects continue to acquire the grant lock and compare the original authority before invoking the effect.
Where order permits, wait asynchronously for at most one second and report a retryable refusal on timeout.

The subscription and usage warning stores, activation latch, legacy push eligibility, pairing files, reservation ledgers, managed tunnel storage, hub autostart, and session stores retain their existing behavior.
The store writers and formats stay in place.

## Store proof

Both `IdentityStore.atomicWrite` and `writeRestrictedJson` open an exclusive mode-0600 temporary file in the destination directory, write and sync it, close it, rename it over the destination, and sync the directory.
Cleanup only removes the temporary pathname.
A single-file reader sees the old or new file across a replacement with no missing interval.
First creation can yield `ENOENT` before the rename, which these readers treat as absent authority or an empty store.
Filesystem errors other than absence, malformed data, external deletion and restoration from backup are outside that replacement guarantee.

| File | Writers and generation lifetime |
| --- | --- |
| `authorized_keys.json` | `IdentityStore.writeAuthorizedKeys` uses `atomicWrite`. Approval and enrollment of a new key create a fresh authorization epoch. Legacy migration fills an absent epoch once, and touch and settings edits preserve it. Revocation writes a filtered file. Regrant creates a fresh epoch. The settings scope uses its own fresh epoch after removal. |
| `relay_devices.json` | `writeRelayEnrollments` uses `writeRestrictedJson`. `RelayDeviceStore.add` replaces a same-fingerprint row with a fresh enrollment epoch. Its capture method and `SecurePushStore.captureAuthority` can fill a missing legacy epoch once. Removal filters out the row. The full relay row can outlive the direct grant, so checks must compare the captured grant as well. |
| `notification_devices.json` | `writeNotificationEnrollments` uses `writeRestrictedJson`. Addition for a different grant or after removal creates a fresh epoch. An idempotent addition for the same grant retains the row. Full relay enrollment neither deletes nor changes that row, so the effective pair can become current again as shown above. |
| `secure_push_subscriptions.json` and `secure_push_usage_warning.json` | `writeSecurePushSubscriptions` uses `writeRestrictedJson` for both files. It stages the sidecar while keeping flags for the previously referenced epochs, then replaces the base file. Each new registration gets a fresh subscription epoch. Touch and expiry preserve the epoch, persisted expiry is sticky, and unregister and grant revoke remove rows. The effective subscription still depends on the enrollment predicate above. Keep the lock around normalization, pruning, and final use. |
| `secure_push_activation.json` | `activateSecurePushLocked` uses `writeRestrictedJson`, writing the latch before committing enrollment. Absence before first write means the latch has yet to be set. Production has no reset writer. This is a separate guard for legacy plaintext push. |
| `identity.json`, `pending_keys.json`, `pairings.json` | `IdentityStore.atomicWrite` replaces each file. These files share the grant lock for identity initialization and pairing transactions. They supply no captured authorization or enrollment epoch to a READY check. |

A fresh epoch comes from `newAuthorityEpoch`. The generator's freshness does not prevent re-selecting an unchanged row from a different file.

## Lock caller inventory

A look only inspects authority. The table records the original callback inventory.
A look that enables legacy migration must still serialize the write on that path.
An effect writes, reserves, invokes, or sends inside the callback.

| Caller | Look under lock | Effect under lock |
| --- | --- | --- |
| `IdentityStore.transaction`, `withAuthorizationEpoch`, `withAuthorizationEpochNonblocking`, `withSettingsAuthority` | Read wrappers and epoch capture for existing records. The settings capability/read path captures authority. | Identity save/generate, pending registration and pruning (including `listPendingKeys`), approval/add/remove/touch, grant and revoke settings scope, pairing create/claim/change, legacy epoch migration, and final config write. |
| `NotificationDeviceStore` | `list`, `isEnrolled`. | `add`, `remove`, `removeForAuthority` write enrollment or latch activation. |
| `RelayDeviceStore` | `captureEnrollmentEpoch` reads the grant and row. `list` and `isEnrolled` already read without owning the lock. | `captureEnrollmentEpoch` can migrate grant/enrollment and latch activation. `change`, called by `add` and `remove`, writes enrollments. |
| `SecurePushStore` | `checkAuthority` and the `isCurrentAuthorityInsideLock` predicate. `SecurePushTransport.guard` uses `withCurrentSubscription` to check eligibility, but that wrapper can normalize the store. | `captureAuthority` can migrate and activate. `register`, `unregister`, `renew`, `subscriptionState`, `listCurrent` and `withCurrentSubscription` can write registration, lease or normalization state. `withCurrentSubscription` also wraps the final send in `SecurePushTransport` and `LocalPushForwardService` and the native answer ledger's claim and commit. |
| `withLegacyPushEligibility` | `spawnRemiDaemon` asks whether to keep the legacy push secret in the child's environment. | The helper can activate the latch. `PushClient` invokes the legacy network request inside it. |
| `HubRelay` | `readAuthority`, via `SecurePushStore.checkAuthority`, is used by READY checks including the emitter. Notification enrollment and revoke also compare grant captures. | The terminal and media lanes' `enqueueLane` acquires the original grant to assign an ordered send counter. Pairing and revoke call the store writers above. |
| `StructuredChatEvents` and `session-launcher` | Chat capture and capability checks can migrate a legacy grant. Chat `own` with empty callback and adapter `current` only recheck. Readiness captures an original grant and recomputes sibling capabilities at publication. | Chat `decisionCommit` protects answers, and `own` protects the driver send and result. The deferred readiness hello is built and published inside the original grant lock. |
| `SessionComposerService` and `SubagentControlService` | Composer and subagent capture compare the original connection and session and can migrate the grant. | Composer `locked` also protects submission and delivery. Subagent `own` protects inbox control and result delivery. |
| `TerminalViewService.grant` | `isAvailable` (with legacy migration) and `maintain` check authority. | `handle` admits or updates views and can send replies. Scheduling borrows the view and delivers a frame. |
| `ChatMediaService` ([ADR 0054](0054-images-of-the-chat-history.md)) | `list` sends metadata that is as open as the text of the same history, so it looks without a lock. The first check of `begin` is such a look too. `isAvailable` reads no store. | `accept` (the acceptance, with size and digest) and `read` (each chunk) compare the original owner and send their frame in one nonwaiting attempt. A busy lock or an unreadable store is `busy`: after `accept` the client begins again, and after `read` the transfer waits for the same read. |
| Browser link session host and service | Session startup checks before and after the await, with migration on the initial capture. `isAvailable` can also migrate. | `withGrant` guards receiver reservation, changes and replies. `guard` protects selected URL delivery, results and ended notices. |
| File download service | `capture` can migrate. `owner` with an empty callback in delivery recovery and maintenance checks current ownership. | `grant` and `owner` protect disclosure, file opens, copy effects, transfer state, quotas, terminal results and frame delivery. |
| Image staging service | `currentAuthority` can migrate. `owner` with an empty callback and insertion lease `assertCurrent` and `referencePath` are looks. | `owner` also protects transfer effects, receipts and delivery. The insertion lease's lock protects reservation and artifact retirement. |

Other direct callers of the generic file lock use separate namespaces.
`TerminalReservations.locked` protects ledger initialization, reserve and release, and `owns` is a ledger look.
Tunnel `Reservations.locked` protects journal and ledger operations, including inspection and read witnesses; receipt callbacks run inside the lock.
`openManagedTunnelStorage` locks directory and ledger initialization.
`publishLocalDaemonEndpoint` and `releaseLocalDaemonEndpoint` lock publication and removal.
`withStartupLock` in `hub-autostart.ts` serializes hub launch.
Outside F3's directories, session store, transcript index, session profiles and workspace recents use the generic lock for their own data. Session profiles also use it for `get` and `list`.

## Synchronous effect boundaries

Structured chat and composer drivers call the final write guard synchronously.
A contention refusal from that guard can become `busy` when the driver confirms that the write was refused.
The held-answer and subagent commit contracts are synchronous and have no distinct busy result.
A failed commit leaves the held answer unapplied. Subagent control reports a refusal or an uncertain outcome according to its existing receipt contract.
The terminal and media relay lanes retry temporary contention before counter assignment and keep their existing deadlines.
The media lane also retries an unreadable store at that point, and the look that it starts ends the channel after two seconds.
A chat media request goes neither ahead of a message that still waits for its authority or its child nor behind it: it is `busy`, and the client asks again.
Check authority before assigning a send counter and again at emission.
An unknown result preserves ordered work while recovery is possible.
During an orderly shutdown, already numbered data can drain only while its captured authority is current.
If a numbered frame cannot leave because authority was revoked or did not recover within two seconds, the channel uses the failure close.
An authenticated BYE cannot skip that counter.
If no numbered data must be suppressed, the hub sends an authenticated BYE.
The initial attach, resume reply and binding announcement complete synchronously.
The file-download capability check opens and closes its directory roots inside one nonwaiting grant-lock attempt.
A busy or failed check omits the capability from the immediate hello.
After a busy check, the readiness publisher retries off the main loop for up to one second for the original connection and attachment.
It recomputes readiness and sends a scoped hello inside the lock without replaying history or pending questions.
A refusal caused by a busy grant lock can send a generic `busy` immediately after a read-only authority check.
Other admitted file-download and image-upload refusals can wait off the main loop for up to one second.
Delivery rechecks the owner. An upload caller that is no longer the owner, or whose service has closed, hears `unavailable` on the connection that asked, and never a reason.
A download refusal goes only to the attachment and the grant that asked, and says `unavailable` when the transfer belongs to an earlier one.
A still-attached upload caller whose grant was revoked gets `unavailable`.
Malformed upload refusals decide their code at delivery, and download invalidation joins terminal refusal work before releasing roots.
Browser link receiver contention uses its existing `capacity` response without consuming the request sequence.

## Authority-check cost

With an owned full enrollment and no writer contention, 1,000 outgoing frames' authority checks used 28,000 synchronous filesystem calls before this change and 2,000 after it, counted on Bun 1.5.0.
The old count includes both authority checks per frame and the lock publication, ownership reads, and release.
In the same probe, measured process CPU for the synchronous checks fell from 1,678 ms to 45 ms on Bun 1.5.0 and from 1,759 ms to 43 ms on Bun 1.4.2.
The probe timed authority checks only, excluding serialization, encryption, and socket output.
