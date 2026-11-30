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
  timeseries: Sample[]
}

export interface FlowResults {
  name: string
  generated: number
  responded: number
  failed: number
  completed: number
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
export function isOverloaded(b: { utilization: number; chain: unknown[] }): boolean {
  return b.utilization >= OVERLOADED || b.chain.length > 0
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
