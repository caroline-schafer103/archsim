import {
  Background,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  getBezierPath,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeProps,
  type Node as FlowNode,
  type NodeProps,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { useEffect, useMemo, useState } from 'react'
import type { Document } from 'yaml'
import { appendItem, callPaths, remove, setValue, uniqueName, type Path } from '../design/doc'
import { FLOW_W, NODE_W, collectEdges, defaultBacking, positions, problems, type GraphEdge } from '../design/graph'
import { estimateLoad, type NodeLoad } from '../design/load'
import { clock, count, percent, rate, seconds } from '../format'
import { failedCount, isOverloaded, type Flow, type FlowResults, type GraphConfig, type Node, type SimResults, type StageResults } from '../types'

export type Selection = { kind: 'node' | 'flow'; name: string } | { kind: 'edge'; id: string } | null

export type Edit = (doc: Document, config: GraphConfig) => void

interface Props {
  advanced: boolean // show topics, async hand-offs and failure details
  config: GraphConfig
  result: SimResults | null // the run to annotate the canvas with, or null when edits made it stale
  selection: Selection
  onSelect: (s: Selection) => void
  onEdit: (edit: Edit) => void
}

/** The editable architecture: drag to move, drag from a node's right edge to another node to add a call. */
export function Canvas(props: Props) {
  return (
    <ReactFlowProvider>
      <CanvasInner {...props} />
    </ReactFlowProvider>
  )
}

type CardData = {
  name: string
  node: Node
  load: NodeLoad | null
  advanced: boolean
  stats: StageResults | null
  cause: boolean
  pilesUp: boolean
}
type FlowData = { name: string; flow: Flow; stats: FlowResults | null }
type CallEdgeData = { kind: GraphEdge['kind']; labels: string[]; hot: boolean }

const nodeTypes = { component: ComponentCard, flow: FlowCard }
const edgeTypes = { call: CallEdge }

function CanvasInner({ advanced, config, result, selection, onSelect, onEdit }: Props) {
  const edges = useMemo(() => collectEdges(config), [config])
  const loads = useMemo(() => estimateLoad(config), [config])
  const pos = useMemo(() => positions(config, edges), [config, edges])
  const found = result?.bottleneck ?? null
  const b = found && isOverloaded(found, result ? failedCount(result) : 0) ? found : null
  const blamed = new Set((b?.chain ?? []).map((s) => `${s.node}>${s.waits_on}`))
  const [connecting, setConnecting] = useState<{ from: string; to: string } | null>(null)

  const built: FlowNode[] = useMemo(
    () => [
      ...Object.entries(config.flows).map(([name, flow]) => ({
        id: `flow:${name}`,
        type: 'flow',
        position: pos.get(`flow:${name}`)!,
        selected: selection?.kind === 'flow' && selection.name === name,
        data: { name, flow, stats: result?.flows.find((f) => f.name === name) ?? null } satisfies FlowData,
      })),
      ...Object.entries(config.nodes).map(([name, node]) => ({
        id: name,
        type: 'component',
        position: pos.get(name)!,
        selected: selection?.kind === 'node' && selection.name === name,
        data: {
          name,
          node,
          load: loads[name] ?? null,
          advanced,
          stats: result?.stages.find((s) => s.name === name) ?? null,
          cause: b?.stage === name,
          pilesUp: b?.chain[0]?.node === name && b.stage !== name,
        } satisfies CardData,
      })),
    ],
    [config, pos, result, selection, b, loads, advanced],
  )
  // React Flow owns positions while dragging; the file gets them when the drag ends.
  const [nodes, setNodes, onNodesChange] = useNodesState(built)
  useEffect(() => setNodes(built), [built, setNodes])

  // When cards are added or removed, fit them all in view so a new one isn't off-screen.
  const { fitView } = useReactFlow()
  const ids = built.map((n) => n.id).join(',')
  useEffect(() => {
    const frame = requestAnimationFrame(() => void fitView({ padding: 0.15, maxZoom: 1, duration: 200 }))
    return () => cancelAnimationFrame(frame)
  }, [ids, fitView])

  const flowEdges: Edge[] = edges.map((e) => {
    const hot = blamed.has(`${e.from}>${e.to}`)
    const color = hot ? 'var(--status-serious)' : 'var(--text-muted)'
    return {
      id: e.id,
      source: e.from,
      target: e.to,
      type: 'call',
      selected: selection?.kind === 'edge' && selection.id === e.id,
      markerEnd: { type: MarkerType.ArrowClosed, color, width: 16, height: 16 },
      data: { kind: e.kind, labels: e.labels, hot } satisfies CallEdgeData,
    }
  })

  const saveLayout = () => {
    // Write every position, so the whole layout stays put from now on.
    onEdit((doc) => {
      const layout: Record<string, [number, number]> = {}
      for (const n of nodes) layout[n.id] = [Math.round(n.position.x), Math.round(n.position.y)]
      setValue(doc, ['layout'], layout)
    })
  }

  const add = (type: 'server' | 'database' | 'cache' | 'topic' | 'flow') => {
    const taken = new Set([...Object.keys(config.nodes), ...Object.keys(config.flows)])
    const services = Object.entries(config.nodes).filter(([, n]) => n.type === 'service').map(([n]) => n)
    const right = Math.max(0, ...nodes.map((n) => n.position.x)) + NODE_W + 60
    if (type === 'flow') {
      const first = Object.keys(config.nodes)[0]
      if (!first) return
      const name = uniqueName('traffic', taken)
      onEdit((doc) => {
        setValue(doc, ['flows', name], { rate: 100, request: { node: first } })
      })
      onSelect({ kind: 'flow', name })
      return
    }
    const name = uniqueName(type === 'database' ? 'db' : type, taken)
    const spec: Record<string, unknown> =
      type === 'server'
        ? { workers: 25, service_time: 0.005 }
        : type === 'database'
          ? { workers: 25, service_time: 0.02 }
          : type === 'cache'
          ? { type: 'cache', workers: 25, service_time: 0.001, hit_ratio: 0.8, backing: defaultBacking(config) }
          : { type: 'topic', subscribers: [{ node: services[0] ?? Object.keys(config.nodes)[0] }] }
    if ((type === 'cache' || type === 'topic') && !Object.keys(config.nodes).length) return
    onEdit((doc) => {
      setValue(doc, ['nodes', name], spec)
      if (doc.hasIn(['layout'])) setValue(doc, ['layout', name], [Math.round(right), 0])
    })
    onSelect({ kind: 'node', name })
  }

  return (
    <div className="canvas-wrap">
      <div className="canvas-toolbar" role="toolbar" aria-label="Add to the design">
        <button onClick={() => add('server')}>+ Server</button>
        <button onClick={() => add('database')}>+ Database</button>
        <button onClick={() => add('cache')}>+ Cache</button>
        {advanced && <button onClick={() => add('topic')}>+ Topic</button>}
        <button onClick={() => add('flow')}>+ Traffic</button>
        <span className="toolbar-gap" />
        <button className="link" onClick={() => onEdit((doc) => remove(doc, ['layout']))} title="Forget saved positions and lay out automatically">
          Tidy up
        </button>
      </div>
      <div className="canvas">
        <ReactFlow
          nodes={nodes}
          edges={flowEdges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodesChange={onNodesChange}
          onNodeDragStop={saveLayout}
          onConnect={(c: Connection) => c.source && c.target && c.source !== c.target && setConnecting({ from: c.source, to: c.target })}
          onNodeClick={(_, n) => onSelect(n.id.startsWith('flow:') ? { kind: 'flow', name: n.id.slice(5) } : { kind: 'node', name: n.id })}
          onEdgeClick={(_, e) => onSelect({ kind: 'edge', id: e.id })}
          onPaneClick={() => onSelect(null)}
          deleteKeyCode={null}
          fitView
          fitViewOptions={{ padding: 0.15, maxZoom: 1 }}
          minZoom={0.3}
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={20} size={1} color="var(--grid)" />
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>
      <div className="graph-legend">
        <span>
          <svg width="28" height="8" aria-hidden>
            <path d="M0 4h26" className="edge sync" />
          </svg>
          waits for the response
        </span>
        {advanced && (
          <span>
            <svg width="28" height="8" aria-hidden>
              <path d="M0 4h26" className="edge async" />
            </svg>
            hands work on, doesn't wait
          </span>
        )}
        <span>
          <span className="meter-key working" /> working
        </span>
        <span>
          <span className="meter-key waiting" /> waiting for another component
        </span>
        <span>To connect two cards, drag from the dot on one card's right edge to another card.</span>
      </div>
      {connecting && (
        <ConnectDialog
          advanced={advanced}
          config={config}
          from={connecting.from}
          to={connecting.to}
          onCancel={() => setConnecting(null)}
          onDone={(edit) => {
            onEdit(edit)
            setConnecting(null)
          }}
        />
      )}
    </div>
  )
}

// --- Cards ---

function ComponentCard({ data, selected }: NodeProps<FlowNode<CardData>>) {
  const { name, node, load, advanced, stats, cause, pilesUp } = data
  return (
    <div
      className={`graph-node${cause ? ' bottleneck' : ''}${pilesUp ? ' piles-up' : ''}${selected ? ' selected' : ''}`}
      style={{ width: NODE_W }}
    >
      <Handle type="target" position={Position.Left} />
      <div className="node-head">
        <div className="node-label">{name}</div>
        {cause && (
          <span className="badge serious">
            <span aria-hidden>▲</span> Bottleneck
          </span>
        )}
        {pilesUp && <span className="badge warning">Queues here</span>}
      </div>
      <div className="node-meta">
        {node.type === 'cache' && <span className="node-type">cache · {percent(node.hit_ratio ?? 0)} hits · </span>}
        {node.type === 'topic' && <span className="node-type">topic · </span>}
        {node.workers} at once × {seconds(node.service_time)}
      </div>
      {node.outages.map((o, i) => (
        <div className="node-outage" key={i}>
          {o.workers ? 'Outage' : 'Down'} {clock(o.start)}–{clock(o.start + o.duration)}
          {o.workers ? `: ${o.workers} up` : ''}
        </div>
      ))}
      {stats ? <NodeStats stats={stats} advanced={advanced} /> : load && <LoadEstimate load={load} />}
      {load && load.peakBusy > 1 && load.peakBusy > load.busy + 0.005 && (
        <div className="stat-line bad">
          <span>Spike: needs</span>
          <strong>{percent(load.peakBusy)}</strong>
        </div>
      )}
      <Handle type="source" position={Position.Right} />
    </div>
  )
}

/** Before running: expected load from the design alone. */
function LoadEstimate({ load }: { load: NodeLoad }) {
  const over = load.busy > 1
  return (
    <div className="node-stats">
      <div className={`stat-line${over ? ' bad' : ''}`}>
        <span>Expected load</span>
        <strong>{percent(load.busy)}</strong>
      </div>
      <div className="meter-track" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(load.busy * 100)} aria-label="Expected load">
        <div className={`meter-fill${over ? ' over' : ' estimate'}`} style={{ width: `${Math.min(100, load.busy * 100)}%` }} />
      </div>
      <div className="stat-line">
        <span>{rate(load.rate)} in</span>
        <strong>max {rate(load.capacity)}</strong>
      </div>
    </div>
  )
}

function NodeStats({ stats, advanced }: { stats: StageResults; advanced: boolean }) {
  const working = Math.max(0, stats.utilization - stats.waiting_utilization)
  return (
    <div className="node-stats">
      <div className="stat-line">
        <span>Busy</span>
        <strong>{percent(stats.utilization)}</strong>
      </div>
      <div
        className="meter-track"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(stats.utilization * 100)}
        aria-label={`Busy: ${percent(working)} working, ${percent(stats.waiting_utilization)} waiting on calls`}
      >
        <div className="meter-fill" style={{ width: `${Math.min(100, working * 100)}%` }} />
        <div className="meter-fill waiting" style={{ width: `${Math.min(100, stats.waiting_utilization * 100)}%` }} />
      </div>
      <div className="stat-line">
        <span>Peak queue</span>
        <strong>{count(stats.max_queue_depth)}</strong>
      </div>
      {problems(stats)
        .filter(([label]) => advanced || label === 'Wasted calls')
        .slice(0, 2) // the table below has them all
        .map(([label, n]) => (
          <div className="stat-line bad" key={label}>
            <span>{label}</span>
            <strong>{count(n)}</strong>
          </div>
        ))}
    </div>
  )
}

