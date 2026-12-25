import { expect, test } from 'bun:test';
import { COMPACT_RESULT_CODES, createCompactResult, createHelloAck } from '@remi/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { SessionActionSheet } from '../../src/components/chat/SessionActionSheet';
import { compactNotice } from '../../src/hooks/useSessionActions';
import { ComposerRoutes } from '../../src/lib/composer-routes';

const binding = { harness: 'codex', harnessSessionId: 'thread' };
test('Direct and Relay actions are independent and require current attached hello', () => {
  for (const mode of ['direct', 'relay'] as const) {
    const routes = new ComposerRoutes(mode);
    routes.hello(createHelloAck('test', 'session'), binding);
    expect(routes.get('session')?.compact).toBeFalsy();
    const attached = (capabilities: string[]) => routes.hello(createHelloAck('test', 'session', {
      attachState: 'attached', capabilities,
    }), binding);
    attached(['session_compaction']);
    expect(!!routes.get('session')?.compact).toBe(mode === 'direct');
    if (mode === 'relay') routes.hello(createHelloAck('test', null, {
      capabilities: ['session_actions_relay'],
    }), binding);
    expect(routes.get('session')).toMatchObject({ compact: true, brief: false });
    attached(['handoff_brief']);
    expect(routes.get('session')).toMatchObject({ compact: false, brief: true });
    routes.bind('session', { ...binding, harnessSessionId: 'replacement' });
    expect(routes.get('session')).toMatchObject({ compact: false, brief: false });
    routes.detach('session');
    expect(routes.get('session')?.actionScope).toBeUndefined();
  }
});

test('compaction outcomes use nine distinct sentences and a safe fallback', () => {
  const notices = COMPACT_RESULT_CODES.map((code) =>
    compactNotice(createCompactResult('request', 'session', 'refused', { code })));
  expect(new Set(notices).size).toBe(9);
  expect(compactNotice(createCompactResult('request', 'session', 'refused')))
    .toBe('The session could not compact.');
  expect(compactNotice(createCompactResult('request', 'session', 'not_confirmed')))
    .toBe('Compaction could not be confirmed.');
  expect(compactNotice(createCompactResult('request', 'session', 'refused', {
    code: 'prompt_up', reason: 'Some /compact text may remain in the terminal; check it before retrying.',
  }))).toContain('Compaction text may remain in the terminal.');
});

test('handoff content renders as text and dismissal removes it', () => {
  const actions = { compact: undefined, compacting: false, brief: undefined, notice: undefined, dismiss: () => {} };
  const markup = renderToStaticMarkup(<SessionActionSheet actions={{
    ...actions, sheet: {
      requestId: 'request', title: 'Handoff brief',
      text: '<script>sentinel</script>', omissions: ['final_answer'],
    },
  }} />);
  expect(markup).toContain('&lt;script&gt;sentinel&lt;/script&gt;');
  expect(markup).toContain('Latest final answer');
  expect(renderToStaticMarkup(<SessionActionSheet actions={{ ...actions, sheet: undefined }} />)).toBe('');
});
