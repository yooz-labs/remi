/**
 * ChatView component.
 *
 * Main chat interface combining header, messages, and input. Always renders in
 * the rich chat mode (markdown, tool grouping, pinned question stack).
 */

import { useEdgeSwipeBack } from '@/hooks/useEdgeSwipeBack';
import { useKeyboard } from '@/hooks/useKeyboard';
import { hapticImpact } from '@/lib/haptics';
import type { ReplyContext } from '@/lib/reply-format';
import { harnessLabel } from '@/lib/session-display';
import {
  type CodexComposerConnection,
  type CodexComposerReadiness,
  type CodexComposerSession,
  type CodexReadinessOptions,
  projectCodexComposerReadiness,
} from '@/lib/structured-chat';
import type { ConnectionState, UIMessage, UIQuestion, UISession } from '@/types';
import { clsx } from 'clsx';
import { Lock } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { BrowserLinks, type BrowserLinksProps } from './BrowserLinks';
import { FileDownload, type FileDownloadProps } from './FileDownload';
import { ChatHeader, type ChatHeaderDelegation } from './ChatHeader';
import { ImageUpload } from './ImageUpload';
import { InputArea } from './InputArea';
import { MessageList } from './MessageList';
import { type AuqSelection, QuestionCard } from './QuestionCard';
import type { ImageUploadState } from './ImageUpload';

/** View mode for the chat interface */
export type ViewMode = 'compact' | 'chat';

/** The composer notice for an `agy` session reached through the relay (CP-FINAL seam finding 2). */
export const AGY_RELAY_CHAT_UNAVAILABLE =
  'Antigravity chat is not available over the relay. Connect directly with a signed device to chat with an ACP session, or reply in its terminal.';

/** Default time before an unbound Codex thread wait surfaces host guidance. */
export const DEFAULT_CODEX_THREAD_STALL_MS = 10_000;

export type ComposerAvailabilityConnection = Partial<ConnectionState> &
  Pick<ConnectionState, 'structuredChatEnabled' | 'structuredChatSessions'>;

function hasFullCodexRouteState(
  connection: ConnectionState | ComposerAvailabilityConnection,
): connection is CodexComposerConnection {
  return connection.status !== undefined && connection.mode !== undefined;
}

/**
 * Why the composer is off for a session, or null when it is ready (#1881 P2).
 *
 * The daemon's `acceptsTypedChat` decides first: `false` means the session has no chat writer,
 * so the composer says to reply in the terminal. Over the relay, every `agy` session is off
 * whatever the flag says, and the notice says so rather than pointing at a terminal a headless ACP
 * session does not have. For Codex, readiness comes from the shared `projectCodexComposerReadiness`
 * projection (connecting, waiting for thread, submitting, ready, needs reconnect, or unavailable).
 */
export function chatUnavailableReason(
  session: Pick<
    UISession,
    | 'id'
    | 'connectionId'
    | 'harness'
    | 'harnessSessionId'
    | 'acceptsTypedChat'
    | 'attachState'
    | 'connectionStatus'
    | 'source'
  >,
  connection: ConnectionState | ComposerAvailabilityConnection | null | undefined,
  options?: CodexReadinessOptions,
): string | null {
  if (session.harness === 'agy' && connection?.mode === 'relay') return AGY_RELAY_CHAT_UNAVAILABLE;
  const legacyWriter =
    session.harness === undefined || session.harness === 'claude' || session.harness === 'codex';
  if (session.acceptsTypedChat === false || (session.acceptsTypedChat === undefined && !legacyWriter)) {
    return `This ${harnessLabel(session.harness) ?? 'Claude'} session is read-only from Remi; reply in the terminal.`;
  }
  if (session.harness === 'codex') {
    if (!connection) {
      const readiness = projectCodexComposerReadiness(session as CodexComposerSession, null, options);
      return readiness.status === 'ready' ? null : readiness.message;
    }
    if (hasFullCodexRouteState(connection)) {
      const readiness = projectCodexComposerReadiness(
        session as CodexComposerSession,
        connection,
        options,
      );
      return readiness.status === 'ready' ? null : readiness.message;
    }
    if (!connection.structuredChatEnabled && !connection.structuredChatSessions?.includes(session.id)) {
      return connection.structuredChatNeedsReconnect === true
        ? 'Delivery unknown. Check the session, then reconnect before sending again.'
        : 'Codex chat is waiting for the connection or submission. After an unknown delivery, check the session and reconnect.';
    }
    return null;
  }
  return null;
}

