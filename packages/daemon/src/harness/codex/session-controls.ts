import {
  type SessionControls,
  choiceRecord,
  isSessionChoiceEffort,
  isSessionChoiceText,
} from '@remi/shared';
import type { SessionControlsUpdateOutcomeResult, SessionControlsUpdateRequest } from '../types.ts';
import { type AppServerClient, AppServerRpcError } from './app-server-client.ts';

const SETTINGS_WAIT_MS = 2000;
const UPDATE_TIMEOUT_MS = 10_000;

function reported(
  value: unknown,
  effortKey: 'effort' | 'reasoningEffort',
): SessionControls | undefined {
  const row = choiceRecord(value);
  const id = row?.['model'];
  if (!row || !isSessionChoiceText(id)) return undefined;
  const effort = row[effortKey];
  return { model: { id }, ...(isSessionChoiceEffort(effort) && { effort }) };
}

export function codexSessionControls(deps: {
  readonly client: Pick<AppServerClient, 'request' | 'state'>;
  readonly effort?: string | undefined;
  readonly publish: (controls: SessionControls | undefined) => void;
  readonly notice: (text: string) => void;
  readonly waitMs?: number;
  readonly updateTimeoutMs?: number;
}) {
  interface Binding {
    readonly id: string;
    readonly deferred: boolean;
    effort: string | undefined;
    pending?: Promise<void> | undefined;
    release?: (() => void) | undefined;
  }
  let binding: Binding | undefined;
  let initialEffort = deps.effort;
  let revision = 0;
  let link = 0;
  let closed = false;
  let updating = false;
  let lastReported: SessionControls | undefined;
  let attaching: { promise: Promise<void>; resolve: () => void } | undefined;
  const waitMs = deps.waitMs ?? SETTINGS_WAIT_MS;
  const updateTimeoutMs = deps.updateTimeoutMs ?? UPDATE_TIMEOUT_MS;

  function publishReported(controls: SessionControls | undefined): void {
    lastReported = controls;
    deps.publish(controls);
  }

  async function read(id: string, includeTurns: boolean) {
    const response = choiceRecord(
      await deps.client.request(
        'thread/read',
        {
          threadId: id,
          includeTurns,
        },
        includeTurns ? waitMs : undefined,
      ),
    );
    const thread = choiceRecord(response?.['thread']);
    return thread?.['id'] === id ? thread : undefined;
  }

  async function refresh() {
    if (!binding || closed || binding.pending || deps.client.state !== 'ready') return;
    const version = ++revision;
    try {
      const thread = await read(binding.id, false);
      if (!closed && revision === version && thread)
        publishReported(reported(thread, 'reasoningEffort'));
    } catch {
      // A closed or older app-server may have no report.
    }
  }

  function ready() {
    const current = binding;
    if (closed || !current || current.pending || deps.client.state !== 'ready') return;
    if (current.effort === undefined) {
      void refresh();
      return;
    }
    if (attaching) return;
    const deadline = performance.now() + waitMs;
    const startedOn = link;
    let sent = false;
    async function apply() {
      if (!current) return;
      if (current.deferred) {
        const thread = await read(current.id, true);
        if (closed || binding !== current || link !== startedOn) return;
        const turns = thread?.['turns'];
        if (
          !Array.isArray(turns) ||
          turns.length !== 0 ||
          choiceRecord(thread?.['status'])?.['type'] === 'active'
        ) {
          current.effort = undefined;
          return;
        }
      }
      if (
        closed ||
        binding !== current ||
        deps.client.state !== 'ready' ||
        current.effort === undefined
      )
        return;
      if (performance.now() >= deadline) throw new Error('Effort update deadline passed');
      const effort = current.effort;
      current.effort = undefined;
      sent = true;
      await deps.client.request(
        'thread/settings/update',
        { threadId: current.id, effort },
        Math.max(1, deadline - performance.now()),
      );
    }
    const wait = Promise.withResolvers<void>();
    current.pending = wait.promise;
    current.release = wait.resolve;
    void apply()
      .catch((error: unknown) => {
        if (closed || binding !== current) return;
        // Reconnect may retry inspection. A settings write is never replayed.
        if (!sent && link !== startedOn) return;
        current.effort = undefined;
        deps.notice(
          sent && error instanceof AppServerRpcError
            ? 'Codex declined the requested effort. The session is using its default effort.'
            : "Remi could not confirm the requested Codex effort. Check the session's reported settings.",
        );
      })
      .finally(() => {
        current.pending = undefined;
        current.release = undefined;
        wait.resolve();
        if (!closed && binding === current) {
          if (link !== startedOn && current.effort !== undefined) ready();
          else void refresh();
        }
      });
  }

  async function update(
    request: SessionControlsUpdateRequest,
    guard: () => boolean,
    isTurnActive: () => boolean,
  ): Promise<SessionControlsUpdateOutcomeResult> {
    if (!guard()) {
      return {
        outcome: 'refused',
        code: 'not_attached',
        reason: 'Session attachment or authorization changed.',
      };
    }
    const target = binding;
    if (closed || !target || deps.client.state !== 'ready') {
      return {
        outcome: 'unavailable',
        code: 'unsupported',
        reason: 'Codex app-server is not ready for settings updates.',
      };
    }
    if (updating || target.pending) {
      return {
        outcome: 'refused',
        code: 'busy',
        reason: 'Another settings update is already in progress for this session.',
      };
    }
    updating = true;
    const startedOn = link;
    const priorReported = lastReported;
    const activeAtSend = isTurnActive();
    let written = false;
    let rpc: Promise<unknown> | undefined;
    try {
      const rpcParams: Record<string, unknown> = { threadId: target.id };
      if (request.model !== undefined) rpcParams['model'] = request.model;
      if (request.effort !== undefined) rpcParams['effort'] = request.effort;

      const send = () => {
        if (
          closed ||
          binding !== target ||
          link !== startedOn ||
          deps.client.state !== 'ready' ||
          !guard()
        ) {
          return;
        }
        // A manual mid-session update supersedes any deferred launch effort.
        target.effort = undefined;
        written = true;
        rpc = deps.client.request('thread/settings/update', rpcParams, updateTimeoutMs);
      };

      if (request.commit) {
        const committed = request.commit(send);
        if (!committed) {
          return {
            outcome: 'refused',
            code: 'not_attached',
            reason: 'Session authorization changed before sending the update.',
          };
        }
        if (!written) {
          return {
            outcome: 'refused',
            code: 'binding_changed',
            reason: 'Session binding or readiness changed before sending the update.',
          };
        }
      } else {
        send();
        if (!written) {
          return {
            outcome: 'refused',
            code: 'binding_changed',
            reason: 'Session binding or readiness changed before sending the update.',
          };
        }
      }

      await rpc;
      const appliedOn = activeAtSend || isTurnActive() ? 'next_turn' : 'immediate';
      const stillCurrent = !closed && binding === target && link === startedOn;
      const targetModel = request.model ?? priorReported?.model.id;
      const targetEffort =
        request.effort === null
          ? undefined
          : request.effort !== undefined
            ? request.effort
            : priorReported?.effort;
      const controls: SessionControls | undefined =
        stillCurrent && targetModel
          ? {
              model: { id: targetModel },
              ...(targetEffort !== undefined && { effort: targetEffort }),
            }
          : undefined;
      return {
        outcome: 'accepted',
        appliedOn,
        ...(controls !== undefined && { controls }),
      };
    } catch (error) {
      if (error instanceof AppServerRpcError) {
        return {
          outcome: 'refused',
          code: 'rejected',
          reason: 'Codex rejected the requested model or effort.',
        };
      }
      if (written) {
        // Post-write drop or timeout: never replay an unknown mutation.
        return {
          outcome: 'uncertain',
          code: 'failed',
          reason: 'Codex app-server disconnected or timed out before confirming the update.',
        };
      }
      return {
        outcome: 'failed',
        code: 'failed',
        reason: 'Could not send settings update to Codex app-server.',
      };
    } finally {
      updating = false;
    }
  }

  return {
    bind(id: string) {
      revision++;
      if (binding) {
        binding.release?.();
        publishReported(undefined);
      }
      attaching?.resolve();
      binding = {
        id,
        deferred: deps.client.state !== 'ready',
        effort: initialEffort,
      };
      attaching = binding.deferred && binding.effort ? Promise.withResolvers<void>() : undefined;
      initialEffort = undefined;
      ready();
    },
    ready,
    attached() {
      const waiting = attaching;
      attaching = undefined;
      ready();
      waiting?.resolve();
    },
    beforeInput() {
      const current = binding;
      if (attaching && current?.effort !== undefined && deps.client.state === 'ready')
        return Promise.race([attaching.promise.then(() => current.pending), Bun.sleep(waitMs)]);
      return current?.pending;
    },
    update,
    notification(method: string, params: unknown) {
      if (closed) return;
      const row = choiceRecord(params);
      if (method === 'turn/started') {
        const id = row?.['threadId'];
        if (binding && id === binding.id) binding.effort = undefined;
      }
      if (!binding || method !== 'thread/settings/updated' || row?.['threadId'] !== binding.id)
        return;
      revision++;
      publishReported(reported(row['threadSettings'], 'effort'));
    },
    disconnected() {
      if (binding?.deferred && binding.effort !== undefined)
        attaching ??= Promise.withResolvers<void>();
      link++;
      revision++;
      publishReported(undefined);
    },
    close() {
      closed = true;
      attaching?.resolve();
      binding?.release?.();
    },
  };
}
