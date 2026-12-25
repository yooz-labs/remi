import { usageAge, usageWindowSummary } from '@/components/settings/UsageSection';
import type { ComposerModelPicker } from '@/components/chat/ComposerModelChip';
import type { ComposerModelIntent } from '@/hooks/useChatActions';
import type { useProfilePanelModel } from '@/hooks/useProfilePanelState';
import { composerRouteOf } from '@/lib/composer-routes';
import { CHOICE_TIMEOUT_MS, choiceText, selectedModel, supportsSessionChoices, type SessionChoices } from '@/lib/session-choices';
import type { UsageMachine } from '@/lib/profile-usage';
import type { ConnectionId, ConnectionState, UISession } from '@/types';
import { createSessionChoicesRequest, isHarnessId, type ComposerModelSelection, type ProtocolMessage } from '@remi/shared';
import { useEffect, useRef, useState } from 'react';

interface Choice {
  readonly selection: ComposerModelSelection;
  readonly label: string;
  readonly revision: object;
  readonly state: 'pending' | 'confirmed' | 'unconfirmed' | 'unavailable';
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
  readonly notice?: string | undefined;
}

const unavailableNotice = 'The selected model is no longer available. Pick another model or choose "Use session model".';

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
  session, connection, connections, sendMessage, requests, usage, send, openNewSession,
}: {
  readonly session: UISession | undefined;
  readonly connection: ConnectionState | undefined;
  readonly connections: readonly ConnectionState[];
  readonly sendMessage: (id: ConnectionId, message: ProtocolMessage) => boolean;
  readonly requests: ReturnType<typeof useProfilePanelModel>['composerChoicesRef'];
  readonly usage: readonly UsageMachine[];
  readonly send: (content: string, model?: ComposerModelIntent) => boolean;
  readonly openNewSession: (prefill: { connectionId: string; directory: string }) => void;
}) {
  const route = session && composerRouteOf(connection, session.id);
  const hub = composerCatalogHub(connection, connections);
  const mode = route?.modelSelection?.mode;
  const epoch = route?.modelSelection?.epoch;
  const harness = route?.binding.harness;
  const profile = session?.profile;
  const profileId = profile?.id ?? 'default';
  const enabled = !!(session && hub && epoch && mode && isHarnessId(harness) && profile?.state !== 'changed');
  const scope = enabled ? epoch : undefined;
  const hubGeneration = hub?.mode === 'direct' ? hub.socket : hub?.relayPin;
  const key = session && JSON.stringify([session.connectionId, session.id]);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, ModelDraft>>(() => new Map());
  const loads = useRef(new Map<string, () => void>());
  const draft = key ? drafts.get(key) : undefined;
  const owner = draft?.owner;
  const current = owner?.scope === scope && owner?.profileId === profileId &&
    owner?.hubGeneration === hubGeneration;

  useEffect(() => {
    if (!key || current) return;
    loads.current.get(key)?.();
    setDrafts((previous) => new Map(previous).set(key, {
      owner: { scope, profileId, hubGeneration },
      notice: draft?.choice ? 'The model choice was cleared when the session connection or profile changed.' : undefined,
    }));
  }, [key, scope, profileId, hubGeneration, current, draft]);
  useEffect(() => {
    const pending = loads.current;
    return () => { for (const cleanup of pending.values()) cleanup(); };
  }, []);

  const { choices, choice } = current && draft ? draft : {};

  function update(change: (latest: ModelDraft) => ModelDraft) {
    if (!key) return;
    setDrafts((previous) => {
      const latest = previous.get(key);
      if (!latest || latest.owner !== owner) return previous;
      const next = change(latest);
      return next === latest ? previous : new Map(previous).set(key, next);
    });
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

  const now = Date.now();
  const usageWindow = usage.find((entry) => entry.connectionId === hub?.connectionId && entry.subscribed)
    ?.profiles.find((entry) => entry.id === profileId)?.windows.find((window) =>
      window.source === harness && window.usedPercent !== undefined &&
      (window.resetsAt === undefined || window.resetsAt * 1000 > now),
    );
  const picker: ComposerModelPicker | undefined = enabled && hub && session ? {
    profile: profile?.label ?? 'Default profile',
    usage: usageWindow ? `${usageWindowSummary(usageWindow)} · Checked ${usageAge(usageWindow.observedAt, now)} ago` : undefined,
    choices: choices,
    selection: choice?.selection ?? {},
    label: choice?.label,
    state: choice?.state,
    load,
    select(selection) {
      if (!current) return;
      if (!selection.model) {
        update((latest) => ({ ...latest, choice: undefined, notice: undefined }));
        return;
      }
      const listed = selectedModel(choices, selection);
      if (!listed) return;
      const effort = mode === 'thread' ? selection.effort ?? listed.defaultEffort : undefined;
      if (mode === 'thread' && (!effort || !listed.efforts.includes(effort))) {
        update((latest) => ({ ...latest, notice: 'Choose a listed effort for this model.' }));
        return;
      }
      update((latest) => ({
        ...latest,
        choice: {
          selection: { model: listed.id, ...(effort && { effort }) },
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
    send(content: string) {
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
            return { ...latest, choice: mode === 'thread' ? undefined : { ...staged, state: 'confirmed' } };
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
