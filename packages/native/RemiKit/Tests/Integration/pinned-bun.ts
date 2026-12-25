/** The Bun that hosted checks and releases use. Fixtures ask here, so a new pin cannot leave them behind. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const workflow = resolve(import.meta.dir, '../../../../../.github/workflows/ci.yml');

export function requirePinnedBun(): void {
  const pin = /^ {2}BUN_VERSION: (\S+)$/m.exec(readFileSync(workflow, 'utf8'))?.[1];
  if (!pin || Bun.version !== pin)
    throw new Error(`pinned Bun required: ${pin ?? 'no pin found'}, not ${Bun.version}`);
}
