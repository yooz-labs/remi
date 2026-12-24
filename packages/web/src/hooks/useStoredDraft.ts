/**
 * The text of a message box, kept in `localStorage` under `key` so that it survives a reload or a
 * suspended app (#226). Every tab with this session shares that one place.
 */
import { clearSentDraft, registerDraftBox, savedDraft } from '@/lib/composer-draft';
import { useCallback, useEffect, useRef, useState } from 'react';

export function useStoredDraft(key: string | undefined) {
  const [value, setValue] = useState(() => (key ? savedDraft(key) : ''));
  /** The text that a Send took, until its empty box is saved. */
  const sent = useRef<string | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;

  const change = useCallback((text: string) => {
    sent.current = null;
    setValue(text);
  }, []);
  /** A Send took the text, and leaves `rest`. */
  const handOff = useCallback((rest: string) => {
    sent.current = valueRef.current;
    setValue(rest);
  }, []);

  // Read again when the session changes.
  useEffect(() => {
    if (key) change(savedDraft(key));
  }, [key, change]);

  // A refused message can come back into the box. `composer-draft.ts` says when.
  useEffect(() => {
    if (!key) return;
    return registerDraftBox(key, {
      read: () => valueRef.current,
      write: (text) => {
        valueRef.current = text;
        change(text);
      },
    });
  }, [key, change]);

  // Save every change. An empty box removes the key, so that no visited session leaves one behind.
  useEffect(() => {
    if (!key) return;
    const taken = sent.current;
    sent.current = null;
    try {
      if (value) localStorage.setItem(key, value);
      else if (taken !== null) clearSentDraft(key, taken);
      else localStorage.removeItem(key);
    } catch {
      // Storage may be full or disabled (private mode).
    }
  }, [value, key]);

  return { value, change, handOff };
}
