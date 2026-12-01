import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, LoaderCircle } from 'lucide-react';
import { commentIdSelector, type CommentThread } from '../../../shared/comments';
import { applyPreviewMode, type PreviewMode } from '../../../lofi/preview-mode';
import { hasPreviewContent } from '../../blank-preview-recovery';
import { openPrompt } from '../../events/openPrompt';
import { primarySolidHover, theme } from '../../theme';
import { THUMB_IFRAME_NAME, watchPinPresence } from '../../utils/pinPresence';
import { ghostBtn, hoverBg, primaryBtn } from '../specs/specsUi';

export interface CommentPinTarget {
  selector: string;
  path: string;
  width: number;
  height: number;
  previewMode: PreviewMode;
}

// A fresh app instance tests what another reader would see at the saved URL.
// This component stays mounted across submit so a fast post can finish the same check.
export function CommentPinCheck({ target, thread, onDone }: {
  target: CommentPinTarget;
  thread?: CommentThread;
  onDone: () => void;
}) {
  const { selector, path, width, height } = target;
  const [found, setFound] = useState<boolean | null>(null);
  const [expired, setExpired] = useState(false);
  const stopWatching = useRef<(() => void) | undefined>(undefined);
  const checking = found !== true && !expired;

  useEffect(() => {
    if (!checking) return;
    // Release even a stalled preview. Posting caps the remaining wait separately.
    const timeout = window.setTimeout(() => setExpired(true), thread ? 6_000 : 20_000);
    return () => clearTimeout(timeout);
  }, [checking, thread]);

  useEffect(() => () => stopWatching.current?.(), [checking]);

  const returnToList = found === true || (expired && found === null);
  useEffect(() => {
    if (thread && returnToList) onDone();
  }, [thread, returnToList, onDone]);

  const checkFrame = (frame: HTMLIFrameElement) => {
    stopWatching.current?.();
    if (frame.contentDocument) applyPreviewMode(frame.contentDocument, target.previewMode);
    stopWatching.current = watchPinPresence(frame, selector, setFound,
      doc => !!doc.getElementById('root') && !doc.querySelector('vite-error-overlay') && hasPreviewContent(doc, 'root'));
  };

  const fix = () => {
    if (!thread) return;
    const first = thread.comments[0];
    const input = [
      `Make all feature states related to the element ${commentIdSelector(thread.id)} in ${thread.anchorFile} deep-linkable.`,
      `Protovibe comment: src/comments/${thread.id}/${first.id}.json. Page where the comment was added: ${path}`,
      'Also check other recent Protovibe comments for pins whose states cannot be restored from their URLs.',
    ].join('\n\n');
    onDone();
    openPrompt('deep-link-states', input);
  };

  return (
    <>
      {thread && !returnToList && (
        <section aria-label="Comment added" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 16, overflowY: 'auto' }}>
          <div role="status" style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12, lineHeight: 1.5, color: theme.text_secondary }}>
            {found === false ? (
              <>
                <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2, color: theme.warning_primary }} />
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <strong style={{ color: theme.text_default }}>Comment added, but anyone who opens it won’t see what you saw.</strong>
                  <span>Choose <strong>Fix</strong> to open Protovibe’s “Make states deep-linkable” prompt and ask your agent to fix this.</span>
                </div>
              </>
            ) : (
              <>
                <style>{'@keyframes pv-pin-spin { to { transform: rotate(360deg); } } @media (prefers-reduced-motion: no-preference) { .pv-pin-spinner { animation: pv-pin-spin 1s linear infinite; } }'}</style>
                <LoaderCircle size={16} className="pv-pin-spinner" aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
                <span>Comment added. Just a sec, checking if it’s correctly linked…</span>
              </>
            )}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {found === false && (
              <button onClick={fix} style={{ ...primaryBtn, justifyContent: 'center', minHeight: 32 }} {...primarySolidHover(true)}>Fix</button>
            )}
            <button onClick={onDone} style={{ ...ghostBtn, justifyContent: 'center', minHeight: 32 }} {...hoverBg}>Back to all threads</button>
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
