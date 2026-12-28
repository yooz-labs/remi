/**
 * CLI help text with grouped use cases and subtle ANSI color.
 *
 * Respects the NO_COLOR env var (https://no-color.org/) and disables
 * color when stdout is not a TTY (piped output).
 */

// ---------------------------------------------------------------------------
// Minimal ANSI color helpers
// ---------------------------------------------------------------------------

function supportsColor(): boolean {
  if (process.env['NO_COLOR'] !== undefined) return false;
  if (!process.stdout.isTTY) return false;
  return true;
}

const ESC = '\x1b[';

function bold(text: string): string {
  return supportsColor() ? `${ESC}1m${text}${ESC}0m` : text;
}

function dim(text: string): string {
  return supportsColor() ? `${ESC}2m${text}${ESC}0m` : text;
}

// ---------------------------------------------------------------------------
// Help text sections
// ---------------------------------------------------------------------------

/** Pad command to fixed width and dim the description. */
function entry(cmd: string, desc: string, width = 30): string {
  // A term at or past the column runs straight into its description
  // (`remi authorize <key> --label "name"Name ...`). `padEnd` cannot
  // separate them — it is a no-op once the string is already wide enough — so
  // guarantee one space rather than assuming every term fits.
  return `  ${cmd.padEnd(width)}${cmd.length >= width ? ' ' : ''}${dim(desc)}`;
}

// ---------------------------------------------------------------------------
// Per-command help
// ---------------------------------------------------------------------------

import { configPathForDisplay } from '../config/remi-home.ts';
import {
  HARNESS_LAUNCH,
  type HarnessLaunchRow,
  type HarnessSubcommand,
  harnessSubcommand,
} from '../harness/registry.ts';
import type { Subcommand } from './arg-parser.ts';

/** `~/.remi/config.toml`, or the real path under `REMI_HOME` (#1126). */
const CONFIG_HINT = configPathForDisplay();
export const PROFILE_USAGE =
  'Usage: remi profile ls | add <id> | show <id> | login <id> | rename <id> | remove <id> | remote <id>';

