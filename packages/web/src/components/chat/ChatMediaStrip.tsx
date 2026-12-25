/**
 * History image tiles, error rows, One line trigger, and "Show older images" control (ADR 0054).
 *
 * Reuses the sizing math (`message-images-layout.ts`) and modal viewer (`ImageViewer`) from I1w.
 * - One image: whole, at most 200x112, announced size holds the place so nothing jumps.
 * - Several: one row of 68px tiles ending in "+N".
 * - Waiting: quiet tile of the right shape; no spinner before 400 ms.
 * - Refusal: one quiet line without retry for gone/unsupported/too_large; "Try again" for the rest.
 * - One line: nothing loaded until tapped.
 */
import type { ChatMediaPhase, ChatMediaView } from '@/lib/chat-media-store';
import { clsx } from 'clsx';
import { AlertTriangle, ImageOff, Loader2 } from 'lucide-react';
import { type ComponentProps, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ImageViewer, type ViewerImage, imageCountText } from './MessageImages';
import {
  MORE_WIDTH,
  STRIP_GAP,
  STRIP_HEIGHT,
  singleBox,
  tileWidth,
  tilesThatFit,
} from './message-images-layout';

/** Delay before showing a loading spinner on a quiet waiting tile. */
export const SPINNER_DELAY_MS = 400;

export interface ChatMediaProps {
  readonly view: 'previews' | 'line';
  readonly session: import('@/lib/chat-media-store').SessionChatMedia | undefined;
  readonly onVisible: (ref: string, visible: boolean) => void;
  readonly onLoad: (ref: string) => void;
  readonly onLoadOlder: () => void;
}

export interface ChatMediaErrorCopy {
  readonly text: string;
  readonly shortReason: string;
  readonly retryable: boolean;
}

/** Exact copy for non-loading failure phases. Returns null for idle/loading/ready. */
export function chatMediaErrorCopy(phase: ChatMediaPhase): ChatMediaErrorCopy | null {
  switch (phase) {
    case 'gone':
      return {
        text: 'This image is no longer in the history.',
        shortReason: 'no longer in the history',
        retryable: false,
      };
    case 'unsupported':
    case 'too_large':
      return {
        text: 'This kind of image cannot be shown here.',
        shortReason: 'cannot be shown here',
        retryable: false,
      };
    case 'failed':
      return {
        text: 'Could not load the image.',
        shortReason: 'could not load',
        retryable: true,
      };
    default:
      return null;
  }
}

function itemLabel(prefix: string, position: number, total: number): string {
  return total === 1 ? prefix : `${prefix}, ${position + 1} of ${total}`;
}

function toViewerImages(items: readonly ChatMediaView[]): ViewerImage[] {
  return items.map((view) => ({
    id: view.ref,
    phase: view.phase,
    url: view.url,
    width: view.width,
    height: view.height,
  }));
}

/** True only after a tile has been actively loading for at least SPINNER_DELAY_MS. */
function useDelayedSpinner(loading: boolean, loadingSince: number | null): boolean {
  const [show, setShow] = useState(() => {
    if (!loading || loadingSince === null) return false;
    return performance.now() - loadingSince >= SPINNER_DELAY_MS;
  });

  useEffect(() => {
    if (!loading) {
      setShow(false);
      return;
    }
    const elapsed = loadingSince === null ? 0 : performance.now() - loadingSince;
    const remaining = SPINNER_DELAY_MS - elapsed;
    if (remaining <= 0) {
      setShow(true);
      return;
    }
    setShow(false);
    const timer = setTimeout(() => setShow(true), remaining);
    return () => clearTimeout(timer);
  }, [loading, loadingSince]);

  return show;
}

/** Focus-safe button matching I1w: if removed while focused, moves focus to a neighbor or message box. */
function TileButton(props: ComponentProps<'button'>) {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = ref.current;
    const row = button?.closest('[data-chat-media-row], [data-message-row]');
    return () => {
      if (!button || document.activeElement !== button) return;
      queueMicrotask(() => {
        if (button.isConnected || document.activeElement !== document.body) return;
        const next = [
          '[data-more-images]',
          '[data-history-image-line]',
          '[data-history-image]',
        ]
          .map((selector) => row?.isConnected && row.querySelector<HTMLElement>(selector))
          .find((el) => el);
        (next || document.querySelector<HTMLElement>('[data-message-box]'))?.focus();
      });
    };
  }, []);
  return <button ref={ref} type="button" aria-haspopup="dialog" {...props} />;
}

const TILE_CLASS = clsx(
  'flex shrink-0 items-center justify-center overflow-hidden rounded-lg border',
  'border-[var(--color-border)] bg-[var(--color-surface-light)]',
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-text)]',
);

