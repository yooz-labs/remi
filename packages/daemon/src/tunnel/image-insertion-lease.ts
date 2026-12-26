import type { PTYSession } from '../pty/pty-session';

/** Host-only preparation. Correlated outcome retention belongs to the later coordinator. */
export interface ImageInsertionLease {
  readonly pty: PTYSession;
  readonly expiresAt: string;
  /** Whether this lease crossed the possible-write boundary, even if the sink subsequently failed. */
  readonly possibleWrite: boolean;
  /** Current original authority/file only, including after retirement; this never allows another write. */
  assertCurrent(): void;
  referencePath(): string;
  /** Call only at the actual serialized effect, before its first possible terminal write. */
  retire(expectedReference: string, promptUp: () => boolean): void;
  /** Let another request have the artifact. A failed `retire` does this itself. */
  release(): void;
}

/**
 * Artifacts held for one request, through either image path. `epoch` is what the caller read under
 * the device's grant lock, which it still holds. Each method throws `ImageInsertionError`.
 */
export interface ImageReservation {
  /** The daemon's own files, in the order of the request. */
  readonly paths: readonly string[];
  /** Owner, binding, expiry and file only. This never allows a write. */
  assertCurrent(epoch: string | null): void;
  /** Check every artifact again and use all of them up, or none. */
  retire(epoch: string | null): void;
  /** Give back what is not used up. */
  release(): void;
}

export class ImageInsertionError extends Error {
  constructor(
    readonly code:
      | 'unavailable'
      | 'busy'
      | 'conflict'
      | 'expired'
      | 'binding_changed'
      | 'prompt_up',
  ) {
    super('Image insertion refused');
  }
}