const commandHelp: Record<Exclude<Subcommand, HarnessSubcommand>, string[]> = {
  'keep-awake': [
    'Manage experimental Level 2 keep-awake on macOS.',
    '',
    bold('Usage:'),
    entry('remi keep-awake [status]', 'Show Level 2 state and installed files'),
    entry('remi keep-awake setup', 'Print privileged setup instructions'),
    entry('remi keep-awake remove', 'Print privileged removal instructions'),
    entry('remi keep-awake start [--hours N]', 'Request an immediate hold'),
    entry('remi keep-awake extend [--hours N]', 'Extend the current hold'),
    entry('remi keep-awake stop', 'Disarm and end the hold'),
    entry('remi keep-awake arm', 'Allow automatic holds while there is work'),
    entry('remi keep-awake watchdog install', 'Install and load the user LaunchAgent'),
    entry('remi keep-awake watchdog uninstall', 'Unload and remove the user LaunchAgent'),
  ],
  profile: [
    'Manage account profiles.',
    '',
    bold('Usage:'),
    entry('remi profile ls', 'List profiles and sign-in states'),
    entry('remi profile ls --host <ip>', 'List remotely visible profiles on a remote daemon'),
    entry('remi profile add <id> [--label <text>] [--claude] [--codex] [--fresh]', 'Add a profile'),
    entry('remi profile show <id>', 'Show a profile and warnings'),
    entry('remi profile login <id>', 'Sign in interactively'),
    entry('remi profile rename <id> --label <text>', 'Rename a profile label'),
    entry('remi profile remove <id>', 'Remove a profile from config.toml'),
    entry('remi profile remote <id> hidden|visible|selectable', 'Set device visibility'),
    '',
    bold('Options:'),
    entry('--claude, --codex', 'Select harnesses to add and share built-in setup'),
    entry('--label TEXT', 'Display label (default: profile id)'),
    entry('--fresh', 'Create empty generated directories'),
    entry('--expects subscription|api_key', 'Expected sign-in type'),
    entry('--claude-dir PATH', 'Adopt an existing Claude directory'),
    entry('--codex-dir PATH', 'Adopt an existing Codex directory'),
    entry('--harness claude|codex', 'Choose the harness for login'),
  ],
  devices: [
    'Usage: remi devices [revoke <exact fingerprint>]',
    'List relay devices or revoke authorization and request acknowledged Worker removal.',
  ],
  ls: [
    'List running sessions from a Remi daemon.',
    '',
    bold('Usage:'),
    entry('remi ls', 'List sessions on local daemon'),
    entry('remi ls --host <ip>', 'List sessions on remote daemon'),
    entry('remi ls --network', 'Discover sessions across the network'),
    '',
    bold('Options:'),
    entry('--host HOST', 'Remote daemon host (default: localhost)'),
    entry('--port PORT', 'Daemon port (default: 18765)'),
    entry('--network', 'Use mDNS/VPN discovery'),
  ],
  attach: [
    'Attach your terminal to a running session.',
    '',
    bold('Usage:'),
    entry('remi attach', 'Attach to the most recent session'),
    entry('remi attach <name>', 'Attach to a session by name (prefix match)'),
    entry('remi attach host:port/name', 'Attach to a remote session'),
    entry('remi attach host:port', 'Auto-attach to session on that port'),
    '',
    bold('Options:'),
    entry('--host HOST', 'Remote daemon host'),
    entry('--port PORT', 'Daemon port'),
    '',
    dim('  Detach with Ctrl+B d (like tmux).'),
  ],
  kill: [
    'Kill a running session by name or ID.',
    '',
    bold('Usage:'),
    entry('remi kill <name>', 'Kill by session name (prefix match)'),
    entry('remi kill host:port/name', 'Kill a remote session'),
    entry('remi kill <name> --host <ip>', 'Kill on remote daemon'),
    '',
    bold('Options:'),
    entry('--host HOST', 'Remote daemon host'),
    entry('--port PORT', 'Daemon port'),
  ],
  new: [
    'Create a session using [harness] default (Claude unless configured).',
    '',
    bold('Usage:'),
    entry('remi new', 'Start session in current directory'),
    entry('remi new /path', 'Start session in directory'),
    entry('remi new --dir <path>', 'Start session in directory'),
    entry('remi new --recent', 'Pick from recent directories (alias: remi new recent)'),
    entry('remi new --host <ip>', 'Create on remote daemon (requires no active session)'),
    entry(
      'remi new --host <ip> --harness codex',
      'Create a Codex session there (it must list codex)',
    ),
    entry('remi new -- --resume', 'Pass flags to Claude Code'),
    '',
    bold('Options:'),
    entry('--dir PATH', 'Working directory (mutually exclusive with --recent)'),
    entry('--recent', 'Pick from recent project directories'),
    entry('--host HOST', 'Create session on remote daemon'),
    entry('--port PORT', 'Remote daemon port'),
    entry('--harness ID', `Override [harness] default: ${harnessChoices()}`),
    entry('--remi-profile ID', 'Select a local account profile'),
    '',
    dim('  With --host only the words after `--` are sent, and a loose word is refused (exit 2).'),
    dim('  A remi that lists the harness applies them after checking them against its own list'),
    dim(
      '  (Claude: --resume <uuid>, --fork-session with it, --model <name>; --resume before the --',
    ),
    dim('  is refused); an older remi does not know'),
    dim('  the field, so this command refuses to send arguments or a harness to one that does not'),
    dim('  list the harness, and nothing is started.'),
  ],
  recent: [
    'Browse recent project directories from session history.',
    '',
    bold('Usage:'),
    entry('remi recent', 'Show recent directories (local)'),
    entry('remi recent --host <ip>', 'Show recent directories on remote daemon'),
    '',
    bold('Options:'),
    entry('--host HOST', 'Remote daemon host'),
    entry('--port PORT', 'Daemon port'),
  ],
  config: [
    `Show or initialize the configuration file (${CONFIG_HINT}).`,
    '',
    bold('Usage:'),
    entry('remi config', 'Show effective configuration'),
    entry('remi config init', 'Create default config file'),
    entry('remi config path', 'Show config file path'),
    '',
    dim('  Local sessions start the hub by default; set daemon.hub_auto_start = false to disable.'),
    dim('  REMI_HUB_AUTOSTART=0 also disables automatic hub startup.'),
    dim('  Config file provides defaults. CLI flags and env vars take precedence.'),
  ],
  code: [
    'Permanent relay codes are retired (#1198).',
    '',
    entry('remi serve --relay', 'Start the authenticated hub relay'),
    entry('remi pair --relay', 'Pair with exact local fingerprint confirmation'),
  ],
  reload: [
    'Reload configuration on all running daemons.',
    '',
    bold('Usage:'),
    entry('remi reload', 'Validate config on all running daemons'),
    '',
    dim(`  Hot-reloads settings from ${CONFIG_HINT}.`),
    dim('  Currently all settings require a daemon restart to take effect.'),
    dim('  Future versions will support hot-reloading select settings.'),
  ],
  unstick: [
    'Resolve and dismiss stuck permission cards on running daemons.',
    '',
    bold('Usage:'),
    entry('remi unstick', 'Unstick every running daemon'),
    entry('remi unstick <port>', 'Unstick only the daemon on <port>'),
    '',
    dim('  The "just get me out" lever when a card is stuck on a phone: every'),
    dim('  open permission card the daemon tracks is resolved and dismissed.'),
  ],
  start: [
    'Start the Remi hub in the background (session-less).',
    '',
    dim('  The hub hosts no Claude session of its own: no conversation appears'),
    dim('  in the app. Create sessions from the app or with `remi new`.'),
    '',
    bold('Usage:'),
    entry('remi start', 'Start hub (default port range: 18765–18784)'),
    entry('remi start --port 9000', 'Start on specific port'),
    '',
    bold('Options:'),
    entry('--port PORT', 'WebSocket port'),
    entry('--bind HOST', 'Bind address (default: 127.0.0.1, loopback only)'),
    entry('--auth / --no-auth', 'Authentication control'),
    entry('--relay / --no-relay', 'Opt the hub into relay; --no-relay wins (default off)'),
    entry('--no-mdns', 'Disable mDNS advertising'),
    entry('--push-secret SECRET', 'APNS push auth secret'),
    entry('--orphan-timeout SECS', 'Orphan session timeout (default: 300s)'),
    '',
    dim('  Logs: ~/.remi/daemon.log'),
  ],
  serve: [
    'Run the session-less hub in the foreground.',
    '',
    bold('Usage:'),
    entry('remi serve', 'Start the hub (auto-selects free port)'),
    entry('remi serve --port 9000', 'Start hub on specific port'),
    entry('remi serve --headless', 'Run a remote hub without mDNS or desktop settings'),
    '',
    bold('Options:'),
    entry('--port PORT', 'WebSocket port'),
    entry('--bind HOST', 'Bind address (default: 127.0.0.1, loopback only)'),
    entry('--auth / --no-auth', 'Authentication control'),
    entry('--relay / --no-relay', 'Opt the hub into relay; --no-relay wins (default off)'),
    entry('--no-mdns', 'Disable mDNS advertising'),
    '',
    dim('  GET /healthz (or HEAD) checks liveness. Headless non-loopback binds require auth.'),
    dim('  Spawns no session of its own; sessions come from the app or `remi new`.'),
    dim('  `remi start` runs this in the background (the detached equivalent).'),
  ],
  stop: [
    'Stop the background hub.',
    '',
    dim('  Stops only the hub; running session daemons keep serving.'),
    '',
    bold('Usage:'),
    entry('remi stop', 'Stop the running hub'),
    entry('remi stop --all', 'Also stop every session daemon'),
  ],
  status: [
    'Show daemon status.',
    '',
    bold('Usage:'),
    entry('remi status', 'Show PID, port, connections, adapters'),
  ],
  logs: [
    'Show recent daemon logs.',
    '',
    bold('Usage:'),
    entry('remi logs', 'Tail ~/.remi/daemon.log'),
  ],
  keygen: [
    'Generate or manage an Ed25519 identity keypair.',
    '',
    bold('Usage:'),
    entry('remi keygen', 'Generate unencrypted keypair'),
    entry('remi keygen --passphrase', 'Generate keypair encrypted with passphrase'),
    entry('remi keygen --force', 'Overwrite existing identity'),
    entry('remi keygen --decrypt', 'Remove passphrase (keeps same keypair)'),
    entry('remi keygen --encrypt', 'Add passphrase to unencrypted identity'),
    '',
    dim('  Identity stored at ~/.remi/identity.json'),
  ],
  authorize: [
    'Approve an exact pending fingerprint or import a client public key.',
    '',
    bold('Usage:'),
    entry('remi authorize <fingerprint> --label phone', 'Approve a pending client locally'),
    entry('remi authorize <key-file>', 'Import a public key'),
    entry('remi authorize <key> --label "name"', 'With a label'),
    entry('remi authorize --remove <fp>', 'Remove by fingerprint'),
  ],
  pair: [
    'Pair a phone by QR: the phone scans, you approve it here (#1275).',
    '',
    bold('Usage:'),
    entry('remi pair', 'Show a pairing QR for the running hub, then approve or reject the phone'),
    entry('remi pair --host <address>', 'Show this address in the code (a LAN or VPN address)'),
    entry(
      'remi pair --qr-version 1',
      'Use a one-address code; the default is version 2, with up to four candidates',
    ),
    entry(
      'remi pair --qr-version 2',
      'Require version 2; fail instead of falling back to version 1',
    ),
    entry(
      'remi pair --relay',
      'Pair a relay device through an authenticated hub started with --relay',
    ),
    '',
    'Direct QR needs an interactive terminal, a running hub with authentication on, and daemon.bind set',
    'to an address a phone can reach. The code works once, for five minutes, and approves',
    'nothing by itself: you approve the phone by typing the first four characters of its',
    'fingerprint. Without a terminal, use remi keys and remi authorize.',
    'Relay pairing needs a local terminal and an authenticated hub started with --relay;',
    'it does not require a phone-reachable daemon.bind.',
    'The code is version 2 by default. If a version 2 code cannot carry the address, remi pair says so',
    'and shows a version 1 code; an explicit --qr-version 2 does not fall back. --qr-version cannot',
    'be combined with --relay.',
    'No released app scans the code yet (#1283).',
  ],
  keys: [
    'List authorized and pending client public keys, and grant or revoke the settings scope.',
    '',
    bold('Usage:'),
    entry('remi keys', 'Show public keys, fingerprints, scopes and pending expiry'),
    entry(
      'remi keys grant <fingerprint> settings',
      "Let that device change keep-awake and display settings through this Mac's hub",
    ),
    entry('remi keys revoke <fingerprint> settings', 'Take the settings scope back'),
    '',
    'The fingerprint must be exact (16 hex characters, as remi keys shows it). Any approved device',
    'can read the settings from this Mac; only a device granted settings can change them. Grants',
    'are made here at the terminal only.',
  ],
  'export-key': [
    'Export your identity for sharing across devices.',
    '',
    bold('Usage:'),
    entry('remi export-key', 'Export full identity (encrypted)'),
    entry('remi export-key --public-only', 'Export only public key'),
  ],
  'import-key': [
    'Import an identity from a file or stdin.',
    '',
    bold('Usage:'),
    entry('remi import-key <file>', 'Import from file'),
    entry('remi import-key --force', 'Overwrite existing identity'),
    entry('cat key.json | remi import-key', 'Import from stdin'),
  ],
  detach: [
    'Detach from a session without killing it (tmux-style).',
    'The session remains alive and can be re-attached with `remi attach`.',
    '',
    bold('Usage:'),
    entry('remi detach <name>', 'Detach the named session'),
    entry('remi detach <host:port/name>', 'Detach a remote session'),
    '',
    dim('  When attached interactively, press Ctrl+B d to detach.'),
    dim('  Detached sessions show as "detached" in `remi ls`.'),
  ],
};

