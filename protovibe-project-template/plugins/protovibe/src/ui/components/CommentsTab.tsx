// plugins/protovibe/src/ui/components/CommentsTab.tsx
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  MessageSquarePlus, MessageSquare, ArrowLeft, Trash2, Pencil,
  CornerDownRight, MapPin, Folder, Folders, FolderInput, Minus, Copy, Check, X, ChevronDown,
  ChevronLeft, ChevronRight,
  MoreHorizontal, CheckCheck, Eye, EyeOff, Smile, ImagePlus, RefreshCw,
} from 'lucide-react';
import { useProtovibe } from '../context/ProtovibeContext';
import { theme, primarySolidHover } from '../theme';
import { takeSnapshot } from '../api/client';
import {
  createCommentThread, replyToThread, editComment,
  deleteComment, updateThreadStatus, deleteThread as deleteThreadApi,
  setCommentSeen, markAllCommentsRead, uploadCommentAttachment, moveThreadToProject, renameCommentProject,
} from '../api/comments';
import { subscribeToDesktopLink } from '../utils/desktopLinks';
import { emitToast } from '../events/toast';
import { useCommentUser, authorIsMe, commentSeenByMe, threadHasUnread } from '../hooks/useCommentUser';
import { useViewportCommentIds } from '../hooks/useViewportCommentIds';
import { useCommentThreads } from '../hooks/useCommentThreads';
import { UserProfileDialog } from './comments/UserProfileDialog';
import { FilterChip, StatusDot, type FilterChipOption } from './FilterChip';
import { Menu, MenuPopover, ghostBtn, primaryBtn } from './specs/specsUi';
import { SearchField } from './comments/SearchField';
import { ProjectField, ProjectPicker, projectName, loadLastProject, rememberProject, type ProjectPickerProps } from './comments/ProjectPicker';
import { isSafeAppPath } from '../../shared/app-path';
import { CommentPinCheck, type CommentPinTarget } from './comments/CommentPinCheck';
import { CommentAvatar } from './comments/CommentAvatar';
import { SuggestionComposerSection, SuggestionToggleButton, SuggestionPreviewBlock, changedSuggestions, clearSuggestionPreviews } from './comments/WordingSuggestions';
import { getCopySuggestionPreview } from '../utils/copySuggestionPreview';
import {
  COMMENT_STATUSES, makeCommentId, readCommentIds, commentAttachmentUrl, commentIdSelector,
} from '../../shared/comments';
import type {
  CommentThread, CommentItem, CommentAuthor, CommentContext, CommentStatus, WordingSuggestion, CommentProjectChoice,
} from '../../shared/comments';
import type { IframeTab } from './ShellNavBar';

/** One comment matched by the search box, with its parent thread for navigation. */
interface CommentSearchHit {
  thread: CommentThread;
  comment: CommentItem;
  /** The comment's wording suggestions the query hit, if any — shown on the row. */
  suggestionHits: WordingSuggestion[];
}

/**
 * An image staged in a composer but not yet uploaded. We hold the raw File and a
 * local object-URL for the preview, and only upload on submit (so abandoned drafts
 * never touch the backend). `id` is just a local React key.
 */
interface PendingAttachment {
  id: string;
  file: File;
  previewUrl: string;
}

/** Wrap picked/pasted/dropped Files as previewable pending attachments (images only). */
function toPendingAttachments(files: Iterable<File>): PendingAttachment[] {
  const out: PendingAttachment[] = [];
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue;
    out.push({ id: `a-${makeCommentId()}`, file, previewUrl: URL.createObjectURL(file) });
  }
  return out;
}

/** Upload each staged attachment and return the stored filenames, in order. */
function uploadPendingAttachments(pending: PendingAttachment[]): Promise<string[]> {
  return Promise.all(pending.map((a) => uploadCommentAttachment(a.file)));
}

// Presentation for each stable status id. Labels/colours are defined here only —
// the persisted value is the id (see CommentStatus in shared/comments), so
// renaming a label or tweaking a colour never breaks existing comment files.
const STATUS_CONFIG: Record<CommentStatus, { label: string; color: string }> = {
  minor:  { label: 'Minor',     color: theme.text_tertiary },
  todo:   { label: 'To do',     color: '#A78BFA' }, // purple — no theme token for it
  'in-progress': { label: 'In progress', color: theme.accent_secondary },
  review: { label: 'To review', color: theme.warning_primary },
  accepted: { label: 'Accepted', color: theme.accent_default },
  closed: { label: 'Closed',    color: theme.success_default },
};

function relativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (isNaN(then)) return '';
  const diff = Date.now() - then;
  const mins = Math.round(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

/** The newest message in a thread — shown in the list and used for sorting. */
function latestComment(thread: CommentThread) {
  return thread.comments[thread.comments.length - 1];
}

/** Epoch ms of a thread's most recent activity (newest comment, else createdAt). */
function lastActivity(thread: CommentThread): number {
  const last = latestComment(thread);
  const t = new Date(last?.createdAt || thread.createdAt).getTime();
  return isNaN(t) ? 0 : t;
}

function gatherSubtreeThreadIds(el: HTMLElement | null): string[] {
  if (!el) return [];
  const ids = new Set<string>();
  // Each thread is its own `data-pv-comment-{id}` attribute, so there is no single
  // selector for "any comment" — read ids straight off the element and every
  // descendant. This is the only O(subtree) op; callers gate it (see subtreeIds).
  const collect = (node: Element) => {
    for (const id of readCommentIds(node.getAttributeNames())) ids.add(id);
  };
  collect(el);
  el.querySelectorAll('*').forEach(collect);
  return Array.from(ids);
}

// Every wording suggestion saved on disk, tagged with the thread that anchors it
// — the reference set for both "preview all" and pruning stale live previews.
function savedSuggestionRefs(threads: CommentThread[]) {
  return threads.flatMap((t) =>
    t.comments.flatMap((c) => (c.suggestions ?? []).map((s) => ({ threadId: t.id, ...s }))));
}

// Ask the shell to bring the comment's context into view: switch to the right
// surface (App / Sketchpad / Components), navigate the app iframe to the saved
// URL or the sketchpad to the saved frame + coordinates, then select & scroll to
// the anchored element. The heavy lifting lives in ProtovibeApp, which owns the
// iframe refs and tab-switching.
function navigateToThread(thread: CommentThread) {
  window.dispatchEvent(new CustomEvent('pv-comment-navigate', {
    detail: { context: thread.context, threadId: thread.id },
  }));
}

function contextSummary(ctx: CommentContext | undefined): string {
  if (!ctx) return '';
  if (ctx.tab === 'components') return ctx.componentName ? `Components · ${ctx.componentName}` : 'Components';
  if (ctx.tab === 'sketchpad') return ctx.frameName ? `Sketchpad · ${ctx.frameName}` : 'Sketchpad';
  return ctx.pathname ? `App · ${ctx.pathname}` : 'App';
}

// The status filter is one pick: a status ('minor'…'closed'), 'none'
// (untriaged), one of the cross-cutting "Unread" / "Mine" picks, or 'all'.
type FilterToken = CommentStatus | 'none' | 'unread' | 'mine';
type StatusFilter = FilterToken | 'all';
const VALID_TOKENS = new Set<string>([...COMMENT_STATUSES, 'none', 'unread', 'mine']);

// Which elements the thread list is scoped to: every element ('all'), only those
// visible in the active surface's viewport ('viewport'), or only the current
// selection's subtree ('selection').
type FilterScope = 'all' | 'viewport' | 'selection';

// Neither built-in filter value can be a persisted project ID.
const ALL_PROJECTS = '*';
const NO_PROJECT = '';

// Persisted filter preferences (remembered across sessions). Both default to
// 'all' (no filtering).
const FILTER_SCOPE_KEY = 'pv-comments-filter-scope';
const FILTER_SELECTION_KEY = 'pv-comments-filter-selection'; // legacy boolean scope key (migrated)
const FILTER_STATUS_KEY = 'pv-comments-filter-status'; // legacy single-status key (migrated)
const FILTER_TOKENS_KEY = 'pv-comments-filter-tokens';

function loadFilterScope(): FilterScope {
  try {
    const raw = localStorage.getItem(FILTER_SCOPE_KEY);
    if (raw === 'all' || raw === 'viewport' || raw === 'selection') return raw;
    // Migrate the old boolean "selection only" preference.
    if (localStorage.getItem(FILTER_SELECTION_KEY) === '1') return 'selection';
  } catch { /* ignore */ }
  return 'all';
}
function loadStatusFilter(): StatusFilter {
  try {
    const raw = localStorage.getItem(FILTER_TOKENS_KEY);
    if (raw !== null) {
      // Older builds stored a comma-separated multi-pick; keep its first token.
      const first = raw.split(',').find((t) => VALID_TOKENS.has(t));
      return (first as FilterToken | undefined) ?? 'all';
    }
    // Migrate the old single-status preference.
    const old = localStorage.getItem(FILTER_STATUS_KEY);
    if (old && (COMMENT_STATUSES as string[]).includes(old)) return old as FilterToken;
  } catch { /* ignore */ }
  return 'all';
}

const SCOPE_OPTIONS: FilterChipOption<FilterScope>[] = [
  { value: 'all', label: 'All comments', hint: 'Every comment in the project' },
  { value: 'viewport', label: 'In view', hint: 'Only comments on elements you can see on the canvas right now' },
  { value: 'selection', label: 'In selection', hint: 'Only comments on the selected element and what’s inside it' },
];

const STATUS_OPTIONS: FilterChipOption<StatusFilter>[] = [
  { value: 'all', label: 'All statuses' },
  ...COMMENT_STATUSES.map((st) => ({ value: st, label: STATUS_CONFIG[st].label, icon: <StatusDot color={STATUS_CONFIG[st].color} /> })),
  { value: 'none', label: 'No status', icon: <StatusDot color={theme.text_tertiary} hollow /> },
  { value: 'unread', label: 'Unread', hint: 'Threads with replies you haven’t read yet', icon: <StatusDot color={theme.accent_default} round />, separator: true },
  { value: 'mine', label: 'My threads', hint: 'Threads you wrote in or where you’re mentioned', icon: <StatusDot color={theme.accent_default} round hollow /> },
];

// "My threads" = threads where I authored a comment or my name appears anywhere
// in the conversation (author names + content), i.e. searching all comments for me.
function threadMentionsMe(user: CommentAuthor | null, thread: CommentThread): boolean {
  if (!user) return false;
  const needle = user.name.trim().toLowerCase();
  if (!needle) return false;
  return thread.comments.some((c) =>
    authorIsMe(user, c.author) ||
    c.author.name.toLowerCase().includes(needle) ||
    c.content.toLowerCase().includes(needle));
}

interface CommentsTabProps {
  activeIframeTab: IframeTab;
  /** Whether the Comments panel is the visible sidebar tab (it stays mounted when hidden). */
  isActive: boolean;
  onOpen?: () => void;
}

export const CommentsTab: React.FC<CommentsTabProps> = ({ activeIframeTab, isActive, onOpen }) => {
  const {
    currentBaseTarget, activeData, activeSourceId, runLockedMutation, previewMode,
  } = useProtovibe();
  const { user, saveUser } = useCommentUser();

  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  // Capture the list before opening a thread (and marking its messages read).
  // Replies, filters and new activity must not move the Next/Prev neighbours.
  const [navigationIds, setNavigationIds] = useState<string[]>([]);
  const threadVisit = useRef(0);
  const [savedPin, setSavedPin] = useState<{ thread: CommentThread; target: CommentPinTarget } | null>(null);
  const postingTarget = useRef<CommentPinTarget | null>(null);
  const dismissPin = useCallback(() => setSavedPin(null), []);
  const [composerOpen, setComposerOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [draftAttachments, setDraftAttachments] = useState<PendingAttachment[]>([]);
  const [replyDraft, setReplyDraft] = useState('');
  const [replyAttachments, setReplyAttachments] = useState<PendingAttachment[]>([]);
  const [draftSuggestions, setDraftSuggestions] = useState<WordingSuggestion[]>([]);
  const [lastProject, setLastProject] = useState<CommentProjectChoice>(loadLastProject);
  const [projectFilter, setProjectFilter] = useState(ALL_PROJECTS);
  // A null status leaves the new thread untriaged.
  const [draftStatus, setDraftStatus] = useState<CommentStatus | null>(null);
  const [replySuggestions, setReplySuggestions] = useState<WordingSuggestion[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const [editingSuggestions, setEditingSuggestions] = useState<WordingSuggestion[]>([]);
  const [filterScope, setFilterScope] = useState<FilterScope>(loadFilterScope);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(loadStatusFilter);
  // Comment ids that were unread when the open thread was entered. Opening a
  // thread marks them all read immediately, so this is captured beforehand only
  // to drive the "scroll to the oldest unread" jump. Cleared when leaving.
  const [viewedUnread, setViewedUnread] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The most recently opened (or just-added) thread, faintly highlighted in the
  // list so you can tell where you left off while reading threads one by one.
  const [highlightId, setHighlightId] = useState<string | null>(null);
  // Threads-list scroll offset, preserved across open → back so browsing stays put.
  const listScrollTop = useRef(0);

  // Profile dialog + the action queued behind it.
  const [profileOpen, setProfileOpen] = useState(false);
  const pendingActionRef = React.useRef<((author: CommentAuthor) => void) | null>(null);

  const { threads, projects, setThreads, refresh, beginWrite, loadLinkedThread } = useCommentThreads(
    isActive,
    next => {
      const saved = savedSuggestionRefs(next);
      const current = next.find(t => t.id === activeThreadId);
      // Draft previews are anchored to the same thread as saved suggestions.
      // Keep them while composing, but never resurrect a deleted thread/message.
      if (current) {
        const drafts = [...replySuggestions,
          ...(current.comments.some(c => c.id === editingId) ? editingSuggestions : [])];
        saved.push(...changedSuggestions(drafts).map(s => ({ threadId: current.id, ...s })));
      }
      getCopySuggestionPreview().reconcile(saved);
    },
    e => setError(String(e)),
  );

  useEffect(() => { refresh(); }, [refresh, activeIframeTab]);

  // Every time we land back on the threads list, re-fetch. This also re-runs the
  // subtreeIds memo (it reads the DOM attribute), so a comment just added to the
  // selected element shows up immediately under "Selection only" without the user
  // having to re-click the element on the canvas.
  useEffect(() => {
    if (activeThreadId === null) refresh();
  }, [activeThreadId, refresh]);

  useEffect(() => { if (!isActive) dismissPin(); }, [isActive, savedPin, dismissPin]);

  // Remember filter preferences across sessions.
  useEffect(() => {
    try { localStorage.setItem(FILTER_SCOPE_KEY, filterScope); } catch { /* ignore */ }
  }, [filterScope]);
  useEffect(() => {
    try { localStorage.setItem(FILTER_TOKENS_KEY, statusFilter === 'all' ? '' : statusFilter); } catch { /* ignore */ }
  }, [statusFilter]);

  // Keep in sync after undo/redo of comment files.
  useEffect(() => {
    const handler = () => refresh();
    window.addEventListener('pv-comments-refresh', handler);
    return () => window.removeEventListener('pv-comments-refresh', handler);
  }, [refresh]);

  // Broadcast the unread-thread count so the nav bar can show a dot on the
  // Comments tab even while this panel is hidden (it stays mounted, so this
  // recomputes as threads / identity change).
  useEffect(() => {
    const count = user ? threads.filter((t) => threadHasUnread(user, t)).length : 0;
    window.dispatchEvent(new CustomEvent('pv-comments-unread', { detail: { count } }));
  }, [threads, user]);

  // The subtree walk (querySelectorAll('*') + getAttributeNames) is the one
  // potentially heavy op for large selections, so only run it when its result is
  // actually needed: the panel is visible AND scope is "Selected". Otherwise
  // there is nothing to compute — visibleThreads ignores subtreeIds anyway.
  const subtreeIds = useMemo(
    () => (isActive && filterScope === 'selection' ? gatherSubtreeThreadIds(currentBaseTarget) : []),
    [isActive, filterScope, currentBaseTarget, threads],
  );

  // Thread ids whose anchored element is currently on screen (and not occluded)
  // on the active surface. Only computes while the "In view" scope is active.
  const viewportIds = useViewportCommentIds(isActive && filterScope === 'viewport', activeIframeTab, threads);

  // The list reflects current activity; navigation gets its own snapshot when
  // entering a thread and is only recaptured after returning to this list.
  const orderedThreads = useMemo(
    () => [...threads].sort((a, b) => lastActivity(b) - lastActivity(a)),
    [threads],
  );

  const activeProjectFilter = projects.length > 0 && (projectFilter === NO_PROJECT || projects.some(p => p.id === projectFilter))
    ? projectFilter : ALL_PROJECTS;
  const projectThreads = useMemo(() => activeProjectFilter === ALL_PROJECTS ? orderedThreads :
    orderedThreads.filter(t => (t.projectId ?? NO_PROJECT) === activeProjectFilter), [orderedThreads, activeProjectFilter]);

  const visibleThreads = useMemo(() => {
    const subtreeSet = new Set(subtreeIds);
    let base = projectThreads;
    if (filterScope === 'selection') {
      base = currentBaseTarget ? base.filter((t) => subtreeSet.has(t.id)) : base;
    } else if (filterScope === 'viewport') {
      base = base.filter((t) => viewportIds.has(t.id));
    }
    if (statusFilter === 'unread') base = base.filter((t) => threadHasUnread(user, t));
    else if (statusFilter === 'mine') base = base.filter((t) => threadMentionsMe(user, t));
    else if (statusFilter !== 'all') base = base.filter((t) => (t.status ?? 'none') === statusFilter);
    return base;
  }, [projectThreads, filterScope, currentBaseTarget, subtreeIds, viewportIds, statusFilter, user]);

  // Free-text search runs across every individual comment (not just threads),
  // newest first. A comment matches on its text, its author, or either side of any
  // wording suggestion it carries — so copy a writer proposed (or the original
  // string they proposed it against) is findable even when the comment has no text
  // of its own. Empty query ⇒ no results and we fall back to the thread list.
  const searchResults = useMemo<CommentSearchHit[]>(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const hits: CommentSearchHit[] = [];
    for (const thread of projectThreads) {
      for (const comment of thread.comments) {
        const suggestionHits = (comment.suggestions ?? []).filter((s) =>
          s.original.toLowerCase().includes(q) || s.suggested.toLowerCase().includes(q));
        if (
          comment.content.toLowerCase().includes(q) ||
          comment.author.name.toLowerCase().includes(q) ||
          suggestionHits.length > 0
        ) {
          hits.push({ thread, comment, suggestionHits });
        }
      }
    }
    return hits.sort((a, b) =>
      new Date(b.comment.createdAt).getTime() - new Date(a.comment.createdAt).getTime());
  }, [projectThreads, query]);

  const activeThread = activeThreadId ? threads.find((t) => t.id === activeThreadId) : undefined;

  // Only accepted snapshots reach this effect: a transient missing file must
  // not dismiss a thread or erase the reply being composed.
  useEffect(() => {
    const threadGone = !!activeThreadId && !activeThread;
    const editGone = !!editingId && !activeThread?.comments.some(c => c.id === editingId);
    if (!threadGone && !editGone) return;
    clearSuggestionPreviews(editingSuggestions, activeThreadId ?? undefined);
    setEditingId(null);
    setEditingText('');
    setEditingSuggestions([]);
    if (threadGone) {
      threadVisit.current++;
      clearSuggestionPreviews(replySuggestions, activeThreadId ?? undefined);
      replyAttachments.forEach(a => URL.revokeObjectURL(a.previewUrl));
      setReplyAttachments([]);
      setReplySuggestions([]);
      setReplyDraft('');
      setViewedUnread(new Set());
      setActiveThreadId(null);
      emitToast({ message: 'This comment thread was deleted', variant: 'info' });
    }
  }, [activeThreadId, activeThread, editingId, editingSuggestions, replySuggestions, replyAttachments]);

  // ── profile gate ───────────────────────────────────────────────────────────
  const withAuthor = useCallback((action: (author: CommentAuthor) => void) => {
    if (user) { action(user); return; }
    pendingActionRef.current = action;
    setProfileOpen(true);
  }, [user]);

  const handleProfileSave = (name: string, email: string) => {
    const saved = saveUser(name, email);
    setProfileOpen(false);
    const pending = pendingActionRef.current;
    pendingActionRef.current = null;
    if (pending) pending(saved);
  };

  const handleProfileCancel = () => {
    setProfileOpen(false);
    pendingActionRef.current = null;
  };

  // Release the object-URLs behind a set of staged attachments once they've been
  // uploaded (or discarded), so previews don't leak blobs as the user works.
  const revokeAttachments = (list: PendingAttachment[]) =>
    list.forEach((a) => URL.revokeObjectURL(a.previewUrl));

  // ── context capture ─────────────────────────────────────────────────────────
  const buildContext = useCallback((): CommentContext => {
    const file = activeData?.file;
    const ctx: CommentContext = { tab: activeIframeTab, file };
    const win = currentBaseTarget?.ownerDocument?.defaultView;
    if (activeIframeTab === 'app') {
      try {
        // Store only the part after the hostname (path + query + hash). The host
        // can differ between sessions/devices, but the relative target is stable
        // and is what we re-navigate the app iframe to when the comment is opened.
        const loc = win?.location;
        const rel = loc ? loc.pathname + loc.search + loc.hash : undefined;
        ctx.pathname = rel;
        ctx.url = rel;
      } catch { /* cross-origin guard */ }
    } else if (activeIframeTab === 'components') {
      const compEl = currentBaseTarget?.closest('[data-pv-component-id]') as HTMLElement | null;
      ctx.componentName = compEl?.getAttribute('data-pv-component-id') || activeData?.compName;
    } else if (activeIframeTab === 'sketchpad') {
      // Coordinates come from the element's absolute style; names are filled in
      // server-side from the sketchpad registry using the file path.
      const style = currentBaseTarget?.style;
      const left = style?.left ? parseFloat(style.left) : NaN;
      const top = style?.top ? parseFloat(style.top) : NaN;
      if (!isNaN(left) && !isNaN(top)) ctx.position = { x: left, y: top };
    }
    return ctx;
  }, [activeData, activeIframeTab, currentBaseTarget]);

  const getPinTarget = useCallback((context: CommentContext, threadId?: string): CommentPinTarget | null => {
    const win = currentBaseTarget?.ownerDocument.defaultView;
    if (context.tab !== 'app' || !isSafeAppPath(context.pathname) || !win || !currentBaseTarget) return null;
    // Validate the same source location the editor will pin. If its locator is
    // unavailable, the saved comment attribute provides an exact fallback after posting.
    const locator = activeSourceId && `[data-pv-loc-app-${activeSourceId}], [data-pv-loc-ui-${activeSourceId}]`;
    const selector = locator && currentBaseTarget.closest(locator) ? locator : threadId && commentIdSelector(threadId);
    return selector ? { path: context.pathname, selector, width: win.innerWidth, height: win.innerHeight, previewMode } : null;
  }, [currentBaseTarget, activeSourceId, previewMode]);

  // ── mutations ────────────────────────────────────────────────────────────────
  const doCreateThread = useCallback((text: string, author: CommentAuthor, pending: PendingAttachment[], suggestions: WordingSuggestion[], status: CommentStatus | null, project: CommentProjectChoice) => {
    if (!activeData?.file || !activeData?.nameEnd) {
      setError('Select an element on the canvas before adding a comment.');
      return;
    }
    const visit = threadVisit.current;
    const id = makeCommentId();
    const nowIso = new Date().toISOString();
    const comment: CommentItem = { id: `c-${makeCommentId()}`, author, content: text.trim(), createdAt: nowIso, seenBy: [author.name] };
    const changedSugg = changedSuggestions(suggestions);
    if (changedSugg.length) comment.suggestions = changedSugg;
    const context = buildContext();
    const thread: CommentThread = {
      id,
      // Untriaged unless the composer's picker set a status — the field is left
      // off the file entirely for "No status".
      ...(status ? { status } : {}),
      context,
      comments: [comment],
      createdAt: nowIso,
      anchorFile: activeData.file,
    };

    postingTarget.current = getPinTarget(context);
    const target = postingTarget.current ?? getPinTarget(context, id);
    const endWrite = beginWrite();
    setBusy(true);
    setError(null);
    runLockedMutation(async () => {
      // Snapshot only the source file (the attribute injection) — the thread
      // file is intentionally excluded so undoing a code change never deletes
      // a comment. Undo removes the attribute; the thread just goes orphaned.
      await takeSnapshot(activeData.file, activeSourceId || '', undefined, 'add comment');
      // Upload staged images now (on submit), folding their stored names onto the
      // comment before it's written to disk.
      if (pending.length) comment.attachments = await uploadPendingAttachments(pending);
      return createCommentThread({ file: activeData.file, nameEnd: activeData.nameEnd, thread, project });
    }).then(async saved => {
      if (!saved) return;
      if (saved.projectId) {
        const choice = { id: saved.projectId };
        rememberProject(choice);
        setLastProject(choice);
      }
      endWrite();
      await refresh();
      setComposerOpen(false);
      setDraft('');
      revokeAttachments(pending);
      setDraftAttachments([]);
      setDraftSuggestions([]);
      setDraftStatus(null);
      // The composer's previews were anchored to the selected element (there was
      // no thread yet). Re-anchor them to the thread that just landed so they
      // survive a refresh and stay in sync with the saved comment's block.
      const preview = getCopySuggestionPreview();
      preview.clearDrafts();
      for (const s of changedSugg) preview.set(s.original, s.suggested, { threadId: id, replaceAll: !!s.replaceAll });
      if (visit === threadVisit.current) {
        if (target) setSavedPin({ thread: saved, target });
        setHighlightId(id);
      }
      emitToast({ message: 'Comment added', variant: 'success' });
    }).catch((e) => setError(String(e))).finally(() => { endWrite(); setBusy(false); });
  }, [activeData, activeSourceId, buildContext, getPinTarget, runLockedMutation, refresh, beginWrite]);

  // Comment-file-only mutation helper (reply / edit / delete reply / status).
  // Intentionally NOT snapshotted — like read receipts (see setCommentSeen),
  // comment mutations are excluded from undo/redo so stepping through source
  // code history never rewrites or drops a reply, edit, or status change.
  const mutateThreadFile = useCallback(async (
    fn: () => Promise<CommentThread | void>,
    confirmedDeletions: readonly string[] = [],
  ) => {
    const endWrite = beginWrite();
    setBusy(true);
    setError(null);
    try {
      await fn();
      endWrite();
      await refresh(confirmedDeletions);
      return true;
    } catch (e) {
      setError(String(e));
      return false;
    } finally {
      endWrite();
      setBusy(false);
    }
  }, [refresh, beginWrite]);

  const picker: ProjectPickerProps = {
    projects, busy, value: lastProject,
    onChoose: choice => { setLastProject(choice); rememberProject(choice); },
    onRename: (id, name) => mutateThreadFile(() => renameCommentProject(id, name)),
  };

  const doReply = (thread: CommentThread, text: string, author: CommentAuthor, pending: PendingAttachment[], suggestions: WordingSuggestion[] = []) => {
    const visit = threadVisit.current;
    return mutateThreadFile(async () => {
      const attachments = pending.length ? await uploadPendingAttachments(pending) : undefined;
      const changedSugg = changedSuggestions(suggestions);
      return replyToThread(thread.id, {
        id: `c-${makeCommentId()}`, author, content: text.trim(), createdAt: new Date().toISOString(), seenBy: [author.name],
        ...(attachments ? { attachments } : {}),
        ...(changedSugg.length ? { suggestions: changedSugg } : {}),
      });
    }).then(saved => {
      if (!saved) return;
      revokeAttachments(pending);
      if (visit !== threadVisit.current) return;
      setReplyDraft(''); setReplyAttachments([]); setReplySuggestions([]);
    });
  };

  const handleStatus = (thread: CommentThread, status: CommentStatus | null) =>
    mutateThreadFile(() => updateThreadStatus(thread.id, status));

  const handleEditSave = (thread: CommentThread, commentId: string) => {
    const visit = threadVisit.current;
    return mutateThreadFile(() =>
      editComment(thread.id, commentId, editingText.trim(), changedSuggestions(editingSuggestions)))
      .then(saved => {
        if (!saved || visit !== threadVisit.current) return;
        setEditingId(null); setEditingText(''); setEditingSuggestions([]);
      });
  };

  // A deleted comment takes its live previews with it — otherwise a "Replace all"
  // suggestion would keep rewriting the canvas with no block left to switch it off.
  const dropPreviews = (threadId: string, suggestions: WordingSuggestion[] | undefined) => {
    const preview = getCopySuggestionPreview();
    for (const s of suggestions ?? []) preview.remove(s.original, { threadId });
  };

  const handleDeleteReply = (thread: CommentThread, commentId: string) =>
    mutateThreadFile(() => deleteComment(thread.id, commentId), [`${thread.id}/${commentId}`])
      .then(saved => { if (saved) dropPreviews(thread.id, thread.comments.find((c) => c.id === commentId)?.suggestions); });

  const handleDeleteThread = (thread: CommentThread) => {
    const visit = threadVisit.current;
    const endWrite = beginWrite();
    setBusy(true);
    setError(null);
    thread.comments.forEach((c) => dropPreviews(thread.id, c.suggestions));
    const anchor = thread.anchorFile || thread.context?.file;
    runLockedMutation(async () => {
      // Snapshot only the source file's attribute removal — the thread file
      // itself is intentionally excluded from undo (see mutateThreadFile above),
      // so deleting a thread can't be resurrected by undoing unrelated source edits.
      if (anchor) await takeSnapshot(anchor, activeSourceId || '', undefined, 'delete comment thread');
      await deleteThreadApi(thread.id);
    }).then(async () => {
      endWrite();
      await refresh([thread.id]);
      if (visit === threadVisit.current) setActiveThreadId(null);
    }).catch((e) => setError(String(e))).finally(() => { endWrite(); setBusy(false); });
  };

  // ── read receipts ──────────────────────────────────────────────────────────
  // Set/clear a read receipt locally (optimistic) and persist it. commentId=null
  // covers every comment in the thread. Read-state writes are deliberately not
  // snapshotted, so they never pollute undo. On failure we resync from disk.
  const persistSeen = useCallback((threadId: string, commentId: string | null, seen: boolean) => {
    if (!user) return;
    const name = user.name;
    const endWrite = beginWrite();
    setThreads((prev) => prev.map((t) => {
      if (t.id !== threadId) return t;
      return {
        ...t,
        comments: t.comments.map((c) => {
          if (commentId && c.id !== commentId) return c;
          const set = new Set(Array.isArray(c.seenBy) ? c.seenBy : [c.author.name]);
          if (seen) set.add(name); else set.delete(name);
          return { ...c, seenBy: Array.from(set) };
        }),
      };
    }));
    setCommentSeen(threadId, commentId, name, seen).catch(() => { endWrite(); return refresh(); }).finally(endWrite);
  }, [user, refresh, beginWrite]);

  // Toggle a single comment's read state from the thread view's hover control.
  const handleToggleRead = useCallback((commentId: string, makeRead: boolean) => {
    if (!activeThreadId) return;
    if (!user) { setProfileOpen(true); return; }
    persistSeen(activeThreadId, commentId, makeRead);
  }, [activeThreadId, user, persistSeen]);

  const handleMarkAllRead = useCallback(() => {
    withAuthor((author) => {
      const name = author.name;
      const endWrite = beginWrite();
      setThreads((prev) => prev.map((t) => ({
        ...t,
        comments: t.comments.map((c) => {
          const set = new Set(Array.isArray(c.seenBy) ? c.seenBy : [c.author.name]); set.add(name);
          return { ...c, seenBy: Array.from(set) };
        }),
      })));
      setViewedUnread(new Set());
      markAllCommentsRead(name).catch(() => { endWrite(); return refresh(); }).finally(endWrite);
      emitToast({ message: 'All comments marked as read', variant: 'success' });
    });
  }, [withAuthor, refresh, beginWrite]);

  // ── navigation ───────────────────────────────────────────────────────────────
  const discardThreadDrafts = () => {
    setEditingId(null);
    setEditingText('');
    setReplyDraft('');
    revokeAttachments(replyAttachments);
    setReplyAttachments([]);
    // Abandoned drafts are a cancel — their canvas previews go with them. They
    // are anchored to the thread we're LEAVING, not the one we're opening.
    clearSuggestionPreviews(replySuggestions, activeThreadId ?? undefined);
    setReplySuggestions([]);
    clearSuggestionPreviews(editingSuggestions, activeThreadId ?? undefined);
    setEditingSuggestions([]);
  };

  // `navigate: false` when the thread's element is already on the canvas (a
  // canvas badge click) — restoring its saved context would only reload it.
  const openThread = (thread: CommentThread, navigate = true) => {
    threadVisit.current++;
    dismissPin();
    setComposerOpen(false);
    if (activeThreadId === null) setNavigationIds(listNavThreads.map(t => t.id));
    // Capture what's unread now (before we mark it read) for the dots + scroll.
    const unread = thread.comments.filter((c) => !commentSeenByMe(user, c)).map((c) => c.id);
    setViewedUnread(new Set(unread));
    setHighlightId(thread.id);
    discardThreadDrafts();
    setActiveThreadId(thread.id);
    if (navigate) navigateToThread(thread);
    if (unread.length && user) persistSeen(thread.id, null, true);
  };

  // Canvas badges: while this panel is visible, the canvas draws one badge per
  // thread pinned to the selected element (see bridge.ts); clicking one opens
  // that thread. Sent to whichever iframe holds the selection (app or
  // components); the previous one is cleared when that changes.
  const badgeIds = useMemo(
    () => (isActive
      ? threads.slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((t) => t.id)
      : []),
    [isActive, threads],
  );
  const badgeWinRef = useRef<Window | null>(null);
  useEffect(() => {
    const win = currentBaseTarget?.ownerDocument?.defaultView ?? null;
    const prev = badgeWinRef.current;
    if (prev && prev !== win) prev.postMessage({ type: 'PV_SET_CANVAS_BADGES', kind: 'comment', ids: [], activeId: null }, '*');
    badgeWinRef.current = win;
    // Re-sent on selection changes too: a reloaded iframe starts with no ids.
    win?.postMessage({ type: 'PV_SET_CANVAS_BADGES', kind: 'comment', ids: badgeIds, activeId: activeThreadId }, '*');
  }, [badgeIds, activeThreadId, currentBaseTarget]);
  const openThreadRef = useRef(openThread);
  openThreadRef.current = openThread;
  const revealLinkedThread = (thread: CommentThread) => {
    onOpen?.();
    const hasNewDraft = composerOpen && (draft || draftAttachments.length || draftSuggestions.length || draftStatus);
    const hasThreadDraft = editingId || replyDraft || replyAttachments.length || replySuggestions.length;
    if (thread.id !== activeThreadId && (hasNewDraft || hasThreadDraft)) {
      emitToast({ message: 'Finish your comment draft, then open the link again.', variant: 'info' });
      return;
    }
    if (thread.id === activeThreadId) navigateToThread(thread);
    else openThread(thread);
  };
  const revealLinkRef = useRef(revealLinkedThread);
  revealLinkRef.current = revealLinkedThread;
  useEffect(() => {
    const unsubscribe = subscribeToDesktopLink('onCommentLink', async ({ threadId }, isCurrent) => {
      try {
        const thread = await loadLinkedThread(threadId, isCurrent);
        if (!isCurrent()) return;
        if (thread) revealLinkRef.current(thread);
        else emitToast({ message: 'This comment thread was not found in the current project.', variant: 'error' });
      } catch {
        if (isCurrent()) emitToast({ message: 'Could not load this comment thread. Please try again.', variant: 'error' });
      }
    });
    return unsubscribe;
  }, [loadLinkedThread]);

  useEffect(() => {
    if (!isActive) return;
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type !== 'PV_CANVAS_BADGE_CLICK' || e.data.kind !== 'comment') return;
      if (e.data.id === activeThreadId) return;
      const thread = threads.find((t) => t.id === e.data.id);
      if (thread) openThreadRef.current(thread, false);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [isActive, threads, activeThreadId]);

  // Candidates for the next browsing session: the displayed list or search
  // hits, deduplicated because several messages can match in one thread.
  const listNavThreads = useMemo(() => {
    if (!query.trim()) return visibleThreads;
    const seen = new Set<string>();
    const out: CommentThread[] = [];
    for (const hit of searchResults) {
      if (seen.has(hit.thread.id)) continue;
      seen.add(hit.thread.id);
      out.push(hit.thread);
    }
    return out;
  }, [query, searchResults, visibleThreads]);

  // Freeze only ids/order, not thread contents. Deleted threads are skipped;
  // newly added threads wait until the user returns to the list and opens one.
  const navThreads = useMemo(() => {
    const current = new Map(threads.map(t => [t.id, t]));
    return navigationIds.flatMap(id => {
      const thread = current.get(id);
      return thread ? [thread] : [];
    });
  }, [navigationIds, threads]);

  // A canvas badge can open a thread outside the captured list. In that case
  // both chevrons stay disabled until the user opens a thread from the list.
  const navIndex = activeThreadId ? navThreads.findIndex((t) => t.id === activeThreadId) : -1;
  const stepThread = (delta: number) => {
    const next = navIndex >= 0 ? navThreads[navIndex + delta] : undefined;
    if (next) openThread(next);
  };

  const handleAddCommentClick = () => {
    // An element can carry several threads — always start a fresh comment; the
    // backend injects another valueless data-pv-comment-{id} attribute for it.
    setComposerOpen(true);
    setError(null);
  };

  const cancelComposer = () => {
    if (busy) return;
    setComposerOpen(false);
    setError(null);
    setDraft('');
    revokeAttachments(draftAttachments);
    setDraftAttachments([]);
    clearSuggestionPreviews(draftSuggestions);
    setDraftSuggestions([]);
    setDraftStatus(null);
  };

  const submitComposer = () => {
    const text = draft.trim();
    if (!text && draftAttachments.length === 0 && changedSuggestions(draftSuggestions).length === 0) return;
    withAuthor((author) => doCreateThread(text, author, draftAttachments, draftSuggestions, draftStatus, lastProject));
  };

  const canComment = !!activeData?.file && !!activeData?.nameEnd;
  const hasUnread = useMemo(
    () => !!user && threads.some((t) => threadHasUnread(user, t)),
    [user, threads],
  );

  // Every saved wording suggestion across all threads, for the header menu's
  // enable/disable-all-previews actions. Each stays anchored to its own thread,
  // so two comments proposing different copy for the same string coexist —
  // only a "Replace all" pair can collide, and there the later-set one shows.
  const allSuggestions = useMemo(() => savedSuggestionRefs(threads), [threads]);
  const handlePreviewAll = useCallback((enable: boolean) => {
    const preview = getCopySuggestionPreview();
    for (const s of allSuggestions) {
      if (enable) preview.set(s.original, s.suggested, { threadId: s.threadId, replaceAll: !!s.replaceAll });
      else preview.remove(s.original, { threadId: s.threadId });
    }
  }, [allSuggestions]);

  const draftPin = isActive && composerOpen && !activeThread
    ? (busy ? postingTarget.current : getPinTarget(buildContext())) : null;
  const pin = savedPin?.target ?? draftPin;

  // ── render ───────────────────────────────────────────────────────────────────
  return (
    <div data-testid="comments-panel" style={{ display: 'flex', flexDirection: 'column', height: '100%', width: '100%', backgroundColor: theme.bg_strong, fontFamily: theme.font_ui }}>
      <style>{`
        .pv-comment-text-field:focus,
        .pv-comment-composer:has(> textarea:focus) {
          border-color: ${theme.border_accent} !important;
          outline: none;
        }
      `}</style>
      {/* In a thread the panel header is the thread's own header (with its
          "Back to all threads" link); the top bar only shows on the list. */}
      {!activeThread && !composerOpen && !savedPin && (
        <Header
          user={user}
          onEditProfile={() => setProfileOpen(true)}
          hasUnread={hasUnread}
          onMarkAllRead={handleMarkAllRead}
          hasSuggestions={allSuggestions.length > 0}
          onPreviewAll={handlePreviewAll}
          onRefresh={() => { void refresh(); }}
        />
      )}

      {error && (
        <div style={{ padding: '8px 16px', fontSize: 12, color: theme.destructive_default, background: theme.destructive_low }}>
          {error}
        </div>
      )}

      {pin && isActive && (
        <CommentPinCheck key={JSON.stringify(pin)} target={pin} thread={savedPin?.thread} onDone={dismissPin} />
      )}

      {activeThread ? (
        <ThreadView
          thread={activeThread}
          picker={{ ...picker, value: activeThread.projectId ? { id: activeThread.projectId } : null,
            onChoose: choice => { void mutateThreadFile(() => moveThreadToProject(activeThread.id, choice)); } }}
          user={user}
          busy={busy}
          viewedUnread={viewedUnread}
          onToggleRead={handleToggleRead}
          replyDraft={replyDraft}
          setReplyDraft={setReplyDraft}
          replyAttachments={replyAttachments}
          setReplyAttachments={setReplyAttachments}
          replySuggestions={replySuggestions}
          setReplySuggestions={setReplySuggestions}
          editingId={editingId}
          editingText={editingText}
          setEditingId={setEditingId}
          setEditingText={setEditingText}
          editingSuggestions={editingSuggestions}
          setEditingSuggestions={setEditingSuggestions}
          onReply={(text, atts, sugg) => withAuthor((author) => doReply(activeThread, text, author, atts, sugg))}
          onStatus={(s) => handleStatus(activeThread, s)}
          onEditSave={(cid) => handleEditSave(activeThread, cid)}
          onDeleteReply={(cid) => handleDeleteReply(activeThread, cid)}
          onDeleteThread={() => handleDeleteThread(activeThread)}
          onLocate={() => navigateToThread(activeThread)}
          onBack={() => { threadVisit.current++; discardThreadDrafts(); setActiveThreadId(null); }}
          onPrev={navIndex > 0 ? () => stepThread(-1) : undefined}
          onNext={navIndex >= 0 && navIndex < navThreads.length - 1 ? () => stepThread(1) : undefined}
          navPosition={navIndex >= 0 ? { index: navIndex, total: navThreads.length } : undefined}
        />
      ) : savedPin ? null : composerOpen ? (
        <div style={{ overflowY: 'auto', padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          <BackToThreads onClick={cancelComposer} disabled={busy} />
          <div style={{ borderTop: `1px solid ${theme.border_default}` }} />
          <Composer title="New comment thread" value={draft} onChange={setDraft}
            attachments={draftAttachments} onAttachmentsChange={setDraftAttachments}
            suggestions={draftSuggestions} onSuggestionsChange={setDraftSuggestions}
            status={draftStatus} onStatusChange={setDraftStatus}
            projectField={<ProjectField {...picker} />}
            onSubmit={submitComposer} onCancel={cancelComposer} busy={busy}
            placeholder="Write a comment for the selected element…" submitLabel="Comment" />
        </div>
      ) : (
        <ListView
          user={user}
          projects={projects}
          projectFilter={activeProjectFilter}
          setProjectFilter={setProjectFilter}
          threads={visibleThreads}
          canComment={canComment}
          hasSelection={!!currentBaseTarget}
          query={query}
          setQuery={setQuery}
          searchResults={searchResults}
          filterScope={filterScope}
          setFilterScope={setFilterScope}
          statusFilter={statusFilter}
          setStatusFilter={setStatusFilter}
          highlightId={highlightId}
          initialScrollTop={listScrollTop.current}
          onScrollChange={(v) => { listScrollTop.current = v; }}
          onAddClick={handleAddCommentClick}
          onOpenThread={openThread}
        />
      )}

      <UserProfileDialog
        isOpen={profileOpen}
        currentUser={user}
        onSave={handleProfileSave}
        onCancel={handleProfileCancel}
      />
    </div>
  );
};

// ── header ─────────────────────────────────────────────────────────────────────
const Header: React.FC<{
  user: CommentAuthor | null;
  onEditProfile: () => void;
  hasUnread: boolean;
  onMarkAllRead: () => void;
  hasSuggestions: boolean;
  onPreviewAll: (enable: boolean) => void;
  onRefresh: () => void;
}> = ({ user, onEditProfile, hasUnread, onMarkAllRead, hasSuggestions, onPreviewAll, onRefresh }) => (
  <div style={{
    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    padding: '12px 16px', borderBottom: `1px solid ${theme.border_default}`, flexShrink: 0,
  }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <span style={{ fontSize: 14, fontWeight: 600, color: theme.text_default }}>
        Comments & Notes
      </span>
    </div>
    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
      <ThreadsMenu hasUnread={hasUnread} onMarkAllRead={onMarkAllRead} hasSuggestions={hasSuggestions} onPreviewAll={onPreviewAll} onRefresh={onRefresh} />
      {user ? (
        <button onClick={onEditProfile} data-tooltip={`${user.name} — edit profile`} style={{ background: 'transparent', border: 'none', padding: 0, cursor: 'pointer' }}>
          <CommentAvatar name={user.name} email={user.email} size={24} mine />
        </button>
      ) : (
        <button onClick={onEditProfile} style={{ background: 'transparent', border: 'none', color: theme.accent_default, fontSize: 12, cursor: 'pointer', fontFamily: theme.font_ui }}>
          Set profile
        </button>
      )}
    </div>
  </div>
);

// One row in the header's kebab menu; disabled rows keep the layout but drop
// the hover affordance.
const ThreadsMenuItem: React.FC<{
  icon: React.ReactNode;
  label: string;
  enabled: boolean;
  onClick: () => void;
}> = ({ icon, label, enabled, onClick }) => (
  <button
    onClick={onClick}
    disabled={!enabled}
    style={{
      display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: '7px 8px', borderRadius: 5,
      border: 'none', background: 'transparent', textAlign: 'left',
      color: enabled ? theme.text_default : theme.text_tertiary,
      fontSize: 12, fontWeight: 500, cursor: enabled ? 'pointer' : 'not-allowed', fontFamily: theme.font_ui,
    }}
    onMouseEnter={(e) => { if (enabled) e.currentTarget.style.background = theme.bg_low; }}
    onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
  >
    {icon}
    {label}
  </button>
);

// "More" (kebab) menu sitting before the avatar on the threads list. Portaled so
// the inspector's overflow:hidden doesn't clip it. Holds "Mark all as read"
// (disabled when there's nothing unread) and the enable/disable-all wording
// suggestion preview actions (disabled when no thread carries a suggestion),
// plus a manual refresh of the comments on disk.
const ThreadsMenu: React.FC<{
  hasUnread: boolean;
  onMarkAllRead: () => void;
  hasSuggestions: boolean;
  onPreviewAll: (enable: boolean) => void;
  onRefresh: () => void;
}> = ({ hasUnread, onMarkAllRead, hasSuggestions, onPreviewAll, onRefresh }) => {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  const toggle = () => {
    const r = btnRef.current?.getBoundingClientRect();
    if (r) setPos({ top: r.bottom + 6, right: window.innerWidth - r.right });
    setOpen((v) => !v);
  };

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [open]);

  return (
    <>
      <button
        ref={btnRef}
        onClick={toggle}
        data-tooltip="More"
        style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center', width: 26, height: 26,
          borderRadius: 6, border: 'none', cursor: 'pointer',
          background: open ? theme.bg_tertiary : 'transparent', color: theme.text_secondary,
        }}
        onMouseEnter={(e) => { if (!open) e.currentTarget.style.background = theme.bg_low; }}
        onMouseLeave={(e) => { if (!open) e.currentTarget.style.background = 'transparent'; }}
      >
        <MoreHorizontal size={16} />
      </button>
      {open && pos && createPortal(
        <>
          <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 2147483646 }} />
          <div style={{
            position: 'fixed', top: pos.top, right: pos.right, zIndex: 2147483647, minWidth: 180,
            background: theme.bg_secondary, border: `1px solid ${theme.border_default}`, borderRadius: 8,
            boxShadow: '0 8px 24px rgba(0,0,0,0.28)', padding: 4, fontFamily: theme.font_ui,
          }}>
            <ThreadsMenuItem
              icon={<CheckCheck size={14} />}
              label="Mark all as read"
              enabled={hasUnread}
              onClick={() => { setOpen(false); if (hasUnread) onMarkAllRead(); }}
            />
            <ThreadsMenuItem
              icon={<Eye size={14} />}
              label="Enable preview for all wording suggestions"
              enabled={hasSuggestions}
              onClick={() => { setOpen(false); if (hasSuggestions) onPreviewAll(true); }}
            />
            <ThreadsMenuItem
              icon={<EyeOff size={14} />}
              label="Disable preview of all wording suggestions"
              enabled={hasSuggestions}
              onClick={() => { setOpen(false); if (hasSuggestions) onPreviewAll(false); }}
            />
            <ThreadsMenuItem
              icon={<RefreshCw size={14} />}
              label="Refresh comments"
              enabled
              onClick={() => { setOpen(false); onRefresh(); }}
            />
          </div>
        </>,
        document.body,
      )}
    </>
  );
};

