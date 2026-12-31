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
export type ScreenScanMode =
  | 'text'
  | 'escape'
  | 'csi'
  | 'charset'
  | 'osc-code'
  | 'dcs-code'
  | 'apc-code'
  | 'string'
  | 'string-escape';
export type BoundedScreenState = 'live' | 'suspended' | 'retired';
export type BoundedScreenSuspendReason = 'backpressure' | 'geometry' | 'alt_exit';
export interface BoundedScreenOptions {
  readonly onSuspend?: (reason: BoundedScreenSuspendReason) => void;
  readonly onRecover?: () => void;
}
export interface ScreenFilterState {
  scanMode: ScreenScanMode;
  control: string;
  controlLength: number;
  csiLimitReported: boolean;
  stringKind: 'OSC' | 'APC' | 'DCS';
  stringBytes: number;
  stringLimitReported: boolean;
  oscCheck1337File: boolean;
  osc1337Prefix: string;
  normalCombiningBytes: number;
  altCombiningBytes: number;
  combiningBytes: number;
  currentCellBytes: number;
  lastCharCombined: boolean;
  concealed: boolean;
  activeBuffer: 'normal' | 'alternate';
  savedConcealedNormal: boolean;
  savedConcealedAlternate: boolean;
  repBlockedByConceal: boolean;
  cursorVisible: boolean;
  defaultTabStops: boolean;
  synchronizedOutput: boolean;
}
export interface ScreenScanMetrics {
  maxCombiningBytes: number;
  maxControlBytes: number;
  maxStringBytes: number;
}
export interface ScreenScanOptions {
  /** Return true to stop scanning immediately (retiring mode), false to record and continue (audit mode). */
  readonly onUnsupported: (detail: string, byteOffset: number) => boolean;
  /** Starting UTF-8 byte offset for reporting positions in onUnsupported. Defaults to 0. */
  readonly startByteOffset?: number;
  /** When false, skip building the output string (audit mode). Defaults to true. */
  readonly emitOutput?: boolean;
  /** Optional high-water marks updated in place during scanning. */
  readonly metrics?: ScreenScanMetrics;
  /** Invoked on ESC c (RIS) full reset. */
  readonly onFullReset?: () => void;
  /** Invoked before leaving alternate buffer (?47l/?1047l/?1049l); return true to stop scanning. */
  readonly onLeaveAltBuffer?: () => boolean;
}

export function validScreenSize(columns: number, rows: number): boolean {
  return (
    Number.isSafeInteger(columns) &&
    columns >= 2 &&
    columns <= SCREEN_LIMITS.columns &&
    Number.isSafeInteger(rows) &&
    rows > 0 &&
    rows <= SCREEN_LIMITS.rows
  );
}

export function createScreenFilterState(): ScreenFilterState {
  return {
    scanMode: 'text',
    control: '',
    controlLength: 0,
    csiLimitReported: false,
    stringKind: 'OSC',
    stringBytes: 0,
    stringLimitReported: false,
    oscCheck1337File: false,
    osc1337Prefix: '',
    normalCombiningBytes: 0,
    altCombiningBytes: 0,
    combiningBytes: 0,
    currentCellBytes: 0,
    lastCharCombined: false,
    concealed: false,
    activeBuffer: 'normal',
    savedConcealedNormal: false,
    savedConcealedAlternate: false,
    repBlockedByConceal: false,
    cursorVisible: true,
    defaultTabStops: true,
    synchronizedOutput: false,
  };
}

function saveConcealedState(state: ScreenFilterState): void {
  if (state.activeBuffer === 'alternate') state.savedConcealedAlternate = state.concealed;
  else state.savedConcealedNormal = state.concealed;
}

function restoreConcealedState(state: ScreenFilterState): void {
  state.concealed =
    state.activeBuffer === 'alternate' ? state.savedConcealedAlternate : state.savedConcealedNormal;
  if (state.concealed) state.repBlockedByConceal = true;
}

function resetCsiState(state: ScreenFilterState): void {
  state.control = '';
  state.controlLength = 0;
  state.csiLimitReported = false;
  state.scanMode = 'text';
}

function recoverStringSelector(
  state: ScreenFilterState,
  code: number,
  allowBel: boolean,
  metrics?: ScreenScanMetrics,
): void {
  state.control = '';
  state.controlLength = 0;
  state.oscCheck1337File = false;
  state.osc1337Prefix = '';
  if ((allowBel && code === 7) || code === 0x18 || code === 0x1a || code === 0x9c) {
    state.scanMode = 'text';
  } else if (code === 27) {
    state.stringBytes = 1;
    state.stringLimitReported = false;
    if (metrics && state.stringBytes > metrics.maxStringBytes)
      metrics.maxStringBytes = state.stringBytes;
    state.scanMode = 'string-escape';
  } else {
    state.scanMode = 'string';
  }
}

// Input and host-only non-layout DEC private modes are stripped before xterm.
// Alternate scroll, grapheme clustering, color-scheme and resize notifications
// are handled by the host. The snapshot keeps the pinned Unicode-6 cell widths.
const ignoredPrivateModes = new Set([
  8, 9, 1001, 1007, 1016, 1034, 1036, 1039, 1042, 1043, 2027, 2031, 2048, 7727,
]);
const nonDisplayPrivateModes = new Set([
  ...ignoredPrivateModes,
  1,
  12,
  66,
  1000,
  1002,
  1003,
  1004,
  1005,
  1006,
  1015,
  2004,
]);
const CURSOR_CLAMP_FINALS = new Set(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'd', 'f']);
const VERTICAL_CURSOR_FINALS = new Set(['A', 'B', 'E', 'F', 'd']);
const MAX_CLAMPED_CURSOR_PARAM = 999999;

