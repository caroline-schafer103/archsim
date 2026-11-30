import { count, percent, rate, seconds } from '../format'
import type { CallSpec, GraphConfig, SimResults, StageResults } from '../types'

interface Props {
  config: GraphConfig
  result: SimResults | null // the run to annotate the diagram with
}

type EdgeKind = 'sync' | 'async'
interface Edge {
  from: string // a node name, or `flow:<name>` for a flow's entry
  to: string
  kind: EdgeKind
}

const NODE_W = 196
const NODE_H = 150
const FLOW_W = 150
const FLOW_H = 70
const COL_GAP = 64
const ROW_GAP = 16

/**
 * Read-only diagram of a graph: flows on the left, nodes in columns by how
 * deep in the call tree they sit. Solid arrows wait for a response, dashed
 * ones don't. The bottleneck and the chain of waiting that leads to it are
 * highlighted.
 */
export function GraphDiagram({ config, result }: Props) {
  const edges = collectEdges(config)
  const columns = layout(config, edges)
  const b = result?.bottleneck ?? null
  const blamed = new Set((b?.chain ?? []).map((s) => `${s.node}>${s.waits_on}`))
  const pilesUpAt = b?.chain[0]?.node

  // Positions: column 0 holds the flows, then one column per layer of nodes.
  const pos = new Map<string, { x: number; y: number; w: number; h: number }>()
  const flowNames = Object.keys(config.flows)
  const heights = [
    flowNames.length * (FLOW_H + ROW_GAP) - ROW_GAP,
    ...columns.map((col) => col.length * (NODE_H + ROW_GAP) - ROW_GAP),
  ]
  const height = Math.max(...heights)
  flowNames.forEach((name, i) => {
    const top = (height - heights[0]) / 2
    pos.set(`flow:${name}`, { x: 0, y: top + i * (FLOW_H + ROW_GAP), w: FLOW_W, h: FLOW_H })
  })
  columns.forEach((col, c) => {
    const top = (height - heights[c + 1]) / 2
    const x = FLOW_W + COL_GAP + c * (NODE_W + COL_GAP)
    col.forEach((name, i) => pos.set(name, { x, y: top + i * (NODE_H + ROW_GAP), w: NODE_W, h: NODE_H }))
  })
  const width = FLOW_W + columns.length * (NODE_W + COL_GAP)

  return (
    <div className="graph">
      <div className="graph-scroll">
        <div className="graph-canvas" style={{ width, height }} role="list" aria-label="Architecture">
          <svg className="graph-edges" width={width} height={height} aria-hidden>
            <defs>
              {(['plain', 'blame'] as const).map((k) => (
                <marker key={k} id={`arrow-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                  <path d="M0 0L10 5L0 10z" fill={k === 'blame' ? 'var(--status-serious)' : 'var(--text-muted)'} />
                </marker>
              ))}
            </defs>
            {edges.map((e) => {
              const a = pos.get(e.from)!
              const z = pos.get(e.to)!
              const hot = blamed.has(`${e.from}>${e.to}`)
              const x1 = a.x + a.w
              const y1 = a.y + a.h / 2
              const x2 = z.x - 2
              const y2 = z.y + z.h / 2
              const bend = Math.max(30, Math.abs(x2 - x1) / 2)
              const backwards = x2 <= x1
              const d = backwards
                ? `M${x1},${y1} C${x1 + 60},${y1 - 90} ${x2 - 60},${y2 - 90} ${x2},${y2}`
                : `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`
              return (
                <path
                  key={`${e.from}>${e.to}>${e.kind}`}
                  d={d}
                  className={`edge ${e.kind}${hot ? ' blame' : ''}`}
                  markerEnd={`url(#arrow-${hot ? 'blame' : 'plain'})`}
                />
              )
            })}
          </svg>

          {flowNames.map((name) => {
            const flow = config.flows[name]
            const stats = result?.flows.find((f) => f.name === name)
            const peak = Math.max(1, ...flow.spikes.map((s) => s.multiplier))
            const p = pos.get(`flow:${name}`)!
            return (
              <div key={name} className="graph-flow" role="listitem" style={{ left: p.x, top: p.y, width: p.w, height: p.h }}>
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
              </div>
            )
          })}

          {columns.flat().map((name) => {
            const node = config.nodes[name]
            const stats = result?.stages.find((s) => s.name === name)
            const isCause = b?.stage === name
            const p = pos.get(name)!
            return (
              <div
                key={name}
                className={`graph-node${isCause ? ' bottleneck' : ''}${pilesUpAt === name ? ' piles-up' : ''}`}
                role="listitem"
                style={{ left: p.x, top: p.y, width: p.w, height: p.h }}
              >
                <div className="node-head">
                  <div className="node-label">{name}</div>
                  {isCause && (
                    <span className="badge serious">
                      <span aria-hidden>▲</span> Bottleneck
                    </span>
                  )}
                  {pilesUpAt === name && !isCause && <span className="badge warning">Queues here</span>}
                </div>
                <div className="node-meta">
                  {node.workers} workers × {seconds(node.service_time)}
                </div>
                {stats ? <NodeStats stats={stats} /> : <div className="node-meta">run to see results</div>}
              </div>
            )
          })}
        </div>
      </div>
      <div className="graph-legend">
        <span>
          <svg width="28" height="8" aria-hidden>
            <path d="M0 4h26" className="edge sync" />
          </svg>
          waits for the response
        </span>
        <span>
          <svg width="28" height="8" aria-hidden>
            <path d="M0 4h26" className="edge async" />
          </svg>
          hands work on, doesn't wait
        </span>
        <span>
          <span className="meter-key working" /> working
        </span>
        <span>
          <span className="meter-key waiting" /> waiting on calls
        </span>
      </div>
    </div>
  )
}

function NodeStats({ stats }: { stats: StageResults }) {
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
      {stats.wasted > 0 && (
        <div className="stat-line bad">
          <span>Wasted calls</span>
          <strong>{count(stats.wasted)}</strong>
        </div>
      )}
    </div>
  )
}

