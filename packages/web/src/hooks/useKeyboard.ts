/**
 * React hook for keyboard state (browser no-op).
 */

interface KeyboardState {
  readonly isVisible: boolean;
  readonly height: number;
}

const DEFAULT_KEYBOARD_STATE: KeyboardState = { isVisible: false, height: 0 };

export function useKeyboard(): KeyboardState {
  return DEFAULT_KEYBOARD_STATE;
}
