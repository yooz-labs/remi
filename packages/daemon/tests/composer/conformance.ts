/** What every harness's input driver must do, run against each real harness by its own test file. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { generateId } from '@remi/shared';
import type { InputAdmission } from '../../src/harness/types.ts';
import {
  Fixtures,
  type HarnessName,
  type Launched,
  open,
  paste,
  refused,
  turn,
  uncertain,
  until,
} from './fixture.ts';

/** What reached the harness: terminal bytes for a managed one, turn requests with their input for Codex. */
export async function written(of: Launched): Promise<string[]> {
  const bytes = await of.settled();
  if (of.server === null) return bytes === '' ? [] : [bytes];
  expect(bytes).toBe('');
  return of.server.received
    .filter(({ frame }) => /^turn\/(start|steer)$/.test(String(frame['method'])))
    .map(({ frame }) => {
      const { input } = frame['params'] as { input: unknown };
      return `${String(frame['method'])} ${JSON.stringify(input)}`;
    });
}

export function conformance(name: HarnessName): void {
  const managed = name !== 'codex';

  describe(`${name}: the common cases`, () => {
    let fixtures: Fixtures;
    let it: Launched;
    beforeEach(async () => {
      fixtures = new Fixtures();
      it = await fixtures.launch(name);
    });
    afterEach(() => fixtures.close());

    test('0. a message sent while the harness is idle is written once', async () => {
      await it.start();
      const sent = it.send('one\ntwo');
      if (managed) {
        await until(() => it.bytes().endsWith('\r'), 'the Enter');
        await it.took('one\ntwo');
      }
      expect(await sent).toMatchObject({ outcome: 'accepted', delivery: 'started' });
      expect(await written(it)).toEqual([
        managed ? `${paste('one\ntwo')}\r` : turn('turn/start', 'one\ntwo'),
      ]);
    });

    test('1a. a prompt that opened before the text', async () => {
      await it.start();
      await it.prompt();
      expect(await it.send('hello')).toEqual(refused('prompt_up'));
      expect(await written(it)).toEqual([]);
    });

    test('1b. a prompt that opens between the text and its Enter', async () => {
      await it.start();
      it.beforeEnter(() => it.prompt());
      if (managed) {
        expect(await it.send('hello')).toEqual(uncertain('partial_input'));
        expect(await written(it)).toEqual([paste('hello')]);
        expect(it.pty.input.state).toBe('draft');
      } else {
        expect(await it.send('hello')).toEqual(refused('prompt_up'));
        expect(await written(it)).toEqual([]);
      }
    });

    if (managed) {
      test('2. a local draft', async () => {
        await it.start();
        await it.type('my own words');
        expect(await it.send('hello')).toEqual(refused('tui_busy'));
        expect(await written(it)).toEqual(['my own words']);
      });

      test('3. paste mode off', async () => {
        await it.start();
        await it.print('\x1b[?2004l');
        expect(await it.send('hello')).toEqual(refused('unavailable'));
        expect(await written(it)).toEqual([]);
      });

      test('10. paste mode alone is no start signal', async () => {
        expect(it.pty.modes.bracketedPaste).toBe(true);
        expect(await it.send('hello')).toEqual(refused('starting'));
        expect(await written(it)).toEqual([]);
      });

      test('10. text that starts with ! would run as a shell command', async () => {
        await it.start();
        for (const text of ['!ls', ' !ls', '\n\t!ls', '\u200b!ls']) {
          expect(await it.send(text)).toEqual(refused('shell_text'));
        }
        expect(await written(it)).toEqual([]);
      });

      test('blank text and control characters are malformed, never a bare Enter', async () => {
        await it.start();
        for (const text of ['', ' \n', 'a\x1b[201~b', 'a\x03']) {
          expect(await it.send(text)).toEqual(refused('malformed'));
        }
        expect(await written(it)).toEqual([]);
      });
    } else {
      test('10. Codex takes text that starts with ! as text', async () => {
        await it.start();
        for (const text of ['!ls', ' !ls']) {
          expect(await it.send(text)).toMatchObject({ outcome: 'accepted' });
        }
        expect(await written(it)).toEqual([turn('turn/start', '!ls'), turn('turn/start', ' !ls')]);
      });
    }

    test('6. an exception after the write is uncertain, and nothing is written twice', async () => {
      await it.start();
      const failing: InputAdmission = {
        current: () => true,
        commit: (effect) => {
          effect();
          throw new Error('after the write');
        },
      };
      expect(await it.send('first', failing)).toEqual(
        uncertain(managed ? 'partial_input' : 'delivery_unknown'),
      );
      const once = await written(it);
      expect(once).toEqual([managed ? paste('first') : turn('turn/start', 'first')]);
      if (managed) {
        expect(await it.send('second')).toEqual(refused('tui_busy'));
        expect(await written(it)).toEqual(once);
      } else {
        // No text is left in a box, so the next message goes out, and the first one not again.
        expect(await it.send('second')).toMatchObject({ outcome: 'accepted' });
        expect(await written(it)).toEqual([...once, turn('turn/start', 'second')]);
      }
    });

    if (managed) {
      test('6. an exception after the Enter is uncertain too', async () => {
        await it.start();
        let commits = 0;
        const failing: InputAdmission = {
          current: () => true,
          commit: (effect) => {
            effect();
            commits += 1;
            if (commits === 2) throw new Error('after the Enter');
            return true;
          },
        };
        expect(await it.send('first', failing)).toEqual(uncertain('delivery_unknown'));
        expect(await it.send('second')).toEqual(refused('busy'));
        expect(await written(it)).toEqual([`${paste('first')}\r`]);
      });
    }

    for (const again of [false, true]) {
      test(`8. the grant is revoked${again ? ' and given again' : ''} in the gap`, async () => {
        await it.start();
        const grant = await fixtures.grant();
        // The gap's own failure is lost, so what it did is recorded there and asserted here.
        const change = { revoked: false, finished: false };
        it.beforeEnter(async () => {
          change.revoked = grant.revoke();
          if (again) await grant.grantAgain();
          change.finished = true;
        });
        // `current` never authorizes a write. It always holds here, so only `commit` can refuse.
        const commits: boolean[] = [];
        const original: InputAdmission = {
          current: () => true,
          commit: (effect) => {
            const ran = grant.admission.commit(effect);
            commits.push(ran);
            return ran;
          },
        };
        const sent = await it.send('hello', original);
        expect(change).toEqual({ revoked: true, finished: true });
        const before = await written(it);
        if (managed) {
          expect(sent).toEqual(uncertain('partial_input'));
          expect(before).toEqual([paste('hello')]);
          expect(commits[0]).toBe(true);
          expect(commits.slice(1)).not.toContain(true);
          expect(commits.length).toBeGreaterThan(1);
          expect(await it.send('next')).toEqual(refused('tui_busy'));
          await it.type('\x03');
          if (name === 'agy') {
            expect(await it.send('next')).toEqual(refused('tui_busy'));
            await it.type('\x15replacement\r');
            await it.took('replacement');
            await it.ended();
          }
        } else {
          expect(sent).toEqual(refused('unavailable'));
          expect(before).toEqual([]);
          expect(commits).toEqual([false]);
        }

        // The device's present grant decides about a new admission, and never revives the old one.
        expect(await it.send('old', grant.admission)).toEqual(refused('unavailable'));
        const fresh = await it.send('new', grant.admitAgain());
        const cleared = managed
          ? `${paste('hello')}\x03${name === 'agy' ? '\x15replacement\r' : ''}`
          : '';
        if (again) {
          expect(fresh).toMatchObject({ outcome: 'accepted' });
          expect(await written(it)).toEqual([
            managed ? `${cleared}${paste('new')}\r` : turn('turn/start', 'new'),
          ]);
        } else {
          expect(fresh).toEqual(refused('unavailable'));
          expect(await written(it)).toEqual(managed ? [cleared] : []);
        }
      });
    }

    test('8. without a grant nothing is written', async () => {
      await it.start();
      const grant = await fixtures.grant();
      grant.revoke();
      expect(await it.send('hello', grant.admission)).toEqual(refused('unavailable'));
      expect(await written(it)).toEqual([]);
    });

    test('9. a request id that has already settled is refused', async () => {
      await it.start();
      const id = generateId();
      if (managed) await it.type('draft');
      // Any outcome settles an id, a refusal as well.
      await it.send('hello', open(), { id, refuseKnownId: true });
      const before = await written(it);
      if (managed) await it.type('\x03');
      expect(await it.send('hello', open(), { id, refuseKnownId: true })).toEqual(
        refused('conflict'),
      );
      expect(await written(it)).toEqual(managed ? [`${before[0]}\x03`] : before);
      // The option is the caller's: `chat_submit_request` has its own sequence rule.
      expect(await it.send('hello', open(), { id })).not.toEqual(refused('conflict'));
    });

    test('a context from before a change is refused, with nothing written', async () => {
      await it.start();
      const sent = it.composer.send({
        id: generateId(),
        text: 'hello',
        context: {},
        admission: open(),
      });
      expect(await sent).toEqual(refused('binding_changed'));
      expect(await written(it)).toEqual([]);
    });

    test('a program that has exited takes nothing', async () => {
      await it.start();
      const context = it.driver.context() ?? {};
      it.session.dispose();
      it.pty.signal('SIGKILL');
      await until(() => !it.pty.isRunning, 'the exit');
      const sent = it.composer.send({
        id: generateId(),
        text: 'hello',
        context,
        admission: open(),
      });
      expect(await sent).toEqual(refused('unavailable'));
    });

    if (managed) {
      test('a report between the paste and the Enter is of another message', async () => {
        await it.start();
        it.beforeEnter(() => it.took('hello'));
        // The same text, but this message's own Enter is not written yet, and no report follows it.
        expect(await it.send('hello')).toEqual({ outcome: 'accepted', delivery: 'pty_submitted' });
        expect(await written(it)).toEqual([`${paste('hello')}\r`]);
      });

      test('an Enter that could be written only after the retry deadline is not written', async () => {
        await it.start();
        let commits = 0;
        const late: InputAdmission = {
          current: () => true,
          commit: (effect) => {
            commits += 1;
            if (commits === 2) {
              // Denied once. The next try then wakes long after the 250 ms, and would be allowed.
              setTimeout(() => Bun.sleepSync(400), 0);
              return false;
            }
            effect();
            return true;
          },
        };
        expect(await it.send('hello', late)).toEqual(uncertain('partial_input'));
        expect(commits).toBe(2);
        expect(await written(it)).toEqual([paste('hello')]);
      });

      test('a grant lock that is busy for a moment does not lose the Enter', async () => {
        await it.start();
        const grant = await fixtures.grant();
        it.beforeEnter(() => {
          // The lock as another process holds it.
          const lock = `${grant.lockFile}.lock`;
          fs.writeFileSync(lock, String(process.ppid));
          setTimeout(() => fs.rmSync(lock), 60);
        });
        const sent = it.send('hello', grant.admission);
        await until(() => it.bytes().endsWith('\r'), 'the Enter');
        await it.took('hello');
        expect(await sent).toMatchObject({ delivery: 'started' });
        expect(await written(it)).toEqual([`${paste('hello')}\r`]);
      });
    }
  });
}
