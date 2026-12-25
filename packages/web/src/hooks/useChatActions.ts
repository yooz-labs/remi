export interface ComposerModelIntent {
  readonly selection: import('@remi/shared').ComposerModelSelection;
  readonly epoch: object;
  readonly report: (outcome: import('@/lib/unified-composer').ComposerOutcome) => void;
}

import type { UseConnectionManagerReturn } from '@/hooks/useConnectionManager';
import type { useProtocolRefs } from '@/hooks/useProtocolMessageHandler';
import type { useSessionState } from '@/hooks/useSessionLifecycleActions';
import { LOCALSTORAGE_SESSION_KEY } from '@/lib/app-storage';
import { type CodexSendRefusal, beginCodexComposerSend } from '@/lib/codex-composer-send';
import {
  type UnsentMessage,
  draftKeyOf,
  draftRevision,
  readDraft,
  savedDraft,
  touchDraft,
  restoreDraft,
  showSavedDraft,
} from '@/lib/composer-draft';
import { projectComposerReadiness } from '@/lib/composer-readiness';
import { usesStructuredChat } from '@/lib/legacy-composer';
import { newestEntryTime } from '@/lib/message-dedup';
import {
  EMPTY_PENDING_SENDS,
  type PendingSendMap,
  acknowledgeSend,
  sweepTimeouts,
  trackSend,
} from '@/lib/message-ack-tracker';
import {
  RESOLVED_TRACE_LINGER_MS,
  getSessionQuestions,
  isQuestionPending,
  questionKey,
  removeQuestionByKeyIfId,
} from '@/lib/question-collection';
import { type ReplyContext, formatReplyMessage } from '@/lib/reply-format';
import { chatSubmissionLabel } from '@/lib/structured-chat';
import {
  COMPUTER_DRAFT,
  type ClearComputerDraft,
  type ComposerOutcome,
  composerOutcomeText,
} from '@/lib/unified-composer';
import type { ConnectionId, ConnectionState, UIMessage, UIQuestion, UISession } from '@/types';
import { generateId } from '@remi/shared/protocol.ts';
import type { UUID } from '@remi/shared/types.ts';
import { useCallback, useEffect, useRef, useState } from 'react';

export function useChatState() {
  // Reply context per session: when set, the InputArea shows a quoted-message
  // banner and outgoing user input is wrapped in a markdown blockquote so
  // Claude Code receives the quoted context (#401).
  const [replyContexts, setReplyContexts] = useState<Map<UUID, ReplyContext>>(new Map());

  const [sendRefusal, setSendRefusal] = useState<
    (CodexSendRefusal & { readonly clear?: ClearComputerDraft }) | null
  >(null);

  /** The card this client most recently answered, per session (#1126): a
   *  `STALE_ANSWER` naming no question restores only this one. */
  const lastAnsweredIdRef = useRef<Map<string, string>>(new Map());

  // Mirror replyContexts in a ref so handleSend can read the active
  // session's reply context without taking a dep on the whole Map (#402
  // review). Without this, every reply set/clear in any session would
  // re-create handleSend and bust InputArea memoization.
  const replyContextsRef = useRef<Map<UUID, ReplyContext>>(replyContexts);

  // Outstanding user_input sends awaiting their `ack`, keyed by message id
  // (#663). Mutated by handleSend (track), the 'ack' case (acknowledge), and
  // the sweep effect below (retry/fail on timeout). A ref, not state --
  // updated every send/ack/tick and read by an interval, none of which
  // should trigger a re-render on their own.
  const pendingSendsRef = useRef<PendingSendMap>(EMPTY_PENDING_SENDS);

  return {
    replyContexts,
    setReplyContexts,
    sendRefusal,
    setSendRefusal,
    lastAnsweredIdRef,
    replyContextsRef,
    pendingSendsRef,
  };
}

export function useChatRefMirrors({
  session,
  chat,
}: {
  session: Pick<
    ReturnType<typeof useSessionState>,
    | 'activeSessionIdRef'
    | 'activeSessionId'
    | 'resumingSessionRef'
    | 'resumingSession'
    | 'messagesRef'
    | 'messages'
    | 'questionsRef'
    | 'questions'
  >;
  chat: Pick<
    ReturnType<typeof useChatState>,
    'setSendRefusal' | 'replyContextsRef' | 'replyContexts'
  >;
}) {
  const {
    activeSessionIdRef,
    activeSessionId,
    resumingSessionRef,
    resumingSession,
    messagesRef,
    messages,
    questionsRef,
    questions,
  } = session;
  const { setSendRefusal, replyContextsRef, replyContexts } = chat;

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
    setSendRefusal((prev) => (prev?.sessionId === activeSessionId ? prev : null));
  }, [activeSessionId]);

  useEffect(() => {
    resumingSessionRef.current = resumingSession;
  }, [resumingSession]);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    questionsRef.current = questions;
  }, [questions]);

  useEffect(() => {
    replyContextsRef.current = replyContexts;
  }, [replyContexts]);
}

