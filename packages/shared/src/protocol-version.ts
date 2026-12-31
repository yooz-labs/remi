/**
 * The protocol version and the capabilities a daemon advertises on `hello_ack`
 * (#1237, ADR 0035), and how a client decides whether a machine can do what it
 * needs.
 */

import { escapeUnsafeText } from './display-text.ts';

/**
 * The wire's version. It changes only on a breaking change (a field removed or
 * renamed, a field whose meaning changes, a message removed, or a request an
 * older client sends that a newer daemon would refuse); an additive change never
 * changes it. Every `hello_ack` carries it since #1237; an ack without it comes
 * from an older daemon.
 */
export const PROTOCOL_VERSION = 1;

/**
 * The version of an ack that names none: a daemon older than #1237, whose wire is
 * the baseline of version 1. A client compares it like any other version.
 */
const VERSIONLESS_ACK_VERSION = 1;

/** Said of a machine whose remi must change: a daemon keeps its binary until it restarts (#539). */
const UPDATE_MACHINE = 'Update remi on that machine and restart it.';

/**
 * The capability name of `user_input_result` (#1818). It is also the literal key in
 * {@link PROTOCOL_CAPABILITIES}, where the native app's tests read it from source.
 */
export const CHAT_ACCEPTANCE_CAPABILITY = 'chat_acceptance';

/**
 * The capability name of `compact_request` / `compact_result` (#1751). It is also the
 * literal key in {@link PROTOCOL_CAPABILITIES}.
 */
export const SESSION_COMPACTION_CAPABILITY = 'session_compaction';

/**
 * Opt-in capability for native direct Claude image staging and insertion (#1313).
 * Native callers declare it in `hello.clientCapabilities`; the daemon echoes it only on
 * a signed public WSS attached Claude child when startup `[daemon.panes].native_images = true`.
 */
export const NATIVE_IMAGE_INGRESS_CAPABILITY = 'native_image_ingress';

/**
 * The capability name of the Board's delegated-worker wire (M2): `parentSessionId` and
 * `humanActive` on session rows and session-bearing acks, `subagent_session_state`,
 * `subagent_control_request` / `subagent_control_result`, `subagent_attention`, and
 * `transcript_content.sender`. A client opts into the pushed messages and the attributed
 * transcript rows with this name in `hello.clientCapabilities`. Listing it describes wire
 * support only: a takeover additionally needs a signed direct connection attached to the worker.
 */
export const SUBAGENT_BOARD_CAPABILITY = 'subagent_board';

/**
 * The capability name of the hub settings wire (#1805, ADR 0052): `config_read_request` /
 * `config_read_response` and `config_write_request` / `config_write_response`. A hub lists it
 * only on the hello of a signed device on its actual loopback, direct, public listener; a session
 * daemon never lists it. Listing it says the device may read; a write also needs the `settings`
 * grant made at the terminal (`remi keys grant <fingerprint> settings`).
 */
export const CONFIG_CAPABILITY = 'config';

/**
 * The capability name of `hub_status.keepAwake` (#1805 MH4): level 1 keep-awake on this Mac, as
 * the hub observes it. Listed on the same hellos as {@link CONFIG_CAPABILITY}; a connection the hub
 * listed it for gets the field on every `hub_status`.
 */
export const KEEP_AWAKE_STATUS_CAPABILITY = 'keep_awake_status';

/**
 * Every capability a daemon may list in `hello_ack.capabilities`, with what a
 * daemon that lists it does, phrased to follow "cannot" in a message to the
 * person. A capability names an additive feature a client cannot see in the
 * messages themselves (a request field an older daemon would ignore); it is
 * added by the change that ships the feature. Nothing a daemon did before #1237
 * is here: that is the baseline of version 1 (ADR 0035).
 */
export const PROTOCOL_CAPABILITIES: Readonly<Record<string, string>> = {
  /**
   * `create_session_request.workspace` (#1236, ADR 0036): a session in a new worktree; the
   * session list's `workspace`; and `recent_repositories_request`, the repositories to offer for
   * one. The text names what a person would miss, in "cannot <text>".
   */
  workspaces: 'start a session in a new git worktree',
  image_staging: 'upload an image to the attached Claude session',
  image_insertion: 'add an image to the attached Claude draft',
  structured_chat: 'send chat to the attached Codex session',
  /**
   * `composer_submit_request` / `composer_submit_result` (ADR 0053): this daemon speaks the
   * contract. Listed on every ack, also for a session that takes no message, which the ack's and
   * the session row's `composer` say.
   */
  unified_composer: 'take a message through the shared message box',
  composer_clear: 'clear unsent text at the computer',
  /**
   * `user_input_result`: a Claude session with the hook bridge (#1818) reports, per chat message,
   * that Claude Code submitted the prompt the message typed (its `UserPromptSubmit` hook carried
   * the same text). Sent only to the connection that sent the message. Absence of a result never
   * means refusal.
   */
  chat_acceptance: 'confirm that the attached Claude session accepted a sent chat message',
  browser_links: 'receive browser links from the attached Claude session',
  file_download: 'download a file from the attached session',
  notifications: 'manage paired-device background notifications',
  session_profiles: 'list profiles and start a session in a chosen profile',
  profile_usage: 'show or refresh profile usage',
  session_controls: 'list launch choices and report session model and effort',
  session_controls_update: 'update model and effort for the attached session',
  profile_status: 'show or check the sign-in of its profiles',
  terminal_view: 'show the terminal of the attached session',
  terminal_view_styled: 'read terminal colors and cell positions',
  terminal_view_history: 'page terminal history',
  terminal_view_relay: 'route terminal views through Relay',
  terminal_input: 'type into the terminal of the attached session',
  /**
   * ADR 0054: announce and serve the images of the attached session's history. A session lists it
   * where it serves them, and a hub because it routes them; over the relay a client needs both.
   */
  chat_media: 'show the images of the attached session',
  handoff_brief: 'read a handoff brief for the attached session',
  session_actions_relay: 'forward actions to an attached session',
  session_context_usage: 'report the context used by a session',
  session_compaction: 'compact the attached session on its current account',
  native_image_ingress: 'attach an image from the native app to the attached Claude session',
  subagent_board: 'show delegated workers, or take over and hand back a worker',
  config: 'change keep-awake and display settings on this machine',
  keep_awake_status: 'show whether this Mac is kept awake',
};

