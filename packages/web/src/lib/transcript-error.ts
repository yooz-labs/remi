/**
 * Human-facing copy and retry helpers for daemon transcript errors (#1868).
 *
 * Maps transcript `NOT_FOUND` errors (identified by transcript-specific text or
 * `details.sessionId`/`details.currentSessionId`) to human copy so raw daemon
 * UUIDs from older daemons are not shown verbatim, while leaving non-transcript
 * `NOT_FOUND` errors (such as bullet-expand refusals) untouched.
 */
export const TRANSCRIPT_NOT_FOUND_COPY = "This session's history is not available yet.";

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isLegacyTranscriptNotFoundMessage(message: string): boolean {
  return (
    (message.startsWith('Transcript for session ') && message.endsWith(' not found')) ||
    message.startsWith('Subagent transcript not ready: ')
  );
}

export function isTranscriptNotFoundError(error: {
  readonly code?: string | undefined;
  readonly message?: string | undefined;
  readonly details?: Record<string, unknown> | undefined;
}): boolean {
  if (error.code !== 'NOT_FOUND') return false;
  if (error.message !== undefined) {
    if (
      error.message === TRANSCRIPT_NOT_FOUND_COPY ||
      isLegacyTranscriptNotFoundMessage(error.message)
    ) {
      return true;
    }
  }
  return (
    isNonEmptyString(error.details?.['sessionId']) ||
    isNonEmptyString(error.details?.['currentSessionId'])
  );
}

export function formatDaemonErrorText(error: {
  readonly code?: string | undefined;
  readonly message?: string | undefined;
  readonly details?: Record<string, unknown> | undefined;
}): string {
  if (isTranscriptNotFoundError(error)) {
    return TRANSCRIPT_NOT_FOUND_COPY;
  }
  return error.message ?? 'unknown';
}

/**
 * The session ID whose loaded-transcript marker should be cleared for retry
 * after a transcript load failure (`NOT_FOUND` or `LOAD_FAILED`), or undefined
 * when the error is unrelated or carries no `details.sessionId`.
 */
export function failedTranscriptSessionId(error: {
  readonly code?: string | undefined;
  readonly details?: Record<string, unknown> | undefined;
}): string | undefined {
  if (error.code !== 'NOT_FOUND' && error.code !== 'LOAD_FAILED') {
    return undefined;
  }
  const sessionId = error.details?.['sessionId'];
  return isNonEmptyString(sessionId) ? sessionId : undefined;
}
