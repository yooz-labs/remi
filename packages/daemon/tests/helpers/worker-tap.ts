/**
 * Every frame at both ends of the relay Worker: what a device's socket and the hub's sockets send to
 * it and get from it, text and binary. The sockets are the real ones and behave as before.
 */
export interface WorkerFrame {
  readonly peer: 'device' | 'hub';
  /** To the Worker, or from it. */
  readonly sent: boolean;
  readonly kind: 'text' | 'binary';
  readonly bytes: Uint8Array;
}

/** Records the sockets that are opened to `origin` from now on, until `stop`. */
export function tapWorker(origin: string) {
  const frames: WorkerFrame[] = [];
  const Native = globalThis.WebSocket;
  class Tapped extends Native {
    private readonly peer: WorkerFrame['peer'] | null;

    constructor(...[url, options]: ConstructorParameters<typeof WebSocket>) {
      super(url, options);
      const target = String(url);
      const own = target.startsWith(`${origin}/`);
      this.peer = !own ? null : target.startsWith(`${origin}/v2/client/`) ? 'device' : 'hub';
      if (own) this.addEventListener('message', ({ data }) => this.record(false, data));
    }

    override send(data: Parameters<WebSocket['send']>[0]): void {
      this.record(true, data);
      super.send(data);
    }

    private record(sent: boolean, data: unknown): void {
      if (this.peer === null) return;
      const text = typeof data === 'string';
      let bytes: Uint8Array;
      if (text) bytes = new TextEncoder().encode(data);
      else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data.slice(0));
      else if (ArrayBuffer.isView(data))
        bytes = Uint8Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      // A frame that is not recorded would make a scan of the others say nothing.
      else throw new Error('A frame that the tap cannot read');
      frames.push({ peer: this.peer, sent, kind: text ? 'text' : 'binary', bytes });
    }
  }
  globalThis.WebSocket = Tapped as typeof WebSocket;
  return {
    frames,
    stop: () => {
      globalThis.WebSocket = Native;
    },
  };
}
