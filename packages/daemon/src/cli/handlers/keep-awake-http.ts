import type { Level2Controller } from '../../power/level2-controller.ts';
import type { Level2Settings } from '../../power/level2-settings.ts';
import { setLongTimeout } from '../../power/long-timeout.ts';

export const LOCAL_KEEP_AWAKE_PATH = '/local-keep-awake';

type RequestLimits = Pick<Level2Settings, 'endpoint_body_max_bytes' | 'endpoint_read_deadline_ms'>;

async function readRequest(req: Request, limits: RequestLimits): Promise<unknown> {
  if (!req.body) throw new Error('Missing body');
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  let cancelDeadline = () => {};
  const deadline = new Promise<never>((_, reject) => {
    cancelDeadline = setLongTimeout(
      () => reject(new Error('Body deadline elapsed')),
      limits.endpoint_read_deadline_ms,
    );
  });

  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), deadline]);
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > limits.endpoint_body_max_bytes) throw new Error('Body too large');
      chunks.push(chunk.value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } finally {
    cancelDeadline();
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

type Command =
  | { action: 'status' | 'arm' | 'stop' }
  | { action: 'start'; hours?: number }
  | { action: 'extend'; hours: number };

function decode(value: unknown): Command | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
  if (Object.keys(value).some((key) => key !== 'v' && key !== 'action' && key !== 'hours')) return;
  const { v, action, hours } = value as Record<string, unknown>;
  if (v !== 1) return;
  if (action === 'status' || action === 'arm' || action === 'stop') {
    if (hours === undefined) return { action };
    return;
  }
  if (action === 'start' && hours === undefined) return { action };
  if (typeof hours !== 'number' || !Number.isSafeInteger(hours) || hours <= 0) return;
  if (action === 'start' || action === 'extend') return { action, hours };
}

/** Called only after the listener verifies the TCP peer and the local capability. */
export function createKeepAwakeHttp(
  controller: Level2Controller,
  limits: RequestLimits,
  warnings: readonly string[],
  log: (message: string) => void,
) {
  let closing = false;
  return {
    close: () => {
      closing = true;
    },
    handle: async (req: Request): Promise<Response> => {
      const command = await readRequest(req, limits).then(decode, () => undefined);
      if (closing) return Response.json({ v: 1, ok: false, error: 'unavailable' }, { status: 503 });
      if (!command) {
        log('[Awake2] local request invalid');
        return Response.json({ v: 1, ok: false, error: 'invalid' }, { status: 400 });
      }

      const { action } = command;
      const status =
        action === 'status'
          ? controller.status()
          : action === 'start'
            ? await controller.start(command.hours)
            : action === 'extend'
              ? await controller.extend(command.hours)
              : await controller[action]();
      if (closing) return Response.json({ v: 1, ok: false, error: 'unavailable' }, { status: 503 });
      const ok = action === 'status' || status.lastRefusal === null;
      log(`[Awake2] local ${action} ${ok ? 'accepted' : 'refused'}`);
      return Response.json(
        { v: 1, ok, status: { ...status, warnings } },
        {
          headers: { 'Cache-Control': 'no-store' },
        },
      );
    },
  };
}
