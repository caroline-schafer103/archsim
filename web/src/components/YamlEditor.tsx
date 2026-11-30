export interface SourceVersion {
  id: string // e.g. 'v1'
  text: string // YAML
}

import type { ReactNode } from 'react'

export type SidebarTab = 'edit' | 'yaml'

interface Props {
  versions: SourceVersion[]
  active: number
  tab: SidebarTab
  onTabChange: (tab: SidebarTab) => void
  inspector: ReactNode // shown in the Edit tab
  modified: boolean // differs from the example as shipped
  onReset: () => void
  onSelect: (index: number) => void
  onChange: (index: number, text: string) => void
  onAdd: () => void // copies the active version
  onRemove: (index: number) => void
}

/** Versions of one design, one tab each, edited with the inspector or as YAML. Every version runs, side by side. */
export function YamlEditor({ versions, active, onSelect, onChange, onAdd, onRemove, tab, onTabChange, inspector, modified, onReset }: Props) {
  const current = versions[active]

  // Tab indents instead of leaving the editor; YAML wants spaces.
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Tab' || e.shiftKey) return
    e.preventDefault()
    const el = e.currentTarget
    const { selectionStart: start, selectionEnd: end, value } = el
    onChange(active, value.slice(0, start) + '  ' + value.slice(end))
    requestAnimationFrame(() => el.setSelectionRange(start + 2, start + 2))
  }

  return (
    <div className="editor yaml-editor">
      <section>
        <div className="subsection-head">
          <h3>Versions</h3>
          <button className="link" onClick={onAdd} title="Copy this version to try a change">
            + Copy as new version
          </button>
        </div>
        <div className="version-tabs" role="tablist" aria-label="Versions">
          {versions.map((v, i) => (
            <button
              key={v.id}
              role="tab"
              aria-selected={i === active}
              className={i === active ? 'selected' : ''}
              onClick={() => onSelect(i)}
            >
              {v.id}
            </button>
          ))}
        </div>
        <p className="hint">
          Each version runs side by side. Changes are saved in this browser.
          {modified && (
            <>
              {' '}
              <button className="link" onClick={onReset}>
                Reset to the original
              </button>
            </>
          )}
        </p>
        <div className="sidebar-tabs" role="tablist" aria-label="Edit with">
          {(['edit', 'yaml'] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'selected' : ''} onClick={() => onTabChange(t)}>
              {t === 'edit' ? 'Edit' : 'YAML'}
            </button>
          ))}
        </div>
      </section>
      {tab === 'edit' && <section className="inspector-section">{inspector}</section>}
      {tab === 'yaml' && <section className="yaml-section">
        <p className="hint">
          <code>calls</code> wait for a response, <code>then</code> doesn't, and <code>timeout</code> gives up after that many seconds.
        </p>
        <textarea
          className="yaml-text"
          aria-label={`YAML for ${current.id}`}
          spellCheck={false}
          value={current.text}
          onChange={(e) => onChange(active, e.target.value)}
          onKeyDown={onKeyDown}
        />
        {versions.length > 1 && (
          <button className="link danger" onClick={() => onRemove(active)}>
            Remove {current.id}
          </button>
        )}
      </section>}
    </div>
  )
}
