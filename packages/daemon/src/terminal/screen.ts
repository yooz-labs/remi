import type { TerminalHistoryPosition, TerminalPictureRow } from '@remi/shared';
import { type IMarker, Terminal } from '@xterm/headless';
import { defaultStyles, projectRow } from './picture.ts';

export const SCREEN_LIMITS = {
  columns: 240,
  rows: 60,
  stateBytes: 1024 * 1024,
  queuedBytes: 65536,
  queuedOperations: 8,
  sliceBytes: 2048,
  controlBytes: 128,
  ignoredOscBytes: 16384,
  combiningBytes: 2048,
  cellBytes: 64,
  textBytes: 32768,
  frameBytes: 65536,
  parseDeadlineMs: 250,
  minimumWorkCells: 16384,
  historyRows: 120,
  historyBytes: 128 * 1024,
  pageRows: 30,
} as const;

export interface ScreenSnapshot {
  readonly columns: number;
  readonly rows: number;
  readonly lines: readonly string[];
  readonly cursor: { readonly row: number; readonly column: number } | null;
}

export interface HistoryPage {
  readonly generation: number;
  readonly start: number;
  readonly end: number;
  readonly expired: boolean;
  readonly earlier: boolean;
  readonly columns: number;
  readonly lines: readonly TerminalPictureRow[];
}

type Operation =
  | { readonly kind: 'output'; readonly bytes: Uint8Array }
  | { readonly kind: 'resize'; readonly columns: number; readonly rows: number };
type ScanMode =
  | 'text'
  | 'escape'
  | 'csi'
  | 'charset'
  | 'osc-code'
  | 'apc-code'
  | 'string'
  | 'string-escape';
