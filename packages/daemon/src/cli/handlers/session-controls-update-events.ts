/**
 * Standalone mid-session model and effort update handler
 * (`session_controls_update_request` -> `session_controls_update_result`, ADR 0056 amendment).
 *
 * Harness-neutral: enforces per-connection rate limiting (8 requests per 15 seconds), ADR 0056
 * route eligibility (signed direct with `session_controls` opt-in or enrolled Relay; excludes
 * `--no-auth` local), ADR 0055 captured authority (`authority.commit`), per-session serialization,
 * shared profile `modelCatalog` validation, and single-requester delivery (never broadcast or
 * recorded in replay state). Mid-turn updates are permitted and delegated to the harness.
 */

import {
  type ProtocolMessage,
  type SessionControlsUpdateCode,
  type SessionControlsUpdateRequestMessage,
  type UUID,
  createSessionControlsUpdateResult,
} from '@remi/shared';
import type { RegisteredHarnessSession } from '../../harness/types.ts';
import type { SessionBindingStore, SessionRegistry } from '../../session/index.ts';
import type { ControlsUpdateCaptureResult } from './composer-events.ts';

const RATE_LIMIT_MAX = 8;
const RATE_LIMIT_WINDOW_MS = 15_000;
const MAX_TRACKED_CONNECTIONS = 256;

export interface SessionControlsUpdateEventDeps {
  readonly sessionRegistry: SessionRegistry;
  readonly bindingStore: Pick<SessionBindingStore, 'get' | 'getIdentity'>;
  readonly harnessSessionFor: (sessionId: UUID) => RegisteredHarnessSession | undefined;
  readonly capture: (connectionId: UUID, sessionId: UUID) => ControlsUpdateCaptureResult;
  readonly send: (connectionId: UUID, message: ProtocolMessage) => void;
  readonly monotonicNow?: (() => number) | undefined;
}

export interface SessionControlsUpdateEventHandlers {
  readonly onSessionControlsUpdate: (
    connectionId: UUID,
    request: SessionControlsUpdateRequestMessage,
  ) => Promise<void>;
  readonly forgetConnection: (connectionId: UUID) => void;
}

function readBindingId(
  bindingStore: Pick<SessionBindingStore, 'get' | 'getIdentity'>,
  sessionId: UUID,
): { ok: true; value: string | undefined } | { ok: false } {
  try {
    const identity = bindingStore.getIdentity(sessionId)?.harnessSessionId;
    if (identity !== undefined && identity !== null) return { ok: true, value: identity };
    return { ok: true, value: bindingStore.get(sessionId)?.claudeSessionId ?? undefined };
  } catch {
    return { ok: false };
  }
}