function FlowCard({ data, selected }: NodeProps<FlowNode<FlowData>>) {
  const { name, flow, stats } = data
  const peak = Math.max(1, ...flow.spikes.map((s) => s.multiplier))
  return (
    <div className={`graph-flow${selected ? ' selected' : ''}`} style={{ width: FLOW_W }}>
      <div className="node-label">{name}</div>
      <div className="node-meta">
        {rate(flow.rate)}
        {peak > 1 && `, peaks ${rate(flow.rate * peak)}`}
      </div>
      {stats && (
        <div className={`flow-stat${stats.failed ? ' bad' : ''}`}>
          {stats.failed ? `${percent(stats.failed / Math.max(1, stats.generated))} failed` : `P95 ${seconds(stats.p95_response_latency)}`}
        </div>
      )}
      <Handle type="source" position={Position.Right} />
    </div>
  )
}

function CallEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, markerEnd, data, selected }: EdgeProps<Edge<CallEdgeData>>) {
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition })
  const label = data?.labels.join(' · ')
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        className={`edge ${data?.kind}${data?.hot ? ' blame' : ''}${selected ? ' selected' : ''}`}
        interactionWidth={16}
      />
      {label && (
        <EdgeLabelRenderer>
          <div className="edge-label-html" style={{ transform: `translate(-50%, -100%) translate(${labelX}px, ${labelY - 4}px)` }}>
            {label}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  )
}

