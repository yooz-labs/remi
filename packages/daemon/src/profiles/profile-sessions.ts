import * as fs from 'node:fs';
import * as path from 'node:path';
import type { UUID } from '@remi/shared';
import { SessionRegistryFile } from '../session/session-registry-file.ts';
import { SessionStore } from '../session/session-store.ts';

export type LiveProfileSessionsResult =
  | { readonly ok: true; readonly sessionIds: readonly UUID[] }
  | { readonly ok: false };

const PROBE_SESSION_ID = '00000000-0000-4000-8000-000000000000' as UUID;

/**
 * Inspect live sessions whose stored record belongs to `profileId`.
 * Fails closed (`{ ok: false }`) if the live registry or session store cannot be read.
 */
export function liveSessionsInProfile(
  profileId: string,
  liveRegistry: SessionRegistryFile = new SessionRegistryFile(),
  sessionStore: SessionStore = new SessionStore(),
): LiveProfileSessionsResult {
  try {
    if (fs.existsSync(liveRegistry.dirPath)) {
      const files = fs.readdirSync(liveRegistry.dirPath);
      for (const file of files) {
        if (!file.endsWith('.json') || file.endsWith('.tmp')) continue;
        fs.accessSync(path.join(liveRegistry.dirPath, file), fs.constants.R_OK);
      }
    }
    const live = liveRegistry.listLive();
    if (live.length === 0) {
      // Probe once so an unreadable or corrupt sessions store still fails closed.
      sessionStore.findByRemiSessionId(PROBE_SESSION_ID);
      return { ok: true, sessionIds: [] };
    }
    const sessionIds: UUID[] = [];
    for (const entry of live) {
      const record = sessionStore.findByRemiSessionId(entry.sessionId);
      if (record?.profile === profileId) {
        sessionIds.push(entry.sessionId);
      }
    }
    return { ok: true, sessionIds };
  } catch {
    return { ok: false };
  }
}