/** The pages written for one harness. A row of `HARNESS_LAUNCH` without one gets `harnessPage`. */
const harnessHelp: Partial<Record<string, string[]>> = {
  claude: [
    'Start Claude Code with monitoring, overriding [harness] default.',
    '',
    bold('Usage:'),
    entry('remi claude', 'Start Claude explicitly'),
    entry('remi claude --dir <path>', 'Start Claude in directory'),
    entry('remi claude --host <ip> -- --model <name>', 'Create Claude session remotely'),
    entry('remi claude --resume <id>', 'Resume a Claude session'),
    '',
    dim('  Remi options are read before `--`; later words belong to Claude Code.'),
  ],
  codex: [
    'Start a Codex session with monitoring (checked against Codex 0.160.0 on 2026-10-04; subagent requests not yet).',
    '',
    dim(
      '  Runs `codex --no-alt-screen` in a terminal session the phone can see: the session and its',
    ),
    dim(
      '  status (working, waiting, idle) show up, and so does a command Codex asks to run: answer',
    ),
    dim(
      '  it from the phone or in the terminal, the first answer wins. Other requests (file changes,',
    ),
    dim(
      '  extra permissions, questions) show up as a notice to answer in the terminal. With Codex',
    ),
    dim("  'Approve for me' Codex approves commands itself and remi sees no request."),
    dim(
      '  A finished turn is pushed when it ran at least `turn_complete_min_seconds` (60 by default),',
    ),
    dim(
      '  ended with a final answer, `notifications.on_turn_complete` is on and a device wants it;',
    ),
    dim(
      '  a failed turn is pushed to a device with failure notices on. The session history is shown',
    ),
    dim('  read-only (turn pushes and history: not run against a real Codex yet).'),
    dim('  A message typed from the phone is refused: type in the terminal.'),
    dim(
      '  remi never starts or stops the shared Codex app-server; if it cannot be reached for 30 s',
    ),
    dim(
      '  it logs that and sends a system message (some clients, the web client today, do not show it).',
    ),
    '',
    bold('Usage:'),
    entry('remi codex', 'Start Codex in the current directory'),
    entry('remi codex "fix the tests"', 'Start Codex with a first prompt'),
    entry('remi codex -m <model>', 'Also allowed: -a, -s, --add-dir, -i, --yolo'),
    entry('', '(-a takes only on-request or never in Codex 0.160.0)'),
    entry('', '(-i/--image cannot be combined with resume)'),
    entry('remi codex resume <thread id>', 'Resume a Codex thread (the whole id)'),
    entry('remi --sessions', 'Lists Codex sessions, with the id to resume'),
    entry('remi codex --host <ip> -- -m <model>', 'Start Codex on a remote remi instead'),
    '',
    bold('Options:'),
    entry('--dir PATH', 'Working directory (mutually exclusive with --recent)'),
    entry('--recent', 'Pick from recent project directories'),
    entry('--host HOST', 'Start the session on a remote remi (it must list codex)'),
    entry('--port PORT', 'WebSocket port'),
    '',
    dim('  With --host the words after `--` are not a prompt: the remote remi accepts only'),
    dim('  -m/--model <name>, -s read-only and `resume <thread id>`, and refuses the request'),
    dim(
      "  otherwise: a remote request may tighten the host's sandbox setting, never loosen it, and",
    ),
    dim(
      "  carries no -a at all (no value of it can be shown to tighten the host's approval policy;",
    ),
    dim("  set that in the host's Codex configuration). The session has no terminal:"),
    dim('  Codex may wait at an Update or Trust prompt that only a terminal can answer; if it'),
    dim('  does not respond, answer it in the session this command attaches you to (unverified'),
    dim('  against a real Codex); `remi attach <host>:<port>/<id>` reaches it from anywhere else.'),
    '',
    dim('  remi reads its own flags (-h, --help, -v, --version, --dir, --port, --resume, ...)'),
    dim('  wherever they stand before a `--`, so a Codex flag with the same name cannot be passed'),
    dim('  through remi. Everything after `--` is the first prompt, as text, never a flag: put a'),
    dim('  prompt that starts with a dash there. Any other Codex flag, and every Codex subcommand'),
    dim('  but `resume`, is refused: run codex directly for those.'),
  ],
  agy: [
    'Start Antigravity (`agy`) with monitoring in a local PTY session.',
    '',
    bold('Usage:'),
    entry('remi agy', 'Start Antigravity in the current directory'),
    entry('remi --agy', 'Top-level flag equivalent to `remi agy`'),
    entry('remi agy --dir <path>', 'Start Antigravity in directory'),
    entry('remi agy -r <id>', 'Resume a previous Antigravity conversation by UUID'),
    entry('remi agy -- --model <name>', 'Pass Antigravity flags cleanly after `--`'),
    entry('remi --sessions', 'List Antigravity sessions with their conversation id'),
    '',
    bold('Options:'),
    entry('--dir PATH', 'Working directory (mutually exclusive with --recent)'),
    entry('--recent', 'Pick from recent project directories'),
    entry('--port PORT', 'WebSocket port'),
    '',
    dim('  Workspace hooks are managed in <cwd>/.agents/hooks.json; permission cards reach the'),
    dim(
      '  phone and untrusted workspaces defer hooks until folder trust is confirmed in terminal.',
    ),
  ],
};

