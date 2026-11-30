import { useEffect, useState } from 'react'
import {
  appendItem,
  deleteFlow,
  deleteNode,
  deleteNodeProblem,
  remove,
  removePaths,
  renameFlow,
  renameNode,
  setValue,
  validName,
  type Path,
} from '../design/doc'
import { collectEdges, defaultBacking } from '../design/graph'
import type { CallSpec, GraphConfig } from '../types'
import type { Edit, Selection } from './Canvas'

interface Props {
  config: GraphConfig
  selection: Selection
  onSelect: (s: Selection) => void
  onEdit: (edit: Edit) => void
}

/** Edit whatever is selected on the canvas. Every change is written to the YAML. */
export function Inspector({ config, selection, onSelect, onEdit }: Props) {
  if (selection?.kind === 'node' && config.nodes[selection.name]) {
    return <NodeInspector key={selection.name} name={selection.name} config={config} onSelect={onSelect} onEdit={onEdit} />
  }
  if (selection?.kind === 'flow' && config.flows[selection.name]) {
    return <FlowInspector key={selection.name} name={selection.name} config={config} onSelect={onSelect} onEdit={onEdit} />
  }
  if (selection?.kind === 'edge') {
    const edge = collectEdges(config).find((e) => e.id === selection.id)
    if (edge) return <EdgeInspector key={edge.id} edgeId={edge.id} config={config} onSelect={onSelect} onEdit={onEdit} />
  }
  return (
    <div className="inspector empty">
      <h3>Edit the design</h3>
      <ul className="hint-list">
        <li>Click a card or an arrow to change it here.</li>
        <li>Add services, caches, topics and flows with the buttons above the canvas.</li>
        <li>Drag from a card's right edge to another card to add a call.</li>
        <li>Everything you change is written to the YAML tab, and the YAML tab can change everything.</li>
        <li>Run the simulation to see how it behaves.</li>
      </ul>
    </div>
  )
}

// --- Fields that write when you finish typing (Enter or leaving the field) ---

function NumberField(props: {
  label: string
  value: number | null
  onCommit: (v: number | null) => void
  unit?: string
  min?: number
  max?: number
  integer?: boolean
  optional?: boolean
  placeholder?: string
}) {
  const { label, value, onCommit, unit, min, max, integer, optional, placeholder } = props
  const [text, setText] = useState(value == null ? '' : String(value))
  useEffect(() => setText(value == null ? '' : String(value)), [value])
  const parsed = text.trim() === '' ? null : Number(text)
  const invalid =
    (parsed === null && !optional) ||
    (parsed !== null && (!isFinite(parsed) || (min !== undefined && parsed < min) || (max !== undefined && parsed > max) || (integer && !Number.isInteger(parsed))))
  const commit = () => {
    if (!invalid && parsed !== value) onCommit(parsed)
  }
  return (
    <label className={`field${invalid ? ' invalid' : ''}`}>
      <span>{label}</span>
      <span className="input-wrap">
        <input
          inputMode="decimal"
          value={text}
          placeholder={placeholder}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === 'Enter' && commit()}
        />
        {unit && <span className="unit">{unit}</span>}
      </span>
    </label>
  )
}

function PercentField(props: { label: string; value: number | null; onCommit: (v: number | null) => void; optional?: boolean; placeholder?: string }) {
  const { value, onCommit, ...rest } = props
  return (
    <NumberField
      {...rest}
      unit="%"
      min={0}
      max={100}
      value={value == null ? null : Math.round(value * 1000) / 10}
      onCommit={(v) => onCommit(v == null ? null : v / 100)}
    />
  )
}

function NameField({ value, taken, onCommit }: { value: string; taken: string[]; onCommit: (v: string) => void }) {
  const [text, setText] = useState(value)
  useEffect(() => setText(value), [value])
  const problem = text === value ? null : validName(text, taken.filter((t) => t !== value))
  const commit = () => {
    if (!problem && text !== value) onCommit(text)
    else setText(value)
  }
  return (
    <label className={`field${problem ? ' invalid' : ''}`}>
      <span>Name</span>
      <input value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} />
      {problem && <span className="field-error">{problem}</span>}
    </label>
  )
}

