/**
 * The web client never looks at a harness's name to decide how to send (ADR 0053). This parses every
 * source file and finds each place that decides something from a harness id: a comparison, a `case`,
 * a membership test, or a table indexed by a harness. It follows the name of a constant to the id, and
 * next to a session's `harness` any fixed text counts, so an id that is not registered is found too.
 * Only the files below may have one.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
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
const DEFAULTS = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken]);
const MEMBERSHIP = new Set(['includes', 'has', 'indexOf', 'startsWith', 'endsWith', 'match', 'test']);

/** What to look through: `(x as HarnessId)`, `x!`. */
function bare(node: ts.Node): ts.Node {
  return ts.isAsExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
    ? bare(node.expression)
    : node;
}

/** One source file, with the compiler's own scopes, so that a name is followed to what it stands for. */
function parse(name: string, text: string) {
  const path = `/${name}`;
  const kind = name.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
  const program = ts.createProgram(
    [path],
    { noLib: true, noResolve: true, jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.Latest },
    {
      getSourceFile: (file) => (file === path ? source : undefined),
      fileExists: (file) => file === path,
      readFile: () => undefined,
      writeFile: () => {},
      getDefaultLibFileName: () => '/none.d.ts',
      getCurrentDirectory: () => '/',
      getCanonicalFileName: (file) => file,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
    },
  );
  const checker = program.getTypeChecker();
  const declared = (node: ts.Identifier) => checker.getSymbolAtLocation(node)?.declarations?.[0];
  return { source, declared };
}
type Parsed = ReturnType<typeof parse>;

