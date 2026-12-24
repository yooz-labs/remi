/**
 * What a browser does with images and Bun does not: decode one and draw it on a canvas. The size is
 * read from the PNG header, and the "drawn" preview is the file's own bytes, so that a test can tell
 * whose picture a URL holds. Object URLs are Bun's own, and counted.
 */
import { PNG } from '../../../daemon/tests/helpers/composer-client.ts';

/** A PNG that differs from every other `tag`: the fixture with a text chunk, which is valid. */
export function taggedPng(tag: string): Uint8Array {
  const data = Buffer.concat([Buffer.from('tEXtTitle\0', 'latin1'), Buffer.from(tag, 'latin1')]);
  const chunk = Buffer.alloc(data.length + 8);
  chunk.writeUInt32BE(data.length - 4, 0);
  data.copy(chunk, 4);
  chunk.writeUInt32BE(Bun.hash.crc32(data), data.length + 4);
  const afterHeader = 33;
  return new Uint8Array(
    Buffer.concat([PNG.subarray(0, afterHeader), chunk, PNG.subarray(afterHeader)]),
  );
}

export function installImagePlatform(document: object) {
  const urls = new Set<string>();
  const decoded: string[] = [];
  /** Full images in memory. Each has to be closed. */
  const bitmaps = { opened: 0, closed: 0 };
  /** Files with these names cannot be decoded. */
  const broken = new Set<string>();
  /** Nothing is decoded before this. */
  let gate: Promise<unknown> = Promise.resolve();

  const before = {
    create: URL.createObjectURL,
    revoke: URL.revokeObjectURL,
    decode: Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap'),
    element: Object.getOwnPropertyDescriptor(document, 'createElement'),
  };
  URL.createObjectURL = (blob) => {
    const url = before.create.call(URL, blob);
    urls.add(url);
    return url;
  };
  URL.revokeObjectURL = (url) => {
    urls.delete(url);
    before.revoke.call(URL, url);
  };
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true,
    value: async (file: File) => {
      await gate;
      decoded.push(file.name);
      if (broken.has(file.name)) throw new DOMException('Cannot decode', 'InvalidStateError');
      const header = Buffer.from(await file.slice(16, 24).arrayBuffer());
      bitmaps.opened++;
      return {
        file,
        width: header.readUInt32BE(0),
        height: header.readUInt32BE(4),
        close: () => void bitmaps.closed++,
      };
    },
  });
  Object.defineProperty(document, 'createElement', {
    configurable: true,
    value: () => {
      let drawn: Blob | null = null;
      return {
        width: 0,
        height: 0,
        getContext: () => ({
          drawImage: (bitmap: { file: File }) => {
            drawn = bitmap.file;
          },
        }),
        toBlob: (done: (blob: Blob | null) => void) => done(drawn),
      };
    },
  });
  return {
    /** Every object URL that is not revoked. */
    urls,
    decoded,
    bitmaps,
    broken,
    hold(until: Promise<unknown>) {
      gate = until;
    },
    restore() {
      URL.createObjectURL = before.create;
      URL.revokeObjectURL = before.revoke;
      if (before.decode) Object.defineProperty(globalThis, 'createImageBitmap', before.decode);
      else Reflect.deleteProperty(globalThis, 'createImageBitmap');
      if (before.element) Object.defineProperty(document, 'createElement', before.element);
      else Reflect.deleteProperty(document, 'createElement');
    },
  };
}
export type ImagePlatform = ReturnType<typeof installImagePlatform>;

export const bytesAt = async (url: string | null | undefined): Promise<Uint8Array> =>
  new Uint8Array(await (await fetch(url ?? '')).arrayBuffer());