/**
 * Whether the composer offers Reconnect (#1881 P2): only an active Codex session with a chat
 * writer whose current socket generation is blocked after an unknown delivery (`needs_reconnect`).
 * Read-only, startup, waiting, in-flight, and wrong-child/binding states never offer Reconnect.
 */
export function chatReconnectAvailable(
  session: Pick<
    UISession,
    | 'id'
    | 'connectionId'
    | 'harness'
    | 'harnessSessionId'
    | 'acceptsTypedChat'
    | 'attachState'
    | 'connectionStatus'
    | 'source'
  >,
  connection: ConnectionState | ComposerAvailabilityConnection | null | undefined,
): boolean {
  if (session.harness !== 'codex' || session.acceptsTypedChat === false || !connection) return false;
  if (hasFullCodexRouteState(connection)) {
    return (
      projectCodexComposerReadiness(session as CodexComposerSession, connection).status ===
      'needs_reconnect'
    );
  }
  return connection.structuredChatNeedsReconnect === true;
}

interface ChatViewProps {
  readonly session: UISession;
  readonly messages: readonly UIMessage[];
  /** Pending prompts for this session, oldest first. Multiple can be in flight
   *  (main agent + a subagent, #419/#437); rendered as a stack of cards. */
  readonly questions?: readonly UIQuestion[];
  readonly error?: string | null;
  /** Send a regular user input message. Reply context (when set) is wrapped
   *  into a markdown blockquote inside this callback's caller (#401). Returning
   *  `false` indicates a pre-invocation refusal and keeps the draft. */
  readonly onSend: (message: string) => boolean | void;
  readonly codexReadiness?: CodexComposerReadiness | null | undefined;
  readonly sendRefusal?: string | null | undefined;
  readonly onDismissSendRefusal?: (() => void) | undefined;
  readonly onDraftChange?: (() => void) | undefined;
  readonly onRefreshSession?: (() => void) | undefined;
  readonly terminalAvailable?: boolean | undefined;
  readonly onOpenTerminal?: (() => void) | undefined;
  readonly codexThreadStallMs?: number | undefined;
  readonly chatUnavailable?: string | null;
  readonly onReconnectChat?: (() => void) | undefined;
  /** Answer a specific pending question. Routes through sendAnswer keyed by the
   *  question itself; decoupled from onSend so the bottom InputArea no longer
   *  hijacks input when a question is pending (#401). Non-optional so the
   *  decoupling can't be accidentally dropped back onto onSend. */
  readonly onAnswer: (question: UIQuestion, answer: string) => void;
  /** #627: submit a structured AskUserQuestion answer (per-sub-question selections);
   *  the daemon answers it through the held hook (#1127). */
  readonly onAuqAnswer?: (question: UIQuestion, selections: AuqSelection[]) => void;
  /** #627: cancel a pending question (through its held hook, or Esc). The
   *  never-stuck floor, surfaced on every card. */
  readonly onCancelQuestion?: (question: UIQuestion) => void;
  /** Long-press on a message bubble fires this with the message; consumer
   *  records it as the active reply context for the session (#401). */
  readonly onReply?: (message: UIMessage) => void;
  /** Tap-to-retry a 'failed' message bubble (#663). */
  readonly onRetryMessage?: (message: UIMessage) => void;
  /** Active reply context for this session, if any (#401). */
  readonly replyContext?: ReplyContext | null;
  /** Clear the active reply context (X button on the InputArea banner). */
  readonly onClearReply?: () => void;
  readonly onCancel?: () => void;
  readonly onRetry?: () => void;
  readonly onBack?: () => void;
  readonly onOpenSessions?: () => void;
  readonly sessionCount?: number;
  readonly totalUnread?: number;
  readonly onCopyConversation?: () => void;
  readonly onClearMessages?: () => void;
  readonly onExportText?: () => void;
  readonly onBulletExpand?: (bulletId: number) => void;
  readonly onDetach?: () => void;
  /** Stop (kill) the active session (#637). */
  readonly onEndSession?: () => void;
  /** A delegated worker's badge and Take over / Hand back (M2). */
  readonly delegation?: ChatHeaderDelegation | undefined;
  readonly showTimestamps?: boolean;
  readonly browserLinks?: BrowserLinksProps;
  readonly fileDownload?: FileDownloadProps;
  readonly imageUpload?: {
    readonly enabled: boolean;
    readonly state: ImageUploadState;
    readonly onSelect: (file: File) => void;
    readonly onCancel: () => void;
    readonly onDismiss: () => void;
    readonly onAddToDraft?: () => void;
    readonly onAbandonDraft?: () => void;
  };
  readonly className?: string;
}