// Exact Unicode-6 combining/zero-width ranges matching @xterm/headless 6.0.0 UnicodeV6.
const BMP_ZERO_WIDTH_RANGES: readonly (readonly [number, number])[] = [
  [768, 879],
  [1155, 1158],
  [1160, 1161],
  [1425, 1469],
  [1471, 1471],
  [1473, 1474],
  [1476, 1477],
  [1479, 1479],
  [1536, 1539],
  [1552, 1557],
  [1611, 1630],
  [1648, 1648],
  [1750, 1764],
  [1767, 1768],
  [1770, 1773],
  [1807, 1807],
  [1809, 1809],
  [1840, 1866],
  [1958, 1968],
  [2027, 2035],
  [2305, 2306],
  [2364, 2364],
  [2369, 2376],
  [2381, 2381],
  [2385, 2388],
  [2402, 2403],
  [2433, 2433],
  [2492, 2492],
  [2497, 2500],
  [2509, 2509],
  [2530, 2531],
  [2561, 2562],
  [2620, 2620],
  [2625, 2626],
  [2631, 2632],
  [2635, 2637],
  [2672, 2673],
  [2689, 2690],
  [2748, 2748],
  [2753, 2757],
  [2759, 2760],
  [2765, 2765],
  [2786, 2787],
  [2817, 2817],
  [2876, 2876],
  [2879, 2879],
  [2881, 2883],
  [2893, 2893],
  [2902, 2902],
  [2946, 2946],
  [3008, 3008],
  [3021, 3021],
  [3134, 3136],
  [3142, 3144],
  [3146, 3149],
  [3157, 3158],
  [3260, 3260],
  [3263, 3263],
  [3270, 3270],
  [3276, 3277],
  [3298, 3299],
  [3393, 3395],
  [3405, 3405],
  [3530, 3530],
  [3538, 3540],
  [3542, 3542],
  [3633, 3633],
  [3636, 3642],
  [3655, 3662],
  [3761, 3761],
  [3764, 3769],
  [3771, 3772],
  [3784, 3789],
  [3864, 3865],
  [3893, 3893],
  [3895, 3895],
  [3897, 3897],
  [3953, 3966],
  [3968, 3972],
  [3974, 3975],
  [3984, 3991],
  [3993, 4028],
  [4038, 4038],
  [4141, 4144],
  [4146, 4146],
  [4150, 4151],
  [4153, 4153],
  [4184, 4185],
  [4448, 4607],
  [4959, 4959],
  [5906, 5908],
  [5938, 5940],
  [5970, 5971],
  [6002, 6003],
  [6068, 6069],
  [6071, 6077],
  [6086, 6086],
  [6089, 6099],
  [6109, 6109],
  [6155, 6157],
  [6313, 6313],
  [6432, 6434],
  [6439, 6440],
  [6450, 6450],
  [6457, 6459],
  [6679, 6680],
  [6912, 6915],
  [6964, 6964],
  [6966, 6970],
  [6972, 6972],
  [6978, 6978],
  [7019, 7027],
  [7616, 7626],
  [7678, 7679],
  [8203, 8207],
  [8234, 8238],
  [8288, 8291],
  [8298, 8303],
  [8400, 8431],
  [12330, 12335],
  [12441, 12442],
  [43014, 43014],
  [43019, 43019],
  [43045, 43046],
  [64286, 64286],
  [65024, 65039],
  [65056, 65059],
  [65279, 65279],
  [65529, 65531],
];

const NON_BMP_ZERO_WIDTH_RANGES: readonly (readonly [number, number])[] = [
  [68097, 68099],
  [68101, 68102],
  [68108, 68111],
  [68152, 68154],
  [68159, 68159],
  [119143, 119145],
  [119155, 119170],
  [119173, 119179],
  [119210, 119213],
  [119362, 119364],
  [917505, 917505],
  [917536, 917631],
  [917760, 917999],
];

function inCodePointRanges(cp: number, ranges: readonly (readonly [number, number])[]): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const range = ranges[mid];
    if (!range) return false;
    if (cp > range[1]) low = mid + 1;
    else if (cp < range[0]) high = mid - 1;
    else return true;
  }
  return false;
}

/** Deterministic Unicode-6 cell width matching @xterm/headless 6.0.0 UnicodeV6. */
export function unicodeV6Width(cp: number): 0 | 1 | 2 {
  if (cp < 32) return 0;
  if (cp < 127) return 1;
  if (cp < 160) return 0;
  if (cp < 65536) {
    if (inCodePointRanges(cp, BMP_ZERO_WIDTH_RANGES)) return 0;
    if (
      (cp >= 4352 && cp <= 4447) ||
      cp === 9001 ||
      cp === 9002 ||
      (cp >= 11904 && cp <= 42191 && cp !== 12351) ||
      (cp >= 44032 && cp <= 55203) ||
      (cp >= 63744 && cp <= 64255) ||
      (cp >= 65040 && cp <= 65049) ||
      (cp >= 65072 && cp <= 65135) ||
      (cp >= 65280 && cp <= 65376) ||
      (cp >= 65504 && cp <= 65510)
    )
      return 2;
    return 1;
  }
  if (inCodePointRanges(cp, NON_BMP_ZERO_WIDTH_RANGES)) return 0;
  if ((cp >= 131072 && cp <= 196605) || (cp >= 196608 && cp <= 262141)) return 2;
  return 1;
}

// Wire-banned bidi controls and Unicode line/paragraph separators replaced with U+FFFD (OJC-2).
const replacedDisplayControl = /[\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u;
// Non-bidi format controls (Cf) dropped before xterm alongside U+200D, U+FE0E, U+FE0F, DEL, C0.
const formatControl = /\p{Cf}/u;

function ignoredNegotiation(final: string, parameters: string): boolean {
  if (final === 'u') {
    // Kitty query, push, pop and set. Unprefixed CSI u still restores the cursor.
    return /^(?:\?|[<>][0-9]{0,9}|=[0-9]{1,9}(?:;[123])?)$/u.test(parameters);
  }
  // xterm modifyOtherKeys and ANSI/DEC mode status queries have no display effect.
  if (final === 'm') return /^>4(?:;[012])?$/u.test(parameters);
  if (final === 'p') return /^\??[0-9]{1,9}\$$/u.test(parameters);
  // XTSMGRAPHICS read/reset/set requests have no display effect here because Sixel/ReGIS are refused.
  if (final === 'S') return /^\?[0-9]{1,4}(?:;[0-9]{1,4}){1,3}$/u.test(parameters);
  // XTSAVE/XTRESTORE only for non-empty lists of non-display input/host DEC modes.
  if ((final === 's' || final === 'r') && parameters.startsWith('?')) {
    if (!/^\?[0-9]+(?:;[0-9]+)*$/u.test(parameters)) return false;
    const modes = parameters.slice(1).split(';').map(Number);
    return modes.length <= 32 && modes.every((mode) => nonDisplayPrivateModes.has(mode));
  }
  return false;
}

interface ParsedAttributes {
  readonly sequence: string;
  readonly concealed: boolean;
  readonly sawConceal: boolean;
}

function safeAttributes(parameters: string, concealed: boolean): ParsedAttributes | null {
  if (!/^[0-9;:]*$/u.test(parameters)) return null;
  const fields = parameters.split(';');
  // The pinned parser accepts at most 32 parameters. Keep the same interpretation
  // for color operands and refuse ambiguous modes before forwarding any attributes.
  if (fields.length > 32) return null;
  const retained: string[] = [];
  let nextConcealed = concealed;
  let sawConceal = false;
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index] ?? '';
    if (field.includes(':')) {
      const parts = field.split(':');
      const head = parts[0] ?? '';
      if (!head.length) return null;
      const code = Number(head);
      if (code === 4) {
        const style = parts[1] ?? '';
        if (parts.length !== 2 || !style.length || Number(style) > 5) return null;
        continue;
      }
      if (code === 38 || code === 48 || code === 58) {
        const mode = parts[1] ?? '';
        if (mode === '5') {
          const color = parts[2] ?? '';
          if (parts.length !== 3 || !color.length || Number(color) > 255) return null;
          if (code !== 58) retained.push(String(code), '5', String(Number(color)));
          continue;
        }
        if (mode === '2') {
          let rgb: readonly string[];
          if (parts.length === 5) {
            rgb = [parts[2] ?? '', parts[3] ?? '', parts[4] ?? ''];
          } else if (parts.length === 6) {
            // Optional colorspace id at parts[2] may be empty or digits.
            rgb = [parts[3] ?? '', parts[4] ?? '', parts[5] ?? ''];
          } else {
            return null;
          }
          if (rgb.some((value) => !value.length || Number(value) > 255)) return null;
          if (code !== 58) retained.push(String(code), '2', ...rgb.map((v) => String(Number(v))));
          continue;
        }
        return null;
      }
      return null;
    }
    const code = Number(field);
    if (code === 8) {
      nextConcealed = true;
      sawConceal = true;
      continue;
    }
    if (code === 28) {
      nextConcealed = false;
      continue;
    }
    if (code === 0) {
      nextConcealed = false;
      retained.push('0');
      continue;
    }
    if (code === 38 || code === 48 || code === 58) {
      const mode = fields[index + 1];
      const inputs = mode === '5' ? 1 : mode === '2' ? 3 : 0;
      const values = fields.slice(index + 2, index + 2 + inputs);
      if (
        !inputs ||
        values.length !== inputs ||
        values.some((value) => !/^[0-9]+$/u.test(value) || Number(value) > 255)
      )
        return null;
      if (code !== 58)
        retained.push(String(code), String(mode), ...values.map((v) => String(Number(v))));
      index += inputs + 1;
    } else if (
      [7, 27, 39, 49].includes(code) ||
      (code >= 30 && code <= 37) ||
      (code >= 40 && code <= 47) ||
      (code >= 90 && code <= 97) ||
      (code >= 100 && code <= 107)
    ) {
      retained.push(String(code));
    }
  }
  if (retained.length > 32) return null;
  return {
    sequence: retained.length ? `\x1b[${retained.join(';')}m` : '',
    concealed: nextConcealed,
    sawConceal,
  };
}

