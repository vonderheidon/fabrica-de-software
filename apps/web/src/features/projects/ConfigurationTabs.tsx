import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';

/**
 * Tabs for the project configuration. Every panel stays mounted (only hidden), so fields keep their
 * effects and the draft while the operator moves between sections.
 */
export function ConfigurationTabs<Id extends string>({ label, tabs, active, onChange, panels }: {
  label: string;
  tabs: readonly { id: Id; label: string; tone?: 'danger' }[];
  active: Id;
  onChange: (id: Id) => void;
  panels: Readonly<Record<Id, ReactNode>>;
}) {
  const base = useId();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    const last = tabs.length - 1;
    const next = event.key === 'ArrowRight' ? (index === last ? 0 : index + 1)
      : event.key === 'ArrowLeft' ? (index === 0 ? last : index - 1)
        : event.key === 'Home' ? 0 : event.key === 'End' ? last : null;
    if (next === null) return;
    event.preventDefault();
    const tab = tabs[next];
    if (!tab) return;
    onChange(tab.id);
    refs.current[next]?.focus();
  }
  return <div className="configuration-tabs">
    <div className="configuration-tablist" role="tablist" aria-label={label} aria-orientation="horizontal">
      {tabs.map((tab, index) => <button
        key={tab.id} ref={element => { refs.current[index] = element; }} type="button" role="tab"
        id={`${base}-tab-${tab.id}`} aria-controls={`${base}-panel-${tab.id}`} aria-selected={active === tab.id}
        tabIndex={active === tab.id ? 0 : -1} data-tone={tab.tone}
        onClick={() => onChange(tab.id)} onKeyDown={event => onKeyDown(event, index)}
      >{tab.label}</button>)}
    </div>
    {tabs.map(tab => <div key={tab.id} className="configuration-tabpanel" role="tabpanel" id={`${base}-panel-${tab.id}`}
      aria-labelledby={`${base}-tab-${tab.id}`} hidden={active !== tab.id}>{panels[tab.id]}</div>)}
  </div>;
}
