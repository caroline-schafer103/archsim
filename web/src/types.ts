// Mirrors src/archsim/models.py. The API speaks exactly these shapes.

export type ArrivalPattern = 'constant' | 'poisson'
export type ServicePattern = 'constant' | 'exponential'

export interface Spike {
  start: number
  duration: number
  multiplier: number
}

export interface Workload {
  rate: number
  duration: number
  arrivals: ArrivalPattern
  seed: number | null
  spikes: Spike[]
}

export interface Stage {
  name: string
  workers: number
  service_time: number
  service: ServicePattern
}

export interface SimConfig {
  name: string
  workload: Workload
  stages: Stage[]
}

export interface Node {
  type: 'service' | 'cache' | 'topic'
  workers: number
  service_time: number
  service: ServicePattern
  hit_ratio: number | null // cache only
  backing: string | null // cache only: where misses go
  subscribers: CallSpec[] // topic only
  queue_limit: number | null // reject calls when this many are waiting
  error_rate: number
  outages: Outage[]
}

export interface Outage {
  start: number
  duration: number
  workers: number // still up during the outage
}

export interface CallSpec {
  node: string
  service_time: number | null
  calls: CallSpec[] // sync: the caller waits
  then: CallSpec[] // async: nobody waits
  timeout: number | null
  repeat: number
  probability: number
  parallel: boolean // make all `calls` at once
  retries: number
  backoff: number
  circuit_breaker: { failure_rate: number; window: number; cooldown: number } | null
}

export interface Flow {
  rate: number
  arrivals: ArrivalPattern
  spikes: Spike[]
  request: CallSpec
}

export interface GraphConfig {
  name: string
  duration: number
  seed: number | null
  nodes: Record<string, Node>
  flows: Record<string, Flow>
  layout?: Record<string, [number, number]> // canvas positions; 'flow:<name>' for flows
}

export type AnyConfig = SimConfig | GraphConfig

export function isGraph(config: AnyConfig): config is GraphConfig {
  return 'nodes' in config
}

export interface Sample {
  time: number
  queue_depth: number
  busy_workers: number
}

export interface StageResults {
  name: string
  workers: number
  capacity: number
  completed: number
  in_queue_at_end: number
  in_progress_at_end: number
  avg_queue_depth: number
  max_queue_depth: number
  avg_wait_time: number
  avg_processing_time: number
  utilization: number
  waiting_utilization: number
  waiting_on: Record<string, number>
  wasted: number
  rejected: number
  errors: number
  retries: number // calls received that were retries
  short_circuited: number // calls a circuit breaker refused to send here
  timeseries: Sample[]
}

export interface FlowResults {
  name: string
  generated: number
  responded: number
  failed: number
  completed: number
  failures: Record<string, number> // by reason: timeout, rejected, error, circuit_open
  retried: number // requests the client sent more than once
  dead_lettered: number
  avg_response_latency: number
  p50_response_latency: number
  p95_response_latency: number
  p99_response_latency: number
  avg_completion_latency: number
  p50_completion_latency: number
  p95_completion_latency: number
  p99_completion_latency: number
  throughput: number
}

export interface BlameStep {
  node: string
  waits_on: string
  waiting_share: number
}

export interface Bottleneck {
  stage: string
  utilization: number
  wait_share: number
  chain: BlameStep[]
}

export interface SimResults {
  config: AnyConfig
  generated: number
  completed: number
  in_queue_at_end: number
  in_progress_at_end: number
  avg_queue_depth: number
  max_queue_depth: number
  avg_wait_time: number
  avg_processing_time: number
  avg_latency: number
  p50_latency: number
  p95_latency: number
  p99_latency: number
  throughput: number
  spike_recovery: (number | null)[]
  flows: FlowResults[]
  stages: StageResults[]
  bottleneck: Bottleneck | null
  timeseries: Sample[]
}

export interface Version {
  id: string
  title: string
  description: string
  source: string // the YAML file, comments included
  config: AnyConfig
}

export interface Example {
  id: string
  title: string
  description: string
  config: AnyConfig // the first version
  versions: Version[]
}

/** Whether a bottleneck is worth flagging: something is busy, or waiting cascades. */
export function isOverloaded(b: { utilization: number; chain: unknown[] }, failures = 0): boolean {
  // Failures mean something was overloaded at some point, even if it's calm on average.
  return b.utilization >= OVERLOADED || b.chain.length > 0 || failures > 0
}

export const FAILURE_REASONS: Record<string, string> = {
  timeout: 'timed out',
  rejected: 'rejected (queue full)',
  error: 'errors',
  circuit_open: 'circuit open',
}

export function failedCount(r: { flows: { failed: number }[] }): number {
  return r.flows.reduce((sum, f) => sum + f.failed, 0)
}
export const OVERLOADED = 0.7

/** Facts every config has, whatever its format. */
export function durationOf(config: AnyConfig): number {
  return isGraph(config) ? config.duration : config.workload.duration
}

/** Spikes with a label: graphs say which flow spiked. */
export function spikesOf(config: AnyConfig): { spike: Spike; label: string }[] {
  if (!isGraph(config)) return config.workload.spikes.map((spike) => ({ spike, label: `${spike.multiplier}× traffic` }))
  return Object.entries(config.flows).flatMap(([name, f]) =>
    f.spikes.map((spike) => ({ spike, label: `${spike.multiplier}× ${name}` })),
  )
}

/** Every call in a call tree, the root first. */
export function walkCalls(call: CallSpec): CallSpec[] {
  return [call, ...call.calls.flatMap(walkCalls), ...call.then.flatMap(walkCalls)]
}
