import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { HARNESS_IDS } from '@remi/shared';
import ts from 'typescript';
import { parseArgs } from '../../src/cli/arg-parser.ts';
import {
  isSessionLaunch,
  launchSelectionRefusal,
  resolveLaunchHarness,
} from '../../src/cli/launch-harness.ts';
import { HARNESS_LAUNCH, type HarnessLaunchRow } from '../../src/harness/registry.ts';

const SRC = join(import.meta.dir, '../../src');
const ids: ReadonlySet<string> = new Set(HARNESS_IDS);
const comparisons = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);

// These files implement features with their own harness-specific contracts.
const featureFiles: Readonly<Record<string, readonly string[]>> = {
  'Profile configuration, sign-in, and usage accounting': [
    'profiles/profile-config.ts',
    'profiles/settings-view.ts',
    'profiles/usage-refresh-mailbox.ts',
    'profiles/usage-key.ts',
    'profiles/session-usage.ts',
    'profiles/usage-store.ts',
    'profiles/cmd-profile.ts',
    'profiles/usage-refresh.ts',
    'profiles/session-owner.ts',
    'profiles/check-scheduler.ts',
    'profiles/guides.ts',
    'profiles/login-check.ts',
    'notifications/profile-usage-warning.ts',
    'notifications/usage-warning.ts',
    'cli/handlers/session-profiles-events.ts',
    'cli/resume-profile-of.ts',
  ],
  'Delegated-worker protocols and posture': [
    'mcp/stdio-shim.ts',
    'mcp/delegated-session.ts',
    'mcp/subagent-hub.ts',
    'session/delegation-posture.ts',
    'cli/delegation-runtime.ts',
  ],
  'Browser links, file download, and terminal view': [
    'terminal/view-service.ts',
    'tunnel/browser-link-session-host.ts',
    'tunnel/browser-link-producer.ts',
    'tunnel/browser-link-service.ts',
    'tunnel/file-download-session-host.ts',
    'tunnel/file-download-service.ts',
  ],
  'Legacy Claude storage and relay identity compatibility': [
    'remote/hub-relay.ts',
    'remote/child-proxy.ts',
    'session/session-registry-file.ts',
    'session/session-store.ts',
    'session/session-binding-store.ts',
  ],
  'Codex ownership and Claude transcript-only entries': [
    'cli/handlers/structured-chat-events.ts',
    'cli/handlers/session-list-entries.ts',
    'cli/session-runtime.ts',
  ],
};

// Keep exemptions in mixed-purpose files to the existing expressions. In particular,
// launch-harness.ts and config/config.ts have no exemptions.
const allowedExpressions: Readonly<Record<string, readonly string[]>> = {
  // Adapter-specific held-conversation lookup.
  'cli.ts': ["s.harness === 'agy'"],
  // The legacy --agy flag still conflicts with other explicit choices.
  'cli/arg-parser.ts': ["harness !== 'agy'", "nextArg !== 'agy'"],
  // Profile sign-in, resume ownership and usage accounting.
  'cli/profile-runtime.ts': [
    "harnessId === 'claude'",
    "harnessId !== 'claude'",
    "harnessId === 'agy'",
    "harnessId !== 'codex'",
    "harness !== 'codex'",
    "harness !== 'claude'",
    "harness === 'codex'",
    "kind === 'codex'",
    "kind === 'claude'",
    "kind !== 'codex'",
    "kind !== 'claude'",
    "'claude' | 'codex'",
  ],
  // Existing browser links, image staging, composer capabilities, and Codex ownership.
  'cli/session-launcher.ts': ["harnessId === 'claude'", "current.identity.harness === 'codex'"],
  'cli/session-endpoints.ts': [
    "harnessId !== 'claude'",
    "harnessId === 'claude'",
    "harnessId === 'codex'",
  ],
  // Adapter-specific hook, terminal, delegation, and secure-push lifecycle.
  'cli/hub-runtime.ts': [
    "harnessId === 'agy'",
    "harnessId === 'claude'",
    "harnessId === 'codex'",
    "harnessId !== 'codex'",
  ],
  'cli/wrapper-runtime.ts': ["harnessId === 'claude'", "harnessId === 'agy'"],
  // This legacy wire request can attach only a Claude transcript.
  'cli/handlers/resume-session-events.ts': ["harnessId !== 'claude'"],
};

