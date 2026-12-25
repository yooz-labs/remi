/**
 * History image tiles, error rows, One line trigger, and "Show older images" control (ADR 0054).
 *
 * Reuses the sizing math (`message-images-layout.ts`) and modal viewer (`ImageViewer`) from I1w.
 * - One image: whole, at most 200x112; announced dimensions (or a 112px square when omitted) hold
 *   the place and never change when the image arrives.
 * - Several: one row of 68px tiles filling the measured chat column and ending in "+N" only for
 *   what does not fit.
 * - Waiting: quiet tile of the right shape; no spinner before 400 ms.
 * - Refusal: one quiet line without retry for gone/unsupported/too_large; "Try again" for the rest.
 * - One line: a >= 44px tappable control with an icon; nothing loads until tapped.
 * - Per-ref `useSyncExternalStore` updates only the affected tile or open dialog, never MessageList.
 */
import type { ChatMediaPhase, ChatMediaView, SessionChatMedia } from '@/lib/chat-media-store';
import { clsx } from 'clsx';
import { AlertTriangle, Image as ImageIcon, ImageOff, Loader2 } from 'lucide-react';
import {
  type ComponentProps,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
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

export type ChatMediaItemReader = (ref: string) => ChatMediaView | undefined;
export type ChatMediaItemSubscriber = (ref: string, listener: () => void) => () => void;

export interface ChatMediaProps {
  readonly view: 'previews' | 'line';
  readonly session: SessionChatMedia | undefined;
  readonly conversationId?: string | null;
  readonly getItem?: ChatMediaItemReader;
  readonly subscribeItem?: ChatMediaItemSubscriber;
  readonly onVisible: (ref: string, visible: boolean) => void;
  readonly onDialogOpen?: (ref: string | null) => void;
  readonly onLoad: (ref: string) => void;
  readonly onRetry?: (ref: string) => void;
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

/** Announced size holds the tile's place; accepted dimensions fit inside without moving the chat. */
function announcedSize(view: ChatMediaView): { readonly width: number; readonly height: number } {
  return { width: view.item.width ?? 0, height: view.item.height ?? 0 };
}

const noopSubscribe = () => () => {};

/** Subscribe to a single item's phase/URL updates without re-rendering parent components. */
function useLiveItem(
  initial: ChatMediaView,
  subscribeItem?: ChatMediaItemSubscriber,
  getItem?: ChatMediaItemReader,
): ChatMediaView {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      subscribeItem ? subscribeItem(initial.ref, onStoreChange) : noopSubscribe(),
    [subscribeItem, initial.ref],
  );
  const getSnapshot = useCallback(
    () => (getItem ? (getItem(initial.ref) ?? initial) : initial),
    [getItem, initial],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Live-updating dialog wrapper using `useSyncExternalStore` like tiles, and counting as on screen. */
function LiveImageViewer({
  items,
  start,
  labelPrefix,
  returnTo,
  subscribeItem,
  getItem,
  onDialogOpen,
  onSelect,
  onRetry,
  onClose,
}: {
  readonly items: readonly ChatMediaView[];
  readonly start: string;
  readonly labelPrefix: string;
  readonly returnTo: ReadonlyArray<HTMLElement | null>;
  readonly subscribeItem?: ChatMediaItemSubscriber;
  readonly getItem?: ChatMediaItemReader;
  readonly onDialogOpen?: (ref: string | null) => void;
  readonly onSelect: (ref: string) => void;
  readonly onRetry: (ref: string) => void;
  readonly onClose: () => void;
}) {
  const [shownId, setShownId] = useState(start);
  const onDialogOpenRef = useRef(onDialogOpen);
  onDialogOpenRef.current = onDialogOpen;

  const activeInitial = items.find((view) => view.ref === shownId) ?? items[0];
  const activeLive = useLiveItem(
    activeInitial ??
      ({
        ref: shownId,
        item: {
          ref: shownId,
          entryUuid: '',
          at: '',
          origin: 'tool',
          mediaType: 'image/png',
          byteLength: 0,
        },
        phase: 'idle',
        url: null,
        width: 0,
        height: 0,
        mediaType: 'image/png',
        loadingSince: null,
      } satisfies ChatMediaView),
    subscribeItem,
    getItem,
  );

  useEffect(() => {
    onDialogOpenRef.current?.(activeLive.ref);
  }, [activeLive.ref]);

  useEffect(() => {
    return () => {
      onDialogOpenRef.current?.(null);
    };
  }, []);

  const liveItems = items.map((view) =>
    view.ref === activeLive.ref ? activeLive : (getItem?.(view.ref) ?? view),
  );

  const handleSelect = (ref: string) => {
    setShownId(ref);
    onSelect(ref);
  };

  return (
    <ImageViewer
      images={toViewerImages(liveItems)}
      total={liveItems.length}
      start={start}
      labelPrefix={labelPrefix}
      returnTo={returnTo}
      onSelect={handleSelect}
      onRetry={onRetry}
      onClose={onClose}
    />
  );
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
        if (typeof document === 'undefined' || button.isConnected || document.activeElement !== document.body) return;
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
  view: initialView,
  name,
  single,
  observe,
  subscribeItem,
  getItem,
  onVisible,
  onOpen,
}: {
  readonly view: ChatMediaView;
  readonly name: string;
  readonly single: boolean;
  readonly observe: boolean;
  readonly subscribeItem?: ChatMediaItemSubscriber;
  readonly getItem?: ChatMediaItemReader;
  readonly onVisible: (ref: string, visible: boolean) => void;
  readonly onOpen: (ref: string, from: HTMLElement) => void;
}) {
  const view = useLiveItem(initialView, subscribeItem, getItem);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const onVisibleRef = useRef(onVisible);
  onVisibleRef.current = onVisible;
  const showSpinner = useDelayedSpinner(view.phase === 'loading', view.loadingSince);
  const errorCopy = chatMediaErrorCopy(view.phase);

  useEffect(() => {
    if (!observe) return;
    const el = wrapRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const ref = view.ref;
    const observer = new IntersectionObserver(
      (entries) => {
        const isVisible = entries.some((entry) => entry.isIntersecting);
        onVisibleRef.current(ref, isVisible);
      },
      { rootMargin: '200px 0px' },
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
      onVisibleRef.current(ref, false);
    };
  }, [observe, view.ref]);

  // Fixed by announced dimensions (or 112px/68px fallback when absent) so arrival never moves chat.
  const size = announcedSize(view);
  const boxStyle = single
    ? singleBox(size)
    : { width: tileWidth(size), height: STRIP_HEIGHT };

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
  subscribeItem,
  getItem,
  onDialogOpen,
  onLoad,
  onRetry,
}: {
  readonly items: readonly ChatMediaView[];
  readonly labelPrefix?: string;
  readonly inBubble?: boolean;
  readonly align?: 'start' | 'end';
  readonly subscribeItem?: ChatMediaItemSubscriber;
  readonly getItem?: ChatMediaItemReader;
  readonly onDialogOpen?: (ref: string | null) => void;
  readonly onLoad: (ref: string) => void;
  readonly onRetry?: (ref: string) => void;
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
          ? '-mx-2 -my-1 flex min-h-11 items-center gap-1.5 rounded-md px-2 text-xs font-medium underline underline-offset-2 hover:opacity-80 focus-visible:outline-2 focus-visible:outline-current'
          : 'inline-flex min-h-11 items-center gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-light)] px-3.5 py-2 text-xs font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-text)]',
      )}
    >
      <ImageIcon
        aria-hidden="true"
        className={clsx('shrink-0', inBubble ? 'size-3.5 opacity-80' : 'size-4 text-[var(--color-text-muted)]')}
      />
      <span>{imageCountText(items.length)}</span>
    </TileButton>
  );

  const dialog = opened && (
    <LiveImageViewer
      items={items}
      start={opened.id}
      labelPrefix={labelPrefix}
      returnTo={[opened.from, rowRef.current]}
      subscribeItem={subscribeItem}
      getItem={getItem}
      onDialogOpen={onDialogOpen}
      onSelect={onLoad}
      onRetry={onRetry ?? onLoad}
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

/** Single-item wrapper so switching to SingleErrorRow only re-renders this strip, not MessageList. */
function SingleHistoryStrip({
  view: initialView,
  align,
  labelPrefix,
  groupLabel,
  subscribeItem,
  getItem,
  onVisible,
  onDialogOpen,
  onLoad,
  onRetry,
}: {
  readonly view: ChatMediaView;
  readonly align: 'start' | 'end';
  readonly labelPrefix: string;
  readonly groupLabel: string;
  readonly subscribeItem?: ChatMediaItemSubscriber;
  readonly getItem?: ChatMediaItemReader;
  readonly onVisible: (ref: string, visible: boolean) => void;
  readonly onDialogOpen?: (ref: string | null) => void;
  readonly onLoad: (ref: string) => void;
  readonly onRetry: (ref: string) => void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [opened, setOpened] = useState<{ id: string; from: HTMLElement } | null>(null);
  const view = useLiveItem(initialView, subscribeItem, getItem);

  if (chatMediaErrorCopy(view.phase)) {
    return <SingleErrorRow view={view} align={align} onRetry={onRetry} />;
  }

  const openRef = (ref: string, from: HTMLElement) => {
    onLoad(ref);
    setOpened({ id: ref, from });
  };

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
        aria-label={groupLabel}
        className={clsx(
          'flex w-full',
          align === 'end' ? 'justify-end' : 'justify-start',
        )}
        style={{ gap: STRIP_GAP }}
      >
        <HistoryTile
          view={view}
          name={itemLabel(labelPrefix, 0, 1)}
          single
          observe
          subscribeItem={subscribeItem}
          getItem={getItem}
          onVisible={onVisible}
          onOpen={openRef}
        />
      </div>
      {opened && (
        <LiveImageViewer
          items={[view]}
          start={opened.id}
          labelPrefix={labelPrefix}
          returnTo={[opened.from, rowRef.current]}
          subscribeItem={subscribeItem}
          getItem={getItem}
          onDialogOpen={onDialogOpen}
          onSelect={onLoad}
          onRetry={onRetry}
          onClose={() => setOpened(null)}
        />
      )}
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
  subscribeItem,
  getItem,
  onVisible,
  onDialogOpen,
  onLoad,
  onRetry,
}: {
  readonly items: readonly ChatMediaView[];
  readonly mode: 'previews' | 'line';
  readonly align?: 'start' | 'end';
  readonly labelPrefix?: string;
  readonly groupLabel?: string;
  readonly subscribeItem?: ChatMediaItemSubscriber;
  readonly getItem?: ChatMediaItemReader;
  readonly onVisible: (ref: string, visible: boolean) => void;
  readonly onDialogOpen?: (ref: string | null) => void;
  readonly onLoad: (ref: string) => void;
  readonly onRetry?: (ref: string) => void;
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
  }, [mode, items.length]);

  if (items.length === 0) return null;

  const retryFn = onRetry ?? onLoad;

  if (mode === 'line') {
    return (
      <HistoryImageLine
        items={items}
        labelPrefix={labelPrefix}
        align={align}
        subscribeItem={subscribeItem}
        getItem={getItem}
        onDialogOpen={onDialogOpen}
        onLoad={onLoad}
        onRetry={retryFn}
      />
    );
  }

  const single = items.length === 1;
  const only = items[0];
  const resolvedGroupLabel =
    groupLabel ?? (single ? 'Image from agent' : 'Images from agent');

  if (single && only) {
    return (
      <SingleHistoryStrip
        view={only}
        align={align}
        labelPrefix={labelPrefix}
        groupLabel={resolvedGroupLabel}
        subscribeItem={subscribeItem}
        getItem={getItem}
        onVisible={onVisible}
        onDialogOpen={onDialogOpen}
        onLoad={onLoad}
        onRetry={retryFn}
      />
    );
  }

  // Fit using announced dimensions so arrival of any image never changes which tiles fit.
  const fit = tilesThatFit(
    items.map((view) => tileWidth(announcedSize(view))),
    room,
  );
  const more = items.length - fit;

  const openRef = (ref: string, from: HTMLElement) => {
    onLoad(ref);
    setOpened({ id: ref, from });
  };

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
          'flex w-full',
          align === 'end' ? 'justify-end' : 'justify-start',
        )}
        style={{ gap: STRIP_GAP }}
      >
        {items.slice(0, fit).map((view, position) => (
          <HistoryTile
            key={view.ref}
            view={view}
            name={itemLabel(labelPrefix, position, items.length)}
            single={false}
            observe
            subscribeItem={subscribeItem}
            getItem={getItem}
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
        <LiveImageViewer
          items={items}
          start={opened.id}
          labelPrefix={labelPrefix}
          returnTo={[opened.from, rowRef.current]}
          subscribeItem={subscribeItem}
          getItem={getItem}
          onDialogOpen={onDialogOpen}
          onSelect={onLoad}
          onRetry={retryFn}
          onClose={() => setOpened(null)}
        />
      )}
    </div>
  );
}

/** Quiet centered divider control placed above the oldest announced image when older images exist. */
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
    <div className="flex flex-col items-center gap-1 py-1 px-2">
      <div className="flex w-full items-center gap-2">
        <div className="h-px flex-1 bg-[var(--color-border)]" />
        <button
          type="button"
          disabled={loading}
          aria-busy={loading || undefined}
          data-older-images
          onClick={onLoadOlder}
          className={clsx(
            'inline-flex min-h-7 items-center gap-1.5 rounded-full border border-[var(--color-border)]',
            'bg-[var(--color-surface-light)] px-3 py-1 text-[11px] font-medium text-[var(--color-text-secondary)]',
            'whitespace-nowrap hover:text-[var(--color-text)] disabled:opacity-60',
            'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-text)]',
          )}
        >
          {loading && (
            <Loader2
              aria-hidden="true"
              className="size-3 animate-spin motion-reduce:animate-none"
            />
          )}
          <span>{loading ? 'Loading older images…' : 'Show older images'}</span>
        </button>
        <div className="h-px flex-1 bg-[var(--color-border)]" />
      </div>
      {error && !loading && (
        <span role="status" className="text-[11px] text-[var(--color-text-muted)]">
          Could not load older images.
        </span>
      )}
    </div>
  );
}
