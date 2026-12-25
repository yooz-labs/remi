import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ProfileUsageResponseMessage, ProfileUsageRow } from '@remi/shared/protocol.ts';
import goldenUsageResponse from '../../../shared/tests/fixtures/protocol/profile_usage_response.json';
import { UsageSection } from '../../src/components/settings/UsageSection';
import type { UsageMachine } from '../../src/lib/profile-usage';

const now = 1_800_000_000_000;
const nowSeconds = Math.floor(now / 1000);
const row: ProfileUsageRow = {
  id: 'work',
  label: 'Work',
  billing: 'subscription',
  refreshSource: 'codex',
  thresholds: { warn: 90, offer: 95 },
  windows: [
    {
      id: 'codex:primary',
      source: 'codex',
      usedPercent: 91.9,
      observedAt: now - 60000,
      resetsAt: nowSeconds + 3600,
      lengthMinutes: 300,
    },
  ],
};
const machine: UsageMachine = {
  connectionId: 'one',
  identity: 'one',
  label: 'Studio',
  hub: true,
  connected: true,
  subscribed: true,
  supported: true,
  profiles: [row],
  pending: {},
  outcomes: {},
  attemptedAt: {},
};
const render = (machines: UsageMachine[]) =>
  renderToStaticMarkup(<UsageSection machines={machines} onRefresh={() => {}} now={now} />);
test('machines stay separate and numbers have source, age, reset and thresholds', () => {
  const html = render([
    machine,
    { ...machine, identity: 'two', connectionId: 'two', label: 'Laptop' },
  ]);
  expect(html.match(/<h5>Work<\/h5>/g)).toHaveLength(2);
  for (const text of [
    'Studio',
    'Laptop',
    '91% of the 5-hour limit used',
    'Reported by Codex',
    '1 min ago',
    `Resets ${new Date((nowSeconds + 3600) * 1000).toLocaleString()} (in 1 hr)`,
    'Warning at 90%, offer at 95%',
    'per machine',
  ])
    expect(html).toContain(text);
  expect(html).not.toContain('no reading since');
  expect(html).toContain('break-words');
});
test('expired, unknown, unreported, billed, blocked, account changed and escaped buckets', () => {
  const expired = {
    ...row,
    ordinaryUsageAllowed: false,
    accountChangedAt: now - 1000,
    windows: [{ ...row.windows[0]!, resetsAt: nowSeconds - 1 }],
    buckets: [{ id: '<unsafe>', windows: [] }],
  };
  const html = render([
    {
      ...machine,
      profiles: [
        expired,
        { ...row, id: 'key', label: 'Key', billing: 'api_key', windows: [], refreshSource: null },
        {
          ...row,
          id: 'unknown',
          label: 'Unknown',
          billing: 'unknown',
          windows: [],
          refreshSource: null,
        },
        {
          ...row,
          id: 'unreported',
          label: 'Unreported',
          billing: 'unreported',
          windows: [],
          refreshSource: null,
        },
      ],
    },
  ]);
  for (const text of [
    `Reset at ${new Date((nowSeconds - 1) * 1000).toLocaleString()}; no reading since`,
    'Blocked by Codex',
    'account under this profile changed',
    '&lt;unsafe&gt;',
    'Billed per request',
    'Usage unknown',
    'Usage is not reported',
  ])
    expect(html).toContain(text);
  expect(html).not.toContain('91% of the 5-hour limit used');
  expect(html).not.toContain('0% of the 5-hour limit used');
  expect(html).not.toContain('<unsafe>');
});
test('refresh outcomes, pending and offline are text', () => {
  const messages = {
    refreshed: 'Refreshed',
    reread: 'Showing Claude Code&#x27;s latest report',
    too_soon: 'Refresh already requested',
    no_live_session: 'No running Codex session',
    not_applicable: 'There is nothing to refresh',
    timeout: 'Codex did not answer in time',
    error: 'Could not refresh',
  };
  for (const [outcome, text] of Object.entries(messages))
    expect(render([{ ...machine, outcomes: { work: outcome } }])).toContain(text);
  expect(render([{ ...machine, pending: { work: 'request' } }])).toContain('Refreshing');
  expect(render([{ ...machine, connected: false }])).toContain('Offline');
});

test('cooldown, retained reading ages, and null permission are explicit', () => {
  const cooldown = render([{ ...machine, attemptedAt: { work: now - 10000 }, outcomes: { work: 'too_soon' }, profiles: [{ ...row, refreshedAt: now - 12000, ordinaryUsageAllowed: null }] }]);
  expect(cooldown).toMatch(/<button[^>]*disabled=""/);
  expect(cooldown).toContain('Refresh available after 30 seconds.');
  expect(cooldown).toContain('Refreshed 12 s ago; try again later');
  expect(cooldown).toContain('Codex usage permission unknown');
  for (const outcome of ['no_live_session', 'timeout', 'error']) {
    expect(render([{ ...machine, outcomes: { work: outcome } }])).toContain('the numbers are from 1 min ago');
  }
  expect(render([{ ...machine, outcomes: { work: 'unexpected' } }])).toContain('Could not refresh');
});

test('Settings keeps the weekly and unspecified labels', () => {
  const [window] = row.windows;
  if (!window) throw Error('Expected a usage reading');
  const html = render([{ ...machine, profiles: [{ ...row, windows: [
    { ...window, lengthMinutes: 10080, resetsAt: nowSeconds - 60 },
    { ...window, id: 'weekly-unknown', lengthMinutes: 10080, usedPercent: undefined },
    { ...window, id: 'unknown-length', lengthMinutes: undefined },
  ] }] }]);
  expect(html).toContain('Weekly: Reset at');
  expect(html).toContain('Weekly limit: Usage unknown');
  expect(html).toContain('Usage window: 91% used');
});

test('golden fixture Unix-seconds resetsAt renders future countdown and expires at reset time', () => {
  const fixture = goldenUsageResponse as unknown as ProfileUsageResponseMessage;
  const resetsAtSeconds = fixture.profiles[0]!.windows[0]!.resetsAt!;
  const observedAtMs = fixture.profiles[0]!.windows[0]!.observedAt;
  const fixtureMachine: UsageMachine = {
    ...machine,
    profiles: fixture.profiles,
  };
  const activeHtml = renderToStaticMarkup(
    <UsageSection machines={[fixtureMachine]} onRefresh={() => {}} now={observedAtMs} />,
  );
  expect(activeHtml).toContain('90% of the 5-hour limit used');
  expect(activeHtml).toContain(
    `Resets ${new Date(resetsAtSeconds * 1000).toLocaleString()} (in 3 hr)`,
  );
  expect(activeHtml).not.toContain('no reading since');

  const expiredHtml = renderToStaticMarkup(
    <UsageSection machines={[fixtureMachine]} onRefresh={() => {}} now={resetsAtSeconds * 1000} />,
  );
  expect(expiredHtml).toContain(
    `Reset at ${new Date(resetsAtSeconds * 1000).toLocaleString()}; no reading since`,
  );
  expect(expiredHtml).not.toContain('90% of the 5-hour limit used');
});