// Alternate scroll, grapheme clustering, color-scheme and resize notifications
// are handled by the host. The snapshot keeps the pinned Unicode-6 cell widths.
const ignoredPrivateModes = new Set([1007, 2027, 2031, 2048]);
const safeOsc = new Set([
  '0',
  '1',
  '2',
  '4',
  '7',
  '8',
  '9',
  '10',
  '11',
  '12',
  '52',
  '104',
  '133',
  '633',
  '777',
  '7501',
]);
// Covers the pinned Unicode-6 zero-width table, including Hangul V/T jamo.
// Charge cumulatively: overwritten combined strings may remain in private line maps.
const joining = /[\p{Mark}\p{Cf}\u06de\u1160-\u11ff]/u;
const misleading = /[\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u;

function ignoredNegotiation(final: string, parameters: string): boolean {
  if (final === 'u') {
    // Kitty query, push, pop and set. Unprefixed CSI u still restores the cursor.
    return /^(?:\?|[<>][0-9]{0,9}|=[0-9]{1,9}(?:;[123])?)$/u.test(parameters);
  }
  // xterm modifyOtherKeys and ANSI/DEC mode status queries have no display effect.
  if (final === 'm') return /^>4(?:;[012])?$/u.test(parameters);
  return final === 'p' && /^\??[0-9]{1,9}\$$/u.test(parameters);
}

function safeAttributes(parameters: string): string | null | false {
  if (!/^[0-9;]*$/u.test(parameters)) return null;
  const fields = parameters.split(';');
  // The pinned parser accepts at most 32 parameters. Keep the same interpretation
  // for color operands and refuse ambiguous modes before forwarding any attributes.
  if (fields.length > 32) return null;
  const retained: string[] = [];
  for (let index = 0; index < fields.length; index++) {
    const code = Number(fields[index]);
    if (code === 8) return false;
    if ([38, 48, 58].includes(code)) {
      const mode = fields[index + 1];
      const inputs = mode === '5' ? 1 : mode === '2' ? 3 : 0;
      const values = fields.slice(index + 2, index + 2 + inputs);
      if (
        !inputs ||
        values.length !== inputs ||
        values.some((value) => !value.length || Number(value) > 255)
      )
        return null;
      if (code !== 58) retained.push(String(code), String(mode), ...values);
      index += inputs + 1;
    } else if (
      [0, 7, 27, 39, 49].includes(code) ||
      (code >= 30 && code <= 37) ||
      (code >= 40 && code <= 47) ||
      (code >= 90 && code <= 97) ||
      (code >= 100 && code <= 107)
    ) {
      retained.push(String(code));
    }
  }
  return retained.length ? `\x1b[${retained.join(';')}m` : '';
}

/** Bounded read-only screen primitive (#1608): no PTY input, transport or domain authority. */
export class BoundedScreen {
  private terminal: Terminal | undefined;
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private readonly queue: Operation[] = [];
  private queuedBytes = 0;
  private queuedOperations = 0;
  private running = false;
  private idle: Promise<void> = Promise.resolve();
  private finishWrite: ((ok: boolean) => void) | undefined;
  private scanMode: ScanMode = 'text';
  private control = '';
  private stringKind: 'OSC' | 'APC' = 'OSC';
  private stringBytes = 0;
  private combiningBytes = 0;
  private cursorVisible = true;
  private defaultTabStops = true;
  private synchronizedOutput = false;
  private refusal: string | undefined;
  private detail: string | undefined;
  private cachedSnapshot: ScreenSnapshot | undefined;
  private historyRefused = false;
  private historyMarker: IMarker | undefined;
  private historyGeneration = 0;
  private historyRowsSeen = 0;
  private historyBytes = 0;
  private readonly history: Buffer[] = [];

  constructor(columns: number, rows: number) {
    if (!this.validSize(columns, rows)) {
      this.unsupported('initial geometry outside limits');
      return;
    }
    this.terminal = new Terminal({
      cols: columns,
      rows,
      scrollback: 1,
      allowProposedApi: true,
      disableStdin: true,
      logLevel: 'off',
    });
    this.terminal.onScroll(() => {
      if (this.historyRefused) return;
      try {
        this.recordScroll();
      } catch {
        // The callback is inside the emulator's parser. Retire as soon as the slice returns.
        this.historyRefused = true;
      }
    });
    this.terminal.parser.registerEscHandler({ final: 'c' }, () => {
      this.resetHistory();
      return false;
    });
    this.terminal.parser.registerCsiHandler({ intermediates: '!', final: 'p' }, () => {
      // DECSTR starts a new history generation and keeps the observer marker on the last row.
      this.resetHistory(true);
      return false;
    });
    this.terminal.parser.registerCsiHandler({ final: 'J' }, (params) => {
      // The emulator erases only the active buffer. Keep the normal buffer's marker
      // when erasing from the alternate screen so returning to normal cannot recopy its row.
      if (params[0] === 3) this.resetHistory(this.terminal?.buffer.active.type === 'alternate');
      return false;
    });
    if (this.terminal.unicode.activeVersion !== '6') this.unsupported('unexpected Unicode version');
    // Deliberately no onData/onBinary/title/link/clipboard sink or process reference.
  }

  get available(): boolean {
    return this.terminal !== undefined;
  }

  get reason(): string | undefined {
    return this.refusal;
  }

  /** Bounded protocol identifiers and failure descriptions only, never terminal content. */
  get unsupportedDetail(): string | undefined {
    return this.detail;
  }

  get pending(): Readonly<{ bytes: number; operations: number }> {
    return { bytes: this.queuedBytes, operations: this.queuedOperations };
  }

  observe(bytes: Uint8Array): boolean {
    if (!this.terminal) return false;
    if (!bytes.byteLength) return true;
    if (
      bytes.byteLength > SCREEN_LIMITS.queuedBytes - this.queuedBytes ||
      this.queuedOperations >= SCREEN_LIMITS.queuedOperations
    ) {
      this.retire('backpressure');
      return false;
    }
    this.queuedBytes += bytes.byteLength;
    this.queuedOperations++;
    this.cachedSnapshot = undefined;
    this.queue.push({ kind: 'output', bytes: new Uint8Array(bytes) });
    this.start();
    return true;
  }

  /** Geometry comes from the existing local PTY owner; this never resizes a PTY. */
  resize(columns: number, rows: number): boolean {
    if (!this.terminal) return false;
    if (!this.validSize(columns, rows)) {
      this.unsupported('resize geometry outside limits');
      return false;
    }
    if (this.queuedOperations >= SCREEN_LIMITS.queuedOperations) {
      this.unsupported('resize operation queue full');
      return false;
    }
    this.queuedOperations++;
    this.cachedSnapshot = undefined;
    this.queue.push({ kind: 'resize', columns, rows });
    this.start();
    return true;
  }

  whenIdle(): Promise<void> {
    return this.idle;
  }

  snapshot(): ScreenSnapshot | null {
    const terminal = this.terminal;
    if (!terminal || this.running || this.scanMode !== 'text' || this.synchronizedOutput)
      return null;
    if (this.cachedSnapshot) return this.cachedSnapshot;
    try {
      if (!this.validate(terminal)) return null;
      const active = terminal.buffer.active;
      const lines = Array.from({ length: terminal.rows }, (_, row) => {
        const line = active.getLine(active.viewportY + row);
        if (!line) throw new Error('missing row');
        return line.translateToString(true);
      });
      const result = {
        columns: terminal.cols,
        rows: terminal.rows,
        lines,
        cursor: this.cursorVisible
          ? { row: active.cursorY, column: Math.min(active.cursorX, terminal.cols - 1) }
          : null,
      };
      // Leave room for the later bounded wire envelope; this is not that wire codec.
      if (Buffer.byteLength(JSON.stringify(result)) > SCREEN_LIMITS.frameBytes - 1024) {
        this.unsupported('snapshot frame exceeds byte limit');
        return null;
      }
      Object.freeze(result.lines);
      if (result.cursor) Object.freeze(result.cursor);
      this.cachedSnapshot = Object.freeze(result);
      return this.cachedSnapshot;
    } catch {
      this.unsupported('snapshot projection failed');
      return null;
    }
  }

  picture(): readonly TerminalPictureRow[] | null {
    const terminal = this.terminal;
    if (!terminal || !this.snapshot()) return null;
    const active = terminal.buffer.active;
    try {
      const rows: TerminalPictureRow[] = [];
      let bytes = 2;
      let styled = true;
      for (let row = 0; row < terminal.rows; row++) {
        const line = active.getLine(active.viewportY + row);
        if (!line) throw new Error('Missing terminal row');
        const projected = projectRow(line, terminal.cols, styled);
        rows.push(projected);
        bytes += 1 + Buffer.byteLength(JSON.stringify(projected));
        if (styled && bytes > SCREEN_LIMITS.frameBytes - 1024) {
          styled = false;
          bytes = 2;
          for (const [index, styledRow] of rows.entries()) {
            const plain = defaultStyles(styledRow);
            rows[index] = plain;
            bytes += 1 + Buffer.byteLength(JSON.stringify(plain));
          }
        }
      }
      if (bytes > SCREEN_LIMITS.frameBytes - 1024) {
        this.unsupported('picture frame exceeds byte limit');
        return null;
      }
      return rows;
    } catch {
      this.unsupported('picture projection failed');
      return null;
    }
  }

  historyPosition(): TerminalHistoryPosition {
    return { generation: this.historyGeneration, before: this.historyRowsSeen };
  }

  page(
    position: TerminalHistoryPosition,
    count: number = SCREEN_LIMITS.pageRows,
  ): HistoryPage | null {
    const terminal = this.terminal;
    if (!terminal || this.running || this.scanMode !== 'text' || this.synchronizedOutput)
      return null;
    if (position.before > this.historyRowsSeen && position.generation === this.historyGeneration)
      return null;
    const oldest = this.historyRowsSeen - this.history.length;
    const expired =
      position.generation !== this.historyGeneration || (oldest > 0 && position.before <= oldest);
    const end = expired ? 0 : position.before;
    let start = end;
    let bytes = 2;
    let textBytes = 0;
    const lines: TerminalPictureRow[] = [];
    if (!expired) {
      while (start > oldest && lines.length < count) {
        const row = this.history[start - oldest - 1];
        if (!row) throw new Error('Missing retained terminal row');
        bytes += row.byteLength + 1;
        if (bytes > SCREEN_LIMITS.frameBytes - 1024) break;
        const projected = JSON.parse(row.toString('utf8')) as TerminalPictureRow;
        textBytes += Buffer.byteLength(projected.text);
        if (textBytes > SCREEN_LIMITS.textBytes) break;
        lines.push(projected);
        start--;
      }
    }
    return {
      generation: this.historyGeneration,
      start,
      end,
      expired: expired || (start === oldest && oldest > 0),
      earlier: !expired && start > oldest,
      columns: terminal.cols,
      lines: lines.reverse(),
    };
  }

  private resetHistory(keepMarker = false): void {
    this.historyGeneration++;
    this.historyRowsSeen = 0;
    this.historyBytes = 0;
    this.history.length = 0;
    if (!keepMarker) {
      this.historyMarker?.dispose();
      this.historyMarker = undefined;
    }
  }

  private recordScroll(): void {
    const terminal = this.terminal;
    if (
      !terminal ||
      terminal.buffer.active.type !== 'normal' ||
      terminal.buffer.active.baseY !== 1 ||
      this.historyMarker?.isDisposed === false
    )
      return;
    const normal = terminal.buffer.normal;
    const line = normal.getLine(0);
    if (!line) return;
    this.historyMarker = terminal.registerMarker(-1 - normal.cursorY);
    let projected = projectRow(line, terminal.cols);
    if (Buffer.byteLength(projected.text) > SCREEN_LIMITS.textBytes)
      throw new Error('Unsupported terminal history text');
    let row = Buffer.from(JSON.stringify(projected));
    if (row.length > SCREEN_LIMITS.frameBytes - 1024) {
      projected = defaultStyles(projected);
      row = Buffer.from(JSON.stringify(projected));
    }
    // Allow for each Buffer, its index, and allocator overhead as well as encoded content.
    const cost = row.byteLength + 192;
    this.historyRowsSeen++;
    while (
      this.history.length >= SCREEN_LIMITS.historyRows ||
      this.historyBytes + cost > SCREEN_LIMITS.historyBytes
    ) {
      const removed = this.history.shift();
      if (!removed) throw new Error('Unsupported terminal history row');
      this.historyBytes -= removed.byteLength + 192;
    }
    this.history.push(row);
    this.historyBytes += cost;
  }

  retire(reason = 'closed'): void {
    if (this.refusal === undefined) this.refusal = reason;
    const terminal = this.terminal;
    this.terminal = undefined;
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.queuedOperations = 0;
    this.control = '';
    this.cachedSnapshot = undefined;
    this.resetHistory();
    this.finishWrite?.(false);
    this.finishWrite = undefined;
    terminal?.dispose();
  }

  private validSize(columns: number, rows: number): boolean {
    return (
      Number.isSafeInteger(columns) &&
      columns >= 2 &&
      columns <= SCREEN_LIMITS.columns &&
      Number.isSafeInteger(rows) &&
      rows > 0 &&
      rows <= SCREEN_LIMITS.rows
    );
  }

  private start(): void {
    if (this.running) return;
    this.running = true;
    this.idle = this.run();
  }

  private async run(): Promise<void> {
    try {
      // A resize can drain synchronously; include output admitted before its
      // promise continuation in the same idle barrier.
      do {
        await this.drain();
      } while (this.terminal && this.queue.length);
    } catch {
      this.unsupported('emulator operation failed');
    } finally {
      this.running = false;
    }
  }

  private async drain(): Promise<void> {
    while (this.terminal && this.queue.length) {
      const operation = this.queue.shift();
      if (!operation) break;
      if (operation.kind === 'resize') {
        this.resetHistory();
        // Drop xterm's single observer row before resize can reflow it.
        const terminal = this.terminal;
        terminal.options.scrollback = 0;
        terminal.resize(operation.columns, operation.rows);
        terminal.options.scrollback = 1;
        this.resetHistory();
        if (!this.validate(this.terminal)) return;
      } else {
        for (
          let offset = 0;
          this.terminal && offset < operation.bytes.length;
          offset += SCREEN_LIMITS.sliceBytes
        ) {
          const end = Math.min(offset + SCREEN_LIMITS.sliceBytes, operation.bytes.length);
          let decoded: string;
          try {
            decoded = this.decoder.decode(operation.bytes.subarray(offset, end), { stream: true });
          } catch {
            this.unsupported('invalid UTF-8');
            return;
          }
          const text = this.filter(decoded);
          if (!this.terminal) return;
          if (text && !(await this.writeOne(this.terminal, text))) return;
          if (this.historyRefused) {
            this.unsupported('history projection failed');
            return;
          }
          if (this.terminal && !this.validate(this.terminal)) return;
          await Bun.sleep(0);
        }
        if (!this.terminal) return;
        this.queuedBytes -= operation.bytes.length;
      }
      this.queuedOperations--;
    }
  }

  private writeOne(terminal: Terminal, text: string): Promise<boolean> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.finishWrite = undefined;
        resolve(ok);
      };
      const timer = setTimeout(() => {
        finish(false);
        this.unsupported('emulator write deadline exceeded');
      }, SCREEN_LIMITS.parseDeadlineMs);
      this.finishWrite = finish;
      terminal.write(text, () => finish(this.terminal === terminal));
    });
  }

  private filter(text: string): string {
    const output: string[] = [];
    const columns = this.terminal?.cols ?? 1;
    const rows = this.terminal?.rows ?? 1;
    const cells = columns * rows;
    let work = 0;
    const maximumWork = Math.max(SCREEN_LIMITS.minimumWorkCells, 4 * cells);
    for (const character of text) {
      if (work > maximumWork) return this.unsupported('slice work limit exceeded');
      const code = character.codePointAt(0) ?? 0;
      if (this.scanMode === 'string' || this.scanMode === 'string-escape') {
        // Discard payloads in place under the existing ignored-metadata budget.
        this.stringBytes += Buffer.byteLength(character);
        if (this.stringBytes > SCREEN_LIMITS.ignoredOscBytes)
          return this.unsupported(`${this.stringKind} byte limit exceeded`);
        if (this.scanMode === 'string-escape') {
          if (character !== '\\') return this.unsupported(`invalid ${this.stringKind} terminator`);
          this.scanMode = 'text';
        } else if (code === 7 && this.stringKind === 'OSC') {
          this.scanMode = 'text';
        } else if (code === 27) this.scanMode = 'string-escape';
        else if (code < 0x20 || (code >= 0x7f && code <= 0x9f))
          return this.unsupported(`control code in ${this.stringKind} payload`);
        continue;
      }
      if (this.scanMode === 'apc-code') {
        if (character !== 'G') return this.unsupported('unrecognized APC selector');
        this.scanMode = 'string';
        continue;
      }
      if (this.scanMode === 'osc-code') {
        if (character === ';' && this.control) {
          if (!safeOsc.has(this.control))
            return this.unsupported(`unrecognized OSC ${this.control}`);
          this.control = '';
          this.scanMode = 'string';
          continue;
        }
        if (!/[0-9]/u.test(character) || this.control.length >= 4)
          return this.unsupported('invalid OSC selector');
        this.control += character;
        continue;
      }
      if (this.scanMode === 'escape') {
        if (character === '[') {
          this.scanMode = 'csi';
          this.control += character;
        } else if (character === ']' || character === '_') {
          this.scanMode = character === ']' ? 'osc-code' : 'apc-code';
          this.stringKind = character === ']' ? 'OSC' : 'APC';
          this.control = '';
          this.stringBytes = 0;
        } else if ('()*+#'.includes(character)) {
          this.scanMode = 'charset';
          this.control += character;
        } else if ('78cDEHM=>'.includes(character)) {
          output.push(this.control + character);
          work += character === 'c' ? 2 * cells : columns + rows;
          if (character === 'H') this.defaultTabStops = false;
          if (character === 'c') {
            this.cursorVisible = true;
            this.defaultTabStops = true;
            this.synchronizedOutput = false;
          }
          this.scanMode = 'text';
          this.control = '';
        } else {
          return this.unsupported(
            code >= 0x20 && code <= 0x7e
              ? `unrecognized ESC final 0x${code.toString(16)}`
              : 'invalid byte after ESC',
          );
        }
        continue;
      }
      if (this.scanMode === 'charset') {
        if (code < 0x30 || code > 0x7e) return this.unsupported('invalid ESC charset final');
        if (this.control === '\x1b#' ? character !== '8' : !'0AB'.includes(character)) {
          return this.unsupported('unsupported ESC charset or alignment control');
        }
        work += this.control === '\x1b#' ? cells : 1;
        output.push(this.control + character);
        this.control = '';
        this.scanMode = 'text';
        continue;
      }
      if (this.scanMode === 'csi') {
        if (this.control.length >= SCREEN_LIMITS.controlBytes)
          return this.unsupported('CSI byte limit exceeded');
        if (code < 0x20 || code > 0x7e) return this.unsupported('invalid byte in CSI');
        this.control += character;
        if (code >= 0x40) {
          const parameters = this.control.slice(2, -1);
          // DECST8C requests the default eight-column stops. The pinned emulator
          // already uses those stops unless ESC H or CSI g has changed them.
          const resetTabs = character === 'W' && parameters === '?5';
          if (resetTabs && !this.defaultTabStops)
            return this.unsupported('DECST8C after tab-stop changes');
          if (resetTabs || ignoredNegotiation(character, parameters)) {
            this.control = '';
            this.scanMode = 'text';
            continue;
          }
          if (!'@ABCDEFGH IJKLMPSTXZ`abcde fghlmnpqrstu'.includes(character))
            return this.unsupported(`unrecognized CSI final ${character}`);
          if (character === 'h' || character === 'l') {
            const privateMode = parameters.startsWith('?');
            if (!/^\??[0-9]+(?:;[0-9]+)*$/u.test(parameters))
              return this.unsupported('invalid CSI mode parameters');
            const modes = (privateMode ? parameters.slice(1) : parameters).split(';').map(Number);
            const supported = privateMode
              ? [
                  1, 6, 7, 12, 25, 45, 47, 66, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 1047, 1048,
                  1049, 2004, 2026,
                ]
              : [4, 20];
            if (modes.length > 32) return this.unsupported('CSI mode parameter limit exceeded');
            const unknown = modes.find(
              (mode) =>
                !supported.includes(mode) && !(privateMode && ignoredPrivateModes.has(mode)),
            );
            if (unknown !== undefined)
              return this.unsupported(
                `unsupported ${privateMode ? 'DEC' : 'ANSI'} mode ${unknown}`,
              );
            work += modes.reduce(
              (cost, mode) => cost + ([47, 1047, 1049].includes(mode) ? 2 * cells : 1),
              0,
            );
            if (privateMode && modes.includes(25)) {
              this.cursorVisible = character === 'h';
            }
            if (privateMode && modes.includes(2026)) {
              this.synchronizedOutput = character === 'h';
            }
            const retained = privateMode
              ? modes.filter((mode) => !ignoredPrivateModes.has(mode))
              : modes;
            if (retained.length)
              output.push(`\x1b[${privateMode ? '?' : ''}${retained.join(';')}${character}`);
          }
          // Project supported styles, but never expose text hidden by conceal.
          if (character === 'm') {
            const attributes = safeAttributes(parameters);
            if (attributes === false) return this.unsupported('SGR conceal');
            if (attributes === null)
              return this.unsupported('invalid or unsupported SGR parameters');
            if (attributes) output.push(attributes);
          }
          if (!'mncqthl'.includes(character)) {
            if (character === 'p' && parameters === '!') {
              work += cells;
              this.cursorVisible = true;
              this.synchronizedOutput = false;
            } else {
              if (!/^[0-9;]*$/u.test(parameters))
                return this.unsupported(`unsupported CSI ${character} parameters`);
              const counts = parameters.split(';').map(Number);
              if (counts.some((count) => count > SCREEN_LIMITS.columns))
                return this.unsupported(`CSI ${character} parameter exceeds limit`);
              // REP can copy a combined cell into otherwise uncharged private
              // line-map entries. Conservatively refuse it after joining input.
              if (character === 'b' && this.combiningBytes)
                return this.unsupported('CSI REP after joining input');
              if (character === 'g') this.defaultTabStops = false;
              work += 'JLMST'.includes(character)
                ? cells
                : '@KP X'.includes(character)
                  ? columns
                  : character === 'b'
                    ? counts[0] || 1
                    : 1;
            }
          }
          // Attributes were normalized above. Ignore terminal replies and window metadata.
          if (!'mncqthl'.includes(character)) output.push(this.control);
          this.control = '';
          this.scanMode = 'text';
        }
        continue;
      }
      if (code === 27) {
        this.scanMode = 'escape';
        this.control = character;
      } else if (code < 0x20) {
        if ([8, 9, 10, 11, 12, 13].includes(code)) {
          output.push(character);
          work += columns + rows;
        } else if (code !== 0 && code !== 7) {
          return this.unsupported(`unsupported C0 control U+${code.toString(16)}`);
        }
      } else if ((code >= 0x7f && code <= 0x9f) || misleading.test(character) || code === 0x200d) {
        return this.unsupported(`unsupported display control U+${code.toString(16)}`);
      } else {
        work++;
        if (joining.test(character)) {
          this.combiningBytes += Buffer.byteLength(character);
          if (this.combiningBytes > SCREEN_LIMITS.combiningBytes)
            return this.unsupported('cumulative joining byte limit exceeded');
        }
        output.push(character);
      }
    }
    if (work > maximumWork) return this.unsupported('slice work limit exceeded');
    return output.join('');
  }

  private unsupported(detail: string): '' {
    if (this.refusal === undefined) this.detail = detail;
    this.retire('unsupported_screen');
    return '';
  }

  private validate(terminal: Terminal): boolean {
    let cell = terminal.buffer.normal.getLine(0)?.getCell(0);
    if (!cell) return Boolean(this.unsupported('missing normal buffer cell'));
    for (const buffer of [terminal.buffer.normal, terminal.buffer.alternate]) {
      if (buffer.length > terminal.rows + (buffer.type === 'normal' ? 1 : 0))
        return Boolean(this.unsupported('buffer row limit exceeded'));
      let bytes = 0;
      for (let row = buffer.baseY; row < buffer.length; row++) {
        const line = buffer.getLine(row);
        if (!line || line.length !== terminal.cols)
          return Boolean(this.unsupported('buffer row geometry mismatch'));
        bytes += Buffer.byteLength(line.translateToString(true));
        if (bytes > SCREEN_LIMITS.textBytes)
          return Boolean(this.unsupported('buffer text byte limit exceeded'));
        for (let column = 0; column < terminal.cols; column++) {
          cell = line.getCell(column, cell);
          if (!cell) return Boolean(this.unsupported('missing buffer cell'));
          if (Buffer.byteLength(cell.getChars()) > SCREEN_LIMITS.cellBytes)
            return Boolean(this.unsupported('cell byte limit exceeded'));
        }
      }
    }
    return true;
  }
}
