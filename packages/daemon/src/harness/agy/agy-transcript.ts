/**
 * Live `transcript_full.jsonl` watcher and `HarnessChat.readHistory` provider for
 * Antigravity (`agy 1.5.28`, Card A1).
 *
 * Binds dynamically to `stdin.transcriptPath` delivered by `agy` hooks. Reads
 * JSONL entries (`step_index`, `source`, `type`, `status`, `error`, `content`,
 * `model`, `created_at`, `tool_calls`), builds structured bullets via `MessageAPI`
 * without double-emitting `structured_agent_output`, skips unknown/pending step
 * types cleanly, and deduplicates by `step_index`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTranscriptContent, escapeUnsafeText, generateId, now } from '@remi/shared';
import type {
  Message,
  ProtocolMessage,
  TranscriptContentBlock,
  TranscriptContentMessage,
  UUID,
} from '@remi/shared';

import { MessageAPI } from '../../api/message-api.ts';
import type { HarnessChat } from '../types.ts';

const POLL_INTERVAL_MS = 1000;
const TOOL_OUTPUT_MAX = 500;
const TOOL_ARG_STRING_MAX = 180;
const TOOL_ARG_MAX_KEYS = 16;
const MAX_TRACKED_STEPS = 4096;

interface RawAgyToolCall {
  readonly name?: unknown;
  readonly args?: unknown;
}

interface RawAgyStep {
  readonly step_index?: unknown;
  readonly source?: unknown;
  readonly type?: unknown;
  readonly status?: unknown;
  readonly error?: unknown;
  readonly created_at?: unknown;
  readonly content?: unknown;
  readonly thinking?: unknown;
  readonly model?: unknown;
  readonly tool_calls?: unknown;
}

interface PendingToolRef {
  readonly id: string;
  readonly name: string;
}

export interface AgyTranscriptWatcherDeps {
  readonly sessionId: UUID;
  readonly maxBulletLength?: number;
  readonly resumed?: boolean;
  readonly sendAndRecord: (message: ProtocolMessage) => void;
  readonly log: (message: string) => void;
}

/** Extract clean prompt prose from `agy`'s `<USER_REQUEST>...</USER_REQUEST>` wrapper if present. */
export function extractAgyUserText(raw: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(raw);
  if (match?.[1] !== undefined) return match[1].trim();
  return raw.trim();
}

function stripStepTimestamps(raw: string): string {
  return raw.replace(/^(?:Created At|Completed At): [^\n]*\n?/gm, '').trim();
}

function firstCodePoints(text: string, max: number): string {
  let count = 0;
  let end = 0;
  for (const ch of text) {
    if (count >= max) break;
    end += ch.length;
    count += 1;
  }
  return text.slice(0, end);
}

function sanitizeArgLeaf(value: unknown): unknown {
  if (typeof value === 'string') {
    const points = Array.from(value);
    const clipped =
      points.length > TOOL_ARG_STRING_MAX
        ? `${firstCodePoints(value, TOOL_ARG_STRING_MAX)}...`
        : value;
    return escapeUnsafeText(clipped);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return `[Array(${value.length})]`;
  }
  if (typeof value === 'object') {
    return '[Object]';
  }
  return escapeUnsafeText(String(value));
}

