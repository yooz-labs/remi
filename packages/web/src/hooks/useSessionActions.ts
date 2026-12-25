import {
  type CompactResultMessage,
  type ErrorMessage,
  type HandoffBriefRequest,
  type HandoffBriefResult,
  type HandoffOmission,
  type ProtocolMessage,
  createCompactRequest,
  generateId,
  now,
} from '@remi/shared';
import { useLayoutEffect, useRef, useState } from 'react';

const compactReasons: Record<string, string> = {
  not_attached: 'Attach to this session before compacting.',
  unavailable: 'Compaction is unavailable for this session.',
  already_running: 'This session already has a compaction in progress.',
  turn_running: 'Wait for the current turn to finish before compacting.',
  prompt_up: 'Resolve the waiting prompt or approval before compacting.',
  limit_wait: 'Wait for the usage limit to reset before compacting.',
  stale_binding: 'The conversation changed before compaction could start.',
  input_not_delivered: 'The terminal could not receive the compaction command.',
  rejected: 'The session rejected the compaction request.',
};
export const omissionLabels: Record<HandoffOmission, string> = {
  directory: 'Directory', branch: 'Branch', git_status: 'Changed entries',
  user_messages: 'Recent user messages', final_answer: 'Latest final answer',
  history_truncated: 'Some history could not be read',
};

export function compactNotice(result: CompactResultMessage): string {
  if (result.outcome === 'completed') return 'Compaction completed.';
  if (result.outcome === 'not_confirmed') return 'Compaction could not be confirmed.';
  const reason = (result.code && Object.hasOwn(compactReasons, result.code))
    ? compactReasons[result.code] : 'The session could not compact.';
  const advisory = result.reason?.includes('terminal; check') || result.reason?.includes('check the terminal before');
  return advisory ? `${reason} Compaction text may remain in the terminal. Check it before continuing.` : reason!;
}

export type SessionActionResult = CompactResultMessage | HandoffBriefResult;
type Sheet = {
  readonly title: string;
  readonly requestId: string;
  readonly text?: string;
  readonly omissions?: readonly HandoffOmission[];
  readonly status?: string;
};
interface Pending {
  readonly id: string;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly attachment: object;
  readonly sessionId: string;
  readonly connectionId: string;
  readonly kind: 'compact' | 'brief';
}

