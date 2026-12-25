import { type SessionControls, choiceRecord, isSessionChoiceText } from '@remi/shared';
import type { AppServerClient } from './app-server-client.ts';

const SETTINGS_WAIT_MS = 2000;

function reported(
  value: unknown,
  effortKey: 'effort' | 'reasoningEffort',
): SessionControls | undefined {
  const row = choiceRecord(value);
  const id = row?.['model'];
  if (!row || !isSessionChoiceText(id)) return undefined;
  const effort = row[effortKey];
  return { model: { id }, ...(isSessionChoiceText(effort) && { effort }) };
}

export function codexSessionControls(deps: {
  readonly client: Pick<AppServerClient, 'request'>;
  readonly effort?: string | undefined;
  readonly publish: (controls: SessionControls | undefined) => void;
  readonly notice: (text: string) => void;
  readonly waitMs?: number;
}) {
  let threadId: string | null = null;
  let revision = 0;
  let pending: Promise<void> | undefined;
  let effort = deps.effort;
  let closed = false;

  async function refresh() {
    const id = threadId;
    const version = ++revision;
    if (id === null || closed || pending) return;
    try {
      const response = choiceRecord(
        await deps.client.request('thread/read', {
          threadId: id,
          includeTurns: false,
        }),
      );
      const thread = choiceRecord(response?.['thread']);
      if (!closed && revision === version && thread?.['id'] === id)
        deps.publish(reported(thread, 'reasoningEffort'));
    } catch {
      // An older app-server or a closed connection may have no report.
    }
  }

  return {
    bind(id: string) {
      const first = threadId === null;
      threadId = id;
      revision++;
      if (!first) deps.publish(undefined);
      if (effort === undefined) {
        void refresh();
        return;
      }
      const selected = effort;
      effort = undefined;
      const waitMs = deps.waitMs ?? SETTINGS_WAIT_MS;
      pending = deps.client
        .request('thread/settings/update', { threadId: id, effort: selected }, waitMs)
        .then(() => undefined)
        .catch((error: unknown) => {
          if (closed) return;
          deps.notice(
            error instanceof Error && error.name === 'AppServerRpcError'
              ? 'Codex declined the requested effort. The session is using its default effort.'
              : "Remi could not confirm the requested Codex effort. Check the session's reported settings.",
          );
        })
        .finally(() => {
          pending = undefined;
          void refresh();
        });
    },
    refresh,
    beforeInput: () => pending,
    notification(method: string, params: unknown) {
      if (closed || threadId === null || method !== 'thread/settings/updated') return;
      const row = choiceRecord(params);
      if (row?.['threadId'] !== threadId) return;
      revision++;
      deps.publish(reported(row['threadSettings'], 'effort'));
    },
    disconnected() {
      revision++;
    },
    close() {
      closed = true;
    },
  };
}
