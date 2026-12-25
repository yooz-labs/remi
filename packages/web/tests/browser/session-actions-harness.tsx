import { createCompactResult, createHelloAck, generateId, now } from '@remi/shared';
import { createRoot } from 'react-dom/client';
import { useRef } from 'react';
import { ChatHeader } from '../../src/components/chat/ChatHeader';
import { SessionActionSheet } from '../../src/components/chat/SessionActionSheet';
import { useSessionActions } from '../../src/hooks/useSessionActions';
import { applyHelloAckSession } from '../../src/lib/session-list-state';
import type { ConnectionId } from '../../src/types';
import '../../src/index.css';

const params = new URLSearchParams(location.search);
document.documentElement.dataset['theme'] = params.get('theme') ?? 'light';
const state = params.get('state');
const sessionId = 'fixture-session';
const connectionId = 'fixture-connection' as ConnectionId;
const attachment = {};
const session = applyHelloAckSession([], {
  sessionId, connectionId, relayConnection: false, profileDisplay: 'header',
  claudeSessionId: undefined, transcriptPath: undefined,
  message: createHelloAck('fixture', sessionId, {
    attachState: 'attached',
    ...(state !== 'legacy' && {
      contextUsage: { usedTokens: 38_200, windowTokens: 100_000, observedAt: Date.now() - 180_000 },
    }),
  }),
})[0];

function Harness() {
  const count = useRef(0);
  const actions = useSessionActions(state === 'legacy' ? undefined : {
    sessionId, connectionId, attachment, brief: true, compact: true,
  }, (_, _attachment, message) => {
    count.current++;
    if (message.type === 'compact_request' && state !== 'compacting') {
      setTimeout(() => actions.receive(connectionId, createCompactResult(message.id, sessionId,
        state === 'refused' ? 'refused' : state === 'unconfirmed' ? 'not_confirmed' : 'completed',
        state === 'refused' ? { code: 'prompt_up' } : state === 'summary'
          ? { summary: 'SUMMARY_SENTINEL: remaining work is ready for review.' } : {}), attachment), 100);
    }
    if (message.type === 'handoff_brief_request') {
      setTimeout(() => actions.receive(connectionId, {
        type: 'handoff_brief_result', requestId: message.id, sessionId,
        id: generateId(), timestamp: now(), outcome: 'ready', omitted: ['branch', 'history_truncated'],
        brief: 'BRIEF_SENTINEL\nDirectory: /fixture/atlas\nChanged entries: 2\n\nLatest final answer\n' +
          'A long answer can wrap on narrow screens without changing the original text. '.repeat(8),
      }, attachment), 100);
    }
    return true;
  });
  if (!session) return null;
  return (
    <main data-sends={count.current}>
      <ChatHeader session={{ ...session, name: 'Fix empty list', cwd: '/fixture/atlas' }}
        sessionActions={actions} onCopyConversation={() => {}} />
      {actions.notice && <p className="p-4" role="status">{actions.notice}</p>}
      <SessionActionSheet actions={actions} />
    </main>
  );
}
const root = document.getElementById('root');
if (root) createRoot(root).render(<Harness />);