/** Single source-of-truth stream scanner shared by BoundedScreen and the read-only auditor. */
export function scanScreenText(
  state: ScreenFilterState,
  text: string,
  columns: number,
  rows: number,
  options: ScreenScanOptions,
): string {
  const emitOutput = options.emitOutput ?? true;
  const output: string[] = [];
  const metrics = options.metrics;
  const onUnsupported = options.onUnsupported;
  const cells = columns * rows;
  let work = 0;
  let workExceededReported = false;
  let byteOffset = options.startByteOffset ?? 0;
  const maximumWork = Math.max(SCREEN_LIMITS.minimumWorkCells, 4 * cells);
  for (const character of text) {
    const currentOffset = byteOffset;
    const charBytes = Buffer.byteLength(character);
    byteOffset += charBytes;
    if (work > maximumWork && !workExceededReported) {
      if (onUnsupported('slice work limit exceeded', currentOffset)) return '';
      workExceededReported = true;
    }
    const code = character.codePointAt(0) ?? 0;
    if (state.scanMode === 'string' || state.scanMode === 'string-escape') {
      // Discard payloads in place under the existing ignored-metadata budget.
      state.stringBytes += charBytes;
      if (metrics && state.stringBytes > metrics.maxStringBytes)
        metrics.maxStringBytes = state.stringBytes;
      if (state.stringBytes > SCREEN_LIMITS.ignoredOscBytes && !state.stringLimitReported) {
        if (onUnsupported(`${state.stringKind} byte limit exceeded`, currentOffset)) return '';
        state.stringLimitReported = true;
      }
      if (state.scanMode === 'string-escape') {
        if (character !== '\\') {
          if (onUnsupported(`invalid ${state.stringKind} terminator`, currentOffset)) return '';
          state.oscCheck1337File = false;
          state.osc1337Prefix = '';
          if (code === 27 || '[]_P()*+#78cDEHM=>'.includes(character)) {
            state.scanMode = 'escape';
            state.control = '\x1b';
            state.controlLength = 1;
            if (code === 27) continue;
          } else {
            state.scanMode = 'text';
            state.control = '';
            state.controlLength = 0;
            continue;
          }
        } else {
          state.oscCheck1337File = false;
          state.osc1337Prefix = '';
          state.scanMode = 'text';
          continue;
        }
      } else if (code === 7 && state.stringKind === 'OSC') {
        state.oscCheck1337File = false;
        state.osc1337Prefix = '';
        state.scanMode = 'text';
        continue;
      } else if (code === 27) {
        state.scanMode = 'string-escape';
        continue;
      } else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
        if (onUnsupported(`control code in ${state.stringKind} payload`, currentOffset)) return '';
        if (code === 0x18 || code === 0x1a || code === 0x9c) {
          state.oscCheck1337File = false;
          state.osc1337Prefix = '';
          state.scanMode = 'text';
        }
        continue;
      } else if (state.oscCheck1337File) {
        state.osc1337Prefix += character;
        if (state.osc1337Prefix === 'File=') {
          if (onUnsupported('unsupported OSC 1337 File', currentOffset)) return '';
          state.oscCheck1337File = false;
          state.osc1337Prefix = '';
        } else if (!'File='.startsWith(state.osc1337Prefix)) {
          state.oscCheck1337File = false;
          state.osc1337Prefix = '';
        }
        continue;
      } else {
        continue;
      }
    }
    if (state.scanMode === 'apc-code') {
      if (character !== 'G') {
        if (onUnsupported('unrecognized APC selector', currentOffset)) return '';
        recoverStringSelector(state, code, false, metrics);
        continue;
      }
      state.scanMode = 'string';
      continue;
    }
    if (state.scanMode === 'dcs-code') {
      if (!state.control) {
        if (character === '+' || character === '$') {
          state.control = character;
          continue;
        }
        if (onUnsupported('unrecognized DCS selector', currentOffset)) return '';
        recoverStringSelector(state, code, false, metrics);
        continue;
      }
      if (character !== 'q') {
        if (onUnsupported('unrecognized DCS selector', currentOffset)) return '';
        recoverStringSelector(state, code, false, metrics);
        continue;
      }
      state.control = '';
      state.scanMode = 'string';
      continue;
    }
    if (state.scanMode === 'osc-code') {
      if (character === ';' && state.control) {
        state.oscCheck1337File = Number(state.control) === 1337;
        state.osc1337Prefix = '';
        state.control = '';
        state.scanMode = 'string';
        continue;
      }
      if (code === 7 && state.control) {
        state.control = '';
        state.scanMode = 'text';
        continue;
      }
      if (code === 27 && state.control) {
        state.control = '';
        state.stringBytes = 1;
        state.stringLimitReported = false;
        if (metrics && state.stringBytes > metrics.maxStringBytes)
          metrics.maxStringBytes = state.stringBytes;
        state.oscCheck1337File = false;
        state.osc1337Prefix = '';
        state.scanMode = 'string-escape';
        continue;
      }
      if (!/[0-9]/u.test(character) || state.control.length >= 5) {
        if (onUnsupported('invalid OSC selector', currentOffset)) return '';
        recoverStringSelector(state, code, true, metrics);
        continue;
      }
      state.control += character;
      continue;
    }
    if (state.scanMode === 'escape') {
      if (character === '[') {
        state.scanMode = 'csi';
        state.control += character;
        state.controlLength = state.control.length;
        state.csiLimitReported = false;
        if (metrics && state.controlLength > metrics.maxControlBytes)
          metrics.maxControlBytes = state.controlLength;
      } else if (character === ']' || character === '_' || character === 'P') {
        state.scanMode =
          character === ']' ? 'osc-code' : character === '_' ? 'apc-code' : 'dcs-code';
        state.stringKind = character === ']' ? 'OSC' : character === '_' ? 'APC' : 'DCS';
        state.control = '';
        state.controlLength = 0;
        state.stringBytes = 0;
        state.stringLimitReported = false;
        state.oscCheck1337File = false;
        state.osc1337Prefix = '';
      } else if ('()*+#'.includes(character)) {
        state.scanMode = 'charset';
        state.control += character;
        state.controlLength = state.control.length;
      } else if ('78cDEHM=>'.includes(character)) {
        if (emitOutput) output.push(state.control + character);
        state.currentCellBytes = 0;
        state.lastCharCombined = false;
        work += character === 'c' ? 2 * cells : columns + rows;
        if (character === 'H') state.defaultTabStops = false;
        if (character === '7') saveConcealedState(state);
        if (character === '8') restoreConcealedState(state);
        if (character === 'c') {
          state.cursorVisible = true;
          state.defaultTabStops = true;
          state.synchronizedOutput = false;
          state.activeBuffer = 'normal';
          state.concealed = false;
          state.savedConcealedNormal = false;
          state.savedConcealedAlternate = false;
          state.repBlockedByConceal = false;
          state.normalCombiningBytes = 0;
          state.altCombiningBytes = 0;
          state.combiningBytes = 0;
          options.onFullReset?.();
        }
        state.scanMode = 'text';
        state.control = '';
        state.controlLength = 0;
      } else {
        const detail =
          code >= 0x20 && code <= 0x7e
            ? `unrecognized ESC final 0x${code.toString(16)}`
            : 'invalid byte after ESC';
        if (onUnsupported(detail, currentOffset)) return '';
        if (code === 27) {
          state.control = character;
          state.controlLength = 1;
        } else {
          state.scanMode = 'text';
          state.control = '';
          state.controlLength = 0;
        }
      }
      continue;
    }
    if (state.scanMode === 'charset') {
      if (code < 0x30 || code > 0x7e) {
        if (onUnsupported('invalid ESC charset final', currentOffset)) return '';
        if (code === 27) {
          state.scanMode = 'escape';
          state.control = character;
          state.controlLength = 1;
        } else {
          state.control = '';
          state.controlLength = 0;
          state.scanMode = 'text';
        }
        continue;
      }
      if (state.control === '\x1b#' ? character !== '8' : !'0AB'.includes(character)) {
        if (onUnsupported('unsupported ESC charset or alignment control', currentOffset)) return '';
        state.control = '';
        state.controlLength = 0;
        state.scanMode = 'text';
        continue;
      }
      work += state.control === '\x1b#' ? cells : 1;
      if (emitOutput) output.push(state.control + character);
      state.currentCellBytes = 0;
      state.lastCharCombined = false;
      state.control = '';
      state.controlLength = 0;
      state.scanMode = 'text';
      continue;
    }
    if (state.scanMode === 'csi') {
      if (state.controlLength >= SCREEN_LIMITS.controlBytes) {
        if (!state.csiLimitReported) {
          if (onUnsupported('CSI byte limit exceeded', currentOffset)) return '';
          state.csiLimitReported = true;
        }
        if (code < 0x20 || code > 0x7e) {
          if (onUnsupported('invalid byte in CSI', currentOffset)) return '';
          if (code === 27) {
            state.scanMode = 'escape';
            state.control = character;
            state.controlLength = 1;
            state.csiLimitReported = false;
          } else {
            resetCsiState(state);
          }
        } else {
          state.controlLength++;
          if (metrics && state.controlLength > metrics.maxControlBytes)
            metrics.maxControlBytes = state.controlLength;
          if (code >= 0x40) resetCsiState(state);
        }
        continue;
      }
      if (code < 0x20 || code > 0x7e) {
        if (onUnsupported('invalid byte in CSI', currentOffset)) return '';
        if (code === 27) {
          state.scanMode = 'escape';
          state.control = character;
          state.controlLength = 1;
          state.csiLimitReported = false;
        } else {
          resetCsiState(state);
        }
        continue;
      }
      state.control += character;
      state.controlLength = state.control.length;
      if (metrics && state.controlLength > metrics.maxControlBytes)
        metrics.maxControlBytes = state.controlLength;
      if (code >= 0x40) {
        const parameters = state.control.slice(2, -1);
        // DECST8C requests the default eight-column stops. The pinned emulator
        // already uses those stops unless ESC H or CSI g has changed them.
        const resetTabs = character === 'W' && parameters === '?5';
        if (resetTabs && !state.defaultTabStops) {
          if (onUnsupported('DECST8C after tab-stop changes', currentOffset)) return '';
          resetCsiState(state);
          continue;
        }
        if (resetTabs || ignoredNegotiation(character, parameters)) {
          resetCsiState(state);
          continue;
        }
        if (!'@ABCDEFGH IJKLMPSTXZ`abcde fghlmnpqrstu'.includes(character)) {
          if (onUnsupported(`unrecognized CSI final ${character}`, currentOffset)) return '';
          resetCsiState(state);
          continue;
        }
        if (character === 'h' || character === 'l') {
          const privateMode = parameters.startsWith('?');
          if (!/^\??[0-9]+(?:;[0-9]+)*$/u.test(parameters)) {
            if (onUnsupported('invalid CSI mode parameters', currentOffset)) return '';
            resetCsiState(state);
            continue;
          }
          const modes = (privateMode ? parameters.slice(1) : parameters).split(';').map(Number);
          const supported = privateMode
            ? [
                1, 6, 7, 12, 25, 45, 47, 66, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 1047, 1048,
                1049, 2004, 2026,
              ]
            : [4, 20];
          if (modes.length > 32) {
            if (onUnsupported('CSI mode parameter limit exceeded', currentOffset)) return '';
            resetCsiState(state);
            continue;
          }
          const unknown = modes.find(
            (mode) => !supported.includes(mode) && !(privateMode && ignoredPrivateModes.has(mode)),
          );
          if (unknown !== undefined) {
            if (
              onUnsupported(
                `unsupported ${privateMode ? 'DEC' : 'ANSI'} mode ${unknown}`,
                currentOffset,
              )
            )
              return '';
            resetCsiState(state);
            continue;
          }
          work += modes.reduce(
            (cost, mode) => cost + ([47, 1047, 1049].includes(mode) ? 2 * cells : 1),
            0,
          );
          if (privateMode) {
            const set = character === 'h';
            for (const mode of modes) {
              if (mode === 25) state.cursorVisible = set;
              else if (mode === 2026) state.synchronizedOutput = set;
              else if (mode === 47 || mode === 1047) {
                if (set) {
                  if (state.activeBuffer !== 'alternate') {
                    state.altCombiningBytes = 0;
                    state.combiningBytes = state.normalCombiningBytes;
                  }
                  state.activeBuffer = 'alternate';
                } else {
                  if (options.onLeaveAltBuffer?.()) {
                    resetCsiState(state);
                    return '';
                  }
                  state.activeBuffer = 'normal';
                }
              } else if (mode === 1048) {
                if (set) saveConcealedState(state);
                else restoreConcealedState(state);
              } else if (mode === 1049) {
                if (set) {
                  saveConcealedState(state);
                  if (state.activeBuffer !== 'alternate') {
                    state.altCombiningBytes = 0;
                    state.combiningBytes = state.normalCombiningBytes;
                  }
                  state.activeBuffer = 'alternate';
                } else {
                  if (options.onLeaveAltBuffer?.()) {
                    resetCsiState(state);
                    return '';
                  }
                  state.activeBuffer = 'normal';
                  restoreConcealedState(state);
                }
              }
            }
          }
          const retained = privateMode
            ? modes.filter((mode) => !ignoredPrivateModes.has(mode))
            : modes;
          if (retained.length) {
            state.currentCellBytes = 0;
            state.lastCharCombined = false;
            if (emitOutput)
              output.push(`\x1b[${privateMode ? '?' : ''}${retained.join(';')}${character}`);
          }
        }
        // Project supported styles; track SGR conceal pre-xterm and never forward SGR 8.
        if (character === 'm') {
          const attributes = safeAttributes(parameters, state.concealed);
          if (attributes === null) {
            if (onUnsupported('invalid or unsupported SGR parameters', currentOffset)) return '';
            resetCsiState(state);
            continue;
          }
          state.concealed = attributes.concealed;
          if (attributes.sawConceal || state.concealed) state.repBlockedByConceal = true;
          if (attributes.sequence) {
            state.currentCellBytes = 0;
            state.lastCharCombined = false;
            if (emitOutput) output.push(attributes.sequence);
          }
        }
        if (!'mncqthl'.includes(character)) {
          let emitted = state.control;
          if (character === 'p' && parameters === '!') {
            work += cells;
            state.cursorVisible = true;
            state.synchronizedOutput = false;
            state.concealed = false;
            if (state.activeBuffer === 'alternate') state.savedConcealedAlternate = false;
            else state.savedConcealedNormal = false;
            state.repBlockedByConceal = false;
          } else {
            if (!/^[0-9;]*$/u.test(parameters)) {
              if (onUnsupported(`unsupported CSI ${character} parameters`, currentOffset))
                return '';
              resetCsiState(state);
              continue;
            }
            const rawParts = parameters.split(';');
            const counts = rawParts.map(Number);
            if (CURSOR_CLAMP_FINALS.has(character)) {
              if (counts.some((count) => count > MAX_CLAMPED_CURSOR_PARAM)) {
                if (onUnsupported(`CSI ${character} parameter exceeds limit`, currentOffset))
                  return '';
                resetCsiState(state);
                continue;
              }
              if (emitOutput) {
                const clamped = rawParts.map((part, index) => {
                  if (!part.length) return '';
                  const value = Number(part);
                  const limit =
                    character === 'H' || character === 'f'
                      ? index === 0
                        ? SCREEN_LIMITS.rows
                        : SCREEN_LIMITS.columns
                      : VERTICAL_CURSOR_FINALS.has(character)
                        ? SCREEN_LIMITS.rows
                        : SCREEN_LIMITS.columns;
                  return String(Math.min(value, limit));
                });
                emitted = `\x1b[${clamped.join(';')}${character}`;
              }
            } else if (counts.some((count) => count > SCREEN_LIMITS.columns)) {
              if (onUnsupported(`CSI ${character} parameter exceeds limit`, currentOffset))
                return '';
              resetCsiState(state);
              continue;
            }
            if (character === 'g') state.defaultTabStops = false;
            if (character === 's') saveConcealedState(state);
            if (character === 'u') restoreConcealedState(state);
            const repeatCount = character === 'b' ? counts[0] || 1 : 0;
            work += 'JLMST'.includes(character)
              ? cells
              : '@KP X'.includes(character)
                ? columns
                : character === 'b'
                  ? repeatCount
                  : 1;
            // REP copies the last emitted cell; suppress it when the last cell is combined
            // or blocked by conceal so _combined maps can never grow without charge.
            if (character === 'b') {
              if (state.concealed) {
                emitted = ' '.repeat(repeatCount);
              } else if (state.repBlockedByConceal || state.lastCharCombined) {
                emitted = '';
              }
            }
          }
          // Attributes were normalized above. Ignore terminal replies and window metadata.
          if (emitted) {
            if (character === 'b') {
              if (state.concealed) {
                state.currentCellBytes = 1;
                state.lastCharCombined = false;
              }
            } else {
              state.currentCellBytes = 0;
              state.lastCharCombined = false;
            }
            if (emitOutput) output.push(emitted);
          }
        }
        resetCsiState(state);
      }
      continue;
    }
    if (code === 27) {
      state.scanMode = 'escape';
      state.control = character;
      state.controlLength = 1;
    } else if (code < 0x20) {
      if ([8, 9, 10, 11, 12, 13].includes(code)) {
        if (emitOutput) output.push(character);
        state.currentCellBytes = 0;
        state.lastCharCombined = false;
        work += columns + rows;
      } else {
        // Tier 2 (OJC-2): drop unexpected non-display C0 controls cleanly.
        work++;
      }
    } else if (code === 0x7f || code === 0x200d || code === 0xfe0e || code === 0xfe0f) {
      // Tier 2 (OJC-2): drop DEL, ZWJ, and emoji variation selectors cleanly.
      work++;
    } else if ((code >= 0x80 && code <= 0x9f) || replacedDisplayControl.test(character)) {
      // Tier 2 (OJC-2): replace C1, bidi controls, and U+2028/U+2029 with safe U+FFFD (width 1).
      work++;
      if (state.concealed) {
        state.repBlockedByConceal = true;
        state.currentCellBytes = 1;
        state.lastCharCombined = false;
        if (emitOutput) output.push(' ');
      } else {
        state.repBlockedByConceal = false;
        state.currentCellBytes = 3;
        state.lastCharCombined = false;
        if (emitOutput) output.push('\ufffd');
      }
    } else if (formatControl.test(character)) {
      // Tier 2 (OJC-2): drop remaining non-bidi Cf format controls cleanly.
      work++;
    } else {
      work++;
      const width = unicodeV6Width(code);
      if (state.concealed) {
        state.repBlockedByConceal = true;
        if (width === 1) {
          state.currentCellBytes = 1;
          state.lastCharCombined = false;
          if (emitOutput) output.push(' ');
        } else if (width === 2) {
          state.currentCellBytes = 1;
          state.lastCharCombined = false;
          if (emitOutput) output.push('  ');
        }
      } else if (width === 0) {
        // Tier 2 (C5/M2): enforce 64 B cell and 2048 B buffer budgets by dropping excess marks.
        if (
          state.currentCellBytes + charBytes > SCREEN_LIMITS.cellBytes ||
          state.combiningBytes + charBytes > SCREEN_LIMITS.combiningBytes
        ) {
          continue;
        }
        state.currentCellBytes += charBytes;
        if (state.activeBuffer === 'alternate') state.altCombiningBytes += charBytes;
        else state.normalCombiningBytes += charBytes;
        state.combiningBytes = state.normalCombiningBytes + state.altCombiningBytes;
        if (metrics && state.combiningBytes > metrics.maxCombiningBytes)
          metrics.maxCombiningBytes = state.combiningBytes;
        state.lastCharCombined = true;
        if (emitOutput) output.push(character);
      } else {
        state.repBlockedByConceal = false;
        state.currentCellBytes = charBytes;
        state.lastCharCombined = false;
        if (emitOutput) output.push(character);
      }
    }
  }
  if (work > maximumWork && !workExceededReported) {
    if (onUnsupported('slice work limit exceeded', byteOffset)) return '';
  }
  return emitOutput ? output.join('') : '';
}

