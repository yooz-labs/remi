/**
 * One message box for every harness (ADR 0053): one controller per connection for its messages, the
 * images on every draft, and the sentence for every outcome. `composer-routes.ts` says who uses it.
 *
 * Nothing here reads the harness's name to decide anything. It is part of the binding, compared and
 * sent back as it came, and a label in a sentence.
 */

import { draftKeyOf, touchDraft } from '@/lib/composer-draft';
import { type ImageUploadContext, ImageUploadController } from '@/lib/image-upload';
import type { SentImages } from '@/lib/sent-images';
import { harnessName } from '@/lib/session-display';
import type { ConnectionId } from '@/types';
import {
  COMPOSER_LIMITS,
  type ComposerBinding,
  type ComposerModelSelection,
  type ComposerClearOutcome,
  type ComposerClearRequest,
  type ComposerClearResult,
  type ComposerRefusalCode,
  type ComposerSubmitOutcome,
  type ComposerSubmitRequest,
  type ComposerSubmitResult,
  generateId,
  sameComposerBinding,
  validComposerText,
} from '@remi/shared';
import type { ImageStagingMessage, ImageStagingRequest } from '../../../shared/src/image-staging.ts';

// --- Messages -----------------------------------------------------------------------------------

/** The daemon's outcomes, and the one that only a client can see. */
export type ComposerOutcome =
  | ComposerSubmitOutcome
  | { readonly outcome: 'uncertain'; readonly code: 'lost_while_queued' };

export interface ComposerTarget {
  readonly generation: object;
  readonly binding: ComposerBinding;
  readonly clearAttachment?: object;
  readonly modelEpoch?: object;
}

export type ClearComputerDraft = () => Promise<ComposerClearOutcome>;

const CLEAR_UNAVAILABLE = { outcome: 'refused', code: 'unavailable' } as const;
const CLEAR_UNKNOWN = { outcome: 'uncertain' } as const;

interface ComposerTransport {
  /** Null while the session takes no message on the present socket. */
  target(sessionId: string): ComposerTarget | null;
  /** True means that the frame was given to the present socket. */
  send(request: ComposerSubmitRequest): boolean;
  sendClear?(request: ComposerClearRequest): boolean;
}

export type ComposerHandoff =
  | { readonly started: false; readonly code: ComposerRefusalCode; readonly message: string }
  | {
      readonly started: true;
      readonly requestId: string;
      readonly seq: number;
      readonly imageCount: number;
    };

interface Submission {
  readonly request: ComposerSubmitRequest;
  readonly modelEpoch?: object;
  readonly report: (outcome: ComposerOutcome) => void;
}

const UNKNOWN: ComposerOutcome = { outcome: 'uncertain', code: 'delivery_unknown' };
const LOST: ComposerOutcome = { outcome: 'uncertain', code: 'lost_while_queued' };

/**
 * The messages of one connection. One at a time waits for its first result, on one socket, and
 * nothing is ever sent again by itself. After an unknown outcome a person has to reconnect.
 */
export class UnifiedComposerController {
  private readonly transport: ComposerTransport;
  private readonly timeoutMs: number;
  private generation: object | null = null;
  private blocked = false;
  private readonly sequences = new Map<string, number>();
  private pending: (Submission & { readonly timer: ReturnType<typeof setTimeout> }) | null = null;
  private readonly clearSequences = new Map<string, number>();
  private clearPending: {
    request: ComposerClearRequest;
    settle: (outcome: ComposerClearOutcome) => void;
  } | null = null;
  /** Answered as `queued`, until one later result settles each. */
  private readonly queued = new Map<string, Submission>();
  private disposed = false;

  constructor(transport: ComposerTransport, timeoutMs = 15_000) {
    this.transport = transport;
    this.timeoutMs = timeoutMs;
  }

  /** True after an outcome that leaves this socket unusable for another message. */
  get needsReconnect(): boolean {
    return this.blocked && !this.disposed;
  }
  /** The session whose message waits for its first result. */
  get pendingSession(): string | null {
    return this.pending?.request.sessionId ?? null;
  }

