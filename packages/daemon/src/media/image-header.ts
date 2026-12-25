/** What the first bytes of a PNG or JPEG say. It decodes no pixel and proves no complete file. */
import type { ChatMediaType } from '@remi/shared';

export interface ImageHeader {
  readonly mediaType: ChatMediaType;
  readonly width: number;
  readonly height: number;
}

const PNG = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82];

/**
 * Null for another format, for lengths that cannot be, and for a header that does not end within
 * `bytes`: that of a PNG with its IHDR chunk, that of a JPEG where its first scan starts.
 */
export function imageHeader(bytes: Uint8Array): ImageHeader | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found = (mediaType: ChatMediaType, width: number, height: number) =>
    width > 0 && height > 0 ? { mediaType, width, height } : null;
  if (bytes.length >= 33 && PNG.every((byte, at) => bytes[at] === byte))
    return found('image/png', view.getUint32(16), view.getUint32(20));
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let frame: ImageHeader | null = null;
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = view.getUint8(at + 1);
    if (marker === 0xff) {
      at += 1; // A fill byte.
      continue;
    }
    // The markers below 0xc0, and 0xd0 to 0xd9, have no segment, and none of them belongs here.
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd9)) return null;
    const length = view.getUint16(at + 2);
    if (length < 2) return null;
    if (marker === 0xda) {
      const components = bytes[at + 4] ?? 0;
      return components > 0 && length === 6 + 2 * components ? frame : null;
    }
    if (marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      // A second frame could have another size than the one that was checked.
      if (frame || at + 10 > bytes.length) return null;
      if (length < 11 || length !== 8 + 3 * view.getUint8(at + 9)) return null;
      frame = found('image/jpeg', view.getUint16(at + 7), view.getUint16(at + 5));
      if (!frame) return null;
    }
    at += 2 + length;
  }
  return null;
}
