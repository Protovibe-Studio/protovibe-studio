import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, LoaderCircle } from 'lucide-react';
import { commentIdSelector, type CommentThread } from '../../../shared/comments';
import { hasPreviewContent } from '../../blank-preview-recovery';
import { openPrompt } from '../../events/openPrompt';
import { theme } from '../../theme';
import { THUMB_IFRAME_NAME, watchPinPresence } from '../../utils/pinPresence';
import { ghostBtn } from '../specs/specsUi';

export interface CommentPinTarget {
  selector: string;
  path: string;
  width: number;
  height: number;
}

// A fresh app instance tests what another reader would see at the saved URL.
// This component stays mounted across submit so a fast post can finish the same check.
export function CommentPinCheck({ target, thread, onDone, children }: React.PropsWithChildren<{
  target: CommentPinTarget;
  thread?: CommentThread;
  onDone: () => void;
}>) {
  const { selector, path, width, height } = target;
  const [found, setFound] = useState<boolean | null>(null);
  const [expired, setExpired] = useState(false);
  const stopWatching = useRef<(() => void) | undefined>(undefined);
  const checking = found !== true && !expired;

  useEffect(() => {
    if (!checking) return;
    // Release even a stalled preview. Posting caps the remaining wait separately.
    const timeout = window.setTimeout(() => setExpired(true), thread ? 10_000 : 20_000);
    return () => clearTimeout(timeout);
  }, [checking, thread]);

  useEffect(() => () => stopWatching.current?.(), [checking]);

  const returnToList = found === true || (expired && found === null);
  useEffect(() => {
    if (thread && returnToList) onDone();
  }, [thread, returnToList, onDone]);

  const checkFrame = (frame: HTMLIFrameElement) => {
    stopWatching.current?.();
    stopWatching.current = watchPinPresence(frame, selector, setFound,
      doc => !!doc.getElementById('root') && !doc.querySelector('vite-error-overlay') && hasPreviewContent(doc, 'root'));
  };

  const fix = () => {
    if (!thread) return;
    const first = thread.comments[0];
    const input = [
      `Make all feature states related to the element ${commentIdSelector(thread.id)} in ${thread.anchorFile} deep-linkable.`,
      `Protovibe comment: src/comments/${thread.id}/${first.id}.json. Pinned URL: ${path}.`,
      'Also check other recent Protovibe comments for pins whose states cannot be restored from their URLs.',
    ].join('\n\n');
    onDone();
    openPrompt('deep-link-states', input);
  };

  return (
    <>
      {thread && !returnToList && (
        <section aria-label="Comment added" style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto' }}>
          {children}
          <div style={{ borderTop: `1px solid ${theme.border_default}` }} />
          <h2 style={{ margin: 0, fontSize: 14, color: theme.text_default }}>Comment added</h2>
          <div role="status">
            {found === false ? (
              <div style={{ display: 'flex', gap: 8, padding: 12, borderRadius: 6, background: theme.warning_low, color: theme.warning_primary }}>
                <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 10, fontSize: 12, lineHeight: 1.5 }}>
                  <strong>The pinned URL didn’t show the selected element.</strong>
                  <span>You need to ask your agent to make states deep-linkable for this comment to correctly point to the element you selected.</span>
                  <button onClick={fix} style={{ ...ghostBtn, color: theme.warning_primary, borderColor: theme.warning_secondary }}>Fix</button>
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: theme.text_secondary }}>
                <style>{'@keyframes pv-pin-spin { to { transform: rotate(360deg); } } @media (prefers-reduced-motion: no-preference) { .pv-pin-spinner { animation: pv-pin-spin 1s linear infinite; } }'}</style>
                <LoaderCircle size={14} className="pv-pin-spinner" aria-hidden="true" />Checking the pinned URL…
              </div>
            )}
          </div>
        </section>
      )}
      {checking && <iframe
        src={path} name={THUMB_IFRAME_NAME} data-pv-thumbnail="true" aria-hidden="true" tabIndex={-1}
        title="Check comment pin" onLoad={e => checkFrame(e.currentTarget)}
        style={{ position: 'fixed', top: 0, left: 0, width, height, border: 0, opacity: 0, pointerEvents: 'none' }}
      />}
    </>
  );
}
