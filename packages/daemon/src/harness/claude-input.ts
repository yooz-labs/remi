/**
 * What Claude Code tells Remi about its message box, for `ManagedPtyWrapperDriver`.
 *
 * It reads hooks and the types of transcript entries. It never reads the screen, and it keeps no
 * message text. The evidence is in `docs/unified-composer-characterization.md`.
 */

import * as fs from 'node:fs';

import type { HookInput } from '../hooks/index.ts';
import type { PTYSession } from '../pty/index.ts';
import { ManagedPtyWrapperDriver } from './managed-pty-driver.ts';
import type { DecisionChannel, HarnessInputDriver } from './types.ts';

/** How long after an Escape the transcript may still show that the answer had begun. */
const PUT_BACK_MS = 1_000;
const PUT_BACK_POLL_MS = 50;

/**
 * The commands that Claude was seen to run without a `UserPromptSubmit`. Any other text that starts
 * with `/` may be a prompt, such as a skill, so it is guarded like a message.
 */
const COMMAND = /^\/(?:clear|compact|model)(?:\s|$)/;

export interface ClaudeInputDeps {
  readonly pty: PTYSession;
  readonly now?: () => number;
  readonly decisions: DecisionChannel;
  /** The bound Claude session id, read fresh. May throw. */
  readonly conversation: () => string | null;
}

export interface ClaudeInput {
  readonly driver: HarnessInputDriver;
  /** An admitted hook of this Claude process, after the hook bridge has handled it. */
  noteHook(input: HookInput): void;
  /** Claude's `SessionStart`, once the hook bridge has decided that it is this session's. */
  noteSessionStart(source: string | undefined): void;
  /** The transcript shows a person's message that Claude took into the running turn. */
  noteQueuedMessage(): void;
  notePromptObserved(): void;
  readonly clearSignals: { readonly atRest: () => boolean; readonly observed: () => object };
  dispose(): void;
}

export function createClaudeInput(deps: ClaudeInputDeps): ClaudeInput {
  let started = false;
  let message: MessageMark | null = null;
  let observation = {};
  let lastWorkAt = Number.NEGATIVE_INFINITY;
  let lastStopAt = Number.NEGATIVE_INFINITY;
  let completedAt = Number.NEGATIVE_INFINITY;
  const now = deps.now ?? (() => performance.now());

  const clearSignals = {
    // The driver's idle state alone includes startup and Stop hooks that can continue.
    atRest: () => {
      const activity = Math.max(lastWorkAt, deps.pty.input.lastEnterAt);
      // Normal Claude turns in the S0 capture ended with done and no following idle.
      // Require a matching Stop as well; done by itself can also be a command's report.
      return deps.pty.agentState.restingAfter(
        Math.max(activity, lastStopAt),
        completedAt === lastStopAt && completedAt > activity,
      );
    },
    observed: () => observation,
  };

  const driver = new ManagedPtyWrapperDriver({
    pty: deps.pty,
    decisions: deps.decisions,
    conversation: deps.conversation,
    // Claude runs no hook while its trust dialog is open. A delegated worker has no `SessionStart`
    // hook, so any other one counts as well.
    started: () => started,
    // The owner's choice: a message sent while Claude works is typed at once, as before.
    joinsRunningTurn: true,
    sameText: isReportedAs,
    isCommand: (text) => COMMAND.test(text),
    // ADR 0042's form, which was seen to reach the model inside a paste (E10).
    imageReference: (path) => ` @"${path}" `,
    // Claude puts a message back into its box when Escape comes before any of the answer (E7).
    putBack: async () => !(await answerBegan(message)),
    clearSignals,
  });

  return {
    driver,
    clearSignals,
    noteHook: (input) => {
      observation = {};
      started = true;
      if (typeof input.agent_id === 'string' && input.agent_id !== '') return;
      switch (input.hook_event_name) {
        case 'UserPromptSubmit':
          lastWorkAt = now();
          message = markMessage(input.transcript_path);
          driver.turnStarted(typeof input.prompt === 'string' ? input.prompt : undefined);
          return;
        case 'Stop':
          // Each Stop ends the turn; a tool that runs after it shows that it went on. A clear asks for more.
          lastStopAt = now();
          if (input.stop_hook_active === false) completedAt = lastStopAt;
          driver.turnEnded();
          return;
        case 'StopFailure':
          lastStopAt = now();
          driver.turnEnded();
          return;
        case 'PreToolUse':
        case 'PostToolUse':
        case 'PostToolUseFailure':
          lastWorkAt = now();
          driver.turnContinued(true);
          return;
      }
    },
    noteSessionStart: (source) => {
      observation = {};
      const running = started;
      started = true;
      if (source === 'compact') driver.commandEnded();
      else if (source === 'clear' || (source === 'resume' && running)) {
        driver.conversationReplaced();
      }
    },
    noteQueuedMessage: () => {
      observation = {};
      lastWorkAt = now();
      driver.messageJoined();
    },
    notePromptObserved: () => {
      observation = {};
    },
    dispose: () => driver.dispose(),
  };
}