// --- Connecting two cards ---

interface ConnectProps {
  advanced: boolean
  config: GraphConfig
  from: string
  to: string
  onCancel: () => void
  onDone: (edit: Edit) => void
}

/** Where does the new call go? A node can be called from several flows, so ask. */
function ConnectDialog({ advanced, config, from, to, onCancel, onDone }: ConnectProps) {
  const fromFlow = from.startsWith('flow:') ? from.slice(5) : null
  const source = fromFlow ? null : config.nodes[from]
  // Only places that don't already make this call: no duplicates.
  const already = (p: Path) => {
    let call: unknown = config as unknown
    for (const k of p) call = (call as Record<string | number, unknown>)?.[k]
    const c = call as { calls?: { node: string }[]; then?: { node: string }[] } | undefined
    return [...(c?.calls ?? []), ...(c?.then ?? [])].some((x) => x.node === to)
  }
  const allPlaces = fromFlow ? [] : callPaths(config, from)
  const places = allPlaces.filter((p) => !already(p))
  const [chosen, setChosen] = useState<Set<number>>(() => new Set(places.map((_, i) => i)))
  const [kind, setKind] = useState<'calls' | 'then'>('calls')

  const describe = (p: Path) => {
    if (p[0] === 'nodes') return `messages from topic ${p[1]}`
    const steps: string[] = []
    let call: unknown = config.flows[p[1] as string]
    for (const k of p.slice(2)) {
      call = (call as Record<string | number, unknown>)[k]
      if (call && typeof call === 'object' && 'node' in call) steps.push((call as { node: string }).node)
    }
    return `${p[1]}: ${steps.join(' → ')}`
  }

  let body: React.ReactNode
  let action: (() => void) | null = null
  if (fromFlow) {
    body = (
      <p>
        Send <strong>{fromFlow}</strong> traffic to <strong>{to}</strong> first, instead of{' '}
        {config.flows[fromFlow]?.request.node}? Everything it does after that stays the same.
      </p>
    )
    action = () => onDone((doc) => setValue(doc, ['flows', fromFlow, 'request', 'node'], to))
  } else if (source?.type === 'cache') {
    body = (
      <p>
        Make <strong>{to}</strong> where cache <strong>{from}</strong> goes on a miss (instead of {source.backing})?
      </p>
    )
    action = () => onDone((doc) => setValue(doc, ['nodes', from, 'backing'], to))
  } else if (source?.type === 'topic') {
    body = (
      <p>
        Subscribe <strong>{to}</strong> to topic <strong>{from}</strong>? It will get a copy of every message.
      </p>
    )
    action = () => onDone((doc) => appendItem(doc, ['nodes', from, 'subscribers'], { node: to }))
  } else if (allPlaces.length && !places.length) {
    body = (
      <p>
        <strong>{from}</strong> already calls <strong>{to}</strong> for all the traffic that reaches it.
      </p>
    )
  } else if (!places.length) {
    body = (
      <p>
        No traffic reaches <strong>{from}</strong> yet, so nothing would make this call. Connect some traffic (or another
        component) to {from} first.
      </p>
    )
  } else {
    body = (
      <>
        <p>
          <strong>{from}</strong> will call <strong>{to}</strong>
          {advanced ? ':' : ' and wait for its answer.'}
        </p>
        {advanced && (
          <div className="choice-row" role="radiogroup" aria-label="Kind of call">
            <label>
              <input type="radio" checked={kind === 'calls'} onChange={() => setKind('calls')} /> waits for the response
            </label>
            <label>
              <input type="radio" checked={kind === 'then'} onChange={() => setKind('then')} /> hands work on, doesn't wait
            </label>
          </div>
        )}
        {places.length > 1 && <p className="hint">{from} is reached in more than one way. Add the call for:</p>}
        {places.length > 1 &&
          places.map((p, i) => (
            <label className="check-row" key={i}>
              <input
                type="checkbox"
                checked={chosen.has(i)}
                onChange={() => {
                  const next = new Set(chosen)
                  if (next.has(i)) next.delete(i)
                  else next.add(i)
                  setChosen(next)
                }}
              />{' '}
              {describe(p)}
            </label>
          ))}
      </>
    )
    action = chosen.size
      ? () =>
          onDone((doc) => {
            places.forEach((p, i) => chosen.has(i) && appendItem(doc, [...p, kind], { node: to }))
          })
      : null
  }

  return (
    <div className="dialog-backdrop" onClick={onCancel}>
      <div className="dialog" role="dialog" aria-modal aria-label="Connect" onClick={(e) => e.stopPropagation()}>
        {body}
        <div className="dialog-actions">
          <button onClick={onCancel}>{action ? 'Cancel' : 'Close'}</button>
          {action && (
            <button className="primary" onClick={action} autoFocus>
              {fromFlow ? 'Change' : 'Add'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
