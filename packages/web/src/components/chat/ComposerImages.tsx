/**
 * The images of a draft on the unified path (ADR 0053): the picker beside the message box, and one
 * chip per image above it. An image goes out with the text, in the same Send.
 */

import type { ComposerImage } from '@/lib/unified-composer';
import { clsx } from 'clsx';
import { AlertCircle, ImageIcon, ImagePlus, LoaderCircle, X } from 'lucide-react';
import { useRef } from 'react';

export interface ComposerImagesProps {
  /** Whether the session takes images. False hides the picker, and never a chip that is there. */
  readonly available: boolean;
  readonly canAdd: boolean;
  readonly images: readonly ComposerImage[];
  readonly onAdd: (file: File) => void;
  readonly onRemove: (id: string) => void;
}

export function ComposerImagePicker({
  canAdd,
  onAdd,
}: Pick<ComposerImagesProps, 'canAdd' | 'onAdd'>) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={inputRef}
        className="hidden"
        type="file"
        accept="image/png,image/jpeg"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          // The same file can be chosen again.
          event.currentTarget.value = '';
          if (file) onAdd(file);
        }}
        tabIndex={-1}
        aria-hidden="true"
        data-composer-image-input="true"
      />
      <button
        type="button"
        disabled={!canAdd}
        onClick={() => inputRef.current?.click()}
        className="flex size-10 shrink-0 items-center justify-center rounded-full bg-[var(--color-surface-light)] text-[var(--color-text-secondary)] transition-colors hover:text-[var(--color-text)] disabled:cursor-not-allowed disabled:opacity-50"
        aria-label="Add image"
        title="Add a PNG or JPEG image, up to 10 MiB"
      >
        <ImagePlus aria-hidden="true" className="size-5" />
      </button>
    </>
  );
}

export function ComposerImageChips({
  images,
  onRemove,
  sendable,
}: Pick<ComposerImagesProps, 'images' | 'onRemove'> & {
  /** False on the older path, which sends no images from the box. Then this says what to do. */
  readonly sendable: boolean;
}) {
  if (images.length === 0) return null;
  return (
    <div className="border-t border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2">
      <ul aria-label="Images on this draft" className="flex flex-wrap gap-2">
        {images.map((image) => {
          const lost = image.phase === 'failed' || image.phase === 'expired';
          return (
            <li
              key={image.id}
              data-composer-image={image.phase}
              className={clsx(
                'flex min-w-0 max-w-full items-center gap-2 rounded-xl border px-3 py-1.5 text-xs',
                lost
                  ? 'border-[var(--color-warning)]/50 bg-[var(--color-warning)]/10'
                  : 'border-[var(--color-border)] bg-[var(--color-surface-light)]',
              )}
            >
              {lost ? (
                <AlertCircle aria-hidden="true" className="size-4 shrink-0 text-[var(--color-warning)]" />
              ) : image.phase === 'uploading' ? (
                <LoaderCircle
                  aria-hidden="true"
                  className="size-4 shrink-0 animate-spin text-[var(--color-primary)]"
                />
              ) : (
                <ImageIcon aria-hidden="true" className="size-4 shrink-0 text-[var(--color-primary)]" />
              )}
              <span className="min-w-0">
                <span className="block max-w-48 truncate text-[var(--color-text)]">{image.filename}</span>
                {lost && (
                  <span role="alert" className="block break-words text-[var(--color-text-secondary)]">
                    {image.message}
                  </span>
                )}
                {image.phase === 'uploading' && (
                  <span className="block tabular-nums text-[var(--color-text-muted)]">
                    Uploading, {Math.floor(image.progress * 100)}%
                  </span>
                )}
              </span>
              <button
                type="button"
                onClick={() => onRemove(image.id)}
                className="-mr-1.5 flex size-8 shrink-0 items-center justify-center rounded-full text-[var(--color-text-muted)] hover:bg-[var(--color-surface-elevated)] hover:text-[var(--color-text)]"
                aria-label={`Remove ${image.filename}`}
              >
                <X aria-hidden="true" className="size-4" />
              </button>
            </li>
          );
        })}
      </ul>
      {!sendable && (
        <p role="status" className="mt-2 text-xs text-[var(--color-text-secondary)]">
          {images.length === 1 ? 'Remove the image' : 'Remove the images'} to send the text alone.
        </p>
      )}
    </div>
  );
}
