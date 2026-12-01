import { emitToast } from '../events/toast';

type LinkTargets = {
  onAnnotationLink: { specId: string; itemId: string };
  onCommentLink: { threadId: string };
};

export async function copyCollaboratorLink(target: LinkTargets[keyof LinkTargets]) {
  const deepLink = 'threadId' in target
    ? `protovibe://comment/${target.threadId}`
    : `protovibe://annotation/${target.specId}/${target.itemId}`;
  try {
    await navigator.clipboard.writeText('https://protovibe-studio.github.io/open/?url=' + encodeURIComponent(deepLink));
    emitToast({ message: 'Link copied to clipboard', variant: 'success', durationMs: 2500 });
  } catch {
    emitToast({ message: 'Could not copy the collaborator link', variant: 'error' });
  }
}

type DesktopBridge = {
  [K in keyof LinkTargets]?: (callback: (target: LinkTargets[K]) => void) => () => void;
};

// A newer link to either panel supersedes any disk read still resolving in the other.
let latestRequest = 0;

export function subscribeToDesktopLink<K extends keyof LinkTargets>(
  event: K,
  open: (target: LinkTargets[K], isCurrent: () => boolean) => Promise<void>,
) {
  const bridge = (window as Window & { electronAPI?: DesktopBridge }).electronAPI;
  let mounted = true;
  const unsubscribe = bridge?.[event]?.(target => {
    const current = ++latestRequest;
    return open(target, () => mounted && current === latestRequest);
  });
  return () => { mounted = false; unsubscribe?.(); };
}