type RecoveryScanMode =
  | 'text'
  | 'escape'
  | 'csi'
  | 'charset'
  | 'osc'
  | 'dcs'
  | 'apc'
  | 'str'
  | 'string-escape';

interface RecoveryScannerState {
  mode: RecoveryScanMode;
  control: string;
  controlOverflow: boolean;
  stringKind: 'osc' | 'dcs' | 'apc' | 'str';
  sawExplicitSgrReset: boolean;
  seenClear2J: boolean;
  seenCursorHome: boolean;
  bridge: string;
  bridgeHasSyncStart: boolean;
  inSyncOutput: boolean;
}

const recoveryEncoder = new TextEncoder();

function createRecoveryScannerState(): RecoveryScannerState {
  return {
    mode: 'text',
    control: '',
    controlOverflow: false,
    stringKind: 'osc',
    sawExplicitSgrReset: false,
    seenClear2J: false,
    seenCursorHome: false,
    bridge: '',
    bridgeHasSyncStart: false,
    inSyncOutput: false,
  };
}

function resetRecoveryBridge(state: RecoveryScannerState): void {
  state.seenClear2J = false;
  state.seenCursorHome = false;
  state.bridge = '';
  state.bridgeHasSyncStart = false;
}

function isRecoveryCursorHome(final: string, parameters: string): boolean {
  if (final !== 'H' && final !== 'f') return false;
  if (!parameters.length) return true;
  if (!/^[0-9;]*$/u.test(parameters)) return false;
  const parts = parameters.split(';');
  if (parts.length > 2) return false;
  const row = Number(parts[0] ?? '');
  const col = Number(parts[1] ?? '');
  return (row === 0 || row === 1) && (col === 0 || col === 1);
}

