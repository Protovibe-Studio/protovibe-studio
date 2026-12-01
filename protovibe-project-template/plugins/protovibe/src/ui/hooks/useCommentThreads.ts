import { useCallback, useEffect, useRef, useState } from 'react';
import type { CommentProject, CommentThread, CommentThreadsSnapshot } from '../../shared/comments';
import { readCommentThreadsSnapshot } from '../api/comments';

const POLL_MS = 2000;
const SUSPECT_READS_TO_ACCEPT = 3;
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function unreadableThreadId(file: string) {
  const normalized = file.replace(/\\/g, '/');
  if (normalized.includes('/')) return normalized.split('/')[0];
  return /^comment-(.+)\.json$/.exec(normalized)?.[1];
}

function mergeThreads(prev: CommentThread[], next: CommentThread[]): CommentThread[] {
  const old = new Map(prev.map(t => [t.id, t]));
  const merged = next.map(t => {
    const previous = old.get(t.id);
    return previous && sameJson(previous, t) ? previous : t;
  });
  return merged.length === prev.length && merged.every((t, i) => t === prev[i]) ? prev : merged;
}

/** Poll the entire list, including messages, so both list and open thread stay current. */
export function useCommentThreads(
  isActive: boolean,
  onSnapshot: (threads: CommentThread[]) => void,
  onError: (error: unknown) => void,
) {
  const [threads, setThreads] = useState<CommentThread[]>([]);
  const [projects, setProjects] = useState<CommentProject[]>([]);
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const generation = useRef(0);
  const writes = useRef(0);
  const writeWaiters = useRef(new Set<() => void>());
  const reading = useRef(0);
  const mounted = useRef(false);
  const callbacks = useRef({ onSnapshot, onError });
  callbacks.current = { onSnapshot, onError };
  const suspect = useRef({ key: '', count: 0 });

  const accept = useCallback((snapshot: CommentThreadsSnapshot, confirmedDeletions: readonly string[] = []) => {
    // A repeatedly unreadable file is still not evidence of deletion. Keep
    // that thread's last readable state until it recovers, without blocking
    // healthy threads. Diagnostics use project-relative paths in either layout.
    const unreadableThreads = new Set(snapshot.unreadable.map(unreadableThreadId));
    const next = snapshot.threads.filter(t => !unreadableThreads.has(t.id));
    next.push(...threadsRef.current.filter(t => unreadableThreads.has(t.id)));
    // Missing messages/threads may be an editor's atomic replacement or a sync
    // in progress. Confirm the same missing set before discarding local state.
    // Only a successful local delete can bypass confirmation for that exact id.
    // Event/manual refreshes can race external writes just like polling can.
    const missing = threadsRef.current.flatMap(t => {
      const nextThread = next.find(n => n.id === t.id);
      if (!nextThread) return [t.id];
      return t.comments.filter(c => !nextThread.comments.some(n => n.id === c.id)).map(c => `${t.id}/${c.id}`);
    }).filter(id => !confirmedDeletions.includes(id));
    const key = JSON.stringify(missing.sort());
    if (missing.length) {
      suspect.current = { key, count: key === suspect.current.key ? suspect.current.count + 1 : 1 };
      if (suspect.current.count < SUSPECT_READS_TO_ACCEPT) return;
    } else suspect.current = { key: '', count: 0 };
    setProjects(prev => {
      const next = [...(snapshot.projects ?? []), ...prev.filter(p => snapshot.unreadable.includes(`project-${p.id}.json`))];
      return sameJson(prev, next) ? prev : next;
    });
    setThreads(prev => mergeThreads(prev, next));
    callbacks.current.onSnapshot(next);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; generation.current++; };
  }, []);

  // Every local write (including optimistic receipts) invalidates older reads.
  // Count writes because receipts can overlap a reply/status mutation.
  const beginWrite = useCallback(() => {
    writes.current++;
    generation.current++;
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      writes.current--;
      generation.current++;
      if (!writes.current) {
        for (const resolve of writeWaiters.current) resolve();
        writeWaiters.current.clear();
      }
    };
  }, []);

  // A desktop link can arrive between polls, including while a reply is saving.
  const loadLinkedThread = useCallback(async (id: string, isCurrent: () => boolean) => {
    while (isCurrent()) {
      if (writes.current) {
        await new Promise<void>(resolve => writeWaiters.current.add(resolve));
        continue;
      }
      const gen = generation.current;
      const snapshot = await readCommentThreadsSnapshot([id]);
      if (!isCurrent()) return;
      if (gen !== generation.current) continue;
      if (snapshot.unreadable.some(file => unreadableThreadId(file) === id)) {
        throw new Error('Unreadable comment thread');
      }
      const thread = snapshot.threads.find(t => t.id === id);
      if (thread) {
        // Older polls must not remove a thread that was just read from disk.
        generation.current++;
        setThreads(prev => prev.some(t => t.id === id)
          ? prev.map(t => t.id === id ? thread : t) : [...prev, thread]);
      }
      return thread;
    }
  }, []);

  // Deletion keys are threadId or threadId/commentId, matching `missing` above.
  const refresh = useCallback(async (confirmedDeletions: readonly string[] = []) => {
    const gen = ++generation.current;
    if (writes.current) return;
    reading.current++;
    try {
      const snapshot = await readCommentThreadsSnapshot();
      if (mounted.current && gen === generation.current && !writes.current) accept(snapshot, confirmedDeletions);
    } catch (e) {
      if (mounted.current && gen === generation.current) callbacks.current.onError(e);
    } finally { reading.current--; }
  }, [accept]);

  useEffect(() => {
    if (!isActive) return;
    let cancelled = false;
    let timer = 0;
    const tick = async () => {
      if (!document.hidden && !writes.current && !reading.current) {
        const gen = generation.current;
        try {
          const snapshot = await readCommentThreadsSnapshot();
          if (!cancelled && gen === generation.current && !writes.current) accept(snapshot);
        } catch { /* Keep the last snapshot while the dev server is unreachable. */ }
      }
      if (!cancelled) timer = window.setTimeout(tick, POLL_MS);
    };
    timer = window.setTimeout(tick, 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [isActive, accept]);

  return { threads, projects, setThreads, refresh, beginWrite, loadLinkedThread };
}
