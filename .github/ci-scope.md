# CI scope

CI runs on PRs to `main`, `develop`, and `epic/*`, and on pushes to `main`.
Spelling runs for every CI change except the duplicate stable bump.
The required CI jobs retain their existing display names and report scoped skips.

## Classifying a PR

The classifier reads the NUL-delimited Git diff from the merge base to the PR head and counts renames as a deletion plus an addition.
It unions the gates for every changed path.
Non-PR events, malformed PR data, unavailable Git input, empty diffs, and unknown paths select every gate.
Classify mode uses Python's standard library and Git.

The ten boolean outputs are `lint`, `typecheck`, `root`, `web`, `signaling`, `integration`, `notices`, `test`, `relay`, and `relay_soak`.
`typecheck` selects the job when any of `root`, `web`, `signaling`, `integration`, or `notices` is selected.
`relay` selects short controls and `relay_soak` selects the 61-minute soak.
The rules currently select both relay outputs together.

| Changed path | Gates selected |
| --- | --- |
| A Bun test name anywhere, matching `[._](test\|spec)\.[cm]?[jt]sx?$` case-insensitively | All |
| Daemon, shared, signaling, root tests, patches, scripts, npm, `.github/`, `.rules/`, root `package.json` or `bun.lock`, or root Bun, TS, or Biome configuration | All |
| `docs/PROVISIONING.md` | Test |
| `docs/agent-reference/profiles.md` or `.context/decisions/0019-push-kind-mutability-asymmetry.md` | Test, web, typecheck |
| `docs/relay-r7-gates.md` | Short relay controls and soak |
| Native files with recognized Apple, asset, script, Markdown, or Biome extensions | Lint for Biome extensions only |
| Native files with unknown extensions | All |
| Web package manifests and TS or Bun configuration | All |
| CSS under `packages/web/src/` or recognized image and font assets under `packages/web/src/assets/` | None |
| Other web paths | Web, integration, typecheck, test, short relay controls and soak |
| Other docs, `.context/`, `.serena/`, Markdown, root `CHANGELOG` or `CHANGELOG.md`, `_typos.toml`, and root Git or Docker metadata | Lint for Biome extensions only |

The lint extensions are `.json`, `.jsonc`, `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.mts`, and `.cts`.
Native Swift and Xcode acceptance runs through the local gates in [the native instructions](../packages/native/AGENTS.md).
The standalone macOS shell uses `macos-app.yml`, which runs only on `workflow_dispatch`.

## Workflow validation and release behavior

Validation runs on non-PR events and whenever the Git inventories or working copies of validator inputs differ or cannot be verified.
The inventory covers `.github/workflows/`, `.github/actions/ci-scope/`, `.github/scripts/`, and the actionlint configuration.
Validate mode checks workflow YAML for duplicate keys and integer job timeouts from 1 to 360 minutes.
It runs actionlint with ShellCheck disabled, allowing the existing disabled E2E job finding in `ci.yml`.
It exercises the classifier, checks output wiring, and verifies the relay receipt reader can load the classifier exports.

Relay R7 scheduling, manual dispatch, and the `relay-soak` PR-label entry point remain in the relay workflow.
The receipt reader checks Git object contents, the checkout inventory, and its existing producer evidence before reusing a soak.

On a push to `main`, `--stable-bump` checks for the exact version-only child commit from the release bot.
The commit must replace the development version with the stable version in the root package and both compiled-version markers.
The first push runs the normal gates. CI suppresses the duplicate run for the verified bump.

## Local checks

```sh
uv run --with pyyaml==6.0.3 python .github/scripts/check-ci-scope.py
python3 .github/scripts/ci-scope.py --base "$(git rev-parse origin/develop)" --head "$(git rev-parse HEAD)"
```

The self-tests look for actionlint on PATH or at `ACTIONLINT`.
CI requires actionlint and the hosted validation job supplies a pinned binary.