function isRecoveryClear2J(final: string, parameters: string): boolean {
  return final === 'J' && /^[0-9]+$/u.test(parameters) && Number(parameters) === 2;
}

function isRecoveryClear3J(final: string, parameters: string): boolean {
  return final === 'J' && /^[0-9]+$/u.test(parameters) && Number(parameters) === 3;
}

function isRecoveryBridgeSgrReset(final: string, parameters: string): boolean {
  return (
    final === 'm' &&
    (parameters === '' ||
      (/^[0-9]+$/u.test(parameters) && (Number(parameters) === 0 || Number(parameters) === 28)))
  );
}

function isRecoverySyncStart(final: string, parameters: string): boolean {
  return final === 'h' && /^\?[0-9]+$/u.test(parameters) && Number(parameters.slice(1)) === 2026;
}

/** Bounded read-only screen primitive (#1608): no PTY input, transport or domain authority. */
export class BoundedScreen {
  private terminal: Terminal | undefined;
  private screenState: BoundedScreenState = 'live';
  private suspendReason: BoundedScreenSuspendReason | undefined;
  private lastSize: { cols: number; rows: number };
  private readonly onSuspend: ((reason: BoundedScreenSuspendReason) => void) | undefined;
  private readonly onRecover: (() => void) | undefined;
  private decoder = new TextDecoder('utf-8', { fatal: true });
  private suspendedDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  private suspendedPendingUtf8Bytes = 0;
  private skipLeadingContinuationBytes = 0;
  private recoveryScanner: RecoveryScannerState = createRecoveryScannerState();
  private recoveringAltOnly = false;
  private readonly queue: Operation[] = [];
  private queuedBytes = 0;
  private queuedOperations = 0;
  private running = false;
  private idle: Promise<void> = Promise.resolve();
  private finishWrite: ((ok: boolean) => void) | undefined;
  private filterState: ScreenFilterState = createScreenFilterState();
  private combiningBytes = 0;
  private refusal: string | undefined;
  private detail: string | undefined;
  private cachedSnapshot: ScreenSnapshot | undefined;
  private historyRefused = false;
  private historyMarker: IMarker | undefined;
  private historyGeneration = 0;
  private historyRowsSeen = 0;
  private historyBytes = 0;
  private readonly history: Buffer[] = [];

