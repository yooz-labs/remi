import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type ProfileSettingsClaudeRules,
  type ProfileSettingsCodexRules,
  type ProfileSettingsHarness,
  type ProfileSettingsResponseMessage,
  type ProfileSettingsRulesError,
  type UUID,
  createProfileSettingsResponse,
  escapeUnsafeText,
  replaceLocalPaths,
  serialize,
} from '@remi/shared';
import { parse as parseToml } from 'smol-toml';
import type { Profiles } from './profile-config.ts';
import { isProfileHidden, isProfileSelectable } from './visibility.ts';

const MAX_SETTINGS_RESPONSE_BYTES = 65536;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
  );
}

function sanitizeSettingText(value: string): string {
  return escapeUnsafeText(replaceLocalPaths(value));
}

function readClaudeRules(
  claudeDir: string,
):
  | { readonly ok: true; readonly rules: ProfileSettingsClaudeRules }
  | { readonly ok: false; readonly error: 'missing' | 'invalid' } {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8');
  } catch (error) {
    return {
      ok: false,
      error: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid',
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'invalid' };
  }
  if (!isPlainObject(parsed)) return { ok: false, error: 'invalid' };

  const allow: string[] = [];
  const ask: string[] = [];
  const deny: string[] = [];
  const permissions = parsed['permissions'];
  if (permissions !== undefined) {
    if (!isPlainObject(permissions)) return { ok: false, error: 'invalid' };
    for (const [key, target] of [
      ['allow', allow],
      ['ask', ask],
      ['deny', deny],
    ] as const) {
      const list = permissions[key];
      if (list === undefined) continue;
      if (!Array.isArray(list) || list.some((entry) => typeof entry !== 'string')) {
        return { ok: false, error: 'invalid' };
      }
      for (const entry of list as string[]) {
        target.push(sanitizeSettingText(entry));
      }
    }
  }

  const hookCounts: Record<string, number> = {};
  const hooks = parsed['hooks'];
  if (hooks !== undefined) {
    if (!isPlainObject(hooks)) return { ok: false, error: 'invalid' };
    for (const [event, groups] of Object.entries(hooks)) {
      if (!Array.isArray(groups)) return { ok: false, error: 'invalid' };
      let total = 0;
      for (const group of groups) {
        if (!isPlainObject(group) || !Array.isArray(group['hooks'])) {
          return { ok: false, error: 'invalid' };
        }
        total += group['hooks'].length;
      }
      const safeEvent = escapeUnsafeText(event);
      Object.defineProperty(hookCounts, safeEvent, {
        value: total,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }

  return {
    ok: true,
    rules: { allow, ask, deny, hookCounts },
  };
}

function readCodexRules(
  codexDir: string,
):
  | { readonly ok: true; readonly rules: ProfileSettingsCodexRules }
  | { readonly ok: false; readonly error: 'missing' | 'invalid' } {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
  } catch (error) {
    return {
      ok: false,
      error: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid',
    };
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(raw);
  } catch {
    return { ok: false, error: 'invalid' };
  }
  if (!isPlainObject(parsed)) return { ok: false, error: 'invalid' };

  for (const key of ['approval_policy', 'sandbox_mode', 'model_provider'] as const) {
    if (parsed[key] !== undefined && typeof parsed[key] !== 'string') {
      return { ok: false, error: 'invalid' };
    }
  }

  return {
    ok: true,
    rules: {
      ...(typeof parsed['approval_policy'] === 'string' && {
        approvalPolicy: sanitizeSettingText(parsed['approval_policy']),
      }),
      ...(typeof parsed['sandbox_mode'] === 'string' && {
        sandboxMode: sanitizeSettingText(parsed['sandbox_mode']),
      }),
      ...(typeof parsed['model_provider'] === 'string' && {
        modelProvider: sanitizeSettingText(parsed['model_provider']),
      }),
    },
  };
}

function serializedByteLength(message: ProfileSettingsResponseMessage): number {
  return Buffer.byteLength(serialize(message), 'utf8');
}

export function buildProfileSettingsResponse(
  requestId: UUID,
  profileId: string,
  profiles: Profiles,
): ProfileSettingsResponseMessage {
  if ('error' in profiles) {
    return createProfileSettingsResponse(requestId, {
      profileId: typeof profileId === 'string' ? profileId : '',
      harnesses: [],
      args: [],
      envCount: 0,
      folderCount: 0,
      isMachineDefault: false,
      visible: false,
      selectable: false,
      refused: 'profiles_invalid',
    });
  }
  if (typeof profileId !== 'string' || isProfileHidden(profileId, profiles)) {
    return createProfileSettingsResponse(requestId, {
      profileId: typeof profileId === 'string' ? profileId : '',
      harnesses: [],
      args: [],
      envCount: 0,
      folderCount: 0,
      isMachineDefault: false,
      visible: false,
      selectable: false,
      refused: 'unknown_profile',
    });
  }
  if (profileId === 'default') {
    return createProfileSettingsResponse(requestId, {
      profileId: 'default',
      harnesses: [],
      args: [],
      envCount: 0,
      folderCount: 0,
      isMachineDefault: profiles.default === undefined,
      visible: true,
      selectable: true,
    });
  }

  const profile = profiles.entries[profileId];
  if (!profile) {
    return createProfileSettingsResponse(requestId, {
      profileId,
      harnesses: [],
      args: [],
      envCount: 0,
      folderCount: 0,
      isMachineDefault: false,
      visible: false,
      selectable: false,
      refused: 'unknown_profile',
    });
  }

  const harnesses: ProfileSettingsHarness[] = (['claude', 'codex'] as const)
    .filter((harness) => profile[harness] !== undefined)
    .map((harness) => ({
      harness,
      expects: profile[harness]?.expects ?? '',
    }));

  const mutableClaude = profile.claude ? readClaudeRules(profile.claude.dir) : undefined;
  const codexResult = profile.codex ? readCodexRules(profile.codex.dir) : undefined;

  const allow = mutableClaude?.ok ? [...mutableClaude.rules.allow] : undefined;
  const ask = mutableClaude?.ok ? [...mutableClaude.rules.ask] : undefined;
  const deny = mutableClaude?.ok ? [...mutableClaude.rules.deny] : undefined;
  const hookCounts = mutableClaude?.ok ? mutableClaude.rules.hookCounts : undefined;

  const rulesError: { claude?: 'missing' | 'invalid'; codex?: 'missing' | 'invalid' } = {
    ...(mutableClaude && !mutableClaude.ok ? { claude: mutableClaude.error } : {}),
    ...(codexResult && !codexResult.ok ? { codex: codexResult.error } : {}),
  };
  const hasRulesError = rulesError.claude !== undefined || rulesError.codex !== undefined;

  const buildRules = () => {
    const claude =
      allow && ask && deny && hookCounts ? { allow, ask, deny, hookCounts } : undefined;
    const codex = codexResult?.ok ? codexResult.rules : undefined;
    return claude || codex ? { ...(claude && { claude }), ...(codex && { codex }) } : undefined;
  };

  const baseFields = {
    profileId,
    ...(profile.harness !== undefined && { defaultHarness: profile.harness }),
    harnesses,
    args: profile.args.map(sanitizeSettingText),
    envCount: Object.keys(profile.env).length,
    folderCount: profile.folders.length,
    isMachineDefault: profiles.default === profileId,
    visible: profile.remoteVisible,
    selectable: isProfileSelectable(profileId, profiles),
    ...(hasRulesError && { rulesError: rulesError as ProfileSettingsRulesError }),
  };

  let message = createProfileSettingsResponse(requestId, {
    ...baseFields,
    ...(buildRules() ? { rules: buildRules() } : {}),
  });

  if (serializedByteLength(message) <= MAX_SETTINGS_RESPONSE_BYTES || !allow || !ask || !deny) {
    return message;
  }

  // Re-measure with `rulesTruncated: true` included so the final payload stays within budget.
  message = {
    ...message,
    rulesTruncated: true,
  };
  let remainingExcess = serializedByteLength(message) - MAX_SETTINGS_RESPONSE_BYTES;
  while (remainingExcess > 0) {
    const lists = [allow, ask, deny];
    let longest = lists[0] as string[];
    for (const list of lists) {
      if (list.length > longest.length) longest = list;
    }
    if (longest.length === 0) break;
    while (remainingExcess > 0 && longest.length > 0) {
      const removed = longest.pop() as string;
      const itemBytes =
        Buffer.byteLength(JSON.stringify(removed), 'utf8') + (longest.length > 0 ? 1 : 0);
      remainingExcess -= itemBytes;
      // Re-evaluate longest after each pop so tie-breaking and balance stay exact.
      const nextLongest = lists.reduce((best, current) =>
        current.length > best.length ? current : best,
      );
      if (nextLongest !== longest) {
        longest = nextLongest;
      }
    }
    message = {
      ...message,
      rules: buildRules(),
      rulesTruncated: true,
    };
    remainingExcess = serializedByteLength(message) - MAX_SETTINGS_RESPONSE_BYTES;
  }
  return message;
}
