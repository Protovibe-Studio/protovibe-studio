// The bridge treats previews with this name as inert and skips canvas setup.
export const THUMB_IFRAME_NAME = 'pv-spec-thumbnail';

const PRESENCE_GRACE_MS = 4500;
const PRESENCE_POLL_MS = 1000;
const ABSENT_DEBOUNCE_MS = 1000;

/** Watch a loaded preview until its owner disposes it, including late mounts. */
export function watchPinPresence(
  frame: HTMLIFrameElement,
  selector: string,
  onResult: (found: boolean) => void,
  canReportMissing: (doc: Document) => boolean = () => true,
) {
  const doc = frame.contentDocument;
  const win = frame.contentWindow;
  if (!doc || !win) return;
  const loadedAt = Date.now();
  let last: boolean | null = null;
  let absentSince: number | null = null;
  let raf = 0;
  const report = (found: boolean) => { if (found !== last) { last = found; onResult(found); } };
  const check = () => {
    raf = 0;
    const now = Date.now();
    // A repeated source element can produce several matches. A display:contents
    // element is rendered through its children without generating its own box.
    const found = Array.from(doc.querySelectorAll(selector)).some(el =>
      el.getClientRects().length > 0 || win.getComputedStyle(el).display === 'contents');
    if (found) { absentSince = null; report(true); return; }
    if (!canReportMissing(doc)) { absentSince = null; return; }
    absentSince ??= now;
    // Absent only counts after the grace period, and only once it has held
    // without a break for the debounce window.
    if (now - loadedAt >= PRESENCE_GRACE_MS && now - absentSince >= ABSENT_DEBOUNCE_MS) report(false);
  };
  const schedule = () => { if (!raf) raf = win.requestAnimationFrame(check); };
  const MO = (win as Window & typeof globalThis).MutationObserver || MutationObserver;
  const mo = new MO(schedule);
  mo.observe(doc.documentElement, { childList: true, subtree: true, attributes: true });
  const poll = window.setInterval(check, PRESENCE_POLL_MS);
  const grace = window.setTimeout(check, PRESENCE_GRACE_MS + 50);
  check();
  return () => {
    mo.disconnect();
    clearInterval(poll);
    clearTimeout(grace);
    if (raf) win.cancelAnimationFrame(raf);
  };
}
