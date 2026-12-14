/**
 * Aggregates live-sessions registry entries into the hub's pending-question
 * census (#786/#787): the data behind `HubStatusMessage.pendingQuestions` /
 * `.questions`. The WebSocket census resolves profile ownership before
 * flattening entries; the live session count still includes all entries.
 */

import type { HubPendingQuestion, UUID } from '@remi/shared';
import type { Profiles } from '../profiles/profile-config.ts';
import {
  type ProfileSidecar,
  logPolicyDrop,
  sessionProfileOwner,
} from '../profiles/session-owner.ts';
import { profilesInUse } from '../profiles/visibility.ts';
import type { LiveSessionEntry } from '../session/session-registry-file.ts';
import type { StoredSession } from '../session/session-store.ts';

export interface HubQuestionCensus {
  /** Live child session daemon count (same value `getSessions` used to return). */
  readonly sessions: number;
  /** Every pending question across every live session, flattened. */
  readonly questions: readonly HubPendingQuestion[];
}

/** Flatten each entry's `pendingQuestions` into the wire-shaped census list. */
export function buildHubQuestionCensus(entries: readonly LiveSessionEntry[]): HubQuestionCensus {
  const questions: HubPendingQuestion[] = [];
  for (const entry of entries) {
    for (const q of entry.pendingQuestions ?? []) {
      questions.push({
        id: q.id,
        sessionId: entry.sessionId,
        sessionName: entry.name,
        label: q.label,
        createdAt: q.createdAt,
      });
    }
  }
  return { sessions: entries.length, questions };
}

/** Filter the shared WebSocket census before either direct or relay delivery. */
export function buildVisibleHubQuestionCensus(
  entries: readonly LiveSessionEntry[],
  deps: {
    profileOfSession: (id: UUID) => StoredSession | null;
    profiles: () => Profiles;
    sidecar: () => ProfileSidecar;
  },
): HubQuestionCensus {
  const profiles = deps.profiles();
  const sidecar = deps.sidecar();
  const visible = entries.filter((entry) => {
    if (!entry.pendingQuestions?.length) return false;
    try {
      const record = deps.profileOfSession(entry.sessionId as UUID);
      if (!record && profilesInUse(profiles)) return false;
      // Even a record-less default candidate must consult the sidecar: it may
      // contain surviving ownership evidence or be unreadable.
      const candidate = record ?? ({ remiSessionId: entry.sessionId } as StoredSession);
      return sessionProfileOwner(candidate, sidecar, profiles).owner !== 'hidden';
    } catch {
      logPolicyDrop('hub question census', entry.sessionId);
      return false;
    }
  });
  return { ...buildHubQuestionCensus(visible), sessions: entries.length };
}
