import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { ComposerClearOutcome } from '@remi/shared';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ClearDraftNotice } from '../../src/components/chat/InputArea';

type State = ComponentProps<typeof ClearDraftNotice>['state'];
function render(state: State): string {
  return renderToStaticMarkup(createElement(ClearDraftNotice, {
    state,
    onOffer: () => {},
    onConfirm: () => {},
    onKeep: () => {},
    onClose: () => {},
  }));
}

test('offers clear, confirms the loss, and hides actions while waiting', () => {
  expect(render({ phase: 'offer' })).toContain('>Clear it...</button>');
  const confirm = render({ phase: 'confirm' });
  expect(confirm).toContain('Text typed at the computer will be lost.');
  expect(confirm).toContain('>Clear</button>');
  expect(confirm).toContain('>Keep</button>');
  expect(confirm.match(/type="button"/g)).toHaveLength(2);
  expect(render({ phase: 'waiting' })).not.toContain('<button');
});

test('a successful clear dismisses the notice', () => {
  expect(render({ phase: 'finished', outcome: { outcome: 'cleared' } })).toBe('');
});

const outcomes = [
  ['busy', true],
  ['prompt_up', true],
  ['too_soon', true],
  ['not_needed', false],
  ['unsupported', false],
  ['unavailable', false],
  ['uncertain', true],
] as const;
for (const [code, retry] of outcomes) {
  test(`${code} keeps its sentence and the available actions`, () => {
    const outcome: ComposerClearOutcome = code === 'uncertain'
      ? { outcome: 'uncertain' } : { outcome: 'refused', code };
    const html = render({ phase: 'finished', outcome });
    expect(html).toContain('role="status"');
    expect(html).toContain('>Close</button>');
    expect(html.includes('>Clear it...</button>')).toBe(retry);
  });
}

test('switching attachments unmounts the textbox that a clear can refocus', () => {
  const chat = readFileSync(new URL('../../src/components/chat/ChatView.tsx', import.meta.url), 'utf8');
  expect(chat).toMatch(/<InputArea\s+key=\{JSON\.stringify\(\[session\.connectionId, session\.id\]\)\}/u);
});