export function createSessionControlsUpdateHandlers(
  deps: SessionControlsUpdateEventDeps,
): SessionControlsUpdateEventHandlers {
  const inFlight = new Set<UUID>();
  const rateWindows = new Map<UUID, { windowUntil: number; count: number }>();
  const monotonicNow = deps.monotonicNow ?? (() => performance.now());

  function consumeRateQuota(connectionId: UUID): boolean {
    const nowMs = monotonicNow();
    let entry = rateWindows.get(connectionId);
    if (!entry || nowMs >= entry.windowUntil) {
      if (!entry && rateWindows.size >= MAX_TRACKED_CONNECTIONS) {
        for (const [id, existing] of rateWindows) {
          if (nowMs >= existing.windowUntil) rateWindows.delete(id);
        }
        if (rateWindows.size >= MAX_TRACKED_CONNECTIONS) {
          const oldest = rateWindows.keys().next().value;
          if (oldest !== undefined) rateWindows.delete(oldest);
        }
      }
      entry = { windowUntil: nowMs + RATE_LIMIT_WINDOW_MS, count: 0 };
      rateWindows.set(connectionId, entry);
    }
    if (entry.count >= RATE_LIMIT_MAX) return false;
    entry.count += 1;
    return true;
  }

  return {
    forgetConnection(connectionId: UUID): void {
      rateWindows.delete(connectionId);
    },

    async onSessionControlsUpdate(
      connectionId: UUID,
      request: SessionControlsUpdateRequestMessage,
    ): Promise<void> {
      const { id: requestId, sessionId } = request;
      let commit: ((effect: () => void) => boolean) | undefined;

      const send = (message: ProtocolMessage): void => {
        if (commit) commit(() => deps.send(connectionId, message));
      };
      const replyRefused = (code: SessionControlsUpdateCode, reason: string): void => {
        send(createSessionControlsUpdateResult(requestId, sessionId, 'refused', { code, reason }));
      };
      const replyUnavailable = (code: SessionControlsUpdateCode, reason: string): void => {
        send(
          createSessionControlsUpdateResult(requestId, sessionId, 'unavailable', { code, reason }),
        );
      };

      try {
        let captured: ControlsUpdateCaptureResult;
        try {
          captured = deps.capture(connectionId, sessionId);
        } catch {
          return;
        }
        if (captured.kind === 'suppress') return;
        if (captured.kind === 'refused') {
          commit = captured.commit;
          replyRefused(captured.code, captured.reason);
          return;
        }
        commit = captured.authority.commit;

        if (!consumeRateQuota(connectionId)) {
          replyRefused('busy', 'Too many model update requests; wait a moment and try again.');
          return;
        }

        const attached = deps.sessionRegistry.getSessionForConnection(connectionId);
        const session = deps.sessionRegistry.getSession(sessionId);
        if (!attached || !session || attached !== session || session.sessionId !== sessionId) {
          replyRefused('not_attached', 'This connection is not attached to the requested session.');
          return;
        }

        const harnessSession = deps.harnessSessionFor(sessionId);
        if (
          !harnessSession ||
          !harnessSession.runtime.isRunning ||
          session.runtime !== harnessSession.runtime ||
          !harnessSession.updateSessionControls
        ) {
          replyRefused(
            'unsupported',
            'Mid-session model updates are not supported for this session.',
          );
          return;
        }

        if (harnessSession.canUpdateSessionControls?.() !== true) {
          replyUnavailable(
            'unsupported',
            'Mid-session model updates are not ready for this session.',
          );
          return;
        }

        if (inFlight.has(sessionId)) {
          replyRefused('busy', 'Another model update is already in progress for this session.');
          return;
        }

        const initialBinding = readBindingId(deps.bindingStore, sessionId);
        if (!initialBinding.ok || initialBinding.value !== captured.binding) {
          replyRefused('binding_changed', 'The session binding changed before updating.');
          return;
        }

        const guard = (): boolean => {
          if (!captured.authority.current() || !captured.isOwnerCurrent()) return false;
          if (
            session.sessionId !== sessionId ||
            deps.sessionRegistry.getSessionForConnection(connectionId) !== session ||
            deps.sessionRegistry.getSession(sessionId) !== session ||
            session.runtime !== harnessSession.runtime ||
            !harnessSession.runtime.isRunning
          )
            return false;
          const currentBinding = readBindingId(deps.bindingStore, sessionId);
          return currentBinding.ok && currentBinding.value === captured.binding;
        };

        inFlight.add(sessionId);
        try {
          const observation = await captured.readChoices();
          if (!captured.authority.current()) return;
          if (!captured.isOwnerCurrent()) {
            replyRefused('binding_changed', 'The session profile changed before updating.');
            return;
          }
          const latestBinding = readBindingId(deps.bindingStore, sessionId);
          if (!latestBinding.ok || latestBinding.value !== captured.binding) {
            replyRefused('binding_changed', 'The session binding changed before updating.');
            return;
          }
          if (observation.status !== 'listed') {
            replyUnavailable('unsupported', 'Model choices are unavailable for this session.');
            return;
          }

          const models = harnessSession.filterSessionControlsChoices
            ? harnessSession.filterSessionControlsChoices(observation.models)
            : observation.models;

          const targetModelId = request.model ?? session.controls?.model.id;
          const listed = targetModelId
            ? models.find((choice) => choice.id === targetModelId)
            : undefined;
          if (!listed) {
            replyRefused(
              'invalid_selection',
              request.model !== undefined
                ? 'The requested model is not listed for this session.'
                : 'Specify a listed model alongside effort.',
            );
            return;
          }

          if (request.effort !== undefined) {
            if (listed.efforts.length === 0) {
              if (request.effort !== null) {
                replyRefused(
                  'invalid_selection',
                  'The selected model does not accept an effort level.',
                );
                return;
              }
            } else if (request.effort === null || !listed.efforts.includes(request.effort)) {
              replyRefused(
                'invalid_selection',
                'The requested effort is not listed for the selected model.',
              );
              return;
            }
          }

          if (!guard()) {
            replyRefused('binding_changed', 'The session state changed before updating.');
            return;
          }

          const effectiveEffort =
            request.effort !== undefined
              ? request.effort
              : listed.efforts.length === 0
                ? null
                : undefined;

          const result = await harnessSession.updateSessionControls(
            {
              model: request.model,
              effort: effectiveEffort,
              commit: captured.authority.commit,
            },
            guard,
          );
          send(
            createSessionControlsUpdateResult(requestId, sessionId, result.outcome, {
              code: result.code,
              reason: result.reason,
              appliedOn: result.appliedOn,
              controls: result.controls,
            }),
          );
        } finally {
          inFlight.delete(sessionId);
        }
      } catch (error) {
        if (commit) {
          commit(() =>
            deps.send(
              connectionId,
              createSessionControlsUpdateResult(requestId, sessionId, 'failed', {
                code: 'failed',
                reason: 'Session controls update failed unexpectedly.',
              }),
            ),
          );
          return;
        }
        throw error;
      }
    },
  };
}
