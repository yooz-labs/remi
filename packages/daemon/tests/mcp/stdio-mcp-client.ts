/**
 * The parent's MCP side for live scripts: the real remi stdio shim process
 * (`remi --internal-mcp-stdio`), spoken to over stdio with JSON-RPC, as an agent's MCP client
 * would. Shared by the M1 (`interactive-subagents-live.ts`) and A3b (`acp-remi-live.ts`) scripts.
 */

export interface McpToolReply {
  readonly isError: boolean;
  /** The tool's JSON result, parsed; empty when the text is not JSON (an error message). */
  readonly value: Record<string, unknown>;
  readonly text: string;
}

export class Mcp {
  private buffer = '';
  private nextId = 1;
  private readonly waiting = new Map<number, (m: Record<string, unknown>) => void>();
  private readonly proc: ReturnType<typeof Bun.spawn>;
  constructor(command: string, args: string[], env: Record<string, string | undefined>) {
    const proc = Bun.spawn([command, ...args], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
      env,
    });
    this.proc = proc;
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
        this.buffer += decoder.decode(chunk, { stream: true });
        for (let nl = this.buffer.indexOf('\n'); nl >= 0; nl = this.buffer.indexOf('\n')) {
          const message = JSON.parse(this.buffer.slice(0, nl));
          this.buffer = this.buffer.slice(nl + 1);
          this.waiting.get(message.id)?.(message);
        }
      }
    })();
  }
  rpc(method: string, params: unknown): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const stdin = this.proc.stdin as import('bun').FileSink;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 120_000);
      this.waiting.set(id, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      stdin.flush();
    });
  }
  async call(name: string, args: Record<string, unknown>): Promise<McpToolReply> {
    const reply = (await this.rpc('tools/call', { name, arguments: args })) as {
      result?: { isError: boolean; content: Array<{ text: string }> };
    };
    const text = reply.result?.content[0]?.text ?? '';
    let value: Record<string, unknown> = {};
    try {
      value = JSON.parse(text);
    } catch {
      // error text
    }
    return { isError: reply.result?.isError ?? true, value, text };
  }
  kill(): void {
    this.proc.kill();
  }
}