function harnessPage({ id, subcommand, label, resume }: HarnessLaunchRow): string[] {
  const command = `remi ${subcommand}`;
  return [
    `Start ${label} with monitoring, overriding [harness] default.`,
    '',
    bold('Usage:'),
    entry(command, `Start ${label} in the current directory`),
    entry(`${command} --dir <path>`, `Start ${label} in directory`),
    ...(resume.argument ? [entry(`${command} ${resume.argument} <id>`, 'Resume a session')] : []),
    '',
    bold('Options:'),
    entry('--dir PATH', 'Working directory (mutually exclusive with --recent)'),
    entry('--recent', 'Pick from recent project directories'),
    entry('--host HOST', `Start the session on a remote remi (it must list ${id})`),
    entry('--port PORT', 'WebSocket port'),
  ];
}

/** The ids `--harness` takes, as `a, b, or c`. */
export function harnessChoices(table: readonly HarnessLaunchRow[] = HARNESS_LAUNCH): string {
  const ids = table.map((row) => row.id);
  return `${ids.slice(0, -1).join(', ')}, or ${ids.at(-1)}`;
}

export function formatCommandHelp(
  command: string,
  table: readonly HarnessLaunchRow[] = HARNESS_LAUNCH,
): string {
  const row = harnessSubcommand(command, table);
  if (!row && !Object.hasOwn(commandHelp, command)) {
    return `No help available for '${command}'. Run 'remi --help' for all commands.`;
  }
  const custom =
    row && Object.hasOwn(harnessHelp, row.subcommand) ? harnessHelp[row.subcommand] : undefined;
  const lines = row
    ? (custom ?? harnessPage(row))
    : commandHelp[command as keyof typeof commandHelp];
  return ['', bold(`remi ${command}`), '', ...lines, ''].join('\n');
}

