import {
  CHAT_MEDIA_CAPABILITY,
  COMPOSER_CLEAR_CAPABILITY,
  SESSION_ACTIONS_RELAY_CAPABILITY,
  SESSION_CONTROLS_CAPABILITY,
  SESSION_CONTROLS_UPDATE_CAPABILITY,
  TERMINAL_INPUT_CAPABILITY,
  UNIFIED_COMPOSER_CAPABILITY,
} from '@remi/shared';

/**
 * The base capabilities this daemon lists on every `hello_ack` (#1237, ADR 0035).
 * `image_staging` and `image_insertion` are selected per actual signed direct attachment by the service
 * in cli.ts; machine-wide descriptors and session-less hubs retain this base.
 *
 * A capability names an additive feature a client cannot see in the messages
 * themselves, such as a request field an older daemon would ignore. Each name
 * must be documented in `PROTOCOL_CAPABILITIES` (`@remi/shared`), which a test
 * holds this list to, and is added here by the change that ships its feature.
 * Nothing a daemon did before #1237 is listed: that is the baseline of protocol
 * version 1.
 *
 * - `workspaces` (#1236, ADR 0036): `create_session_request.workspace`, a session
 *   in a new worktree the daemon creates (`cli/handlers/create-session-events.ts`),
 *   and `recent_repositories_request`, the repositories of recent sessions to offer
 *   for one (`cli/handlers/recent-repositories-events.ts`).
 * - `session_profiles` (#1749): `session_profiles_request` lists selectable profiles
 *   (`cli/handlers/session-profiles-events.ts`); `create_session_request.profile`
 *   chooses one (`cli/handlers/create-session-events.ts`).
 * - `profile_usage` (#1750): `profile_usage_request` and `profile_usage_refresh_request`
 *   read and refresh usage reports (`cli/handlers/profile-usage-events.ts`).
 * - `subagent_board`: `subagent_session_state` reports delegated worker state to
 *   opted-in clients. `subagent_control_request` asks to take over or hand back a
 *   worker (`cli/session-endpoints.ts`).
 * - `unified_composer` (ADR 0053): `composer_submit_request` is understood. It is listed also where
 *   nothing takes a message, such as on a hub; the ack's `composer` says what a session takes.
 */
export const DAEMON_CAPABILITIES: readonly string[] = [
  'workspaces',
  'session_profiles',
  'profile_usage',
  'subagent_board',
  UNIFIED_COMPOSER_CAPABILITY,
];

/**
 * Capabilities advertised by the session-less hub (`serveMode`).
 * The terminal view and input entries are also advertised per connection by eligible attached
 * session daemons (`cli/session-endpoints.ts`).
 */
export const HUB_CAPABILITIES: readonly string[] = [
  SESSION_ACTIONS_RELAY_CAPABILITY,
  SESSION_CONTROLS_CAPABILITY,
  SESSION_CONTROLS_UPDATE_CAPABILITY,
  'profile_status',
  'terminal_view_relay',
  'terminal_view_styled',
  'terminal_view_history',
  TERMINAL_INPUT_CAPABILITY,
  COMPOSER_CLEAR_CAPABILITY,
  // The hub has no image. It carries the frames of a session behind it (ADR 0054).
  CHAT_MEDIA_CAPABILITY,
];

/**
 * Hub capabilities listed per connection, never on every hello (#1805, ADR 0052): `config` (the
 * keep-awake and display settings) and `keep_awake_status` (`hub_status.keepAwake`). The hub lists
 * both, and only, on the hello of a signed, currently authorized device on its actual loopback,
 * direct, public listener (`cli/handlers/config-events.ts`); machine-wide descriptors keep the
 * lists above.
 */
export const HUB_ROUTE_CAPABILITIES: readonly string[] = ['config', 'keep_awake_status'];
