import type { SessionActionsView } from '@/hooks/useSessionActions';
import { SessionActionSheet } from './SessionActionSheet';
/**
 * ChatView component.
 *
 * Main chat interface combining header, messages, and input. Always renders in
 * the rich chat mode (markdown, tool grouping, pinned question stack).
 */

import { useEdgeSwipeBack } from '@/hooks/useEdgeSwipeBack';
import { useKeyboard } from '@/hooks/useKeyboard';
import type { CodexVisibleNotice } from '@/lib/codex-startup-notice';
import { draftKeyOf } from '@/lib/composer-draft';
import {
  type ComposerConnection,
  type ComposerReadiness,
  type ComposerSession,
  projectComposerReadiness,
} from '@/lib/composer-readiness';
import { hapticImpact } from '@/lib/haptics';
import {
  type CodexComposerReadiness,
  takesImageDraft,
  usesStructuredChat,
} from '@/lib/legacy-composer';
import type { ReplyContext } from '@/lib/reply-format';
import type { ClearComputerDraft } from '@/lib/unified-composer';
import type { UIMessage, UIQuestion, UISession } from '@/types';
import { clsx } from 'clsx';
import { Lock } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { BrowserLinks, type BrowserLinksProps } from './BrowserLinks';
import { FileDownload, type FileDownloadProps } from './FileDownload';
import { ChatHeader, type ChatHeaderDelegation } from './ChatHeader';
import { ComposerImageChips, ComposerImagePicker, type ComposerImagesProps } from './ComposerImages';
import { ImageUpload } from './ImageUpload';
import { InputArea } from './InputArea';
import { MessageList } from './MessageList';
import type { ChatMediaProps } from './ChatMediaStrip';
import type { SentImagesProps } from './MessageImages';
import { type AuqSelection, QuestionCard } from './QuestionCard';
import type { ImageUploadState } from './ImageUpload';

/** View mode for the chat interface */
export type ViewMode = 'compact' | 'chat';

/** Default time before an unbound Codex thread wait surfaces host guidance. */
export const DEFAULT_CODEX_THREAD_STALL_MS = 10_000;

/**
 * Why the composer is off for a session, or null when it is ready.
 *
 * One projection for every session and route (`projectComposerReadiness`).
 */
export function chatUnavailableReason(
  session: ComposerSession,
  connection: ComposerConnection | null | undefined,
): string | null {
  const readiness = projectComposerReadiness(session, connection);
  return readiness.status === 'ready' ? null : readiness.message;
}

/** Only an outcome that needs another socket offers Reconnect. */
export function chatReconnectAvailable(
  session: ComposerSession,
  connection: ComposerConnection | null | undefined,
): boolean {
  const readiness = projectComposerReadiness(session, connection);
  return readiness.status === 'needs_reconnect';
}

interface ChatViewProps {
  readonly sessionActions?: SessionActionsView | undefined;
  readonly session: UISession;
  readonly messages: readonly UIMessage[];
  /** Pending prompts for this session, oldest first. Multiple can be in flight
   *  (main agent + a subagent, #419/#437); rendered as a stack of cards. */
  readonly questions?: readonly UIQuestion[];
  readonly error?: string | null;
  /** Send a regular user input message. Reply context (when set) is wrapped
   *  into a markdown blockquote inside this callback's caller (#401). Returning
   *  `false` indicates a pre-invocation refusal and keeps the draft. */
  readonly modelChip?: React.ReactNode;
  readonly modelNotice?: string | undefined;
  readonly onDismissModelNotice?: () => void;
  readonly onSend: (message: string) => boolean | void;
  readonly composerReadiness?: ComposerReadiness | null | undefined;
  readonly codexReadiness?: CodexComposerReadiness | null | undefined;
  readonly codexNotice?: CodexVisibleNotice | null | undefined;
  readonly onDismissCodexNotice?: (() => void) | undefined;
  readonly sendRefusal?: string | null | undefined;
  readonly clearComputerDraft?: ClearComputerDraft | undefined;
  /** The refused message can go again as soon as the agent is idle. A person taps it. */
  readonly offerSendAgain?: boolean | undefined;
  readonly onDismissSendRefusal?: (() => void) | undefined;
  readonly onDraftChange?: (() => void) | undefined;
  readonly onRefreshSession?: (() => void) | undefined;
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
  /** Put a refused message, which stayed on its row, back into the empty message box. */
  readonly onPutBackMessage?: (message: UIMessage) => void;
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
  /** The images that this page sent, and how the chat shows them. */
  readonly sentImages?: SentImagesProps | undefined;
  /** The images of this session's chat history (ADR 0054). */
  readonly chatMedia?: ChatMediaProps | undefined;
  /** The images of the draft. On the older path only those that it has already. */
  readonly composerImages?: ComposerImagesProps | undefined;
  /** The older insertion flow, for a daemon without the composer. */
  readonly imageUpload?: {
    readonly enabled: boolean;
    readonly state: ImageUploadState;
    readonly onSelect: (file: File) => void;
    readonly onCancel: () => void;
    readonly onDismiss: () => void;
    readonly onAddToDraft?: () => void;
    readonly onAbandonDraft?: () => void;
  } | undefined;
  readonly className?: string;
}

