# PR CI scope (#1359)

CI starts on PRs to develop/main. Relay R7 runs nightly against develop, on manual dispatch, and when the `relay-soak` label is applied to a PR (#1900).
The schedule takes effect when this workflow reaches default branch `main` and checks out `develop`.
The label forces the full relay controls and soak; remove and reapply it for a later PR head.
Fast relay tests remain in CI Test worker 4 when tests are selected. A shared Python classifier
reads the complete merge-base-to-head git diff, with deleted paths and both sides
of renames. The existing check names remain present: unrelated steps report a
successful scoped skip. A successful classifier selects full gates for missing history/event data or
unknown inputs. Classifier failure blocks runtime work.
Missing or invalid mandatory outputs fail the classifier job.
CI Scope Validation runs alongside Lint, Type Check and the Bun workers after CI Scope succeeds.
Validation failure fails the required Test check and blocks Auto Release.
Main pushes select full gates unless they match the duplicate stable-bump rule.
Manual R7 runs select the full relay gate.

| Inputs | Ordinary gates | R7 |
| --- | --- | --- |
| Docs, native Swift/Xcode files, web CSS/assets | Spelling; native JSON also Biome | Skip |
| Standalone fixtures under native RemiKit integration tests | Spelling; TypeScript also Biome | Skip when the consumer scan is clear |
| Native Apps workflow | Spelling + CI Scope Validation | Skip |
| `docs/PROVISIONING.md` executable bootstrap fixture | Spelling + full coverage | Skip |
| Owned tunnel proof scripts | Spelling; TS/JS/JSON also Biome | Skip |
| Web TS source/tests | Web source/tests and relay integration type checks, full coverage | Run |
| Daemon/shared/Worker inputs | All existing gates | Run |
| Exact wrapper suspend test/PTY fixture producers | All normal gates | Skip without external references |
| Exact CI coverage threshold shell reader test | All normal gates | Skip without external references |
| Exact Bun test diagnostics runner and its test | All normal gates | Skip with pinned coverage/workflow callers |
| Exact existing HookServer unit test modification | All normal gates | Skip with reviewed reference provenance |
| Named isolated unit tests and a finite reviewed helper family | All normal gates | Skip with exact modification, reference and runner proof |
| Exact CLI harness-wiring and secure-push teardown source readers | All normal gates | Skip with exact modification, helper/comment and runner proof |
| Root version or host build-target declarations only | Biome, root type check, notices, full coverage | Skip |
| Named release/admin/macOS workflows, distribution scripts, npm metadata | Biome, root type check, notices, full coverage | Skip |
| CI routing/classifier/workflow validation changes | Spelling + actual diff corpus/YAML/actionlint | Skip |
| Normal CI execution changes | Affected Lint/Type Check/Test commands + workflow validation | Skip unless toolchain/global inputs change |
| R7 commands/actions/env/pin/runner/timeout/test-list changes | Workflow validation | Run |
| Exact complete CLI default transition (#1473) | All existing gates and short relay controls | Skip only attached-session soak |
| Exact complete dormant full-decoder transition (#1170) | All existing gates and short relay controls | Skip only attached-session soak |
| Exact complete image-worker entry transition (#1170) | All existing gates and short relay controls | Skip only attached-session soak |
| Dependencies, toolchain/global config, unknown input or unavailable comparison | All existing gates | Run |

Root package exemptions compare parsed JSON objects. Only `version` and named
host build-target script declarations are removed from the comparison; a changed
dependency, unrelated script or unknown field selects R7. The historical Darwin
x64 declaration is recognized to allow its removal, not to add Intel acceptance.
Biome already excludes packages/web; web-only changes do not install it to check
an ignored directory. Web TS retains conservative R7 coverage until a verified
dependency trace supports a narrower classification.

TypeScript fixtures under `packages/native/RemiKit/Tests/Integration/`
select Biome. The classifier checks the base, head and merge-base for regular
fixture files and scans for TypeScript and Python fixture basenames outside the
native tree. It checks the whole fixture family because one fixture can load another.
Discoverable Bun tests, external consumers, unknown native inputs and failed
scans select full gates. A discoverable native Bun test also restores full gates
on a fixture change, since it can consume the fixture through another helper.
`native-app.yml` changes select workflow validation.
Mixed diffs also select the gates for their other inputs.

The exact `packages/daemon/tests/cli/wrapper-suspend.test.ts` and
`packages/daemon/tests/cli/fixtures/wrapper-suspend-pty.py` producers retain every
normal package/type/lint/test/notice/Mac gate while skipping only relay. A fixed
`wrapper-suspend` scan at both base and head covers all packages (including native),
root tests/scripts and GitHub workflows/actions/scripts, excluding these two producer
paths and the exact classifier/corpus self-tools. Their expected test-to-fixture reference does not select relay; any other
reference or scan error restores all gates. Source, package, unknown neighbor or
renamed producer changes remain conservative. This is not a generic test exemption.
Literal scans may match comments/data and cannot discover computed references.

`packages/daemon/tests/ci-coverage-threshold.test.ts` has its own exact exemption:
this consumer exercises the existing CI shell body and still selects every normal
test/type/lint/notice/Mac gate. Only relay skips. Both-endpoint basename scans cover
all packages, root tests/scripts and GitHub workflows/actions/scripts, excluding
only the test itself and the exact classifier/corpus self-tools. Any other
reference or scan error restores all gates. Source changes and unknown neighbors
or renamed tests remain conservative; this is separate from the wrapper producers.

The CI-only Bun test diagnostics runner at
`scripts/ci/run-bun-test-with-diagnostics.ts` and its actual-process test at
`packages/daemon/tests/ci/run-bun-test-with-diagnostics.test.ts` form one exact
two-file producer pair. Both must be regular-file modifications in the
merge-base-to-head diff and regular files at base, head and merge-base. The
complete changed path set may also contain only the classifier, its corpus,
this scope document, and ordinary documentation. The `ci.yml` coverage job,
workflow command contract/checker, and coverage-threshold test are pinned to
their reviewed mode/blob at all three refs. Fixed-string scans at both endpoints
reject any other runner reference in package, test, script, workflow, action or
scope-tool trees; unreadable trees, non-regular entries, unexpected references
or changed caller pins restore every gate. The pair keeps the full normal
coverage, lint and root type checks and skips only relay. A partial pair,
rename, deletion, mode change, extra non-documentation path or mixed runtime
input runs all gates. This exception says only which workflow gates are needed;
it does not claim that the diagnostics resolve the observed Bun stall.

Only modifications of `packages/daemon/tests/hooks/hook-server.test.ts` may skip
relay; this test is outside the R7 workflow's actual test list. Every normal
test/type/lint/notice/Mac gate remains selected. The producer must exist as a blob
at both endpoints, and its actual merge-base-to-head name-status comparison must
contain exactly one `M` entry for that path. Independent additions on divergent
branches, type changes, unavailable/malformed status data, deletions, renames, unknown neighbors and mixed
runtime inputs retain full gates; this rule never clears relay selected earlier.
Both-endpoint `hook-server.test` scans cover all packages (including native), root
tests/scripts and GitHub workflows/actions/scripts, excluding only the producer
and the exact classifier/corpus self-tools. Whole files are scanned.
Both complete Git trees in these directories must contain only regular file
blobs: tracked symlinks and submodules restore all gates because `git grep` can
omit their literal targets. This tree-mode check has no path exclusions, and
unavailable or malformed tree metadata also restores all gates.

Two existing commentary references have reviewed immutable provenance:

| Path under `packages/daemon/tests/hooks/` | Git blob | Exact occurrence |
| --- | --- | --- |
| `fixtures/build-hook-corpus.ts` | `7568a1b1da3e696a169b2197d0aaf3c46d8bd75f` | Line 96, commentary on test contamination |
| `hook-diag-provenance-worker.ts` | `2f070d8de7da9247e8dc153f211dad76732b5d33` | Line 10, comparison with its own HTTP POST |

The corpus builder reads diagnostic JSONL, writes the redacted corpus and exports
filters used by its own test. The provenance worker imports the source HookServer
and is spawned by `hook-diag-provenance.test.ts`; neither consumes the exempt
test. Each endpoint must retain both exact Git blobs and exactly the single
matching complete comment line in each. Any changed/missing blob, extra, moved or
modified occurrence, other reference or scan failure restores all gates. This
allows reviewed comments without a whole-file exclusion or generic comment
stripping. Literal scans cannot establish the absence of computed references.

Four additional exact unit-test producers use the same bounded reference policy
(#1516): `packages/daemon/tests/cli/attach-client.test.ts`,
`packages/daemon/tests/harness/claude-session.test.ts`,
`packages/daemon/tests/server/origin-policy.test.ts`, and
`packages/web/tests/lib/push-answer-relay.test.ts`. Each qualifies independently;
no test directory or filename glob is exempt. Every ordinary lint, root/web/Worker/
integration type check, notice, full unchanged coverage suite and Mac gate remains
selected. Only the separate R7 workflow is omitted.

The complete PR diff must contain only exact modifications of those producers,
the classifier/corpus, this scope document and inert Markdown/CHANGELOG.
Executable provisioning docs, relay gate docs, rules, workflows/actions/contracts,
runtime source, dependencies/configuration, other tests and helpers restore all
gates. Producers must be mode-100644 blobs at base, head and merge-base, and their
merge-base-to-head status must be M. Add/delete/rename/type/mode changes and
unavailable, malformed or conflicting metadata restore all gates. The existing
lazy status map is shared only inside one classification.

Complete package/test/script/workflow/action/scope-tool trees and root files are
checked as regular blobs at all three refs. Their complete blob bodies are read
and hashed with the bounded object reader; missing/corrupt objects and failed
reference scans restore all gates. Each producer is scanned separately by its
literal `.test` basename. Only that producer and the exact classifier/corpus are
excluded, so another qualified producer cannot conceal a cross-import.

`attach-client.test` and `push-answer-relay.test` require successful no-match
scans. The only permitted external matches for the other two are five exact
comment lines, whose entire mode/blob and occurrence must remain unchanged:

| Comment file under `packages/daemon/tests/` | Blob | Line |
| --- | --- | ---: |
| `cli/log-guard-wiring.test.ts` | `86546f0dfd548ee9bfcf7a4953f34eec46f5b4cb` | 4 |
| `cli/push-token-refresh-wiring.test.ts` | `8eaef6d033da636805e2d95b4b2e5669284b5801` | 6 |
| `notifications/claude-turn-stop.test.ts` | `47fb9decbddd0a3556acbf326294228d08f85d35` | 10 |
| `notifications/turn-failed.test.ts` | `b9e41ede3f4c83341f69c84686586f4eb5951c8e` | 581 |
| `websocket-server.test.ts` | `bb6a7aa9f014839b6e7d87aa5385ef3970522041` | 124 |

The reviewed R7 workflow, root bunfig, its two actual preloads, Worker bundler and
Worker test entry, and `tests/integration/relay-r7-portability.test.ts` reader
also have exact mode/blob pins at all three refs. These prove the known runner,
preload, computed esbuild import and explicit fixture-list assumptions; changes
already present at both endpoints still invalidate the exception. A later Bun
workflow migration must review/refresh that runner pin or keep the full fallback.
Root package version bytes are not pinned, so an ordinary auto-bump at both
endpoints does not invalidate qualification. A package edit inside the PR is
still a mixed configuration input and restores every gate.

This literal-reference policy does not prove the absence of arbitrary computed
imports in every module. A new computed consumer requires source tracing and
review; it is not authority to extend this table or add a general test exemption.
The original HookServer qualification remains unchanged.

The proof exemption also scans source/test files at the PR head and target base for consumers;
any reference to either proof directory, or an unavailable scan, runs all gates.
Moving a candidate into a live caller cannot preserve its standalone exemption.
Files with Bun test/spec names under docs, npm metadata or proof directories also
run full gates, because suite discovery does not require an explicit import.
CSS exemptions cover web source, not tests.
Proof lint selection includes TS/TSX/MTS/CTS, JS/JSX/MJS/CJS and JSON/JSONC files.

`docs/PROVISIONING.md` is an explicit Markdown exception: the existing
`packages/daemon/tests/integration/key-provisioning.test.ts` reads its actual
shell/cloud-init blocks, compares them and executes the shell script. Changes,
deletion or rename therefore select the full Bun suite. Ordinary Markdown keeps
its exemption; comments referring to a document do not establish a consumer.

When Test is selected it still runs the entire existing suite once, with its
global 60% line threshold. R7 still uses the same actual wire controls and one
uninterrupted 61-minute attachment. Scope summaries identify selections; they
are not receipts that a skipped runtime gate passed.

Concurrency is per workflow and PR number. A newer PR head cancels only its
superseded run. Main push and manual runs have unique groups, preserving release
and explicit measurement work. Existing workflow triggers already avoid
feature-branch push/PR duplication. Release, tag and publication job bodies are
unchanged.

## Owner correction: validate routing changes with their own checks

CI classifier/action/workflow configuration changes run the actual git-diff
corpus and workflow validator, rather than unrelated Bun runtime tests or R7.
Parsed YAML execution comparisons include job commands/actions, runner, timeout,
environment and global inputs. Only validated routing fields in CI/R7/macOS and
their exact scoped gate jobs, the scope and validation jobs and exact inert
scoped-report steps are excluded. Publication/admin jobs retain their `if`/`needs`
and step conditions as execution inputs; release/admin workflows also retain
their triggers and concurrency. Auto-release/release-guard/sync prerequisites
are explicitly validated. Unknown jobs/fields, malformed YAML or missing comparison data
select full gates. Normal CI execution changes select the affected gate; R7
execution changes select R7. Scheduled/manual R7 and label-triggered PR runs retain full relay controls and soak.

CI Scope installs pinned PyYAML 6.0.3 to classify workflow diffs.
CI Scope Validation and Relay R7 scope run the real diff corpus and YAML
contract checks with pinned PyYAML and checksum-verified actionlint 1.7.12
when validation is required.
Validation checks stable names, gate conditions and selected command preservation.
The complete coverage/threshold/wire/soak bodies match SHA-256 contracts captured
from the original d2e90a89 workflow source, so comment-only marker no-ops are refused.
The full composite action order/commands/IDs/environment/output maps/pins also
match a reviewed canonical contract. The independent corpus validates this action
wiring before its scenarios, so deleting the standalone validator step fails too. Validator/tool changes execute these tools as
well as the classifier controls. No runtime result is inferred from a scope skip.

The owner cancelled R7 run 38040382125 at f2703da1. Test run 38040382107 also has an
incomplete/cancelled result; its cause is not attributed to the owner. Neither
is recorded as passed. The previous landing guard was stopped before this scope
policy revision.

Run `uv run --with pyyaml==6.0.3 python .github/scripts/check-ci-scope.py` for real temporary-git controls,
or `python3 .github/scripts/ci-scope.py --base <sha> --head <sha>` for a complete
existing PR diff.

## Actual setup failure and corrected failure routing

At 259f66af, the actual Ubuntu corpus lacked ACTIONLINT in its environment, even
though the pinned binary had installed successfully. Scope failures accidentally
activated the previous runtime fallback. The owned runs were cancelled and remain
failed/cancelled evidence. The control step now receives the explicit installed
binary path, verified with PATH excluding globally installed actionlint.

Every stable gate begins with the actual `Fail unvalidated scope` shell step;
a scope failure exits 1 before any runtime command. Runtime steps require scope
success. An action step validates every mandatory output as explicit true/false.
The corpus executes the actual failure shell and output-validator subprocesses,
while dedicated YAML checks enforce every runtime condition. Valid unknown input
classification still selects full relevant runtime checks.

## Dormant image staging codec (#1170)

Only the exact `STAGING_INPUTS` paths in `ci-scope.py` qualify: the shared
`image-staging.ts` module, its test, the generator/vectors/PNG/JPEG/README fixtures,
and the three named standalone staging codec proof adapters. They select every
ordinary lint/type/test/notice/Mac gate. Only R7 skips while the codec is dormant.
This is not a shared-package or proof-directory exemption.

The classifier checks actual merge-base-to-head A/M status and regular blob modes.
An addition must be absent at both merge-base and target base; a modification
must already exist at both. Missing source, deletions, renames, type changes or
unexpected exports restore all gates. The source's 19 reviewed public identifiers
must match `STAGING_EXPORTS`; adding an API requires reviewing this policy too.

Both target-base and head trees are scanned across packages, root tests/scripts
and all GitHub CI source/config surfaces, plus the exact executable fixture
`docs/PROVISIONING.md`. Only the exact producers and the exact
classifier/corpus self-tools may reference the module basename, public identifiers,
`image_staging` or `image_upload_` wire family. Whole text blobs are decoded as
strict UTF8; malformed text, NULs, unavailable objects or malformed tree metadata
restore all gates. Markdown prose and known binary assets are excluded from text
scans; the provisioning fixture remains scanned. Tracked symlinks/submodules and
secret file names fail closed before reads.
An old consumer removed by this PR still selects R7, as does a new consumer,
registry/export/helper/config change or any mixed runtime input. No prior gate
selection is cleared. Literal scans cannot discover deliberately computed names;
source ownership and future runtime integration still require review.

## Exact reservation accounting relocation (#1170)

A separate one-time rule owns three new daemon internals under `src/tunnel`
(`reservations.ts`, `journal-schema.ts`, `recovery-error.ts`), the two existing
proof adapters, the exact error import/re-export in proof `recovery.ts`, and the
five target-path changes in `settlement-mutations.py`. The exact optional new
`packages/daemon/tests/tunnel/reservations-adoption.test.ts` retains ordinary
coverage and verifies real filesystem accounting plus constructor/adapter identity.
Every ordinary gate is selected; only dormant relocation R7 work skips.

`ACCOUNTING_ORIGINALS` pins all 13 actual pre-relocation proof consumer blobs at
both target base and merge-base. `ACCOUNTING_HEAD` pins the seven mechanically
transformed files and optional test. Required files must make their exact A/M
transition as regular blobs; adapters have explicit exports and the error has
one constructor. These pins include implementation bodies, imports, exports,
comments and mutation strings. Unknown bodies, missing files, D/R/T transitions,
symlinks/submodules and future edits restore all gates.

Both endpoint trees receive the same strict text/mode/read checks and source
surfaces as the staging scan. Exact old/new module specifiers and all 13 public
identifiers are scanned outside the immutable known proof consumers and reviewed
producers/test. Identifier boundaries avoid unrelated `clientReservations` matches.
Unrecognized consumers, changed known consumers, unavailable objects, malformed
UTF8/NULs, errors and mixed runtime inputs restore relay. No previous selection
is cleared. This rule does not exempt a directory or permit future arbitrary
dormant edits; literal scans cannot prove the absence of computed references.
The existing staging export vocabulary and both-endpoint predicate are unchanged.

Module references require a slash-bearing path prefix or a quoted bare name in
explicit import/from/require syntax. Ordinary lowercase `reservations` comments,
JSON keys and counter properties are not module references. The corpus retains
the three actual native/Worker collision blobs and tests the complete published
repository tree with only the eight reviewed relocation entries replaced. This
full-tree control uses published ancestor objects and works before adoption;
it does not require unpublished source commits or new files in the caller tree.

## Short R7 fixture controls and the unchanged long soak

`relay` still selects setup, the entire existing short wire/authority suite and
artifacts. The separate mandatory `relay_soak` output defaults to `relay`; it is
not part of `GATES`, so existing staging/accounting selections stay unchanged.
Only the 61-minute step uses `relay_soak`. Its command/body hash, environment,
assertion, runner and timeout remain unchanged. An explicit report records a
scoped-out soak; it is not a receipt that the measurement passed. Scheduled/manual and label-triggered PR runs retain full behavior; unknown-input fallbacks remain conservative.

Either or both exact M-only changes to `tests/integration/relay-r3-drain.test.ts`
and `packages/signaling/tests/e2e/push.e2e.test.ts` may omit only the soak. Both
original/final full blobs and regular0644 modes must match the reviewed pins.
Companions may be ordinary nonexecuting Markdown/CHANGELOG only; PROVISIONING
and R7 acceptance documentation are excluded. Every ordinary gate and the short
relay flag remain selected. Other runtime/helper/config/unknown inputs retain
both phases.

Both complete endpoint trees retain identical non-doc objects/modes outside
the changed fixtures. Reviewed direct soak entry/import/launch nodes are pinned
at both ends, and strict whole-text caller scans cover both fixture basenames.
Unavailable objects, malformed UTF8/NULs, unexpected modes/paths/provenance or
new/removed/existing callers restore the soak. Literal scans cannot discover
computed references; reviewed trace pins and conservative inputs constrain this
exception. CLI trace normalization masks only its two compiled-version return
values, both equal to the package version; package normalization masks only its
single version value. Every other byte/field stays fixed. This permits a normal
consistent upstream counter bump at both endpoints, not version companion edits
in the fixture PR.

Action outputs/env and YAML contracts require explicit true/false for both flags;
missing, blank, malformed or soak=true/relay=false values fail scope before runtime
work. Actual full-tree controls use published ancestor objects and copied approved
fixture bytes, without depending on unpublished fixture commits or files.

## Exact descriptor and journal relocations (#1170)

`COLD_RELOCATIONS` separately pins the descriptor transition A and journal
transition B. A owns the two dormant daemon descriptor/type modules, two exact
proof adapters and identity test. B owns the two dormant daemon journal modules,
two exact proof adapters, two mutation target updates and identity test. The
ordered combined A-to-B diff is also checked against the same pins. This is a
one-time transition rule, not an exemption for later edits or a directory.

Every required producer must make its exact A/M transition as a regular file
with the reviewed whole blob and mode. Both target base and merge-base retain
the pinned original producers and known consumers; the head retains their exact
reviewed successors and unchanged dependency blobs. A B-only transition requires
A's reviewed descriptor producers and test already at both bases. The combined
transition checks the pre-A originals and final A/B successors. Missing or changed
bodies, exports, imports, consumers, mutation targets, modes, additions at an
unexpected base, deletions, renames and type changes restore all gates.

Strict mode checks cover complete tracked repository trees. Whole-text scans
read every regular text input at target base and head, with the existing
Markdown/known-binary exclusions; executable provisioning remains scanned. Boundary-delimited public API names,
exact qualified paths, and literal relative or known `@remi/daemon/*` imports are
checked. Unambiguous JS Unicode/hex escapes are decoded before resolution; unresolved
relative/daemon-alias escapes remain conservative. Relative references resolve
against their containing file: the actual
Worker `./admission.ts` resolves to Worker admission, not the dormant tunnel
module. Unknown bare module references and daemon aliases with dot segments matching
a candidate name remain conservative. Import comment trivia is recognized. Generic lowercase properties and longer identifiers do not claim
these APIs. Unknown consumers, unavailable objects, malformed UTF8/NULs, secret
file names and symlinks/submodules restore all gates before exclusion.

A complete qualified B transition alone passes the existing accounting overlap
preflight; the old accounting qualification and its producer pins remain
unchanged for every other input. Pure exact relocations and ordinary Markdown
companions select every ordinary gate while `relay` and therefore `relay_soak`
remain false. Any additional runtime/helper/registry/index/config input, including
executable provisioning or R7 documentation, restores relay. No previously
selected relay work is cleared and no workflow or measurement body is changed.

The real full-tree corpus reconstructs reviewed candidates from published
original objects plus copied exact transforms/adapters/tests and asserts their
whole Git blob IDs. Its A, B and ordered A-to-B controls work before either
adoption commit lands. Literal scans do not prove the absence of computed
references; future runtime callers and packaging still require their own review.

The published root `.env.example` is a public sample, qualified only by its
exact reviewed regular mode/blob. It is read-validated and reference-scanned;
changed samples and other `.env*` names are refused before content reads. Known
producer/consumer blobs are also validated for availability, type, length, UTF8
and NULs before their references are excluded. The existing proof digest mutation
reader is pinned as an immutable consumer; its body and target remain unchanged.

The same exact fixture rule now also qualifies the reviewed M-only
`packages/daemon/tests/connection-auth.test.ts` transition. It waits for the
existing real authentication success/failure callbacks in its two-client test;
its keys, assertions, authentication policy and original deadline stay fixed.
Any one, pair or all three reviewed fixture transitions select ordinary gates
and the full short relay suite while omitting only the unchanged long soak.
The Connection, Authenticator and IdentityStore production blobs are additionally
pinned at both endpoints. Three existing comment-only auth-fixture references
have exact regular whole-blob and single complete-line provenance; changed,
missing or unreadable commentary or extra references restore the soak. Old
fixture reference matches remain conservative, with no general comment stripping.

When the auth fixture is changed, its token is also scanned through tracked
regular root execution/config text at both endpoints, including the exact
public `.env.example` sample. Other secret names, unreadable root inputs and root
callers restore the soak. The original two-fixture-only scan surfaces and token
matching remain unchanged.

The two exact adoption tests also carry the reviewed leading triple-slash
reference to `scripts/tunnel-storage-proof/assets.d.ts`. The single declaration
line supplies the existing native-helper asset types to root TypeScript analysis;
every runtime test byte stays identical. Only the corrected whole test blobs
qualify, including the corrected descriptor-test base pin for B. The referenced
published declaration asset is pinned unchanged as a regular read-validated known
input at both endpoints. Removed/altered references or changed/missing declaration
assets restore full runtime gates; this is not a generic type-change exemption.


## Exact native journal helper relocation (#1170)

One named helper transition retains all ordinary gates and skips relay only for
the complete seven-path move. The factory body and fixed C source remain exact;
the proof factory becomes a single explicit re-export, its declaration moves to
the daemon with an exact reference, and the new real filesystem test shares the
same factory. Existing proof probes and descriptor/journal adoption tests have
immutable whole-blob and regular-mode provenance at both endpoints.

Only the old proof `recovery-native.c` has a null head pin: its original regular
blob must exist at both bases, the head must omit it, and Git must report its
exact D transition. Every other pin keeps its existing strict A/M semantics.
Helper compositions are refused; the reviewed descriptor-plus-journal transition
remains unchanged. No directory, deletion or native-helper exemption is added.

Helper-only reference checks include the exact old and new C assets. Relative
and known daemon-alias literal imports resolve with the `.c` extension intact;
qualified launch/config strings and Unicode/hex escapes are checked too. Unknown
relative escapes, bare candidate identity escapes and qualified C string escapes
stay conservative. A same-basename
C asset elsewhere does not name this helper. Existing A/B TypeScript resolution
and whole-tree mode/read/type/length/UTF8/NUL/secret-name checks stay intact.
Daemon production source also checks exact references to the two verified factory-
calling proof probes, their two actual dispatch wrappers and the three direct
helper-calling tests. It reuses the existing literal relative/alias/suffix/escape
resolver without an import graph or generic directory rule. The existing proof
entry/probe uses remain allowed as pinned standalone inputs; both dispatch wrapper
blobs are additionally pinned unchanged and read-validated.
Literal checks cannot establish absence of computed references.

The real Git corpus reconstructs the move from published originals plus the exact
prefix, declaration split, adapter and reviewed test literal. Candidate commit
objects are unnecessary. Complete moves and ordinary prose companions qualify;
incomplete or reversed moves, changed pins, modes, status, restored old C source,
missing/malformed objects and consumers at either endpoint restore full gates.
This qualification does not activate transfer handling, client support or a
capability advertisement.


## Exact image header admission adoption (#1170)

The named D1 policy qualifies only four exact source transitions with ordinary
prose companions. Every ordinary gate remains selected; relay and soak may skip
only after the complete fixed producer, caller, dependency and runner checks.
D1 compositions with descriptor, journal or native-helper changes are refused.
Previous A/B/C policies and their reference matcher remain unchanged.

The reviewed header parser has 13 exact bound-proven number assertions and three
required parentheses; its emitted JavaScript is identical to the original proof.
Only its exact new whole blob qualifies, together with the explicit proof adapter,
fixed snapshot matrix transforms and identity/refusal test. This is no generic
parser, directory or type-assertion exemption. Header admission does not establish
full pixel validity, portable resource limits, active transfer handling or clients.

Both target base and merge-base retain exact published original producers and
fixed proof caller/dependency/runner blobs; the head retains their exact reviewed
successors. Root config/lock inputs are pinned. The existing synchronized package
and CLI version checker validates all three tree contexts, retaining its exact
published normalized bytes and rejecting any other runtime or metadata changes.
Only the two exact pinned PNG/JPEG fixtures have a D1 binary read branch: batch
object type, length and framing plus the actual Git blob digest are checked before
text decoding. All other strict tree, mode, read, UTF8, NUL and secret-name rules
stay unchanged.

Unique `admitImage` and `MAX_INPUT_BYTES` identifiers and exact old/new producer
and exact decoder/approval/policy runner paths scan tracked text. The generic
`Dimensions` type name is resolved
through module references rather than a global word scan. Daemon production
source also refuses references to the eight verified decoder/process/probe/entry
callers and the new direct test; their pinned standalone uses remain allowed.
A small D1 wrapper reuses the existing resolver for original, Unicode/hex-decoded
and conservatively identity-unescaped spellings. D1 runner asset imports, readers
and launch strings resolve only the three exact Python paths with `.py` intact;
unrelated resolved same-basename files stay nonconsumers. The old TS matcher is
unchanged and no generic import graph or Python namespace rule is added. Literal scans do not prove absence of computed references.

The real-Git corpus constructs the four candidates from published originals plus
exact count-guarded transforms and adapter/test literals, asserting their Git IDs.
It needs no unpublished source object. Existing 1,451 scenarios remain intact;
D1-specific producer, caller, runner, asset, metadata and mixed-transition controls
reuse the same owned histories and generic conservative fallback campaign.


## Exact CLI default and dormant decoder transitions

Two separately named transitions keep every ordinary gate, type check and actual
short relay control enabled. Only the 61-minute attached-session soak can skip.
The workflow, test list, assertions and deadlines are unchanged. This exception
does not claim that the soak ran or passed.

The CLI default transition requires all 16 reviewed source/test paths: exact
original modifications and absent additions at base and merge-base, and exact
final regular modes/blobs at head. Both child-launch paths explicitly select
Claude for omitted legacy/native requests; the existing resume starter reaches
that same path. Shared wire/store omission remains Claude. The two compiled CLI
version returns and root version may change only together, through the existing
normalization; every other CLI/package byte must match the reviewed role.

The full decoder transition requires all 10 exact source/support paths, including
the two daemon dependencies, Bun-generated lock, declarations, proof adapters,
both snapshot runners, notices and real-fixture test. PNG 7.0.0 and JPEG 0.4.4
are pinned; qrcode retains PNG 5.0.0 and every other lock entry stays unchanged.
The selected 42-member dependency tree and unchanged 17-package CLI license graph
were measured during source acceptance; scope classification matches their exact
source metadata, rather than repeating installations or claiming runtime use.
The CLI may be the entire reviewed old or final default-harness state, identical
through the decoder transition apart from synchronized version normalization.

Both rules bind 115 published production/gate inputs at base, head and merge-base
(the decoder's exact package/lock transition replaces those two original roles).
These cover relay counters/AEAD/BYE, timers, attached-session lifetime, authority,
child/session/harness wiring and test execution. Every other non-doc object/mode
is identical across the three refs. Ordinary prose may accompany the transition;
executable provisioning and R7 gate documents retain their usual checks.

Full-tree reference scans include root launch/config files. They reuse the
existing target-qualified relative/known-alias module matcher, trivia, literal
Unicode/hex escape handling and identifier boundaries. Exact producers and known
proof consumers are excluded only after strict object type/size/hash/UTF-8/NUL
reads; binary fixtures have exact mode/blob identities. The published root
`.env.example` sample is validated and scanned, while unknown actual secret-named
files are refused before content reads. These literal checks can conservatively
match data/comments and cannot prove the absence of arbitrary computed callers.
Unknown, partial, mixed, malformed, changed-core, new-caller and unavailable-object
cases retain all gates including the soak. No generic CLI/dependency exemption is
introduced, and the existing fixture and dormant-relocation policies are retained.


The decoder also has one exact complete D2+D3 alternative: all 10 decoder paths
plus all five controller/worker adoption paths must change together. The two
original proof controller/worker objects become exact adapter roles, with three
new daemon source/test paths absent at base and merge-base. The internal worker
functions and controller remain dormant; no production entry is selected. Partial
adoption, active production references, changed worker bodies or a mixed CLI
feature restore the soak. D2-only cases and all previous policies are preserved.

The image-worker entry has a separate exact transition rooted at public source
commit `b65935ca91b88e879c7912caa2995365faf684a9`, with public base
`ecf97af4349a7bbad24a4328c301097f59ed944e`. It requires all 12 reviewed source
paths plus exactly `.context/plan.md` and `docs/FILE-TUNNEL.md`. The root package
must contain only the seven reviewed `cli.ts` to `entry.ts` script changes, with
the existing synchronized version normalization; the daemon package must retain
only its reviewed `bin`, `start` and `dev` changes. Complete blobs and modes are
pinned for the release workflow, Dockerfile, notices, daemon manager and image
process. All other non-doc tree objects and modes remain identical across base,
merge-base and head.

This entry uses a separately named public baseline for core/support inputs.
Compared with the earlier frozen transition maps, the public base updates the
`bun.lock` and `packages/daemon/package.json` pins, and the already-published
decoder proof `process.ts` and `worker.ts` pins. Existing decoder adoption tests
are also pinned as unchanged proof callers. The prior CLI-default and decoder
maps remain unchanged. Full-tree scanning rejects additional entry/factory
callers and keeps the existing cold-image caller checks active; only the two
byte-pinned, already-existing decoder adoption tests are treated as baseline
callers. The source root and every admitted object must be readable from public
history. New source/support drift, a changed caller, package field, mode, extra
doc or mixed runtime/relay input restores the soak. This exact transition keeps
all ordinary gates and short relay controls selected and omits only the hour
soak. Its 26 appended real-Git controls raise the ordered corpus from 2,265 to
2,291 scenarios.

## Validation runs when its inputs change (#1476)

The composite action supports classification and validation modes.
Classification reads the actual PR diff and validates every mandatory gate
output. In CI the validation job separately runs `ci-scope.py --validation-needed`
and executes the full classifier corpus and workflow contracts unless the
decision returns explicit `false`. The job succeeds when validation is scoped
out. Relay R7 uses both modes in the same job.

One conservative input union covers the classifier, corpus, output validator,
workflow validator/contracts, this policy document, every CI script and scope
action file, both workflow YAML extensions and both current hook fixture files
read by `HOOK_TEST_COMMENTS`. Changed inputs, deletions, renamed old paths and mode
changes require full validation. The complete existing 2,265 controls remain in
the corpus; validation decision controls are appended.

A skip needs a readable ordinary pull-request event with exact commit IDs,
complete non-shallow refs/diff/merge-base and known checkout context. The current
HEAD must equal `GITHUB_SHA` in the declared workspace. It must be the exact head
or a two-parent merge checkout whose second parent is the event head and whose
first parent is the event base or a proven descendant of it. The REST
`merge_commit_sha` field is not an admission witness because it can lag the event
base; the checkout's actual parent graph is checked instead. Input inventories,
modes and blobs must agree at base, head, merge-base, checkout and the merge
checkout's first parent, and current input bytes must match those objects. Dirty
or untracked validator files and unknown Git/environment/context inputs retain
full validation.

Availability checks bind five published reconstruction roots and 225 published
original blob objects (the prior 222 plus the three #1476 policy inputs used by
#1480), including strict type/size/body/hash reads. They require
the roots' history/tree closure to remain available and never require the 31
unpublished candidate head objects reconstructed by the corpus. Missing,
malformed, corrupt, UTF-8/NUL or unavailable validation inputs select full
validation. No cached verdict or cross-workflow artifact trust is used.

On #1475 the unchanged 1,608-control predecessor corpus took 252.407 seconds in
CI and 324.713 seconds in R7. These are historical command-to-result costs,
separate from whole-job elapsed time. This change does not claim that an ordinary
hosted feature PR has skipped validation until such a run is measured; actual
classification and mandatory output checking remain required on that run.

## Duplicate stable bump on main (#1793)

CI Scope checks the push before classification.
The skip requires a single-parent, non-forced push to `main` with the exact
`chore: bump version to X.Y.Z` message and the release job's bot identity.
Git must show only the version field in `package.json` and the two marked
fallbacks in `cli.ts` changing from the matching dev version.
The original release-merge run still checks runtime, validation and tag creation.
The stable tag push triggers Release on the same commit.

## First valid-auth fixture readiness (#1480)

The hosted #1479 checkout failed the first valid-auth test after its fixed
100 ms wait, while the following full-handshake and fingerprint tests passed.
The correction waits for that Connection's existing `onAuthSuccess` or
`onAuthFailed` callback. Its original state/result assertions and deadline stay
fixed; production authentication is unchanged. Eight other 100 ms fixture waits
remain outside this correction. One bounded local control with genuine crypto
work did not reproduce the hosted failure; it is not a blanket flakiness fix.

The original two-client fixture qualification (`843726b` to `e189888`) remains.
A separate exact regular M-only transition (`e189888` to `298fdc4`) qualifies
only this additional test slice, optionally with ordinary prose. The whole
reviewed original or final #1473 CLI state must be the same at base, head and
merge-base. Auth modules, relay bodies/helpers, comment references and the public
sample keep their existing pins; the full tracked text scan must succeed.
Partial, reversed, mixed, unreadable or otherwise unknown changes restore the
soak. All ordinary gates and the complete short relay suite remain selected;
only the unchanged attached-session hour soak can be omitted.

This one four-path PR may also carry all three qualification files together:
`ci-scope.py`, `check-ci-scope.py` and this document. Their original blobs must
match the published #1476 inputs at base and merge-base; their complete regular
M-only head bytes must match the frozen executing policy files. This binds the
reviewed inputs and does not establish that changed CI is trustworthy by testing
itself. CI-input changes still require full validator execution under #1476.
Missing qualification files or other CI drift do not qualify.

The appended real-Git controls reconstruct the fixture from published original
bytes with four guarded replacements. They reuse the existing original/final
CLI recipes and full-tree runner. The complete four-path candidate uses the
reviewed executing CI bytes; its original policy objects became public when
#1481 landed. Reconstruction never requires an unpublished fixture or candidate
CI object, and all previously established scenario bodies and order are
preserved.

## Classifier lexical projection profile

The cold-reference checks repeatedly derived `Path.stem` and `Path.name` sets
from the same immutable target-path sets. The classifier now caches only those
pure lexical projections in bounded 32-entry LRU maps keyed by the complete
frozen target set. It does not cache file contents, Git/object state, scan
results, validation decisions or authority. The predicates and ordered control
corpus are unchanged.

The same S1 filesystem and pinned Python 3.14 cProfile command ran the full
2,291-control corpus at baseline `4afa6be43ec3c49ba3587afc11ff3dba88929158`
and candidate `b62afe6431a208ca6f62d91118e6fbcb8560255b`. Both exited zero; the
candidate passed 2,291/2,291 controls and verified source hashes unchanged
during measurement. Profiled elapsed time was 818.73 seconds at baseline and
747.26 seconds for the candidate (8.7% lower); cProfile's internal totals were
798.10 and 723.13 seconds. `Path.stem` calls fell from 14,226,524 to 103 and
`Path.name` calls from 20,989,082 to 2,689,924. These are instrumented profile
measurements, not hosted job times. No unprofiled baseline/candidate pair was
run, so they do not establish an unprofiled speedup. The full profile receipts
are stored with the 2026-10-13 S1 CI efficiency artifacts.

## Completed soak evidence reuse (#1206)

The initial source gate remains required. After the new head's short relay
controls pass, the relay job may reuse an earlier actual 61-minute measurement
for the same repository, PR, branch, declared base and effective checkout base.
The producer head must be a strict ancestor, and the unchanged classifier must
classify that intervening delta with explicit `relay_soak=false`. There is no
new dormant-module or test-directory exemption. All ordinary gates and fresh
short controls remain selected exactly as before; only the hour may be reused.

Admission requires completed successful run/attempt/job metadata and successful
actual short and long steps, not a green scoped skip. A bounded JSON producer
receipt binds the tested checkout/tree/parents, policy inventory, runner image
and Bun identity. It is written only after both actual steps succeed. Its exact
attempt-specific artifact must match GitHub's digest, run/head/repository and
non-expiry metadata. The consumer parses one bounded JSON member without
extracting or executing artifacts. Prior reused/skipped/cancelled runs cannot
become producers. The reused run, artifact and digest are reported explicitly;
the current head does not claim another hour measurement.

The complete validator inventory must agree at protected base, prior head and
current checkout, including the current executing bytes. Existing checkout,
public-object and dirty/untracked-input guards still apply. Main/manual events,
forks, base advancement, policy/toolchain/runtime/unknown-test changes, missing
objects or unavailable trust facts retain the original long gate. Lookup reads
at most 20 completed runs and three plausible candidates, within 30 seconds,
with no retry/wait loop. Expected evidence misses preserve the original flag;
unexpected helper failure fails the job before the soak. No cache lookup can
activate a runtime gate that scope had already skipped.

**Rollout status:** offline Git/ZIP/metadata eligibility and refusal controls
are configuration tests, not a successful live producer fixture. The initial
policy PR runs its real relevant gate and may emit a genuine receipt, but its
policy differs from protected base and cannot self-qualify reuse. First live
reuse acceptance belongs to the first later eligible PR after this policy
lands. No backfill, docs-only follow-up on the initial PR, measured savings or
completed live reuse pair is claimed. #1206 remains open for that acceptance.

## Exact dormant browser/download transition (#1170)

Only the complete reviewed seven-path addition is eligible to omit the hour:
`browser-links.ts`, `file-download.ts`, their exact tests and vector JSON files
under `packages/shared`, and the exact four-line barrel export addition. All
ordinary gates and actual short relay controls remain selected. The runtime
barrel can evaluate both modules; their exact reviewed initialization is pure
constants and guard closures, not an absent import. Neither codec is registered
or advertised, and no external operation caller was found in the reviewed graph.

Eligibility checks exact original/final blobs and A/M statuses, all three real
base/head/merge-base trees, 29 separately reviewed current runner/helper/caller
pins, and the synchronized package/CLI version trace. Historical transition
pins remain unchanged. Every other non-document input must stay identical.
Whole-tree scans detect literal imports, identifiers, wire tokens and entry
references already present on base, as well as new/removed callers. Arbitrary
computed references are a static-analysis limit; this is one fixed reviewed
transition, not a reusable dormant-source exemption. Partial families, edited
codec bytes, mixed runtime/auth/registry changes, executable documents, unknown
inputs, modes, renames, links, object/read errors or pin drift retain full gates.

The reporter uses two exact inert old/new mappings during migration; only the
current mapping validates. Three current workflow/validator caller pins move
with that wording-only change. Actual short/soak commands, measurement hashes,
Bun and bundler pins, timeouts, permissions and required names do not change.

A qualifying source run must show real ordinary tests/coverage and short relay
execution, with the long/reuse/producer steps explicitly skipped. Uploading the
short log artifact is expected. It is not a completed soak, reusable producer,
measured savings, live reuse or release acceptance. Any failed proof keeps the
existing full gate; push/manual runs remain full.

## Reviewed finite ordinary test/helper families (#1206)

The existing four isolated test rules retain their exact declarations and controls.
`packages/daemon/tests/cli/cleanup-budget.test.ts` is an additional isolated leaf.
`packages/daemon/tests/helpers/browser-link-service-fixture.ts` has one finite
family: the exact unchanged browser-link composition, ingress, service, rendered
browser and browser-controller test consumers recorded in the classifier. Only
the two named producers may change; consumer files are not editable exemptions.

Each producer must be an ordinary modification. At target base, PR head and
merge base, every consumer must retain its reviewed regular-file blob and every
matching import line must occur exactly as recorded. Each consumer's own stem
is also scanned for external callers; the family is never a whole-file scan
exclusion. The existing regular-tree, complete blob reads, runner, preload,
Worker loader and source-reader pins remain required. Unknown, removed old,
transitive or script consumers, metadata/object/read failures, and mixed runtime
or configuration changes restore every gate. The later D3 helper/script graph
is deliberately outside this family. Literal scans and pinned loader assumptions
do not prove the absence of arbitrary computed references.

A qualified family change retains all ordinary test, lint, type, notice and Mac
gates; only relay and its consequent attached-session soak are skipped. This
policy neither shortens the hour measurement nor qualifies an earlier hosted
run retroactively. Real Git controls preserve the original all-eleven baseline
and exercise the exact historical correction plus conservative counterexamples.

The Worker harness runner also accepts the exact reviewed `89cdbe0d` blob when
its historical pin is `df152a92`, at that path and regular `100644` mode only.
Those complete blobs differ solely in the cache comment: "once per test file"
became "once per loaded harness module". The original pin tables remain intact;
other comment, executable, path or mode changes still restore all gates.

The relay workflow runner pin `9fa98da6` also accepts four reviewed
`relay-r7.yml` blobs at that path and regular `100644` mode: `7d7cc4af` (the
#1623 Worker listener setup) and `915d257e`, which differs from it only in the
relay job's `BUN_VERSION` moving from 1.3.11 to 1.4.2 (#1273), and `12549b6d`
(the #1900 cadence, shared checkout and label-specific concurrency change), and
`bef698d9` (the #1793 scope job timeout). Any other runner
content, executable, path or mode change still restores all gates.

## Complete Test execution experiment (#1206)

The proposed Test runner discovers the complete filesystem test population using
Bun's default suffix/loader/directory rules, as pinned on 1.3.11 and rechecked on
1.4.2 for #1273 (Bun 1.4.2 found the runner's same 518 files), and root preloads. It
runs exactly two sequential processes: `remote-new-client.test.ts` alone, then
every other discovered file together. No new per-test timeout, filter, skip,
retry or parallel batch is introduced. The target has a manual exact case
multiset/assertion and finite test/helper source contract; CI never regenerates
it. An unconditional synchronous module-body marker must occur once in its
lane and zero times in the rest process. This proves lane-process loading,
not hidden child-process imports or general computed-reference absence.

Raw output is retained in `test-batches-output.txt`. Only a complete successful
population, unchanged source/discovery, proved owned-process cleanup and strict
canonical LCOV line union publish the one row in `test-output.txt`. The existing
numeric 60% line threshold reads that separate file unchanged. The union uses
Bun's unweighted mean of per-source covered/executable line fractions, including
zero-line files; neither weighted line totals nor batch percentages reproduce
that metric. Aggregate function/branch identities are unavailable and reported
as such. Source/map ambiguities fail rather than being omitted or renamed.

The target process is bounded at 300 seconds; the rest is bounded at 1200
seconds and the remaining 22-minute controller budget minus cleanup. The job
limit remains 25 minutes. Assertion failures remain failures, even if other
lanes finish; crashes/timeouts/cleanup/schema/input failures stop with remaining
files explicitly not run. Evidence uploads include failures. Normal scope rules,
short relay tests, actual 61-minute R7 bodies and native controls are unchanged.
This execution change requires real Test acceptance; a tiny line-union control
is not whole-suite coverage, a performance result or diagnosis of the original
pre-module stall. The previous unsuccessful controls remain unsuccessful.

The Test coverage step explicitly sets `E2E_BUNDLER=esbuild`, matching the relay
workflow's existing Worker bundler. In PR #1526's Linux ARM64 diagnostic, the
same ordered 139-file prefix reached the first secure-push case and timed out
while awaiting `Bun.build`, before Miniflare construction. With the existing
esbuild option, that prefix passed 2,500 tests and 8,090 assertions, including
the original case's 11 assertions. The earlier run bailed at its first failure;
these populations and timings are not a speed comparison. This is a measured
CI bundler workaround. The triggering preceding state and original pre-module
stall remain undiagnosed. Complete hosted Test execution, the remaining test
population, canonical line union and the unchanged 60% threshold still require
their actual gates. The workflow validator requires this environment on the
coverage step only.

## Two CLI source-reader leaves (#1206)

Only exact modifications of `packages/daemon/tests/cli/harness-wiring.test.ts`
and `packages/daemon/tests/cli-secure-push-teardown.test.ts` join the finite
isolated-test rule. They read CLI source text through the reviewed pure
`strip-comments.ts` helper; they do not execute the CLI. Every ordinary gate,
including the full Bun coverage suite and its 60% threshold, remains selected.

The helper's exact 100644/blob is required at base, head and merge-base, only
for these producers. Harness-wiring's sole known external match is one exact
comment at resume-follow.test.ts:10: that file stays fully scanned and
blob-pinned. Any changed file byte, extra/moved/modified reference, unknown
consumer, nonregular entry, object/scan failure or runner drift restores all
gates. This is neither a whole-file comment exclusion nor a computed-reference
resolver. A mixed runtime/helper/config/unknown path also restores all gates.

The existing R7 command, preloads and helper-entry pins are unchanged.
Additions, deletions, rename directions and mode changes cannot use this rule.
Main pushes and manual runs stay full. This only scopes future reviewed
test-only changes; it does not retroactively qualify an earlier run or repair
the separately held two-process test-runner experiment.

## Maintaining reviewed input and family consumer variants (#1831)

`ISOLATED_TEST_INPUTS` and `ISOLATED_TEST_FAMILIES` in
`.github/scripts/ci-scope.py` map each reviewed reference or consumer path to a
finite tuple of `(blob_sha, ((line_number, exact_line), ...))` variants. For
each tree (`base`, `head`, and `merge-base`) independently, `isolated_test_variant`
requires a regular `100644` entry matching one listed full blob SHA, verifies
each declared anchor line against the read blob body, and runs the full
reference scan for every node in the producer or family graph. The existing
`websocket-server.test.ts` `#1818` compatibility blob (`4531a89d`, line 124) and
the current browser-link family consumer blobs (`ec07c1b6` at line 39,
`486ea8a4` at line 13, `be59e4e8` at line 12) use this same lookup.

When a future PR legitimately modifies a file already pinned in
`ISOLATED_TEST_INPUTS` or `ISOLATED_TEST_FAMILIES`:

1. Keep every reviewed historical variant still exercised by historical replay
   controls; append a new `(full_blob_sha, ((line_number, exact_line), ...))`
   variant rather than replacing the historical pin.
2. Read the exact committed blob SHA and anchor lines from the reconciled target
   commit (`git ls-tree -r <ref> -- <path>` and
   `git grep -n -F -e <stem> <ref> -- <path>`). Confirm the file stays mode
   `100644` and introduces no unreviewed reference.
3. Do not add new consumer paths or exempt extra callers in the live graph
   without a separate graph review; unreviewed callers (such as the
   `file-download-*-fixture.ts`, `terminal-service-fixture.ts`, and
   `hub-relay-chat-acceptance.test.ts` callers of
   `browser-link-service-fixture.ts`) keep full gates.
4. Update `.github/scripts/check-ci-scope.py` to cover the new variant on a
   finite reviewed graph, independent per-tree selection, unknown-blob and
   wrong-anchor refusals, and extra-caller refusal, then run
   `uv run --with pyyaml==6.0.3 python .github/scripts/check-ci-scope.py` and
   `typos`.