const allowedFeatureFiles = new Set(Object.values(featureFiles).flat());

function harnessLiteral(node: ts.Node): string | undefined {
  if (ts.isLiteralTypeNode(node)) return harnessLiteral(node.literal);
  if (ts.isParenthesizedExpression(node)) return harnessLiteral(node.expression);
  return ts.isStringLiteralLike(node) && ids.has(node.text) ? node.text : undefined;
}

function closedHarnessLists(file: string, source: string): string[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const violations: string[] = [];
  function visit(node: ts.Node): void {
    const matches =
      ts.isBinaryExpression(node) && comparisons.has(node.operatorToken.kind)
        ? [harnessLiteral(node.left), harnessLiteral(node.right)].some(Boolean)
        : ts.isCaseClause(node)
          ? harnessLiteral(node.expression) !== undefined
          : ts.isUnionTypeNode(node)
            ? node.types.filter(harnessLiteral).length >= 2
            : ts.isArrayLiteralExpression(node) && node.elements.filter(harnessLiteral).length >= 2;
    if (matches) {
      const expression = node.getText(parsed).replaceAll(/\s+/g, ' ');
      if (!allowedExpressions[file]?.includes(expression)) {
        const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1;
        violations.push(`${file}:${line}: ${expression}`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return violations;
}

test('launch readers take their aliases and refusals from the table', () => {
  const fixture = {
    id: 'test-harness',
    subcommand: 'test-alias',
    command: 'test-executable',
    label: 'Test harness',
    configurableDefault: true,
    resume: {
      hostRefusal: 'Test host refusal',
      daemonForm: 'remi test-alias --daemon -- resume',
      wrapperRefusal: 'Test wrapper refusal',
      appRefusal: 'Test app refusal',
      argument: 'resume',
    },
  } satisfies HarnessLaunchRow;
  const table = [...HARNESS_LAUNCH, fixture];
  const args = parseArgs(['test-alias', 'stop', '--resume', 'some-id'], table);
  expect(args.error).toBeUndefined();
  expect(args.subcommand).toBe('test-alias');
  expect(args.passthroughArgs).toEqual(['stop']);
  expect(isSessionLaunch(args, table)).toBe(true);
  expect(resolveLaunchHarness(args, 'claude', table)).toEqual({
    harnessId: fixture.id,
    remoteHarness: fixture.id,
  });
  const implicit = parseArgs([]);
  expect(resolveLaunchHarness(implicit, fixture.id, table)).toEqual({
    harnessId: fixture.id,
    remoteHarness: fixture.id,
  });
  const mode = {
    resumeWithHost: false,
    resumeWithDaemon: false,
    serve: false,
    resume: true,
    configuredProfiles: true,
  };
  expect(launchSelectionRefusal(args, fixture.id, mode, table)).toBe(fixture.resume.wrapperRefusal);
  expect(launchSelectionRefusal(args, fixture.id, { ...mode, resumeWithHost: true }, table)).toBe(
    fixture.resume.hostRefusal,
  );
  expect(
    launchSelectionRefusal(args, fixture.id, { ...mode, resumeWithDaemon: true }, table),
  ).toEndWith(fixture.resume.daemonForm);
  expect(launchSelectionRefusal(args, fixture.id, mode)).toBe(
    'This build has no test-harness adapter.',
  );
});

test('neutral daemon code does not hardcode harness selection', () => {
  const violations = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter(
      (file) =>
        file.endsWith('.ts') && !file.startsWith('harness/') && !allowedFeatureFiles.has(file),
    )
    .flatMap((file) => {
      const source = readFileSync(join(SRC, file), 'utf8');
      return HARNESS_IDS.some((id) => source.includes(id)) ? closedHarnessLists(file, source) : [];
    });
  expect(violations).toEqual([]);
}, 30_000);

test('the guard detects a closed list restored to launch-harness.ts', () => {
  const source = 'if (args.subcommand === "codex" || args.subcommand === "agy") return true;';
  expect(closedHarnessLists('cli/launch-harness.ts', source)).toHaveLength(2);
  expect(closedHarnessLists('entry.ts', 'switch (id) { case "codex": break; }')).toHaveLength(1);
  expect(closedHarnessLists('entry.ts', 'type Id = "claude" | "agy";')).toHaveLength(1);
  expect(closedHarnessLists('entry.ts', 'const ids = ["claude", "codex"];')).toHaveLength(1);
});
