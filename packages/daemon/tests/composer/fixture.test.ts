import { expect, test } from 'bun:test';
import * as path from 'node:path';
import { Fixtures, until } from './fixture.ts';

const running = (text: string) =>
  Bun.spawnSync(['/bin/ps', '-axww', '-o', 'command='])
    .stdout.toString()
    .split('\n')
    .filter((command) => command.includes(text));

test('nothing of a closed fixture keeps running', async () => {
  const fixtures = new Fixtures();
  let root = '';
  try {
    const { pty } = (await fixtures.launch('claude')).session;
    await fixtures.launch('agy');
    root = path.dirname(path.dirname(process.env['INERT_DIR'] as string));
    await until(() => running(`cat ${root}/`).length === 2, 'both programs to wait for text');
    // One program ends by itself, the other one is still there at the close.
    pty.signal('SIGKILL');
    await until(() => !pty.isRunning, 'the first program to end');
  } finally {
    await fixtures.close();
  }
  await until(() => running(root).length === 0, 'everything to end');
  expect(root).not.toBe('');
});