/**
 * Whether Claude's `UserPromptSubmit` text is the text that was pasted. Two changes are known (E6): a
 * tab becomes four spaces, and a long paste comes inside one wrapper with two line breaks before it.
 */
export function isReportedAs(sent: string, reported: string): boolean {
  const expected = sent.replace(/\r\n?/g, '\n').replaceAll('\t', '    ');
  if (reported === expected) return true;
  const wrapped =
    /^\n*<pasted_content id="([^"\n]*)">\n([\s\S]*)\n<\/pasted_content id="([^"\n]*)">\n?$/.exec(
      reported,
    );
  return wrapped !== null && wrapped[1] === wrapped[3] && wrapped[2] === expected;
}

/** Where the transcript ended, and when, as Claude took the turn's last message. */
interface MessageMark {
  readonly file: string;
  readonly offset: number;
  readonly at: number;
}

function markMessage(file: unknown): MessageMark | null {
  if (typeof file !== 'string' || file === '') return null;
  let offset = 0;
  try {
    offset = fs.statSync(file).size;
  } catch {
    // The first message of a conversation: the file does not exist yet.
  }
  return { file, offset, at: Date.now() };
}

/** Whether an answer to the marked message is in the transcript, or gets there within a second. */
async function answerBegan(mark: MessageMark | null): Promise<boolean> {
  if (mark === null) return false;
  const deadline = performance.now() + PUT_BACK_MS;
  for (;;) {
    if (await hasAnswer(mark)) return true;
    if (performance.now() >= deadline) return false;
    await Bun.sleep(PUT_BACK_POLL_MS);
  }
}

async function hasAnswer(mark: MessageMark): Promise<boolean> {
  let added: string;
  try {
    added = await Bun.file(mark.file).slice(mark.offset).text();
  } catch {
    return false;
  }
  return added.split('\n').some((line) => isAnswerEntry(line, mark.at));
}

/**
 * An entry of the main agent, written since `at`, with something else than thinking in it. A message
 * that Claude put back had no assistant entry at all in the probe. Whether one with only thinking is
 * put back was not seen, so it does not count as an answer.
 */
function isAnswerEntry(line: string, at: number): boolean {
  if (!line.includes('"assistant"')) return false;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return false; // The last line may still be growing.
  }
  if (typeof entry !== 'object' || entry === null) return false;
  const { type, isSidechain, timestamp, message } = entry as Record<string, unknown>;
  if (type !== 'assistant' || isSidechain === true) return false;
  // An entry of the turn before may be written late.
  if (typeof timestamp !== 'string' || !(Date.parse(timestamp) >= at)) return false;
  const content = (message as { content?: unknown } | undefined)?.content;
  return (
    Array.isArray(content) &&
    content.some((block: { type?: unknown } | null) => !/thinking/.test(String(block?.type)))
  );
}