export function ChatView({
  session,
  messages,
  questions,
  error,
  onSend,
  codexReadiness,
  sendRefusal,
  onDismissSendRefusal,
  onDraftChange,
  onRefreshSession,
  terminalAvailable = false,
  onOpenTerminal,
  codexThreadStallMs = DEFAULT_CODEX_THREAD_STALL_MS,
  chatUnavailable,
  onReconnectChat,
  onAnswer,
  onAuqAnswer,
  onCancelQuestion,
  onReply,
  onRetryMessage,
  replyContext,
  onClearReply,
  onCancel,
  onRetry,
  onBack,
  onOpenSessions,
  sessionCount,
  totalUnread,
  onCopyConversation,
  onClearMessages,
  onExportText,
  onBulletExpand,
  onDetach,
  onEndSession,
  delegation,
  showTimestamps = true,
  imageUpload,
  browserLinks,
  fileDownload,
  className,
}: ChatViewProps) {
  // The redesigned chat always uses the rich "chat" rendering (markdown, tool
  // grouping, pinned question cards). The legacy compact toggle was removed.
  const [viewMode] = useState<ViewMode>('chat');
  const { isVisible: keyboardVisible, height: keyboardHeight } = useKeyboard();
  // 'evaluating' (auto-approve deciding a permission, #576) counts as busy so
  // the in-chat typing indicator stays consistent with the "Working" pill.
  const isAgentBusy =
    session.status === 'thinking' ||
    session.status === 'executing' ||
    session.status === 'evaluating';
  const isConnected = session.connectionStatus === 'connected';
  // Read-only: this session's connection is queued behind another client
  // holding the exclusive write lock (#662/#663). Rare -- the daemon
  // FIFO-promotes on disconnect and same-device reconnects self-heal via
  // reclaim -- but must be visible instead of silently dropping input.
  const isQueued = session.attachState === 'queued';

  // Render a stack of QuestionCards (main + any subagent prompts, #437) pinned
  // at the top of the chat. A pending card needs a live connection; an
  // already-answered card stays briefly regardless. primaryQuestion routes the
  // InputArea's answer callback (the bottom input itself never shows the
  // quick-response chips now -- the pinned card owns answering).
  const questionList = questions ?? [];
  const primaryQuestion = questionList[0] ?? null;
  // An answered or resolved-elsewhere card (#652) stays briefly regardless of
  // connection so the user sees confirmation; a still-pending card needs a live
  // connection to be actionable.
  const chatCards = questionList.filter(
    (q) => q.awaitingRelayOutcome || q.answeredWith != null || q.resolvedReason != null || isConnected,
  );

  // iOS edge-swipe back (#411): rightward swipe from the left edge pops
  // the chat back to the session list. Mirrors the native iOS gesture.
  // Only active when we have an onBack consumer and a non-finger pointer
  // is rare on the touch screens this targets.
  const handleEdgeSwipeBack = useCallback(() => {
    hapticImpact('light');
    onBack?.();
  }, [onBack]);
  const swipeBackHandlers = useEdgeSwipeBack(handleEdgeSwipeBack);

  const [threadWaitStalled, setThreadWaitStalled] = useState(false);
  const waitingForThread = codexReadiness?.status === 'waiting_for_thread';
  useEffect(() => {
    setThreadWaitStalled(false);
    if (!waitingForThread) return;
    const timer = setTimeout(() => setThreadWaitStalled(true), codexThreadStallMs);
    return () => clearTimeout(timer);
  }, [waitingForThread, session.id, session.connectionId, codexThreadStallMs]);

  const codexStatusMessage = codexReadiness
    ? codexReadiness.status === 'ready'
      ? null
      : codexReadiness.status === 'waiting_for_thread'
        ? threadWaitStalled
          ? codexReadiness.stalledMessage
          : codexReadiness.message
        : codexReadiness.message
    : (chatUnavailable ?? null);
  const showReconnectButton = codexReadiness
    ? codexReadiness.status === 'needs_reconnect' && Boolean(onReconnectChat)
    : Boolean(chatUnavailable && onReconnectChat);
  const showTerminalAction =
    codexReadiness?.status === 'waiting_for_thread' &&
    threadWaitStalled &&
    terminalAvailable &&
    Boolean(onOpenTerminal);
  const showRefreshAction =
    codexReadiness?.status === 'waiting_for_thread' &&
    threadWaitStalled &&
    !showTerminalAction &&
    Boolean(onRefreshSession);
  const composerUnavailable = codexReadiness
    ? codexReadiness.status !== 'ready'
    : Boolean(chatUnavailable);
  const composerPlaceholder = !isConnected
    ? 'Not connected'
    : isQueued
      ? 'Read-only'
      : codexReadiness
        ? codexReadiness.status === 'ready'
          ? 'Message Codex…'
          : codexReadiness.status === 'connecting'
            ? 'Connecting to Codex…'
            : codexReadiness.status === 'waiting_for_thread'
              ? 'Waiting for Codex thread…'
              : codexReadiness.status === 'submitting'
                ? 'Sending…'
                : codexReadiness.status === 'needs_reconnect'
                  ? 'Reconnect required before sending…'
                  : codexReadiness.reason === 'read_only' || codexReadiness.reason === 'queued'
                    ? 'Read-only'
                    : codexReadiness.reason === 'offline'
                      ? 'Not connected'
                      : 'Unavailable'
        : 'Type a message...';

  return (
    <div
      {...(onBack ? swipeBackHandlers : {})}
      className={clsx(
        'flex h-full flex-col overflow-x-hidden bg-[var(--color-surface)]',
        className,
      )}
      style={{ paddingBottom: keyboardVisible ? `${keyboardHeight}px` : undefined }}
    >
      <ChatHeader
        session={session}
        onBack={onBack}
        onOpenSessions={onOpenSessions}
        sessionCount={sessionCount}
        totalUnread={totalUnread}
        onCopyConversation={onCopyConversation}
        onClearMessages={onClearMessages}
        onExportText={onExportText}
        onDetach={onDetach}
        onEndSession={onEndSession}
        delegation={delegation}
      />

      {/* Read-only banner (#662/#663): another client holds the write lock.
          Rendered above the question stack so it's the first thing noticed. */}
      {isQueued && (
        <div className="flex shrink-0 items-center gap-2 border-b border-[var(--color-border)] bg-[var(--color-warning)]/10 px-4 py-2 text-xs text-[var(--color-warning)]">
          <Lock className="size-3.5 shrink-0" />
          <span>Read-only: another device is attached to this session. Waiting for control.</span>
        </div>
      )}

      {/* Pinned question stack -- the headline interaction. One card per
          concurrent prompt (main + any subagent prompts, #437). Kept above
          the scroll so the answer is always reachable without scrolling. */}
      {chatCards.length > 0 && (
        <div className="shrink-0 border-b border-[var(--color-border)] bg-[var(--color-surface)] pb-1">
          {chatCards.map((q) => (
            <QuestionCard
              key={q.id}
              question={q}
              onAnswer={(answer) => onAnswer(q, answer)}
              {...(onAuqAnswer ? { onAuqAnswer: (sel: AuqSelection[]) => onAuqAnswer(q, sel) } : {})}
              {...(onCancelQuestion ? { onCancel: () => onCancelQuestion(q) } : {})}
            />
          ))}
        </div>
      )}

      <MessageList
        messages={messages}
        agentStatus={session.status}
        error={error}
        onRetry={onRetry}
        onBulletExpand={onBulletExpand}
        onReply={onReply}
        onRetryMessage={onRetryMessage}
        viewMode={viewMode}
        keyboardVisible={keyboardVisible}
        showTimestamps={showTimestamps}
      />

      {/* Subagent views are read-only monitoring (their id is an agentId, not a
          real daemon session), so there is no input to route (#499 phase 3). */}
      {!session.isSubagent && (
        <>
          {codexStatusMessage && (
            <div
              role="status"
              data-codex-status={codexReadiness?.status ?? 'unavailable'}
              className="flex items-center gap-3 px-4 py-2 text-xs text-[var(--color-text-muted)]"
            >
              <p className="flex-1">{codexStatusMessage}</p>
              {showTerminalAction && onOpenTerminal && (
                <button
                  type="button"
                  onClick={onOpenTerminal}
                  className="rounded-lg border border-[var(--color-border)] px-3 py-2 font-medium text-[var(--color-text)]"
                >
                  Open Terminal
                </button>
              )}
              {showRefreshAction && onRefreshSession && (
                <button
                  type="button"
                  onClick={onRefreshSession}
                  className="rounded-lg border border-[var(--color-border)] px-3 py-2 font-medium text-[var(--color-text)]"
                >
                  Check session
                </button>
              )}
              {showReconnectButton && onReconnectChat && (
                <button
                  type="button"
                  onClick={onReconnectChat}
                  className="rounded-lg border border-[var(--color-border)] px-3 py-2 font-medium text-[var(--color-text)]"
                >
                  Reconnect
                </button>
              )}
            </div>
          )}
          {sendRefusal && (
            <div
              role="alert"
              className="flex items-center gap-2 border-t border-[var(--color-error)]/30 bg-[var(--color-error)]/10 px-4 py-2 text-xs text-[var(--color-error)]"
            >
              <p className="flex-1">{sendRefusal}</p>
              {onDismissSendRefusal && (
                <button
                  type="button"
                  onClick={onDismissSendRefusal}
                  className="rounded px-2 py-1 font-medium hover:bg-[var(--color-error)]/10"
                  aria-label="Dismiss refusal"
                >
                  Dismiss
                </button>
              )}
            </div>
          )}
          {browserLinks && <BrowserLinks {...browserLinks} />}
          {fileDownload && <FileDownload key={`file-download:${session.connectionId}:${session.id}`} {...fileDownload} />}
          {imageUpload && (session.harness === undefined || session.harness === 'claude') && <ImageUpload key={`${session.connectionId}:${session.id}`} {...imageUpload} />}
          <InputArea
            onSend={onSend}
            onDraftChange={onDraftChange}
            hasImageDraft={
              imageUpload?.state.phase === 'staged' && imageUpload.state.draft?.phase === 'inserted'
            }
            onAnswer={(answer) => {
              if (primaryQuestion) onAnswer(primaryQuestion, answer);
            }}
            onCancel={onCancel}
            question={null}
            isAgentBusy={isAgentBusy}
            disabled={
              !isConnected ||
              composerUnavailable ||
              isQueued ||
              (imageUpload?.state.phase === 'staged' && imageUpload.state.draft?.phase === 'inserting')
            }
            replyContext={replyContext ?? null}
            onClearReply={onClearReply}
            // Session-scoped draft persistence so a half-typed message survives
            // app suspension on iOS (#226) and switching to a different session
            // doesn't leak the draft across.
            draftKey={`remi-draft-${session.id}`}
            placeholder={composerPlaceholder}
          />
        </>
      )}
    </div>
  );
}
