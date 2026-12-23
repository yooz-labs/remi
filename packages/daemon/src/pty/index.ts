/**
 * PTY module - Terminal management for Claude Code sessions.
 */

export { PTYSession } from './pty-session.ts';
export type {
  BracketedInputResult,
  InputCommit,
  InputPhase,
  PTYSessionConfig,
  PTYSessionEvents,
  TerminalSize,
} from './pty-session.ts';

export { AgentStateObserver } from './agent-state-observer.ts';
export type {
  AgentReportedKind,
  AgentReportedState,
  AgentStateReport,
} from './agent-state-observer.ts';
export { WrapperInputArbitrator } from './input-arbitrator.ts';
export type { DraftState, TerminalInputOrigin } from './input-arbitrator.ts';
export { VtModeObserver } from './vt-mode-observer.ts';

export { PTYManager } from './pty-manager.ts';
export type { PTYManagerEvents } from './pty-manager.ts';
