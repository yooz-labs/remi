/**
 * Golden-equality safety net for the protocol message registry (#895).
 *
 * `ProtocolMessage` and `isValidMessage`'s `validTypes` allowlist are being
 * changed from two independently hand-written 45-entry lists into values
 * derived from `Object.keys(MESSAGE_DIRECTION)`. If that derivation ever
 * drops a type — a typo, a bad merge, a copy/paste slip while adding a new
 * message — `deserialize()` silently returns `null` for it repo-wide, and
 * nothing fails loudly (the daemon logs `INVALID_MESSAGE` and moves on).
 *
 * `GOLDEN_TYPES` below is the independent original 45-entry `validTypes` array plus the five R3, four R5 and one R6 types
 * in `packages/shared/src/protocol.ts` (lines 1005-1051) before the registry
 * was introduced, copied by hand from that array. It is intentionally NOT
 * derived from anything else in this codebase, so it cannot silently drift
 * alongside a bug in the derivation it's meant to catch.
 */
import { describe, expect, test } from 'bun:test';
import { MESSAGE_DIRECTION } from '../src/protocol.ts';

/** The Independent golden types: original #895 list plus explicit R3/R5/R6 additions. */
const GOLDEN_TYPES = [
  'session_profiles_request',
  'session_choices_request',
  'session_controls_update_request',
  'profile_status_request',
  'profile_check_request',
  'profile_settings_request',
  'profile_guide_request',
  'profile_usage_request',
  'profile_usage_refresh_request',
  'session_profiles_response',
  'session_choices_response',
  'session_controls_update_result',
  'profile_status_response',
  'profile_settings_response',
  'profile_guide_response',
  'profile_usage_response',
  'profile_usage_update',
  'session_terminal_open',
  'session_terminal_opened',
  'session_terminal_read',
  'session_terminal_snapshot',
  'session_terminal_unchanged',
  'session_terminal_close',
  'session_terminal_closed',
  'session_terminal_refused',

  'file_fetch_begin',
  'file_fetch_accepted',
  'file_fetch_read',
  'file_fetch_chunk',
  'file_fetch_complete',
  'file_fetch_result',
  'file_fetch_cancel',
  'file_fetch_cancel_result',
  'file_fetch_refused',
  'browser_link_receiver_request',
  'browser_link_receiver_result',
  'browser_link_receiver_ended',
  'browser_link_candidate',
  'chat_submit_request',
  'chat_submit_result',
  'composer_submit_request',
  'composer_submit_result',
  'composer_clear_request',
  'composer_clear_result',
  'image_insert_request',
  'image_insert_result',
  'image_upload_begin',
  'image_upload_accepted',
  'image_upload_chunk',
  'image_upload_chunk_ack',
  'image_upload_complete',
  'image_upload_result',
  'image_upload_cancel',
  'image_upload_cancel_result',
  'image_upload_refused',

  'native_answer',
  'notification_host_request',
  'notification_host_response',
  'secure_push_register_request',
  'secure_push_register_response',
  'secure_push_unregister_request',
  'secure_push_unregister_response',
  'hello',
  'hello_ack',
  'agent_output',
  'structured_agent_output',
  'user_input',
  'ack',
  'edit',
  'question',
  'answer',
  'session_update',
  'ping',
  'pong',
  'error',
  'replay_batch',
  'bullet_expand_request',
  'bullet_expand_response',
  'session_list_request',
  'session_list_response',
  'transcript_content',
  'transcript_load_request',
  'transcript_load_complete',
  'create_session_request',
  'create_session_response',
  'terminal_resize',
  'auth_challenge',
  'auth_response',
  'auth_result',
  'kill_session_request',
  'kill_session_response',
  'raw_pty_output',
  'session_history_request',
  'session_history_response',
  'resume_session_request',
  'resume_session_response',
  'detach_session',
  'detach_session_ack',
  'register_device_token',
  'unregister_device_token',
  'daemon_update_available',
  'hub_status',
  // #1805 hub settings
  'config_read_request',
  'config_read_response',
  'config_write_request',
  'config_write_response',
  'session_rotated',
  'session_views',
  'question_resolved',
  'remi_status',
  'question_snapshot',
  'answer_result',
  'relay_devices_request',
  'relay_devices_response',
  'relay_device_revoke_request',
  'relay_device_revoke_response',
  'recent_repositories_request', // #1236 phase C
  'recent_repositories_response', // #1236 phase C
  'user_input_result', // #1818
  'compact_request', // #1751
  'compact_result', // #1751
  'handoff_brief_request', // #1791
  'handoff_brief_result', // #1791
  'subagent_session_state', // M2
  'subagent_control_request', // M2
  'subagent_control_result', // M2
  'subagent_attention', // M2
] as const;

