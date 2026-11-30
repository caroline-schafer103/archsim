import { useEffect, useRef, useState } from 'react'
import { clock, count, percent, rate, seconds } from '../format'

import { failedCount, isOverloaded, type CallSpec, type GraphConfig, type SimResults, type StageResults } from '../types'

interface Props {
  config: GraphConfig
  result: SimResults | null // the run to annotate the diagram with
}

type EdgeKind = 'sync' | 'async'
interface Edge {
  from: string // a node name, or `flow:<name>` for a flow's entry
  to: string
  kind: EdgeKind
  labels: string[] // e.g. '×10', '5% miss', 'parallel'
}

const NODE_W = 172
const NODE_BASE_H = 132 // name, meta, busy meter, peak queue
const LINE_H = 19 // each extra line: an outage, a wrapped cache label, a problem count
const FLOW_W = 128
const FLOW_H = 70
const MIN_COL_GAP = 58
const LABEL_CHAR_W = 6.2 // roughly, at the edge label's 11px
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
  // Cards share one height, tall enough for the busiest card; gaps fit the longest arrow label.
  const extraLines = Math.max(
    1,
    ...Object.entries(config.nodes).map(([name, n]) => {
      const stats = result?.stages.find((s) => s.name === name)
      return n.outages.length + (n.type === 'cache' ? 1 : 0) + (stats ? Math.min(2, problems(stats).length) : 0)
    }),
  )
  const NODE_H = NODE_BASE_H + LINE_H * extraLines
  const longestLabel = Math.max(0, ...edges.map((e) => e.labels.join(' · ').length))
  const COL_GAP = Math.max(MIN_COL_GAP, Math.ceil(longestLabel * LABEL_CHAR_W) + 24)
  const found = result?.bottleneck ?? null
  const b = found && isOverloaded(found, result ? failedCount(result) : 0) ? found : null // a calm system has no badge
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

  // Shrink a wide diagram to fit the panel rather than scrolling it.
  const box = useRef<HTMLDivElement>(null)
  const [available, setAvailable] = useState(width)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const observer = new ResizeObserver(([entry]) => setAvailable(entry.contentRect.width))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const scale = Math.max(0.7, Math.min(1, available / width))

  return (
    <div className="graph">
      <div className="graph-scroll" ref={box} style={{ height: height * scale + 8 }}>
        <div
          className="graph-canvas"
          style={{ width, height, transform: `scale(${scale})`, transformOrigin: 'top left' }}
          role="list"
          aria-label="Architecture"
        >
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
              const label = e.labels.join(' · ')
              return (
                <g key={`${e.from}>${e.to}>${e.kind}`}>
                  <path d={d} className={`edge ${e.kind}${hot ? ' blame' : ''}`} markerEnd={`url(#arrow-${hot ? 'blame' : 'plain'})`} />
                  {label && (
                    // Near the arrowhead, so labels on edges into one node don't collide at the midpoint.
                    <text
                      x={(x1 + x2) / 2}
                      y={backwards ? Math.min(y1, y2) - 70 : (y1 + y2) / 2 - 7}
                      className="edge-label"
                      textAnchor="middle"
                    >
                      {label}
                    </text>
                  )}
                </g>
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
                  {node.type === 'cache' && <span className="node-type">cache · {percent(node.hit_ratio ?? 0)} hits · </span>}
                  {node.type === 'topic' && <span className="node-type">topic · </span>}
                  {node.workers} workers × {seconds(node.service_time)}
                </div>
                {node.outages.map((o, i) => (
                  <div className="node-outage" key={i}>
                    {o.workers ? 'Outage' : 'Down'} {clock(o.start)}–{clock(o.start + o.duration)}
                    {o.workers ? `: ${o.workers} up` : ''}
                  </div>
                ))}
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
      {problems(stats)
        .slice(0, 2) // the card has room for two; the table below has them all
        .map(([label, n]) => (
          <div className="stat-line bad" key={label}>
            <span>{label}</span>
            <strong>{count(n)}</strong>
          </div>
        ))}
    </div>
  )
}

/**
 * Every arrow in the diagram, from the flows' call trees, cache misses, and
 * topic subscribers. Calls between the same two nodes share one arrow, labelled
 * with how many calls each request makes there and how often they happen.
 */
/** Signs of trouble at a node, most telling first. */
function problems(s: StageResults): [string, number][] {
  const all: [string, number][] = [
    ['Wasted calls', s.wasted],
    ['Rejected', s.rejected],
    ['Circuit open', s.short_circuited],
    ['Retries in', s.retries],
    ['Errors', s.errors],
  ]
  return all.filter(([, n]) => n > 0)
}

function collectEdges(config: GraphConfig): Edge[] {
  const edges = new Map<string, Edge & { count: number; probabilities: Set<string> }>()
  const add = (from: string, to: string, kind: EdgeKind, call: { repeat?: number; probability?: number }, extra?: string) => {
    const key = `${from}>${to}>${kind}`
    const e = edges.get(key) ?? { from, to, kind, labels: [], count: 0, probabilities: new Set<string>() }
    e.count += call.repeat ?? 1
    if ((call.probability ?? 1) < 1) e.probabilities.add(percent(call.probability!))
    if (extra && !e.labels.includes(extra)) e.labels.push(extra)
    edges.set(key, e)
  }
  const visited = new Set<string>()
  const expandNode = (name: string) => {
    // Caches and topics behave the same whoever calls them: draw their arrows once.
    if (visited.has(name)) return
    visited.add(name)
    const node = config.nodes[name]
    if (node?.type === 'cache' && node.backing) {
      add(name, node.backing, 'sync', { probability: 1 - (node.hit_ratio ?? 0) }, 'on a miss')
      expandNode(node.backing)
    }
    if (node?.type === 'topic') {
      for (const sub of node.subscribers) {
        add(name, sub.node, 'async', sub)
        walk(sub)
      }
    }
  }
  const walk = (call: CallSpec) => {
    expandNode(call.node)
    for (const c of call.calls) {
      add(call.node, c.node, 'sync', c, call.parallel ? 'parallel' : undefined)
      if (c.retries) add(call.node, c.node, 'sync', { repeat: 0 }, `retry ×${c.retries}`)
      if (c.circuit_breaker) add(call.node, c.node, 'sync', { repeat: 0 }, 'breaker')
      walk(c)
    }
    for (const c of call.then) {
      add(call.node, c.node, 'async', c)
      walk(c)
    }
  }
  for (const [name, flow] of Object.entries(config.flows)) {
    add(`flow:${name}`, flow.request.node, 'sync', flow.request, flow.request.retries ? `retry ×${flow.request.retries}` : undefined)
    walk(flow.request)
  }
  return [...edges.values()].map(({ count, probabilities, ...e }) => ({
    ...e,
    labels: [
      ...(count > 1 && !e.from.startsWith('flow:') ? [`×${count}`] : []),
      // (retry and breaker labels were added with a count of 0, so they don't change ×N)
      ...[...probabilities].map((p) => (e.labels.includes('on a miss') ? `${p} miss` : `${p} of the time`)),
      ...e.labels.filter((l) => !(l === 'on a miss' && probabilities.size)),
    ],
  }))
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
