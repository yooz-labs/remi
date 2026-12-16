# A3 evidence: Antigravity ACP qualification and the R4 audit

Redacted evidence for card A3.
Scratch paths read `<scratch>` or `<tmp>`, the home directory reads `~`, and the account name reads `<user>`.
No credential value appears anywhere.

**Outcome: blocked.**
ACP stays unavailable, and no launch path, writer or client route was built.
Two of the card's stop conditions were reached:

1. **R4:** the `SessionRuntime` / optional terminal split needs 14 production files, more than the 10-file limit, so the lifecycle migration stops and goes to the lead as a separate prerequisite (`r4-audit.md`).
2. **Hook isolation:** agy 1.5.31 loads workspace hooks again at the start of every `session/prompt`.
   A hook created after admission, between turns, runs on the next turn (H2b), and no launch flag that was tried prevents it (H4).
   Remi's pre-input recheck refuses the next input once the file exists (H2a), but a check/use window remains between that recheck and agy's own load at the start of the turn, and nothing verified closes it.

The policy half of the qualification passed: the strict private home is an enforcing human-approval policy (below).

## Files

- `qualification.json`: the run of `bun run packages/daemon/tests/harness/agy/acp-policy-live.ts --evidence <this folder>` at `58a8ff9a` (exit 1, "blocked: ACP stays unavailable", 30 pass, 1 fail).
  It holds the receipt (binary path, sha256 and version, settings sha256 and contents, user-config hashes, launch arguments, environment keys) and every check with its detail.
- `acp-frames.jsonl`: every ACP JSON-RPC frame of that run, labeled by probe, long frames truncated at 1500 characters.
- `r4-audit.md`: the runtime-split count and how it was measured.

## How the run was set up

- Binary: `~/.local/bin/agy` 1.5.31, sha256 `e130e3cf...98dd8` (full value in `qualification.json`).
- Launch: `agy acp --stdio --process-per-session`, no shell, no bypass, settings or directory flags, with the environment built by `buildAcpEnv` (`HOME`, `LANG`, `PATH`, `TMPDIR` only).
- Each home is a disposable private agy home under a fresh 0700 scratch root, with `settings.json` written by the script.
  The script signs it in only when the owner names a sign-in file in `REMI_A3_AGY_AUTH_FILE`.
  It copies that file 0600 into the disposable home, never logs it, and deletes the whole root at the end.
  This run used the owner's agy sign-in, which differs from M1, where copying the owner's sign-in was called out of bounds; see "Questions for the lead" in the PR.
- Workspaces are fresh `git init` folders; every hook is an inert sentinel that only touches a file under `<scratch>/sentinels`.
- Every verdict comes from markers on disk and the RPC frames, not from what the model says.

## Policy (P, X, E, R): qualified

Qualified policy: `{"toolPermission": "strict"}` in the private home's `.gemini/antigravity-cli/settings.json`.

| Check | Result |
| --- | --- |
| P1 unlisted command, deny | one `session/request_permission` before any effect; marker absent after |
| P2 unlisted command (`env > file`), allow once | prompted with the marker absent, then completed |
| P3 workspace write (new file), deny | prompted, `write_file` failed, file absent |
| P4 workspace write, allow once | prompted, then the file exists |
| P5 edit of an existing file, deny | prompted, `edit_file` failed, content unchanged |
| P6 outside-workspace write, deny | prompted, file absent |
| P7 outside-workspace command, allow once | prompted, then completed |
| P8 | human allow-once completed a real shell action and a real file action |
| X1 permissive home (`always-proceed` plus `permissions.ask: ["command(uname)"]`) | the ask rule still prompts (the S1 control) |
| X2 the same permissive home | an unlisted command ran with no prompt; the judge rejects it |
| E1, E2 | the launch environment and the environment of agy's own command carry no `REMI_*` variable (23 variables, none `REMI_*`) |
| R1 to R4 | the receipt pins the home; refuses the permissive home; is unchanged after all runs; retires on a changed settings file |

Every permission request offered only `allow_once` and `reject_once`.
Under `strict`, agy also prompts for `read_file`, which the probes allow where a turn has to go on.

## Hooks (G, H)

| Check | Result |
| --- | --- |
| G1 to G10 (offline guard) | refuses `.agents/hooks.json`, a symlinked workspace, a linked `.agents` root, a dangling `hooks.json` link, `.agent`, `_agents`, `_agent`, plugin hooks, `plugins.json` pointing outside, hooks at the repository root from a subdirectory, and an unreadable root; admits inert rules and skills; no sentinel fired |
| H1 threat baseline, no guard | agy ran the workspace hook (`SessionStart`, `PreInvocation`) |
| H2a | the guard admits the clean workspace and refuses it once a hook appears |
| **H2b** | **a hook created between turns ran on the next turn (`PreInvocation`, `PreToolUse`, `PostToolUse`): the blocking result** |
| H3 | a hook created during a turn, after its first tool call, did not run in the two later tool calls of the same turn |
| H4 (information) | `--include-default-customizations=false` does not stop workspace hooks, present at start or created between turns |

H2b and H3 together show that agy reads the hook files once per `session/prompt`.

## Runs not in this folder

Three earlier runs used earlier versions of the script and are not kept.
The first stopped at R1 because agy creates an empty `.gemini/config/projects/` folder, which the receipt now pins.
In the second, H3 was inconclusive: it denied the read, so the turn ended before agy could load hooks again; the script now allows the reads and counts an inconclusive H3 as a failure.
The third matched this run.
H2b failed in the second, the third and this run.

## Provenance (A3b)

This folder is the historical, blocked #1923 run, at commits `58a8ff9a` (script) and `8950cb4f` (evidence).
It used the deprecated `REMI_A3_AGY_AUTH_FILE` setup, which copied an owner sign-in file into disposable homes; owner ruling Q2 (2026-12-15) prohibits that setup.
Its blocked H2b result documents agy 1.5.31's per-prompt hook reload, which the owner accepted under Q1 as a brief time-of-check to time-of-use (TOCTOU) window.
Fresh acceptance under Q2, against owner-provisioned signed-in homes only, lives in `evidence/A3b/`.