// ── list view ──────────────────────────────────────────────────────────────────
const ListView: React.FC<{
  projects: ProjectPickerProps['projects'];
  projectFilter: string;
  setProjectFilter: (id: string) => void;
  user: CommentAuthor | null;
  threads: CommentThread[];
  canComment: boolean;
  hasSelection: boolean;
  query: string;
  setQuery: (s: string) => void;
  searchResults: CommentSearchHit[];
  filterScope: FilterScope;
  setFilterScope: (v: FilterScope) => void;
  statusFilter: StatusFilter;
  setStatusFilter: (s: StatusFilter) => void;
  highlightId: string | null;
  initialScrollTop: number;
  onScrollChange: (top: number) => void;
  onAddClick: () => void;
  onOpenThread: (t: CommentThread) => void;
}> = (p) => {
  const searching = p.query.trim().length > 0;
  // Restore the threads-list scroll position when coming back from a thread.
  const listRef = useRef<HTMLDivElement>(null);
  const { onScrollChange } = p;
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = p.initialScrollTop;
    // Run once on mount — restoring later would fight the user's scrolling.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <>
      <div style={{ padding: '12px 16px', borderBottom: `1px solid ${theme.border_default}`, flexShrink: 0 }}>
        <button
          onClick={p.onAddClick}
          disabled={!p.canComment}
          data-tooltip={p.canComment ? undefined : 'Select an element on the canvas first'}
          {...primarySolidHover(p.canComment)}
          style={{
            display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
            width: '100%', padding: '9px 12px', borderRadius: 6, border: 'none',
            background: p.canComment ? theme.primary_solid : theme.bg_tertiary,
            color: p.canComment ? '#fff' : theme.text_tertiary,
            fontSize: 13, fontWeight: 600, cursor: p.canComment ? 'pointer' : 'not-allowed',
            fontFamily: theme.font_ui,
          }}
        >
          <MessageSquarePlus size={15} />
          Add comment
        </button>
      </div>

      {/* Search spans all statuses and scopes within the selected project. */}
      <div style={{ padding: '10px 16px', borderBottom: `1px solid ${theme.border_default}`, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <SearchField label="Search all comments" value={p.query} onChange={p.setQuery} />
        {(!searching || p.projects.length > 0) && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {!searching && <>
              <FilterChip value={p.filterScope} defaultValue="all" options={SCOPE_OPTIONS} onChange={p.setFilterScope} menuWidth={240} testId="comments-filter-scope" />
              <FilterChip value={p.statusFilter} defaultValue="all" options={STATUS_OPTIONS} onChange={p.setStatusFilter} testId="comments-filter-status" />
            </>}
            {p.projects.length > 0 &&
              <FilterChip value={p.projectFilter} defaultValue={ALL_PROJECTS} onChange={p.setProjectFilter} testId="comments-filter-project" searchLabel="Search projects"
                options={[
                  { value: ALL_PROJECTS, label: 'All projects', icon: <Folders size={14} /> },
                  ...p.projects.map(project => ({ value: project.id, label: project.name, icon: <Folder size={14} /> })),
                  { value: NO_PROJECT, label: 'No project', icon: <Minus size={14} />, separator: true },
                ]} />}
          </div>
        )}
      </div>

      <div
        ref={listRef}
        onScroll={(e) => onScrollChange(e.currentTarget.scrollTop)}
        style={{ flex: 1, overflowY: 'auto', padding: '8px 0' }}
      >
        {searching ? (
          p.searchResults.length === 0 ? (
            <EmptyState text={`No comments match “${p.query.trim()}”.`} />
          ) : (
            p.searchResults.map((hit) => (
              <SearchResultItem
                key={`${hit.thread.id}-${hit.comment.id}`}
                hit={hit}
                user={p.user}
                query={p.query.trim()}
                onClick={() => p.onOpenThread(hit.thread)}
              />
            ))
          )
        ) : p.threads.length === 0 ? (
          <EmptyState text={
            p.statusFilter !== 'all' || p.projectFilter !== ALL_PROJECTS
              ? 'No comments match the active filters.'
              : p.filterScope === 'selection'
                ? (p.hasSelection ? 'No comments on this element yet.' : 'Select an element to see its comments, or switch to All comments.')
                : p.filterScope === 'viewport'
                  ? 'No comments are visible in the current view. Scroll the canvas or switch to All comments.'
                  : 'No comments yet. Select an element and add the first one.'
          } />
        ) : (
          p.threads.map((t) => (
            <ThreadListItem
              key={t.id}
              thread={t}
              user={p.user}
              highlighted={t.id === p.highlightId}
              onClick={() => p.onOpenThread(t)}
            />
          ))
        )}
      </div>
    </>
  );
};

