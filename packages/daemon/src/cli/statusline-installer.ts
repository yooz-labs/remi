/**
 * Install the Claude status line script under the selected Remi home.
 * statusLineTarget selects the default or profile settings path and whether
 * registration is allowed. Existing truthy statusLine settings are preserved.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { errorToString } from '@remi/shared';
import { canonicalPath } from '../profiles/resolve-profile.ts';
import { shellQuote } from '../session/shell-quote.ts';

function usageRecorder(remiDir: string): string {
  return String.raw`
# This process receives the original input on stdin and stores only validated windows.
record_usage() (
  umask 077
  base=__USAGE_BASE__
  dir=$(dirname -- "$REMI_USAGE_FILE")
  id=$(basename -- "$dir")
  if [ "$(basename -- "$REMI_USAGE_FILE")" != 'claude.json' ] ||
     [ "$(dirname -- "$dir")" != "$base" ] ||
     ! [[ "$id" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]] ||
     ! [[ "$REMI_USAGE_OWNER" =~ ^[0-9a-f]{64}$ ]] ||
     [ ! -d "$dir" ] || [ -L "$dir" ] || [ ! -O "$dir" ] ||
     ! cd -P -- "$dir" || [ "$(pwd -P)" != "$dir" ] ||
     [ ! -d "owner-$REMI_USAGE_OWNER" ] || [ -L "owner-$REMI_USAGE_OWNER" ] || [ ! -O "owner-$REMI_USAGE_OWNER" ] || [ -L claude.json ]; then
    cat >/dev/null
    exit 0
  fi
  stale() {
    modified=$(stat -f %m "$1" 2>/dev/null) || modified=$(stat -c %Y "$1" 2>/dev/null) || return 1
    current=$(date +%s) || return 1
    [[ "$modified" =~ ^[0-9]+$ && "$current" =~ ^[0-9]+$ ]] || return 1
    [ "$((current - modified))" -ge 5 ]
  }
  lock_identity() {
    identity=$(stat -f '%d:%i' "$1" 2>/dev/null) || identity=$(stat -c '%d:%i' "$1" 2>/dev/null) || return 1
    [[ "$identity" =~ ^[0-9]+:[0-9]+$ ]] || return 1
    printf '%s' "$identity"
  }
  if ! mkdir .writer-lock 2>/dev/null; then
    if [ ! -d .writer-lock ] || [ -L .writer-lock ] || [ ! -O .writer-lock ] || ! stale .writer-lock; then cat >/dev/null; exit 0; fi
    retired=$(mktemp -d .writer-retired.XXXXXXXX) || { cat >/dev/null; exit 0; }
    if ! mv -- .writer-lock "$retired/lock" 2>/dev/null; then rmdir -- "$retired" 2>/dev/null || :; cat >/dev/null; exit 0; fi
    if ! mkdir .writer-lock 2>/dev/null; then cat >/dev/null; exit 0; fi
    for old in "$retired"/lock/.usage.*; do
      [ -f "$old" ] && [ ! -L "$old" ] && [ -O "$old" ] && rm -f -- "$old"
    done
    for old in .usage.*; do
      [ -f "$old" ] && [ ! -L "$old" ] && [ -O "$old" ] && stale "$old" && rm -f -- "$old"
    done
    rmdir -- "$retired/lock" "$retired" 2>/dev/null || :
  fi
  lock_id=$(lock_identity .writer-lock) || { cat >/dev/null; exit 0; }
  tmp=$(mktemp .writer-lock/.usage.XXXXXXXX) || { [ "$(lock_identity .writer-lock)" = "$lock_id" ] && rmdir .writer-lock 2>/dev/null || :; cat >/dev/null; exit 0; }
  if ! exec 4>"$tmp"; then
    if [ "$(lock_identity .writer-lock)" = "$lock_id" ]; then rm -f -- "$tmp"; rmdir .writer-lock 2>/dev/null || :; fi
    cat >/dev/null; exit 0
  fi
  trap 'exec 4>&-; if [ -n "$tmp" ] && [ "$(lock_identity .writer-lock)" = "$lock_id" ] && [ -f "$tmp" ] && [ ! -L "$tmp" ]; then rm -f -- "$tmp"; rmdir .writer-lock 2>/dev/null || :; fi' EXIT
  # The parser sees at most 65537 bytes; nothing in the input is written to disk.
  payload=$(head -c 65537 | jq -sc '
    def window:
      if type == "object" and (.used_percentage | type == "number" and . >= 0 and . <= 100)
      then {usedPercentage: .used_percentage} +
        (if (.resets_at | type == "number" and . >= 0 and . <= 9007199254740991 and floor == .)
         then {resetsAt: .resets_at} else {} end)
      else null end;
    if length != 1 or (.[0] | type != "object") then error("invalid") else
      .[0] | {fiveHour: (.rate_limits.five_hour? | window), sevenDay: (.rate_limits.seven_day? | window)}
    end' 2>/dev/null)
  parsed=$?
  cat >/dev/null
  [ "$parsed" = 0 ] || exit 0
  now=$(jq -nr 'now * 1000 | floor' 2>/dev/null) || exit 0
  make_window() {
    key="$1"; prefix="$2"
    entry=$(printf '%s' "$payload" | jq -c --arg key "$key" '.[$key]' 2>/dev/null) || return 1
    if [ "$entry" = null ]; then printf '%s' null; return 0; fi
    pct=$(printf '%s' "$entry" | jq -r '.usedPercentage | tostring')
    reset=$(printf '%s' "$entry" | jq -r 'if has("resetsAt") then (.resetsAt | tostring) else "none" end')
    [[ "$pct" =~ ^[0-9.eE+-]+$ && "$reset" =~ ^(none|[0-9]+)$ && "$now" =~ ^[0-9]+$ ]] || return 1
    stamp="$now"
    for marker in ."$prefix"_*; do
      [ -d "$marker" ] && [ ! -L "$marker" ] && [ -O "$marker" ] || continue
      oldpct=$(printf '%s' "$marker" | cut -d _ -f 2)
      oldreset=$(printf '%s' "$marker" | cut -d _ -f 3)
      oldtime=$(printf '%s' "$marker" | cut -d _ -f 4)
      if [ "$oldpct" = "$pct" ] && [ "$oldreset" = "$reset" ] && [[ "$oldtime" =~ ^[0-9]{1,16}$ ]]; then stamp="$oldtime"; fi
    done
    keep=".$prefix"_"$pct"_"$reset"_"$stamp"
    if [ ! -d "$keep" ]; then mkdir -- "$keep" 2>/dev/null || return 1; fi
    [ ! -L "$keep" ] && [ -O "$keep" ] || return 1
    for marker in ."$prefix"_*; do [ "$marker" = "$keep" ] || rmdir -- "$marker" 2>/dev/null || :; done
    printf '%s' "$entry" | jq -c --argjson stamp "$stamp" '. + {capturedAt: $stamp}'
  }
  five=$(make_window fiveHour five) || exit 0
  seven=$(make_window sevenDay seven) || exit 0
  jq -nc --arg owner "$REMI_USAGE_OWNER" --argjson five "$five" --argjson seven "$seven" \
    '{version:1,owner:$owner} + (if $five == null then {} else {fiveHour:$five} end) + (if $seven == null then {} else {sevenDay:$seven} end)' >&4 || exit 0
  exec 4>&-
  [ ! -L claude.json ] || exit 0
  [ "$(lock_identity .writer-lock)" = "$lock_id" ] || exit 0
  mv -f -- "$tmp" claude.json || exit 0
  tmp=''
  rmdir .writer-lock 2>/dev/null || :
)
if [ "$1" = '--wrap' ]; then
  shift
  [ "$#" -gt 0 ] || exit 2
  temporary_root="$TMPDIR"
  [ -n "$temporary_root" ] || temporary_root=/tmp
  pipe_dir=$(umask 077; mktemp -d "$temporary_root/remi-usage.XXXXXXXX" 2>/dev/null) || exec "$@"
  if ! (umask 077; mkfifo "$pipe_dir/input" "$pipe_dir/timer") 2>/dev/null; then
    rm -f -- "$pipe_dir/input" "$pipe_dir/timer" 2>/dev/null
    rmdir -- "$pipe_dir" 2>/dev/null || :
    exec "$@"
  fi
  if ! exec 3<> "$pipe_dir/input"; then
    rm -f -- "$pipe_dir/input" "$pipe_dir/timer" 2>/dev/null
    rmdir -- "$pipe_dir" 2>/dev/null || :
    exec "$@"
  fi
  (
    # Keep a separate reader open even if the recorder supervisor exits early.
    exec 7< "$pipe_dir/input" || exit 0
    exec 3>&-
    (
    exec 6< "$pipe_dir/input" || exit 0
    exec 5<> "$pipe_dir/timer" || exit 0
    record_usage <&6 6<&- 5>&- >/dev/null 2>/dev/null &
    worker=$!
    (
      if ! IFS= read -r -t 2 completed <&5; then
        case "$worker" in ''|*[!0-9]*|0|1) : ;; *) kill "$worker" 2>/dev/null || : ;; esac
      fi
    ) 6<&- &
    timer=$!
    wait "$worker" 2>/dev/null || :
    printf 'done\n' >&5
    wait "$timer" 2>/dev/null || :
    exec 5>&-
    # A dead or unavailable recorder must not strand tee on its FIFO.
    cat <&6 6<&- >/dev/null &
    drain=$!
    exec 6<&-
    wait "$drain" 2>/dev/null || :
    ) 7<&- &
    supervisor=$!
    wait "$supervisor" 2>/dev/null || :
    cat <&7 7<&- >/dev/null
  ) 2>/dev/null &
  recorder=$!
  tee "$pipe_dir/input" 3>&- 2>/dev/null | "$@" 3>&-
  result=$?
  exec 3>&-
  wait "$recorder" 2>/dev/null || :
  rm -f -- "$pipe_dir/input" "$pipe_dir/timer" 2>/dev/null
  rmdir -- "$pipe_dir" 2>/dev/null || :
  exit "$result"
fi
`.replace('__USAGE_BASE__', () => shellQuote(path.join(remiDir, 'profile-usage', 'sessions')));
}

/** Resolve existing ancestors too, so a missing directory beneath a symlink stays outside. */
function canonicalWithMissing(value: string): string {
  let current = path.resolve(value);
  const missing: string[] = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.unshift(path.basename(current));
    current = parent;
  }
  return path.join(canonicalPath(current), ...missing);
}