export function useSessionActions(
  scope: {
    sessionId: string; connectionId: string; attachment: object; compact: boolean; brief: boolean;
  } | undefined,
  send: (connectionId: string, attachment: object, message: ProtocolMessage) => boolean,
  selectedSessionId = scope?.sessionId,
) {
  const [sheet, setSheet] = useState<Sheet>();
  const [notice, setNotice] = useState<string>();
  const [, redraw] = useState(0);
  const pending = useRef(new Map<string, Pending>());
  const presentation = useRef<Pick<Pending, 'id' | 'kind'> | undefined>(undefined);
  const active = useRef(scope);
  const selected = useRef(selectedSessionId);
  const dismiss = () => { presentation.current = undefined; setSheet(undefined); };

  useLayoutEffect(() => {
    const previous = active.current;
    const sameSelection = selected.current === selectedSessionId;
    const changedRoute = previous?.attachment !== scope?.attachment ||
      previous?.sessionId !== scope?.sessionId || previous?.connectionId !== scope?.connectionId;
    const retired = sameSelection && previous && changedRoute;
    let lost = false;
    if (retired) {
      for (const [id, entry] of pending.current) {
        if (entry.attachment !== previous.attachment) continue;
        lost ||= entry.kind === 'compact';
        clearTimeout(entry.timer);
        pending.current.delete(id);
      }
    }
    active.current = scope;
    selected.current = selectedSessionId;
    const shown = presentation.current;
    if (!sameSelection || changedRoute || (shown && !scope?.[shown.kind])) {
      presentation.current = undefined;
      setSheet(undefined);
      setNotice(lost ? 'Compaction could not be confirmed.' : undefined);
    }
  }, [scope?.attachment, scope?.sessionId, scope?.connectionId, scope?.compact, scope?.brief, selectedSessionId]);
  useLayoutEffect(() => () => {
    for (const request of pending.current.values()) clearTimeout(request.timer);
    pending.current.clear();
  }, []);

  function settle(request: Pending) {
    clearTimeout(request.timer);
    pending.current.delete(request.id);
    redraw((count) => count + 1);
    return active.current?.attachment === request.attachment && presentation.current?.id === request.id;
  }

  function start(kind: Pending['kind']) {
    const current = active.current;
    if (!current || !current[kind] || [...pending.current.values()].some(
      (entry) => entry.attachment === current.attachment && entry.kind === kind,
    ) || pending.current.size >= 64) return;
    setNotice(undefined);
    dismiss();
    const request: HandoffBriefRequest | ReturnType<typeof createCompactRequest> = kind === 'compact'
      ? createCompactRequest(current.sessionId)
      : { type: 'handoff_brief_request', id: generateId(), timestamp: now(), sessionId: current.sessionId };
    const { id } = request;
    presentation.current = { id, kind };
    if (kind === 'brief') setSheet({ title: 'Handoff brief', requestId: id, status: 'Reading handoff brief…' });
    const entry = {
      ...current, kind, id,
      timer: setTimeout(() => {
        if (!settle(entry)) return;
        if (kind === 'compact') setNotice('Compaction could not be confirmed.');
        else setSheet({ title: 'Handoff brief', requestId: id, status: 'The handoff brief is unavailable.' });
      }, kind === 'compact' ? 80_000 : 7_000),
    };
    pending.current.set(id, entry);
    redraw((count) => count + 1);
    if (!send(current.connectionId, current.attachment, request)) {
      settle(entry);
      setSheet(undefined);
      setNotice(kind === 'compact' ? 'Compaction could not be confirmed.' : 'The handoff brief is unavailable.');
    }
  }

  function receive(connectionId: string, result: SessionActionResult, attachment: object | undefined) {
    const request = pending.current.get(result.requestId);
    if (!request || request.attachment !== attachment || request.connectionId !== connectionId || request.sessionId !== result.sessionId ||
        (request.kind === 'compact') !== (result.type === 'compact_result')) return;
    if (!settle(request)) return;
    if (result.type === 'compact_result') {
      setNotice(compactNotice(result));
      if (result.outcome === 'completed' && result.summary)
        setSheet({ title: 'Compaction summary', requestId: request.id, text: result.summary });
    } else {
      setSheet(result.outcome === 'ready'
        ? { title: 'Handoff brief', requestId: request.id, text: result.brief, omissions: result.omitted }
        : { title: 'Handoff brief', requestId: request.id, status: result.code === 'busy'
          ? 'A handoff brief is already being read.' : 'The handoff brief is unavailable.' });
    }
  }

  function receiveError(
    connectionId: string,
    error: ErrorMessage,
    currentAttachment: (sessionId: string) => object | undefined,
  ): boolean {
    const { requestId, sessionId } = error.details ?? {};
    if (typeof requestId !== 'string') return false;
    const request = pending.current.get(requestId);
    if (!request || request.connectionId !== connectionId ||
        (sessionId !== undefined && sessionId !== request.sessionId) ||
        request.attachment !== currentAttachment(request.sessionId)) return false;
    if (settle(request)) {
      if (request.kind === 'compact') setNotice('The session could not compact.');
      else setSheet({ title: 'Handoff brief', requestId, status: 'The handoff brief is unavailable.' });
    }
    return true;
  }

  const visible = active.current?.attachment === scope?.attachment;
  return {
    compact: scope?.compact ? () => start('compact') : undefined,
    brief: scope?.brief ? () => start('brief') : undefined,
    compacting: [...pending.current.values()].some((entry) =>
      entry.attachment === scope?.attachment && entry.kind === 'compact'),
    sheet: visible ? sheet : undefined,
    notice: visible ? notice : undefined,
    dismiss,
    receive,
    receiveError,
  };
}
export type SessionActionsView = Omit<ReturnType<typeof useSessionActions>, 'receive' | 'receiveError'>;
