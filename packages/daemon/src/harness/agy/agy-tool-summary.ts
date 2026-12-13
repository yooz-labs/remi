/**
 * Tool summary & question formatting for Antigravity (`agy 1.5.28`) hook payloads.
 *
 * Standalone module: must NOT import `hooks/tool-summary.ts` (enforced by
 * `tests/harness/harness-boundary.test.ts`). Reads verified PascalCase toolCall.args
 * keys (`Path`, `Target`, `Replacement`, `Content`, `CommandLine`, `toolSummary`,
 * `questions`) with legacy/fallback keys (`TargetFile`, `AbsolutePath`, `DirectoryPath`,
 * `SearchPath`, `Query`), cutting raw text on code points before escaping unsafe
 * characters so display text stays bounded and never hides trailing commands.
 */

import { escapeUnsafeText } from '@remi/shared';

export const SUMMARY_MAX = 120;
export const HEAD_KEEP = 80;
export const TAIL_KEEP = 30;
const DETAIL_MAX = 4000;

export interface AgyAskQuestionItem {
  readonly question?: unknown;
  readonly options?: unknown;
  readonly is_multi_select?: unknown;
}

function firstCodePoints(text: string, limit: number): string {
  let count = 0;
  let end = 0;
  for (const ch of text) {
    if (count >= limit) break;
    end += ch.length;
    count += 1;
  }
  return text.slice(0, end);
}

function lastCodePoints(text: string, limit: number): string {
  const points = Array.from(text);
  if (points.length <= limit) return text;
  return points.slice(points.length - limit).join('');
}

/**
 * Bounded head/tail truncation on raw code points before escaping unsafe characters,
 * keeping the end of a long value visible alongside the hidden character count.
 */
export function truncateAgySummary(raw: string): string {
  const points = Array.from(raw);
  if (points.length <= SUMMARY_MAX) return escapeUnsafeText(raw);
  const hidden = points.length - HEAD_KEEP - TAIL_KEEP;
  const head = firstCodePoints(raw, HEAD_KEEP);
  const tail = lastCodePoints(raw, TAIL_KEEP);
  return `${escapeUnsafeText(head)} … [${hidden} chars hidden] … ${escapeUnsafeText(tail)}`;
}

function clipDetail(raw: string, max = DETAIL_MAX): string {
  const points = Array.from(raw);
  if (points.length <= max) return escapeUnsafeText(raw);
  const head = firstCodePoints(raw, max);
  return `${escapeUnsafeText(head)} … [${points.length - max} chars hidden]`;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function firstString(
  args: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const val = nonEmptyString(args[key]);
    if (val !== null) return val;
  }
  return null;
}

const PATH_KEYS = [
  'Path',
  'TargetFile',
  'AbsolutePath',
  'DirectoryPath',
  'SearchPath',
  'file_path',
  'path',
] as const;

const COMMAND_KEYS = ['CommandLine', 'command', 'cmd'] as const;

const GENERIC_KEYS = [
  'CommandLine',
  'toolSummary',
  'Path',
  'TargetFile',
  'AbsolutePath',
  'DirectoryPath',
  'SearchPath',
  'Query',
  'Target',
  'Replacement',
  'Content',
  'command',
  'file_path',
  'path',
  'url',
  'description',
] as const;

/**
 * Extract a safe, bounded one-line summary for an `agy` tool invocation.
 * Returns `null` when no recognizable argument is present.
 */
export function summarizeAgyToolArgs(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  options: { readonly complete?: boolean } = {},
): string | null {
  if (!args || typeof args !== 'object') return null;
  const lower = toolName.toLowerCase();
  const format = (raw: string, truncate: boolean): string =>
    truncate ? truncateAgySummary(raw) : escapeUnsafeText(raw);

  if (lower === 'run_command' || lower === 'bash' || lower === 'terminal') {
    const cmd = firstString(args, COMMAND_KEYS) ?? nonEmptyString(args['toolSummary']);
    if (cmd !== null) return format(cmd, options.complete !== true);
  }

  if (lower === 'read_file' || lower === 'write_file' || lower === 'edit_file') {
    const targetPath = firstString(args, PATH_KEYS);
    if (targetPath !== null) return format(targetPath, options.complete !== true);
  }

  if (lower === 'ask_question') {
    const summary = summarizeAskQuestions(args['questions']);
    if (summary !== null) return format(summary, options.complete !== true);
  }

  const generic = firstString(args, GENERIC_KEYS);
  return generic === null ? null : format(generic, options.complete !== true);
}