// ---------------------------------------------------------------------------
// Global help
// ---------------------------------------------------------------------------

export function formatHelp(version: string): string {
  const lines: string[] = [
    '',
    bold(`Remi v${version}`) + dim(' - Claude Code with remote monitoring'),
    '',
    bold('Quick Start:'),
    entry('remi', 'Start configured harness (Claude by default)'),
    entry('remi claude', 'Start Claude explicitly'),
    entry(
      'remi codex',
      'Start Codex with monitoring (command approvals reach the phone; checked live against Codex 0.160.0)',
    ),
    entry('remi ls', 'List running sessions'),
    entry('remi attach [name]', 'Attach to a session (Ctrl+B d to detach)'),
    '',
    bold('Remote Access:'),
    entry('remi ls --host <ip>', 'List sessions on remote machine'),
    entry('remi ls --network', 'Discover sessions across the network'),
    entry('remi new --host <ip>', 'Create session on remote daemon'),
    entry('remi attach host:port/name', 'Attach to remote session'),
    entry('remi kill host:port/name', 'Kill a remote session'),
    entry('remi pair --relay', 'Pair a relay device in this local terminal'),
    entry('remi devices', 'List or revoke relay devices'),
    '',
    bold('Session Management:'),
    entry('remi new --dir <path>', 'Start session in directory'),
    entry('remi new /path', 'Start session in directory (shorthand)'),
    entry('remi new --recent', 'Pick from recent directories (alias: remi new recent)'),
    entry('remi recent', 'Browse recent project directories'),
    entry('remi kill <name>', 'Kill a session'),
    entry('remi detach [name]', 'Detach from session'),
    entry('remi --resume [id]', 'Resume a previous session'),
    entry('remi codex resume <id>', 'Resume a Codex thread (the whole id)'),
    entry('remi --sessions', 'List running sessions'),
    entry('remi --sessions all', 'List all sessions (including exited)'),
    entry('remi --sessions exited', 'List exited sessions only'),
    '',
    bold('Configuration:'),
    entry('remi profile ls|add|show|login|rename|remove|remote', 'Manage account profiles'),
    entry('remi keep-awake --help', 'Manage experimental Level 2 keep-awake (macOS)'),
    entry('remi config', 'Show effective configuration'),
    entry('remi config init', 'Create default config file'),
    entry('remi reload', 'Hot-reload config on running daemons'),
    '',
    bold('Service:'),
    entry('remi start', 'Start the hub in the background'),
    entry('remi stop', 'Stop background daemon (--all: session daemons too)'),
    entry('remi status', 'Show daemon status'),
    entry('remi logs', 'Show daemon logs'),
    entry('remi serve', 'Run the session-less hub in the foreground'),
    entry('remi serve --headless', 'Run a remote hub (GET or HEAD /healthz for liveness)'),
    entry('remi --daemon', 'Run in headless daemon mode'),
    entry('remi --daemon -- --resume <uuid>', 'Resume a Claude session headless (after --)'),
    entry('remi --install / --uninstall', 'Autostart service'),
    '',
    bold('Identity & Auth:'),
    entry('remi keygen', 'Generate Ed25519 keypair'),
    entry('remi authorize <key>', 'Add client public key'),
    entry('remi keys', 'List authorized and pending keys'),
    entry('remi keys grant <fp> settings', 'Let a device change settings (revoke to undo)'),
    entry('remi pair', 'Pair a phone by QR, approved here (no released app scans it yet)'),
    entry('remi export-key', 'Export identity JSON'),
    entry('remi import-key [file]', 'Import identity from file or stdin'),
    '',
    bold('Options:'),
    entry('--port PORT', 'WebSocket port (default: 18765; hub base port reserved; env: REMI_PORT)'),
    entry('--host HOST', 'Remote daemon host (default: localhost)'),
    entry('--harness ID', `Override session default: ${harnessChoices()}`),
    entry('--remi-profile ID', 'Select a local account profile'),
    entry('--bind HOST', 'Bind address (default: 127.0.0.1, loopback only)'),
    entry('--local', 'Localhost-only mode'),
    entry('--auth / --no-auth', 'Authentication control'),
    entry('--relay / --no-relay', 'Opt the hub into relay; --no-relay wins (default off)'),
    entry('--permanent-code', 'Retired: use remi serve --relay and remi pair --relay'),
    '',
    entry('--no-mdns', 'Disable mDNS advertising'),
    entry('--no-tofu', 'Retired: unknown clients always need local approval'),
    entry('--push-secret SECRET', 'APNS push auth (env: REMI_PUSH_SECRET)'),
    entry('--orphan-timeout SECS', 'Orphan session timeout (default: 300)'),
    entry('--max-bullet-length N', 'Truncate bullets (default: 500, 0=off)'),
    entry('--force', 'Overwrite identity (keygen/import-key)'),
    entry('--version, -v', 'Show version'),
    entry('--help, -h', 'Show this help'),
    '',
    dim('  Environment: REMI_PORT, REMI_PASSPHRASE, REMI_PUSH_SECRET, REMI_MAX_BULLET_LENGTH'),
    dim('  REMI_HUB_AUTOSTART=0 disables automatic hub startup.'),
    dim('  Set [harness] default = "codex" in config to use Codex for plain remi/new.'),
    dim('  Unrecognized flags are passed through to the selected harness.'),
    dim("  remi codex: the words after -- are Codex's first prompt, not flags."),
    '',
  ];

  return lines.join('\n');
}
