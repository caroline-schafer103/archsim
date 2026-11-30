import { count, decimal, percent, rate, seconds } from '../format'
import {
  FAILURE_REASONS,
  failedCount,
  isGraph,
  isOverloaded,
  walkCalls,
  type Bottleneck,
  type GraphConfig,
  type SimResults,
} from '../types'
import { estimateLoad } from '../design/load'
import { SERIES } from './QueueCharts'

/** Headline numbers for one run, plus a plain-English read of the bottleneck. */
export function Summary({ result }: { result: SimResults }) {
  if (isGraph(result.config)) return <GraphSummary result={result} />
  const unfinished = result.generated - result.completed
  const unfinishedShare = result.generated ? unfinished / result.generated : 0
  const recovery = result.spike_recovery
  const worstRecovery = recovery.length ? (recovery.includes(null) ? null : Math.max(...(recovery as number[]))) : undefined
  const b = result.bottleneck

  return (
    <div className="summary">
      <div className="tiles">
        <Tile label="P95 latency" value={seconds(result.p95_latency)} hint={`median ${seconds(result.p50_latency)}`} />
        {worstRecovery !== undefined && (
          <Tile
            label="Spike recovery"
            value={seconds(worstRecovery)}
            hint={worstRecovery === null ? 'still backed up at the end' : 'until queues are back to normal'}
          />
        )}
        <Tile label="Throughput" value={rate(result.throughput)} hint={`${count(result.completed)} of ${count(result.generated)} done`} />
        <Tile label="Bottleneck" value={b ? b.stage : 'None'} hint={b ? `${percent(b.wait_share)} of all waiting` : 'nothing had to wait'} />
      </div>

      {b && result.config.stages.length > 1 && (
        <p className="insight">
          <strong>{b.stage}</strong> is the bottleneck: it's {percent(b.utilization)} busy and accounts for{' '}
          {percent(b.wait_share)} of all time events spend waiting in queues.
        </p>
      )}
      {unfinishedShare > 0.05 && (
        <p className="warning">
          <span className="badge warning">
            <span aria-hidden>!</span> Incomplete
          </span>{' '}
          {count(unfinished)} of {count(result.generated)} events never finished, so latency figures (which only cover
          finished events) understate the real delay.
        </p>
      )}
    </div>
  )
}

function GraphSummary({ result }: { result: SimResults }) {
  const failed = failedCount(result)
  const reasons = failureReasons(result)
  const slowest = [...result.flows].sort((a, b) => b.p95_response_latency - a.p95_response_latency)[0]
  const found = result.bottleneck
  const b = found && isOverloaded(found, failed) ? found : null
  const load = b && isGraph(result.config) ? estimateLoad(result.config)[b.stage] : null
  const spiky = load ? load.peakRate > load.rate * 1.001 : false

  // One plain sentence first: did it work, and if not, why.
  const tone = failed ? 'bad' : b ? 'warn' : 'good'
  const headline = failed
    ? `${percent(failed / result.generated)} of requests failed.`
    : b
      ? `Every request succeeded, but ${b.stage} is close to its limit.`
      : 'Healthy: every request succeeded, and nothing is overloaded.'

  return (
    <div className="summary">
      <div className={`verdict ${tone}`}>
        <div className="verdict-head">
          <span aria-hidden>{tone === 'good' ? '✓' : tone === 'warn' ? '!' : '✕'}</span> {headline}
        </div>
        {b && (
          <div className="verdict-cause">
            <strong>Cause: {b.stage}</strong> can't keep up
            {load && isFinite(load.capacity) && (
              <>
                {' '}
                (it gets {rate(spiky ? load.peakRate : load.rate)}
                {spiky ? ' during the spike' : ''} but can only do about {rate(load.capacity)})
              </>
            )}
            .
            {b.chain.length > 0 && (
              <>
                {' '}
                Requests pile up at <strong>{b.chain[0].node}</strong>, because it waits for{' '}
                {b.chain.map((s) => s.waits_on).join(', which waits for ')}.
              </>
            )}
          </div>
        )}
        {failed > 0 && (
          <div className="verdict-detail">
            {count(failed)} of {count(result.generated)}: {reasons}.
            {result.stages.some((s) => s.wasted) && ' Components kept working on requests whose users had already given up.'}
          </div>
        )}
      </div>

      <div className="tiles">
        {slowest && (
          <Tile label="Slowest traffic, P95" value={seconds(slowest.p95_response_latency)} hint={`${slowest.name}: 95% answered within this`} />
        )}
        <Tile label="Failed" value={failed ? percent(failed / result.generated) : '0'} hint={failed ? `${count(failed)} of ${count(result.generated)}` : 'nothing failed'} />
        <Tile
          label="Bottleneck"
          value={b ? b.stage : 'None'}
          hint={b ? `${percent(b.utilization)} busy on average` : found ? `busiest: ${found.stage}, ${percent(found.utilization)}` : 'nothing had to wait'}
        />
      </div>
    </div>
  )
}

