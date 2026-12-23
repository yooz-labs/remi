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
  uncertain,
  until,
} from './fixture.ts';

/** What reached the harness: terminal bytes for a managed one, turn requests for Codex. */
export async function written(of: Launched): Promise<string[]> {
  const bytes = await of.settled();
  if (of.server === null) return bytes === '' ? [] : [bytes];
  expect(bytes).toBe('');
  return of.server.received
    .filter(({ frame }) => /^turn\/(start|steer)$/.test(String(frame['method'])))
    .map(({ frame }) => String(frame['method']));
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
      expect(await written(it)).toEqual(managed ? [`${paste('one\ntwo')}\r`] : ['turn/start']);
    });

    test('1a. a prompt that opened before the text', async () => {
      await it.start();
      await it.prompt();
      expect(await it.send('hello')).toEqual(refused('prompt_up'));
      expect(await written(it)).toEqual([]);
    });

    test('1b. a prompt that opens between the text and its Enter', async () => {
      await it.start();
      if (managed) {
        it.beforeEnter(() => it.prompt());
        expect(await it.send('hello')).toEqual(uncertain('partial_input'));
        expect(await written(it)).toEqual([paste('hello')]);
        expect(it.pty.input.state).toBe('draft');
      } else {
        // Codex takes text and submit in one request. The gap is the read of the thread before it.
        it.server?.onRequest('thread/read', async () => {
          await it.prompt();
          return {
            thread: {
              id: it.bindings.getIdentity(it.sessionId)?.harnessSessionId,
              ephemeral: false,
              parentThreadId: null,
              status: { type: 'idle' },
            },
          };
        });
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
        expect(await it.send('!ls')).toMatchObject({ outcome: 'accepted' });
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
      expect(once).toEqual(managed ? [paste('first')] : ['turn/start']);
      if (!managed) return;
      expect(await it.send('second')).toEqual(refused('tui_busy'));
      expect(await written(it)).toEqual(once);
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
        const change = async () => {
          expect(grant.revoke()).toBe(true);
          if (again) await grant.grantAgain();
        };
        if (managed) {
          it.beforeEnter(change);
          expect(await it.send('hello', grant.admission)).toEqual(uncertain('partial_input'));
          expect(await written(it)).toEqual([paste('hello')]);
          expect(await it.send('next')).toEqual(refused('tui_busy'));
        } else {
          let reads = 0;
          const admission: InputAdmission = {
            current: () => grant.admission.current(),
            commit: (effect) => {
              reads += 1;
              grant.revoke();
              return grant.admission.commit(effect);
            },
          };
          expect(await it.send('hello', admission)).toEqual(refused('unavailable'));
          expect(reads).toBe(1);
          expect(await written(it)).toEqual([]);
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
      if (managed) await it.type('\x15');
      expect(await it.send('hello', open(), { id, refuseKnownId: true })).toEqual(
        refused('conflict'),
      );
      expect(await written(it)).toEqual(managed ? [`${before[0]}\x15`] : before);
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
