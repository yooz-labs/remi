/**
 * The draft of a session: the text in its message box, its reply and its images. The box owns the
 * text while it is on screen and saves it as a person changes it (#226). A send clears the draft once the
 * message was taken.
 *
 * A refusal brings the message back as a whole, and only into a draft that nobody touched since. The
 * revision here says so for this tab, and the saved text for the others. Otherwise the newer draft
 * stays as it is and the message stays on its row.
 */

import type { ReplyContext } from '@/lib/reply-format';
import type { TakenImages } from '@/lib/unified-composer';

export function draftKeyOf(sessionId: string): string {
  return `remi-draft-${sessionId}`;
}

/** A refused message as the person wrote it, with the images that went out with it. */
export interface UnsentMessage {
  readonly text: string;
  readonly reply: ReplyContext | null;
  readonly images: TakenImages;
  /** The host has the images no more. */
  readonly imagesGone: boolean;
}

/** The text of a message box on screen. */
export interface DraftBox {
  read(): string;
  /** Replace the text on screen. What is saved does not change. */
  show(text: string): void;
}

const boxes = new Map<string, DraftBox>();

export function registerDraftBox(key: string, box: DraftBox): () => void {
  boxes.set(key, box);
  return () => {
    if (boxes.get(key) === box) boxes.delete(key);
  };
}

export function readDraft(key: string): string {
  return boxes.get(key)?.read() ?? savedDraft(key);
}

/** The saved text. Another tab can have changed it, and neither the box nor the revision says so. */
export function savedDraft(key: string): string {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

/** What a person typed. An empty text removes the key, so that no visited session leaves one behind. */
export function saveDraft(key: string, text: string): boolean {
  try {
    if (text) localStorage.setItem(key, text);
    else localStorage.removeItem(key);
    return true;
  } catch {
    return false; // Storage may be full or disabled (private mode).
  }
}

/**
 * Put a message back into the draft: saved and shown in this one step, and only while no tab has saved
 * another one. False, and nothing changed, otherwise, and when the text could not be kept: no box is on
 * screen and nothing can be saved.
 */
export function restoreDraft(key: string, text: string): boolean {
  if (savedDraft(key) !== '') return false;
  const box = boxes.get(key);
  if (!saveDraft(key, text) && !box) return false;
  box?.show(text);
  return true;
}

/** Show what another tab saved. The box saves nothing for it. */
export function showSavedDraft(key: string): void {
  boxes.get(key)?.show(savedDraft(key));
}

/**
 * A Send took `sent` out of the box, so it goes from the storage too. A draft that another tab saved
 * since stays: this tab never showed it, and nobody sent it.
 */
export function clearSentDraft(key: string, sent: string): void {
  try {
    if (localStorage.getItem(key) === sent) localStorage.removeItem(key);
  } catch {
    // Storage may be disabled (private mode).
  }
}

const revisions = new Map<string, number>();

/**
 * The draft changed: a person typed, also only a space, picked or dropped a reply, or added or
 * removed an image; or a message was taken from it or put back. An image that expires is no change.
 */
export function touchDraft(key: string): number {
  const next = draftRevision(key) + 1;
  revisions.set(key, next);
  return next;
}

export function draftRevision(key: string): number {
  return revisions.get(key) ?? 0;
}