const EmptyState: React.FC<{ text: string }> = ({ text }) => (
  <div style={{ padding: '40px 24px', textAlign: 'center', color: theme.text_tertiary, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
    <MessageSquare size={40} strokeWidth={1.5} style={{ opacity: 0.5 }} />
    <span style={{ fontSize: 13 }}>{text}</span>
  </div>
);

const SearchResultItem: React.FC<{
  hit: CommentSearchHit;
  user: CommentAuthor | null;
  query: string;
  onClick: () => void;
}> = ({ hit, user, query, onClick }) => {
  const { thread, comment, suggestionHits } = hit;
  const dimmed = thread.status === 'closed';
  return (
    <button
      onClick={onClick}
      style={{
        display: 'flex', flexDirection: 'column', gap: 6, width: '100%', textAlign: 'left',
        padding: '10px 16px', background: 'transparent', border: 'none', borderBottom: `1px solid ${theme.border_default}`,
        cursor: 'pointer', fontFamily: theme.font_ui, opacity: dimmed ? 0.55 : 1,
      }}
      onMouseEnter={(e) => (e.currentTarget.style.background = theme.bg_low)}
      onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <CommentAvatar name={comment.author.name} email={comment.author.email} size={22} mine={authorIsMe(user, comment.author)} />
        <span style={{ fontSize: 12, fontWeight: 600, color: theme.text_default, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {comment.author.name}
        </span>
        <StatusBadge status={thread.status} />
      </div>
      {(comment.content || suggestionHits.length === 0) && (
        <span style={{ fontSize: 12, color: theme.text_default, lineHeight: 1.4, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
          {comment.content ? <Highlight text={comment.content} query={query} /> : <CommentFallbackSummary comment={comment} />}
        </span>
      )}
      {/* Only the suggestions the query actually hit — a comment can carry many,
          and the row is a search result, not the thread. */}
      {suggestionHits.map((s, idx) => (
        <div key={idx} style={{
          display: 'flex', flexDirection: 'column', gap: 1, fontSize: 11, lineHeight: 1.4, wordBreak: 'break-word', whiteSpace: 'pre-wrap',
          paddingLeft: 7, borderLeft: `2px solid ${theme.border_default}`,
        }}>
          <span style={{ color: theme.text_tertiary, textDecoration: 'line-through' }}>
            <Highlight text={s.original} query={query} />
          </span>
          <span style={{ color: theme.text_secondary }}>
            <Highlight text={s.suggested} query={query} />
          </span>
        </div>
      ))}
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 10, color: theme.text_tertiary }}>
        <span>{contextSummary(thread.context)}</span>
        <span>·</span>
        <span>{relativeTime(comment.createdAt)}</span>
      </div>
    </button>
  );
};

// Highlights the matched substring within a comment snippet.
const Highlight: React.FC<{ text: string; query: string }> = ({ text, query }) => {
  const i = text.toLowerCase().indexOf(query.toLowerCase());
  if (i < 0 || !query) return <>{text}</>;
  return (
    <>
      {text.slice(0, i)}
      <span style={{ background: `${theme.warning_primary}44`, color: theme.text_default, borderRadius: 2 }}>
        {text.slice(i, i + query.length)}
      </span>
      {text.slice(i + query.length)}
    </>
  );
};

// One-line stand-in for a comment with no text: summarise its wording suggestion
// (or image attachments) so a suggestion-only comment never renders a blank row.
const CommentFallbackSummary: React.FC<{ comment: CommentItem | undefined }> = ({ comment }) => {
  const sugg = comment?.suggestions?.[0];
  if (sugg) {
    const more = (comment!.suggestions!.length - 1) || 0;
    return (
      <span style={{ color: theme.text_secondary, fontStyle: 'italic' }}>
        Suggested wording: “{sugg.suggested}”{more > 0 ? ` (+${more} more)` : ''}
      </span>
    );
  }
  const images = comment?.attachments?.length ?? 0;
  if (images > 0) {
    return (
      <span style={{ color: theme.text_secondary, fontStyle: 'italic' }}>
        {images === 1 ? 'Image attachment' : `${images} image attachments`}
      </span>
    );
  }
  return null;
};

const ThreadListItem: React.FC<{ thread: CommentThread; user: CommentAuthor | null; highlighted?: boolean; onClick: () => void }> = ({ thread, user, highlighted, onClick }) => {
  // Surface the most recent message so the list reflects fresh activity.
  const latest = latestComment(thread);
  const replies = thread.comments.length - 1;
  const dimmed = thread.status === 'closed';
  const unread = threadHasUnread(user, thread);
  // The just-viewed / just-added thread keeps a faint blue wash so the reader can
  // see where they left off; hover still lifts it to the standard row highlight.
  const baseBg = highlighted ? `${theme.accent_default}14` : 'transparent';
  return (
    <button
      onClick={onClick}
      style={{
        display: 'flex', gap: 8, width: '100%', textAlign: 'left',
        padding: '10px 16px', background: baseBg, border: 'none', borderBottom: `1px solid ${theme.border_default}`,
        cursor: 'pointer', fontFamily: theme.font_ui, opacity: dimmed ? 0.55 : 1,
      }}
      onMouseEnter={(e) => (e.currentTarget.style.background = theme.bg_low)}
      onMouseLeave={(e) => (e.currentTarget.style.background = baseBg)}
    >
      {latest && <CommentAvatar name={latest.author.name} email={latest.author.email} size={22} mine={authorIsMe(user, latest.author)} />}
      {/* Content column is indented past the avatar, mirroring the thread view. */}
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ fontSize: 12, fontWeight: unread ? 700 : 600, color: theme.text_default, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {latest?.author.name || 'Unknown'}
          </span>
          <span style={{ fontSize: 10, color: theme.text_tertiary, flexShrink: 0 }}>{latest ? relativeTime(latest.createdAt) : ''}</span>
          <div style={{ flex: 1 }} />
          <StatusBadge status={thread.status} />
          {/* Unread dot, top-right after the status badge. */}
          {unread && <span style={{ width: 6, height: 6, borderRadius: '50%', background: theme.accent_default, flexShrink: 0 }} />}
        </div>
        <span style={{ fontSize: 12, color: theme.text_default, lineHeight: 1.4, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
          {latest?.content || <CommentFallbackSummary comment={latest} />}
        </span>
        {replies > 0 && (
          <span style={{ fontSize: 10, color: theme.text_tertiary }}>{replies} {replies === 1 ? 'reply' : 'replies'}</span>
        )}
      </div>
    </button>
  );
};

const BackToThreads: React.FC<{ onClick: () => void; disabled?: boolean }> = ({ onClick, disabled }) => (
  <button
    onClick={onClick}
    disabled={disabled}
    style={{
      display: 'inline-flex', alignItems: 'center', gap: 5, alignSelf: 'flex-start',
      padding: '3px 6px', marginLeft: -6, borderRadius: 5, border: 'none', background: 'transparent',
      color: theme.text_tertiary, fontSize: 11, fontWeight: 600, cursor: 'pointer', fontFamily: theme.font_ui,
    }}
    onMouseEnter={(e) => { e.currentTarget.style.background = theme.bg_low; e.currentTarget.style.color = theme.text_secondary; }}
    onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = theme.text_tertiary; }}
  >
    <ArrowLeft size={13} />
    Back to all threads
  </button>
);

// ── thread detail ───────────────────────────────────────────────────────────────
const ThreadView: React.FC<{
  picker: ProjectPickerProps;
  thread: CommentThread;
  user: CommentAuthor | null;
  busy: boolean;
  viewedUnread: Set<string>;
  onToggleRead: (commentId: string, makeRead: boolean) => void;
  replyDraft: string;
  setReplyDraft: (s: string) => void;
  replyAttachments: PendingAttachment[];
  setReplyAttachments: (a: PendingAttachment[]) => void;
  replySuggestions: WordingSuggestion[];
  setReplySuggestions: (s: WordingSuggestion[]) => void;
  editingId: string | null;
  editingText: string;
  setEditingId: (id: string | null) => void;
  setEditingText: (s: string) => void;
  editingSuggestions: WordingSuggestion[];
  setEditingSuggestions: (s: WordingSuggestion[]) => void;
  onReply: (text: string, attachments: PendingAttachment[], suggestions: WordingSuggestion[]) => void;
  onStatus: (s: CommentStatus | null) => void;
  onEditSave: (commentId: string) => void;
  onDeleteReply: (commentId: string) => void;
  onDeleteThread: () => void;
  onLocate: () => void;
  onBack: () => void;
  /** Undefined when there is no earlier / later thread to step to. */
  onPrev?: () => void;
  onNext?: () => void;
  /** Where this thread sits in the list being stepped through (0-based). */
  navPosition?: { index: number; total: number };
}> = (p) => {
  const { thread } = p;
  const name = projectName(p.picker.value, p.picker.projects);
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastThreadId = useRef<string | null>(null);
  const lastLen = useRef(0);

  // On open: jump to the OLDEST unread message (so the reader starts where they
  // left off); if everything is read, fall back to the newest like before.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || lastThreadId.current === thread.id) return;
    lastThreadId.current = thread.id;
    lastLen.current = thread.comments.length;
    const firstUnread = thread.comments.find((c) => p.viewedUnread.has(c.id));
    const node = firstUnread && el.querySelector<HTMLElement>(`[data-pv-comment-row="${firstUnread.id}"]`);
    if (node) {
      el.scrollTop = node.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 8;
    } else {
      el.scrollTop = el.scrollHeight;
    }
    // viewedUnread is captured at open alongside thread.id; re-running on its
    // later changes (toggles) would yank the scroll, so key only on thread.id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thread.id]);

  // A newly added message (reply) always scrolls to the bottom.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (thread.comments.length > lastLen.current) {
      lastLen.current = thread.comments.length;
      el.scrollTop = el.scrollHeight;
    }
  }, [thread.comments.length]);
  return (
    <>
      <div style={{ padding: '12px 16px', borderBottom: `1px solid ${theme.border_default}`, display: 'flex', flexDirection: 'column', gap: 10, flexShrink: 0 }}>
        <BackToThreads onClick={p.onBack} />
        <div style={{ height: 1, background: theme.border_default }} />
        <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          <span style={{ fontSize: 14, fontWeight: 700, color: theme.text_default }}>
            Thread
          </span>
          <span title={name} style={{ flex: 1, minWidth: 0, margin: '0 6px', fontSize: 11, color: theme.text_secondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span>
          <StepThreadButton
            direction="prev"
            onClick={p.onPrev}
            position={p.navPosition}
          />
          <StepThreadButton
            direction="next"
            onClick={p.onNext}
            position={p.navPosition}
          />
          <ThreadActions key={thread.id} id={thread.id} picker={p.picker} onLocate={p.onLocate} onDelete={p.onDeleteThread} />
        </div>
        <StatusDropdown status={thread.status} busy={p.busy} onChange={p.onStatus} />
      </div>

      <div ref={scrollRef} style={{ flex: 1, overflowY: 'auto', padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 14 }}>
        {thread.comments.map((c, idx) => (
          <CommentRow
            key={c.id}
            comment={c}
            threadId={thread.id}
            index={idx}
            user={p.user}
            busy={p.busy}
            unread={!commentSeenByMe(p.user, c)}
            isEditing={p.editingId === c.id}
            editingText={p.editingText}
            editingSuggestions={p.editingSuggestions}
            onEditSuggestionsChange={p.setEditingSuggestions}
            onStartEdit={() => { p.setEditingId(c.id); p.setEditingText(c.content); p.setEditingSuggestions(c.suggestions ?? []); }}
            onEditChange={p.setEditingText}
            onEditSave={() => p.onEditSave(c.id)}
            onEditCancel={() => { p.setEditingId(null); p.setEditingText(''); clearSuggestionPreviews(p.editingSuggestions, thread.id); p.setEditingSuggestions([]); }}
            onDelete={() => p.onDeleteReply(c.id)}
            onToggleRead={(makeRead) => p.onToggleRead(c.id, makeRead)}
          />
        ))}
      </div>

      <SeenSummary thread={thread} />

      <div style={{ padding: '12px 16px', borderTop: `1px solid ${theme.border_default}`, flexShrink: 0 }}>
        <Composer
          value={p.replyDraft}
          onChange={p.setReplyDraft}
          attachments={p.replyAttachments}
          onAttachmentsChange={p.setReplyAttachments}
          suggestions={p.replySuggestions}
          onSuggestionsChange={p.setReplySuggestions}
          suggestionThreadId={thread.id}
          onSubmit={() => {
            if (p.replyDraft.trim() || p.replyAttachments.length || changedSuggestions(p.replySuggestions).length) {
              p.onReply(p.replyDraft, p.replyAttachments, p.replySuggestions);
            }
          }}
          busy={p.busy}
          placeholder="Reply…"
          submitLabel="Reply"
          submitIcon={<CornerDownRight size={13} />}
        />
      </div>
    </>
  );
};

// Footer strip summarising read receipts for the whole thread. "Seen by N people"
// when everyone who's looked has read every message; otherwise it calls out how
// many people are still behind. Names live in the hover tooltip.
const SeenSummary: React.FC<{ thread: CommentThread }> = ({ thread }) => {
  // Effective seers: an untracked comment counts as seen by its own author, the
  // same fallback commentSeenByMe uses, so authors always count for their messages.
  const seers = (c: CommentItem): string[] =>
    Array.isArray(c.seenBy) ? c.seenBy : (c.author?.name ? [c.author.name] : []);
  const everyone = new Set<string>();
  thread.comments.forEach((c) => seers(c).forEach((n) => everyone.add(n)));
  const all = Array.from(everyone);
  const seenAll = all.filter((name) => thread.comments.every((c) => seers(c).includes(name)));
  const pending = all.filter((name) => !seenAll.includes(name));
  const total = all.length;
  const people = (n: number) => (n === 1 ? 'person' : 'people');

  const row: React.CSSProperties = {
    display: 'flex', alignItems: 'center', gap: 6, padding: '8px 16px',
    borderTop: `1px solid ${theme.border_default}`, flexShrink: 0,
    fontSize: 11, color: theme.text_tertiary, fontFamily: theme.font_ui, cursor: 'default',
  };

  if (total === 0) {
    return <div style={row}><Eye size={13} /><span>Not seen by anyone yet</span></div>;
  }
  if (pending.length === 0) {
    return (
      <div style={row} data-tooltip={`Seen by ${all.join(', ')}`}>
        <Eye size={13} />
        <span>Seen by {total} {people(total)}</span>
      </div>
    );
  }
  const tip = `Not caught up: ${pending.join(', ')}${seenAll.length ? `  ·  Seen everything: ${seenAll.join(', ')}` : ''}`;
  return (
    <div style={row} data-tooltip={tip}>
      <Eye size={13} />
      <span>{total} {people(total)} saw this thread, but {pending.length} {pending.length === 1 ? 'has' : 'have'} not yet seen all the comments</span>
    </div>
  );
};

// The unread indicator and its toggle, fused into one control at a comment's top
// right. Unread → a filled blue dot, always shown, "click to mark as read". Read
// → a hollow outline that only appears on hover, "mark as unread". The 20px box
// is always rendered so the header row height stays put whatever the state.
const UnreadToggle: React.FC<{ unread: boolean; hovered: boolean; onToggle: () => void }> = ({ unread, hovered, onToggle }) => (
  <button
    onClick={onToggle}
    data-tooltip={unread ? 'Click to mark as read' : 'Mark as unread'}
    style={{ ...iconBtnSm, cursor: 'pointer' }}
  >
    {unread ? (
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: theme.accent_default }} />
    ) : hovered ? (
      <span style={{ width: 6, height: 6, borderRadius: '50%', border: `1.5px solid ${theme.text_tertiary}` }} />
    ) : null}
  </button>
);

// A single message row. Owns its hover state so the edit/delete actions only
// surface while the row is hovered. The unread control sits at the top right.
const CommentRow: React.FC<{
  comment: CommentItem;
  /** Thread that anchors this comment — the scope its wording suggestions apply to. */
  threadId: string;
  index: number;
  user: CommentAuthor | null;
  busy: boolean;
  unread: boolean;
  isEditing: boolean;
  editingText: string;
  editingSuggestions: WordingSuggestion[];
  onEditSuggestionsChange: (s: WordingSuggestion[]) => void;
  onStartEdit: () => void;
  onEditChange: (s: string) => void;
  onEditSave: () => void;
  onEditCancel: () => void;
  onDelete: () => void;
  onToggleRead: (makeRead: boolean) => void;
}> = (p) => {
  const c = p.comment;
  const [hovered, setHovered] = useState(false);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const mine = authorIsMe(p.user, c.author);
  const attachments = c.attachments ?? [];
  return (
    <div
      data-pv-comment-row={c.id}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{ display: 'flex', gap: 8 }}
    >
      <CommentAvatar name={c.author.name} email={c.author.email} size={26} mine={mine} />
      <div style={{ flex: 1, minWidth: 0 }}>
        {/* minHeight matches the icon buttons so the row never grows on hover. */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minHeight: 20 }}>
          <span style={{ fontSize: 12, fontWeight: 600, color: theme.text_default, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.author.name}</span>
          <span style={{ fontSize: 10, color: theme.text_tertiary, flexShrink: 0 }}>{relativeTime(c.createdAt)}{c.updatedAt ? ' · edited' : ''}</span>
          <div style={{ flex: 1 }} />
          {/* Anyone can edit/delete any comment — this is a shared prototype, not
              an account system, so ownership is attribution, not permission. */}
          {!p.isEditing && hovered && (
            <>
              <button onClick={p.onStartEdit} data-tooltip="Edit" style={iconBtnSm}><Pencil size={12} /></button>
              {p.index > 0 && (
                <ConfirmDeleteButton
                  tooltip="Delete"
                  message="Delete this comment?"
                  confirmLabel="Delete"
                  iconSize={12}
                  style={iconBtnSm}
                  onConfirm={p.onDelete}
                />
              )}
            </>
          )}
          {/* Single unread control, top-right: filled blue when unread (click to
              read), hollow circle on hover when read (click to mark unread). */}
          {p.user && !p.isEditing && (
            <UnreadToggle unread={p.unread} hovered={hovered} onToggle={() => p.onToggleRead(p.unread)} />
          )}
        </div>
        {p.isEditing ? (
          <div style={{ marginTop: 6 }}>
            <Composer
              value={p.editingText}
              onChange={p.onEditChange}
              suggestions={p.editingSuggestions}
              onSuggestionsChange={p.onEditSuggestionsChange}
              suggestionThreadId={p.threadId}
              onSubmit={p.onEditSave}
              onCancel={p.onEditCancel}
              busy={p.busy}
              placeholder="Edit comment…"
              submitLabel="Save"
            />
          </div>
        ) : (
          <>
            {c.content && (
              <div style={{ marginTop: 3, fontSize: 13, color: theme.text_default, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {c.content}
              </div>
            )}
            {attachments.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: c.content ? 8 : 3 }}>
                {attachments.map((name) => (
                  <CommentImage key={name} name={name} onOpen={() => setLightbox(name)} />
                ))}
              </div>
            )}
            {(c.suggestions?.length ?? 0) > 0 && (
              <SuggestionPreviewBlock
                suggestions={c.suggestions!}
                threadId={p.threadId}
                topMargin={c.content || attachments.length ? 8 : 3}
              />
            )}
          </>
        )}
      </div>
      {lightbox && <Lightbox name={lightbox} onClose={() => setLightbox(null)} />}
    </div>
  );
};

