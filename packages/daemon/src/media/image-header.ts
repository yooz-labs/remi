/** What the first bytes of a PNG or JPEG say. It decodes no pixel and proves no complete file. */
import type { ChatMediaType } from '@remi/shared';

export interface ImageHeader {
  readonly mediaType: ChatMediaType;
  readonly width: number;
  readonly height: number;
}

const PNG = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82];

/** Null for another format, and for a header that does not end within `bytes`. */
export function imageHeader(bytes: Uint8Array): ImageHeader | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found = (mediaType: ChatMediaType, width: number, height: number) =>
    width > 0 && height > 0 ? { mediaType, width, height } : null;
  if (bytes.length >= 24 && PNG.every((byte, at) => bytes[at] === byte))
    return found('image/png', view.getUint32(16), view.getUint32(20));
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let at = 2;
  while (at + 9 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = view.getUint8(at + 1);
    if (marker === 0xff) {
      at += 1; // A fill byte.
      continue;
    }
    // The pixels start, or the file ends, and no frame was named.
    if (marker === 0xda || marker === 0xd9) return null;
    const frame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (frame) return found('image/jpeg', view.getUint16(at + 7), view.getUint16(at + 5));
    at += 2 + view.getUint16(at + 2);
  }
  return null;
}
