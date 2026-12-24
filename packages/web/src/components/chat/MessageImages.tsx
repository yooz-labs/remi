/**
 * The images of a message that a person sent: small previews above the words, or one line in the
 * message, and a dialog that shows one of them large.
 */

import type { SentImage } from '@/lib/sent-images';
import { clsx } from 'clsx';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { type MouseEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  MORE_WIDTH,
  STRIP_GAP,
  STRIP_HEIGHT,
  singleBox,
  tileWidth,
  tilesThatFit,
  viewerStep,
} from './message-images-layout';

/** What the chat needs to show the images that this page sent. */
export interface SentImagesProps {
  readonly view: 'previews' | 'line';
  /** By the request ID of their message. */
  readonly all: ReadonlyMap<string, readonly SentImage[]>;
  /** Make the previews of one message, if they are not made yet. */
  readonly onLoad: (requestId: string) => void;
}

interface MessageImagesProps {
  readonly images: readonly SentImage[];
  /** How many images the message had. Some can be gone. */
  readonly total: number;
  readonly onLoad: () => void;
}

export const imageCountText = (count: number) => (count === 1 ? '1 image' : `${count} images`);

const nameOf = (position: number, total: number) =>
  total === 1 ? 'Your image' : `Your image, ${position + 1} of ${total}`;

/** Which image the dialog shows, and what opened it. */
function useViewer() {
  const [open, setOpen] = useState<string | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  return {
    open,
    show(id: string) {
      return (event: MouseEvent<HTMLElement>) => {
        opener.current = event.currentTarget;
        setOpen(id);
      };
    },
    close() {
      setOpen(null);
      // A click does not focus a button in every browser, so the dialog alone would not return here.
      opener.current?.focus();
    },
  };
}

const TILE = clsx(
  'flex shrink-0 items-center justify-center overflow-hidden rounded-lg border',
  'border-[var(--color-border)] bg-[var(--color-surface-light)]',
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-text)]',
);

/** The previews, above the words. */
export function MessageImages({ images, total, onLoad }: MessageImagesProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(320);
  const viewer = useViewer();
  const waiting = images.some(({ phase }) => phase === 'waiting');
  useEffect(() => {
    if (waiting) onLoad();
  }, [waiting]);
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const measure = () => setRoom(row.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, []);

  const tiles = images.flatMap((image, position) =>
    image.phase === 'lost' ? [] : [{ image, name: nameOf(position, total) }],
  );
  const single = total === 1;
  const fit = single ? 1 : tilesThatFit(tiles.map(({ image }) => tileWidth(image)), room);
  const more = tiles.length - fit;

  return (
    <div
      ref={rowRef}
      role="group"
      aria-label={total === 1 ? 'Image in your message' : 'Images in your message'}
      className="flex w-full max-w-lg justify-end"
      style={{ gap: STRIP_GAP }}
    >
      {tiles.slice(0, fit).map(({ image, name }) => (
        <button
          key={image.id}
          type="button"
          aria-label={image.url ? undefined : name}
          aria-haspopup="dialog"
          aria-busy={image.phase === 'waiting' || undefined}
          data-sent-image={image.phase}
          onClick={viewer.show(image.id)}
          className={TILE}
          style={single ? singleBox(image) : { width: tileWidth(image), height: STRIP_HEIGHT }}
        >
          {image.url && (
            <img src={image.url} alt={name} draggable={false} className="size-full object-contain" />
          )}
        </button>
      ))}
      {more > 0 && tiles[fit] && (
        <button
          type="button"
          aria-label={`Show ${more} more ${more === 1 ? 'image' : 'images'}`}
          aria-haspopup="dialog"
          onClick={viewer.show(tiles[fit].image.id)}
          className={clsx(TILE, 'text-sm font-medium tabular-nums text-[var(--color-text-secondary)]')}
          style={{ width: MORE_WIDTH, height: STRIP_HEIGHT }}
        >
          +{more}
        </button>
      )}
      {viewer.open !== null && (
        <ImageViewer images={images} total={total} start={viewer.open} onClose={viewer.close} />
      )}
    </div>
  );
}