  /** Follow the socket: another one starts new sequences and is not blocked. */
  syncGeneration(generation: object | null): void {
    if (this.disposed || !generation || generation === this.generation) return;
    this.disconnect();
    this.generation = generation;
    this.sequences.clear();
    this.clearSequences.clear();
    this.blocked = false;
  }

  /** Capture the route before the refused send, so a later confirmation cannot move to a new box. */
  clearAction(sessionId: string): ClearComputerDraft | undefined {
    const target = this.transport.target(sessionId);
    if (this.disposed || !target?.clearAttachment || !this.transport.sendClear) return undefined;
    return async () => {
      const now = this.transport.target(sessionId);
      if (this.disposed || !now || now.generation !== target.generation ||
        now.clearAttachment !== target.clearAttachment ||
        !sameComposerBinding(now.binding, target.binding)) return CLEAR_UNAVAILABLE;
      this.syncGeneration(now.generation);
      if (this.pending || this.clearPending) return { outcome: 'refused', code: 'busy' };
      const seq = (this.clearSequences.get(sessionId) ?? 0) + 1;
      if (seq > COMPOSER_LIMITS.maxSequence) return CLEAR_UNAVAILABLE;
      const request: ComposerClearRequest = {
        type: 'composer_clear_request',
        id: generateId(),
        timestamp: new Date().toISOString(),
        sessionId,
        seq,
        binding: { ...now.binding },
      };
      return new Promise<ComposerClearOutcome>((resolve) => {
        const settle = (outcome: ComposerClearOutcome) => {
          this.clearPending = null;
          clearTimeout(timer);
          resolve(outcome);
        };
        const timer = setTimeout(() => settle(CLEAR_UNKNOWN), this.timeoutMs);
        this.clearPending = { request, settle };
        this.clearSequences.set(sessionId, seq);
        try {
          if (!this.transport.sendClear?.(request)) settle(CLEAR_UNKNOWN);
        } catch {
          settle(CLEAR_UNKNOWN);
        }
      });
    };
  }

  receiveClear(result: ComposerClearResult): void {
    const clear = this.clearPending;
    if (clear && result.requestId === clear.request.id && result.seq === clear.request.seq &&
      result.sessionId === clear.request.sessionId) clear.settle(result);
  }

  /**
   * Check everything that can be checked here, and only then use a sequence and send. `report` gets
   * every outcome of the message, always after this returned: `queued` and later its final one, or
   * the final one at once.
   */
  begin(
    sessionId: string,
    content: string,
    attachments: readonly string[],
    report: (outcome: ComposerOutcome) => void,
    id: string = generateId(),
    model?: { readonly selection: ComposerModelSelection; readonly epoch: object },
  ): ComposerHandoff {
    const images = attachments.length > 0;
    if (!validComposerText(content, images) || attachments.length > COMPOSER_LIMITS.attachments)
      return refusal('malformed');
    const target = this.disposed ? null : this.transport.target(sessionId);
    if (!target) return refusal('unavailable');
    this.syncGeneration(target.generation);
    if (model && (images || target.modelEpoch !== model.epoch)) return refusal('unsupported');
    if (this.pending) return refusal('busy', 'Another message is being sent. Wait for it.');
    if (this.clearPending) return refusal('busy', 'The message box is being cleared.');
    if (this.blocked) return refusal('unavailable', RECONNECT);
    const seq = (this.sequences.get(sessionId) ?? 0) + 1;
    if (seq > COMPOSER_LIMITS.maxSequence) return refusal('sequence');
    const request: ComposerSubmitRequest = {
      type: 'composer_submit_request',
      id: id.toLowerCase(),
      timestamp: new Date().toISOString(),
      sessionId,
      seq,
      binding: { ...target.binding },
      content,
      ...(images && { attachments: [...attachments] }),
      ...(model && { modelSelection: { ...model.selection } }),
    };
    this.sequences.set(sessionId, seq);
    this.pending = {
      request,
      ...(model && { modelEpoch: model.epoch }),
      report: (outcome) => queueMicrotask(() => report(outcome)),
      timer: setTimeout(() => this.settlePending(UNKNOWN), this.timeoutMs),
    };
    // Once this is called, a false or a throw no longer proves that nothing went out.
    let sent = false;
    try {
      sent = this.transport.send(request);
    } catch {}
    if (!sent) this.settlePending(UNKNOWN);
    return { started: true, requestId: request.id, seq, imageCount: attachments.length };
  }

