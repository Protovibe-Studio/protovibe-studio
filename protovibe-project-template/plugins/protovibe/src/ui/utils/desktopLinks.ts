type LinkTargets = {
  onAnnotationLink: { specId: string; itemId: string };
  onCommentLink: { threadId: string };
};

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
