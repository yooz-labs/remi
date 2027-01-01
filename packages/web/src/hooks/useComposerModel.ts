import { usageAge, usageWindowSummary } from '@/components/settings/UsageSection';
import type { ComposerModelPicker } from '@/components/chat/ComposerModelChip';
import type { ComposerModelIntent } from '@/hooks/useChatActions';
import type { useProfilePanelModel } from '@/hooks/useProfilePanelState';
import { composerRouteOf } from '@/lib/composer-routes';
import { CHOICE_TIMEOUT_MS, choiceText, selectedModel, supportsSessionChoices, type SessionChoices } from '@/lib/session-choices';
import type { UsageMachine } from '@/lib/profile-usage';
import type { ConnectionId, ConnectionState, UISession } from '@/types';
import {
  createSessionChoicesRequest,
  createSessionControlsUpdateRequest,
  isHarnessId,
  type ComposerModelSelection,
  type ErrorMessage,
  type ProtocolMessage,
  type SessionControls,
  type SessionControlsUpdateResultMessage,
} from '@remi/shared';
import { useEffect, useRef, useState } from 'react';

interface Choice {
  readonly selection: ComposerModelSelection;
  readonly label: string;
  readonly revision: object;
  readonly state: 'pending' | 'confirmed' | 'unconfirmed' | 'unavailable';
}

interface PendingControlsUpdate {
  readonly requestId: string;
  readonly selection: ComposerModelSelection;
  readonly label: string;
}

interface NextTurnControlsUpdate {
  readonly selection: ComposerModelSelection;
  readonly label: string;
  readonly baselineControls: SessionControls | undefined;
}