// A full-width inline attachment image inside a comment. Clicking opens the
// fullscreen lightbox; a missing file (e.g. cleaned up) falls back to a label.
const CommentImage: React.FC<{ name: string; onOpen: () => void }> = ({ name, onOpen }) => {
  const [error, setError] = useState(false);
  if (error) {
    return (
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center', height: 64, borderRadius: 6,
        border: `1px solid ${theme.destructive_default}`, background: theme.destructive_low,
        color: theme.destructive_default, fontSize: 11, fontWeight: 600,
      }}>
        Missing image
      </div>
    );
  }
  return (
    <img
      src={commentAttachmentUrl(name)}
      alt="Attachment"
      onClick={onOpen}
      onError={() => setError(true)}
      style={{
        width: '100%', maxHeight: 320, objectFit: 'cover', display: 'block',
        borderRadius: 6, border: `1px solid ${theme.border_default}`, cursor: 'pointer',
      }}
    />
  );
};

// Fullscreen image preview, portaled over everything. Click anywhere (or the X,
// or Escape) to dismiss.
const Lightbox: React.FC<{ name: string; onClose: () => void }> = ({ name, onClose }) => {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return createPortal(
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, zIndex: 2147483647, background: 'rgba(0,0,0,0.85)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24,
      }}
    >
      <button
        onClick={onClose}
        data-tooltip="Close"
        style={{
          position: 'fixed', top: 16, right: 16, display: 'flex', alignItems: 'center', justifyContent: 'center',
          width: 32, height: 32, borderRadius: '50%', border: 'none', cursor: 'pointer',
          background: 'rgba(255,255,255,0.12)', color: '#fff',
        }}
        onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(255,255,255,0.22)'; }}
        onMouseLeave={(e) => { e.currentTarget.style.background = 'rgba(255,255,255,0.12)'; }}
      >
        <X size={18} />
      </button>
      <img
        src={commentAttachmentUrl(name)}
        alt="Attachment"
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: '90vw', maxHeight: '90vh', objectFit: 'contain', borderRadius: 8, boxShadow: '0 12px 48px rgba(0,0,0,0.5)' }}
      />
    </div>,
    document.body,
  );
};

