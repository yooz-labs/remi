/**
 * Human-facing copy for daemon errors shown in chat/banners (#1868).
 *
 * Maps `NOT_FOUND` (transcript/session history unavailable) to human copy on the
 * client so raw daemon text (or an older daemon's UUID-bearing message) is
 * never shown verbatim.
 */
export const TRANSCRIPT_NOT_FOUND_COPY = "This session's history is not available yet.";

export function formatDaemonErrorText(error: {
  readonly code?: string | undefined;
  readonly message?: string | undefined;
}): string {
  if (error.code === 'NOT_FOUND') {
    return TRANSCRIPT_NOT_FOUND_COPY;
  }
  return error.message ?? 'unknown';
}
