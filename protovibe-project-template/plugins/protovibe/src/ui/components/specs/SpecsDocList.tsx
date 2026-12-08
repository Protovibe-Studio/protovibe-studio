// plugins/protovibe/src/ui/components/specs/SpecsDocList.tsx
// Level 1 of the Specs panel: every spec document, with create / export /
// delete (titles are edited inside the spec), plus the note that specs publish alongside the prototype.
import React, { useRef, useState } from 'react';
import { BookOpen, Plus, MoreHorizontal, Trash2, Copy, Download, ExternalLink, Info, GripVertical, ArrowUp, ArrowDown } from 'lucide-react';
import { theme } from '../../theme';
import type { SpecMoveSide, SpecSummary } from '../../../shared/specs';
import { Menu, iconBtn, primaryBtn, hoverBg } from './specsUi';
import { SpecFindBar, SpecFindText, useSpecFind, type SpecFindHighlight } from './SpecFind';
import { handleExternalLinkClick } from '../../utils/openExternal';

export type SpecExportAction = 'copy' | 'markdown' | 'html';

export const SpecsDocList: React.FC<{
  specs: SpecSummary[];
  publishedUrl: string;
  busy: boolean;
  onOpen: (specId: string) => void;
  onCreate: () => void;
  onMove: (specId: string, targetId: string, side: SpecMoveSide) => void;
  onDelete: (specId: string) => void;
  onExport: (specId: string, action: SpecExportAction) => void;
}> = ({ specs, publishedUrl, busy, onOpen, onCreate, onMove, onDelete, onExport }) => {
  const viewerUrl = publishedUrl ? `${publishedUrl.replace(/\/+$/, '')}/specs.html` : '';
  const [dragId, setDragId] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; side: SpecMoveSide } | null>(null);
  const finishDrag = () => { setDragId(null); setDrop(null); };
  const dropSide = (e: React.DragEvent): SpecMoveSide => {
    const rect = e.currentTarget.getBoundingClientRect();
    return e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
  };
  const [query, setQuery] = useState('');
  const find = useSpecFind(specs.map((s) => ({ id: s.id, text: s.title || 'Untitled spec' })), query);
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 16px', borderBottom: `1px solid ${theme.border_default}`, flexShrink: 0 }}>
        <span style={{ fontSize: 14, fontWeight: 600, color: theme.text_default }}>Specs</span>
        <button data-testid="specs-new" style={primaryBtn} onClick={onCreate} disabled={busy}>
          <Plus size={13} /> New spec
        </button>
      </div>

      {/* search (only once there is something to search) */}
      {specs.length > 0 && (
        <div style={{ padding: '10px 12px', borderBottom: `1px solid ${theme.border_default}`, flexShrink: 0 }}>
          <SpecFindBar query={query} onQueryChange={setQuery} find={find} placeholder="Find specs…" testId="specs-search" />
        </div>
      )}

      <div ref={find.listRef} style={{ flex: 1, overflowY: 'auto' }}>
        {specs.length === 0 ? (
          <div style={{ padding: '40px 24px', textAlign: 'center', color: theme.text_tertiary, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
            <BookOpen size={40} strokeWidth={1.5} style={{ opacity: 0.5 }} />
            <span style={{ fontSize: 13 }}>No specs yet. A spec is a walkthrough of annotated prototype states.</span>
          </div>
        ) : specs.map((s, index) => (
          <SpecRow
            key={s.id}
            spec={s}
            highlight={find.highlight(s.id)}
            onMoveUp={!busy && index > 0 ? () => onMove(s.id, specs[index - 1].id, 'before') : undefined}
            onMoveDown={!busy && index + 1 < specs.length ? () => onMove(s.id, specs[index + 1].id, 'after') : undefined}
            dropSide={drop?.id === s.id ? drop.side : undefined}
            dragging={s.id === dragId}
            onDragOver={e => {
              if (busy || !dragId || s.id === dragId) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              setDrop({ id: s.id, side: dropSide(e) });
            }}
            onDragLeave={() => setDrop(null)}
            onDrop={e => {
              if (busy || !dragId || s.id === dragId) return;
              e.preventDefault();
              onMove(dragId, s.id, dropSide(e));
              finishDrag();
            }}
            onDragStart={e => {
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', s.id);
              setDragId(s.id);
            }}
            onDragEnd={finishDrag}
            onOpen={() => onOpen(s.id)}
            onDelete={() => onDelete(s.id)}
            onExport={(a) => onExport(s.id, a)}
          />
        ))}
      </div>

      <div style={{ display: 'flex', gap: 8, padding: '10px 16px', fontSize: 11, lineHeight: 1.4, color: theme.text_secondary, background: theme.bg_low, borderTop: `1px solid ${theme.border_default}`, flexShrink: 0 }}>
        <Info size={13} style={{ flexShrink: 0, marginTop: 1, color: theme.accent_default }} />
        <span>
          {viewerUrl ? (
            <>Specs are published with your prototype at{' '}
              <a href={viewerUrl} target="_blank" rel="noreferrer" onClick={handleExternalLinkClick} style={{ color: theme.accent_default, textDecoration: 'none', wordBreak: 'break-all' }}>{viewerUrl}</a>.
            </>
          ) : (
            <>When you publish the prototype, specs are included as a read-only viewer at <span style={{ color: theme.text_default }}>/specs.html</span>.</>
          )}{' '}
          <a href="/specs.html" target="_blank" rel="noreferrer" onClick={handleExternalLinkClick} style={{ color: theme.accent_default, textDecoration: 'none', whiteSpace: 'nowrap' }}>
            Preview viewer <ExternalLink size={10} style={{ verticalAlign: '-1px' }} />
          </a>
        </span>
      </div>

    </>
  );
};