export function statusLineTarget(input: {
  profileClaudeDir?: string | undefined;
  remiHomeOverridden: boolean;
  remiHome: string;
}): { settingsPath?: string; register: boolean } {
  if (input.profileClaudeDir === undefined) return { register: !input.remiHomeOverridden };
  const settingsPath = path.join(input.profileClaudeDir, 'settings.json');
  if (!input.remiHomeOverridden) return { settingsPath, register: true };
  const home = canonicalWithMissing(input.remiHome);
  const relative = path.relative(home, canonicalWithMissing(input.profileClaudeDir));
  let settingsInside = true;
  try {
    const stat = fs.lstatSync(settingsPath);
    if (stat.isSymbolicLink()) {
      try {
        const target = path.relative(home, fs.realpathSync(settingsPath));
        settingsInside =
          target !== '..' && !target.startsWith(`..${path.sep}`) && !path.isAbsolute(target);
      } catch {
        settingsInside = false;
      }
      if (!settingsInside) console.error('[warn] Skipping unsafe profile status line settings');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      settingsInside = false;
      console.error('[warn] Skipping unsafe profile status line settings');
    }
  }

  return {
    settingsPath,
    register:
      settingsInside &&
      (relative === '' ||
        (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))),
  };
}

/**
 * Build the statusline shell script. Takes `remiDir` as input so the script
 * references the correct status-file location.
 *
 * The generated script requires `jq` on the host system.
 */
