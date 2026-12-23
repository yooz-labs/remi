/**
 * Tracks the terminal modes an agent's TUI has set, from its output bytes.
 *
 * Only bracketed paste (DEC private mode 2004), the alternate screen (1049, 1047 and 47) and the
 * cursor's visibility (25) are kept. Bracketed paste says that the program takes a paste. It never says that Enter is safe:
 * Claude and agy leave it on while a dialog is open (`docs/unified-composer-characterization.md`,
 * E2 and E6).
 *
 * It reads no text. The only thing carried from one chunk to the next is the numeric parameter
 * list of an unfinished control sequence.
 */

const ESC = 0x1b;
const CAN = 0x18;
const SUB = 0x1a;
/** A longer parameter list is no mode change this observer needs, so the sequence is skipped. */
const MAX_PARAMS = 256;

type ParserState = 'ground' | 'escape' | 'escape-intermediate' | 'csi';

export class VtModeObserver {
  private paste = false;
  private alternate = false;
  private cursor = true;
  private changes = 0;

  private state: ParserState = 'ground';
  private params = '';
  private overlong = false;

  /** The program asked for bracketed paste (`CSI ? 2004 h`). */
  get bracketedPaste(): boolean {
    return this.paste;
  }

  /** The program draws on the alternate screen (`CSI ? 1049 h`, or 1047 or 47). */
  get alternateScreen(): boolean {
    return this.alternate;
  }

  /**
   * The cursor is shown (`CSI ? 25 h`), as it is until the program hides it. agy hides it while a
   * dialog is drawn; Claude also hides it for a moment at every redraw (E8).
   */
  get cursorVisible(): boolean {
    return this.cursor;
  }

  /** Increases each time bracketed paste or the alternate screen changes. The cursor is left out. */
  get generation(): number {
    return this.changes;
  }

  observe(bytes: Uint8Array): void {
    for (const byte of bytes) this.step(byte);
  }

  private step(byte: number): void {
    // ESC starts a new sequence anywhere; CAN and SUB abandon the current one.
    if (byte === ESC) {
      this.state = 'escape';
      return;
    }
    if (this.state === 'ground') return;
    if (byte === CAN || byte === SUB) {
      this.state = 'ground';
      return;
    }
    // Other C0 controls inside a sequence are executed by a terminal without ending it.
    if (byte < 0x20) return;

    switch (this.state) {
      case 'escape':
        if (byte === 0x5b /* [ */) {
          this.state = 'csi';
          this.params = '';
          this.overlong = false;
        } else if (byte <= 0x2f) {
          this.state = 'escape-intermediate';
        } else {
          if (byte === 0x63 /* c */) this.fullReset();
          this.state = 'ground';
        }
        return;
      case 'escape-intermediate':
        if (byte >= 0x30) this.state = 'ground';
        return;
      case 'csi':
        if (byte < 0x40) {
          if (this.params.length < MAX_PARAMS) this.params += String.fromCharCode(byte);
          else this.overlong = true;
          return;
        }
        this.state = 'ground';
        if (byte <= 0x7e && !this.overlong) this.control(String.fromCharCode(byte));
        return;
    }
  }

  private control(final: string): void {
    if (final === 'p' && this.params === '!') {
      // A soft reset. It does not leave the alternate screen. Paste counts as off until the
      // program asks for it again, so an uncertain mode refuses a paste instead of allowing one.
      this.set('paste', false);
      this.cursor = true;
      return;
    }
    if (final !== 'h' && final !== 'l') return;
    // Digits and separators only: `CSI ? 2004 $ p` and the like carry an intermediate.
    if (!/^\?[0-9;]+$/.test(this.params)) return;
    const on = final === 'h';
    for (const parameter of this.params.slice(1).split(';')) {
      // By value, as a terminal reads it: `02004` is 2004.
      const mode = Number(parameter);
      if (mode === 25) this.cursor = on;
      else if (mode === 2004) this.set('paste', on);
      else if (mode === 1049 || mode === 1047 || mode === 47) this.set('alternate', on);
    }
  }

  private fullReset(): void {
    this.set('paste', false);
    this.set('alternate', false);
    this.cursor = true;
  }

  private set(mode: 'paste' | 'alternate', on: boolean): void {
    if (this[mode] === on) return;
    this[mode] = on;
    this.changes += 1;
  }
}
