/**
 * A design is its YAML text. The canvas and inspector edit that text through
 * a YAML document, so comments and the parts nobody touched survive, and the
 * text editor and the canvas always show the same thing.
 */
import { isMap, isScalar, isSeq, parseDocument, visit, type Document } from 'yaml'
import type { CallSpec, Flow, GraphConfig, Node } from '../types'

export type Path = (string | number)[]

export interface Parsed {
  config: GraphConfig | null // filled in with defaults, good enough to draw; the API does the real validation
  error: string | null
}

export function parseDesign(text: string): Parsed {
  const doc = parseDocument(text)
  if (doc.errors.length) {
    const e = doc.errors[0]
    const line = e.linePos?.[0]?.line
    return { config: null, error: `${line ? `Line ${line}: ` : ''}${e.message.split('\n')[0]}` }
  }
  const data = doc.toJS() as Record<string, unknown> | null
  if (!data || typeof data !== 'object' || !('nodes' in data)) {
    return { config: null, error: "A design needs 'nodes' and 'flows'." }
  }
  return { config: normalize(data), error: null }
}

/** Apply an edit to the YAML text. Returns the text unchanged if it doesn't parse. */
export function editDesign(text: string, edit: (doc: Document) => void): string {
  const doc = parseDocument(text)
  if (doc.errors.length) return text
  edit(doc)
  return doc.toString({ flowCollectionPadding: false, lineWidth: 0 })
}

// --- Defaults, so a half-written design can still be drawn ---

const num = (v: unknown, fallback: number) => (typeof v === 'number' && isFinite(v) ? v : fallback)
const list = <T>(v: unknown, f: (x: unknown) => T | null): T[] =>
  Array.isArray(v) ? v.map(f).filter((x): x is T => x !== null) : []

function normalizeCall(raw: unknown): CallSpec | null {
  if (!raw || typeof raw !== 'object') return null
  const c = raw as Record<string, unknown>
  if (typeof c.node !== 'string') return null
  return {
    node: c.node,
    service_time: typeof c.service_time === 'number' ? c.service_time : null,
    calls: list(c.calls, normalizeCall),
    then: list(c.then, normalizeCall),
    timeout: typeof c.timeout === 'number' ? c.timeout : null,
    repeat: num(c.repeat, 1),
    probability: num(c.probability, 1),
    parallel: c.parallel === true,
    retries: num(c.retries, 0),
    backoff: num(c.backoff, 0),
    circuit_breaker: c.circuit_breaker && typeof c.circuit_breaker === 'object'
      ? { failure_rate: 0.5, window: 20, cooldown: 5, ...(c.circuit_breaker as object) }
      : null,
  }
}

function normalizeNode(raw: unknown): Node {
  const n = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const type = n.type === 'cache' || n.type === 'topic' ? n.type : 'service'
  return {
    type,
    workers: num(n.workers, type === 'topic' ? 100 : 1),
    service_time: num(n.service_time, type === 'topic' ? 0.001 : 1),
    service: n.service === 'constant' ? 'constant' : 'exponential',
    hit_ratio: typeof n.hit_ratio === 'number' ? n.hit_ratio : null,
    backing: typeof n.backing === 'string' ? n.backing : null,
    subscribers: list(n.subscribers, normalizeCall),
    queue_limit: typeof n.queue_limit === 'number' ? n.queue_limit : null,
    error_rate: num(n.error_rate, 0),
    outages: list(n.outages, (o) => {
      if (!o || typeof o !== 'object') return null
      const x = o as Record<string, unknown>
      return { start: num(x.start, 0), duration: num(x.duration, 1), workers: num(x.workers, 0) }
    }),
  }
}

function normalizeFlow(raw: unknown): Flow | null {
  if (!raw || typeof raw !== 'object') return null
  const f = raw as Record<string, unknown>
  const request = normalizeCall(f.request)
  if (!request) return null
  return {
    rate: num(f.rate, 1),
    arrivals: f.arrivals === 'constant' ? 'constant' : 'poisson',
    spikes: list(f.spikes, (s) => {
      if (!s || typeof s !== 'object') return null
      const x = s as Record<string, unknown>
      return { start: num(x.start, 0), duration: num(x.duration, 1), multiplier: num(x.multiplier, 2) }
    }),
    request,
  }
}

function normalize(data: Record<string, unknown>): GraphConfig {
  const nodes: Record<string, Node> = {}
  for (const [k, v] of Object.entries((data.nodes as object) ?? {})) nodes[k] = normalizeNode(v)
  const flows: Record<string, Flow> = {}
  for (const [k, v] of Object.entries((data.flows as object) ?? {})) {
    const f = normalizeFlow(v)
    if (f && nodes[f.request.node]) flows[k] = f
  }
  const layout: Record<string, [number, number]> = {}
  for (const [k, v] of Object.entries((data.layout as object) ?? {})) {
    if (Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === 'number')) layout[k] = [v[0], v[1]]
  }
  return {
    name: typeof data.name === 'string' ? data.name : 'design',
    duration: num(data.duration, 60),
    seed: typeof data.seed === 'number' ? data.seed : null,
    nodes,
    flows,
    layout,
  }
}