  receive(result: ComposerSubmitResult): void {
    const { pending } = this;
    if (pending && answers(result, pending.request)) {
      if (result.outcome === 'accepted' && result.delivery === 'queued')
        this.queued.set(pending.request.id, pending);
      this.settlePending(result);
      return;
    }
    const waiting = this.queued.get(result.requestId);
    if (!waiting || !answers(result, waiting.request)) return;
    // Said again, and still provisional.
    if (result.outcome === 'accepted' && result.delivery === 'queued') return;
    this.queued.delete(result.requestId);
    this.settle(waiting, result);
  }

  /**
   * The socket is gone, or it stopped being ours. Nobody will say what became of a message, so the
   * one that waited is unknown and every queued one is lost from here.
   */
  disconnect(sessionId?: string): void {
    if (this.clearPending && (!sessionId || this.clearPending.request.sessionId === sessionId))
      this.clearPending.settle(CLEAR_UNKNOWN);
    const concerns = ({ request }: Submission) => !sessionId || request.sessionId === sessionId;
    if (this.pending && concerns(this.pending)) this.settlePending(UNKNOWN);
    for (const [id, waiting] of [...this.queued]) {
      if (!concerns(waiting)) continue;
      this.queued.delete(id);
      this.settle(waiting, LOST);
    }
  }

  dispose(): void {
    this.disconnect();
    this.disposed = true;
  }

  private settlePending(outcome: ComposerOutcome): void {
    const { pending } = this;
    if (!pending) return;
    this.pending = null;
    clearTimeout(pending.timer);
    this.settle(pending, outcome);
  }

  private settle(submission: Submission, outcome: ComposerOutcome): void {
    if (
      outcome.outcome === 'uncertain' ||
      // The host counts differently than this socket does, which only another socket ends.
      (outcome.outcome === 'refused' && outcome.code === 'sequence')
    )
      this.blocked = true;
    if (outcome.outcome === 'accepted' && outcome.observedModelSelection) {
      const { observedModelSelection, ...delivery } = outcome;
      const selected = submission.request.modelSelection;
      const target = this.transport.target(submission.request.sessionId);
      if (!selected || !target || target.generation !== this.generation ||
          target.modelEpoch !== submission.modelEpoch ||
          !sameComposerBinding(target.binding, submission.request.binding) ||
          observedModelSelection.model !== selected.model ||
          observedModelSelection.effort !== selected.effort) {
        submission.report(delivery);
        return;
      }
    }
    submission.report(outcome);
  }
}

function answers(result: ComposerSubmitResult, request: ComposerSubmitRequest): boolean {
  return (
    result.requestId === request.id &&
    result.seq === request.seq &&
    result.sessionId === request.sessionId
  );
}

// --- Images -------------------------------------------------------------------------------------

/** One image on a draft. Only a `staged` one can go out. */
export interface ComposerImage {
  readonly id: string;
  readonly filename: string;
  readonly phase: 'uploading' | 'staged' | 'failed' | 'expired';
  /** While it uploads: what the host has confirmed, 0 to 1. */
  readonly progress: number;
  readonly message: string | null;
}

export const IMAGE_EXPIRED = 'Image expired. Add it again.';

export interface ComposerImagesHost {
  /** The live upload context of a session on a connection. Null while it takes no image there. */
  context(connectionId: ConnectionId, sessionId: string): ImageUploadContext | null;
  send(connectionId: ConnectionId, request: ImageStagingRequest): boolean;
  changed(): void;
  /** Keeps a preview of what was staged, for the message that takes it. */
  readonly previews?: SentImages;
}