describe('protocol registry golden equality (#895)', () => {
  test('GOLDEN_TYPES has exactly 127 entries with no duplicates', () => {
    expect(GOLDEN_TYPES.length).toBe(127);
    expect(new Set(GOLDEN_TYPES).size).toBe(127);
  });

  test('MESSAGE_DIRECTION keys are exactly the golden types, no more, no fewer', () => {
    const registryTypes = Object.keys(MESSAGE_DIRECTION).sort();
    const golden = [...GOLDEN_TYPES].sort();
    expect(registryTypes).toEqual(golden);
  });

  test('every MESSAGE_DIRECTION value is a real direction tag', () => {
    for (const [type, direction] of Object.entries(MESSAGE_DIRECTION)) {
      expect(['c2d', 'd2c', 'both']).toContain(direction);
      expect(GOLDEN_TYPES).toContain(type as (typeof GOLDEN_TYPES)[number]);
    }
  });

  /**
   * Types the daemon's inbound dispatch handles, including explicit refusals.
   *
   * Hand-transcribed from `packages/daemon/src/server/connection.ts`'s
   * `handleMessage` switch — deliberately not imported, for the same reason
   * `GOLDEN_TYPES` is not derived: a list generated from the thing it checks
   * cannot catch that thing being wrong.
   *
   * The rule this pins: a tag is derived from DISPATCH SITES, not from who
   * constructs the message. `ack` is the case that forced the distinction —
   * only the daemon builds one, but the router accepts one arriving from a
   * client, so it is 'both'. Tagging it 'd2c' would make this table disagree
   * with the daemon's own router once C6 (#899) uses it to gate inbound
   * traffic, and the symptom would be a legitimate message rejected as
   * UNKNOWN_MESSAGE.
   */
  const INBOUND_ROUTED = [
    'session_profiles_request',
    'session_choices_request',
    'session_controls_update_request',
    'profile_status_request',
    'profile_check_request',
    'profile_settings_request',
    'profile_guide_request',
    'profile_usage_request',
    'profile_usage_refresh_request',
    // Registered syntax, deliberately unavailable until runtime adoption (#1612).
    'session_terminal_open',
    'session_terminal_read',
    'session_terminal_close',
    'chat_submit_request',
    'image_insert_request',
    'image_upload_begin',
    'image_upload_chunk',
    'image_upload_complete',
    'image_upload_cancel',
    'composer_clear_request',

    'native_answer',
    'secure_push_register_request',
    'secure_push_unregister_request',
    'hello',
    'user_input',
    'compact_request', // #1751
    'handoff_brief_request', // #1791
    'subagent_control_request', // M2
    'answer',
    'bullet_expand_request',
    'session_list_request',
    'transcript_load_request',
    'create_session_request',
    'terminal_resize',
    'auth_response',
    'kill_session_request',
    'resume_session_request',
    'detach_session',
    'register_device_token',
    'unregister_device_token',
    'session_history_request',
    'recent_repositories_request', // #1236 phase C
    'config_read_request', // #1805
    'config_write_request', // #1805
    'ping',
    'pong',
    'ack',
    'relay_devices_request',
    'relay_device_revoke_request',
  ] as const;

  test('every inbound-routed type is tagged c2d or both, never d2c', () => {
    for (const type of INBOUND_ROUTED) {
      const direction = MESSAGE_DIRECTION[type];
      expect({ type, direction }).toEqual({
        type,
        direction: direction === 'both' ? 'both' : 'c2d',
      });
    }
  });
});
