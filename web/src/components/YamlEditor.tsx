export interface SourceVersion {
  id: string // e.g. 'v1'
  text: string // YAML
}

interface Props {
  versions: SourceVersion[]
  active: number
  onSelect: (index: number) => void
  onChange: (index: number, text: string) => void
  onAdd: () => void // copies the active version
  onRemove: (index: number) => void
}

/** Versions of one design as YAML, one tab each. Every version runs, side by side. */
export function YamlEditor({ versions, active, onSelect, onChange, onAdd, onRemove }: Props) {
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
          Each version runs side by side. <code>calls</code> wait for a response, <code>then</code> doesn't, and{' '}
          <code>timeout</code> gives up after that many seconds.
        </p>
      </section>
      <section className="yaml-section">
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
      </section>
    </div>
  )
}
