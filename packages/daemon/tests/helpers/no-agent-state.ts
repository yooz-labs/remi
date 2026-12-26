/**
 * For the environment of a child process (#1998). Bun reads the `.env` files
 * of the folder that it starts in, and a checkout may have one that names real
 * state. A variable that is already set wins over the file, also when it is
 * empty, and Remi, Claude Code and Codex treat an empty one as not set.
 * Spread this first, so that a value for the test wins.
 */
export const NO_AGENT_STATE = {
  REMI_HOME: '',
  REMI_HUB_AUTOSTART: '0',
  CLAUDE_CONFIG_DIR: '',
  CODEX_HOME: '',
};