function HistoryTile({
  view,
  name,
  single,
  observe,
  onVisible,
  onOpen,
}: {
  readonly view: ChatMediaView;
  readonly name: string;
  readonly single: boolean;
  readonly observe: boolean;
  readonly onVisible: (ref: string, visible: boolean) => void;
  readonly onOpen: (ref: string, from: HTMLElement) => void;
}) {
  const wrapRef = useRef<HTMLSpanElement>(null);
  const showSpinner = useDelayedSpinner(view.phase === 'loading', view.loadingSince);
  const errorCopy = chatMediaErrorCopy(view.phase);

  useEffect(() => {
    if (!observe) return;
    const el = wrapRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        const isVisible = entries.some((entry) => entry.isIntersecting);
        onVisible(view.ref, isVisible);
      },
      { rootMargin: '200px 0px' },
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
      onVisible(view.ref, false);
    };
  }, [observe, view.ref, onVisible]);

  const boxStyle = single
    ? singleBox({ width: view.width, height: view.height })
    : { width: tileWidth({ width: view.width, height: view.height }), height: STRIP_HEIGHT };

  const ariaLabel = errorCopy ? `${name}, ${errorCopy.shortReason}` : view.url ? undefined : name;

  return (
    <span ref={wrapRef} className="inline-flex shrink-0">
      <TileButton
        aria-label={ariaLabel}
        aria-busy={view.phase === 'loading' || undefined}
        data-history-image={view.phase}
        onClick={(event) => onOpen(view.ref, event.currentTarget)}
        className={TILE_CLASS}
        style={boxStyle}
      >
        {view.phase === 'ready' && view.url ? (
          <img
            src={view.url}
            alt={name}
            draggable={false}
            className="size-full object-contain"
          />
        ) : errorCopy ? (
          errorCopy.retryable ? (
            <AlertTriangle
              aria-hidden="true"
              className="size-4 text-[var(--color-warning)]"
            />
          ) : (
            <ImageOff
              aria-hidden="true"
              className="size-4 text-[var(--color-text-muted)]"
            />
          )
        ) : showSpinner ? (
          <Loader2
            aria-hidden="true"
            data-history-spinner
            className="size-4 animate-spin text-[var(--color-text-muted)] motion-reduce:animate-none"
          />
        ) : null}
      </TileButton>
    </span>
  );
}

/** Single-line error row for a single image that cannot be shown or failed to load. */
function SingleErrorRow({
  view,
  align,
  onRetry,
}: {
  readonly view: ChatMediaView;
  readonly align: 'start' | 'end';
  readonly onRetry: (ref: string) => void;
}) {
  const copy = chatMediaErrorCopy(view.phase);
  if (!copy) return null;
  return (
    <div
      data-history-error={view.phase}
      role="status"
      className={clsx(
        'flex w-full',
        align === 'end' ? 'justify-end' : 'justify-start',
      )}
    >
      <div className="flex max-w-md items-center gap-2.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-light)] px-3 py-2 text-xs text-[var(--color-text-secondary)]">
        {copy.retryable ? (
          <AlertTriangle aria-hidden="true" className="size-4 shrink-0 text-[var(--color-warning)]" />
        ) : (
          <ImageOff aria-hidden="true" className="size-4 shrink-0 text-[var(--color-text-muted)]" />
        )}
        <span>{copy.text}</span>
        {copy.retryable && (
          <button
            type="button"
            onClick={() => onRetry(view.ref)}
            className="ml-1 shrink-0 rounded px-1.5 py-1 text-xs font-medium text-[var(--color-text)] underline underline-offset-2 hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-text)]"
          >
            Try again
          </button>
        )}
      </div>
    </div>
  );
}

