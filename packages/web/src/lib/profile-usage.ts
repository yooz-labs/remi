import {
  createProfileUsageRefreshRequest,
  createProfileUsageRequest,
  hubSupport,
} from '@remi/shared';
import type {
  HelloAckMessage,
  ProfileUsageResponseMessage,
  ProfileUsageRow,
  ProfileUsageUpdateMessage,
} from '@remi/shared/protocol.ts';

export interface UsageMachine {
  readonly connectionId: string;
  readonly identity: string;
  readonly label: string;
  readonly hub: boolean;
  readonly connected: boolean;
  readonly subscribed: boolean;
  readonly supported: boolean;
  readonly unsupportedMessage?: string;
  readonly profiles: readonly ProfileUsageRow[];
  readonly pending: Readonly<Record<string, string>>;
  readonly outcomes: Readonly<Record<string, string>>;
  readonly attemptedAt: Readonly<Record<string, number>>;
}

type Entry = {
  view: UsageMachine;
  listId: string | null;
  refresh: Map<string, string>;
  subscribed: boolean;
  timers: Map<string, ReturnType<typeof setTimeout>>;
};
type Send = (
  connectionId: string,
  message:
    | ReturnType<typeof createProfileUsageRequest>
    | ReturnType<typeof createProfileUsageRefreshRequest>,
) => boolean;

/** Tracks only the current connection epoch; responses from earlier epochs cannot update the view. */
export class ProfileUsageState {
  private readonly entries = new Map<string, Entry>();
  private settingsOpen = false;
  private formConnectionId: string | undefined;
  private readonly send: Send;
  private readonly changed: () => void;
  private readonly deadlineMs: number;
  constructor(send: Send, changed: () => void, deadlineMs = 15000) {
    this.send = send;
    this.changed = changed;
    this.deadlineMs = deadlineMs;
  }
  all(): UsageMachine[] {
    return [...this.entries.values()].map(({ view }) => view);
  }

