// plugins/protovibe/src/ui/hooks/useGitSync.ts
// Single source of truth for the bottom-bar Git menu + the bottom-right "new
// changes" banner. Called once in ProtovibeApp and passed to both consumers.

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  fetchGitStatus,
  fetchGitOpStatus,
  startGitOp,
  fetchGithubStatus,
  fetchGithubRepoAccess,
  githubLogout,
  type GitStatus,
  type GitOp,
  type GitOpState,
  type GithubStatus,
  type GithubRepoAccess,
} from '../api/client';
import { emitToast } from '../events/toast';
import { openGitMenu } from '../events/gitMenu';
import { openLocalWindow } from '../utils/openExternal';

const POLL_INTERVAL_MS = 120_000; // background remote check — every 2 minutes
const BANNER_STATUS_POLL_MS = 5_000;
const OP_POLL_MS = 1_000;
const CONNECT_POLL_MS = 2_000; // token-file poll while the user connects in the manager
const CONNECT_TIMEOUT_MS = 180_000;

const IDLE_OP: GitOpState = { status: 'idle', message: '' };

export interface UseGitSync {
  status: GitStatus | null;
  op: GitOpState;
  busy: boolean;
  bannerVisible: boolean;
  bannerFeedback: { phase: 'syncing' | 'success'; authors: string } | null;
  github: GithubStatus | null;
  connecting: boolean;
  repoAccess: GithubRepoAccess | null;
  refresh: (withFetch?: boolean) => Promise<void>;
  runOp: (op: GitOp, message?: string, source?: 'banner') => Promise<void>;
  dismissBanner: () => void;
  checkGithub: (probe?: boolean) => Promise<void>;
  startConnect: () => void;
  cancelConnect: () => void;
  checkRepoAccess: () => Promise<GithubRepoAccess | null>;
  logout: () => Promise<void>;
}

function isBusy(op: GitOpState): boolean {
  return op.status === 'committing' || op.status === 'pulling' || op.status === 'pushing';
}

