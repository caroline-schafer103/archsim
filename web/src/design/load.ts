/**
 * A quick estimate of how busy each component will be, straight from the
 * design, before running anything: the arrival rate it sees and the share of
 * its capacity that takes. It ignores queueing, so the simulation can only
 * be worse; but "load over 100%" here always means trouble.
 */
import type { CallSpec, GraphConfig } from '../types'

export interface NodeLoad {
  rate: number // requests per second arriving, on average
  peakRate: number // during the biggest spike
  busy: number // share of its workers occupied, on average (can exceed 1)
  peakBusy: number
  capacity: number // requests per second it can handle, given how long each one occupies a worker
}

function own(config: GraphConfig, call: CallSpec): number {
  return call.service_time ?? config.nodes[call.node]?.service_time ?? 0
}

function syncChildren(config: GraphConfig, call: CallSpec): { call: CallSpec; weight: number }[] {
  const node = config.nodes[call.node]
  const out: { call: CallSpec; weight: number }[] = []
  if (node?.type === 'cache' && node.backing && (node.hit_ratio ?? 1) < 1) {
    out.push({ call: { node: node.backing, service_time: null, calls: [], then: [], timeout: null, repeat: 1, probability: 1, parallel: false, retries: 0, backoff: 0, circuit_breaker: null }, weight: 1 - (node.hit_ratio ?? 0) })
  }
  for (const c of call.calls) out.push({ call: c, weight: c.repeat * c.probability })
  return out
}

function asyncChildren(config: GraphConfig, call: CallSpec): { call: CallSpec; weight: number }[] {
  const node = config.nodes[call.node]
  return [...call.then, ...(node?.type === 'topic' ? node.subscribers : [])].map((c) => ({ call: c, weight: c.repeat * c.probability }))
}

/** How long one call occupies a worker: its own work plus waiting for its sync calls (no queueing). */
function holdTime(config: GraphConfig, call: CallSpec, depth = 0): number {
  if (depth > 20) return 0
  const kids = syncChildren(config, call)
  const times = kids.map((k) => k.weight * holdTime(config, k.call, depth + 1))
  const waiting = call.parallel ? Math.max(0, ...kids.map((k) => holdTime(config, k.call, depth + 1))) : times.reduce((a, b) => a + b, 0)
  return own(config, call) + waiting
}

export function estimateLoad(config: GraphConfig): Record<string, NodeLoad> {
  const acc: Record<string, { rate: number; peakRate: number; work: number; peakWork: number }> = {}
  for (const name of Object.keys(config.nodes)) acc[name] = { rate: 0, peakRate: 0, work: 0, peakWork: 0 }

  for (const flow of Object.values(config.flows)) {
    const peak = flow.rate * Math.max(1, ...flow.spikes.map((s) => s.multiplier))
    const visit = (call: CallSpec, weight: number, depth: number) => {
      const a = acc[call.node]
      if (!a || depth > 20) return
      const hold = holdTime(config, call)
      a.rate += flow.rate * weight
      a.peakRate += peak * weight
      a.work += flow.rate * weight * hold
      a.peakWork += peak * weight * hold
      for (const k of [...syncChildren(config, call), ...asyncChildren(config, call)]) visit(k.call, weight * k.weight, depth + 1)
    }
    visit(flow.request, 1, 0)
  }

  const out: Record<string, NodeLoad> = {}
  for (const [name, a] of Object.entries(acc)) {
    const node = config.nodes[name]
    const perRequest = a.rate > 0 ? a.work / a.rate : node.service_time
    out[name] = {
      rate: a.rate,
      peakRate: a.peakRate,
      busy: a.work / node.workers,
      peakBusy: a.peakWork / node.workers,
      capacity: perRequest > 0 ? node.workers / perRequest : Infinity,
    }
  }
  return out
}