function sanitizeToolArgsForJson(args: unknown): string {
  if (args === undefined || args === null) return '{}';
  if (typeof args !== 'object' || Array.isArray(args)) {
    const serialized = JSON.stringify(sanitizeArgLeaf(args));
    return serialized.length <= TOOL_OUTPUT_MAX ? serialized : JSON.stringify({ _truncated: true });
  }
  const entries = Object.entries(args as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (let i = 0; i < entries.length && i < TOOL_ARG_MAX_KEYS; i++) {
    const pair = entries[i];
    if (!pair) continue;
    const [rawKey, rawVal] = pair;
    const safeKey = escapeUnsafeText(firstCodePoints(rawKey, 64));
    out[safeKey] = sanitizeArgLeaf(rawVal);
    if (JSON.stringify(out).length > TOOL_OUTPUT_MAX) {
      delete out[safeKey];
      out['_truncated'] = true;
      if (JSON.stringify(out).length > TOOL_OUTPUT_MAX) {
        return JSON.stringify({ _truncated: true });
      }
      break;
    }
  }
  if (entries.length > TOOL_ARG_MAX_KEYS && out['_truncated'] === undefined) {
    out['_truncated'] = true;
  }
  const finalJson = JSON.stringify(out);
  return finalJson.length <= TOOL_OUTPUT_MAX ? finalJson : JSON.stringify({ _truncated: true });
}

interface ConvertedEntry {
  readonly stepIndex: number;
  readonly message: TranscriptContentMessage;
  readonly assistantProse?: string;
}

class StepConverter {
  private readonly structurer: MessageAPI;
  private pendingTools: PendingToolRef[] = [];

  constructor(
    private readonly sessionId: UUID,
    maxBulletLength?: number,
  ) {
    this.structurer = new MessageAPI({
      sessionId,
      ...(maxBulletLength !== undefined ? { maxBulletLength } : {}),
    });
  }

  reset(): void {
    this.pendingTools = [];
  }

  convert(rawLine: string, shouldSkip?: (stepIndex: number) => boolean): ConvertedEntry | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const step = parsed as RawAgyStep;

    if (typeof step.step_index !== 'number' || !Number.isInteger(step.step_index)) {
      return null;
    }
    if (shouldSkip?.(step.step_index)) {
      return null;
    }

    const status = typeof step.status === 'string' ? step.status : undefined;
    // Wait for incomplete in-flight steps to reach DONE or ERROR (or omitted status in fixtures).
    if (status !== undefined && status !== 'DONE' && status !== 'ERROR') {
      return null;
    }

    const type = typeof step.type === 'string' ? step.type : '';
    const source = typeof step.source === 'string' ? step.source : '';
    const createdAt =
      typeof step.created_at === 'string' && step.created_at ? step.created_at : now();
    const entryUuid = `agy-step-${step.step_index}`;

    if (
      type === 'USER_INPUT' &&
      (source === 'USER_EXPLICIT' || source === 'USER' || source === '')
    ) {
      const rawContent = typeof step.content === 'string' ? step.content : '';
      const text = extractAgyUserText(rawContent);
      if (!text) return null;
      const built = this.buildTranscriptMessage(entryUuid, 'user', text, text, createdAt);
      return built ? { stepIndex: step.step_index, message: built } : null;
    }

    if (type === 'PLANNER_RESPONSE' && (source === 'MODEL' || source === '')) {
      const text = typeof step.content === 'string' ? step.content.trim() : '';
      const rawCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      const contentBlocks: TranscriptContentBlock[] = [];
      const tools: string[] = [];
      const nextPending: PendingToolRef[] = [];

      if (text) {
        contentBlocks.push({ type: 'text', text });
      }
      for (let i = 0; i < rawCalls.length; i++) {
        const call = rawCalls[i] as RawAgyToolCall | null | undefined;
        if (!call || typeof call !== 'object' || typeof call.name !== 'string' || !call.name) {
          continue;
        }
        const safeToolName = escapeUnsafeText(call.name);
        const toolUseId = `agy-tool-${step.step_index}-${i}`;
        const serializedInput = sanitizeToolArgsForJson(call.args);
        tools.push(safeToolName);
        nextPending.push({ id: toolUseId, name: safeToolName });
        contentBlocks.push({
          type: 'tool_use',
          toolUseId,
          toolName: safeToolName,
          toolInput: serializedInput,
        });
      }
      this.pendingTools = nextPending;

      const hadThinking = typeof step.thinking === 'string' && step.thinking.length > 0;
      const isError = status === 'ERROR';
      const errorText =
        typeof step.error === 'string' && step.error.trim().length > 0
          ? escapeUnsafeText(step.error.trim())
          : '';
      const finalText = text || (isError && errorText ? `Error: ${errorText}` : '');

      if (!finalText && contentBlocks.length === 0) {
        return null;
      }

      const display = finalText || (tools.length > 0 ? `Used ${tools.join(', ')}` : 'Response');
      const model = typeof step.model === 'string' && step.model ? step.model : undefined;
      const built = this.buildTranscriptMessage(
        entryUuid,
        'assistant',
        finalText,
        display,
        createdAt,
        {
          ...(tools.length > 0 ? { tools } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(hadThinking ? { hadThinking: true } : {}),
          ...(contentBlocks.length > 0 ? { contentBlocks } : {}),
        },
      );
      if (!built) return null;
      return {
        stepIndex: step.step_index,
        message: built,
        ...(status !== 'ERROR' && text ? { assistantProse: text } : {}),
      };
    }

    if (type === 'GENERIC' && (source === 'MODEL' || source === '')) {
      const rawContent = typeof step.content === 'string' ? step.content : '';
      const cleaned = stripStepTimestamps(rawContent);
      const rawErr = typeof step.error === 'string' ? step.error.trim() : '';
      const isError = status === 'ERROR' || rawErr.length > 0;
      const paired = this.pendingTools.shift();
      const toolUseId = paired?.id ?? `agy-step-${step.step_index}`;
      const toolName = paired?.name;

      const outputText = escapeUnsafeText(firstCodePoints(rawErr || cleaned, TOOL_OUTPUT_MAX));
      if (!outputText && !isError) return null;

      const errorDisplay = isError
        ? `Error: ${outputText || 'Step execution failed'}`
        : `Tool result${toolName ? ` (${toolName})` : ''}`;
      const block: TranscriptContentBlock = {
        type: 'tool_result',
        toolUseId,
        ...(toolName !== undefined ? { toolName } : {}),
        ...(outputText ? { toolOutput: outputText } : {}),
        isError,
      };
      const built = this.buildTranscriptMessage(
        entryUuid,
        'assistant',
        isError ? errorDisplay : '',
        errorDisplay,
        createdAt,
        {
          ...(toolName !== undefined ? { tools: [toolName] } : {}),
          contentBlocks: [block],
        },
      );
      return built ? { stepIndex: step.step_index, message: built } : null;
    }

    if (type === 'SYSTEM_MESSAGE' && (source === 'SYSTEM' || source === '')) {
      if (status !== 'ERROR') return null;
      const rawErr = typeof step.error === 'string' && step.error.trim() ? step.error.trim() : '';
      const rawContent = typeof step.content === 'string' ? step.content.trim() : '';
      const text = rawErr || rawContent;
      if (!text) return null;
      const display = `Error: ${escapeUnsafeText(firstCodePoints(text, TOOL_OUTPUT_MAX))}`;
      const built = this.buildTranscriptMessage(
        entryUuid,
        'assistant',
        display,
        display,
        createdAt,
      );
      return built ? { stepIndex: step.step_index, message: built } : null;
    }

    return null;
  }

  private buildTranscriptMessage(
    entryUuid: string,
    role: 'user' | 'assistant',
    contentText: string,
    displayContent: string,
    createdAt: string,
    options?: Parameters<typeof createTranscriptContent>[6],
  ): TranscriptContentMessage | null {
    const message: Message = {
      id: generateId(),
      sessionId: this.sessionId,
      sender: role === 'user' ? 'user' : 'agent',
      content: displayContent,
      createdAt,
      state: 'delivered',
      stateChangedAt: now(),
      isEditing: false,
    };
    this.structurer.handleMessage(message);
    const structured = this.structurer.getMessage(message.id);
    if (!structured) return null;
    return createTranscriptContent(
      this.sessionId,
      entryUuid,
      role,
      contentText,
      structured,
      false,
      options,
    );
  }
}

export class AgyTranscriptWatcher implements HarnessChat {
  private readonly liveConverter: StepConverter;
  private readonly emittedSteps = new Set<number>();
  private boundPath: string | null = null;
  private byteOffset = 0;
  private seededInitialHistory = false;
  private latestAssistantProse: string | null = null;
  private watcher: fs.FSWatcher | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(private readonly deps: AgyTranscriptWatcherDeps) {
    this.liveConverter = new StepConverter(deps.sessionId, deps.maxBulletLength);
  }

  get currentPath(): string | null {
    return this.boundPath;
  }

  latestAssistantMessage(): string | undefined {
    return this.latestAssistantProse ?? undefined;
  }

  consumeLatestAssistantMessage(): string | undefined {
    const text = this.latestAssistantProse ?? undefined;
    this.latestAssistantProse = null;
    return text;
  }

  bind(transcriptPath: string): void {
    if (this.disposed) return;
    const normalized = path.resolve(transcriptPath);
    if (this.boundPath === normalized) return;

    this.stopWatching();
    this.boundPath = normalized;
    this.byteOffset = 0;
    this.seededInitialHistory = false;
    this.emittedSteps.clear();
    this.liveConverter.reset();
    this.latestAssistantProse = null;

    if (this.deps.resumed === true) {
      this.seedExistingSteps(normalized);
    } else {
      this.readIncremental();
    }
    this.startWatching(normalized);
  }

  flushNow(): void {
    if (this.disposed || this.boundPath === null) return;
    this.readIncremental();
  }

  async forceRead(): Promise<void> {
    this.flushNow();
  }

  async readHistory(emit: (message: TranscriptContentMessage) => void): Promise<number> {
    if (this.boundPath === null) return 0;
    let content: string;
    try {
      content = fs.readFileSync(this.boundPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw error;
    }

    const converter = new StepConverter(this.deps.sessionId, this.deps.maxBulletLength);
    const seen = new Set<number>();
    let count = 0;
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const converted = converter.convert(trimmed, (stepIndex) => seen.has(stepIndex));
      if (converted === null) continue;
      seen.add(converted.stepIndex);
      emit(converted.message);
      count += 1;
    }
    return count;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopWatching();
    this.emittedSteps.clear();
  }

  private trackLatestProse(converted: ConvertedEntry): void {
    if (converted.message.role === 'user') {
      this.latestAssistantProse = null;
    }
    if (converted.assistantProse !== undefined) {
      this.latestAssistantProse = converted.assistantProse;
    }
  }

  private seedExistingSteps(filePath: string): void {
    if (this.seededInitialHistory) return;
    let buf: Buffer;
    try {
      buf = fs.readFileSync(filePath);
      this.seededInitialHistory = true;
    } catch {
      return;
    }
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl < 0) return;
    const text = buf.subarray(0, lastNl + 1).toString('utf8');
    this.byteOffset = lastNl + 1;
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const converted = this.liveConverter.convert(trimmed, (stepIndex) =>
        this.emittedSteps.has(stepIndex),
      );
      if (converted !== null) {
        this.rememberStep(converted.stepIndex);
        this.trackLatestProse(converted);
      }
    }
  }

  private readIncremental(): void {
    if (this.disposed || this.boundPath === null) return;
    if (this.deps.resumed === true && !this.seededInitialHistory) {
      this.seedExistingSteps(this.boundPath);
      if (this.seededInitialHistory) return;
    }
    let fd: number;
    try {
      fd = fs.openSync(this.boundPath, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.deps.log(
        `[Agy] failed to open transcript (${error instanceof Error ? error.name : typeof error})`,
      );
      return;
    }

    try {
      const stat = fs.fstatSync(fd);
      if (stat.size < this.byteOffset) {
        this.byteOffset = 0;
      }
      const remaining = stat.size - this.byteOffset;
      if (remaining <= 0) return;

      const buf = Buffer.allocUnsafe(remaining);
      let readTotal = 0;
      while (readTotal < remaining) {
        const n = fs.readSync(
          fd,
          buf,
          readTotal,
          remaining - readTotal,
          this.byteOffset + readTotal,
        );
        if (n <= 0) break;
        readTotal += n;
      }
      if (readTotal <= 0) return;

      const slice = buf.subarray(0, readTotal);
      const lastNl = slice.lastIndexOf(0x0a);
      if (lastNl < 0) return;

      const completeBytes = lastNl + 1;
      this.byteOffset += completeBytes;
      const chunk = slice.subarray(0, completeBytes).toString('utf8');

      for (const line of chunk.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const converted = this.liveConverter.convert(trimmed, (stepIndex) =>
          this.emittedSteps.has(stepIndex),
        );
        if (converted === null) continue;
        this.rememberStep(converted.stepIndex);
        this.trackLatestProse(converted);
        try {
          this.deps.sendAndRecord(converted.message);
        } catch (error) {
          this.deps.log(
            `[Agy] failed to send transcript step (${error instanceof Error ? error.name : typeof error})`,
          );
        }
      }
    } catch (error) {
      this.deps.log(
        `[Agy] transcript read error (${error instanceof Error ? error.name : typeof error})`,
      );
    } finally {
      fs.closeSync(fd);
    }
  }

  private startWatching(filePath: string): void {
    const dir = path.dirname(filePath);
    const targetName = path.basename(filePath);
    try {
      if (fs.existsSync(dir)) {
        this.watcher = fs.watch(dir, (_eventType, filename) => {
          if (filename === null || String(filename) === targetName) {
            this.readIncremental();
          }
        });
        this.watcher.on('error', () => {
          // Polling interval continues if fs.watch fails
        });
      }
    } catch {
      // Fallback polling covers platforms or directories not yet created
    }

    this.pollTimer = setInterval(() => {
      this.readIncremental();
    }, POLL_INTERVAL_MS);
    this.pollTimer.unref?.();
  }

  private stopWatching(): void {
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // Ignore
      }
      this.watcher = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private rememberStep(stepIndex: number): void {
    this.emittedSteps.add(stepIndex);
    if (this.emittedSteps.size > MAX_TRACKED_STEPS) {
      const oldest = this.emittedSteps.values().next().value;
      if (oldest !== undefined) this.emittedSteps.delete(oldest);
    }
  }
}