// --- Edits ---

const NAME = /^[A-Za-z0-9_-]+$/

export function validName(name: string, taken: Iterable<string>): string | null {
  if (!NAME.test(name)) return 'Use letters, digits, - and _'
  for (const t of taken) if (t === name) return `'${name}' is taken`
  return null
}

export function uniqueName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base
  let i = 2
  while (taken.has(`${base}${i}`)) i++
  return `${base}${i}`
}

/** Remove a key if it's there (deleting a missing nested key would throw). */
export function remove(doc: Document, path: Path): void {
  if (doc.hasIn(path)) doc.deleteIn(path)
}

/** Set a value, or remove the key when it's undefined. Small maps and lists stay on one line. */
export function setValue(doc: Document, path: Path, value: unknown): void {
  if (value === undefined) {
    remove(doc, path)
    return
  }
  const flowStyle = (typeof value === 'object' && value !== null) && JSON.stringify(value).length < 60
  doc.setIn(path, typeof value === 'object' && value !== null ? doc.createNode(value, { flow: flowStyle }) : value)
}

/** Where each call to `node` appears in the flows: paths to the call maps. */
export function callPaths(config: GraphConfig, node?: string): Path[] {
  const out: Path[] = []
  const walk = (call: CallSpec, path: Path) => {
    if (!node || call.node === node) out.push(path)
    call.calls.forEach((c, i) => walk(c, [...path, 'calls', i]))
    call.then.forEach((c, i) => walk(c, [...path, 'then', i]))
  }
  for (const [name, flow] of Object.entries(config.flows)) walk(flow.request, ['flows', name, 'request'])
  for (const [name, n] of Object.entries(config.nodes)) {
    n.subscribers.forEach((c, i) => walk(c, ['nodes', name, 'subscribers', i]))
  }
  return out
}

/** Remove list items, deepest and latest first, so earlier paths stay valid. */
export function removePaths(doc: Document, paths: Path[]): void {
  const sorted = [...paths].sort((a, b) => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      if (a[i] !== b[i]) return typeof a[i] === 'number' && typeof b[i] === 'number' ? (b[i] as number) - (a[i] as number) : 0
    }
    return b.length - a.length
  })
  for (const p of sorted) {
    if (!doc.hasIn(p)) continue // already gone with its parent
    doc.deleteIn(p)
    // Drop a list that's now empty, e.g. `calls: []`.
    const parent = p.slice(0, -1)
    const list = doc.getIn(parent)
    if (isSeq(list) && list.items.length === 0) doc.deleteIn(parent)
  }
}

/** Rename a map key in place, keeping its value and comments. */
function renameKey(doc: Document, mapPath: Path, from: string, to: string): void {
  const map = doc.getIn(mapPath)
  if (!isMap(map)) return
  for (const pair of map.items) {
    if (isScalar(pair.key) && pair.key.value === from) pair.key.value = to
  }
}

export function renameNode(doc: Document, from: string, to: string): void {
  renameKey(doc, ['nodes'], from, to)
  renameKey(doc, ['layout'], from, to)
  // Every reference: calls (`node:`), subscribers, and cache `backing:`.
  visit(doc, {
    Pair(_, pair) {
      if (isScalar(pair.key) && (pair.key.value === 'node' || pair.key.value === 'backing') && isScalar(pair.value) && pair.value.value === from) {
        pair.value.value = to
      }
    },
  })
}

export function renameFlow(doc: Document, from: string, to: string): void {
  renameKey(doc, ['flows'], from, to)
  renameKey(doc, ['layout'], `flow:${from}`, `flow:${to}`)
}

/**
 * Delete a node and every call to it. Returns a reason instead when that would
 * break the design: a flow starts there, or a cache falls back to it.
 */
export function deleteNodeProblem(config: GraphConfig, name: string): string | null {
  const starts = Object.entries(config.flows).filter(([, f]) => f.request.node === name).map(([n]) => n)
  if (starts.length) return `Flow ${starts.join(', ')} starts at ${name}. Change or delete the flow first.`
  const caches = Object.entries(config.nodes).filter(([, n]) => n.backing === name).map(([n]) => n)
  if (caches.length) return `Cache ${caches.join(', ')} falls back to ${name}. Change its backing node first.`
  return null
}

export function deleteNode(doc: Document, config: GraphConfig, name: string): void {
  removePaths(doc, callPaths(config, name))
  remove(doc, ['nodes', name])
  remove(doc, ['layout', name])
}

export function deleteFlow(doc: Document, name: string): void {
  remove(doc, ['flows', name])
  remove(doc, ['layout', `flow:${name}`])
}

/** Add an item to the list at `path`, creating the list if needed. */
export function appendItem(doc: Document, path: Path, value: unknown): void {
  const item = doc.createNode(value, { flow: true })
  if (isSeq(doc.getIn(path))) doc.addIn(path, item)
  else doc.setIn(path, doc.createNode([value], { flow: false }))
}
