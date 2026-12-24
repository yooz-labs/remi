/**
 * Session display helpers.
 *
 * The single source of truth for (a) how a session's connection + agent state
 * maps to a visual "pill" state, and (b) how a session name splits into
 * host / project / branch for the redesigned rows and chat header.
 */

import type { UISession } from '@/types';
import { escapeUnsafeText } from '@remi/shared';
import type { HarnessId } from '@remi/shared';

/** Visual state for a session, derived from connection + agent status. */
export type PillState = 'asking' | 'working' | 'idle' | 'connecting' | 'offline';

/** Derive the pill state. Connection status wins over agent status; a pending
 *  question always surfaces as "Needs you". */
export function sessionPillState(
  session: Pick<UISession, 'connectionStatus' | 'status' | 'questionPending'>,
): PillState {
  switch (session.connectionStatus) {
    case 'error':
    case 'unreachable':
      return 'offline';
    case 'connecting':
    case 'reconnecting':
    case 'authenticating':
      return 'connecting';
    case 'disconnected':
      return 'idle';
    case 'connected':
      break; // fall through to the agent-status checks below
    default: {
      // Exhaustiveness guard: a new ConnectionStatus must be handled above or
      // this line fails to compile.
      const _exhaustive: never = session.connectionStatus;
      void _exhaustive;
    }
  }
  // A pending question always wins.
  if (session.questionPending) return 'asking';
  // 'waiting' used to collapse to 'idle' (a blocked agent looked idle). Now
  // that hook events (PreToolUse / PermissionRequest) drive 'waiting'
  // authoritatively, surface it as 'asking' — the agent is blocked on the user
  // even before a discrete question record arrives (#576).
  if (session.status === 'waiting') return 'asking';
  // The agent is busy: thinking, executing a tool, auto-approve evaluating a
  // permission, or just-approved one (transient before the next hook).
  if (
    session.status === 'thinking' ||
    session.status === 'executing' ||
    session.status === 'evaluating' ||
    session.status === 'approved'
  ) {
    return 'working';
  }
  // 'starting' = session spinning up before its first hook; show it like a
  // connection coming up (non-interactive spinner), not idle.
  if (session.status === 'starting') return 'connecting';
  return 'idle';
}

/**
 * Split a session's display name into host / project / branch parts.
 * Session names are shaped "<host>:<project>/<branch...>" (host optional);
 * when no explicit host prefix is present we fall back to the connection's
 * hostname (the port stripped off). `branch` is null when the name has no
 * branch component (callers fall back to the project as the headline).
 */
export function splitSessionName(
  session: Pick<UISession, 'name' | 'connectionId'>,
): { host: string; project: string; branch: string | null } {
  const raw = session.name || '';
  let host = session.connectionId.replace(/:\d+$/, '');
  let rest = raw;
  const colon = raw.indexOf(':');
  // Only treat a leading "host:" as a host when it isn't part of a path.
  if (colon > 0 && !raw.slice(0, colon).includes('/')) {
    host = raw.slice(0, colon);
    rest = raw.slice(colon + 1);
  }
  const slash = rest.indexOf('/');
  const project = (slash >= 0 ? rest.slice(0, slash) : rest) || 'session';
  const branch = slash >= 0 ? rest.slice(slash + 1) : null;
  return { host, project, branch };
}

/** The longest name shown for a harness this build does not know. */
const UNKNOWN_HARNESS_MAX = 16;

/**
 * The label a session shows for its harness (#1179), or null for none. A Claude
 * session, and any session whose daemon names no harness (an older one), shows
 * nothing: it looks exactly as it did before harnesses existed. Another harness
 * is named, so a Codex session is not mistaken for Claude, and neither is a
 * session of a harness this build has never heard of: the wire carries whatever
 * string a newer daemon names, so one outside the union is shown as its own name,
 * cut to 16 characters and with any control or bidi character written out
 * (text only: React escapes the rest).
 */
export function harnessLabel(harness: HarnessId | undefined): string | null {
  switch (harness) {
    case undefined:
    case 'claude':
      return null;
    case 'codex':
      return 'Codex';
    case 'agy':
      return 'Antigravity';
    case 'opencode':
      return 'OpenCode';
    default: {
      // A new HarnessId must be labeled above or this line fails to compile.
      const _exhaustive: never = harness;
      void _exhaustive;
      return unknownHarnessLabel(harness as unknown);
    }
  }
}

/** The harness in a sentence. A label only: nothing is decided from it. */
export function harnessName(harness: string | undefined): string {
  return harness === undefined || harness === 'claude'
    ? 'Claude'
    : (harnessLabel(harness as HarnessId) ?? 'the agent');
}

/** Whether a session's start and link notices are shown above its message box (Codex, #1175). */
export function showsStartupNotices(
  session: { readonly harness?: string | undefined } | null | undefined,
): boolean {
  return session?.harness === 'codex';
}

function unknownHarnessLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (name === '') return null;
  // By code point, so a pair is never cut in the middle; escaped after the cut, not before.
  return escapeUnsafeText(Array.from(name).slice(0, UNKNOWN_HARNESS_MAX).join(''));
}
