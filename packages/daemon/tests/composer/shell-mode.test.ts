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