  constructor(columns: number, rows: number, options?: BoundedScreenOptions) {
    this.lastSize = { cols: columns, rows };
    this.onSuspend = options?.onSuspend;
    this.onRecover = options?.onRecover;
    if (!validScreenSize(columns, rows)) {
      this.screenState = 'suspended';
      this.suspendReason = 'geometry';
      this.refusal = 'geometry';
      this.skipLeadingContinuationBytes = 3;
      return;
    }
    this.mountTerminal(columns, rows);
    // Deliberately no onData/onBinary/title/link/clipboard sink or process reference.
  }

  private mountTerminal(columns: number, rows: number): boolean {
    const terminal = new Terminal({
      cols: columns,
      rows,
      scrollback: 1,
      allowProposedApi: true,
      disableStdin: true,
      logLevel: 'off',
    });
    terminal.onScroll(() => {
      if (this.terminal !== terminal || this.historyRefused) return;
      try {
        this.recordScroll();
      } catch {
        // The callback is inside the emulator's parser. Retire as soon as the slice returns.
        this.historyRefused = true;
      }
    });
    terminal.parser.registerEscHandler({ final: 'c' }, () => {
      if (this.terminal === terminal) this.resetHistory();
      return false;
    });
    terminal.parser.registerCsiHandler({ intermediates: '!', final: 'p' }, () => {
      // DECSTR starts a new history generation and keeps the observer marker on the last row.
      if (this.terminal === terminal) this.resetHistory(true);
      return false;
    });
    terminal.parser.registerCsiHandler({ final: 'J' }, (params) => {
      // The emulator erases only the active buffer. Keep the normal buffer's marker
      // when erasing from the alternate screen so returning to normal cannot recopy its row.
      if (this.terminal === terminal && params[0] === 3)
        this.resetHistory(terminal.buffer.active.type === 'alternate');
      return false;
    });
    if (terminal.unicode.activeVersion !== '6') {
      terminal.dispose();
      this.unsupported('unexpected Unicode version');
      return false;
    }
    this.terminal = terminal;
    this.screenState = 'live';
    this.suspendReason = undefined;
    this.refusal = undefined;
    return true;
  }

  get state(): BoundedScreenState {
    return this.screenState;
  }