function collectEdges(config: GraphConfig): Edge[] {
  const seen = new Map<string, Edge>()
  const add = (e: Edge) => seen.set(`${e.from}>${e.to}>${e.kind}`, e)
  const walk = (call: CallSpec) => {
    for (const c of call.calls) {
      add({ from: call.node, to: c.node, kind: 'sync' })
      walk(c)
    }
    for (const c of call.then) {
      add({ from: call.node, to: c.node, kind: 'async' })
      walk(c)
    }
  }
  for (const [name, flow] of Object.entries(config.flows)) {
    add({ from: `flow:${name}`, to: flow.request.node, kind: 'sync' })
    walk(flow.request)
  }
  return [...seen.values()]
}

/** Nodes grouped into columns by their longest distance from a flow, ordered to reduce crossing lines. */
function layout(config: GraphConfig, edges: Edge[]): string[][] {
  const names = Object.keys(config.nodes)
  const depth = new Map<string, number>()
  for (const e of edges) if (e.from.startsWith('flow:')) depth.set(e.to, 0)
  // Longest path, capped so a cycle can't loop forever.
  for (let pass = 0; pass < names.length; pass++) {
    let changed = false
    for (const e of edges) {
      if (e.from.startsWith('flow:') || e.from === e.to) continue
      const d = (depth.get(e.from) ?? 0) + 1
      if (depth.has(e.from) && d > (depth.get(e.to) ?? -1) && d < names.length) {
        depth.set(e.to, d)
        changed = true
      }
    }
    if (!changed) break
  }
  const columns: string[][] = []
  for (const name of names) {
    const d = depth.get(name) ?? 0 // nodes no flow reaches go first
    ;(columns[d] ??= []).push(name)
  }
  // Order each column by the average row of whatever points at it.
  const row = new Map<string, number>()
  Object.keys(config.flows).forEach((f, i) => row.set(`flow:${f}`, i))
  columns.forEach((col) => {
    const score = (n: string) => {
      const parents = edges.filter((e) => e.to === n && row.has(e.from)).map((e) => row.get(e.from)!)
      return parents.length ? parents.reduce((a, b) => a + b, 0) / parents.length : Infinity
    }
    col.sort((a, b) => score(a) - score(b))
    col.forEach((n, i) => row.set(n, i))
  })
  return columns.filter((c) => c && c.length)
}