interface Chip {
  readonly id: string;
  readonly filename: string;
  readonly connectionId: ConnectionId;
  /** Who uploaded it. Another socket, conversation or route cannot use it. */
  readonly owner: ImageUploadContext;
  view: ComposerImage;
  artifactId: string | null;
  expiry: ReturnType<typeof setTimeout> | null;
}

/**
 * The images that one message took. Give them back when nothing of it was written, also much later:
 * each still belongs to its connection, and still expires when the host said it would.
 */
export interface TakenImages {
  readonly artifactIds: readonly string[];
  /**
   * Back onto the draft, which has no others. One that can no longer be used comes back expired.
   * `gone`: the host has them no more.
   */
  giveBack(gone: boolean): void;
}

/**
 * The images on every draft, by session. Each belongs to the connection that uploaded it. When that
 * is lost, or the session is reached another way, the image expires and nothing is uploaded again.
 */
export class ComposerImages {
  private readonly host: ComposerImagesHost;
  private readonly chips = new Map<string, readonly Chip[]>();
  /** One transfer at a time per connection, also while a removed one is being cancelled. */
  private readonly uploads = new Map<ConnectionId, ImageUploadController>();

  constructor(host: ComposerImagesHost) {
    this.host = host;
  }

  get all(): ReadonlyMap<string, readonly ComposerImage[]> {
    return new Map([...this.chips].map(([id, chips]) => [id, chips.map(({ view }) => view)]));
  }

  canAdd(connectionId: ConnectionId, sessionId: string): boolean {
    return (
      !this.uploads.has(connectionId) &&
      (this.chips.get(sessionId) ?? []).filter(usable).length < COMPOSER_LIMITS.attachments &&
      this.host.context(connectionId, sessionId) !== null
    );
  }

  async add(connectionId: ConnectionId, sessionId: string, file: File): Promise<void> {
    const owner = this.host.context(connectionId, sessionId);
    if (!owner || !this.canAdd(connectionId, sessionId)) return;
    const id = generateId();
    const chip: Chip = {
      id,
      filename: file.name,
      connectionId,
      owner,
      view: { id, filename: file.name, phase: 'uploading', progress: 0, message: null },
      artifactId: null,
      expiry: null,
    };
    // Added again: the one that did not make it is replaced.
    const others = (this.chips.get(sessionId) ?? []).filter(
      (each) => usable(each) || each.filename !== file.name,
    );
    this.chips.set(sessionId, [...others, chip]);
    touchDraft(draftKeyOf(sessionId));
    // A controller of its own, so that an earlier unknown upload does not block this one: the host
    // stages bytes, and a second copy of them has no effect in the session.
    const upload = new ImageUploadController(
      {
        context: () => this.host.context(connectionId, sessionId),
        send: (request) => this.host.send(connectionId, request),
      },
      (state) => {
        if (chip.view.phase !== 'uploading') return;
        if (state.phase === 'uploading')
          this.show(chip, { progress: state.uploadedBytes / Math.max(1, state.totalBytes) });
        else if (state.phase === 'failed' || state.phase === 'uncertain')
          this.show(chip, { phase: 'failed', message: state.message });
      },
      {
        accepts: () => true,
        staged: ({ artifactId, artifactExpiresAt }) => {
          if (chip.view.phase !== 'uploading') return;
          chip.artifactId = artifactId;
          chip.expiry = setTimeout(
            () => this.expire(chip),
            Math.max(0, Date.parse(artifactExpiresAt) - Date.now()),
          );
          this.host.previews?.stage(id, connectionId, sessionId, file);
          this.show(chip, { phase: 'staged', progress: 1 });
        },
      },
    );
    this.uploads.set(connectionId, upload);
    this.host.changed();
    try {
      await upload.upload(file);
    } finally {
      if (this.uploads.get(connectionId) === upload) this.uploads.delete(connectionId);
      // Whatever ended it, an image that is not staged never looks as if it still uploads.
      if (chip.view.phase === 'uploading')
        this.show(chip, { phase: 'failed', message: 'The upload stopped. Add the image again.' });
      upload.dispose();
      this.host.changed();
    }
  }