/** The bottleneck in one sentence, following the waiting from where work piles up to its cause. */
function failureReasons(r: SimResults): string {
  const totals: Record<string, number> = {}
  for (const f of r.flows) for (const [k, n] of Object.entries(f.failures)) totals[k] = (totals[k] ?? 0) + n
  return Object.entries(totals)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${count(n)} ${FAILURE_REASONS[k] ?? k}`)
    .join(', ')
}

export function BottleneckInsight({ b, failures = 0 }: { b: Bottleneck; failures?: number }) {
  if (!isOverloaded(b, failures)) {
    return (
      <p className="insight">
        Nothing is overloaded. The little waiting there is happens mostly at <strong>{b.stage}</strong> (
        {percent(b.wait_share)} of it), which is {percent(b.utilization)} busy.
      </p>
    )
  }
  if (!b.chain.length) {
    return (
      <p className="insight">
        <strong>{b.stage}</strong> is the bottleneck: it's {percent(b.utilization)} busy and accounts for{' '}
        {percent(b.wait_share)} of all time spent waiting in queues.
      </p>
    )
  }
  const [first, ...rest] = b.chain
  return (
    <p className="insight">
      <strong>{b.stage}</strong> is the bottleneck ({percent(b.utilization)} busy), though work piles up at{' '}
      <strong>{first.node}</strong> ({percent(b.wait_share)} of all queueing). {first.node}'s workers spend{' '}
      {percent(first.waiting_share)} of their busy time waiting on <strong>{first.waits_on}</strong>
      {rest.map((s) => (
        <span key={s.node}>
          , and {s.node} spends {percent(s.waiting_share)} waiting on <strong>{s.waits_on}</strong>
        </span>
      ))}
      .
    </p>
  )
}

function Tile({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="tile">
      <div className="tile-label">{label}</div>
      <div className="tile-value">{value}</div>
      <div className="tile-hint">{hint}</div>
    </div>
  )
}

type Row = [label: string, get: (r: SimResults) => string]

/** Every metric for every run, side by side (also the accessible view of the charts). */
export function ResultsTable({ results }: { results: SimResults[] }) {
  const config = results[0].config
  if (isGraph(config)) return <Table results={results} sections={graphSections(results)} />
  const sections: [string | null, Row[]][] = [
    [
      null,
      [
        ['P50 latency', (r) => seconds(r.p50_latency)],
        ['P95 latency', (r) => seconds(r.p95_latency)],
        ['P99 latency', (r) => seconds(r.p99_latency)],
        ['Throughput', (r) => rate(r.throughput)],
        ['Completed', (r) => `${count(r.completed)} / ${count(r.generated)}`],
        ...(config.workload.spikes.length
          ? ([['Spike recovery', (r) => r.spike_recovery.map(seconds).join(', ')]] as Row[])
          : []),
        ...(config.stages.length > 1 ? ([['Bottleneck', (r) => r.bottleneck?.stage ?? 'none']] as Row[]) : []),
      ],
    ],
    ...config.stages.map(
      (stage): [string, Row[]] => [
        stage.name,
        [
          ['Workers', (r) => String(st(r, stage.name).workers)],
          ['Capacity', (r) => rate(st(r, stage.name).capacity)],
          ['Busy', (r) => percent(st(r, stage.name).utilization)],
          ['Avg wait', (r) => seconds(st(r, stage.name).avg_wait_time)],
          ['Avg queue', (r) => decimal(st(r, stage.name).avg_queue_depth)],
          ['Peak queue', (r) => count(st(r, stage.name).max_queue_depth)],
        ],
      ],
    ),
  ]

  return <Table results={results} sections={sections} />
}

const MISSING = '—'

/** Sections for graphs: overview, then one per flow and one per node. A run without that flow or node shows a dash. */
function graphSections(results: SimResults[]): [string | null, Row[]][] {
  const graphs = results.map((r) => r.config as GraphConfig)
  const flowNames = [...new Set(results.flatMap((r) => r.flows.map((f) => f.name)))]
  const nodeNames = [...new Set(results.flatMap((r) => r.stages.map((s) => s.name)))]
  const anyFailed = results.some((r) => failedCount(r) > 0)
  const hasTimeouts = anyFailed || graphs.some((g) => Object.values(g.flows).some((f) => walkCalls(f.request).some((c) => c.timeout != null)))
  // Rows for features nobody uses would be columns of zeros: leave them out.
  const used = (get: (r: SimResults) => number) => results.some((r) => {
    try {
      return get(r) > 0
    } catch {
      return false
    }
  })
  const fl = (name: string, get: (f: SimResults['flows'][number]) => string) => (r: SimResults) => {
    const f = r.flows.find((x) => x.name === name)
    return f ? get(f) : MISSING
  }
  const nd = (name: string, get: (s: SimResults['stages'][number]) => string) => (r: SimResults) => {
    const s = r.stages.find((x) => x.name === name)
    return s ? get(s) : MISSING
  }

  const overview: Row[] = [
    ['Requests', (r) => count(r.generated)],
    ['Completed', (r) => count(r.completed)],
  ]
  if (hasTimeouts) overview.push(['Failed', (r) => count(r.flows.reduce((sum, f) => sum + f.failed, 0))])
  if (results.some((r) => r.spike_recovery.length)) overview.push(['Spike recovery', (r) => r.spike_recovery.map(seconds).join(', ')])
  overview.push(['Bottleneck', (r) => r.bottleneck?.stage ?? 'none'])

  return [
    [null, overview],
    ...flowNames.map((name): [string, Row[]] => {
      const hasAsync = graphs.some(
        (g) => g.flows[name] && walkCalls(g.flows[name].request).some((c) => c.then.length || g.nodes[c.node]?.type === 'topic'),
      )
      const rows: Row[] = [['Requests', fl(name, (f) => count(f.generated))]]
      if (hasTimeouts) rows.push(['Failed', fl(name, (f) => count(f.failed))])
      for (const [reason, label] of Object.entries(FAILURE_REASONS)) {
        if (used((r) => r.flows.find((f) => f.name === name)?.failures[reason] ?? 0)) {
          rows.push([`…${label}`, fl(name, (f) => count(f.failures[reason] ?? 0))])
        }
      }
      if (used((r) => r.flows.find((f) => f.name === name)?.retried ?? 0)) {
        rows.push(['Retried by client', fl(name, (f) => count(f.retried))])
      }
      if (used((r) => r.flows.find((f) => f.name === name)?.dead_lettered ?? 0)) {
        rows.push(['Dead-lettered', fl(name, (f) => count(f.dead_lettered))])
      }
      rows.push(
        ['Avg response', fl(name, (f) => seconds(f.avg_response_latency))],
        ['P95 response', fl(name, (f) => seconds(f.p95_response_latency))],
        ['P99 response', fl(name, (f) => seconds(f.p99_response_latency))],
      )
      if (hasAsync) {
        rows.push(
          ['Avg completion', fl(name, (f) => seconds(f.avg_completion_latency))],
          ['P95 completion', fl(name, (f) => seconds(f.p95_completion_latency))],
        )
      }
      return [`Traffic: ${name}`, rows]
    }),
    ...nodeNames.map((name): [string, Row[]] => {
      const waits = results.some((r) => r.stages.some((s) => s.name === name && s.waiting_utilization > 0))
      const rows: Row[] = [
        ['Workers', nd(name, (s) => String(s.workers))],
        ['Capacity', nd(name, (s) => rate(s.capacity))],
        ['Busy', nd(name, (s) => percent(s.utilization))],
      ]
      if (waits) rows.push(['…waiting for others', nd(name, (s) => percent(s.waiting_utilization))])
      rows.push(
        ['Avg wait', nd(name, (s) => seconds(s.avg_wait_time))],
        ['Peak queue', nd(name, (s) => count(s.max_queue_depth))],
      )
      if (hasTimeouts) rows.push(['Wasted calls', nd(name, (s) => count(s.wasted))])
      const extra: [string, (s: SimResults['stages'][number]) => number][] = [
        ['Retries received', (s) => s.retries],
        ['Rejected (queue full)', (s) => s.rejected],
        ['Errors', (s) => s.errors],
        ['Circuit open', (s) => s.short_circuited],
      ]
      for (const [label, get] of extra) {
        if (used((r) => {
          const s = r.stages.find((x) => x.name === name)
          return s ? get(s) : 0
        })) rows.push([label, nd(name, (s) => count(get(s)))])
      }
      return [name, rows]
    }),
  ]
}

function Table({ results, sections }: { results: SimResults[]; sections: [string | null, Row[]][] }) {
  return (
    <div className="table-scroll">
      <table className="results-table">
        <thead>
          <tr>
            <th scope="col">
              <span className="visually-hidden">Metric</span>
            </th>
            {results.map((r, k) => (
              <th scope="col" key={k}>
                {results.length > 1 && <span className="line-key" style={{ background: SERIES[k % SERIES.length] }} />}
                {results.length > 1 ? r.config.name : 'Result'}
              </th>
            ))}
          </tr>
        </thead>
        {sections.map(([title, rows], i) => (
          <tbody key={i}>
            {title && (
              <tr className="section-row">
                <th scope="rowgroup" colSpan={results.length + 1}>
                  {title}
                </th>
              </tr>
            )}
            {rows.map(([label, get]) => (
              <tr key={label}>
                <th scope="row">{label}</th>
                {results.map((r, k) => (
                  <td key={k}>{get(r)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        ))}
      </table>
    </div>
  )
}

function st(r: SimResults, name: string) {
  return r.stages.find((s) => s.name === name)!
}