/** One line in the message. Nothing is made or drawn before a person opens it. */
export function MessageImageLine({ images, total, onLoad }: MessageImagesProps) {
  const viewer = useViewer();
  const first = images.find(({ phase }) => phase !== 'lost');
  if (!first) return null;
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={(event) => {
          onLoad();
          viewer.show(first.id)(event);
        }}
        className="-mx-2 -mb-1 flex min-h-8 items-center rounded-md px-2 text-xs font-medium underline underline-offset-2 hover:opacity-80 focus-visible:outline-2 focus-visible:outline-current"
      >
        {imageCountText(total)}
      </button>
      {viewer.open !== null && (
        <ImageViewer images={images} total={total} start={viewer.open} onClose={viewer.close} />
      )}
    </>
  );
}

const VIEWER_BUTTON = clsx(
  'flex size-11 shrink-0 items-center justify-center rounded-full bg-white/15 text-white',
  'hover:bg-white/25 aria-disabled:opacity-30',
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white',
);

/** One image, large. The browser's own dialog keeps the focus inside and closes on Escape. */
export function ImageViewer({
  images,
  total,
  start,
  onClose,
}: {
  readonly images: readonly SentImage[];
  readonly total: number;
  /** The ID of the image to begin with. */
  readonly start: string;
  readonly onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [shownId, setShownId] = useState(start);
  useEffect(() => {
    if (!dialogRef.current?.open) dialogRef.current?.showModal();
  }, []);

  const position = Math.max(
    0,
    images.findIndex(({ id }) => id === shownId),
  );
  const image = images[position];
  const name = nameOf(position, total);
  const go = (key: string) => {
    const next = images[viewerStep(key, position, images.length)];
    if (next) setShownId(next.id);
  };
  const step = (key: string, label: string, Icon: typeof ChevronLeft) => (
    <button
      type="button"
      aria-label={label}
      // Not `disabled`: that would drop the focus, and the arrow keys with it.
      aria-disabled={viewerStep(key, position, images.length) === position}
      onClick={() => go(key)}
      className={VIEWER_BUTTON}
    >
      <Icon aria-hidden="true" className="size-6" />
    </button>
  );

  return (
    <dialog
      ref={dialogRef}
      aria-label={name}
      onClose={onClose}
      onKeyDown={(event) => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') event.preventDefault();
        go(event.key);
      }}
      onClick={(event) => {
        // Beside the image and the buttons.
        if (!(event.target as Element).closest('img, button')) dialogRef.current?.close();
      }}
      // The chat goes back on a swipe from its edge. This is in front of it.
      onPointerDown={(event) => event.stopPropagation()}
      className="m-0 h-dvh max-h-none w-screen max-w-none bg-black text-white"
    >
      <div className="safe-area-top safe-area-bottom flex h-full flex-col">
        <div className="flex items-center justify-between p-3">
          <p aria-live="polite" className="px-2 text-sm tabular-nums text-white/80">
            {total > 1 && `${position + 1} of ${total}`}
          </p>
          <button
            type="button"
            aria-label="Close image"
            onClick={() => dialogRef.current?.close()}
            className={VIEWER_BUTTON}
          >
            <X aria-hidden="true" className="size-5" />
          </button>
        </div>
        <div className="flex min-h-0 flex-1 items-center justify-center px-3 pb-3">
          {image?.url ? (
            <img
              src={image.url}
              alt={name}
              className="max-h-full max-w-full rounded-lg object-contain"
            />
          ) : (
            <p role="status" className="text-sm text-white/80">
              {image?.phase === 'waiting' ? 'Opening the image…' : 'This image cannot be shown any more.'}
            </p>
          )}
        </div>
        {images.length > 1 && (
          <div className="flex justify-center gap-6 pb-4">
            {step('ArrowLeft', 'Previous image', ChevronLeft)}
            {step('ArrowRight', 'Next image', ChevronRight)}
          </div>
        )}
      </div>
    </dialog>
  );
}