function NodeSelect({ label, value, config, onChange, exclude }: { label?: string; value: string; config: GraphConfig; onChange: (v: string) => void; exclude?: string }) {
  const select = (
    <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label ?? 'Node'}>
      {Object.keys(config.nodes)
        .filter((n) => n !== exclude)
        .map((n) => (
          <option key={n} value={n}>
            {n}
          </option>
        ))}
    </select>
  )
  return label ? (
    <label className="field">
      <span>{label}</span>
      {select}
    </label>
  ) : (
    select
  )
}

function DeleteButton({ label, problem, onDelete }: { label: string; problem: string | null; onDelete: () => void }) {
  return (
    <div className="danger-zone">
      <button className="link danger" disabled={!!problem} onClick={onDelete}>
        {label}
      </button>
      {problem && <p className="hint">{problem}</p>}
    </div>
  )
}

// --- Nodes ---

interface ItemProps {
  name: string
  config: GraphConfig
  onSelect: (s: Selection) => void
  onEdit: (edit: Edit) => void
}

function NodeInspector({ name, config, onSelect, onEdit }: ItemProps) {
  const node = config.nodes[name]
  const at = (field: string) => ['nodes', name, field]
  const set = (field: string, value: unknown) => onEdit((doc) => setValue(doc, at(field), value))
  const others = Object.keys(config.nodes).filter((n) => n !== name)

  const setType = (type: string) =>
    onEdit((doc) => {
      for (const f of ['type', 'hit_ratio', 'backing', 'subscribers']) remove(doc, at(f))
      if (type === 'cache') {
        setValue(doc, at('type'), 'cache')
        setValue(doc, at('hit_ratio'), 0.9)
        setValue(doc, at('backing'), defaultBacking(config, name) ?? others[0])
      } else if (type === 'topic') {
        setValue(doc, at('type'), 'topic')
        setValue(doc, at('subscribers'), [{ node: others[0] }])
      }
    })

  return (
    <div className="inspector">
      <div className="inspector-head">
        <h3>{node.type === 'service' ? 'Service' : node.type === 'cache' ? 'Cache' : 'Topic'}</h3>
      </div>
      <NameField
        value={name}
        taken={[...Object.keys(config.nodes), ...Object.keys(config.flows)]}
        onCommit={(to) => {
          onEdit((doc) => renameNode(doc, name, to))
          onSelect({ kind: 'node', name: to })
        }}
      />
      <div className="field-grid">
        <label className="field">
          <span>Kind</span>
          <select value={node.type} onChange={(e) => setType(e.target.value)} disabled={!others.length && node.type === 'service'}>
            <option value="service">Service</option>
            <option value="cache">Cache</option>
            <option value="topic">Topic</option>
          </select>
        </label>
        <label className="field">
          <span>Timing</span>
          <select value={node.service} onChange={(e) => set('service', e.target.value === 'exponential' ? undefined : 'constant')}>
            <option value="exponential">Varies</option>
            <option value="constant">Always the same</option>
          </select>
        </label>
        <NumberField label="Workers" integer min={1} value={node.workers} onCommit={(v) => set('workers', v ?? undefined)} />
        <NumberField label="Time per call" unit="s" min={0.000001} value={node.service_time} onCommit={(v) => set('service_time', v ?? undefined)} />
      </div>
      <p className="hint">
        Workers: requests it handles at once (instances × threads, or a database's connections).
      </p>

      {node.type === 'cache' && (
        <div className="field-grid">
          <PercentField label="Hit ratio" value={node.hit_ratio} onCommit={(v) => set('hit_ratio', v ?? 0)} />
          <NodeSelect label="On a miss, ask" value={node.backing ?? ''} config={config} exclude={name} onChange={(v) => set('backing', v)} />
        </div>
      )}

      {node.type === 'topic' && (
        <div className="subsection">
          <h4>Subscribers</h4>
          <p className="hint">Each one gets a copy of every message, without the publisher waiting.</p>
          {node.subscribers.map((s, i) => (
            <div className="row-line" key={i}>
              <NodeSelect value={s.node} config={config} exclude={name} onChange={(v) => set(`subscribers`, node.subscribers.map((x, j) => (j === i ? { node: v } : { node: x.node })))} />
              <button
                className="icon"
                aria-label={`Remove subscriber ${s.node}`}
                disabled={node.subscribers.length < 2}
                onClick={() => onEdit((doc) => removePaths(doc, [[...at('subscribers'), i]]))}
              >
                ✕
              </button>
            </div>
          ))}
          <button className="link" onClick={() => onEdit((doc) => appendItem(doc, at('subscribers'), { node: others[0] }))}>
            + Add subscriber
          </button>
        </div>
      )}

      <div className="subsection">
        <h4>When things go wrong</h4>
        <div className="field-grid">
          <NumberField
            label="Queue limit"
            optional
            integer
            min={0}
            placeholder="none"
            value={node.queue_limit}
            onCommit={(v) => set('queue_limit', v ?? undefined)}
          />
          <PercentField label="Error rate" optional placeholder="0" value={node.error_rate || null} onCommit={(v) => set('error_rate', v ? v : undefined)} />
        </div>
        <p className="hint">A queue limit turns calls away (they fail at once) when that many are waiting.</p>
        {node.outages.map((o, i) => (
          <div className="row-card spike" key={i}>
            <NumberField label="Start" unit="s" min={0} value={o.start} onCommit={(v) => set('outages', node.outages.map((x, j) => (j === i ? { ...x, start: v ?? 0 } : x)))} />
            <NumberField label="Length" unit="s" min={0.001} value={o.duration} onCommit={(v) => set('outages', node.outages.map((x, j) => (j === i ? { ...x, duration: v ?? 1 } : x)))} />
            <NumberField label="Workers up" integer min={0} max={node.workers - 1} value={o.workers} onCommit={(v) => set('outages', node.outages.map((x, j) => (j === i ? { ...x, workers: v ?? 0 } : x)))} />
            <button className="icon" aria-label="Remove outage" onClick={() => set('outages', node.outages.length > 1 ? node.outages.filter((_, j) => j !== i) : undefined)}>
              ✕
            </button>
          </div>
        ))}
        <button className="link" onClick={() => set('outages', [...node.outages, { start: Math.round(config.duration / 4), duration: 30, workers: 0 }])}>
          + Add outage
        </button>
      </div>

      <DeleteButton
        label={`Delete ${name}`}
        problem={deleteNodeProblem(config, name)}
        onDelete={() => {
          onEdit((doc, cfg) => deleteNode(doc, cfg, name))
          onSelect(null)
        }}
      />
    </div>
  )
}

// --- Flows and their call trees ---

function FlowInspector({ name, config, onSelect, onEdit }: ItemProps) {
  const flow = config.flows[name]
  const root: Path = ['flows', name, 'request']
  const set = (path: Path, value: unknown) => onEdit((doc) => setValue(doc, path, value))

  return (
    <div className="inspector">
      <div className="inspector-head">
        <h3>Flow</h3>
      </div>
      <NameField
        value={name}
        taken={[...Object.keys(config.nodes), ...Object.keys(config.flows)]}
        onCommit={(to) => {
          onEdit((doc) => renameFlow(doc, name, to))
          onSelect({ kind: 'flow', name: to })
        }}
      />
      <div className="field-grid">
        <NumberField label="Rate" unit="/s" min={0.000001} value={flow.rate} onCommit={(v) => set(['flows', name, 'rate'], v ?? undefined)} />
        <label className="field">
          <span>Arrivals</span>
          <select value={flow.arrivals} onChange={(e) => set(['flows', name, 'arrivals'], e.target.value === 'poisson' ? undefined : 'constant')}>
            <option value="poisson">Random</option>
            <option value="constant">Evenly spaced</option>
          </select>
        </label>
      </div>

      <div className="subsection">
        <h4>Traffic spikes</h4>
        {flow.spikes.map((s, i) => (
          <div className="row-card spike" key={i}>
            <NumberField label="Start" unit="s" min={0} value={s.start} onCommit={(v) => set(['flows', name, 'spikes'], flow.spikes.map((x, j) => (j === i ? { ...x, start: v ?? 0 } : x)))} />
            <NumberField label="Length" unit="s" min={0.001} value={s.duration} onCommit={(v) => set(['flows', name, 'spikes'], flow.spikes.map((x, j) => (j === i ? { ...x, duration: v ?? 1 } : x)))} />
            <NumberField label="Traffic" unit="×" min={0.001} value={s.multiplier} onCommit={(v) => set(['flows', name, 'spikes'], flow.spikes.map((x, j) => (j === i ? { ...x, multiplier: v ?? 2 } : x)))} />
            <button className="icon" aria-label="Remove spike" onClick={() => set(['flows', name, 'spikes'], flow.spikes.length > 1 ? flow.spikes.filter((_, j) => j !== i) : undefined)}>
              ✕
            </button>
          </div>
        ))}
        <button className="link" onClick={() => set(['flows', name, 'spikes'], [...flow.spikes, { start: Math.round(config.duration / 3), duration: 60, multiplier: 2 }])}>
          + Add spike
        </button>
      </div>

      <div className="subsection">
        <h4>The user</h4>
        <div className="field-grid three">
          <NumberField label="Gives up after" unit="s" optional min={0.001} placeholder="never" value={flow.request.timeout} onCommit={(v) => set([...root, 'timeout'], v ?? undefined)} />
          <NumberField label="Retries" integer min={0} max={10} value={flow.request.retries} onCommit={(v) => set([...root, 'retries'], v ? v : undefined)} />
          <NumberField label="Backoff" unit="s" min={0} value={flow.request.backoff} onCommit={(v) => set([...root, 'backoff'], v ? v : undefined)} />
        </div>
      </div>

      <div className="subsection">
        <h4>What each request does</h4>
        <CallTree call={flow.request} path={root} config={config} onEdit={onEdit} isRoot />
      </div>

      <DeleteButton
        label={`Delete flow ${name}`}
        problem={null}
        onDelete={() => {
          onEdit((doc) => deleteFlow(doc, name))
          onSelect(null)
        }}
      />
    </div>
  )
}

function callSummary(c: CallSpec): string {
  const bits = []
  if (c.repeat > 1) bits.push(`×${c.repeat}`)
  if (c.probability < 1) bits.push(`${Math.round(c.probability * 100)}% of the time`)
  if (c.timeout != null) bits.push(`timeout ${c.timeout}s`)
  if (c.retries) bits.push(`retry ×${c.retries}`)
  if (c.circuit_breaker) bits.push('breaker')
  if (c.service_time != null) bits.push(`${c.service_time}s here`)
  return bits.join(' · ')
}

function CallTree({ call, path, config, onEdit, isRoot, kind }: { call: CallSpec; path: Path; config: GraphConfig; onEdit: (e: Edit) => void; isRoot?: boolean; kind?: 'calls' | 'then' }) {
  const [open, setOpen] = useState(false)
  const set = (field: string, value: unknown) => onEdit((doc) => setValue(doc, [...path, field], value))
  const summary = callSummary(isRoot ? { ...call, timeout: null, retries: 0 } : call)
  const firstNode = Object.keys(config.nodes)[0]

  return (
    <div className={`call${isRoot ? ' root' : ''}`}>
      <div className="call-row">
        {!isRoot && <span className={`call-kind ${kind}`} title={kind === 'calls' ? 'waits for the response' : "hands work on, doesn't wait"}>{kind === 'calls' ? '→' : '⇢'}</span>}
        <NodeSelect value={call.node} config={config} onChange={(v) => set('node', v)} />
        {summary && <span className="call-summary">{summary}</span>}
        <button className="icon" aria-expanded={open} aria-label={`Options for this call to ${call.node}`} onClick={() => setOpen(!open)}>
          ⋯
        </button>
        {!isRoot && (
          <button className="icon" aria-label={`Remove this call to ${call.node}`} onClick={() => onEdit((doc) => removePaths(doc, [path]))}>
            ✕
          </button>
        )}
      </div>
      {open && (
        <div className="call-options field-grid three">
          <NumberField label="Time here" unit="s" optional min={0.000001} placeholder="node's" value={call.service_time} onCommit={(v) => set('service_time', v ?? undefined)} />
          {!isRoot && <NumberField label="Repeat" unit="×" integer min={1} max={100} value={call.repeat} onCommit={(v) => set('repeat', v && v > 1 ? v : undefined)} />}
          {!isRoot && <PercentField label="How often" value={call.probability} onCommit={(v) => set('probability', v != null && v < 1 ? v : undefined)} />}
          {!isRoot && kind === 'calls' && <NumberField label="Timeout" unit="s" optional min={0.001} placeholder="none" value={call.timeout} onCommit={(v) => set('timeout', v ?? undefined)} />}
          {!isRoot && <NumberField label="Retries" integer min={0} max={10} value={call.retries} onCommit={(v) => set('retries', v ? v : undefined)} />}
          {!isRoot && <NumberField label="Backoff" unit="s" min={0} value={call.backoff} onCommit={(v) => set('backoff', v ? v : undefined)} />}
          {call.calls.length > 1 && (
            <label className="check-row">
              <input type="checkbox" checked={call.parallel} onChange={(e) => set('parallel', e.target.checked || undefined)} /> make its calls at once
            </label>
          )}
          {!isRoot && kind === 'calls' && (
            <label className="check-row">
              <input
                type="checkbox"
                checked={!!call.circuit_breaker}
                onChange={(e) => set('circuit_breaker', e.target.checked ? { failure_rate: 0.5, window: 20, cooldown: 5 } : undefined)}
              />{' '}
              circuit breaker
            </label>
          )}
        </div>
      )}
      <div className="call-children">
        {call.calls.map((c, i) => (
          <CallTree key={`c${i}`} call={c} path={[...path, 'calls', i]} config={config} onEdit={onEdit} kind="calls" />
        ))}
        {call.then.map((c, i) => (
          <CallTree key={`t${i}`} call={c} path={[...path, 'then', i]} config={config} onEdit={onEdit} kind="then" />
        ))}
        {(isRoot || open) && (
          <div className="call-add">
            <button className="link" onClick={() => onEdit((doc) => appendItem(doc, [...path, 'calls'], { node: firstNode }))}>
              + call from {call.node} (waits)
            </button>
            <button className="link" onClick={() => onEdit((doc) => appendItem(doc, [...path, 'then'], { node: firstNode }))}>
              + hand off (doesn't wait)
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

// --- Arrows ---

function EdgeInspector({ edgeId, config, onSelect, onEdit }: { edgeId: string; config: GraphConfig; onSelect: (s: Selection) => void; onEdit: (e: Edit) => void }) {
  const edge = collectEdges(config).find((e) => e.id === edgeId)!
  const from = edge.from.startsWith('flow:') ? `flow ${edge.from.slice(5)}` : edge.from
  const describe = (p: Path) => {
    if (p[0] === 'nodes') return `subscriber of ${p[1]}`
    return `in flow ${p[1]}`
  }
  return (
    <div className="inspector">
      <div className="inspector-head">
        <h3>
          {from} → {edge.to}
        </h3>
      </div>
      <p className="hint">{edge.kind === 'sync' ? 'The caller waits for the response.' : "Work is handed on; nobody waits for it."}</p>
      {edge.derived === 'cache' && (
        <p>
          Cache misses go to {edge.to}. Change the cache's <em>on a miss</em> node or hit ratio by selecting {edge.from}.
        </p>
      )}
      {edge.from.startsWith('flow:') && <p>Every request of this flow starts here. Change it in the flow's settings.</p>}
      {edge.derived !== 'cache' && !edge.from.startsWith('flow:') && (
        <>
          <p>This arrow stands for {edge.paths.length === 1 ? 'one call' : `${edge.paths.length} calls`}:</p>
          <ul className="path-list">
            {edge.paths.map((p, i) => (
              <li key={i}>
                {describe(p)}
                <button className="link danger" onClick={() => onEdit((doc) => removePaths(doc, [p]))} disabled={edge.derived === 'topic' && (config.nodes[edge.from]?.subscribers.length ?? 0) < 2}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
          <DeleteButton
            label="Remove the arrow"
            problem={edge.derived === 'topic' && (config.nodes[edge.from]?.subscribers.length ?? 0) <= edge.paths.length ? 'A topic needs at least one subscriber.' : null}
            onDelete={() => {
              onEdit((doc) => removePaths(doc, edge.paths))
              onSelect(null)
            }}
          />
        </>
      )}
    </div>
  )
}