/** Whether a machine supports what a client needs, from its `hello_ack`. */
export type HubSupport =
  | { readonly supported: true }
  | {
      readonly supported: false;
      /** `protocol-version`: the versions differ or cannot be read; `capabilities`: one or more are missing. */
      readonly reason: 'protocol-version' | 'capabilities';
      /** The needed capabilities the machine does not list (empty for `protocol-version`). */
      readonly missing: readonly string[];
      /** What to tell the person, naming which side to update. */
      readonly message: string;
    };

/** The most code points of a daemon version a message quotes; the daemon chose it. */
const MAX_QUOTED_VERSION = 40;

/** The `hello_ack` fields {@link hubSupport} reads, typed as a client receives them. */
export interface HubSupportAck {
  readonly protocolVersion?: unknown;
  readonly capabilities?: unknown;
  readonly daemonVersion?: unknown;
}

/**
 * Whether the machine behind `ack` supports `needs` (capability names from
 * {@link PROTOCOL_CAPABILITIES}) for a client that speaks `clientVersion`.
 *
 * - No `protocolVersion`: a daemon older than #1237, whose wire is the baseline
 *   of version 1, so it is compared as version 1. It lists no capabilities, so a
 *   client that needs one is told to update it.
 * - A protocol version other than the client's, in either direction, or one that
 *   is not a positive integer: not supported, and the message says which side to
 *   update. There is no range: a client and a daemon must speak the same version
 *   (ADR 0035).
 * - A needed capability the machine does not list: not supported, named with
 *   what it does.
 *
 * Capability names the client does not know are ignored, so a newer daemon's
 * additions cannot break an older client. Decide with this, never by comparing
 * `daemonVersion`.
 */
export function hubSupport(
  ack: HubSupportAck,
  needs: readonly string[] = [],
  clientVersion: number = PROTOCOL_VERSION,
): HubSupport {
  const remi = quotedRemi(ack.daemonVersion);
  // `=== undefined`, not `??`: a null version is unreadable, not absent.
  const version = ack.protocolVersion === undefined ? VERSIONLESS_ACK_VERSION : ack.protocolVersion;

  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    return {
      supported: false,
      reason: 'protocol-version',
      missing: [],
      message: `${remi} sent a protocol version this app cannot read. ${UPDATE_MACHINE} Update this app too.`,
    };
  }
  if (version !== clientVersion) {
    const update = version > clientVersion ? 'Update this app.' : UPDATE_MACHINE;
    return {
      supported: false,
      reason: 'protocol-version',
      missing: [],
      message: `${remi} speaks protocol version ${version}, and this app speaks version ${clientVersion}. ${update}`,
    };
  }

  const listed = new Set(
    Array.isArray(ack.capabilities)
      ? ack.capabilities.filter((name): name is string => typeof name === 'string')
      : [],
  );
  const missing = [...new Set(needs)].filter((name) => !listed.has(name));
  if (missing.length === 0) return { supported: true };

  const cannot = missing
    .map((name) =>
      // Not Object.hasOwn: the Capacitor app runs on iOS 15.0, and hasOwn needs Safari 15.4.
      Object.prototype.hasOwnProperty.call(PROTOCOL_CAPABILITIES, name)
        ? PROTOCOL_CAPABILITIES[name]
        : name,
    )
    .join('; ');
  return {
    supported: false,
    reason: 'capabilities',
    missing,
    message: `${remi} cannot ${cannot}. ${UPDATE_MACHINE}`,
  };
}

/** "This machine's remi (<version>)", the version escaped and cut, or without it when absent or not text. */
function quotedRemi(daemonVersion: unknown): string {
  if (typeof daemonVersion !== 'string' || daemonVersion === '') return "This machine's remi";
  // Cut before escaping, by code point, so the cut never lands inside an escape or a surrogate pair.
  const points = [...daemonVersion];
  const shown =
    points.length > MAX_QUOTED_VERSION
      ? `${oneLine(points.slice(0, MAX_QUOTED_VERSION).join(''))}...`
      : oneLine(daemonVersion);
  return `This machine's remi (${shown})`;
}

/** {@link escapeUnsafeText}, plus the newline and tab it leaves alone, since a message is one line. */
function oneLine(text: string): string {
  return escapeUnsafeText(text).replaceAll('\n', '\\u000A').replaceAll('\t', '\\u0009');
}