export function useGitSync(): UseGitSync {
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [op, setOp] = useState<GitOpState>(IDLE_OP);
  const [bannerFeedback, setBannerFeedback] = useState<UseGitSync['bannerFeedback']>(null);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [statusReady, setStatusReady] = useState(false);
  const [github, setGithub] = useState<GithubStatus | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [repoAccess, setRepoAccess] = useState<GithubRepoAccess | null>(null);

  const mounted = useRef(true);
  const lastBehind = useRef(0);
  const opRunning = useRef(false);
  const statusRequest = useRef(0);
  const connectTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const connectDeadline = useRef(0);

  const stopConnectPolling = useCallback(() => {
    if (connectTimer.current) clearInterval(connectTimer.current);
    connectTimer.current = null;
    setConnecting(false);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (connectTimer.current) clearInterval(connectTimer.current);
    };
  }, []);

  const refresh = useCallback(async (withFetch = false, afterOp = false) => {
    // Background/menu reads must not race the operation's final status read.
    if (opRunning.current && !afterOp) return;
    const request = ++statusRequest.current;
    try {
      const next = await fetchGitStatus({ fetch: withFetch });
      if (!mounted.current || request !== statusRequest.current) return;
      setStatus(next);
      setStatusReady(true);
      // An agent can resolve and push outside Protovibe. Ahead=0 means all
      // local commits reached upstream, even if newer team commits arrived
      // before this poll. Never clear guidance during an unfinished merge.
      if (!opRunning.current && next.isRepo && next.hasUpstream &&
          next.ahead === 0 && !next.dirty && next.mergeInProgress === false) {
        setOp(current => current.conflict ? IDLE_OP : current);
      }
      // Re-surface the banner only when the remote has moved further ahead than
      // the last time we showed it (a genuinely new teammate push), so dismiss
      // sticks for a given set of changes.
      if (next.behind > 0 && next.behind !== lastBehind.current) {
        setBannerDismissed(false);
      }
      lastBehind.current = next.behind;
    } catch {
      // transient — leave prior status in place
    }
  }, []);

  // GitHub check — run lazily when the menu opens, not on every poll. Pass
  // probe=true only when a panel needs to locate the manager (the port probe
  // can take a few seconds when it isn't running); the plain form is a cheap
  // token-file read. A probe's manager fields are kept across plain refreshes.
  const checkGithub = useCallback(async (probe = false) => {
    try {
      const next = await fetchGithubStatus(probe);
      if (mounted.current) {
        setGithub((prev) => (probe ? next : { ...next, managerReachable: prev?.managerReachable, managerUrl: prev?.managerUrl }));
      }
    } catch {
      // dev server hiccup — leave prior value
    }
  }, []);

  // Explicit log-out: forgets the machine-wide token (the manager and every
  // other project lose the connection too — it's one shared account).
  const logout = useCallback(async () => {
    try {
      await githubLogout();
      if (!mounted.current) return;
      setGithub((prev) => (prev ? { ...prev, connected: false, login: null, avatarUrl: null } : prev));
      setRepoAccess(null);
      emitToast({ variant: 'success', message: 'Logged out of GitHub' });
    } catch (err) {
      emitToast({ variant: 'error', message: err instanceof Error ? err.message : String(err), durationMs: 6000 });
    }
  }, []);

  const checkRepoAccess = useCallback(async (): Promise<GithubRepoAccess | null> => {
    try {
      const next = await fetchGithubRepoAccess();
      if (mounted.current) setRepoAccess(next);
      return next;
    } catch {
      return null;
    }
  }, []);

  // Opens the manager's Connect GitHub flow in a new tab and watches the shared
  // token file (via the dev server) until the user finishes there. Only the
  // manager can complete the OAuth flow — its port is the app's callback URL.
  const startConnect = useCallback(() => {
    const managerUrl = github?.managerUrl;
    if (!managerUrl || connectTimer.current) return;
    openLocalWindow(`${managerUrl}/?connect-github=1`);
    setConnecting(true);
    connectDeadline.current = Date.now() + CONNECT_TIMEOUT_MS;
    connectTimer.current = setInterval(async () => {
      if (Date.now() > connectDeadline.current) {
        stopConnectPolling();
        return;
      }
      try {
        const next = await fetchGithubStatus();
        if (!mounted.current) return;
        if (next.connected) {
          setGithub((prev) => ({ ...(prev ?? next), ...next }));
          stopConnectPolling();
          emitToast({ variant: 'success', message: `Connected to GitHub as ${next.login ?? 'your account'}` });
          void refresh(false);
          void checkRepoAccess();
        }
      } catch {
        // keep polling through transient errors
      }
    }, CONNECT_POLL_MS);
  }, [github?.managerUrl, refresh, checkRepoAccess, stopConnectPolling]);

  // Initial load (no network, just to show the branch fast).
  useEffect(() => { void refresh(false); }, [refresh]);

  // Background poll for remote changes. Gated so we never hit the network when
  // there's no repo / upstream / git binary. Runs one fetch immediately (as soon
  // as we know it's a syncable repo) so incoming changes surface right after load
  // instead of waiting a full interval, then repeats every 2 minutes.
  const canFetch = !!status?.gitInstalled && !!status?.isRepo && !!status?.hasUpstream;
  // A rebase can detach HEAD and temporarily hide the upstream. Keep checking
  // local status so an agent finishing the rebase restores normal remote polling.
  const recovering = !!status?.gitInstalled && !!status?.isRepo && (!!status?.mergeInProgress || !!op.conflict);
  useEffect(() => {
    if (!canFetch && !recovering) return;
    void refresh(canFetch);
    const id = setInterval(() => { void refresh(canFetch); }, POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [canFetch, recovering, refresh]);

  useEffect(() => {
    if (bannerFeedback?.phase !== 'success') return;
    const timer = setTimeout(() => setBannerFeedback(null), 1000);
    return () => clearTimeout(timer);
  }, [bannerFeedback]);

  const runOp = useCallback(async (opName: GitOp, message?: string, source?: 'banner') => {
    if (opRunning.current) return;
    opRunning.current = true;
    setBannerFeedback(source === 'banner'
      ? { phase: 'syncing', authors: status?.incomingAuthors?.join(', ') || 'Your team' }
      : null);
    ++statusRequest.current; // invalidate reads started before this operation
    setStatusReady(false);
    try {
      setOp({ status: 'committing', message: 'Starting…', op: opName });
      await startGitOp(opName, message);

      // Poll the backend op state until it reaches a terminal status.
      let latest: GitOpState = { status: 'committing', message: 'Starting…', op: opName };
      while (isBusy(latest)) {
        await new Promise((r) => setTimeout(r, OP_POLL_MS));
        try {
          latest = await fetchGitOpStatus();
        } catch {
          // keep polling through transient fetch errors
        }
        if (!mounted.current) return;
        if (isBusy(latest)) setOp(latest);
      }

      // Keep the operation busy until the incoming count/authors are current.
      // If this read fails, statusReady stays false until a later refresh.
      await refresh(false, true);
      if (!mounted.current) return;
      setOp(latest);

      if (latest.status === 'success') {
        if (source === 'banner') {
          setBannerFeedback(current => current ? { ...current, phase: 'success' } : null);
        } else {
          emitToast({ variant: 'success', message: latest.message || 'Done' });
        }
        // sync/pull may have pulled new comment files from teammates — tell the
        // Comments tab to re-read them so the list updates without a page reload.
        if (opName === 'sync' || opName === 'pull') {
          window.dispatchEvent(new CustomEvent('pv-comments-refresh'));
          window.dispatchEvent(new CustomEvent('pv-specs-refresh'));
        }
      } else {
        setBannerFeedback(null);
      }
      if (latest.status === 'error') {
        if (!latest.needsInstall) {
          emitToast({ variant: 'error', message: latest.message || 'Git operation failed', durationMs: 6000 });
        }
        // The menu is where we explain what to do about it. A sync started from
        // the banner (or a keyboard shortcut) would otherwise leave the user with
        // a toast and no way forward, so surface the guidance every time.
        openGitMenu();
      }

      // Let a success message linger briefly, then return the menu to its normal
      // branch-status line. Errors stay until the next action so they're readable.
      if (latest.status === 'success') {
        setTimeout(() => {
          if (mounted.current) setOp(current => current === latest ? IDLE_OP : current);
        }, 4000);
      }
    } catch (err) {
      setBannerFeedback(null);
      emitToast({ variant: 'error', message: 'Couldn’t start syncing.', durationMs: 6000 });
      setOp({ status: 'error', message: 'Couldn’t start syncing.', op: opName, error: String(err) });
      openGitMenu();
    } finally {
      opRunning.current = false;
    }
  }, [refresh, status?.incomingAuthors]);

  const dismissBanner = useCallback(() => setBannerDismissed(true), []);

  const showIncoming = statusReady &&
    !!status?.gitInstalled &&
    !!status?.isRepo &&
    !!status?.hasUpstream &&
    status.behind > 0 &&
    !bannerDismissed &&
    !op.conflict &&
    !isBusy(op);

  // An external pull updates the local refs without going through runOp.
  useEffect(() => {
    if (!showIncoming || bannerFeedback) return;
    let checking = false;
    const checkLocalStatus = async () => {
      if (checking) return;
      checking = true;
      try {
        await refresh(false);
      } finally {
        checking = false;
      }
    };
    const timer = setInterval(checkLocalStatus, BANNER_STATUS_POLL_MS);
    window.addEventListener('focus', checkLocalStatus);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', checkLocalStatus);
    };
  }, [showIncoming, bannerFeedback, refresh]);

  return {
    status,
    op,
    busy: isBusy(op),
    bannerVisible: !!bannerFeedback || showIncoming,
    bannerFeedback,
    github,
    connecting,
    repoAccess,
    refresh,
    runOp,
    dismissBanner,
    checkGithub,
    startConnect,
    cancelConnect: stopConnectPolling,
    checkRepoAccess,
    logout,
  };
}
