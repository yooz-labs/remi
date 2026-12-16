/**
 * The semantic mailbox of one delegated child session (M1, interactive subagents).
 *
 * A parent agent reads what its child said and did through this ring, never through the child's
 * terminal: entries are inputs the child's inbox accepted (with who sent them), how each turn
 * ended (with the agent's last message), status changes and the terminal `closed` state. Raw
 * terminal bytes, permission authority and credential data never enter it.
 *
 * Bounds, all fixed: at most 256 entries and 1 MiB of entry text, oldest dropped first; one
 * entry's text is cut to 16 KiB, and further until the entry encoded twice (the hub's frame, then
 * MCP's text content inside the shim's frame) is at most 48 KiB; a page holds at most 64 entries
 * and at most 96 KiB of entries encoded twice, so a page always fits the 128 KiB frames; a wait
 * lasts at most 30 seconds. Cursors are opaque and scoped to this mailbox (a random tag per instance), so a cursor
 * from another child, or from before a restart, is refused rather than read as a position here.
 * A cursor older than the ring's oldest entry gets an explicit `expired` result with a cursor
 * to resume from.
 */

import { randomBytes } from 'node:crypto';

export const MAILBOX_LIMITS = {
  entries: 256,
  bytes: 1024 * 1024,
  entryTextBytes: 16 * 1024,
  pageEntries: 64,
  /** One entry, JSON-encoded twice (`wireBytes`). */
  entryWireBytes: 48 * 1024,
  /** One page's entries, JSON-encoded twice; always at least one entry. */
  pageWireBytes: 96 * 1024,
  waitMs: 30_000,
} as const;

export type MailboxSender = 'agent' | 'human';

export type MailboxEntryBody =
  | { readonly kind: 'input'; readonly sender: MailboxSender; readonly text: string }
  | {
      readonly kind: 'turn';
      readonly outcome: 'completed' | 'failed';
      readonly text?: string | undefined;
    }
  | { readonly kind: 'status'; readonly status: string }
  /**
   * M2: the worker asks a permission (one entry per question, never its text or options); the
   * parent's `wait_agent` wakes on it, and the question is answered on the worker itself.
   */
  | { readonly kind: 'attention'; readonly reason: 'permission' }
  | { readonly kind: 'closed'; readonly reason: string };

export type MailboxEntry = MailboxEntryBody & {
  readonly seq: number;
  readonly at: string;
  readonly truncated?: true;
};

export type MailboxRead =
  | {
      readonly kind: 'entries';
      readonly entries: readonly MailboxEntry[];
      readonly cursor: string;
      readonly closed: boolean;
    }
  | { readonly kind: 'expired'; readonly cursor: string }
  | { readonly kind: 'invalid_cursor' };

const utf8Length = (text: string): number => Buffer.byteLength(text, 'utf8');

/**
 * An entry's size once encoded twice: as a value in the hub's JSON frame, then that JSON again as
 * the MCP text content in the shim's frame. Escaping grows with each encoding (a control character
 * is six bytes, then seven), so this is the size that must fit.
 */
export function wireBytes(value: unknown): number {
  return utf8Length(JSON.stringify(JSON.stringify(value)));
}

/** Cut `text` to at most `max` UTF-8 bytes without splitting a code point. */
export function truncateUtf8(text: string, max: number): { text: string; truncated: boolean } {
  if (utf8Length(text) <= max) return { text, truncated: false };
  let out = '';
  let used = 0;
  for (const ch of text) {
    const size = utf8Length(ch);
    if (used + size > max) break;
    out += ch;
    used += size;
  }
  return { text: out, truncated: true };
}

function entryText(body: MailboxEntryBody): string {
  switch (body.kind) {
    case 'input':
      return body.text;
    case 'turn':
      return body.text ?? '';
    case 'status':
      return body.status;
    case 'attention':
      return body.reason;
    case 'closed':
      return body.reason;
  }
}

interface Waiter {
  readonly after: number;
  readonly resolve: () => void;
}

export class SessionMailbox {
  private readonly tag = randomBytes(9).toString('base64url');
  private readonly ring: MailboxEntry[] = [];
  private bytes = 0;
  private nextSeq = 1;
  private closedReason: string | null = null;
  private waiters = new Set<Waiter>();

  /** Append an entry; returns its sequence number. Appends after `close` are ignored. */
  append(body: MailboxEntryBody): number | null {
    if (this.closedReason !== null) return null;
    return this.push(body);
  }

  /** The entry for `body` with its text cut to `limit` UTF-8 bytes, without a sequence yet. */
  private entryOf(body: MailboxEntryBody, limit: number): MailboxEntry {
    const cut = truncateUtf8(entryText(body), limit);
    const entryBody: MailboxEntryBody = !cut.truncated
      ? body
      : body.kind === 'input'
        ? { ...body, text: cut.text }
        : body.kind === 'turn'
          ? { ...body, text: cut.text }
          : body.kind === 'status'
            ? { ...body, status: cut.text }
            : body.kind === 'attention'
              ? body
              : { ...body, reason: cut.text };
    return {
      ...entryBody,
      seq: this.nextSeq,
      at: new Date().toISOString(),
      ...(cut.truncated && { truncated: true as const }),
    };
  }