interface PendingControlsRequest {
  readonly requestId: string;
  readonly sessionKey: string;
  readonly connectionId: ConnectionId;
  readonly sessionId: string;
  readonly attachment: object;
  readonly selection: ComposerModelSelection;
  readonly label: string;
  readonly owner: Owner;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface Owner {
  readonly scope: object | undefined;
  readonly profileId: string;
  readonly hubGeneration: object | null | undefined;
}

interface ModelDraft {
  readonly owner: Owner;
  readonly choices?: SessionChoices | undefined;
  readonly choice?: Choice | undefined;
  readonly pendingUpdate?: PendingControlsUpdate | undefined;
  readonly nextTurnUpdate?: NextTurnControlsUpdate | undefined;
  readonly notice?: string | undefined;
}

const CONTROLS_UPDATE_TIMEOUT_MS = 15_000;
const unavailableNotice = 'The selected model is no longer available. Pick another model or choose "Use session model".';
const controlsUpdateUncertainNotice = "Could not confirm model change. Check the session's current settings.";
const controlsUpdateFailedNotice = 'Could not update model.';

function sameControls(a: SessionControls | undefined, b: SessionControls | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.model.id === b.model.id && a.model.label === b.model.label && a.effort === b.effort;
}

/** The catalog comes from the same authenticated machine as the attached session. */
export function composerCatalogHub(connection: ConnectionState | undefined, connections: readonly ConnectionState[]) {
  if (!connection || connection.status !== 'connected') return undefined;
  return connections.find((candidate) =>
    candidate.status === 'connected' && candidate.sessionId === null && supportsSessionChoices(candidate) &&
    (connection.mode === 'relay'
      ? candidate.connectionId === connection.connectionId && !!connection.relayPin
      : candidate.signedDirect && connection.signedDirect && !!connection.serverFingerprint &&
        candidate.serverFingerprint === connection.serverFingerprint));
}

export function useComposerModel({
  session,
  connection,
  connections,
  sendMessage,
  sendSessionAction,
  onControlsApplied,
  requests,
  usage,
  send,
  openNewSession,
  updateTimeoutMs = CONTROLS_UPDATE_TIMEOUT_MS,
}: {
  readonly session: UISession | undefined;
  readonly connection: ConnectionState | undefined;
  readonly connections: readonly ConnectionState[];
  readonly sendMessage: (id: ConnectionId, message: ProtocolMessage) => boolean;
  readonly sendSessionAction?: (id: ConnectionId, attachment: object, message: ProtocolMessage) => boolean;
  readonly onControlsApplied?: (connectionId: ConnectionId, sessionId: string, controls: SessionControls) => void;
  readonly requests: ReturnType<typeof useProfilePanelModel>['composerChoicesRef'];
  readonly usage: readonly UsageMachine[];
  readonly send: (content: string, model?: ComposerModelIntent) => boolean;
  readonly openNewSession: (prefill: { connectionId: string; directory: string }) => void;
  readonly updateTimeoutMs?: number;
}) {
  const route = session && composerRouteOf(connection, session.id);
  const hub = composerCatalogHub(connection, connections);
  const mode = route?.modelSelection?.mode;
  const epoch = route?.modelSelection?.epoch;
  const actionScope = route?.actionScope;
  const controlsUpdateCapable = Boolean(route?.controlsUpdate && actionScope);
  const harness = route?.binding.harness;
  const profile = session?.profile;
  const profileId = profile?.id ?? 'default';
  const enabled = !!(
    session &&
    hub &&
    epoch &&
    mode &&
    isHarnessId(harness) &&
    profile?.state !== 'changed' &&
    (mode !== 'thread' || controlsUpdateCapable)
  );
  const scope = enabled ? epoch : undefined;
  const hubGeneration = hub?.mode === 'direct' ? hub.socket : hub?.relayPin;
  const key = session && JSON.stringify([session.connectionId, session.id]);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, ModelDraft>>(() => new Map());
  const loads = useRef(new Map<string, () => void>());
  const pendingUpdates = useRef(new Map<string, PendingControlsRequest>());
  const sessionControlsRef = useRef<SessionControls | undefined>(session?.controls);
  sessionControlsRef.current = session?.controls;
  const onControlsAppliedRef = useRef(onControlsApplied);
  onControlsAppliedRef.current = onControlsApplied;

  const draft = key ? drafts.get(key) : undefined;
  const owner = draft?.owner;
  const current = owner?.scope === scope && owner?.profileId === profileId &&
    owner?.hubGeneration === hubGeneration;

  useEffect(() => {
    if (!key || current) return;
    loads.current.get(key)?.();
    let hadPendingUpdate = false;
    for (const [requestId, entry] of pendingUpdates.current) {
      if (entry.sessionKey !== key) continue;
      hadPendingUpdate = true;
      clearTimeout(entry.timer);
      pendingUpdates.current.delete(requestId);
    }
    setDrafts((previous) => new Map(previous).set(key, {
      owner: { scope, profileId, hubGeneration },
      notice: hadPendingUpdate
        ? controlsUpdateUncertainNotice
        : draft?.choice
          ? 'The model choice was cleared when the session connection or profile changed.'
          : undefined,
    }));
  }, [key, scope, profileId, hubGeneration, current, draft]);

  // Clear accepted next-turn target once authoritative session.controls updates.
  const nextTurnBaseline = current ? draft?.nextTurnUpdate?.baselineControls : undefined;
  const hasNextTurn = Boolean(current && draft?.nextTurnUpdate);
  useEffect(() => {
    if (!key || !hasNextTurn || !owner) return;
    if (!sameControls(session?.controls, nextTurnBaseline)) {
      setDrafts((previous) => {
        const latest = previous.get(key);
        if (!latest || latest.owner !== owner || !latest.nextTurnUpdate) return previous;
        return new Map(previous).set(key, { ...latest, nextTurnUpdate: undefined });
      });
    }
  }, [key, hasNextTurn, owner, session?.controls, nextTurnBaseline]);

  useEffect(() => {
    const pendingLoads = loads.current;
    const pendingCtrl = pendingUpdates.current;
    return () => {
      for (const cleanup of pendingLoads.values()) cleanup();
      for (const entry of pendingCtrl.values()) clearTimeout(entry.timer);
      pendingCtrl.clear();
    };
  }, []);

  const { choices, choice, pendingUpdate, nextTurnUpdate } = current && draft ? draft : {};

  function updateForKey(sessionKey: string, expectedOwner: Owner, change: (latest: ModelDraft) => ModelDraft) {
    setDrafts((previous) => {
      const latest = previous.get(sessionKey);
      if (!latest || latest.owner !== expectedOwner) return previous;
      const next = change(latest);
      return next === latest ? previous : new Map(previous).set(sessionKey, next);
    });
  }

  function update(change: (latest: ModelDraft) => ModelDraft) {
    if (!key || !owner) return;
    updateForKey(key, owner, change);
  }

  function load() {
    if (!key || !hub || !enabled || !current || !isHarnessId(harness) || loads.current.has(key)) return;
    const sessionKey = key;
    const request = createSessionChoicesRequest(profileId, harness);
    const timer = setTimeout(() => {
      cleanup();
      update((latest) => ({ ...latest, choices: { status: 'unavailable' } }));
    }, CHOICE_TIMEOUT_MS);
    function cleanup() {
      clearTimeout(timer);
      requests.current.delete(request.id);
      loads.current.delete(sessionKey);
    }
    loads.current.set(key, cleanup);
    update((latest) => ({ ...latest, choices: { status: 'loading', deadline: performance.now() + CHOICE_TIMEOUT_MS, requestId: request.id } }));
    requests.current.set(request.id, {
      connectionId: hub.connectionId,
      receive(response) {
        cleanup();
        if (response.profileId !== profileId || response.harness !== harness) return;
        update((latest) => ({
          ...latest,
          choices: response,
          choice: latest.choice && !selectedModel(response, latest.choice.selection)
            ? { ...latest.choice, state: 'unavailable' } : latest.choice,
        }));
      },
    });
    if (!sendMessage(hub.connectionId, request)) {
      cleanup();
      update((latest) => ({ ...latest, choices: { status: 'unavailable' } }));
    }
  }

  function receiveUpdateResult(
    connectionId: ConnectionId,
    result: SessionControlsUpdateResultMessage,
    currentAttachment: object | undefined,
  ) {
    const entry = pendingUpdates.current.get(result.requestId);
    if (
      !entry ||
      entry.connectionId !== connectionId ||
      entry.sessionId !== result.sessionId ||
      entry.attachment !== currentAttachment
    ) {
      return;
    }
    clearTimeout(entry.timer);
    pendingUpdates.current.delete(result.requestId);

    if (result.outcome === 'accepted') {
      const appliedOn = result.appliedOn ?? 'immediate';
      if (appliedOn === 'next_turn') {
        const nextSelection: ComposerModelSelection = result.controls
          ? { model: result.controls.model.id, ...(result.controls.effort && { effort: result.controls.effort }) }
          : entry.selection;
        const nextLabel = result.controls?.model.label
          ? choiceText(result.controls.model.label)
          : result.controls && result.controls.model.id !== entry.selection.model
            ? choiceText(result.controls.model.id)
            : entry.label;
        const baseline = sessionControlsRef.current;
        updateForKey(entry.sessionKey, entry.owner, (latest) => ({
          ...latest,
          pendingUpdate: undefined,
          nextTurnUpdate: { selection: nextSelection, label: nextLabel, baselineControls: baseline },
          notice: undefined,
        }));
      } else {
        updateForKey(entry.sessionKey, entry.owner, (latest) => ({
          ...latest,
          pendingUpdate: undefined,
          nextTurnUpdate: undefined,
          notice: undefined,
        }));
        const updated: SessionControls = result.controls
          ? {
              model: {
                id: result.controls.model.id,
                ...((result.controls.model.label || result.controls.model.id === entry.selection.model) && {
                  label: result.controls.model.label ?? entry.label,
                }),
              },
              ...(result.controls.effort !== undefined && { effort: result.controls.effort }),
            }
          : {
              model: { id: entry.selection.model, label: entry.label },
              ...(entry.selection.effort && { effort: entry.selection.effort }),
            };
        onControlsAppliedRef.current?.(connectionId, result.sessionId, updated);
      }
      return;
    }

    if (result.outcome === 'uncertain') {
      updateForKey(entry.sessionKey, entry.owner, (latest) => ({
        ...latest,
        pendingUpdate: undefined,
        nextTurnUpdate: undefined,
        notice: controlsUpdateUncertainNotice,
      }));
      return;
    }

    const reason = result.reason?.trim() ? choiceText(result.reason.trim()) : controlsUpdateFailedNotice;
    updateForKey(entry.sessionKey, entry.owner, (latest) => ({
      ...latest,
      pendingUpdate: undefined,
      notice: reason,
    }));
  }

  function receiveUpdateError(
    connectionId: ConnectionId,
    error: ErrorMessage,
    currentAttachment: (sessionId: string) => object | undefined,
  ): boolean {
    const requestId = error.details?.['requestId'];
    const sessionId = error.details?.['sessionId'];
    if (typeof requestId !== 'string') return false;
    const entry = pendingUpdates.current.get(requestId);
    if (
      !entry ||
      entry.connectionId !== connectionId ||
      (sessionId !== undefined && sessionId !== entry.sessionId) ||
      entry.attachment !== currentAttachment(entry.sessionId)
    ) {
      return false;
    }
    clearTimeout(entry.timer);
    pendingUpdates.current.delete(requestId);
    const reason = error.message?.trim() ? choiceText(error.message.trim()) : controlsUpdateFailedNotice;
    updateForKey(entry.sessionKey, entry.owner, (latest) => ({
      ...latest,
      pendingUpdate: undefined,
      notice: reason,
    }));
    return true;
  }

  const now = Date.now();
  const usageWindow = usage.find((entry) => entry.connectionId === hub?.connectionId && entry.subscribed)
    ?.profiles.find((entry) => entry.id === profileId)?.windows.find((window) =>
      window.source === harness && window.usedPercent !== undefined &&
      (window.resetsAt === undefined || window.resetsAt * 1000 > now),
    );
  const isWorking = session?.status === 'thinking' || session?.status === 'executing';
  const threadSelection: ComposerModelSelection | undefined =
    pendingUpdate?.selection ??
    nextTurnUpdate?.selection ??
    (session?.controls
      ? {
          model: session.controls.model.id,
          ...(session.controls.effort && { effort: session.controls.effort }),
        }
      : undefined);
  const threadLabel =
    pendingUpdate?.label ??
    nextTurnUpdate?.label ??
    (session?.controls ? choiceText(session.controls.model.label || session.controls.model.id) : undefined);

  const picker: ComposerModelPicker | undefined = enabled && hub && session ? {
    mode,
    profile: profile?.label ?? 'Default profile',
    usage: usageWindow ? `${usageWindowSummary(usageWindow)} · Checked ${usageAge(usageWindow.observedAt, now)} ago` : undefined,
    choices: choices,
    selection: mode === 'thread' ? (threadSelection ?? {}) : (choice?.selection ?? {}),
    label: mode === 'thread' ? threadLabel : choice?.label,
    state: mode === 'thread' ? undefined : choice?.state,
    isUpdating: mode === 'thread' ? Boolean(pendingUpdate) : false,
    appliedNextTurn: mode === 'thread' ? Boolean(nextTurnUpdate) : false,
    isWorking,
    notice: mode === 'thread' && current ? draft?.notice : undefined,
    load,
    select(selection) {
      if (!current || !key || !owner) return;
      if (mode === 'thread') {
        if (!selection.model || !actionScope || !sendSessionAction) return;
        for (const entry of pendingUpdates.current.values()) {
          if (entry.sessionKey === key) return;
        }
        if (pendingUpdates.current.size >= 64) return;
        const listed = selectedModel(choices, selection);
        if (!listed) return;

        const effectiveSelection: ComposerModelSelection | undefined = nextTurnUpdate
          ? nextTurnUpdate.selection
          : session.controls
            ? {
                model: session.controls.model.id,
                ...(session.controls.effort !== undefined && { effort: session.controls.effort }),
              }
            : undefined;
        const currentEffort = effectiveSelection?.effort;
        let effort: string | null;
        if (listed.efforts.length === 0) {
          effort = null;
        } else if (selection.effort !== undefined) {
          if (!listed.efforts.includes(selection.effort)) {
            update((latest) => ({ ...latest, notice: 'Choose a listed effort for this model.' }));
            return;
          }
          effort = selection.effort;
        } else if (currentEffort && listed.efforts.includes(currentEffort)) {
          effort = currentEffort;
        } else {
          effort = listed.defaultEffort ?? listed.efforts[0] ?? null;
        }

        const nextSelection: ComposerModelSelection = {
          model: listed.id,
          ...(effort !== null && { effort }),
        };
        if (
          effectiveSelection &&
          effectiveSelection.model === nextSelection.model &&
          effectiveSelection.effort === nextSelection.effort
        ) {
          return;
        }
        const request = createSessionControlsUpdateRequest(session.id, {
          model: listed.id,
          effort,
        });
        const label = choiceText(listed.label);
        const sessionKey = key;
        const capturedOwner = owner;
        const timer = setTimeout(() => {
          const entry = pendingUpdates.current.get(request.id);
          if (!entry) return;
          pendingUpdates.current.delete(request.id);
          updateForKey(sessionKey, capturedOwner, (latest) => ({
            ...latest,
            pendingUpdate: undefined,
            nextTurnUpdate: undefined,
            notice: controlsUpdateUncertainNotice,
          }));
        }, updateTimeoutMs);

        pendingUpdates.current.set(request.id, {
          requestId: request.id,
          sessionKey,
          connectionId: session.connectionId,
          sessionId: session.id,
          attachment: actionScope,
          selection: nextSelection,
          label,
          owner: capturedOwner,
          timer,
        });
        update((latest) => ({
          ...latest,
          pendingUpdate: { requestId: request.id, selection: nextSelection, label },
          notice: undefined,
        }));

        if (!sendSessionAction(session.connectionId, actionScope, request)) {
          clearTimeout(timer);
          pendingUpdates.current.delete(request.id);
          update((latest) => ({
            ...latest,
            pendingUpdate: undefined,
            notice: controlsUpdateFailedNotice,
          }));
        }
        return;
      }

      if (!selection.model) {
        update((latest) => ({ ...latest, choice: undefined, notice: undefined }));
        return;
      }
      const listed = selectedModel(choices, selection);
      if (!listed) return;
      update((latest) => ({
        ...latest,
        choice: {
          selection: { model: listed.id },
          label: choiceText(listed.label), revision: {}, state: 'pending',
        },
        notice: undefined,
      }));
    },
    newSession: () => openNewSession({ connectionId: hub.connectionId, directory: session.cwd ?? '' }),
  } : undefined;
  return {
    picker,
    notice: current ? draft?.notice : undefined,
    dismissNotice: () => update((latest) => ({ ...latest, notice: undefined })),
    receiveUpdateResult,
    receiveUpdateError,
    send(content: string) {
      if (mode === 'thread') return send(content);
      if (draft?.choice && (!current || !scope || choice?.state === 'unavailable')) {
        update((latest) => ({ ...latest, notice: unavailableNotice }));
        return false;
      }
      if (!choice || !scope) return send(content);
      const { selection, revision } = choice;
      const started = send(content, { selection, epoch: scope, report: (outcome) => {
        update((latest) => {
          const staged = latest.choice;
          if (staged?.revision !== revision) return latest;
          if (outcome.outcome === 'accepted' && outcome.observedModelSelection) {
            return { ...latest, choice: { ...staged, state: 'confirmed' } };
          }
          if (outcome.outcome === 'uncertain') return { ...latest, choice: { ...staged, state: 'unconfirmed' } };
          if (outcome.outcome === 'refused' &&
            ['unsupported', 'unavailable', 'binding_changed'].includes(outcome.code))
            return { ...latest, choice: { ...staged, state: 'unavailable' } };
          return latest;
        });
      } });
      if (started) update((latest) => latest.choice?.revision === revision
        ? { ...latest, choice: { ...latest.choice, state: 'pending' }, notice: undefined } : latest);
      return started;
    },
  };
}
