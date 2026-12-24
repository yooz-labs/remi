import * as os from 'node:os';
import { NO_AGENT_STATE } from './no-agent-state.ts';
import './require-throwaway-home.ts';

/**
 * The environment of a child process that must not inherit the whole one of the
 * test. Without `HOME`, a child would find the account's home by itself
 * (#1998). `overrides` may name another home.
 */
export function childEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return { ...NO_AGENT_STATE, HOME: os.homedir(), PATH: '/usr/bin:/bin', ...overrides };
}