  private push(body: MailboxEntryBody): number {
    let limit = MAILBOX_LIMITS.entryTextBytes;
    let entry = this.entryOf(body, limit);
    // Escaping can make a short text large on the wire: cut until the entry fits its frame share.
    while (wireBytes(entry) > MAILBOX_LIMITS.entryWireBytes && limit > 0) {
      limit = Math.floor(limit / 2);
      entry = this.entryOf(body, limit);
    }
    this.nextSeq++;
    this.ring.push(entry);
    this.bytes += utf8Length(entryText(entry));
    while (
      this.ring.length > MAILBOX_LIMITS.entries ||
      (this.bytes > MAILBOX_LIMITS.bytes && this.ring.length > 1)
    ) {
      const dropped = this.ring.shift();
      if (dropped === undefined) break;
      this.bytes -= utf8Length(entryText(dropped));
    }
    this.wake();
    return entry.seq;
  }

  /** The terminal state: one `closed` entry, then every waiter is released. Idempotent. */
  close(reason: string): void {
    if (this.closedReason !== null) return;
    this.push({ kind: 'closed', reason });
    this.closedReason = reason;
    this.wake(true);
  }

  get closed(): boolean {
    return this.closedReason !== null;
  }

  /** The cursor for "after sequence `seq`". */
  private cursorFor(seq: number): string {
    return `${this.tag}.${seq.toString(36)}`;
  }

  /** The sequence a cursor names, or null when it is not one of this mailbox's cursors. */
  private parse(cursor: string | undefined): number | null {
    if (cursor === undefined) return 0;
    if (typeof cursor !== 'string' || cursor.length > 64) return null;
    const dot = cursor.lastIndexOf('.');
    if (dot < 0 || cursor.slice(0, dot) !== this.tag) return null;
    const digits = cursor.slice(dot + 1);
    if (!/^[0-9a-z]{1,11}$/.test(digits)) return null;
    const seq = Number.parseInt(digits, 36);
    if (!Number.isSafeInteger(seq) || seq < 0 || seq >= this.nextSeq) return null;
    return seq;
  }

  /** The cursor that reads from the newest entry on (nothing old). */
  latestCursor(): string {
    return this.cursorFor(this.nextSeq - 1);
  }

  /**
   * A page after `cursor`: at most `limit` (and 64) entries and at most `pageWireBytes` of them
   * encoded twice, always at least one when one exists. The cursor names the last entry returned,
   * so the next read resumes right after it.
   */
  read(cursor: string | undefined, limit: number = MAILBOX_LIMITS.pageEntries): MailboxRead {
    const after = this.parse(cursor);
    if (after === null) return { kind: 'invalid_cursor' };
    const oldest = this.ring[0]?.seq ?? this.nextSeq;
    // A named cursor that points before the oldest retained entry lost entries in between.
    if (cursor !== undefined && after + 1 < oldest) {
      return { kind: 'expired', cursor: this.cursorFor(oldest - 1) };
    }
    const max = Math.max(1, Math.min(MAILBOX_LIMITS.pageEntries, Math.floor(limit) || 1));
    const entries: MailboxEntry[] = [];
    let used = 0;
    for (const entry of this.ring) {
      if (entry.seq <= after) continue;
      if (entries.length >= max) break;
      const size = wireBytes(entry);
      if (entries.length > 0 && used + size > MAILBOX_LIMITS.pageWireBytes) break;
      entries.push(entry);
      used += size;
    }
    const last = entries.at(-1)?.seq ?? Math.max(after, oldest - 1);
    const drained = last >= this.nextSeq - 1;
    return {
      kind: 'entries',
      entries,
      cursor: this.cursorFor(last),
      closed: this.closedReason !== null && drained,
    };
  }

  /**
   * Wait until an entry after `cursor` exists, the mailbox closes, `timeoutMs` passes (at most
   * 30 s) or `signal` aborts. Resolves true when something new can be read.
   */
  async wait(
    cursor: string | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const after = this.parse(cursor);
    if (after === null) return false;
    if (this.nextSeq - 1 > after || this.closedReason !== null) return true;
    const ms = Math.max(0, Math.min(MAILBOX_LIMITS.waitMs, Math.floor(timeoutMs) || 0));
    if (ms === 0 || signal?.aborted) return false;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(waiter);
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), ms);
      const waiter: Waiter = { after, resolve: () => finish(true) };
      const onAbort = (): void => finish(false);
      this.waiters.add(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Release every waiter now (channel loss, revocation); they resolve false-or-true as read. */
  releaseWaiters(): void {
    this.wake(true);
  }

  private wake(all = false): void {
    for (const waiter of [...this.waiters]) {
      if (all || this.nextSeq - 1 > waiter.after) waiter.resolve();
    }
  }

  /** Test and diagnostics view: retained entries and their text bytes. */
  stats(): { entries: number; bytes: number; waiters: number } {
    return { entries: this.ring.length, bytes: this.bytes, waiters: this.waiters.size };
  }
}