  get available(): boolean {
    return this.screenState === 'live' && this.terminal !== undefined;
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
    if (this.screenState === 'retired') return false;
    if (this.screenState === 'suspended') {
      if (!bytes.byteLength) return false;
      if (!validScreenSize(this.lastSize.cols, this.lastSize.rows)) return false;
      return this.scanSuspendedAndRecover(bytes);
    }
    if (!this.terminal) return false;
    if (!bytes.byteLength) return true;
    if (
      bytes.byteLength > SCREEN_LIMITS.queuedBytes - this.queuedBytes ||
      this.queuedOperations >= SCREEN_LIMITS.queuedOperations
    ) {
      this.suspend('backpressure');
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
    if (this.screenState === 'retired') return false;
    const wasValid = validScreenSize(this.lastSize.cols, this.lastSize.rows);
    this.lastSize = { cols: columns, rows };
    if (!validScreenSize(columns, rows)) {
      this.suspend('geometry');
      return false;
    }
    if (this.screenState === 'suspended') {
      if (!wasValid) {
        this.suspendedDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
        this.suspendedPendingUtf8Bytes = 0;
        this.skipLeadingContinuationBytes = 3;
        this.recoveryScanner = createRecoveryScannerState();
      }
      return false;
    }
    if (!this.terminal) return false;
    if (this.queuedOperations >= SCREEN_LIMITS.queuedOperations) {
      this.suspend('backpressure');
      return false;
    }
    this.queuedOperations++;
    this.cachedSnapshot = undefined;
    this.queue.push({ kind: 'resize', columns, rows });
    this.start();
    return true;
  }

  /**
   * Recoverably suspend capture for transient backpressure or out-of-range geometry.
   * Disposes xterm immediately to O(1) zero-buffer memory until a verifiable full reset arrives.
   */
  suspend(reason: BoundedScreenSuspendReason): void {
    if (this.screenState === 'retired') return;
    const wasLive = this.screenState === 'live';
    this.screenState = 'suspended';
    this.suspendReason = reason;
    this.refusal = reason;
    this.recoveringAltOnly = false;
    const terminal = this.terminal;
    this.terminal = undefined;
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.queuedOperations = 0;
    this.cachedSnapshot = undefined;
    this.historyRefused = false;
    this.resetHistory();
    this.decoder = new TextDecoder('utf-8', { fatal: true });
    this.suspendedDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    this.suspendedPendingUtf8Bytes = 0;
    this.skipLeadingContinuationBytes = 3;
    this.filterState = createScreenFilterState();
    this.combiningBytes = 0;
    this.recoveryScanner = createRecoveryScannerState();
    this.finishWrite?.(false);
    this.finishWrite = undefined;
    terminal?.dispose();
    if (wasLive) this.onSuspend?.(reason);
  }

  private currentState(): BoundedScreenState {
    return this.screenState;
  }

  private tryRecover(prefix: string, tail: Uint8Array, altOnly: boolean): boolean {
    if (this.currentState() !== 'suspended') return false;
    const prefixBytes = recoveryEncoder.encode(prefix);
    const totalLength = prefixBytes.byteLength + tail.byteLength;
    if (totalLength > SCREEN_LIMITS.queuedBytes) return false;
    const combined = new Uint8Array(totalLength);
    combined.set(prefixBytes, 0);
    combined.set(tail, prefixBytes.byteLength);
    this.decoder = new TextDecoder('utf-8', { fatal: true });
    this.suspendedDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    this.suspendedPendingUtf8Bytes = 0;
    this.skipLeadingContinuationBytes = 0;
    this.filterState = createScreenFilterState();
    this.combiningBytes = 0;
    this.recoveryScanner = createRecoveryScannerState();
    this.cachedSnapshot = undefined;
    this.historyRefused = false;
    this.resetHistory();
    this.recoveringAltOnly = altOnly;
    if (!this.mountTerminal(this.lastSize.cols, this.lastSize.rows)) return false;
    this.queuedBytes = combined.byteLength;
    this.queuedOperations = 1;
    this.queue.push({ kind: 'output', bytes: combined });
    this.onRecover?.();
    if (this.currentState() !== 'live') return false;
    this.start();
    return this.currentState() === 'live';
  }

  private scanSuspendedAndRecover(bytes: Uint8Array): boolean {
    let start = 0;
    if (this.skipLeadingContinuationBytes > 0) {
      while (
        start < bytes.byteLength &&
        this.skipLeadingContinuationBytes > 0 &&
        ((bytes[start] ?? 0) & 0xc0) === 0x80
      ) {
        start++;
        this.skipLeadingContinuationBytes--;
      }
      if (start < bytes.byteLength && ((bytes[start] ?? 0) & 0xc0) !== 0x80) {
        this.skipLeadingContinuationBytes = 0;
      }
      if (start >= bytes.byteLength) return false;
    }

    const s = this.recoveryScanner;
    for (let offset = start; offset < bytes.byteLength; offset += SCREEN_LIMITS.sliceBytes) {
      const end = Math.min(offset + SCREEN_LIMITS.sliceBytes, bytes.byteLength);
      const slice = bytes.subarray(offset, end);
      let decoded: string;
      try {
        decoded = this.suspendedDecoder.decode(slice, { stream: true });
      } catch {
        this.unsupported('invalid UTF-8');
        return false;
      }
      let bytePos = -this.suspendedPendingUtf8Bytes;
      for (const character of decoded) {
        bytePos += Buffer.byteLength(character);
        const code = character.codePointAt(0) ?? 0;

        if (
          s.mode === 'osc' ||
          s.mode === 'dcs' ||
          s.mode === 'apc' ||
          s.mode === 'str' ||
          s.mode === 'string-escape'
        ) {
          if (code === 0x18 || code === 0x1a || code === 0x9c) {
            resetRecoveryBridge(s);
            s.mode = 'text';
          } else if (s.mode === 'string-escape') {
            if (character === '\\') s.mode = 'text';
            else if (code !== 27) s.mode = s.stringKind;
          } else if (code === 7 && s.stringKind === 'osc') {
            s.mode = 'text';
          } else if (code === 27) {
            s.mode = 'string-escape';
          }
          continue;
        }

        if (s.mode === 'charset') {
          resetRecoveryBridge(s);
          s.mode = code === 27 ? 'escape' : 'text';
          continue;
        }

        if (s.mode === 'escape') {
          if (character === '[') {
            s.mode = 'csi';
            s.control = '';
            s.controlOverflow = false;
          } else if (character === ']') {
            s.mode = 'osc';
            s.stringKind = 'osc';
            resetRecoveryBridge(s);
          } else if (character === 'P') {
            s.mode = 'dcs';
            s.stringKind = 'dcs';
            resetRecoveryBridge(s);
          } else if (character === '_') {
            s.mode = 'apc';
            s.stringKind = 'apc';
            resetRecoveryBridge(s);
          } else if (character === '^' || character === 'X') {
            s.mode = 'str';
            s.stringKind = 'str';
            resetRecoveryBridge(s);
          } else if ('()*+#'.includes(character)) {
            s.mode = 'charset';
            resetRecoveryBridge(s);
          } else if (character === 'c') {
            s.mode = 'text';
            resetRecoveryBridge(s);
            if (this.tryRecover('\x1bc', bytes.subarray(offset + bytePos), false)) return true;
            if (this.currentState() !== 'suspended' || this.recoveryScanner !== s) return false;
            // Tail exceeded queuedBytes; keep scanning for a later reset inside the burst.
            s.sawExplicitSgrReset = true;
            s.inSyncOutput = false;
          } else {
            if (character === '8') s.sawExplicitSgrReset = false;
            resetRecoveryBridge(s);
            s.mode = code === 27 ? 'escape' : 'text';
          }
          continue;
        }

        if (s.mode === 'csi') {
          if (code < 0x20 || code > 0x7e) {
            resetRecoveryBridge(s);
            s.mode = code === 27 ? 'escape' : 'text';
            continue;
          }
          if (code < 0x40) {
            if (s.control.length < SCREEN_LIMITS.controlBytes) s.control += character;
            else s.controlOverflow = true;
            continue;
          }
          const params = s.control;
          const overflow = s.controlOverflow;
          s.control = '';
          s.controlOverflow = false;
          s.mode = 'text';
          if (overflow) {
            resetRecoveryBridge(s);
            continue;
          }

          if (character === 'm') {
            const parsed = safeAttributes(params, true);
            if (parsed === null) {
              s.sawExplicitSgrReset = false;
              resetRecoveryBridge(s);
            } else {
              if (!parsed.concealed) s.sawExplicitSgrReset = true;
              else if (parsed.sawConceal) s.sawExplicitSgrReset = false;
              if (
                (s.seenClear2J || s.seenCursorHome) &&
                isRecoveryBridgeSgrReset('m', params) &&
                s.bridge.length <= 96
              ) {
                s.bridge += Number(params) === 28 ? '\x1b[28m' : '\x1b[0m';
              } else {
                resetRecoveryBridge(s);
              }
            }
            continue;
          }

          if (character === 'u' && params === '') {
            s.sawExplicitSgrReset = false;
            resetRecoveryBridge(s);
            continue;
          }

          if (character === 'l' && /^\?[0-9]+(?:;[0-9]+)*$/u.test(params)) {
            const modes = params.slice(1).split(';').map(Number);
            if (modes.includes(2026)) s.inSyncOutput = false;
            if (modes.includes(1048) || modes.includes(1049)) s.sawExplicitSgrReset = false;
            resetRecoveryBridge(s);
            continue;
          }

          if (character === 'h' && /^\?[0-9]+(?:;[0-9]+)*$/u.test(params)) {
            const modes = params.slice(1).split(';').map(Number);
            if (modes.includes(2026)) s.inSyncOutput = true;
            if (modes.length === 1 && modes[0] === 1049 && s.sawExplicitSgrReset) {
              resetRecoveryBridge(s);
              const prefix = `${s.inSyncOutput ? '\x1b[?2026h' : ''}\x1b[?1049h`;
              if (this.tryRecover(prefix, bytes.subarray(offset + bytePos), true)) return true;
              if (this.currentState() !== 'suspended' || this.recoveryScanner !== s) return false;
              continue;
            }
            if (
              (s.seenClear2J || s.seenCursorHome) &&
              isRecoverySyncStart('h', params) &&
              s.bridge.length <= 96
            ) {
              if (!s.bridgeHasSyncStart) {
                s.bridge += '\x1b[?2026h';
                s.bridgeHasSyncStart = true;
              }
              continue;
            }
            resetRecoveryBridge(s);
            continue;
          }

          if (isRecoveryClear2J(character, params)) {
            if (s.seenCursorHome) {
              const seq = `${s.bridge}\x1b[2J`;
              const hasSync = s.bridgeHasSyncStart;
              resetRecoveryBridge(s);
              if (s.sawExplicitSgrReset) {
                const syncPrefix = s.inSyncOutput && !hasSync ? '\x1b[?2026h' : '';
                if (this.tryRecover(syncPrefix + seq, bytes.subarray(offset + bytePos), false))
                  return true;
                if (this.currentState() !== 'suspended' || this.recoveryScanner !== s) return false;
              }
            } else {
              s.seenClear2J = true;
              s.seenCursorHome = false;
              s.bridge = '\x1b[2J';
              s.bridgeHasSyncStart = false;
            }
            continue;
          }

          if (isRecoveryCursorHome(character, params)) {
            if (s.seenClear2J) {
              const seq = `${s.bridge}\x1b[H`;
              const hasSync = s.bridgeHasSyncStart;
              resetRecoveryBridge(s);
              if (s.sawExplicitSgrReset) {
                const syncPrefix = s.inSyncOutput && !hasSync ? '\x1b[?2026h' : '';
                if (this.tryRecover(syncPrefix + seq, bytes.subarray(offset + bytePos), false))
                  return true;
                if (this.currentState() !== 'suspended' || this.recoveryScanner !== s) return false;
              }
            } else {
              s.seenCursorHome = true;
              s.seenClear2J = false;
              s.bridge = '\x1b[H';
              s.bridgeHasSyncStart = false;
            }
            continue;
          }

          if (
            (s.seenClear2J || s.seenCursorHome) &&
            isRecoveryClear3J(character, params) &&
            s.bridge.length <= 96
          ) {
            s.bridge += '\x1b[3J';
            continue;
          }

          resetRecoveryBridge(s);
          continue;
        }

        if (code === 27) s.mode = 'escape';
        else resetRecoveryBridge(s);
      }
      this.suspendedPendingUtf8Bytes = slice.byteLength - bytePos;
    }
    return false;
  }

  whenIdle(): Promise<void> {
    return this.idle;
  }

  snapshot(): ScreenSnapshot | null {
    const terminal = this.terminal;
    if (
      !terminal ||
      this.running ||
      this.filterState.scanMode !== 'text' ||
      this.filterState.synchronizedOutput
    )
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
        cursor: this.filterState.cursorVisible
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
    if (
      !terminal ||
      this.running ||
      this.filterState.scanMode !== 'text' ||
      this.filterState.synchronizedOutput
    )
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
    if (this.screenState === 'retired') return;
    this.screenState = 'retired';
    this.suspendReason = undefined;
    this.recoveringAltOnly = false;
    this.refusal = reason;
    const terminal = this.terminal;
    this.terminal = undefined;
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.queuedOperations = 0;
    this.filterState = createScreenFilterState();
    this.combiningBytes = 0;
    this.recoveryScanner = createRecoveryScannerState();
    this.suspendedPendingUtf8Bytes = 0;
    this.skipLeadingContinuationBytes = 0;
    this.cachedSnapshot = undefined;
    this.resetHistory();
    this.finishWrite?.(false);
    this.finishWrite = undefined;
    terminal?.dispose();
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
      const terminal = this.terminal;
      const operation = this.queue.shift();
      if (!operation) break;
      if (operation.kind === 'resize') {
        this.resetHistory();
        // Drop xterm's single observer row before resize can reflow it.
        terminal.options.scrollback = 0;
        terminal.resize(operation.columns, operation.rows);
        terminal.options.scrollback = 1;
        this.resetHistory();
        if (this.terminal !== terminal || !this.validate(terminal)) return;
      } else {
        for (
          let offset = 0;
          this.terminal === terminal && offset < operation.bytes.length;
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
          if (this.terminal !== terminal) return;
          if (text && !(await this.writeOne(terminal, text))) return;
          if (this.terminal !== terminal) return;
          if (this.historyRefused) {
            this.unsupported('history projection failed');
            return;
          }
          if (!this.validate(terminal)) return;
          await Bun.sleep(0);
        }
        if (this.terminal !== terminal) return;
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
        if (this.finishWrite === finish) this.finishWrite = undefined;
        resolve(ok);
      };
      const timer = setTimeout(() => {
        finish(false);
        if (this.terminal === terminal) this.unsupported('emulator write deadline exceeded');
      }, SCREEN_LIMITS.parseDeadlineMs);
      this.finishWrite = finish;
      terminal.write(text, () => finish(this.terminal === terminal));
    });
  }

  private filter(text: string): string {
    const columns = this.terminal?.cols ?? 1;
    const rows = this.terminal?.rows ?? 1;
    const result = scanScreenText(this.filterState, text, columns, rows, {
      onUnsupported: (detail) => {
        this.unsupported(detail);
        return true;
      },
      onFullReset: () => {
        this.recoveringAltOnly = false;
      },
      onLeaveAltBuffer: () => {
        if (!this.recoveringAltOnly) return false;
        this.suspend('alt_exit');
        return true;
      },
    });
    this.combiningBytes = this.filterState.combiningBytes;
    return result;
  }

  private unsupported(detail: string): '' {
    if (this.screenState !== 'retired') this.detail = detail;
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
