/** The sizes of image previews in the chat, in CSS pixels, and the keys of the dialog. */

import type { SentImage } from '@/lib/sent-images';

const SINGLE = { width: 200, height: 112 };
export const STRIP_HEIGHT = 68;
export const STRIP_GAP = 8;
/** The tile that says how many more there are. */
export const MORE_WIDTH = 68;
/** The least that a finger can hit. */
const LEAST = 44;
const WIDEST = 160;

type Size = Pick<SentImage, 'width' | 'height'>;
const within = (value: number, least: number, most: number) =>
  Math.min(most, Math.max(least, Math.round(value)));

/** One image: whole, in its own shape, and never larger than it is. */
export function singleBox({ width, height }: Size): Size {
  if (!width || !height) return { width: SINGLE.height, height: SINGLE.height };
  const scale = Math.min(1, SINGLE.width / width, SINGLE.height / height);
  return {
    width: within(width * scale, LEAST, SINGLE.width),
    height: within(height * scale, LEAST, SINGLE.height),
  };
}

/** One image of several. A very long one is drawn whole inside its tile. */
export function tileWidth({ width, height }: Size): number {
  if (!width || !height) return STRIP_HEIGHT;
  return within((width / height) * STRIP_HEIGHT, LEAST, WIDEST);
}

/** How many of these tiles go into one row, with the "+N" tile when it is not all of them. */
export function tilesThatFit(widths: readonly number[], room: number): number {
  const row = (count: number) =>
    widths.slice(0, count).reduce((sum, width) => sum + width, 0) + STRIP_GAP * (count - 1);
  if (row(widths.length) <= room) return widths.length;
  let count = widths.length - 1;
  while (count > 1 && row(count) + STRIP_GAP + MORE_WIDTH > room) count--;
  return count;
}

/** The image that a key moves to. It stops at both ends, and other keys do not move. */
export function viewerStep(key: string, position: number, count: number): number {
  if (key === 'ArrowRight') return Math.min(count - 1, position + 1);
  if (key === 'ArrowLeft') return Math.max(0, position - 1);
  return position;
}
