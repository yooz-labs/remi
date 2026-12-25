/**
 * Reads the state an agent reports about itself with operating system command (OSC) 7501:
 *
 *     ESC ] 7501 ; state=blocked:app=claude-code:kind=question:msg=<base64> ST
 *
 * A CLI reports only after its query `ESC ] 7501 ; ? ST` was answered. `PTYSession` answers it when
 * the session has no local terminal that could (`AGENT_STATE_QUERY_REPLY`).
 *
 * This reports; it decides nothing. `idle` says nothing about dialogs: with the `/model` picker
 * open, Claude and agy kept reporting it (`docs/unified-composer-characterization.md`, E8).
 *
 * `title` and `msg` can hold conversation text. Their bytes are counted and dropped as they arrive:
 * they are never decoded, kept or logged.
 */

export type AgentReportedState =
  | 'idle'
  | 'working'
  | 'done'
  | 'blocked'
  | 'error'
  | 'clear'
  /** Not one of the names above. The earlier state must not pass for the current one. */
  | 'unknown';
export type AgentReportedKind = 'permission' | 'question' | 'auth' | 'unknown';

export interface AgentStateReport {
  readonly state: AgentReportedState;
  readonly kind: AgentReportedKind | null;
}

/** The answer to the query, naming the states and kinds a terminal shows. */
export const AGENT_STATE_QUERY_REPLY =
  '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\';

const STATES: readonly AgentReportedState[] = [
  'idle',
  'working',
  'done',
  'blocked',
  'error',
  'clear',
];
const KINDS: readonly AgentReportedKind[] = ['permission', 'question', 'auth'];

const COMMAND = '7501';
const MAX_REPORT_BYTES = 64 * 1024;
/** Longer than every key and value read here, so a longer token is none of them. */
const MAX_TOKEN = 24;

const BEL = 0x07;
const CAN = 0x18;
const SUB = 0x1a;
const ESC = 0x1b;

/**
 * Inside the string: `command` reads the number, `key` and `value` read one field, and `skip` drops
 * everything up to the end.
 */
type ParserState = 'ground' | 'escape' | 'command' | 'key' | 'value' | 'skip';

export class AgentStateObserver {
  private last: AgentStateReport | null = null;
  private main: { readonly report: AgentStateReport; readonly at: number } | null = null;
  private reports = 0;
  private consumed = 0;

  private parser: ParserState = 'ground';
  /** An ESC arrived inside the string; the next byte says whether it ends the string. */
  private escaped = false;
  private size = 0;
  private token = '';
  private key = '';
  private stateValue: string | null = null;
  private kindValue: string | null = null;
  private identified = false;
  private fields = 0;

  constructor(
    private readonly events: {
      readonly now?: () => number;
      readonly onQuery?: () => void;
      /** `end` is how many bytes of the present `observe` call the report and all before it took. */
      readonly onReport?: (report: AgentStateReport, end: number) => void;
    } = {},
  ) {}

  /** The last reported state, or null before the first report. */
  get state(): AgentReportedState | null {
    return this.last?.state ?? null;
  }

  /** The kind of the last report, or null when it had none. */
  get kind(): AgentReportedKind | null {
    return this.last?.kind ?? null;
  }

  /** Whether any report arrived. False means that this session's CLI says nothing here. */
  get hasReported(): boolean {
    return this.last !== null;
  }

  /** Increases with every report, also when it repeats the same state. */
  get generation(): number {
    return this.reports;
  }

  /** Claude's unqualified report is for the main agent. An id qualifies a subagent report. */
  restingAfter(at: number, lastStopAt: number): boolean {
    const main = this.main;
    return (
      main !== null &&
      main.at > at &&
      this.now() - Math.max(main.at, lastStopAt) >= 1_000 &&
      (main.report.state === 'idle' || main.report.state === 'done')
    );
  }

  private now(): number {
    return this.events.now?.() ?? performance.now();
  }

  observe(bytes: Uint8Array): void {
    this.consumed = 0;
    for (const byte of bytes) {
      this.consumed += 1;
      this.step(byte);
    }
  }

  private step(byte: number): void {
    if (this.parser === 'ground') {
      if (byte === ESC) this.parser = 'escape';
      return;
    }
    if (this.parser === 'escape') {
      if (byte === 0x5d /* ] */) this.begin();
      else if (byte !== ESC) this.parser = 'ground';
      return;
    }
    if (this.escaped) {
      this.escaped = false;
      if (byte === 0x5c /* \ */) {
        this.finish();
      } else {
        // Any other escape abandons the string and starts its own sequence.
        this.parser = 'escape';
        this.step(byte);
      }
      return;
    }
    if (byte === ESC) {
      this.escaped = true;
      return;
    }
    if (byte === BEL) {
      this.finish();
      return;
    }
    if (byte === CAN || byte === SUB) {
      this.parser = 'ground';
      return;
    }
    if (this.parser === 'skip') return;
    this.size += 1;
    if (this.size > MAX_REPORT_BYTES) {
      this.discard();
      return;
    }
    this.field(byte);
  }

  private begin(): void {
    this.parser = 'command';
    this.escaped = false;
    this.size = 0;
    this.token = '';
    this.key = '';
    this.stateValue = null;
    this.kindValue = null;
    this.identified = false;
    this.fields = 0;
  }

  /** Not a report, or too long to be one: drop the rest and report nothing. */
  private discard(): void {
    this.parser = 'skip';
    this.token = '';
    this.fields = 0;
    this.stateValue = null;
    this.kindValue = null;
  }

  private field(byte: number): void {
    if (this.parser === 'command') {
      if (byte === 0x3b /* ; */) {
        if (this.token === COMMAND) this.nextField();
        else this.discard();
      } else if (this.token.length < COMMAND.length) {
        this.token += String.fromCharCode(byte);
      } else {
        this.discard();
      }
      return;
    }
    if (byte === 0x3a /* : */) {
      this.endField();
      this.nextField();
      return;
    }
    if (this.parser === 'key' && byte === 0x3d /* = */) {
      this.key = this.token;
      if (this.key === 'id') this.identified = true;
      this.token = '';
      this.parser = 'value';
      return;
    }
    // Only a value that is read is kept, so `title` and `msg` never reach a string.
    if (this.parser === 'value' && this.key !== 'state' && this.key !== 'kind') return;
    if (this.token.length < MAX_TOKEN) this.token += String.fromCharCode(byte);
  }

  private nextField(): void {
    this.parser = 'key';
    this.key = '';
    this.token = '';
    this.fields += 1;
  }

  private endField(): void {
    if (this.parser !== 'value') return;
    if (this.key === 'state') this.stateValue ??= this.token;
    else if (this.key === 'kind') this.kindValue ??= this.token;
  }

  private finish(): void {
    const isQuery = this.parser === 'key' && this.fields === 1 && this.token === '?';
    this.endField();
    this.parser = 'ground';
    if (isQuery) {
      this.events.onQuery?.();
      return;
    }
    if (this.stateValue === null) return;
    const report: AgentStateReport = Object.freeze({
      state: STATES.find((state) => state === this.stateValue) ?? 'unknown',
      kind:
        this.kindValue === null
          ? null
          : (KINDS.find((kind) => kind === this.kindValue) ?? 'unknown'),
    });
    this.last = report;
    if (!this.identified) this.main = { report, at: this.now() };
    this.reports += 1;
    this.events.onReport?.(report, this.consumed);
  }
}
