/**
 * The sender label of an agent-submitted user row (M2), shared by the transcript bubble and the
 * session tile preview so both read one attribution (`lib/transcript-messages`). The visible text
 * is short; the full description is what a screen reader announces.
 */

import { attributionText } from '@/lib/transcript-messages';
import type { SenderAttribution } from '@/types';
import { clsx } from 'clsx';

export function SenderAttributionLabel({
  attribution,
  className,
}: {
  readonly attribution: SenderAttribution;
  readonly className?: string;
}) {
  const { label, description } = attributionText(attribution);
  return (
    <span
      className={clsx(
        'inline-flex shrink-0 items-center rounded border border-current/30 px-1 font-mono text-[10px] leading-4 opacity-80',
        className,
      )}
      title={description}
      data-sender-attribution={attribution}
    >
      <span aria-hidden="true">{label}</span>
      <span className="sr-only">{description}</span>
    </span>
  );
}
