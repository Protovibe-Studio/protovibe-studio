import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, CircleHelp, Folder, Pencil, Plus, X } from 'lucide-react';
import type { CommentProject, CommentProjectChoice } from '../../../shared/comments';
import { SearchField } from './SearchField';
import { fetchSpecsList } from '../../api/specs';
import { theme } from '../../theme';
import { ghostBtn, hoverBg, iconBtn, MenuPopover } from '../specs/specsUi';

export interface ProjectPickerProps {
  projects: CommentProject[];
  value: CommentProjectChoice;
  busy: boolean;
  onChoose: (choice: CommentProjectChoice) => void;
  onRename: (id: string, name: string) => Promise<boolean>;
}

export function projectName(choice: CommentProjectChoice, projects: CommentProject[]) {
  if (!choice) return '';
  return 'name' in choice ? choice.name : projects.find(p => p.id === choice.id)?.name ?? '';
}

const projectHelp = 'Group comments by topic when several designers work on the same prototype.';
const lastProjectKey = 'pv-comments-last-project';

export function loadLastProject(): CommentProjectChoice {
  try {
    const saved = JSON.parse(localStorage.getItem(lastProjectKey) ?? 'null');
    if (typeof saved?.id === 'string' && saved.id) return { id: saved.id };
    if (typeof saved?.name === 'string' && saved.name.trim()) return { name: saved.name.trim() };
  } catch { /* Storage can be unavailable. */ }
  return null;
}

export function rememberProject(choice: CommentProjectChoice) {
  try {
    if (choice) localStorage.setItem(lastProjectKey, JSON.stringify(choice));
    else localStorage.removeItem(lastProjectKey);
  } catch { /* The picker still works without storage. */ }
}

const ellipsis: React.CSSProperties = {
  minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1,
};
const row: React.CSSProperties = {
  ...ghostBtn, minWidth: 0, gap: 8, border: 'none', textAlign: 'left', width: '100%',
  minHeight: 30, color: theme.text_default, padding: '5px 8px',
};