/** Build the `text`, optional `detail`, and fixed `pendingLabel` for a held permission card. */
export function buildAgyPermissionCardContent(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): { readonly text: string; readonly detail?: string; readonly pendingLabel: string } {
  const safeTool = escapeUnsafeText(toolName || 'unknown_tool');
  const pendingLabel = `Permission: ${safeTool}`;
  const lower = toolName.toLowerCase();

  if (lower === 'run_command') {
    const rawCmd = firstString(args, COMMAND_KEYS);
    const toolSummary = nonEmptyString(args['toolSummary']);
    const chosen = rawCmd ?? toolSummary;
    if (chosen === null) return { text: `Allow ${safeTool}`, pendingLabel };
    const summary = truncateAgySummary(chosen);
    const escapedFull = escapeUnsafeText(chosen);
    const truncated = summary !== escapedFull;
    const detail = truncated ? clipDetail(chosen) : undefined;
    return {
      text: `Allow ${safeTool}: ${summary}`,
      ...(detail !== undefined ? { detail } : {}),
      pendingLabel,
    };
  }

  if (lower === 'write_file') {
    const rawPath = firstString(args, PATH_KEYS);
    const rawContent = typeof args['Content'] === 'string' ? args['Content'] : null;
    const headlineTarget =
      rawPath !== null
        ? truncateAgySummary(rawPath)
        : rawContent !== null && rawContent.length > 0
          ? truncateAgySummary(rawContent)
          : null;
    const parts: string[] = [];
    if (rawPath !== null && truncateAgySummary(rawPath) !== escapeUnsafeText(rawPath)) {
      parts.push(`Path: ${clipDetail(rawPath)}`);
    }
    if (rawContent !== null && rawContent.length > 0) {
      parts.push(`Content:\n${clipDetail(rawContent)}`);
    }
    const detail = parts.length > 0 ? parts.join('\n') : undefined;
    return {
      text: headlineTarget !== null ? `Allow ${safeTool}: ${headlineTarget}` : `Allow ${safeTool}`,
      ...(detail !== undefined ? { detail } : {}),
      pendingLabel,
    };
  }

  if (lower === 'edit_file') {
    const rawPath = firstString(args, PATH_KEYS);
    const rawTarget = typeof args['Target'] === 'string' ? args['Target'] : null;
    const rawReplacement = typeof args['Replacement'] === 'string' ? args['Replacement'] : null;
    const headlineTarget =
      rawPath !== null
        ? truncateAgySummary(rawPath)
        : rawTarget !== null && rawTarget.length > 0
          ? truncateAgySummary(rawTarget)
          : null;
    const parts: string[] = [];
    if (rawPath !== null && truncateAgySummary(rawPath) !== escapeUnsafeText(rawPath)) {
      parts.push(`Path: ${clipDetail(rawPath)}`);
    }
    if (rawTarget !== null) {
      parts.push(`Target:\n${clipDetail(rawTarget, 1800)}`);
    }
    if (rawReplacement !== null) {
      parts.push(`Replacement:\n${clipDetail(rawReplacement, 1800)}`);
    }
    const detail = parts.length > 0 ? parts.join('\n') : undefined;
    return {
      text: headlineTarget !== null ? `Allow ${safeTool}: ${headlineTarget}` : `Allow ${safeTool}`,
      ...(detail !== undefined ? { detail } : {}),
      pendingLabel,
    };
  }

  const fallback = summarizeAgyToolArgs(toolName, args);
  return {
    text: fallback !== null ? `Allow ${safeTool}: ${fallback}` : `Allow ${safeTool}`,
    pendingLabel,
  };
}

function summarizeAskQuestions(rawQuestions: unknown): string | null {
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return null;
  const formatted: string[] = [];
  for (let i = 0; i < rawQuestions.length; i++) {
    const item = rawQuestions[i] as AgyAskQuestionItem | null | undefined;
    if (!item || typeof item !== 'object') continue;
    const q = nonEmptyString(item.question);
    if (q === null) continue;
    const opts = Array.isArray(item.options)
      ? item.options.filter((o): o is string => typeof o === 'string' && o.length > 0)
      : [];
    const prefix = rawQuestions.length > 1 ? `${i + 1}. ` : '';
    const optText = opts.length > 0 ? ` [${opts.join(' / ')}]` : '';
    formatted.push(`${prefix}${q}${optText}`);
  }
  return formatted.length > 0 ? formatted.join('; ') : null;
}

/**
 * Format an `ask_question` tool invocation into safe text for a `terminalOnly` card
 * (`answerPath: 'none'`).
 */
export function formatAgyAskQuestionCard(args: Readonly<Record<string, unknown>>): {
  readonly text: string;
  readonly pendingLabel: string;
} {
  const rawSummary = summarizeAskQuestions(args['questions']);
  const safe =
    rawSummary !== null ? clipDetail(rawSummary, 1500) : 'Antigravity is asking a question';
  return {
    text:
      rawSummary !== null
        ? `Antigravity asks: ${safe}. Answer in the terminal.`
        : 'Antigravity is asking a question. Answer in the terminal.',
    pendingLabel: 'Antigravity question',
  };
}
