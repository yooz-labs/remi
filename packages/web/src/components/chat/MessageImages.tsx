/**
 * The images of a message that a person sent: small previews above the words, or one line in the
 * message, and a dialog that shows one of them large.
 */

import type { SentImage } from '@/lib/sent-images';
import { clsx } from 'clsx';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { type ComponentProps, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  MORE_WIDTH,
  STRIP_GAP,
  STRIP_HEIGHT,
  singleBox,
  tileWidth,
  tilesThatFit,
  viewerStep,
} from './message-images-layout';

/** What the modal image viewer needs for one image (either sent on this page or from history). */
export interface ViewerImage {
  readonly id: string;
  readonly phase:
    | 'idle'
    | 'waiting'
    | 'loading'
    | 'ready'
    | 'lost'
    | 'gone'
    | 'unsupported'
    | 'too_large'
    | 'failed';
  readonly url: string | null;
  readonly width: number;
  readonly height: number;
}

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
  /** Show one of them large. The focus comes back to `from`. */
  readonly onOpen: (id: string, from: HTMLElement) => void;
}

export const imageCountText = (count: number) => (count === 1 ? '1 image' : `${count} images`);

const nameOf = (position: number, total: number, prefix = 'Your image') =>
  total === 1 ? prefix : `${prefix}, ${position + 1} of ${total}`;

/**
 * A button that opens an image. When it goes away with the focus on it, the focus moves to what is
 * there instead: "+N", the one line, a preview, or the message box.
 */
function ImageButton(props: ComponentProps<'button'>) {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = ref.current;
    const row = button?.closest('[data-message-row]');
    return () => {
      if (!button || document.activeElement !== button) return;
      // After React has taken it out of the page and put the others in.
      queueMicrotask(() => {
        if (button.isConnected || document.activeElement !== document.body) return;
        const next = ['[data-more-images]', '[data-image-line]', '[data-sent-image]']
          .map((each) => row?.isConnected && row.querySelector<HTMLElement>(each))
          .find((each) => each);
        (next || document.querySelector<HTMLElement>('[data-message-box]'))?.focus();
      });
    };
  }, []);
  return <button ref={ref} type="button" aria-haspopup="dialog" {...props} />;
}

const TILE = clsx(
  'flex shrink-0 items-center justify-center overflow-hidden rounded-lg border',
  'border-[var(--color-border)] bg-[var(--color-surface-light)]',
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-text)]',
);

/** The previews, above the words. */
export function MessageImages({ images, total, onLoad, onOpen }: MessageImagesProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(320);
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
        <ImageButton
          key={image.id}
          aria-label={image.url ? undefined : name}
          aria-busy={image.phase === 'waiting' || undefined}
          data-sent-image={image.phase}
          onClick={(event) => onOpen(image.id, event.currentTarget)}
          className={TILE}
          style={single ? singleBox(image) : { width: tileWidth(image), height: STRIP_HEIGHT }}
        >
          {image.url && (
            <img src={image.url} alt={name} draggable={false} className="size-full object-contain" />
          )}
        </ImageButton>
      ))}
      {more > 0 && tiles[fit] && (
        <ImageButton
          data-more-images
          aria-label={`Show ${more} more ${more === 1 ? 'image' : 'images'}`}
          onClick={(event) => onOpen(tiles[fit].image.id, event.currentTarget)}
          className={clsx(TILE, 'text-sm font-medium tabular-nums text-[var(--color-text-secondary)]')}
          style={{ width: MORE_WIDTH, height: STRIP_HEIGHT }}
        >
          +{more}
        </ImageButton>
      )}
    </div>
  );
}

/** One line in the message. Nothing is made or drawn before a person opens it. */
export function MessageImageLine({ images, total, onLoad, onOpen }: MessageImagesProps) {
  const first = images.find(({ phase }) => phase !== 'lost');
  if (!first) return null;
  return (
    <ImageButton
      data-image-line
      onClick={(event) => {
        onLoad();
        onOpen(first.id, event.currentTarget);
      }}
      className="-mx-2 -mb-1 flex min-h-8 items-center rounded-md px-2 text-xs font-medium underline underline-offset-2 hover:opacity-80 focus-visible:outline-2 focus-visible:outline-current"
    >
      {imageCountText(total)}
    </ImageButton>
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
  labelPrefix = 'Your image',
  returnTo,
  onSelect,
  onRetry,
  onClose,
}: {
  readonly images: readonly ViewerImage[];
  readonly total: number;
  /** The ID of the image to begin with. */
  readonly start: string;
  /** Screen-reader name prefix ("Your image" for sent images, "Image" for history images). */
  readonly labelPrefix?: string;
  /** Where the focus goes afterwards: the first of these that is still there, or the message box. */
  readonly returnTo: ReadonlyArray<HTMLElement | null>;
  /** Called when an image becomes the active image in the dialog (e.g. to start loading it). */
  readonly onSelect?: (id: string) => void;
  /** Retry a retryable load failure from inside the dialog. */
  readonly onRetry?: (id: string) => void;
  readonly onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [shownId, setShownId] = useState(start);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog?.open) dialog?.showModal();
    return () => {
      // Also when the message itself went away under the dialog.
      if (dialog?.isConnected) return;
      const box = document.querySelector<HTMLElement>('[data-message-box]');
      [...returnTo, box].find((each) => each?.isConnected)?.focus();
    };
  }, []);

  const position = Math.max(
    0,
    images.findIndex(({ id }) => id === shownId),
  );
  const image = images[position];
  const name = nameOf(position, total, labelPrefix);
  useEffect(() => {
    if (image) onSelect?.(image.id);
  }, [image?.id, onSelect]);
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

  const fallback = (() => {
    if (!image || image.phase === 'lost') return { text: 'This image cannot be shown any more.', retry: false };
    if (image.phase === 'idle' || image.phase === 'waiting' || image.phase === 'loading')
      return { text: 'Opening the image…', retry: false };
    if (image.phase === 'gone')
      return { text: 'This image is no longer in the history.', retry: false };
    if (image.phase === 'unsupported' || image.phase === 'too_large')
      return { text: 'This kind of image cannot be shown here.', retry: false };
    return { text: 'Could not load the image.', retry: true };
  })();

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
            <div className="flex flex-col items-center gap-3">
              <p role="status" className="text-sm text-white/80">
                {fallback.text}
              </p>
              {fallback.retry && image && onRetry && (
                <button
                  type="button"
                  onClick={() => onRetry(image.id)}
                  className="rounded-lg bg-white/15 px-4 py-2 text-sm font-medium text-white hover:bg-white/25 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
                >
                  Try again
                </button>
              )}
            </div>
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
