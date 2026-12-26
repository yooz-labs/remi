import { expect, test } from 'bun:test';
import { decodeComposerClearFrame, encodeComposerClearFrame } from '../src/composer.ts';
import vectors from './fixtures/composer-clear/vectors.json';

for (const { name, raw, expected } of vectors.positive) {
  test(name, () => {
    const value = decodeComposerClearFrame(raw);
    expect<unknown>(value).toEqual(expected);
    if (value === null) throw new Error('Expected a clear frame');
    expect(encodeComposerClearFrame(value)).toBe(raw);
  });
}

for (const { name, raw } of vectors.negative) {
  test(name, () => {
    expect(decodeComposerClearFrame(raw)).toBeNull();
    expect(decodeComposerClearFrame(new TextEncoder().encode(raw))).toBeNull();
  });
}
