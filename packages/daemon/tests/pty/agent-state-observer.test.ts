import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import {
  AGENT_STATE_QUERY_REPLY,
  AgentStateObserver,
  type AgentStateReport,
} from '../../src/pty/agent-state-observer.ts';

const bytes = (text: string) => new TextEncoder().encode(text);
const BEL = '\x07';
const ST = '\x1b\\';

function read(...chunks: string[]) {
  const reports: AgentStateReport[] = [];
  let queries = 0;
  const observer = new AgentStateObserver({
    onQuery: () => queries++,
    onReport: (report) => reports.push(report),
  });
  for (const chunk of chunks) observer.observe(bytes(chunk));
  return {
    reports,
    queries,
    state: observer.state,
    kind: observer.kind,
    generation: observer.generation,
    hasReported: observer.hasReported,
  };
}

describe('AgentStateObserver', () => {
  test('says that nothing was reported until something is', () => {
    expect(read('text \x1b[?2004h')).toMatchObject({
      state: null,
      kind: null,
      generation: 0,
      hasReported: false,
    });
  });

  test('keeps the last state and kind, and counts every report', () => {
    const seen = read(
      `\x1b]7501;state=working:app=claude-code${BEL}`,
      `\x1b]7501;state=blocked:kind=permission:app=antigravity:title=YQ==:msg=Yg==${ST}`,
    );
    expect(seen).toMatchObject({
      state: 'blocked',
      kind: 'permission',
      generation: 2,
      hasReported: true,
    });
    expect(seen.reports).toEqual([
      { state: 'working', kind: null },
      { state: 'blocked', kind: 'permission' },
    ]);
    // A later report without a kind does not keep the earlier one.
    expect(read(`\x1b]7501;state=blocked:kind=auth${BEL}\x1b]7501;state=idle${BEL}`)).toMatchObject(
      { state: 'idle', kind: null },
    );
  });

  test('a repeated state is a new report', () => {
    expect(read(`\x1b]7501;state=idle${BEL}`.repeat(3)).generation).toBe(3);
  });

  test('an unknown state or kind replaces the known one instead of leaving it', () => {
    expect(read(`\x1b]7501;state=idle${BEL}\x1b]7501;state=paused:kind=lunch${BEL}`)).toMatchObject(
      { state: 'unknown', kind: 'unknown', generation: 2 },
    );
  });

  test('other strings are neither reports nor queries', () => {
    for (const other of [
      `\x1b]0;state=idle${BEL}`,
      `\x1b]75011;state=idle${BEL}`,
      `\x1b]750;state=idle${BEL}`,
      `\x1b]7501${BEL}`,
      `\x1b]7501;app=x${BEL}`,
      `\x1b]7501;state=idle\x18${BEL}`,
      '\x1b]7501;state=idle\x1b[0m',
      AGENT_STATE_QUERY_REPLY,
      `\x1bP7501;state=idle${ST}`,
    ]) {
      expect(read(other)).toMatchObject({ generation: 0, queries: 0 });
    }
  });

  test('recognizes the query with either end', () => {
    expect(read(`\x1b]7501;?${BEL}`)).toMatchObject({ queries: 1, generation: 0 });
    expect(read(`\x1b]7501;?${ST}`)).toMatchObject({ queries: 1, generation: 0 });
  });

  test('a report split at every byte gives the same state, with BEL and with ST', () => {
    for (const end of [BEL, ST]) {
      const stream = `a\x1b]7501;state=blocked:title=c3RhdGU9aWRsZQ==:kind=question:msg=Yg==${end}b\x1b]7501;?${end}`;
      const whole = read(stream);
      expect(whole).toMatchObject({
        state: 'blocked',
        kind: 'question',
        generation: 1,
        queries: 1,
      });
      for (let at = 1; at < stream.length; at++) {
        expect(read(stream.slice(0, at), stream.slice(at))).toEqual(whole);
      }
      expect(read(...stream)).toEqual(whole);
    }
  });

  test('a report longer than 64 KiB is skipped up to its end', () => {
    const long = 'QUJD'.repeat(17 * 1024);
    const seen = read(
      `\x1b]7501;state=working${BEL}`,
      `\x1b]7501;state=idle:msg=${long}${ST}`,
      `\x1b]7501;state=done${BEL}`,
    );
    expect(seen.reports.map((report) => report.state)).toEqual(['working', 'done']);
  });

  describe('conversation text', () => {
    const spies = (['log', 'warn', 'error', 'debug', 'info'] as const).map((name) =>
      spyOn(console, name),
    );
    afterEach(() => {
      for (const spy of spies) spy.mockClear();
    });

    test('title and msg are never kept or logged, at any byte', () => {
      const secret = 'c2VjcmV0IHBsYW4';
      const observer = new AgentStateObserver();
      for (const byte of bytes(`\x1b]7501;state=working:title=${secret}:msg=${secret}${ST}`)) {
        observer.observe(new Uint8Array([byte]));
        expect(Bun.inspect(observer, { depth: 10 })).not.toContain(secret.slice(0, 4));
      }
      expect(observer.state).toBe('working');
      const logged = spies.flatMap((spy) => spy.mock.calls).join('\n');
      expect(logged).not.toContain(secret.slice(0, 4));
    });
  });
});