// ── shared composer ─────────────────────────────────────────────────────────────
// The field is a bordered wrapper (not the bare textarea) so staged image
// attachments can live INSIDE it: text on top, a thumbnail strip, then a bottom
// toolbar of the image + emoji buttons. Passing `attachments`/`onAttachmentsChange`
// turns on image support (image button, paste, drag-drop); the edit composer omits
// them and stays text-only.
const Composer: React.FC<{
  value: string;
  onChange: (s: string) => void;
  attachments?: PendingAttachment[];
  onAttachmentsChange?: (a: PendingAttachment[]) => void;
  suggestions?: WordingSuggestion[];
  onSuggestionsChange?: (s: WordingSuggestion[]) => void;
  /**
   * Thread the suggestions hang off, when composing against a saved one (reply /
   * edit) — it anchors the wording preview to that thread's element. The
   * new-comment composer omits it: its thread doesn't exist yet, so the preview
   * anchors to the canvas selection instead.
   */
  suggestionThreadId?: string;
  /**
   * Triage status for the thread being created, and its setter. Passing them
   * turns on the status picker below the field (new-comment composer only —
   * a reply/edit joins a thread that already has its own status control).
   */
  status?: CommentStatus | null;
  onStatusChange?: (s: CommentStatus | null) => void;
  /** Standalone new-thread heading. Inline reply/edit composers omit it. */
  title?: string;
  projectField?: React.ReactNode;
  onSubmit: () => void;
  onCancel?: () => void;
  busy: boolean;
  placeholder: string;
  submitLabel: string;
  submitIcon?: React.ReactNode;
}> = ({ value, onChange, attachments, onAttachmentsChange, suggestions, onSuggestionsChange, suggestionThreadId, status, onStatusChange, title, projectField, onSubmit, onCancel, busy, placeholder, submitLabel, submitIcon }) => {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const imagesOn = !!onAttachmentsChange;
  const suggestionsOn = !!onSuggestionsChange;
  const staged = attachments ?? [];
  const hasSuggestions = changedSuggestions(suggestions ?? []).length > 0;
  const canSubmit = !busy && (value.trim().length > 0 || staged.length > 0 || hasSuggestions);

  // Grow the field to fit its content instead of scrolling internally, so pasted
  // or long text never needs an inner scrollbar.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);

  // Insert an emoji at the caret (or replace the active selection), then drop the
  // caret right after it so typing can continue naturally.
  const insertEmoji = (emoji: string) => {
    const el = textareaRef.current;
    if (!el) { onChange(value + emoji); return; }
    const start = el.selectionStart ?? value.length;
    const end = el.selectionEnd ?? value.length;
    onChange(value.slice(0, start) + emoji + value.slice(end));
    requestAnimationFrame(() => {
      el.focus();
      const caret = start + emoji.length;
      el.setSelectionRange(caret, caret);
    });
  };

  const addFiles = (files: Iterable<File>) => {
    if (!onAttachmentsChange) return;
    const next = toPendingAttachments(files);
    if (next.length) onAttachmentsChange([...staged, ...next]);
  };

  const removeAttachment = (id: string) => {
    if (!onAttachmentsChange) return;
    const gone = staged.find((a) => a.id === id);
    if (gone) URL.revokeObjectURL(gone.previewUrl);
    onAttachmentsChange(staged.filter((a) => a.id !== id));
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    if (!imagesOn) return;
    const files = Array.from(e.clipboardData.items)
      .filter((i) => i.kind === 'file' && i.type.startsWith('image/'))
      .map((i) => i.getAsFile())
      .filter((f): f is File => !!f);
    if (files.length) {
      // Keep the paste local to the composer — the canvas registers its own
      // window-level paste/drop handlers that would otherwise ALSO insert the
      // image onto the canvas (pasting it in two places).
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent.stopImmediatePropagation();
      addFiles(files);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    if (!imagesOn) return;
    setDragOver(false);
    const files = Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith('image/'));
    if (files.length) {
      // Same as paste: stop the drop from bubbling to the canvas drop handler.
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent.stopImmediatePropagation();
      addFiles(files);
    }
  };

  return (
  <div style={{ display: 'flex', flexDirection: 'column', gap: title ? 12 : 8 }}>
    {title && (
      <h2 style={{ margin: 0, fontSize: 14, fontWeight: 700, color: theme.text_default }}>{title}</h2>
    )}
    <div style={{ display: 'grid', gap: 5 }}>
      {title && <label htmlFor="pv-new-comment" style={{ fontSize: 12, fontWeight: 600, color: theme.text_default }}>Comment</label>}
      <div
        className="pv-comment-composer"
        onPaste={imagesOn ? handlePaste : undefined}
        onDragOver={imagesOn ? (e) => { e.preventDefault(); setDragOver(true); } : undefined}
        onDragLeave={imagesOn ? () => setDragOver(false) : undefined}
        onDrop={imagesOn ? handleDrop : undefined}
        style={{
          display: 'flex', flexDirection: 'column', overflow: 'hidden',
          background: theme.bg_secondary, borderRadius: 6,
          border: `1px solid ${dragOver ? theme.accent_default : theme.border_default}`,
        }}
      >
        <textarea
          id={title ? "pv-new-comment" : undefined}
          ref={textareaRef}
          autoFocus
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); if (canSubmit) onSubmit(); }
            if (e.key === 'Escape' && onCancel) { e.preventDefault(); onCancel(); }
          }}
          placeholder={placeholder}
          rows={title ? 4 : 3}
          style={{
            width: '100%', resize: 'none', minHeight: 48, overflow: 'hidden', boxSizing: 'border-box',
            background: 'transparent', border: 'none', borderRadius: 0,
            padding: '8px 10px 2px 10px', color: theme.text_default, fontSize: 13, outline: 'none',
            fontFamily: theme.font_ui, lineHeight: 1.4,
          }}
        />
        {staged.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, padding: '4px 10px 0 10px' }}>
            {staged.map((a) => (
              <PendingThumb key={a.id} att={a} onRemove={() => removeAttachment(a.id)} />
            ))}
          </div>
        )}
        <div style={{ display: 'flex', alignItems: 'center', gap: 2, padding: '4px 6px 5px 6px' }}>
          {imagesOn && <AttachButton onFiles={addFiles} />}
          {suggestionsOn && <SuggestionToggleButton value={suggestions ?? []} onChange={onSuggestionsChange!} threadId={suggestionThreadId} />}
          <EmojiPicker onPick={insertEmoji} />
        </div>
      </div>
    </div>
    {suggestionsOn && (
      <SuggestionComposerSection value={suggestions ?? []} onChange={onSuggestionsChange!} threadId={suggestionThreadId} />
    )}
    {projectField}
    {onStatusChange && <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
      <span style={{ fontSize: 12, fontWeight: 600, color: theme.text_default }}>Status</span>
      <StatusDropdown status={status ?? undefined} busy={busy} onChange={onStatusChange} />
    </div>}
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
      {onCancel && !title && (
        <button onClick={onCancel} style={{ padding: '6px 12px', borderRadius: 6, border: `1px solid ${theme.border_default}`, background: 'transparent', color: theme.text_secondary, fontSize: 12, cursor: 'pointer', fontFamily: theme.font_ui }}>
          Cancel
        </button>
      )}
      <button
        onClick={onSubmit}
        disabled={!canSubmit}
        {...primarySolidHover(canSubmit)}
        style={{
          display: 'flex', alignItems: 'center', gap: 6, padding: '6px 12px', borderRadius: 6, border: 'none',
          ...(title && { width: '100%', justifyContent: 'center', minHeight: 32, marginTop: 8 }),
          background: canSubmit ? theme.primary_solid : theme.bg_tertiary,
          color: canSubmit ? '#fff' : theme.text_tertiary,
          fontSize: 12, fontWeight: 600, cursor: canSubmit ? 'pointer' : 'not-allowed', fontFamily: theme.font_ui,
        }}
      >
        {submitIcon}
        {submitLabel}
      </button>
    </div>
  </div>
  );
};