export function ChatView({
  session,
  messages,
  questions,
  error,
  onSend,
  modelChip,
  modelNotice,
  onDismissModelNotice,
  composerReadiness,
  codexReadiness,
  codexNotice,
  onDismissCodexNotice,
  sendRefusal,
  clearComputerDraft,
  offerSendAgain = false,
  onDismissSendRefusal,
  onDraftChange,
  onRefreshSession,
  codexThreadStallMs = DEFAULT_CODEX_THREAD_STALL_MS,
  chatUnavailable,
  onReconnectChat,
  onAnswer,
  onAuqAnswer,
  onCancelQuestion,
  onReply,
  onRetryMessage,
  onPutBackMessage,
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
  sessionActions,
  showTimestamps = true,
  imageUpload,
  composerImages,
  sentImages,
  chatMedia,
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

  const activeReadiness = composerReadiness ?? codexReadiness;
  // On the unified path a message on its way holds only the next Send, not the typing.
  const routed = activeReadiness != null && 'path' in activeReadiness && activeReadiness.path != null;
  const isStructuredMode =
    activeReadiness != null &&
    !routed &&
    ('chatMode' in activeReadiness
      ? activeReadiness.chatMode === 'structured'
      : usesStructuredChat(session));
  const isSubmitting = activeReadiness?.status === 'submitting' && routed;
  const composerUnavailable = activeReadiness
    ? activeReadiness.status !== 'ready' && !isSubmitting
    : Boolean(chatUnavailable);
  const submitRef = useRef<(() => void) | null>(null);
  const draftImages = composerImages?.images ?? [];
  const [boxEmpty, setBoxEmpty] = useState(true);
  const draftEmpty = boxEmpty && !replyContext && draftImages.length === 0;
  const imagesReady = draftImages.every((image) => image.phase === 'staged');
  const composerPlaceholder = !isConnected
    ? 'Not connected'
    : isQueued
      ? 'Read-only'
      : activeReadiness
        ? activeReadiness.status === 'ready' || isSubmitting
          ? isStructuredMode
            ? 'Message Codex…'
            : 'Type a message...'
          : activeReadiness.status === 'connecting'
            ? isStructuredMode
              ? 'Connecting to Codex…'
              : 'Connecting…'
            : activeReadiness.status === 'waiting_for_thread'
              ? 'Waiting for Codex thread…'
              : activeReadiness.status === 'submitting'
                ? 'Sending…'
                : activeReadiness.status === 'needs_reconnect'
                  ? 'Reconnect required before sending…'
                  : activeReadiness.status === 'read_only'
                    ? 'Read-only'
                    : activeReadiness.reason === 'read_only' || activeReadiness.reason === 'queued'
                      ? 'Read-only'
                      : activeReadiness.reason === 'offline'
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
        sessionActions={sessionActions}
      />
      {sessionActions && <SessionActionSheet actions={sessionActions} />}
      {sessionActions?.notice && (
        <div role="status" className="px-4 py-2 text-sm">{sessionActions.notice}</div>
      )}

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
        onPutBackMessage={draftEmpty ? onPutBackMessage : undefined}
        takesImages={routed && activeReadiness.path === 'unified'}
        viewMode={viewMode}
        keyboardVisible={keyboardVisible}
        showTimestamps={showTimestamps}
        sentImages={sentImages}
        chatMedia={chatMedia}
      />

      {/* Subagent views are read-only monitoring (their id is an agentId, not a
          real daemon session), so there is no input to route (#499 phase 3). */}
      {!session.isSubagent && (
        <>
          {codexNotice && codexNotice.lines.length > 0 && (
            <div
              role="status"
              data-codex-notice="true"
              className="flex items-start gap-2 border-t border-[var(--color-border)] bg-[var(--color-surface-elevated,var(--color-surface))] px-4 py-2 text-xs text-[var(--color-text-muted)]"
            >
              <div className="flex-1 space-y-1">
                {codexNotice.lines.map((line) => (
                  <p key={line}>{line}</p>
                ))}
              </div>
              {onDismissCodexNotice && (
                <button
                  type="button"
                  onClick={onDismissCodexNotice}
                  className="shrink-0 rounded px-2 py-1 font-medium text-[var(--color-text)] hover:bg-[var(--color-border)]/40"
                  aria-label="Dismiss notice"
                >
                  Dismiss
                </button>
              )}
            </div>
          )}
          {browserLinks && <BrowserLinks {...browserLinks} />}
          {fileDownload && <FileDownload key={`file-download:${session.connectionId}:${session.id}`} {...fileDownload} />}
          {imageUpload && takesImageDraft(session) && <ImageUpload key={`${session.connectionId}:${session.id}`} {...imageUpload} />}
          {/* Beside the box that they are about. */}
          <ComposerStatus
            key={JSON.stringify([session.connectionId, session.id, activeReadiness?.status])}
            readiness={activeReadiness}
            chatUnavailable={chatUnavailable}
            stallMs={codexThreadStallMs}
            suppressGenericStalledCopy={codexNotice?.coversStalledWait === true}
            onRefreshSession={onRefreshSession}
            onReconnectChat={onReconnectChat}
          />
          {sendRefusal && !clearComputerDraft && (
            <div
              role="alert"
              className="flex items-center gap-2 border-t border-[var(--color-error)]/30 bg-[var(--color-error)]/10 px-4 py-2 text-xs text-[var(--color-error)]"
            >
              <p className="flex-1">{sendRefusal}</p>
              {offerSendAgain && session.status === 'idle' && !composerUnavailable && (
                <button
                  type="button"
                  onClick={() => submitRef.current?.()}
                  className="shrink-0 rounded-lg border border-[var(--color-border)] px-3 py-2 font-medium text-[var(--color-text)]"
                >
                  Send again
                </button>
              )}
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
          {composerImages && (
            <ComposerImageChips
              images={composerImages.images}
              onRemove={composerImages.onRemove}
              sendable={routed}
            />
          )}
          {modelNotice && (
            <div className="flex items-center justify-between gap-2 px-3 text-xs text-[var(--color-text-secondary)]">
              <p role="status">{modelNotice}</p>
              <button type="button" className="min-h-11 shrink-0" onClick={onDismissModelNotice} aria-label="Dismiss model notice">Dismiss</button>
            </div>
          )}
          <InputArea
            key={JSON.stringify([session.connectionId, session.id])}
            onSend={onSend}
            modelChip={modelChip}
            clearComputerDraft={clearComputerDraft}
            onCloseClearNotice={onDismissSendRefusal}
            onDraftChange={onDraftChange}
            onEmptyChange={setBoxEmpty}
            hasImageDraft={
              (draftImages.length > 0 && imagesReady) ||
              (imageUpload?.state.phase === 'staged' && imageUpload.state.draft?.phase === 'inserted')
            }
            sendBlocked={isSubmitting || !imagesReady}
            submitRef={submitRef}
            leading={
              composerImages?.available ? (
                <ComposerImagePicker canAdd={composerImages.canAdd} onAdd={composerImages.onAdd} />
              ) : undefined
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
            draftKey={draftKeyOf(session.id)}
            placeholder={composerPlaceholder}
          />
        </>
      )}
    </div>
  );
}

/** The caller keys the notice by session and status so each wait starts a fresh timer. */
function ComposerStatus({
  readiness,
  chatUnavailable,
  stallMs,
  suppressGenericStalledCopy = false,
  onRefreshSession,
  onReconnectChat,
}: {
  readonly readiness: ComposerReadiness | CodexComposerReadiness | null | undefined;
  readonly chatUnavailable: ChatViewProps['chatUnavailable'];
  readonly stallMs: number;
  readonly suppressGenericStalledCopy?: boolean;
  readonly onRefreshSession: ChatViewProps['onRefreshSession'];
  readonly onReconnectChat: ChatViewProps['onReconnectChat'];
}) {
  const stalledMessage =
    readiness?.status === 'waiting_for_thread' || readiness?.status === 'connecting'
      ? readiness.stalledMessage
      : undefined;
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    if (!stalledMessage) return;
    const timer = setTimeout(() => setStalled(true), stallMs);
    return () => clearTimeout(timer);
  }, [stalledMessage, stallMs]);

  const waitStalled = stalled && stalledMessage !== undefined;
  const message = readiness
    ? readiness.status === 'ready'
      ? null
      : waitStalled && !suppressGenericStalledCopy
        ? stalledMessage
        : readiness.message
    : chatUnavailable;
  if (!message) return null;
  // The message's own row says that it is on its way.
  if (readiness?.status === 'submitting' && 'path' in readiness && readiness.forCurrentSession)
    return null;

  const showRefreshAction = waitStalled ||
    (readiness?.status === 'unavailable' && readiness.canCheckSession === true);
  const showReconnectButton = readiness ? readiness.status === 'needs_reconnect' : true;

  return (
    <div
      role="status"
      data-codex-status={readiness?.status ?? 'unavailable'}
      className="flex items-center gap-3 px-4 py-2 text-xs text-[var(--color-text-muted)]"
    >
      <p className="flex-1">{message}</p>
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
  );
}