  views(): UsageMachine[] {
    const selected = new Map<string, UsageMachine>();
    for (const item of this.all()) {
      const previous = selected.get(item.identity);
      const rank = (view: UsageMachine) => (view.connected ? 2 : 0) + (view.hub ? 1 : 0);
      if (!previous || rank(item) > rank(previous)) selected.set(item.identity, item);
    }
    return [...selected.values()];
  }
  private clearTimers(entry: Entry): void {
    for (const timer of entry.timers.values()) clearTimeout(timer);
    entry.timers.clear();
  }
  setOpen(settingsOpen: boolean, formConnectionId?: string): void {
    if (this.settingsOpen === settingsOpen && this.formConnectionId === formConnectionId) return;
    const previousSettingsOpen = this.settingsOpen;
    const previousFormConnectionId = this.formConnectionId;
    this.settingsOpen = settingsOpen;
    this.formConnectionId = formConnectionId;
    for (const entry of this.entries.values()) {
      const id = entry.view.connectionId;
      const wasOpen = previousSettingsOpen || previousFormConnectionId === id;
      const isOpen = this.isOpenFor(id);
      if (wasOpen === isOpen) {
        if (settingsOpen && !previousSettingsOpen) entry.view = { ...entry.view, outcomes: {} };
        continue;
      }
      this.clearTimers(entry);
      entry.refresh.clear();
      entry.listId = null;
      entry.subscribed = false;
      entry.view = { ...entry.view, pending: {}, outcomes: {}, subscribed: false };
      if (isOpen && entry.view.connected && entry.view.supported) this.subscribe(entry);
    }
    this.changed();
  }
  hello(connectionId: string, ack: HelloAckMessage, fallbackLabel: string): void {
    const support = hubSupport(ack, ['profile_usage']);
    const identity = ack.machine?.id ?? connectionId;
    const previous = this.entries.get(connectionId);
    if (previous) this.clearTimers(previous);
    const profiles =
      previous?.view.identity === identity && support.supported ? previous.view.profiles : [];
    const entry: Entry = {
      listId: null,
      refresh: new Map(),
      timers: new Map(),
      subscribed: false,
      view: {
        connectionId,
        identity,
        label: ack.machine?.name ?? fallbackLabel,
        hub: ack.sessionId === null,
        connected: true,
        subscribed: false,
        supported: support.supported,
        profiles,
        pending: {},
        outcomes: {},
        attemptedAt: previous?.view.identity === identity ? previous.view.attemptedAt : {},
        ...(!support.supported && { unsupportedMessage: support.message }),
      },
    };
    this.entries.set(connectionId, entry);
    if (this.isOpenFor(connectionId) && support.supported) this.subscribe(entry);
    this.changed();
  }
  private isOpenFor(connectionId: string): boolean {
    return this.settingsOpen || this.formConnectionId === connectionId;
  }
  private subscribe(entry: Entry): void {
    const request = createProfileUsageRequest();
    if (this.send(entry.view.connectionId, request)) entry.listId = request.id;
  }
  disconnect(connectionId: string): void {
    const entry = this.entries.get(connectionId);
    if (!entry || !entry.view.connected) return;
    entry.listId = null;
    entry.subscribed = false;
    this.clearTimers(entry);
    entry.refresh.clear();
    entry.view = { ...entry.view, connected: false, subscribed: false, pending: {}, outcomes: {} };
    this.changed();
  }
  forget(connectionId: string): void {
    const entry = this.entries.get(connectionId);
    if (entry) this.clearTimers(entry);
    if (this.entries.delete(connectionId)) this.changed();
  }
  refresh(connectionId: string, profileId: string): void {
    const entry = this.entries.get(connectionId);
    if (
      !this.isOpenFor(connectionId) ||
      !entry?.view.connected ||
      !entry.subscribed ||
      entry.refresh.has(profileId) ||
      Date.now() - (entry.view.attemptedAt[profileId] ?? 0) < 30000 ||
      !entry.view.profiles.some((p) => p.id === profileId)
    )
      return;
    const request = createProfileUsageRefreshRequest(profileId);
    if (!this.send(connectionId, request)) return;
    entry.refresh.set(profileId, request.id);
    entry.timers.set(profileId, setTimeout(() => {
      if (this.entries.get(connectionId) !== entry || entry.refresh.get(profileId) !== request.id) return;
      entry.refresh.delete(profileId);
      entry.timers.delete(profileId);
      entry.view = { ...entry.view, pending: Object.fromEntries(entry.refresh), outcomes: { ...entry.view.outcomes, [profileId]: 'error' } };
      this.changed();
    }, this.deadlineMs));
    entry.view = {
      ...entry.view,
      attemptedAt: { ...entry.view.attemptedAt, [profileId]: Date.now() },
      pending: { ...entry.view.pending, [profileId]: request.id },
      outcomes: { ...entry.view.outcomes, [profileId]: '' },
    };
    this.changed();
  }
  receive(
    connectionId: string,
    message: ProfileUsageResponseMessage | ProfileUsageUpdateMessage,
  ): void {
    const entry = this.entries.get(connectionId);
    if (!this.isOpenFor(connectionId) || !entry?.view.connected || !entry.view.supported) return;
    let outcomes = entry.view.outcomes;
    if (message.type === 'profile_usage_response') {
      if (message.requestId === entry.listId && !message.refresh) {
        entry.listId = null;
        entry.subscribed = true;
      } else if (message.refresh && entry.refresh.get(message.refresh.id) === message.requestId) {
        entry.refresh.delete(message.refresh.id);
        outcomes = { ...outcomes, [message.refresh.id]: message.refresh.outcome };
      } else if (!message.refresh) {
        const profileId = [...entry.refresh].find(([, id]) => id === message.requestId)?.[0];
        if (!profileId) return;
        entry.refresh.delete(profileId);
        outcomes = { ...outcomes, [profileId]: 'error' };
      } else return;
    } else if (!entry.subscribed) return;
    const ids = new Set(message.profiles.map((profile) => profile.id));
    for (const id of entry.refresh.keys()) if (!ids.has(id)) entry.refresh.delete(id);
    for (const [id, timer] of entry.timers) if (!entry.refresh.has(id)) { clearTimeout(timer); entry.timers.delete(id); }
    const pending = Object.fromEntries(entry.refresh);
    outcomes = Object.fromEntries(Object.entries(outcomes).filter(([id]) => ids.has(id)));
    entry.view = {
      ...entry.view,
      profiles: message.profiles,
      subscribed: entry.subscribed,
      pending,
      outcomes,
      attemptedAt: Object.fromEntries(
        Object.entries(entry.view.attemptedAt).filter(([id]) => ids.has(id)),
      ),
    };
    this.changed();
  }
  refuse(connectionId: string, requestId: string, code: string): void {
    const entry = this.entries.get(connectionId);
    if (!entry || (entry.listId !== requestId && ![...entry.refresh.values()].includes(requestId)))
      return;
    if (code !== 'AUTH_REQUIRED' && entry.listId !== requestId) {
      const profileId = [...entry.refresh].find(([, id]) => id === requestId)?.[0];
      if (!profileId) return;
      entry.refresh.delete(profileId);
      clearTimeout(entry.timers.get(profileId));
      entry.timers.delete(profileId);
      entry.view = { ...entry.view, pending: Object.fromEntries(entry.refresh), outcomes: { ...entry.view.outcomes, [profileId]: 'refused' } };
      this.changed();
      return;
    }
    entry.listId = null;
    entry.subscribed = false;
    this.clearTimers(entry);
    entry.refresh.clear();
    entry.view = {
      ...entry.view,
      profiles: [],
      subscribed: false,
      pending: {},
      outcomes: {},
      supported: false,
      unsupportedMessage: 'Profile usage is unavailable on this connection.',
    };
    this.changed();
  }
}

/** Only the fixed warning kind opens Usage; no profile or action is inferred. */
export function isUsageWarningTap(data: unknown): boolean {
  return (
    typeof data === 'object' && data !== null && 'kind' in data && data.kind === 'usage_warning'
  );
}

/** Route a notification without inferring a session from an informational warning. */
export function routeNotificationTap(
  data: unknown,
  openUsage: () => void,
  selectSession: (sessionId: string) => void,
): void {
  if (isUsageWarningTap(data)) openUsage();
  else if (typeof data === 'object' && data !== null && 'sessionId' in data && typeof data.sessionId === 'string') selectSession(data.sessionId);
}

/** Use the connection's displayed host, never a relay public key or URL path. */
export function usageConnectionLabel(mode: 'direct' | 'relay' | null | undefined, url: string | null | undefined, connectionId: string): string {
  if (mode === 'relay' || connectionId.startsWith('relay:')) return 'Relay machine';
  if (url) {
    try { return new URL(url).hostname; } catch { /* fall back to the connection's host */ }
  }
  return connectionId.replace(/:\d+$/, '') || 'Machine';
}