/** An entry of the history that no request of this page has a part in any more. */
function asOwnEntry({
  chatSubmission: _request,
  unsent: _unsent,
  imageCount: _images,
  entryInDoubt: _doubt,
  ...entry
}: UIMessage): UIMessage {
  return { ...entry, id: entry.entryUuid as UUID, state: 'read' };
}

export function useChatActions({
  activeSession,
  getActiveConnectionId,
  activeConnection,
  manager,
  session,
  protocol,
  chat,
}: {
  activeSession: UISession | undefined;
  getActiveConnectionId: () => ConnectionId | undefined;
  activeConnection: ConnectionState | undefined;
  manager: Pick<
    UseConnectionManagerReturn,
    | 'cancelImageUpload'
    | 'requestSessionAttach'
    | 'requestTranscriptLoad'
    | 'sendAnswer'
    | 'sendAuqAnswer'
    | 'sendCancelQuestion'
    | 'sendEscape'
    | 'submitStructuredChat'
    | 'takeImageDraftForSend'
    | 'sendInput'
    | 'submitComposer'
    | 'clearComputerDraft'
    | 'routeComposerImages'
    | 'composerImages'
    | 'forgetSentImages'
    | 'enterChatMediaSession'
    | 'leaveChatMediaSession'
    | 'forgetChatMediaSession'
  >;
  session: Pick<
    ReturnType<typeof useSessionState>,
    | 'messages'
    | 'activeSessionId'
    | 'questions'
    | 'setActiveSessionId'
    | 'setSessions'
    | 'sessions'
    | 'messagesRef'
    | 'questionsRef'
    | 'setQuestions'
    | 'sessionsRef'
    | 'setMessages'
  >;
  protocol: Pick<
    ReturnType<typeof useProtocolRefs>,
    'connectionModeRef' | 'loadedTranscriptsRef' | 'connectionsRef' | 'resyncSurvivorsRef'
  >;
  chat: Pick<
    ReturnType<typeof useChatState>,
    | 'lastAnsweredIdRef'
    | 'setSendRefusal'
    | 'replyContextsRef'
    | 'setReplyContexts'
    | 'pendingSendsRef'
    | 'replyContexts'
  >;
}) {
  const {
    cancelImageUpload,
    requestSessionAttach,
    requestTranscriptLoad,
    sendAnswer,
    sendAuqAnswer,
    sendCancelQuestion,
    sendEscape,
    submitStructuredChat,
    takeImageDraftForSend,
    sendInput,
    submitComposer,
    clearComputerDraft,
    routeComposerImages,
    composerImages,
    forgetSentImages,
    enterChatMediaSession,
    leaveChatMediaSession,
    forgetChatMediaSession,
  } = manager;
  const {
    messages,
    activeSessionId,
    questions,
    setActiveSessionId,
    setSessions,
    sessions,
    messagesRef,
    questionsRef,
    setQuestions,
    sessionsRef,
    setMessages,
  } = session;
  const { connectionModeRef, loadedTranscriptsRef, connectionsRef, resyncSurvivorsRef } = protocol;
  const {
    lastAnsweredIdRef,
    setSendRefusal,
    replyContextsRef,
    setReplyContexts,
    pendingSendsRef,
    replyContexts,
  } = chat;

  const selectedImageConnectionId = activeSession?.connectionId ?? null;
  const selectedImageSessionId = activeSession?.id ?? null;
  const previousImageAttachmentRef = useRef<{ connectionId: ConnectionId; sessionId: UUID } | null>(
    null,
  );
  useEffect(() => {
    const previous = previousImageAttachmentRef.current;
    const next =
      selectedImageConnectionId && selectedImageSessionId
        ? { connectionId: selectedImageConnectionId, sessionId: selectedImageSessionId }
        : null;
    if (
      previous &&
      (previous.connectionId !== next?.connectionId || previous.sessionId !== next?.sessionId)
    ) {
      void cancelImageUpload(previous.connectionId, previous.sessionId).catch(() => {});
      leaveChatMediaSession(previous.sessionId);
    }
    if (next && previous?.sessionId !== next.sessionId) {
      enterChatMediaSession(next.sessionId);
    }
    previousImageAttachmentRef.current = next;
  }, [
    selectedImageConnectionId,
    selectedImageSessionId,
    cancelImageUpload,
    enterChatMediaSession,
    leaveChatMediaSession,
  ]);
  useEffect(() => {
    if (selectedImageConnectionId && selectedImageSessionId)
      routeComposerImages(selectedImageConnectionId, selectedImageSessionId);
  }, [selectedImageConnectionId, selectedImageSessionId, routeComposerImages]);
  // The previews of a message go with its row, and those of a session with the session. Only what was
  // here before can go: a message takes its images before its row is drawn. A row that is put aside
  // while a conversation loads comes back in two steps (#687), so a row that is gone is looked for
  // once more, at a time that later messages do not move.
  const imageRowsRef = useRef<Map<string, ReturnType<typeof setTimeout> | null>>(new Map());
  const imageRowIsHere = useCallback(
    (id: string) =>
      [messagesRef.current, ...resyncSurvivorsRef.current.values()].some((rows) =>
        rows.some((row) => row.id === id),
      ),
    [messagesRef, resyncSurvivorsRef],
  );
  useEffect(() => {
    const rows = imageRowsRef.current;
    for (const { id, imageCount, entryInDoubt, entryUuid, chatSubmission } of messages)
      if (imageCount && !rows.has(id)) rows.set(id, null);
      // Its entry shows none. Until the outcome is known, a refusal can still bring the message back.
      else if (
        entryInDoubt &&
        entryUuid &&
        chatSubmission?.outcome !== 'pending' &&
        chatSubmission?.outcome !== 'queued'
      )
        forgetSentImages({ requestId: id });
    for (const [id, timer] of rows)
      if (timer === null && !imageRowIsHere(id))
        rows.set(
          id,
          setTimeout(() => {
            if (imageRowIsHere(id)) {
              rows.set(id, null);
              return;
            }
            rows.delete(id);
            forgetSentImages({ requestId: id });
          }, 900),
        );
  }, [messages, forgetSentImages, imageRowIsHere]);
  useEffect(() => {
    const rows = imageRowsRef.current;
    return () => {
      for (const [id, timer] of rows) {
        if (timer) clearTimeout(timer);
        rows.set(id, null);
      }
    };
  }, []);
  const sessionIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const here = new Set<string>(sessions.map(({ id }) => id));
    for (const id of sessionIdsRef.current)
      if (!here.has(id)) {
        forgetSentImages({ sessionId: id });
        forgetChatMediaSession(id);
      }
    sessionIdsRef.current = here;
  }, [sessions, forgetSentImages, forgetChatMediaSession]);
  const sessionMessages = messages.filter((m) => m.sessionId === activeSessionId);
  // All pending prompts for the active session (main + any subagents), oldest
  // first; rendered as a stack of cards (#437).
  const sessionQuestions = activeSessionId ? getSessionQuestions(questions, activeSessionId) : [];

  const handleSelectSession = useCallback(
    (id: UUID) => {
      setActiveSessionId(id);
      localStorage.setItem(LOCALSTORAGE_SESSION_KEY, id);

      // Reset unread count for the selected session
      setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, unreadCount: 0 } : s)));

      // Request transcript history if we haven't already and there are no messages yet.
      // This covers both external transcript sessions and daemon sessions (which use a
      // Remi UUID as their ID — the daemon resolves it via its active watcher).
      const session = sessions.find((s) => s.id === id);
      if (session && connectionModeRef.current?.(session.connectionId) === 'relay') {
        requestSessionAttach(session.connectionId, id);
      }
      const hasMessages = messagesRef.current.some((m) => m.sessionId === id);
      if (session && !hasMessages && !loadedTranscriptsRef.current.has(id)) {
        loadedTranscriptsRef.current.add(id);
        setSessions((prev) =>
          prev.map((s) => (s.id === id ? { ...s, isLoadingTranscript: true } : s)),
        );
        requestTranscriptLoad(session.connectionId, id);
      }
    },
    [sessions, requestTranscriptLoad, requestSessionAttach],
  );

  const handleBack = useCallback(() => {
    setActiveSessionId(null);
  }, []);

  // Answer the active question for the current session. Used by
  // QuestionCard's onAnswer callback. Decoupled from handleSend so the
  // bottom InputArea is no longer hijacked when a question is pending
  // (#401): the user can ask the agent a fresh question without it
  // being treated as an answer to a stale prompt.
  const recordRelaySubmission = useCallback((question: UIQuestion, answer: string) => {
    const key = questionKey(question.sessionId, question.agentId);
    const existing = questionsRef.current.get(key);
    if (!existing || existing.id !== question.id) return;
    const next = new Map(questionsRef.current);
    next.set(key, {
      ...existing,
      submitting: true,
      awaitingRelayOutcome: true,
      submittedAnswer: answer,
      deliveryOutcome: undefined,
    });
    // Publish before any decrypt continuation can process a resolution/result.
    questionsRef.current = next;
    setQuestions(next);
  }, []);

  const handleAnswer = useCallback(
    (question: UIQuestion, content: string) => {
      const sid = question.sessionId;
      // Route by the question's OWN session connection (in a multi-daemon
      // stack it may differ from the active session), not "whatever is active".
      const connId =
        sessionsRef.current.find((s) => s.id === sid)?.connectionId ?? getActiveConnectionId();
      if (!connId) {
        const systemMsg: UIMessage = {
          id: generateId(),
          sessionId: sid,
          sender: 'system',
          content: 'Cannot send: not connected to daemon',
          timestamp: new Date().toISOString(),
          state: 'delivered',
          isEditing: false,
        };
        setMessages((prev) => [...prev, systemMsg]);
        return;
      }

      // Carry claudeSessionId so the daemon can refuse if its binding
      // has rotated since the question fired (#430). Route by the question's
      // OWN session/id so answering one of several stacked prompts is precise.
      const binding = sessionsRef.current.find((s) => s.id === sid)?.claudeSessionId;
      const sent = sendAnswer(connId, sid, question.id, content, binding as UUID | undefined);
      if (!sent) {
        const failMsg: UIMessage = {
          id: generateId(),
          sessionId: sid,
          connectionId: connId,
          sender: 'system',
          content: 'Failed to send answer: connection unavailable. Try again.',
          timestamp: new Date().toISOString(),
          state: 'delivered',
          isEditing: false,
        };
        setMessages((prev) => [...prev, failMsg]);
        return;
      }
      if (connectionModeRef.current?.(connId) === 'relay') {
        recordRelaySubmission(question, content);
        return;
      }
      const key = questionKey(sid, question.agentId);
      const answeredId = question.id;
      // The card a refusal naming no question can be about (#1126).
      lastAnsweredIdRef.current.set(sid, answeredId);
      // Mark this question answered (card shows collapsed state briefly), then
      // remove it; sibling prompts for the session stay in the stack.
      setQuestions((prev) => {
        const existing = prev.get(key);
        if (!existing) return prev;
        const next = new Map(prev);
        next.set(key, { ...existing, answeredWith: content });
        return next;
      });
      // Remove by (key, id), not key alone: a newer prompt may have taken this
      // session/agent slot before the timer fires (back-to-back escalations);
      // deleting it would make the new card "flash and vanish" (#652).
      setTimeout(() => {
        setQuestions((prev) => removeQuestionByKeyIfId(prev, key, answeredId));
      }, RESOLVED_TRACE_LINGER_MS);
      // Keep the session flagged while OTHER prompts remain unanswered. Read
      // the ref (latest committed map) rather than the closure so the badge
      // can't get stuck after the dep snapshot goes stale. The ref still holds
      // the pre-answer card for this id, so exclude it explicitly.
      const stillPending = getSessionQuestions(questionsRef.current, sid).some(
        (q) => q.id !== question.id && isQuestionPending(q),
      );
      setSessions((prev) =>
        prev.map((s) => (s.id === sid ? { ...s, questionPending: stillPending } : s)),
      );
      const userMsg: UIMessage = {
        id: generateId(),
        sessionId: sid,
        sender: 'user',
        content,
        timestamp: new Date().toISOString(),
        state: 'sent',
        isEditing: false,
        source: 'optimistic',
      };
      setMessages((prev) => [...prev, userMsg]);
    },
    [getActiveConnectionId, recordRelaySubmission, sendAnswer],
  );

  // #627: submit a structured AskUserQuestion answer. The daemon answers it
  // through the held hook (#1127; an older daemon drove the TUI), so the card
  // flips to "Answering…" and clears on question_resolved (or flips to failed
  // on an older daemon's AUQ_AUTOANSWER_FAILED) — it is NOT removed
  // optimistically here.
  const handleAuqAnswer = useCallback(
    (
      question: UIQuestion,
      selections: { questionIndex: number; optionIndices: number[]; text?: string }[],
    ) => {
      const sid = question.sessionId;
      const connId =
        sessionsRef.current.find((s) => s.id === sid)?.connectionId ?? getActiveConnectionId();
      if (!connId) return;
      const binding = sessionsRef.current.find((s) => s.id === sid)?.claudeSessionId;
      const sent = sendAuqAnswer(connId, sid, question.id, selections, binding as UUID | undefined);
      if (!sent) return;
      if (connectionModeRef.current?.(connId) === 'relay') {
        recordRelaySubmission(question, 'Submitted');
        return;
      }
      // The card a refusal naming no question can be about (#1126): a held
      // AskUserQuestion keeps its hold on an answer it refuses (#1127).
      lastAnsweredIdRef.current.set(sid, question.id);
      const key = questionKey(sid, question.agentId);
      setQuestions((prev) => {
        const existing = prev.get(key);
        if (!existing) return prev;
        const next = new Map(prev);
        next.set(key, { ...existing, submitting: true, autoAnswerFailed: false });
        return next;
      });
    },
    [getActiveConnectionId, recordRelaySubmission, sendAuqAnswer],
  );

  // #627: cancel a pending question — the universal unstick. The daemon
  // cancels a held card through its hook (#1127) or sends Esc to the prompt;
  // the card clears on the resulting question_resolved.
  const handleCancelQuestion = useCallback(
    (question: UIQuestion) => {
      const sid = question.sessionId;
      const connId =
        sessionsRef.current.find((s) => s.id === sid)?.connectionId ?? getActiveConnectionId();
      if (!connId) return;
      const binding = sessionsRef.current.find((s) => s.id === sid)?.claudeSessionId;
      const sent = sendCancelQuestion(connId, sid, question.id, binding as UUID | undefined);
      if (!sent) return;
      if (connectionModeRef.current?.(connId) === 'relay') {
        recordRelaySubmission(question, 'Cancelled');
        return;
      }
      const key = questionKey(sid, question.agentId);
      setQuestions((prev) => {
        const existing = prev.get(key);
        if (!existing) return prev;
        const next = new Map(prev);
        next.set(key, { ...existing, submitting: true });
        return next;
      });
    },
    [getActiveConnectionId, recordRelaySubmission, sendCancelQuestion],
  );

  // Persistent escape: send a bare Esc to the ACTIVE session at any time — it
  // interrupts Claude's running work and escapes/cancels an on-screen prompt,
  // even before a question card exists. Surfaced as a button in the input row and
  // a long-press on the send button.
  const handleEscape = useCallback(() => {
    if (!activeSessionId) return;
    const connId =
      sessions.find((s) => s.id === activeSessionId)?.connectionId ?? getActiveConnectionId();
    if (!connId) return;
    const binding = sessions.find((s) => s.id === activeSessionId)?.claudeSessionId;
    sendEscape(connId, activeSessionId, binding as UUID | undefined);
  }, [activeSessionId, getActiveConnectionId, sendEscape, sessions]);

  /**
   * The text, the reply and the images of a refused message, together into the draft. The caller
   * knows that this overwrites nothing. An image whose connection is gone comes back expired, and
   * nothing is sent. False, and nothing changed, when the text could not be kept.
   */
  const putBack = useCallback(
    (sessionId: UUID, { text, reply, images, imagesGone }: UnsentMessage): boolean => {
      const key = draftKeyOf(sessionId);
      if (!restoreDraft(key, text)) return false;
      touchDraft(key);
      images.giveBack(imagesGone);
      const route = sessionsRef.current.find((each) => each.id === sessionId);
      if (route) routeComposerImages(route.connectionId, sessionId);
      if (reply) setReplyContexts((prev) => new Map(prev).set(sessionId, reply));
      return true;
    },
    [routeComposerImages],
  );

  /**
   * Whether the draft can take all of the message where the session is reached now. The older path
   * takes no images from the box, so there a message with images stays whole on its row.
   */
  const canPutBack = useCallback((sessionId: UUID, { images }: UnsentMessage): boolean => {
    if (images.artifactIds.length === 0) return true;
    const session = sessionsRef.current.find((each) => each.id === sessionId);
    const connection = connectionsRef.current.find(
      (each) => each.connectionId === session?.connectionId,
    );
    return !!session && projectComposerReadiness(session, connection).path === 'unified';
  }, []);

  const draftIsEmpty = useCallback(
    (sessionId: UUID): boolean =>
      readDraft(draftKeyOf(sessionId)) === '' &&
      !replyContextsRef.current.has(sessionId) &&
      !composerImages.get(sessionId)?.length,
    [composerImages],
  );

  /**
   * Send through the composer (ADR 0053), the same way for every harness. The box is cleared once the
   * message was taken. A refusal means that nothing was written. If nobody touched the draft since,
   * in this tab or another, the text, the reply and the images come back together and the row goes.
   * Otherwise the newer draft stays as it is, and all of the message stays on its row until a person
   * puts it back.
   */
  const sendUnified = useCallback(
    (session: UISession, content: string, model?: ComposerModelIntent): boolean => {
      const sessionId = session.id;
      const clearAtComputer = clearComputerDraft(session.connectionId, sessionId);
      const clear: ClearComputerDraft | undefined = clearAtComputer && (async () => {
        const result = await clearAtComputer();
        if (result.outcome === 'cleared')
          setSendRefusal((current) => current?.clear === clear ? null : current);
        return result;
      });
      const reply = replyContextsRef.current.get(sessionId);
      const wireContent = reply && content ? formatReplyMessage(reply, content) : content;
      const id = generateId();
      /** The row as it was sent. Every outcome comes after that. */
      let sent: UIMessage;
      /** Change or drop the row, also while it is put aside for another conversation to load (#687). */
      const settle = (change: (row: UIMessage) => readonly UIMessage[], refused = false) => {
        const apply = (rows: readonly UIMessage[]) =>
          rows.flatMap((m) => {
            if (m.id !== id) return [m];
            // An entry of the history took this row by its text, and it was not this message.
            if (refused && m.entryUuid) return [asOwnEntry(m), ...change(sent)];
            return change(m);
          });
        setMessages(apply);
        const aside = resyncSurvivorsRef.current.get(sessionId);
        if (aside) resyncSurvivorsRef.current.set(sessionId, apply(aside));
      };
      const patch = (more: Partial<UIMessage>, refused = false) =>
        settle((row) => [{ ...row, ...more }], refused);
      const key = draftKeyOf(sessionId);
      let revision = -1;
      const report: Parameters<typeof submitComposer>[4] = (outcome: ComposerOutcome, images) => {
        model?.report(outcome);
        const label = composerOutcomeText(outcome, session.harness);
        if (outcome.outcome === 'accepted') {
          const queued = outcome.delivery === 'queued';
          patch({
            state: queued ? 'sending' : 'delivered',
            chatSubmission: { outcome: queued ? 'queued' : 'accepted', label },
          });
          return;
        }
        const failed = {
          state: 'failed',
          chatSubmission: { outcome: outcome.outcome, label },
        } as const;
        if (outcome.outcome === 'uncertain') {
          patch(failed);
          return;
        }
        const unsent: UnsentMessage = {
          text: content,
          reply: reply ?? null,
          images,
          imagesGone: outcome.code === 'attachment_unavailable',
        };
        if (
          draftRevision(key) === revision &&
          canPutBack(sessionId, unsent) &&
          putBack(sessionId, unsent)
        ) {
          settle(() => [], true);
          setSendRefusal({
            sessionId,
            message: outcome.code === 'tui_busy' && clear ? COMPUTER_DRAFT : label,
            kind: 'local',
            sendAgain: outcome.code === 'busy',
            ...(outcome.code === 'tui_busy' && clear && { clear }),
          });
          return;
        }
        patch({ ...failed, unsent }, true);
        if (outcome.code === 'tui_busy' && clear)
          setSendRefusal({ sessionId, message: COMPUTER_DRAFT, kind: 'local', clear });
      };
      const handoff = submitComposer(session.connectionId, session, wireContent, id, report, model);
      if (!handoff.started) {
        // Why the box could not send, so it goes when the box is ready.
        setSendRefusal({ sessionId, message: handoff.message, kind: 'route' });
        return false;
      }
      // Taken from the draft. Every outcome comes later, and compares with this.
      revision = touchDraft(key);
      setSendRefusal(null);
      const sentAfter = newestEntryTime(messagesRef.current, sessionId);
      sent = {
        id,
        sessionId,
        connectionId: session.connectionId,
        sender: 'user',
        content: wireContent,
        timestamp: new Date().toISOString(),
        state: 'sending',
        isEditing: false,
        source: 'optimistic',
        imageCount: handoff.imageCount,
        ...(sentAfter && { sentAfter }),
        chatSubmission: { outcome: 'pending', label: 'Sending…' },
      };
      const row = sent;
      setMessages((prev) => [...prev, row]);
      if (reply)
        setReplyContexts((prev) => {
          const next = new Map(prev);
          next.delete(sessionId);
          return next;
        });
      return true;
    },
    [submitComposer, clearComputerDraft, putBack, canPutBack],
  );

  /** A person asks for a refused message back. Offered, and done, only while the draft is empty. */
  const handlePutBackMessage = useCallback(
    ({ id, sessionId, unsent }: UIMessage) => {
      if (!unsent || !draftIsEmpty(sessionId) || !canPutBack(sessionId, unsent)) return;
      const key = draftKeyOf(sessionId);
      // Another tab saved it, and the box here does not show it yet. Show it, and overwrite nothing.
      if (savedDraft(key)) showSavedDraft(key);
      else if (putBack(sessionId, unsent))
        setMessages((prev) => prev.filter((m) => m.id !== id || m.entryUuid));
    },
    [draftIsEmpty, putBack, canPutBack],
  );

  // Send a regular user input message, optionally with a reply context. The composer comes first;
  // what follows it is the path of a daemon older than ADR 0053.
  // Codex sends validate formatted wire text and live readiness synchronously before
  // claiming the draft/reply or adding an optimistic row; Claude/agy keep legacy paths (#401).
  const handleSend = useCallback(
    (content: string, model?: ComposerModelIntent): boolean => {
      if (!activeSessionId) return false;
      // Subagent views are read-only monitoring: their id is an agentId, not a
      // real daemon session, so input would route nowhere. Block the send
      // (the input is also hidden in ChatView) (#499 phase 3).
      const selected = sessionsRef.current.find((s) => s.id === activeSessionId);
      if (selected?.isSubagent) return false;
      const connId = selected?.connectionId ?? getActiveConnectionId();
      const selectedConnection =
        connectionsRef.current.find((c) => c.connectionId === connId) ?? null;
      const readiness = selected ? projectComposerReadiness(selected, selectedConnection) : null;
      // Also while nothing decided the path yet: the composer refuses it, and no older frame goes out.
      if (selected && readiness?.path) return sendUnified(selected, content, model);
      if (model) return false;
      // The older path cannot send the images of this draft, and the text never goes out without
      // them unasked. The box says to remove them.
      if (composerImages.get(activeSessionId)?.length) return false;
      if (!connId) {
        if (usesStructuredChat(selected)) {
          setSendRefusal({
            sessionId: activeSessionId,
            message: 'Cannot send: not connected to daemon.',
            kind: 'route',
          });
          return false;
        }
        const systemMsg: UIMessage = {
          id: generateId(),
          sessionId: activeSessionId,
          sender: 'system',
          content: 'Cannot send: not connected to daemon',
          timestamp: new Date().toISOString(),
          state: 'delivered',
          isEditing: false,
        };
        setMessages((prev) => [...prev, systemMsg]);
        return true;
      }

      if (selected && usesStructuredChat(selected)) {
        const messageId = generateId();
        const send = beginCodexComposerSend(
          {
            sessionId: activeSessionId,
            connectionId: connId,
            id: messageId,
            timestamp: new Date().toISOString(),
          },
          content,
          replyContextsRef.current.get(activeSessionId),
          (wireContent, id) => submitStructuredChat(connId, selected, wireContent, id),
        );
        if (!send.started) {
          setSendRefusal(send.refusal);
          return false;
        }
        setSendRefusal(null);
        setMessages((prev) => [...prev, send.optimisticMessage]);
        if (send.clearReply)
          setReplyContexts((prev) => {
            const next = new Map(prev);
            next.delete(activeSessionId);
            return next;
          });
        void send.result.then((outcome) => {
          setMessages((prev) =>
            prev.map((message) =>
              message.id === messageId
                ? {
                    ...message,
                    state: outcome.outcome === 'accepted' ? 'delivered' : 'failed',
                    chatSubmission: {
                      outcome: outcome.outcome,
                      label: chatSubmissionLabel(outcome),
                    },
                  }
                : message,
            ),
          );
        });
        return true;
      }

      if (readiness && !readiness.path) {
        if (readiness.chatMode !== 'pty_guarded' || readiness.status === 'read_only') {
          return false;
        }
      }

      // Claim the confirmed image Send once before queuing ordinary input (including an empty image-only turn).
      const messageId = generateId();
      const hasImageDraft = takeImageDraftForSend(connId, activeSessionId, messageId);
      if (!content && !hasImageDraft) return false;
      const reply = replyContextsRef.current.get(activeSessionId);
      const wireContent = reply && content ? formatReplyMessage(reply, content) : content;
      // Same id for the UI bubble AND the wire message (#663): the daemon's
      // `ack.messageId` echoes back whatever id we send, so this is what
      // lets an inbound ack find its bubble. Also what a retry reuses so
      // the daemon's MessageIdTracker dedups it.
      const newMessage: UIMessage = {
        id: messageId,
        sessionId: activeSessionId,
        connectionId: connId,
        sender: 'user',
        content: wireContent,
        timestamp: new Date().toISOString(),
        state: 'sending',
        isEditing: false,
        source: 'optimistic',
      };

      setMessages((prev) => [...prev, newMessage]);

      const activeBinding = selected?.claudeSessionId;
      const success = sendInput(
        connId,
        activeSessionId,
        wireContent,
        activeBinding as UUID | undefined,
        messageId,
        selected,
      );
      if (success) {
        setMessages((prev) => prev.map((m) => (m.id === messageId ? { ...m, state: 'sent' } : m)));
        pendingSendsRef.current = trackSend(pendingSendsRef.current, {
          messageId,
          connectionId: connId,
          sessionId: activeSessionId,
          content: wireContent,
          claudeSessionId: activeBinding,
          sentAt: Date.now(),
        });
        // Reply context is consumed on send; the next message starts clean
        // unless the user explicitly long-presses another message.
        if (reply) {
          setReplyContexts((prev) => {
            if (!prev.has(activeSessionId)) return prev;
            const next = new Map(prev);
            next.delete(activeSessionId);
            return next;
          });
        }
      } else {
        setMessages((prev) =>
          prev.map((m) => (m.id === messageId ? { ...m, state: 'failed' as const } : m)),
        );
        const errorMsg: UIMessage = {
          id: generateId(),
          sessionId: activeSessionId,
          sender: 'system',
          content: 'Failed to send message: connection unavailable',
          timestamp: new Date().toISOString(),
          state: 'delivered',
          isEditing: false,
          // Ties this note to the failed send so a resync merge (#687) keeps
          // them together -- both survive, or neither does.
          relatedMessageId: messageId,
        };
        setMessages((prev) => [...prev, errorMsg]);
      }
      return true;
    },
    [
      activeSessionId,
      getActiveConnectionId,
      sendInput,
      submitStructuredChat,
      sendUnified,
      sessions,
      takeImageDraftForSend,
      composerImages,
    ],
  );

  // Tap-to-retry a 'failed' bubble (#663). Reuses the SAME message id so the
  // daemon's MessageIdTracker dedups it if the original somehow did land.
  // Re-enters the pending-sends tracker so the automatic retry/timeout sweep
  // resumes watching it.
  const handleRetryMessage = useCallback(
    (message: UIMessage) => {
      if (message.inputMayBePartial || message.chatSubmission) return;
      const sid = message.sessionId;
      const retrySession = sessionsRef.current.find((s) => s.id === sid);
      const connId = retrySession?.connectionId ?? getActiveConnectionId();
      if (!connId) return;
      const connection = connectionsRef.current.find((c) => c.connectionId === connId) ?? null;
      const path = retrySession && projectComposerReadiness(retrySession, connection).path;
      // Nothing says yet how this daemon takes a message, so the row stays as it is.
      if (path === 'wait') return;
      if (path === 'unified') {
        // Sent over the older path, and the daemon speaks the composer now: back into the box.
        const key = draftKeyOf(sid);
        if (draftIsEmpty(sid) && restoreDraft(key, message.content)) {
          touchDraft(key);
          setMessages((prev) => prev.filter((m) => m.id !== message.id || m.entryUuid));
        }
        return;
      }
      const binding = retrySession?.claudeSessionId;

      setMessages((prev) =>
        prev.map((m) => (m.id === message.id && !m.entryUuid ? { ...m, state: 'sending' as const } : m)),
      );

      const success = sendInput(
        connId,
        sid,
        message.content,
        binding as UUID | undefined,
        message.id,
        retrySession,
      );
      if (success) {
        setMessages((prev) =>
          prev.map((m) => (m.id === message.id && !m.entryUuid ? { ...m, state: 'sent' as const } : m)),
        );
        pendingSendsRef.current = trackSend(pendingSendsRef.current, {
          messageId: message.id,
          connectionId: connId,
          sessionId: sid,
          content: message.content,
          claudeSessionId: binding,
          sentAt: Date.now(),
        });
      } else {
        setMessages((prev) =>
          prev.map((m) => (m.id === message.id && !m.entryUuid ? { ...m, state: 'failed' as const } : m)),
        );
      }
    },
    [getActiveConnectionId, sendInput, draftIsEmpty],
  );

  // Ack-timeout sweep (#663): messages sent via handleSend/handleRetryMessage
  // that don't get an `ack` within ACK_TIMEOUT_MS get one automatic retry
  // (same message id), then flip to 'failed' if that also times out. Runs
  // more frequently than the timeout itself so the UI transition lands
  // close to the deadline rather than up to a full tick late.
  useEffect(() => {
    const ACK_SWEEP_INTERVAL_MS = 1000;
    const interval = setInterval(() => {
      const { pending, outcomes } = sweepTimeouts(pendingSendsRef.current, Date.now());
      if (outcomes.length === 0) return;
      pendingSendsRef.current = pending;

      for (const outcome of outcomes) {
        if (outcome.kind === 'failed') {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === outcome.entry.messageId && !m.entryUuid ? { ...m, state: 'failed' as const } : m,
            ),
          );
          continue;
        }

        // 'retry': resend with the SAME id. If the transport itself refuses
        // (e.g. disconnected by now), don't wait for a second timeout to
        // say so -- fail immediately, the outcome is already known.
        const { entry } = outcome;
        const sweepSession = sessionsRef.current.find((s) => s.id === entry.sessionId);
        const resent = sendInput(
          entry.connectionId as ConnectionId,
          entry.sessionId as UUID,
          entry.content,
          entry.claudeSessionId as UUID | undefined,
          entry.messageId as UUID,
          sweepSession,
        );
        if (!resent) {
          pendingSendsRef.current = acknowledgeSend(
            pendingSendsRef.current,
            entry.messageId,
          ).pending;
          setMessages((prev) =>
            prev.map((m) => (m.id === entry.messageId && !m.entryUuid ? { ...m, state: 'failed' as const } : m)),
          );
        }
      }
    }, ACK_SWEEP_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [sendInput]);

  // Set the reply context for the current session: long-press on a
  // MessageBubble routes here. The InputArea shows a banner + clear
  // affordance derived from this state.
  const handleReply = useCallback(
    (message: UIMessage) => {
      if (!activeSessionId) return;
      touchDraft(draftKeyOf(activeSessionId));
      setReplyContexts((prev) => {
        const next = new Map(prev);
        next.set(activeSessionId, { messageId: message.id, content: message.content });
        return next;
      });
    },
    [activeSessionId],
  );

  const handleClearReply = useCallback(() => {
    if (!activeSessionId) return;
    touchDraft(draftKeyOf(activeSessionId));
    setSendRefusal((prev) => (prev?.sessionId === activeSessionId ? null : prev));
    setReplyContexts((prev) => {
      if (!prev.has(activeSessionId)) return prev;
      const next = new Map(prev);
      next.delete(activeSessionId);
      return next;
    });
  }, [activeSessionId]);

  const sessionReplyContext = activeSessionId ? (replyContexts.get(activeSessionId) ?? null) : null;
  const activeComposerReadiness = activeSession
    ? projectComposerReadiness(activeSession, activeConnection)
    : null;
  const activeStructuredStatus =
    activeComposerReadiness &&
    (activeComposerReadiness.path || activeComposerReadiness.chatMode === 'structured')
      ? activeComposerReadiness.status
      : null;
  useEffect(() => {
    if (activeStructuredStatus === 'ready') {
      setSendRefusal((prev) =>
        prev?.sessionId === activeSessionId && prev.kind === 'route' ? null : prev,
      );
    }
  }, [activeStructuredStatus, activeSessionId]);

  return {
    sessionMessages,
    sessionQuestions,
    sessionReplyContext,
    activeComposerReadiness,
    handleSelectSession,
    handleBack,
    handleAnswer,
    handleAuqAnswer,
    handleCancelQuestion,
    handleEscape,
    handleSend,
    handleRetryMessage,
    handlePutBackMessage,
    handleReply,
    handleClearReply,
  };
}