  remove(sessionId: string, id: string): void {
    const chips = this.chips.get(sessionId) ?? [];
    const chip = chips.find((each) => each.id === id);
    if (!chip) return;
    const uploading = chip.view.phase === 'uploading';
    this.retire(chip);
    this.put(sessionId, chips.filter((each) => each !== chip));
    touchDraft(draftKeyOf(sessionId));
    if (uploading) void this.uploads.get(chip.connectionId)?.cancel();
    this.host.changed();
  }

  receive(connectionId: ConnectionId, message: ImageStagingMessage): void {
    this.uploads.get(connectionId)?.receive(message);
  }

  /** Expire what can no longer be used. Call it whenever a connection or an attachment changed. */
  sync(): void {
    for (const chips of this.chips.values())
      for (const chip of chips) if (usable(chip) && !this.owned(chip)) this.expire(chip);
  }

  /** The session is reached over `connectionId` now. An image from another route expires. */
  route(connectionId: ConnectionId, sessionId: string): void {
    for (const chip of this.chips.get(sessionId) ?? [])
      if (usable(chip) && chip.connectionId !== connectionId) this.expire(chip);
  }

  /** The session is gone for good. */
  forget(sessionId: string): void {
    for (const chip of this.chips.get(sessionId) ?? []) this.expire(chip);
    if (this.chips.delete(sessionId)) this.host.changed();
  }

  /** Every image of the draft, off the draft, for one message. Null while one of them is not staged. */
  take(connectionId: ConnectionId, sessionId: string, requestId: string): TakenImages | null {
    this.route(connectionId, sessionId);
    this.sync();
    const chips = this.chips.get(sessionId) ?? [];
    const artifactIds = chips.map(({ artifactId }) => artifactId);
    if (chips.some(({ view }) => view.phase !== 'staged') || !artifactIds.every((id) => id !== null))
      return null;
    this.put(sessionId, []);
    const ids = chips.map(({ id }) => id);
    this.host.previews?.take(requestId, ids);
    if (chips.length > 0) this.host.changed();
    return {
      artifactIds,
      giveBack: (gone) => {
        if (chips.length === 0) return;
        this.put(sessionId, chips);
        this.host.previews?.giveBack(ids);
        for (const chip of chips)
          if (gone || !usable(chip) || !this.owned(chip)) this.expire(chip);
        this.host.changed();
      },
    };
  }

  dispose(): void {
    for (const upload of this.uploads.values()) upload.dispose();
    this.uploads.clear();
    for (const chips of this.chips.values()) for (const chip of chips) this.retire(chip);
    this.chips.clear();
  }

  private owned({ connectionId, owner }: Chip): boolean {
    const now = this.host.context(connectionId, owner.sessionId);
    return (
      now !== null &&
      now.connection === owner.connection &&
      now.generation === owner.generation &&
      sameComposerBinding(now.binding, owner.binding)
    );
  }
  private expire(chip: Chip): void {
    const uploading = chip.view.phase === 'uploading';
    this.retire(chip);
    if (chip.view.phase === 'expired') return;
    this.show(chip, { phase: 'expired', message: IMAGE_EXPIRED });
    if (uploading) this.uploads.get(chip.connectionId)?.disconnect();
  }
  private retire(chip: Chip): void {
    if (chip.expiry) clearTimeout(chip.expiry);
    chip.expiry = null;
    chip.artifactId = null;
    // One that a message took stays with the message.
    this.host.previews?.discard(chip.id);
  }
  private show(chip: Chip, more: Partial<ComposerImage>): void {
    chip.view = { ...chip.view, ...more };
    this.host.changed();
  }
  private put(sessionId: string, chips: readonly Chip[]): void {
    if (chips.length > 0) this.chips.set(sessionId, chips);
    else this.chips.delete(sessionId);
  }
}

