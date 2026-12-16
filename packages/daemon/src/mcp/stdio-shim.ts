/**
 * `remi --internal-mcp-stdio --socket <path> --credential <path>` (M1): the thin MCP server an
 * enrolled parent's harness starts over stdio. It exposes exactly five tools (`spawn_agent`,
 * `send_message`, `read_messages`, `wait_agent`, `close_agent`) and forwards each call to the
 * hub's private socket, proving the parent's credential with an HMAC over the hub's nonce.
 *
 * The credential's value is read from its `0600` file (never from argv or the environment) and
 * stays in this process's memory: no tool result, log line or error carries it. Frames are JSON
 * lines of at most 128 KiB; chat text is limited to 16 KiB by the hub.
 */

import { type Frame, LineDecoder, encodeFrame } from './frames.ts';
import { type HubConnection, connectHub } from './hub-client.ts';
import { type Credential, parseCredentialFile, readPrivateFile } from './runtime-dir.ts';

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const TOOL_TIMEOUT_MS = 90_000;

const agentId = {
  type: 'string',
  description: 'The worker handle spawn_agent returned.',
} as const;
const cursor = {
  type: 'string',
  description: 'The cursor from the previous read; omit to read from the oldest kept entry.',
} as const;

export const TOOLS = [
  {
    name: 'spawn_agent',
    description:
      'Start an interactive worker session (Claude, Codex, or Antigravity over ACP where this host qualified it) in a fresh git worktree of your repository. It runs with approval required for commands and edits, and appears as an ordinary session the human can watch and take over. Optionally give it a first task.',
    inputSchema: {
      type: 'object',
      properties: {
        harness: {
          type: 'string',
          enum: ['claude', 'codex', 'agy'],
          description:
            'Default claude. agy needs [agy] hub_backend = "acp" and a qualified host; otherwise it is refused unavailable.',
        },
        task: {
          type: 'string',
          description: 'One line of plain text, sent once the worker is ready.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'send_message',
    description:
      'Send one line of plain text to a worker. Result is accepted, refused (busy, prompt_up, human_active, unavailable) or uncertain; never resend an uncertain message.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: agentId,
        message: { type: 'string' },
        request_id: {
          type: 'string',
          description: 'Optional id; repeating it never sends the message twice.',
        },
      },
      required: ['agent_id', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_messages',
    description:
      "Read a worker's messages: inputs it accepted, how its turns ended (with its final reply), and status changes.",
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: agentId,
        cursor,
        limit: { type: 'integer', minimum: 1, maximum: 64 },
      },
      required: ['agent_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'wait_agent',
    description:
      'Wait up to 30 seconds for a worker to have something new after a cursor, or to end.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: agentId,
        cursor,
        timeout_seconds: { type: 'number', minimum: 0, maximum: 30 },
      },
      required: ['agent_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'close_agent',
    description:
      'Stop delegating to a worker. Its session keeps running for the human; you can no longer message it.',
    inputSchema: {
      type: 'object',
      properties: { agent_id: agentId },
      required: ['agent_id'],
      additionalProperties: false,
    },
  },
] as const;

const TOOL_NAMES: ReadonlySet<string> = new Set(TOOLS.map((t) => t.name));

export interface ShimOptions {
  readonly socketPath: string;
  readonly credentialPath: string;
  readonly version: string;
}

/** Parse `--socket <path> --credential <path>`; null when anything else is given. */
export function parseShimArgs(
  argv: readonly string[],
): { socketPath: string; credentialPath: string } | null {
  let socketPath: string | undefined;
  let credentialPath: string | undefined;
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined || !value.startsWith('/')) return null;
    if (flag === '--socket' && socketPath === undefined) socketPath = value;
    else if (flag === '--credential' && credentialPath === undefined) credentialPath = value;
    else return null;
  }
  return socketPath && credentialPath ? { socketPath, credentialPath } : null;
}

export class McpShim {
  private connection: HubConnection | null = null;
  private connecting: Promise<HubConnection> | null = null;
  private credential: Credential | null = null;

  constructor(
    private readonly options: ShimOptions,
    private readonly write: (line: string) => void,
  ) {}

  private loadCredential(): Credential {
    if (this.credential) return this.credential;
    const parsed = parseCredentialFile(readPrivateFile(this.options.credentialPath));
    if (!parsed) throw new Error('the delegation credential is not valid');
    this.credential = parsed;
    return parsed;
  }

  private hub(): Promise<HubConnection> {
    if (this.connection && !this.connection.closed) return Promise.resolve(this.connection);
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      try {
        const credential = this.loadCredential();
        const connection = await connectHub(
          this.options.socketPath,
          'shim',
          credential.secret,
          credential.id,
        );
        this.connection = connection;
        return connection;
      } finally {
        this.connecting = null;
      }
    })();
    return this.connecting;
  }

  private respond(id: unknown, result: unknown): void {
    const line = encodeFrame({ jsonrpc: '2.0', id: id as never, result: result as never });
    if (line !== null) this.write(line);
    else this.error(id, -32603, 'the result is too large');
  }

  private error(id: unknown, code: number, message: string): void {
    const line = encodeFrame({ jsonrpc: '2.0', id: id as never, error: { code, message } });
    if (line !== null) this.write(line);
  }

  async handle(frame: Frame): Promise<void> {
    const id = frame['id'];
    const method = frame['method'];
    const isRequest = id !== undefined && id !== null;
    if (frame['jsonrpc'] !== '2.0' || typeof method !== 'string') {
      if (isRequest) this.error(id, -32600, 'invalid request');
      return;
    }
    if (!isRequest) return; // notifications (initialized, cancelled) need no answer
    switch (method) {
      case 'initialize': {
        // Claim the credential as soon as the harness starts this server, so no later process
        // holding the same file can claim it first; a failure here is retried on the first call.
        void this.hub().catch(() => undefined);
        const params = frame['params'] as Record<string, unknown> | undefined;
        const asked = params?.['protocolVersion'];
        this.respond(id, {
          protocolVersion:
            typeof asked === 'string' && SUPPORTED_PROTOCOLS.includes(asked)
              ? asked
              : SUPPORTED_PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'remi', version: this.options.version },
          instructions:
            'Remi interactive workers: spawn_agent, then send_message/read_messages/wait_agent, and close_agent when done. Workers cannot answer permission prompts; the human answers them.',
        });
        return;
      }
      case 'ping':
        this.respond(id, {});
        return;
      case 'tools/list':
        this.respond(id, { tools: TOOLS });
        return;
      case 'tools/call': {
        const params = frame['params'] as Record<string, unknown> | undefined;
        const name = params?.['name'];
        const args = params?.['arguments'] ?? {};
        if (typeof name !== 'string' || !TOOL_NAMES.has(name)) {
          this.error(id, -32602, 'unknown tool');
          return;
        }
        if (!args || typeof args !== 'object' || Array.isArray(args)) {
          this.error(id, -32602, 'arguments must be an object');
          return;
        }
        let text: string;
        let isError = false;
        try {
          const hub = await this.hub();
          const reply = await hub.request(name, args as Record<string, unknown>, TOOL_TIMEOUT_MS);
          if (reply.ok) {
            text = JSON.stringify(reply.result);
          } else {
            isError = true;
            text = reply.error;
          }
        } catch (error) {
          isError = true;
          text = error instanceof Error ? error.message : 'the hub is not reachable';
        }
        this.respond(id, { content: [{ type: 'text', text }], isError });
        return;
      }
      default:
        this.error(id, -32601, 'method not found');
    }
  }

  close(): void {
    this.connection?.close();
  }
}

/** Run the shim on this process's stdio. Resolves with the exit code. */
export async function runMcpShim(argv: readonly string[], version: string): Promise<number> {
  const parsed = parseShimArgs(argv);
  if (!parsed) {
    process.stderr.write('remi: --internal-mcp-stdio needs --socket <path> --credential <path>\n');
    return 2;
  }
  const shim = new McpShim({ ...parsed, version }, (line) => {
    process.stdout.write(line);
  });
  const decoder = new LineDecoder();
  const pending = new Set<Promise<void>>();
  for await (const chunk of process.stdin) {
    const frames = decoder.push(chunk as Uint8Array);
    if (frames === 'overflow' || frames === 'malformed') {
      process.stderr.write('remi: the MCP client sent a malformed or oversized frame\n');
      shim.close();
      return 1;
    }
    for (const frame of frames) {
      const work = shim.handle(frame).catch(() => undefined);
      pending.add(work);
      void work.finally(() => pending.delete(work));
    }
  }
  await Promise.allSettled([...pending]);
  shim.close();
  return 0;
}
