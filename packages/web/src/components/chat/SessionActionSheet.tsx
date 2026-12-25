import { useEffect, useRef } from 'react';
import { type SessionActionsView, omissionLabels } from '@/hooks/useSessionActions';

export function SessionActionSheet({ actions }: { readonly actions: SessionActionsView }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const sheet = actions.sheet;
  useEffect(() => {
    const element = dialog.current;
    if (!element || !sheet?.requestId) return;
    const focused = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (focused instanceof HTMLElement && focused.isConnected) focused.focus();
    };
  }, [sheet?.requestId]);
  if (!sheet) return null;
  return (
    <dialog
      ref={dialog}
      aria-labelledby="session-action-title"
      className="m-auto max-h-[85vh] w-[min(40rem,calc(100%-2rem))] overflow-hidden rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-elevated)] text-[var(--color-text)] backdrop:bg-black/50"
      onCancel={(event) => { event.preventDefault(); actions.dismiss(); }}
    >
      <div className="flex max-h-[85vh] min-h-0 flex-col">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--color-border)] px-5 py-3">
          <h2 id="session-action-title" className="text-lg font-semibold">{sheet.title}</h2>
          <button type="button" className="min-h-10" onClick={actions.dismiss}>Close</button>
        </div>
        <div className="min-h-0 overflow-y-auto p-5">
          {sheet.status && <p role="status">{sheet.status}</p>}
          {sheet.text !== undefined && (
            <>
              <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{sheet.text}</div>
              {!!sheet.omissions?.length && (
                <div className="mt-4">
                  <h3 className="font-semibold">Omissions</h3>
                  <ul className="list-disc ps-5">
                    {sheet.omissions.map((code) => <li key={code}>{omissionLabels[code]}</li>)}
                  </ul>
                </div>
              )}
            </>
          )}
        </div>
        {sheet.text !== undefined && (
          <div className="shrink-0 border-t border-[var(--color-border)] px-5 py-3">
            <button
              type="button"
              className="min-h-10 rounded-lg border border-[var(--color-border)] px-3 py-2"
              onClick={() => { void navigator.clipboard.writeText(sheet.text ?? '').catch(() => {}); }}
            >Copy</button>
          </div>
        )}
      </div>
    </dialog>
  );
}