function usable({ view }: Chip): boolean {
  return view.phase === 'uploading' || view.phase === 'staged';
}

// --- What a person reads ------------------------------------------------------------------------

export const RECONNECT = 'Check the session, then reconnect before you send again.';

export const COMPUTER_DRAFT = 'There is unsent text at the computer.';

export function clearOutcomeText(outcome: ComposerClearOutcome): string | null {
  if (outcome.outcome === 'cleared') return null;
  if (outcome.outcome === 'uncertain')
    return 'Check the computer to see whether its message box cleared.';
  switch (outcome.code) {
    case 'busy': return 'Wait until the agent is idle before clearing its message box.';
    case 'prompt_up': return 'Answer the waiting prompt before clearing the message box.';
    case 'too_soon': return 'Wait five seconds after Ctrl-C before trying again.';
    case 'not_needed': return 'The message box at the computer is already empty.';
    case 'unsupported': return 'This agent does not support clearing its message box remotely.';
    case 'unavailable': return 'The message box at the computer is unavailable.';
  }
}

const NOT_SENT = 'Your message was not sent.';
const REFUSED: Readonly<Record<ComposerRefusalCode, string>> = {
  malformed: `Use text up to 16 KiB. ${NOT_SENT}`,
  unavailable: `This session takes no message right now. Check it, then send again. ${NOT_SENT}`,
  starting: `The agent is still starting. Send again when it is ready. ${NOT_SENT}`,
  binding_changed: `The session moved to another conversation. Check it, then send again. ${NOT_SENT}`,
  prompt_up: `Answer the waiting prompt first. ${NOT_SENT}`,
  tui_busy: `There may be unsent text in the terminal. Clear it there, or send a short message there. ${NOT_SENT}`,
  busy: `The agent is working. ${NOT_SENT}`,
  queue_full: `Too many messages are waiting. Send again when this turn ends. ${NOT_SENT}`,
  queue_expired: `The turn took too long. Send again if you still want to. ${NOT_SENT}`,
  conflict: `The host already has a message with this number. Check the session, then send again. ${NOT_SENT}`,
  sequence: `This connection is out of step with the host. Reconnect, then send again. ${NOT_SENT}`,
  unsupported: `This session takes no images. Remove them, then send again. ${NOT_SENT}`,
  attachment_unavailable: `An image is no longer on the host. Add it again. ${NOT_SENT}`,
  shell_text: `A message that starts with ! would run as a shell command. ${NOT_SENT}`,
};
type UncertainCode = Extract<ComposerOutcome, { outcome: 'uncertain' }>['code'];
const UNCERTAIN: Readonly<Record<UncertainCode, string>> = {
  delivery_unknown:
    'It is not known whether your message was sent. Check the session before you send again.',
  partial_input: 'Some text may be in the terminal. Check it before you send again.',
  receipt_expired: 'The host has no record of this message any more. Check the session before you send again.',
  conflict: 'The host has another message with this number. Check the session before you send again.',
  lost_while_queued: 'Connection lost while queued. Check the session before you send again.',
};

/** The sentence for every outcome: what happened, and what the person can do next. */
export function composerOutcomeText(outcome: ComposerOutcome, harness?: string): string {
  if (outcome.outcome === 'refused') return REFUSED[outcome.code];
  if (outcome.outcome === 'uncertain') return UNCERTAIN[outcome.code];
  switch (outcome.delivery) {
    case 'started':
      return `Accepted by ${harnessName(harness)}`;
    case 'steered':
      return 'Added to the current turn';
    case 'pty_submitted':
      return `Typed into ${harnessName(harness)}`;
    case 'queued':
      return 'Queued. It will be sent when this turn ends.';
  }
}

function refusal(code: ComposerRefusalCode, message = REFUSED[code]): ComposerHandoff {
  return { started: false, code, message };
}