const SpecRow: React.FC<{
  spec: SpecSummary;
  highlight: SpecFindHighlight;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  dragging: boolean;
  dropSide?: SpecMoveSide;
  onDragStart: React.DragEventHandler;
  onDragEnd: React.DragEventHandler;
  onDragOver: React.DragEventHandler;
  onDragLeave: React.DragEventHandler;
  onDrop: React.DragEventHandler;
  onOpen: () => void;
  onDelete: () => void;
  onExport: (a: SpecExportAction) => void;
}> = ({ spec, highlight, onOpen, onDelete, onExport, onMoveUp, onMoveDown, dragging, dropSide, onDragStart, onDragEnd, ...dropHandlers }) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLButtonElement | null>(null);
  const count = spec.annotationCount;
  return (
    <div
      {...dropHandlers}
      role="button"
      onClick={onOpen}
      style={{
        opacity: dragging ? 0.45 : 1,
        boxShadow: dropSide ? `inset 0 ${dropSide === 'before' ? 2 : -2}px ${theme.accent_default}` : undefined,
        display: 'flex', alignItems: 'center', gap: 8, padding: '10px 10px 10px 16px',
        borderBottom: `1px solid ${theme.border_default}`, cursor: 'pointer', fontFamily: theme.font_ui,
      }}
      {...hoverBg}
    >
      {onMoveUp || onMoveDown ? (
        <span draggable onDragStart={onDragStart} onDragEnd={onDragEnd} onClick={e => e.stopPropagation()}
          data-tooltip="Drag to reorder" style={{ display: 'flex', cursor: 'grab', color: theme.text_tertiary }}>
          <GripVertical size={15} />
        </span>
      ) : <BookOpen size={15} style={{ color: theme.text_tertiary, flexShrink: 0 }} />}
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: theme.text_default, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          <SpecFindText text={spec.title || 'Untitled spec'} highlight={highlight} />
        </span>
        <span style={{ fontSize: 11, color: theme.text_tertiary }}>
          {count === 0 ? 'No annotations' : count === 1 ? '1 annotation' : `${count} annotations`}
        </span>
      </div>
      <button ref={menuRef} aria-label={`More actions for ${spec.title || 'Untitled spec'}`} style={iconBtn} data-tooltip="More" onClick={(e) => { e.stopPropagation(); setMenuOpen(true); }}>
        <MoreHorizontal size={15} />
      </button>
      <Menu
        open={menuOpen}
        anchorRef={menuRef}
        onClose={() => {
          setMenuOpen(false);
          menuRef.current?.focus();
        }}
        width={210}
        items={[
          { label: 'Move up', icon: <ArrowUp size={13} />, disabled: !onMoveUp, onSelect: () => onMoveUp?.() },
          { label: 'Move down', icon: <ArrowDown size={13} />, disabled: !onMoveDown, onSelect: () => onMoveDown?.() },
          { separator: true, label: 'Copy for Notion / Google Docs', icon: <Copy size={13} />, onSelect: () => onExport('copy') },
          { label: 'Download Markdown', icon: <Download size={13} />, onSelect: () => onExport('markdown') },
          { label: 'Download HTML', icon: <Download size={13} />, onSelect: () => onExport('html') },
          { label: 'Delete spec', icon: <Trash2 size={13} />, danger: true, separator: true, onSelect: onDelete },
        ]}
      />
    </div>
  );
};
