# Native visual acceptance

Visual acceptance is tied to the exact commit under review. A screenshot from a
different checkout, build, or simulator does not satisfy this gate.

## Before capturing

1. Commit the native changes. Exact acceptance rejects a dirty native tree.
2. Run `packages/native/scripts/build-exact-native.sh --expected <commit>`. It
   builds both schemes from that worktree, embeds the full commit in each app,
   verifies both bundles, and writes `acceptance-receipt.txt` with the source,
   Xcode, scheme, destination, and bundle hashes.
3. For iPhone runtime acceptance, boot the intended simulator and add
   `--simulator <device-identifier>`. The verifier uses Xcode's local simulator
   signing so Keychain-backed startup works, installs the built app, and
   independently checks the commit embedded in the installed bundle before
   evidence is used.
4. Use `packages/native/scripts/open-exact-xcode.sh --expected <commit>` when
   opening Xcode. This refuses a different or dirty native checkout.
5. Use an iPhone simulator at a standard text size, then repeat the affected
   screen at Accessibility 5. Test both light and dark appearances.
   A change to the shell, the Board or any layout that reads a size class is also captured at the wide and the narrow ends: an iPad full screen, the narrowest regular-width iPad window the change claims, and the iPhone Duo folded and unfolded (the iPhone Duo simulator in Device Hub, Xcode 27.1 or later, with its fold controls). A pose or size that could not be run is listed as not run, with the reason; "checked on iPad and iPhone Duo" without a receipt and screenshots is not evidence.
6. Repeat affected translucent surfaces with Reduce Transparency enabled and
   animated state changes with Reduce Motion enabled.

## Interaction checks

- Every visible control performs an action; no preview-only default callback is
  accepted in production UI.
- Tap targets remain at least 44 by 44 points even when their visual treatment
  is compact.
- Long labels wrap without clipping, overlapping, or forcing horizontal scroll.
- Selection is communicated once, without nested borders or duplicate shapes.
- Pending, sending, answered elsewhere, failed, empty, and disconnected states
  are distinguishable without relying on color alone.
- VoiceOver labels describe the action and do not read decorative icons.
- Keyboard focus, Escape/cancel, and default actions work on Mac.

## Required evidence

Capture the changed screen at standard size and its highest-risk variant (long
content, Accessibility 5, or reduced effects). Attach the generated receipt and
record the screenshot filename, device, OS, appearance, text size, result, and
any accepted limitation in the pull request. Evidence without a matching bundle
commit and receipt is stale and must be rejected.

## CP-MAC menu bar, Dock and This Mac settings

The manager or owner records an announced run from the exact head on a reserved
loopback port (18790–18799) and an owned scratch hub.
Attach the exact build receipt and the ad hoc signed Debug Mac entitlement receipt.
For a launch that needs isolated Keychain identity, use the provisioned fixture
below.

- Capture warning, disconnected, calm and needs-you states in light and dark,
  at standard and increased contrast. Check the count and lower-right hold dot
  at 1x and 2x, including beside nearby menu bar items.
- Record the VoiceOver sentence and tooltip. Confirm that the dot disappears
  when the matched hub disconnects, is replaced, or supplies an older or
  unknown status. Record which Level 1 states came from protocol fixtures.
- Record the Dock menu and main sidebar with the menu item both shown and hidden.
  Confirm Settings remains reachable when hidden, and verify keyboard focus and
  accessibility names for Save and Reset.
- In Settings → This Mac, capture read-only without a grant, granted Save and
  Reset, invalid config and a hand-edit conflict followed by a reread.
  Inspect the old, absent or replaced hub states as well.

Headless component renders and unsigned builds are separate receipts. The
ad hoc signature records the build and effective entitlements. A provisioned
runtime run, a physical hold and distribution each need their own evidence.

## Isolated Mac Debug fixture

Do not launch a Mac fixture until N2 passes and the owner has provisioned and
signed a disposable Apple Development app for the exact reviewed commit.
Ad hoc signing does not establish access to data-protection Keychain groups.
Use a fresh lower-case UUID for the fixture and a bundle identifier of
`live.yooz.remi.fixture.<uuid>`, which also gives the app its own preferences domain.
Use a separate sandbox container and no shipping application group.
Before signing the disposable fixture, remove `MacPushService.appex` from the
app's `Contents/PlugIns` directory.
Before launch, verify that `Contents/PlugIns` contains no `.appex` bundle: the
system starts an extension without the fixture launch argument.
Provision three distinct data-protection Keychain groups with the app identifier
prefix and these suffixes: `.live.yooz.remi.fixture.<uuid>.identity`,
`.live.yooz.remi.fixture.<uuid>.image`, and `.live.yooz.remi.fixture.<uuid>.push`.
The owner sets `RemiFixtureIdentifier`, `RemiFixtureIdentityGroup`,
`RemiFixtureImageGroup`, and `RemiFixturePushGroup` in the signed fixture's
Info.plist to that UUID and the respective full group names.

Before launch, verify the signed app's commit, bundle identifier, Apple
Development signature, sandbox, effective Keychain groups, application groups,
and provisioning profile against the disposable groups.
Do not launch if any group is missing, a shipping group is present, or the
signature or provisioned access cannot be established.
Launch that verified Debug executable with the single argument
`--remi-debug-fixture-keychain` and connect only to the reserved fixture hub.
When `--remi-debug-fixture-keychain` is present, any failed fixture check causes
the process to write a fixed refusal line and exit with status 1 before creating
any window, view or store. The checks in `NativeFixtureKeychainScope.validate`
cover the fixture identifier, bundle identifier, three distinct fixture groups,
effective Keychain entitlements and application groups; selection also requires
a sandboxed app with readable entitlements. The fixture does not register for
push notifications.
Release ignores this argument and must never be used for a fixture run.

After the owner-approved session, dispose of only the exact items and isolated
container created for this fixture, using the recorded UUID, services, accounts,
and access groups. Do not delete a service or group wholesale.
Any optional real Keychain probe is limited to one random-service item and must
record successful exact-item deletion in unconditional teardown.
