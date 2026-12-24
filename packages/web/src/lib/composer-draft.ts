/**
 * The text in a session's message box. The box owns it while it is on screen and saves it on every
 * change (#226). A send clears it once the message was taken, and a refusal brings it back.
 */

export function draftKeyOf(sessionId: string): string {
  return `remi-draft-${sessionId}`;
}

/** The boxes on screen. Each takes a text back if it is empty, and says whether it did. */
const boxes = new Map<string, (text: string) => boolean>();

export function registerDraftBox(key: string, take: (text: string) => boolean): () => void {
  boxes.set(key, take);
  return () => {
    if (boxes.get(key) === take) boxes.delete(key);
  };
}

/** False when the box holds something newer. Then the caller keeps showing the text elsewhere. */
export function returnDraft(sessionId: string, text: string): boolean {
  const key = draftKeyOf(sessionId);
  const box = boxes.get(key);
  if (box) return box(text);
  try {
    if (localStorage.getItem(key)) return false;
    if (text) localStorage.setItem(key, text);
    return true;
  } catch {
    return false;
  }
}
