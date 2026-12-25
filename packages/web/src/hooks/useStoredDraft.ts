/**
 * The text of a message box, kept in `localStorage` under `key` so that it survives a reload or a
 * suspended app (#226). Every tab with this session shares that one place, so it is written only in the
 * step in which a person types or a Send takes the text, and never later from an effect.
 */
import { clearSentDraft, registerDraftBox, saveDraft, savedDraft } from '@/lib/composer-draft';
import { useCallback, useEffect, useRef, useState } from 'react';

export function useStoredDraft(key: string | undefined) {
  const [value, setValue] = useState(() => (key ? savedDraft(key) : ''));
  const valueRef = useRef(value);
  valueRef.current = value;

  const show = useCallback((text: string) => {
    valueRef.current = text;
    setValue(text);
  }, []);
  /** A person changed the text. */
  const change = useCallback(
    (text: string) => {
      if (key) saveDraft(key, text);
      show(text);
    },
    [key, show],
  );
  /** A Send took the text. */
  const handOff = useCallback(() => {
    if (key) clearSentDraft(key, valueRef.current);
    show('');
  }, [key, show]);

  // Read again when the session changes.
  useEffect(() => {
    if (key) show(savedDraft(key));
  }, [key, show]);

  // A refused message can come back into the box. `composer-draft.ts` says when.
  useEffect(() => {
    if (key) return registerDraftBox(key, { read: () => valueRef.current, show });
  }, [key, show]);

  return { value, change, handOff };
}
