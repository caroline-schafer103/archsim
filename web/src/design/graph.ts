/** What the canvas draws: arrows between nodes, and where nodes go when the file doesn't say. */
import { percent } from '../format'
import type { CallSpec, GraphConfig, StageResults } from '../types'
import type { Path } from './doc'

export type EdgeKind = 'sync' | 'async'

export interface GraphEdge {
  id: string
  from: string // a node name, or `flow:<name>` for a flow's entry
  to: string
  kind: EdgeKind
  labels: string[] // e.g. '×10', '5% miss', 'parallel', 'retry ×2'
  paths: Path[] // the calls in the file this arrow stands for
  derived: 'cache' | 'topic' | null // drawn from a cache's backing or a topic's subscribers
}

/**
 * Every arrow, from the flows' call trees, cache misses, and topic subscribers.
 * Calls between the same two nodes share one arrow, labelled with how many
 * calls each request makes there and how often they happen.
 */
export function collectEdges(config: GraphConfig): GraphEdge[] {
  type Acc = GraphEdge & { count: number; probabilities: Set<string> }
  const edges = new Map<string, Acc>()
  const add = (
    from: string,
    to: string,
    kind: EdgeKind,
    call: { repeat?: number; probability?: number },
    opts: { extra?: string; path?: Path; derived?: 'cache' | 'topic' } = {},
  ) => {
    const id = `${from}>${to}>${kind}`
    const e = edges.get(id) ?? { id, from, to, kind, labels: [], paths: [], derived: null, count: 0, probabilities: new Set<string>() }
    // ×N means "N calls per request" at one place, not calls from different traffic added up.
    e.count = Math.max(e.count, call.repeat ?? 1)
    if ((call.probability ?? 1) < 1) e.probabilities.add(percent(call.probability!))
    if (opts.extra && !e.labels.includes(opts.extra)) e.labels.push(opts.extra)
    if (opts.path) e.paths.push(opts.path)
    if (opts.derived) e.derived = opts.derived
    edges.set(id, e)
  }
  const visited = new Set<string>()
  const expandNode = (name: string) => {
    // Caches and topics behave the same whoever calls them: draw their arrows once.
    if (visited.has(name)) return
    visited.add(name)
    const node = config.nodes[name]
    if (node?.type === 'cache' && node.backing) {
      add(name, node.backing, 'sync', { probability: 1 - (node.hit_ratio ?? 0) }, { extra: 'on a miss', derived: 'cache' })
      expandNode(node.backing)
    }
    if (node?.type === 'topic') {
      node.subscribers.forEach((sub, i) => {
        add(name, sub.node, 'async', sub, { derived: 'topic', path: ['nodes', name, 'subscribers', i] })
        walk(sub, ['nodes', name, 'subscribers', i])
      })
    }
  }
  const walk = (call: CallSpec, path: Path) => {
    expandNode(call.node)
    call.calls.forEach((c, i) => {
      const p = [...path, 'calls', i]
      add(call.node, c.node, 'sync', c, { extra: call.parallel ? 'parallel' : undefined, path: p })
      if (c.retries) add(call.node, c.node, 'sync', { repeat: 0 }, { extra: `retry ×${c.retries}` })
      if (c.circuit_breaker) add(call.node, c.node, 'sync', { repeat: 0 }, { extra: 'breaker' })
      walk(c, p)
    })
    call.then.forEach((c, i) => {
      const p = [...path, 'then', i]
      add(call.node, c.node, 'async', c, { path: p })
      walk(c, p)
    })
  }
  for (const [name, flow] of Object.entries(config.flows)) {
    const path = ['flows', name, 'request']
    add(`flow:${name}`, flow.request.node, 'sync', flow.request, {
      extra: flow.request.retries ? `retry ×${flow.request.retries}` : undefined,
      path,
    })
    walk(flow.request, path)
  }
  return [...edges.values()].map(({ count, probabilities, ...e }) => ({
    ...e,
    labels: [
      ...(count > 1 && !e.from.startsWith('flow:') ? [`×${count}`] : []),
      ...[...probabilities].map((p) => (e.labels.includes('on a miss') ? `${p} miss` : `${p} of the time`)),
      ...e.labels.filter((l) => !(l === 'on a miss' && probabilities.size)),
    ],
  }))
}

/** Nodes grouped into columns by their longest distance from a flow, ordered to reduce crossing lines. */
export function autoColumns(config: GraphConfig, edges: GraphEdge[]): string[][] {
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
  const unreached: string[] = []
  for (const name of names) {
    const d = depth.get(name)
    if (d === undefined) unreached.push(name)
    else (columns[d] ??= []).push(name)
  }
  // Nodes no flow reaches yet (e.g. just added) go in a column of their own, at the end.
  if (unreached.length) columns.push(unreached)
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

/** A sensible node for a new cache to fall back to: the deepest one, usually the database. */
export function defaultBacking(config: GraphConfig, exclude?: string): string | undefined {
  const edges = collectEdges(config)
  const columns = autoColumns(config, edges)
  const called = new Set(edges.map((e) => e.to))
  // Deepest column first; skip nodes nothing calls yet (just added).
  for (let c = columns.length - 1; c >= 0; c--) {
    const pick = columns[c].find((n) => n !== exclude && config.nodes[n]?.type === 'service' && called.has(n))
    if (pick) return pick
  }
  return Object.keys(config.nodes).find((n) => n !== exclude)
}

export const NODE_W = 180
export const FLOW_W = 140
const COL_GAP = 90
const ROW_GAP = 28
const ROW_H = 170

/** Positions for everything: saved ones from the file, the rest laid out in columns. */
export function positions(config: GraphConfig, edges: GraphEdge[]): Map<string, { x: number; y: number }> {
  const out = new Map<string, { x: number; y: number }>()
  const columns = autoColumns(config, edges)
  const flowNames = Object.keys(config.flows)
  flowNames.forEach((name, i) => out.set(`flow:${name}`, { x: 0, y: i * (ROW_H / 2 + ROW_GAP) + 40 }))
  columns.forEach((col, c) => {
    col.forEach((name, i) => out.set(name, { x: FLOW_W + COL_GAP + c * (NODE_W + COL_GAP), y: i * (ROW_H + ROW_GAP) }))
  })
  for (const [key, [x, y]] of Object.entries(config.layout ?? {})) {
    if (out.has(key)) out.set(key, { x, y })
  }
  return out
}

/** Signs of trouble at a node, most telling first. */
export function problems(s: StageResults): [string, number][] {
  const all: [string, number][] = [
    ['Wasted calls', s.wasted],
    ['Rejected', s.rejected],
    ['Circuit open', s.short_circuited],
    ['Retries in', s.retries],
    ['Errors', s.errors],
  ]
  return all.filter(([, n]) => n > 0)
}