/** `file:line: text` of every decision from a harness id in this source. */
function decisions(
  name: string,
  { source, declared }: Parsed,
  /** The names under which another file exports a harness id. */
  exported: ReadonlySet<string>,
): string[] {
  /** The value a name was given, here or in another file. */
  const valueOf = (node: ts.Identifier): ts.Node | 'harness id' | undefined => {
    const from = declared(node);
    if (!from) return undefined;
    if (ts.isImportSpecifier(from))
      return exported.has((from.propertyName ?? from.name).text) ? 'harness id' : undefined;
    return ts.isVariableDeclaration(from) ? from.initializer : undefined;
  };

  const namesHarness = (outer: ts.Node): boolean => {
    const node = bare(outer);
    if (ts.isStringLiteralLike(node)) return IDS.has(node.text);
    // Nothing but names in it. A sentence that mentions one is matched for its own sake.
    if (ts.isRegularExpressionLiteral(node))
      return (node.text.replace(/\/\w*$/, '').match(/\w+/g) ?? ['']).every((word) => IDS.has(word));
    if (ts.isArrayLiteralExpression(node)) return node.elements.some(namesHarness);
    if (ts.isNewExpression(node)) return (node.arguments ?? []).some(namesHarness);
    if (!ts.isIdentifier(node)) return false;
    if (node.text === 'DEFAULT_HARNESS') return true;
    const value = valueOf(node);
    return value === 'harness id' || (value !== undefined && namesHarness(value));
  };

  /** Any fixed text, or a list with one. Next to a harness it is an id, registered or not. */
  const fixedText = (outer: ts.Node): boolean => {
    const node = bare(outer);
    if (ts.isStringLiteralLike(node) || ts.isRegularExpressionLiteral(node)) return true;
    if (ts.isArrayLiteralExpression(node)) return node.elements.some(fixedText);
    if (ts.isNewExpression(node)) return (node.arguments ?? []).some(fixedText);
    const value = ts.isIdentifier(node) ? valueOf(node) : undefined;
    return value === 'harness id' || (value !== undefined && fixedText(value));
  };

  /** The harness of a session, however this file got hold of it. */
  const isHarness = (outer: ts.Node): boolean => {
    const node = bare(outer);
    if (ts.isPropertyAccessExpression(node)) return node.name.text === 'harness';
    if (ts.isElementAccessExpression(node))
      return ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'harness';
    if (ts.isBinaryExpression(node)) return DEFAULTS.has(node.operatorToken.kind) && isHarness(node.left);
    // `session.harness.toLowerCase()`
    if (ts.isCallExpression(node))
      return ts.isPropertyAccessExpression(node.expression) && isHarness(node.expression.expression);
    if (!ts.isIdentifier(node)) return false;
    if (node.text === 'harness') return true;
    const from = declared(node);
    if (!from) return false;
    if (ts.isBindingElement(from))
      return from.propertyName !== undefined && from.propertyName.getText() === 'harness';
    if (!ts.isVariableDeclaration(from) && !ts.isParameter(from)) return false;
    if (/^(readonly )?HarnessId\b/.test(from.type?.getText() ?? '')) return true;
    return from.initializer !== undefined && isHarness(from.initializer);
  };
  const compares = (one: ts.Node, other: ts.Node) =>
    namesHarness(one) || namesHarness(other) ||
    (isHarness(one) && fixedText(other)) || (isHarness(other) && fixedText(one));

  const found: string[] = [];
  const report = (node: ts.Node) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart());
    found.push(`${name}:${line + 1}: ${node.getText().replace(/\s+/g, ' ').slice(0, 80)}`);
  };
  /** A table with a harness id as a key, which something will be looked up in. */
  const isTable = (node: ts.Node) =>
    ts.isObjectLiteralExpression(node) &&
    node.properties.some(
      ({ name: key }) => key && (ts.isIdentifier(key) || ts.isStringLiteral(key)) && IDS.has(key.text),
    );
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && EQUALITY.has(node.operatorToken.kind)) {
      if (compares(node.left, node.right)) report(node);
    } else if (ts.isCaseClause(node)) {
      if (compares(node.parent.parent.expression, node.expression)) report(node);
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { name: method, expression } = node.expression;
      if (MEMBERSHIP.has(method.text) && node.arguments.some((each) => compares(expression, each)))
        report(node);
    } else if (isTable(node)) report(node);
    else if (ts.isElementAccessExpression(node)) {
      if (isHarness(node.argumentExpression) && !isTable(bare(node.expression))) report(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The names under which a file exports a harness id, or a list of them. */
function exportedIds({ source, declared }: Parsed): string[] {
  const isId = (outer: ts.Node | undefined): boolean => {
    const node = outer && bare(outer);
    if (!node) return false;
    if (ts.isStringLiteralLike(node)) return IDS.has(node.text);
    if (ts.isArrayLiteralExpression(node)) return node.elements.some(isId);
    const from = ts.isIdentifier(node) ? declared(node) : undefined;
    return from !== undefined && ts.isVariableDeclaration(from) && isId(from.initializer);
  };
  return source.statements
    .filter(ts.isVariableStatement)
    .filter(({ modifiers }) => modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword))
    .flatMap(({ declarationList }) => [...declarationList.declarations])
    .filter(({ initializer }) => isId(initializer))
    .map(({ name }) => name.getText());
}

const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((name) =>
  /\.tsx?$/.test(name),
);
const parsed = new Map(files.map((name) => [name, parse(name, readFileSync(join(SRC, name), 'utf8'))]));
const exported = new Set([...parsed.values()].flatMap(exportedIds));
const found = new Map([...parsed].map(([name, each]) => [name, decisions(name, each, exported)]));

describe('no decision from a harness name', () => {
  test('outside the listed files', () => {
    expect(files.length).toBeGreaterThan(100);
    const outside = [...found].filter(([name]) => !(name in ALLOWED)).flatMap(([, each]) => each);
    expect(outside).toEqual([]);
  });

  test('and every listed file still has one', () => {
    for (const name of Object.keys(ALLOWED)) expect(found.get(name) ?? [], name).not.toEqual([]);
  });

  describe('added to useChatActions.ts', () => {
    const name = 'hooks/useChatActions.ts';
    const text = readFileSync(join(SRC, name), 'utf8');
    const inside = (added: string, names: ReadonlySet<string> = exported) =>
      decisions(name, parse(name, `${text}\n${added}\n`), names);

    test('there is none now', () => {
      expect(inside('')).toEqual([]);
    });

    test('a comparison is found, in every form', () => {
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
        expect(inside(added), added).toHaveLength(1);
    });

    test('also behind a name for the id', () => {
      for (const added of [
        `const CODEX = 'codex'; if (session.harness === CODEX) send();`,
        `const CODEX = 'codex' as const; const OTHER = CODEX; if (kind === OTHER) send();`,
        `const CODEX = 'codex'; switch (kind) { case CODEX: send(); }`,
        `const TYPED = ['claude', 'agy']; if (TYPED.includes(kind)) send();`,
        `const TYPED = new Set(['claude']); if (TYPED.has(kind)) send();`,
      ])
        expect(inside(added), added).toHaveLength(1);

      const other = parse('lib/ids.ts', `export const CODEX = 'codex'; export const LIMIT = 'x';`);
      const names = new Set(exportedIds(other));
      expect([...names]).toEqual(['CODEX']);
      for (const added of [
        `import { CODEX } from '@/lib/ids'; if (kind === CODEX) send();`,
        `import { CODEX as KIND } from '@/lib/ids'; if (kind === KIND) send();`,
      ])
        expect(inside(added, names), added).toHaveLength(1);
    });

    test('also with an id that is not registered', () => {
      expect(IDS.has('aider')).toBe(false);
      for (const added of [
        `if (session.harness === 'aider') send();`,
        `if ('aider' !== session?.harness) send();`,
        `if ((session.harness ?? 'none') === 'aider') send();`,
        `if (session.harness!.toLowerCase() === 'aider') send();`,
        `const AIDER = 'aider'; if (session.harness === AIDER) send();`,
        `switch (session.harness) { case 'aider': send(); }`,
        `const { harness: kind } = session; switch (kind) { case 'aider': send(); }`,
        `const kind = session['harness']; if (kind === 'aider') send();`,
        `function how(kind: HarnessId) { return kind === 'aider'; }`,
        `if (['aider'].includes(session.harness)) send();`,
        `if (session.harness.startsWith('aid')) send();`,
        'if (/^aid/.test(session.harness)) send();',
        `const how = { aider: typed }[session.harness];`,
      ])
        expect(inside(added), added).toHaveLength(1);
    });

    test('and nothing else is', () => {
      for (const added of [
        `if (session.harness === row.harness) same();`,
        `if (session.harness === undefined) old();`,
        `if (typeof session.harness === 'string') named();`,
        `if (tool === 'aider' || TOOLS.includes('aider')) show();`,
        // The name of an id in one function is another thing in the next.
        `function a() { const kind = 'codex'; } function b(kind: string) { return kind === 'x'; }`,
        `const label = harnessName(session.harness);`,
      ])
        expect(inside(added), added).toEqual([]);
    });
  });
});