// Image-attach icon button (leftmost in the composer toolbar, before the emoji
// button). Opens the native multi-file picker; selection is staged locally and
// only uploaded on submit.
const AttachButton: React.FC<{ onFiles: (files: File[]) => void }> = ({ onFiles }) => {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files) onFiles(Array.from(e.target.files));
          e.target.value = '';
        }}
      />
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        data-tooltip="Attach image"
        style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          width: 24, height: 24, borderRadius: 6, border: 'none', background: 'transparent',
          color: theme.text_tertiary, cursor: 'pointer', padding: 0,
        }}
        onMouseEnter={(e) => { e.currentTarget.style.color = theme.text_secondary; e.currentTarget.style.background = theme.bg_tertiary; }}
        onMouseLeave={(e) => { e.currentTarget.style.color = theme.text_tertiary; e.currentTarget.style.background = 'transparent'; }}
      >
        <ImagePlus size={16} />
      </button>
    </>
  );
};

// A staged (not-yet-uploaded) attachment preview with a remove-X in its top-right.
const PendingThumb: React.FC<{ att: PendingAttachment; onRemove: () => void }> = ({ att, onRemove }) => (
  <div style={{
    position: 'relative', width: 56, height: 56, borderRadius: 6, overflow: 'hidden',
    border: `1px solid ${theme.border_default}`, background: theme.bg_strong, flexShrink: 0,
  }}>
    <img src={att.previewUrl} alt={att.file.name} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
    <button
      type="button"
      onClick={onRemove}
      data-tooltip="Remove"
      style={{
        position: 'absolute', top: 2, right: 2, display: 'flex', alignItems: 'center', justifyContent: 'center',
        width: 16, height: 16, borderRadius: '50%', border: 'none', cursor: 'pointer', padding: 0,
        background: 'rgba(0,0,0,0.6)', color: '#fff',
      }}
      onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(0,0,0,0.8)'; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = 'rgba(0,0,0,0.6)'; }}
    >
      <X size={11} />
    </button>
  </div>
);

