export interface SourceVersion {
  id: string // e.g. 'v1'
  text: string // YAML
}

interface VersionBarProps {
  versions: SourceVersion[]
  active: number
  labels: string[] // what each version is called in the results, e.g. 'v2-cache'
  onSelect: (index: number) => void
  onAdd: () => void // copies the active version
  onRemove: (index: number) => void
}

/** The versions of a design, in the top bar. Each runs side by side; pick one to edit it and see its results. */
export function VersionBar({ versions, active, labels, onSelect, onAdd, onRemove }: VersionBarProps) {
  return (
    <div className="version-bar" role="tablist" aria-label="Versions of this design">
      {versions.map((v, i) => (
        <button
          key={v.id}
          role="tab"
          aria-selected={i === active}
          className={i === active ? 'selected' : ''}
          onClick={() => onSelect(i)}
          title={labels[i] ?? v.id}
        >
          {v.id}
        </button>
      ))}
      <button className="link" onClick={onAdd} title="Copy this version to try a change, and compare the two">
        + Try a change
      </button>
      {versions.length > 1 && (
        <button className="icon" aria-label={`Remove ${versions[active].id}`} title={`Remove ${versions[active].id}`} onClick={() => onRemove(active)}>
          ✕
        </button>
      )}
    </div>
  )
}

interface YamlPanelProps {
  version: SourceVersion
  onChange: (text: string) => void
  onBack: () => void
}

/** The design as a file. Everything the editor does is in here, and anything typed here shows on the canvas. */
export function YamlPanel({ version, onChange, onBack }: YamlPanelProps) {
  // Tab indents instead of leaving the editor; YAML wants spaces.
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Tab' || e.shiftKey) return
    e.preventDefault()
    const el = e.currentTarget
    const { selectionStart: start, selectionEnd: end, value } = el
    onChange(value.slice(0, start) + '  ' + value.slice(end))
    requestAnimationFrame(() => el.setSelectionRange(start + 2, start + 2))
  }

  return (
    <div className="editor yaml-editor">
      <section className="yaml-section">
        <div className="subsection-head">
          <h3>{version.id} as a file</h3>
          <button className="link" onClick={onBack}>
            ← Back to editing
          </button>
        </div>
        <p className="hint">
          The same design, written down. Edit either one; the other follows. <code>calls</code> wait for an answer,{' '}
          <code>then</code> doesn't.
        </p>
        <textarea
          className="yaml-text"
          aria-label={`YAML for ${version.id}`}
          spellCheck={false}
          value={version.text}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
        />
      </section>
    </div>
  )
}