/** One line trigger (used when "Images in chat" is set to "One line"). Loads nothing until tapped. */
export function HistoryImageLine({
  items,
  labelPrefix = 'Image',
  inBubble = false,
  align = 'start',
  onLoad,
}: {
  readonly items: readonly ChatMediaView[];
  readonly labelPrefix?: string;
  readonly inBubble?: boolean;
  readonly align?: 'start' | 'end';
  readonly onLoad: (ref: string) => void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [opened, setOpened] = useState<{ id: string; from: HTMLElement } | null>(null);
  const first = items[0];
  if (!first) return null;

  const open = (from: HTMLElement) => {
    onLoad(first.ref);
    setOpened({ id: first.ref, from });
  };

  const button = (
    <TileButton
      data-history-image-line
      onClick={(event) => open(event.currentTarget)}
      className={clsx(
        inBubble
          ? '-mx-2 -mb-1 flex min-h-8 items-center rounded-md px-2 text-xs font-medium underline underline-offset-2 hover:opacity-80 focus-visible:outline-2 focus-visible:outline-current'
          : 'inline-flex min-h-8 items-center rounded-md px-2 py-1 text-xs font-medium text-[var(--color-text-secondary)] underline decoration-[var(--color-border)] underline-offset-2 hover:text-[var(--color-text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-text)]',
      )}
    >
      {imageCountText(items.length)}
    </TileButton>
  );

  const dialog = opened && (
    <ImageViewer
      images={toViewerImages(items)}
      total={items.length}
      start={opened.id}
      labelPrefix={labelPrefix}
      returnTo={[opened.from, rowRef.current]}
      onSelect={onLoad}
      onRetry={onLoad}
      onClose={() => setOpened(null)}
    />
  );

  if (inBubble) {
    return (
      <>
        {button}
        {dialog}
      </>
    );
  }

  return (
    <div
      ref={rowRef}
      data-chat-media-row
      tabIndex={-1}
      className={clsx('flex w-full pt-0.5', align === 'end' ? 'justify-end' : 'justify-start')}
    >
      {button}
      {dialog}
    </div>
  );
}

/** Preview strip or single preview for history images (Small previews mode, or One line mode). */
export function ChatMediaStrip({
  items,
  mode,
  align = 'start',
  labelPrefix = 'Image',
  groupLabel,
  onVisible,
  onLoad,
}: {
  readonly items: readonly ChatMediaView[];
  readonly mode: 'previews' | 'line';
  readonly align?: 'start' | 'end';
  readonly labelPrefix?: string;
  readonly groupLabel?: string;
  readonly onVisible: (ref: string, visible: boolean) => void;
  readonly onLoad: (ref: string) => void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(320);
  const [opened, setOpened] = useState<{ id: string; from: HTMLElement } | null>(null);

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      if (row.clientWidth > 0) setRoom(row.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [mode]);

  if (items.length === 0) return null;

  if (mode === 'line') {
    return (
      <HistoryImageLine
        items={items}
        labelPrefix={labelPrefix}
        align={align}
        onLoad={onLoad}
      />
    );
  }

  const single = items.length === 1;
  const only = items[0];
  if (single && only && chatMediaErrorCopy(only.phase)) {
    return <SingleErrorRow view={only} align={align} onRetry={onLoad} />;
  }

  const fit = single
    ? 1
    : tilesThatFit(
        items.map((view) => tileWidth({ width: view.width, height: view.height })),
        room,
      );
  const more = items.length - fit;

  const openRef = (ref: string, from: HTMLElement) => {
    onLoad(ref);
    setOpened({ id: ref, from });
  };

  const resolvedGroupLabel =
    groupLabel ?? (single ? 'Image from agent' : 'Images from agent');

  return (
    <div
      data-chat-media-row
      tabIndex={-1}
      className={clsx(
        'flex w-full pt-1',
        align === 'end' ? 'justify-end' : 'justify-start',
      )}
    >
      <div
        ref={rowRef}
        role="group"
        aria-label={resolvedGroupLabel}
        className={clsx(
          'flex w-full max-w-lg',
          align === 'end' ? 'justify-end' : 'justify-start',
        )}
        style={{ gap: STRIP_GAP }}
      >
        {items.slice(0, fit).map((view, position) => (
          <HistoryTile
            key={view.ref}
            view={view}
            name={itemLabel(labelPrefix, position, items.length)}
            single={single}
            observe
            onVisible={onVisible}
            onOpen={openRef}
          />
        ))}
        {more > 0 && items[fit] && (
          <TileButton
            data-more-images
            aria-label={`Show ${more} more ${more === 1 ? 'image' : 'images'}`}
            onClick={(event) => {
              const next = items[fit];
              if (next) openRef(next.ref, event.currentTarget);
            }}
            className={clsx(
              TILE_CLASS,
              'text-sm font-medium tabular-nums text-[var(--color-text-secondary)]',
            )}
            style={{ width: MORE_WIDTH, height: STRIP_HEIGHT }}
          >
            +{more}
          </TileButton>
        )}
      </div>
      {opened && (
        <ImageViewer
          images={toViewerImages(items)}
          total={items.length}
          start={opened.id}
          labelPrefix={labelPrefix}
          returnTo={[opened.from, rowRef.current]}
          onSelect={onLoad}
          onRetry={onLoad}
          onClose={() => setOpened(null)}
        />
      )}
    </div>
  );
}

/** Quiet control placed where the oldest announced image stands when older images exist. */
export function OlderImagesButton({
  loading,
  error,
  onLoadOlder,
}: {
  readonly loading: boolean;
  readonly error: boolean;
  readonly onLoadOlder: () => void;
}) {
  return (
    <div className="flex items-center gap-2 py-1">
      <button
        type="button"
        disabled={loading}
        aria-busy={loading || undefined}
        data-older-images
        onClick={onLoadOlder}
        className={clsx(
          'inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-[var(--color-border)]',
          'bg-[var(--color-surface-light)] px-3 py-1.5 text-xs font-medium text-[var(--color-text-secondary)]',
          'hover:text-[var(--color-text)] disabled:opacity-60',
          'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-text)]',
        )}
      >
        {loading && (
          <Loader2
            aria-hidden="true"
            className="size-3.5 animate-spin motion-reduce:animate-none"
          />
        )}
        <span>{loading ? 'Loading older images…' : 'Show older images'}</span>
      </button>
      {error && !loading && (
        <span role="status" className="text-xs text-[var(--color-text-muted)]">
          Could not load older images.
        </span>
      )}
    </div>
  );
}