// Quick-reaction emojis offered by the in-composer picker, in display order.
const QUICK_EMOJIS = ['👍', '🙏', '👌', '➕', '😁', '🤩'];

// Icon button in the composer's bottom toolbar. Opens a small portaled row of
// quick emojis (portaled so the inspector's overflow:hidden can't clip it); the
// menu floats above the button since composers sit low in the panel.
const EmojiPicker: React.FC<{ onPick: (emoji: string) => void }> = ({ onPick }) => {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  const toggle = () => {
    const r = btnRef.current?.getBoundingClientRect();
    if (r) setPos({ top: r.top - 6, left: r.left });
    setOpen((v) => !v);
  };

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [open]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={toggle}
        data-tooltip="Add emoji"
        style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          width: 24, height: 24, borderRadius: 6, border: 'none',
          background: open ? theme.bg_tertiary : 'transparent',
          color: open ? theme.text_secondary : theme.text_tertiary,
          cursor: 'pointer', padding: 0,
        }}
        onMouseEnter={(e) => { e.currentTarget.style.color = theme.text_secondary; e.currentTarget.style.background = theme.bg_tertiary; }}
        onMouseLeave={(e) => { if (!open) { e.currentTarget.style.color = theme.text_tertiary; e.currentTarget.style.background = 'transparent'; } }}
      >
        <Smile size={16} />
      </button>
      {open && pos && createPortal(
        <>
          <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 2147483646 }} />
          <div style={{
            position: 'fixed', top: pos.top, left: pos.left, transform: 'translateY(-100%)', zIndex: 2147483647,
            background: theme.bg_secondary, border: `1px solid ${theme.border_default}`, borderRadius: 8,
            boxShadow: '0 8px 24px rgba(0,0,0,0.28)', padding: 4,
            display: 'flex', gap: 2, fontFamily: theme.font_ui,
          }}>
            {QUICK_EMOJIS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                onClick={() => { setOpen(false); onPick(emoji); }}
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  width: 30, height: 30, borderRadius: 6, border: 'none', background: 'transparent',
                  fontSize: 18, cursor: 'pointer', padding: 0, lineHeight: 1,
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = theme.bg_low; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
              >
                {emoji}
              </button>
            ))}
          </div>
        </>,
        document.body,
      )}
    </>
  );
};

const StatusBadge: React.FC<{ status?: CommentStatus }> = ({ status }) => {
  if (!status) return null; // untriaged threads show no badge
  const { label, color } = STATUS_CONFIG[status];
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center', flexShrink: 0,
      padding: '2px 5px', borderRadius: 4, background: `${color}22`,
      color, fontSize: 9, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase',
      whiteSpace: 'nowrap',
    }}>
      {label}
    </span>
  );
};

// Custom status picker (portaled menu so the inspector's overflow:hidden doesn't
// clip it). Collapsed trigger shows the current status — or "No status" — and
// takes on the status colour, mirroring the list badge. The menu lists "No
// status" plus each colour-coded status; picking "No status" clears the field.
const STATUS_MENU: (CommentStatus | null)[] = [null, ...COMMENT_STATUSES];

const StatusDropdown: React.FC<{
  status?: CommentStatus;
  busy: boolean;
  onChange: (s: CommentStatus | null) => void;
}> = ({ status, busy, onChange }) => {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; width: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  const toggle = () => {
    const r = btnRef.current?.getBoundingClientRect();
    if (r) setPos({ top: r.bottom + 4, left: r.left, width: r.width });
    setOpen((v) => !v);
  };

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [open]);

  const color = status ? STATUS_CONFIG[status].color : theme.text_tertiary;
  const label = status ? STATUS_CONFIG[status].label : 'No status';
  return (
    <>
      <button
        ref={btnRef}
        onClick={toggle}
        disabled={busy}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 5, alignSelf: 'flex-start',
          padding: '4px 6px', borderRadius: 8,
          // Transparent 1px border in both states: no visible border on either,
          // and "No status" stays exactly the same size as the coloured statuses.
          border: '1px solid transparent',
          background: status ? `${color}22` : theme.bg_secondary,
          color: status ? color : theme.text_secondary,
          fontSize: 10, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase',
          cursor: busy ? 'default' : 'pointer', fontFamily: theme.font_ui,
        }}
      >
        <span>{label}</span>
        <ChevronDown size={12} style={{ opacity: 0.7, transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s' }} />
      </button>
      {open && pos && createPortal(
        <>
          <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 2147483646 }} />
          <div style={{
            position: 'fixed', top: pos.top, left: pos.left, width: Math.max(pos.width, 160), zIndex: 2147483647,
            background: theme.bg_secondary, border: `1px solid ${theme.border_default}`, borderRadius: 8,
            boxShadow: '0 8px 24px rgba(0,0,0,0.28)', padding: 4,
            display: 'flex', flexDirection: 'column', gap: 2, fontFamily: theme.font_ui,
          }}>
            {STATUS_MENU.map((s) => {
              const c = s ? STATUS_CONFIG[s].color : theme.text_tertiary;
              const itemLabel = s ? STATUS_CONFIG[s].label : 'No status';
              const selected = (status ?? null) === s;
              return (
                <button
                  key={s ?? 'none'}
                  onClick={() => { setOpen(false); onChange(s); }}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderRadius: 5,
                    border: 'none', background: selected ? theme.bg_tertiary : 'transparent',
                    color: theme.text_default, fontSize: 12, fontWeight: 500, cursor: 'pointer',
                    fontFamily: theme.font_ui, textAlign: 'left',
                  }}
                  onMouseEnter={(e) => { if (!selected) e.currentTarget.style.background = theme.bg_low; }}
                  onMouseLeave={(e) => { if (!selected) e.currentTarget.style.background = 'transparent'; }}
                >
                  <span style={{ width: 8, height: 8, borderRadius: 2, flexShrink: 0, background: s ? c : 'transparent', border: s ? 'none' : `1px solid ${theme.text_tertiary}` }} />
                  <span style={{ flex: 1 }}>{itemLabel}</span>
                  {selected && <Check size={13} style={{ color: theme.accent_default }} />}
                </button>
              );
            })}
          </div>
        </>,
        document.body,
      )}
    </>
  );
};

// Copy-to-clipboard button for a thread id, with a transient check confirmation.
const ThreadActions: React.FC<{
  id: string; picker: ProjectPickerProps; onLocate: () => void; onDelete: () => void;
}> = ({ id, picker, onLocate, onDelete }) => {
  const [panel, setPanel] = useState<'actions' | 'projects' | 'delete' | null>(null);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const close = () => {
    if (document.activeElement?.matches(':focus-visible')) anchorRef.current?.focus();
    setPanel(null);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(id);
      emitToast({ message: 'Thread ID copied', variant: 'success' });
    } catch { emitToast({ message: 'Could not copy the thread ID', variant: 'error' }); }
  };
  return <>
    <button ref={anchorRef} aria-label="More thread actions" data-tooltip="More" aria-expanded={!!panel}
      onClick={() => setPanel(panel ? null : 'actions')} style={iconBtn}><MoreHorizontal size={16} /></button>
    <Menu open={panel === 'actions'} anchorRef={anchorRef} onClose={close} width={208} items={[
      { label: 'Select commented element', icon: <MapPin size={14} />, onSelect: onLocate },
      { label: 'Copy thread ID', icon: <Copy size={14} />, onSelect: copy },
      { label: 'Move to project', icon: <FolderInput size={14} />, disabled: picker.busy, onSelect: () => setPanel('projects') },
      { label: 'Delete thread', icon: <Trash2 size={14} />, separator: true, danger: true, disabled: picker.busy, onSelect: () => setPanel('delete') },
    ]} />
    {panel === 'projects' && <ProjectPicker {...picker} move anchorRef={anchorRef} onClose={close} />}
    {panel === 'delete' && <DeleteConfirmation anchorRef={anchorRef} onClose={close} onConfirm={onDelete}
      message="Delete this whole thread? This removes the comment marker from the element." confirmLabel="Delete thread" />}
  </>;
};

// Chevron that walks to the previous / next thread in the list, so a thread can be
// read one after another without bouncing back to the list. Disabled (but kept in
// place, so the header doesn't jump) at either end of the list.
const StepThreadButton: React.FC<{
  direction: 'prev' | 'next';
  onClick?: () => void;
  position?: { index: number; total: number };
}> = ({ direction, onClick, position }) => {
  const enabled = !!onClick;
  const label = direction === 'prev' ? 'Previous comment' : 'Next comment';
  const where = position ? ` (${position.index + 1} of ${position.total})` : '';
  return (
    <button
      onClick={onClick}
      disabled={!enabled}
      aria-label={label}
      data-tooltip={enabled ? `${label}${where}` : undefined}
      style={{ ...iconBtnSm, cursor: enabled ? 'pointer' : 'not-allowed', opacity: enabled ? 1 : 0.35 }}
      onMouseEnter={(e) => { if (enabled) e.currentTarget.style.background = theme.bg_low; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
    >
      {direction === 'prev' ? <ChevronLeft size={13} /> : <ChevronRight size={13} />}
    </button>
  );
};

// A trash button that opens a small floating confirmation card (portaled to body
// so the inspector's overflow:hidden doesn't clip it) instead of a native prompt.
const ConfirmDeleteButton: React.FC<{
  tooltip: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
  iconSize?: number;
  style?: React.CSSProperties;
}> = ({ tooltip, message, confirmLabel, onConfirm, iconSize = 14, style }) => {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  return <>
    <button ref={btnRef} onClick={() => setOpen(!open)} data-tooltip={tooltip} style={style || iconBtn}>
      <Trash2 size={iconSize} />
    </button>
    {open && <DeleteConfirmation anchorRef={btnRef} onClose={() => setOpen(false)} onConfirm={onConfirm} message={message} confirmLabel={confirmLabel} />}
  </>;
};

const DeleteConfirmation: React.FC<{
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  onClose: () => void; onConfirm: () => void; message: string; confirmLabel: string;
}> = ({ anchorRef, onClose, onConfirm, message, confirmLabel }) => (
  <MenuPopover open anchorRef={anchorRef} onClose={onClose} width={248}>
    <div style={{ display: 'grid', gap: 10, padding: 8 }}>
      <span style={{ fontSize: 12, color: theme.text_secondary, lineHeight: 1.4 }}>{message}</span>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button onClick={onClose} style={ghostBtn}>Cancel</button>
        <button onClick={() => { onClose(); onConfirm(); }} style={{ ...primaryBtn, background: theme.destructive_default }}>{confirmLabel}</button>
      </div>
    </div>
  </MenuPopover>
);

const iconBtn: React.CSSProperties = {
  display: 'flex', alignItems: 'center', justifyContent: 'center', width: 26, height: 26,
  borderRadius: 4, border: 'none', background: 'transparent', color: theme.text_tertiary, cursor: 'pointer',
};
const iconBtnSm: React.CSSProperties = {
  display: 'flex', alignItems: 'center', justifyContent: 'center', width: 20, height: 20,
  borderRadius: 3, border: 'none', background: 'transparent', color: theme.text_tertiary, cursor: 'pointer', padding: 0,
};
