/**
 * The web client never looks at a harness's name to decide how to send (ADR 0053). This parses every
 * source file and finds each place that decides something from a harness id: a comparison, a `case`,
 * a membership test, or a table indexed by a harness. Only the files below may have one.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { HARNESS_IDS } from '@remi/shared';
import ts from 'typescript';

const SRC = resolve(import.meta.dir, '../../src');

/** Every file that may compare a harness id, and why. */
const ALLOWED: Readonly<Record<string, string>> = {
  'lib/legacy-composer.ts': 'v0.9.x daemons take another frame for each harness',
  'lib/session-display.ts': 'display labels, and which sessions show start notices',
  'components/session/NewSessionModal.tsx': 'the harness a new session starts with',
  'components/session/ProfilePicker.tsx': 'profile settings of a new session',
  'components/settings/ProfilesSection.tsx': 'profile settings and their labels',
  'components/settings/UsageSection.tsx': 'usage settings: who reported a number',
  'hooks/useSessionLifecycleActions.ts': 'profile settings of a new session',
  'lib/profile-requests.ts': 'profile settings of a new session',
  'lib/profile-status.ts': 'the Claude status of a profile',
  'lib/file-download.ts': 'which sessions offer files (ADR 0045)',
  'lib/relay-file-download.ts': 'which sessions offer files over the relay (ADR 0045)',
  'lib/browser-links.ts': 'which sessions offer browser links',
  'lib/relay-browser-links.ts': 'which sessions offer browser links over the relay',
};

const IDS: ReadonlySet<string> = new Set(HARNESS_IDS);
const EQUALITY = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);
const MEMBERSHIP = new Set(['includes', 'has', 'indexOf', 'startsWith', 'endsWith', 'match', 'test']);

function namesHarness(node: ts.Node): boolean {
  if (ts.isStringLiteralLike(node)) return IDS.has(node.text);
  // Nothing but names in it. A sentence that mentions one is matched for its own sake.
  if (ts.isRegularExpressionLiteral(node))
    return (node.text.replace(/\/\w*$/, '').match(/\w+/g) ?? ['']).every((word) => IDS.has(word));
  if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node))
    return namesHarness(node.expression);
  if (ts.isArrayLiteralExpression(node)) return node.elements.some(namesHarness);
  if (ts.isNewExpression(node)) return (node.arguments ?? []).some(namesHarness);
  return ts.isIdentifier(node) && node.text === 'DEFAULT_HARNESS';
}

/** `file:line: text` of every decision from a harness id in this source. */
function decisions(name: string, text: string): string[] {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const report = (node: ts.Node) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart());
    found.push(`${name}:${line + 1}: ${node.getText().replace(/\s+/g, ' ').slice(0, 80)}`);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && EQUALITY.has(node.operatorToken.kind)) {
      if (namesHarness(node.left) || namesHarness(node.right)) report(node);
    } else if (ts.isCaseClause(node)) {
      if (namesHarness(node.expression)) report(node);
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { name: method, expression } = node.expression;
      if (MEMBERSHIP.has(method.text) && (node.arguments.some(namesHarness) || namesHarness(expression)))
        report(node);
    } else if (ts.isObjectLiteralExpression(node)) {
      // A table with a harness id as a key, which something will be looked up in.
      const keys = node.properties.map((each) => each.name);
      if (keys.some((key) => key && (ts.isIdentifier(key) || ts.isStringLiteral(key)) && IDS.has(key.text)))
        report(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((name) =>
  /\.tsx?$/.test(name),
);
const found = new Map(
  files.map((name) => {
    const path = relative(SRC, join(SRC, name));
    return [path, decisions(path, readFileSync(join(SRC, name), 'utf8'))];
  }),
);

describe('no decision from a harness name', () => {
  test('outside the listed files', () => {
    expect(files.length).toBeGreaterThan(100);
    const outside = [...found].filter(([name]) => !(name in ALLOWED)).flatMap(([, each]) => each);
    expect(outside).toEqual([]);
  });

  test('and every listed file still has one', () => {
    for (const name of Object.keys(ALLOWED)) expect(found.get(name) ?? [], name).not.toEqual([]);
  });

  test('a comparison added to useChatActions.ts is found, in every form', () => {
    const name = 'hooks/useChatActions.ts';
    const text = readFileSync(join(SRC, name), 'utf8');
    expect(decisions(name, text)).toEqual([]);
    for (const added of [
      `if (activeSession.harness === 'codex') send();`,
      `if ('claude' != session.harness) send();`,
      `if (session.harness === ('opencode' as HarnessId)) send();`,
      `switch (session.harness) { case 'agy': send(); }`,
      `if (['claude', 'codex'].includes(session.harness)) send();`,
      `if (new Set(['agy']).has(session.harness)) send();`,
      `const how = { claude: typed, codex: structured }[session.harness];`,
      'if (/^codex$/.test(session.harness)) send();',
      'if (session.harness === DEFAULT_HARNESS) send();',
    ])
      expect(decisions(name, `${text}\n${added}\n`), added).toHaveLength(1);
  });
});
