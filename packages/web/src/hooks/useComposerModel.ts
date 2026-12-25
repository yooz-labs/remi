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
  const owner = useRef({ scope, profileId, hubGeneration });
  const [choices, setChoices] = useState<SessionChoices | undefined>();
  const [choice, setChoice] = useState<Choice>();
  const [notice, setNotice] = useState<string>();
  const loadRef = useRef<(() => void) | undefined>(undefined);
  const current = owner.current.scope === scope && owner.current.profileId === profileId &&
    owner.current.hubGeneration === hubGeneration;
  useEffect(() => {
    if (current) return;
    owner.current = { scope, profileId, hubGeneration };
    loadRef.current?.();
    loadRef.current = undefined;
    setChoices(undefined);
    setChoice(undefined);
    if (choice) setNotice('The model choice was cleared when the session connection or profile changed.');
  }, [scope, profileId, hubGeneration, current, choice]);
  useEffect(() => () => loadRef.current?.(), []);

  function load() {
    if (!hub || !enabled || !current || !isHarnessId(harness) || loadRef.current) return;
    const request = createSessionChoicesRequest(profileId, harness);
    const forOwner = owner.current;
    const timer = setTimeout(() => {
      cleanup();
      if (owner.current === forOwner) setChoices({ status: 'unavailable' });
    }, CHOICE_TIMEOUT_MS);
    function cleanup() {
      clearTimeout(timer);
      requests.current.delete(request.id);
      loadRef.current = undefined;
    }
    loadRef.current = cleanup;
    setChoices({ status: 'loading', deadline: performance.now() + CHOICE_TIMEOUT_MS, requestId: request.id });
    requests.current.set(request.id, {
      connectionId: hub.connectionId,
      receive(response) {
        cleanup();
        if (owner.current !== forOwner || response.profileId !== profileId || response.harness !== harness)
          return;
        setChoices(response);
        setChoice((previous) => previous && !selectedModel(response, previous.selection)
          ? { ...previous, state: 'unavailable' } : previous);
      },
    });
    if (!sendMessage(hub.connectionId, request)) {
      cleanup();
      setChoices({ status: 'unavailable' });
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
    choices: current ? choices : undefined,
    selection: current ? choice?.selection ?? {} : {},
    label: current ? choice?.label : undefined,
    state: current ? choice?.state : undefined,
    load,
    select(selection) {
      if (!current) return;
      if (!selection.model) { setChoice(undefined); setNotice(undefined); return; }
      const listed = selectedModel(choices, selection);
      if (!listed) return;
      const effort = mode === 'thread' ? selection.effort ?? listed.defaultEffort : undefined;
      if (mode === 'thread' && (!effort || !listed.efforts.includes(effort))) {
        setNotice('Choose a listed effort for this model.');
        return;
      }
      setChoice({
        selection: { model: listed.id, ...(effort && { effort }) },
        label: choiceText(listed.label), revision: {}, state: 'pending',
      });
      setNotice(undefined);
    },
    newSession: () => openNewSession({ connectionId: hub.connectionId, directory: session.cwd ?? '' }),
  } : undefined;
  return {
    picker,
    notice,
    send(content: string) {
      if (choice && (!current || !scope || choice.state === 'unavailable')) return false;
      if (!choice || !scope) return send(content);
      const { selection, revision } = choice;
      const capturedOwner = owner.current;
      const started = send(content, { selection, epoch: scope, report: (outcome) => {
        if (owner.current !== capturedOwner) return;
        setChoice((latest) => {
          if (latest?.revision !== revision) return latest;
          if (outcome.outcome === 'accepted' && outcome.observedModelSelection) {
            return mode === 'thread' ? undefined : { ...latest, state: 'confirmed' };
          }
          if (outcome.outcome === 'uncertain') return { ...latest, state: 'unconfirmed' };
          if (outcome.outcome === 'refused' &&
            ['unsupported', 'unavailable', 'binding_changed'].includes(outcome.code))
            return { ...latest, state: 'unavailable' };
          return latest;
        });
      } });
      if (started) setChoice((latest) => latest?.revision === revision ? { ...latest, state: 'pending' } : latest);
      return started;
    },
  };
}