export function buildStatuslineScript(remiDir: string): string {
  const escapedRemiDir = remiDir.replace(/[\\"$`]/g, '\\$&');
  return `#!/bin/bash
${usageRecorder(remiDir)}
input=\$(cat)
printf '%s' "\$input" | record_usage 2>/dev/null
REMI=""
PROFILE_LABEL=""
# REMI_PORT is set by remi when spawning Claude; status file is per-port.
# REMI_STATUS_BAR=1 means remi draws its own reserved-row status bar (#565), so
# the native statusLine drops the remi prefix and shows only model/context to
# avoid duplicating the remi fields just above the bar.
REMI_STATUS_FILE="${escapedRemiDir}/status-\$REMI_PORT.json"
if [ "\$REMI_STATUS_BAR" != "1" ] && [ -n "\$REMI_PORT" ] && [ -f "\$REMI_STATUS_FILE" ]; then
  IFS=\$'\\x1f' read -r S_PID S_CONNS S_STATUS S_REPO S_BRANCH S_ATTACHED S_QUEUED S_LABEL < <(jq -r '[.pid // 0, .connections // 0, .sessionStatus // "unknown", (.repo // "" | gsub("[\\u0000-\\u001f\\u007f-\\u009f]"; "")), (.branch // "" | gsub("[\\u0000-\\u001f\\u007f-\\u009f]"; "")), (.attached | if . == null then "unset" else tostring end), .queuedCount // 0, (.profileLabel | if type == "string" then explode | map(select((. > 31) and ((. < 127) or (. > 159)) and (. < 55296 or . > 57343) and . != 1564 and (. < 8206 or . > 8207) and (. < 8232 or . > 8238) and (. < 8294 or . > 8297))) | .[0:64] | implode | @base64 else "" end)] | map([.] | @tsv) | join("\\u001f")' "\$REMI_STATUS_FILE" 2>/dev/null)
  if [ -n "\$S_PID" ] && kill -0 "\$S_PID" 2>/dev/null; then
    # #755: label from the real attach state (exclusive PTY slot + queue), not
    # the raw connection counter (which also counts remi ls / kill / phone
    # list polls). "unset" = status file from an older daemon -> old label.
    CLIENT_INFO="no clients"
    if [ "\$S_ATTACHED" = "unset" ]; then
      [ "\$S_CONNS" != "0" ] && CLIENT_INFO="\${S_CONNS} client(s)"
    elif [ "\$S_ATTACHED" = "true" ]; then
      CLIENT_INFO="attached"
      [ "\${S_QUEUED:-0}" != "0" ] && CLIENT_INFO="attached (+\${S_QUEUED} waiting)"
    else
      [ "\${S_QUEUED:-0}" != "0" ] && CLIENT_INFO="\${S_QUEUED} waiting"
    fi
    # The status segment is Claude's agent status. The auto-approve cue that
    # used to replace it (#560) was removed with the evaluator (#1125).
    STATE="\$S_STATUS"
    PROFILE_LABEL=$(jq -nr --arg encoded "\$S_LABEL" '$encoded | @base64d' 2>/dev/null)
    REPO_BRANCH="\$S_BRANCH"
    [ -n "\$S_REPO" ] && REPO_BRANCH="\$S_REPO:\$S_BRANCH"
    REMI="remi:\$REMI_PORT\${REPO_BRANCH:+ \$REPO_BRANCH} | \${CLIENT_INFO} | \${STATE}"
  fi
fi
IFS=\$'\\t' read -r C_PCT C_MODEL < <(echo "\$input" | jq -r '[(.context_window.used_percentage // 0 | floor), (.model.display_name // "?")] | @tsv' 2>/dev/null)
if [ -n "\$PROFILE_LABEL" ]; then
  printf '%s%s%s\\n' "\${REMI:+\$REMI | }[\${C_MODEL:-?}] \${C_PCT:-0}% context" ' | profile:' "\$PROFILE_LABEL"
  exit 0
fi
echo "\${REMI:+\$REMI | }[\${C_MODEL:-?}] \${C_PCT:-0}% context"
`;
}

/**
 * Write the script and, when registration is allowed, register it at the given
 * settings path (the default is ~/.claude/settings.json). Production passes a
 * profile settings path selected by statusLineTarget for profile launches.
 * A truthy statusLine is preserved; a falsy one is replaced. Never throws.
 */
export function installStatusLine(
  remiDir: string,
  claudeSettingsPath: string = path.join(os.homedir(), '.claude', 'settings.json'),
  registerInClaudeSettings = true,
): void {
  try {
    fs.mkdirSync(remiDir, { recursive: true });
    const scriptPath = path.join(remiDir, 'statusline.sh');
    const scriptFd = fs.openSync(
      scriptPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW,
      0o755,
    );
    try {
      fs.writeFileSync(scriptFd, buildStatuslineScript(remiDir));
    } finally {
      fs.closeSync(scriptFd);
    }
    if (!registerInClaudeSettings) return;

    // Auto-configure Claude Code settings if statusLine is falsy.
    // Preserves all other settings but rewrites the file.
    let settings: Record<string, unknown> = {};
    try {
      if (fs.lstatSync(claudeSettingsPath).isSymbolicLink()) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (fs.existsSync(claudeSettingsPath)) {
      try {
        const fd = fs.openSync(
          claudeSettingsPath,
          fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
        );
        try {
          settings = JSON.parse(fs.readFileSync(fd, 'utf-8'));
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        console.error(`[warn] Claude settings file is corrupted: ${claudeSettingsPath}`);
        return;
      }
    }
    if (!settings['statusLine']) {
      fs.mkdirSync(path.dirname(claudeSettingsPath), { recursive: true });
      settings['statusLine'] = { type: 'command', command: scriptPath };
      const fd = fs.openSync(
        claudeSettingsPath,
        fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_TRUNC |
          fs.constants.O_NOFOLLOW,
        0o666,
      );
      try {
        fs.writeFileSync(fd, `${JSON.stringify(settings, null, 2)}\n`);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch (err) {
    console.error(`[warn] Failed to install status line: ${errorToString(err)}`);
  }
}

/** Install using the selected launch profile and its registration policy. */
export function installStatusLineForLaunch(
  profile: { readonly claude?: { readonly dir: string } } | undefined,
  remiHome: string,
  remiHomeOverridden: boolean,
): void {
  const target = statusLineTarget({
    profileClaudeDir: profile?.claude?.dir,
    remiHome,
    remiHomeOverridden,
  });
  installStatusLine(remiHome, target.settingsPath, target.register);
}
