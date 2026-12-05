import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

export type TabPanel = {
  id: string;
  label: string;
  content: ReactNode;
  /** A tab that does not apply right now is left out; the selection falls back to the first one. */
  hidden?: boolean;
  /** Short reason shown as a dot on the tab (and read aloud), e.g. "alterações não salvas". */
  note?: string | null;
};

/**
 * Generic tabs: only the selected panel is visible, but every panel stays mounted so drafts and
 * in-progress flows in a hidden tab are not lost. Arrow keys, Home and End move between tabs.
 */
export function TabPanels({ tabs, label, initial }: { tabs: readonly TabPanel[]; label: string; initial?: string }) {
  const base = useId();
  const [selected, setSelected] = useState(initial ?? tabs[0]?.id ?? '');
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const visible = tabs.filter(tab => !tab.hidden);
  const active = visible.some(tab => tab.id === selected) ? selected : visible[0]?.id ?? '';
  const domId = (kind: 'tab' | 'panel', id: string) => `${base}-${kind}-${id}`;

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const index = visible.findIndex(tab => tab.id === active);
    const target = event.key === 'ArrowRight' ? visible[(index + 1) % visible.length]
      : event.key === 'ArrowLeft' ? visible[(index - 1 + visible.length) % visible.length]
      : event.key === 'Home' ? visible[0]
      : event.key === 'End' ? visible[visible.length - 1]
      : undefined;
    if (!target) return;
    event.preventDefault();
    setSelected(target.id);
    buttons.current.get(target.id)?.focus();
  }

  return <div className="tab-panels">
    <div className="tab-list" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
      {visible.map(tab => <button key={tab.id} type="button" role="tab" id={domId('tab', tab.id)} className="tab-button"
        aria-selected={tab.id === active} aria-controls={domId('panel', tab.id)} tabIndex={tab.id === active ? 0 : -1}
        {...(tab.note ? { 'data-note': 'true' } : {})}
        ref={node => { if (node) buttons.current.set(tab.id, node); else buttons.current.delete(tab.id); }}
        onClick={() => setSelected(tab.id)}>
        {tab.label}
        {tab.note && <><span className="tab-note-dot" aria-hidden="true" /><span className="tab-note-text">{tab.note}</span></>}
      </button>)}
    </div>
    {visible.map(tab => <div key={tab.id} role="tabpanel" className="tab-panel" id={domId('panel', tab.id)} aria-labelledby={domId('tab', tab.id)} hidden={tab.id !== active}>
      {tab.content}
    </div>)}
  </div>;
}
