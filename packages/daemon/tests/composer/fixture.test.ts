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
  await fixtures.launch('claude');
  await fixtures.launch('agy');
  const root = path.dirname(path.dirname(process.env['INERT_DIR'] as string));
  await until(() => running(`cat ${root}/`).length === 2, 'both programs to wait for text');
  await fixtures.close();
  await until(() => running(root).length === 0, 'everything to end');
  expect(running(root)).toEqual([]);
});
