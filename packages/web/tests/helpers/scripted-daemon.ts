/**
 * A session daemon that says what a test asks for: its `hello_ack`, and the result of each composer
 * request. For version mixes and for outcomes that the composer fixture cannot be brought to. The
 * listener, the authentication and the codecs are the daemon's own, and every frame is recorded.
 */
import { join } from 'node:path';
import {
  type ComposerSubmitOutcome,
  type HelloAckMessage,
  type HarnessId,
  type ProtocolMessage,
  type UUID,
  type UnlockedIdentity,
  createHelloAck,
  createIdentity,
  createSessionListResponse,
  generateId,
  now,
  unlockIdentity,
} from '@remi/shared';
import { WebSocketAdapter } from '../../../daemon/src/adapters/websocket-adapter.ts';
import { Authenticator } from '../../../daemon/src/auth/authenticator.ts';
import { loadOrCreateCapabilityToken } from '../../../daemon/src/auth/capability-token.ts';
import { IdentityStore } from '../../../daemon/src/auth/identity-store.ts';
import { composerResult } from '../../../daemon/src/harness/submission-sequence.ts';
import { SessionRegistryFile } from '../../../daemon/src/session/session-registry-file.ts';

/** What v0.9.7 lists for an attached session on a signed direct socket. */
export const V097_CAPABILITIES = [
  'workspaces',
  'session_profiles',
  'profile_usage',
  'subagent_board',
  'image_staging',
  'image_insertion',
  'structured_chat',
];
export const COMPOSER_CAPABILITIES = [...V097_CAPABILITIES, 'unified_composer'];

export interface ScriptedDaemonOptions {
  /** An empty private folder for its keys, or the fixture's, to stand behind the fixture's hub. */
  readonly state: string;
  readonly harness: HarnessId;
  /** Null: no ack after the authentication, until `push`. */
  readonly ack: Partial<HelloAckMessage> | null;
  readonly device?: UnlockedIdentity;
  /** Put it into the live registry of `state`, as a session behind the hub. */
  readonly behindHub?: boolean;
  readonly answer?: () => ComposerSubmitOutcome | null;
}

export async function startScriptedDaemon(options: ScriptedDaemonOptions) {
  const sessionId = generateId();
  const harnessSessionId = generateId();
  const store = new IdentityStore(options.behindHub ? join(options.state, 'child') : options.state);
  if (options.device) await store.addAuthorizedKey(options.device.publicKeyRaw, 'test');
  const connections = new Set<UUID>();
  /** The frames of every family that could carry a message or an image. */
  const received: Array<{ readonly family: string; readonly value: unknown }> = [];
  let last = options.ack;
  const ackOf = (more: Partial<HelloAckMessage>): HelloAckMessage => ({
    ...createHelloAck('fixture', sessionId, {
      attachState: 'attached',
      binding: {
        identity: { harness: options.harness, harnessSessionId },
        transcriptPath: null,
      } as NonNullable<NonNullable<Parameters<typeof createHelloAck>[2]>['binding']>,
    }),
    ...more,
  });
  /** Answers the latest composer request, once more if it was answered already. */
  let reply: (outcome: ComposerSubmitOutcome) => unknown = () => {
    throw new Error('No composer request arrived');
  };
  const note = (family: string, value: unknown) => {
    received.push({ family, value });
  };
  const adapter: WebSocketAdapter = new WebSocketAdapter(
    {
      host: '127.0.0.1',
      port: 0,
      ...(options.device && {
        authenticator: new Authenticator({
          identity: await unlockIdentity(await createIdentity()),
          identityStore: store,
        }),
      }),
      ...(options.behindHub && {
        capabilityToken: loadOrCreateCapabilityToken(join(options.state, 'capability.key')),
      }),
    },
    {
      onConnect: (id) => {
        connections.add(id);
        if (last) adapter.sendRaw(id, ackOf(last));
      },
      onDisconnect: (id) => void connections.delete(id),
      onSessionListRequest: (id, request) =>
        adapter.sendRaw(
          id,
          createSessionListResponse(
            [
              {
                sessionId,
                projectPath: '/fixture',
                lastActivity: now(),
                status: 'active',
                canAttach: true,
                source: 'daemon',
                wsPort: port,
                harness: options.harness,
                harnessSessionId,
              } as Parameters<typeof createSessionListResponse>[0][number],
            ],
            request,
          ),
        ),
      onUserInput: (_id, _session, content) => note('user_input', content),
      onStructuredChat: (_id, request) => note('chat_submit_request', request),
      onImageUpload: (_id, ingress) => note('image_upload', ingress),
      onImageInsert: (_id, ingress) => note('image_insert', ingress),
      onComposerSubmit: (id, request) => {
        note('composer_submit_request', request);
        reply = (outcome) => adapter.sendRaw(id, composerResult(request, outcome));
        const outcome = options.answer?.();
        if (outcome) reply(outcome);
      },
    },
  );
  await adapter.start();
  const { port } = (adapter as unknown as { server: { port: number } }).server;
  const live = new SessionRegistryFile(join(options.state, 'live-sessions'));
  if (options.behindHub)
    live.register({
      sessionId,
      pid: process.pid,
      wsPort: port,
      hookPort: 1,
      projectPath: '/fixture',
      name: 'scripted',
      harness: options.harness,
      startedAt: now(),
    });
  return {
    sessionId,
    harnessSessionId,
    port,
    received,
    families: () => received.map(({ family }) => family),
    reply: (outcome: ComposerSubmitOutcome) => reply(outcome),
    /** Send another `hello_ack`, now and to whoever connects later. */
    push(ack: Partial<HelloAckMessage>) {
      last = ack;
      for (const id of connections) adapter.sendRaw(id, ackOf(ack));
    },
    /** Any other message to whoever is connected. */
    send(message: ProtocolMessage) {
      for (const id of connections) adapter.sendRaw(id, message);
    },
    async stop() {
      if (options.behindHub) live.unregister(sessionId);
      await adapter.stop();
    },
  };
}