export function ProjectField(props: ProjectPickerProps) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const name = projectName(props.value, props.projects);
  return (
    <div style={{ display: 'grid', gap: 5 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <label htmlFor="pv-comment-project" style={{ fontSize: 12, fontWeight: 600, color: theme.text_default }}>
          Project <span style={{ color: theme.text_secondary, fontWeight: 400 }}>(optional)</span>
        </label>
        <button type="button" aria-label="About comment projects"
          aria-description={projectHelp}
          data-tooltip={projectHelp}
          style={{ ...iconBtn, width: 18, height: 18, cursor: 'help' }}><CircleHelp size={13} /></button>
      </div>
      <button id="pv-comment-project" ref={anchorRef} aria-expanded={open} disabled={props.busy}
        onClick={() => setOpen(!open)} style={{ ...ghostBtn, background: theme.bg_secondary, height: 32, minWidth: 0 }}>
        {name && <Folder size={14} />}
        <span style={{ ...ellipsis, textAlign: 'left' }}>{name || 'No project'}</span>
        <ChevronDown size={13} />
      </button>
      {open && <ProjectPicker {...props} anchorRef={anchorRef} onClose={() => setOpen(false)} />}
    </div>
  );
}

export function ProjectPicker({ projects, value, busy, onChoose, onRename, anchorRef, onClose, move = false }:
  ProjectPickerProps & { anchorRef: React.RefObject<HTMLButtonElement | null>; onClose: () => void; move?: boolean }) {
  const [query, setQuery] = useState('');
  const [specNames, setSpecNames] = useState<string[]>([]);
  const [editor, setEditor] = useState<{ id?: string; text: string } | null>(null);
  useEffect(() => {
    let active = true;
    fetchSpecsList().then(specs => {
      if (active) setSpecNames(specs.map(spec => spec.title.trim()).filter(Boolean));
    }).catch(() => { /* Suggestions are optional. */ });
    return () => { active = false; };
  }, []);

  const selectedName = projectName(value, projects);
  const needle = query.trim().toLowerCase();
  const matches = (label: string) => label.toLowerCase().includes(needle);
  const visibleProjects = projects.filter(p => matches(p.name));
  const existingNames = new Set(projects.map(p => p.name.toLowerCase()));
  const suggestions = specNames.filter(name => {
    const key = name.toLowerCase();
    if (existingNames.has(key)) return false;
    existingNames.add(key);
    return matches(name);
  });
  const draftName = value && 'name' in value && !existingNames.has(value.name.toLowerCase()) && matches(value.name)
    ? value.name : '';
  const showUnassigned = matches('No project');
  const empty = !showUnassigned && !visibleProjects.length && !suggestions.length && !draftName;
  const close = () => {
    if (document.activeElement?.matches(':focus-visible')) anchorRef.current?.focus();
    onClose();
  };
  const choose = (choice: CommentProjectChoice) => { onChoose(choice); close(); };
  const name = editor?.text.trim() ?? '';
  const matching = projects.find(p => p.name.toLowerCase() === name.toLowerCase());
  const duplicate = !!editor?.id && !!matching && matching.id !== editor.id;
  const save = async () => {
    if (!name || busy || duplicate || !editor) return;
    if (editor.id) {
      if (await onRename(editor.id, name)) setEditor(null);
    } else choose(matching ? { id: matching.id } : { name });
  };

  function option(label: string, choice: CommentProjectChoice) {
    const Icon = choice ? Folder : X;
    const id = choice && 'id' in choice ? choice.id : undefined;
    const selected = value && 'id' in value ? value.id === id :
      choice ? selectedName.toLowerCase() === label.toLowerCase() : !value;
    return (
      <div key={id ? `id:${id}` : choice ? `name:${label}` : 'none'} style={{ display: 'flex', alignItems: 'center', borderRadius: 5, background: selected ? theme.bg_tertiary : undefined }}>
        <button disabled={busy} aria-pressed={selected} onClick={() => choose(choice)} style={row} {...hoverBg}>
          <Icon size={14} /><span title={label} style={ellipsis}>{label}</span>
          {selected && <Check size={13} color={theme.accent_default} />}
        </button>
        {id && <button disabled={busy} aria-label={`Rename ${label}`} data-tooltip="Rename project"
          style={{ ...iconBtn, marginRight: 3 }} {...hoverBg} onClick={() => setEditor({ id, text: label })}><Pencil size={12} /></button>}
      </div>
    );
  }
  const heading = (label: string) => (
    <div style={{ padding: '6px 8px 2px', fontSize: 11, fontWeight: 600, color: theme.text_secondary }}>{label}</div>
  );
  const editorRow = (
    <form onSubmit={e => { e.preventDefault(); void save(); }} style={{ padding: 4 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
        <input className="pv-comment-text-field" autoFocus aria-label="Project name" placeholder="Project name" value={editor?.text ?? ''}
          onFocus={e => e.target.select()} onChange={e => setEditor({ ...editor, text: e.target.value })}
          style={{ ...ghostBtn, cursor: 'text', background: theme.bg_sunken, color: theme.text_default, minWidth: 0, flex: 1, height: 28, boxSizing: 'border-box' }} />
        <button type="submit" aria-label="Save project name" data-tooltip="Save name" disabled={!name || busy || duplicate}
          style={{ ...iconBtn, color: !name || duplicate ? theme.text_tertiary : theme.accent_default }}><Check size={15} /></button>
        <button type="button" aria-label="Cancel editing" data-tooltip="Cancel" onClick={() => setEditor(null)} style={iconBtn}><X size={14} /></button>
      </div>
      {duplicate && <div role="alert" style={{ fontSize: 11, padding: '4px 0', color: theme.warning_primary }}>A project with this name already exists.</div>}
    </form>
  );

  return (
    <MenuPopover open focusOnOpen anchorRef={anchorRef} onClose={close} width={move ? 232 : 'anchor'}>
      {move && heading('Move to project')}
      <div style={{ padding: 4 }}>
        <SearchField label="Search projects" background={theme.bg_sunken} value={query} onChange={text => { setQuery(text); setEditor(null); }} />
      </div>
      <div style={{ display: 'grid', gap: 2, maxHeight: 264, overflowY: 'auto' }}>
        {showUnassigned && option('No project', null)}
        {visibleProjects.map(p => editor?.id === p.id
          ? <React.Fragment key={p.id}>{editorRow}</React.Fragment>
          : option(p.name, { id: p.id }))}
        {draftName && option(draftName, { name: draftName })}
        {suggestions.length > 0 && heading('Suggested from Specs')}
        {suggestions.map(name => option(name, { name }))}
        {empty && <div role="status" style={{ padding: '8px', fontSize: 12, color: theme.text_secondary }}>No matching projects.</div>}
      </div>
      <div style={{ borderTop: `1px solid ${theme.border_default}`, margin: '2px 4px' }} />
      {editor && !editor.id ? editorRow :
        <button disabled={busy} style={row} {...hoverBg} onClick={() => setEditor({ text: query.trim() })}><Plus size={14} />New project</button>}
    </MenuPopover>
  );
}
