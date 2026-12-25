import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Fixtures, paste, until } from './fixture.ts';

let fixtures: Fixtures;
beforeEach(() => {
  fixtures = new Fixtures();
});
afterEach(() => fixtures.close());

const image = ' @"/private/image" ';
const message = 'look here';

for (const [key, clear] of [
  ['Ctrl-C', '\x03'],
  ['Ctrl-U', '\x15'],
] as const) {
  test.each(['composer', 'typed chat', 'chat after an image reference'] as const)(
    `after ${key}, %s submits a message in the real PTY`,
    async (route) => {
      const it = await fixtures.launch('claude', { shellBox: true });
      await it.start();
      await it.type('!ls');
      await it.type(clear);
      const prefix = `!ls${clear}`;
      expect(it.pty.input.state).toBe('clean');

      let expected: string;
      if (route === 'composer') {
        expect(await it.send(message)).toEqual({ outcome: 'accepted', delivery: 'pty_submitted' });
        expected = paste(message);
      } else if (route === 'typed chat') {
        await it.legacy(message);
        expected = `\x7f${message}`;
      } else {
        expect(await it.pty.insertText(image, () => true)).toBe(true);
        await it.legacy(message);
        expected = `\x7f${image}${message}`;
      }
      expect(it.replies).toEqual([]);

      const submits = join(dirname(it.directory), 'inert', 'submits');
      await until(
        () => existsSync(submits) && readFileSync(submits, 'utf8').endsWith('\n'),
        'the program to classify Enter',
      );
      const line = route === 'chat after an image reference' ? image + message : message;
      expect(readFileSync(submits, 'utf8')).toBe(`${JSON.stringify({ kind: 'message', line })}\n`);
      expect(await it.settled()).toBe(`${prefix}${expected}\r`);
    },
  );
}

test('older chat is refused into a possible shell draft', async () => {
  const it = await fixtures.launch('claude', { shellBox: true });
  await it.start();
  const keys = '\x1b[49:33;2u';
  await it.type(keys);
  await until(() => it.bytes() === keys, 'the local key to reach the PTY');
  await it.legacy(message);
  expect(it.replies).toMatchObject([{ type: 'error', code: 'INPUT_NOT_DELIVERED' }]);
  expect(await it.settled()).toBe(keys);
});

test.each(['throw', 'short write'] as const)(
  'a failed image write preserves shell mode (%s)',
  async (failure) => {
    const it = await fixtures.launch('claude', { shellBox: true });
    await it.start();
    await it.type('!ls\x15');
    await until(() => it.bytes() === '!ls\x15', 'the local draft to reach the PTY');
    const terminal = Reflect.get(Reflect.get(it.pty, 'process'), 'terminal') as {
      write(data: string): number;
    };
    const write = terminal.write;
    terminal.write = () => {
      if (failure === 'short write') return 0;
      throw new Error('Fixture write failure');
    };
    try {
      await expect(it.pty.insertText(image, () => true)).rejects.toThrow();
    } finally {
      terminal.write = write;
    }
    await it.legacy(message);
    expect(it.replies).toMatchObject([{ type: 'error', code: 'INPUT_NOT_DELIVERED' }]);
    expect(await it.settled()).toBe('!ls\x15');
  },
);

test('Stop exits a clean shell box before writing /exit', async () => {
  const it = await fixtures.launch('claude', { shellBox: true });
  await it.start();
  await it.type('!ls\x15');
  it.stop();
  await until(() => it.bytes().endsWith('\r'), 'Stop to write Enter');
  expect(await it.settled()).toBe('!ls\x15\x7f/exit\r');
});

test('agy keeps the shell draft after Ctrl-C and accepts a message after Ctrl-U', async () => {
  const it = await fixtures.launch('agy', { shellBox: true });
  await it.start();
  await it.type('!ls\x03');
  expect(await it.send(message)).toEqual({ outcome: 'refused', code: 'tui_busy' });
  await it.type('\x15');
  expect(await it.send(message)).toEqual({ outcome: 'accepted', delivery: 'pty_submitted' });
  const submits = join(dirname(it.directory), 'inert', 'submits');
  await until(
    () => existsSync(submits) && readFileSync(submits, 'utf8').endsWith('\n'),
    'the message',
  );
  expect(readFileSync(submits, 'utf8')).toBe(
    `${JSON.stringify({ kind: 'message', line: message })}\n`,
  );
  expect(await it.settled()).toBe(`!ls\x03\x15${paste(message)}\r`);
});
