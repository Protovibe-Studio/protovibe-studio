import React, { useRef } from 'react';
import { Search, X } from 'lucide-react';
import { theme } from '../../theme';

export function SearchField({ label, value, onChange, background = theme.bg_secondary }: {
  label: string;
  value: string;
  background?: string;
  onChange: (value: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
      <Search size={13} style={{ position: 'absolute', left: 9, color: theme.text_tertiary, pointerEvents: 'none' }} />
      <input
        className="pv-comment-text-field"
        ref={input}
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape' && value) { e.preventDefault(); onChange(''); } }}
        placeholder={`${label}…`}
        style={{
          width: '100%', boxSizing: 'border-box', padding: '5px 28px',
          background, border: `1px solid ${theme.border_default}`, borderRadius: 6,
          color: theme.text_default, fontSize: 11, outline: 'none', fontFamily: theme.font_ui,
        }}
      />
      {value && (
        <button type="button" onClick={() => { onChange(''); input.current?.focus(); }} aria-label="Clear search" data-tooltip="Clear search" style={{ position: 'absolute', right: 6, display: 'flex', alignItems: 'center', justifyContent: 'center', width: 18, height: 18, borderRadius: 4, border: 'none', background: 'transparent', color: theme.text_tertiary, cursor: 'pointer', padding: 0 }}>
          <X size={13} />
        </button>
      )}
    </div>
  );
}
