import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceArea,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type TooltipProps,
} from 'recharts'
import { clock, seconds } from '../format'
import { durationOf, isGraph, spikesOf, type Outage, type SimResults } from '../types'

export const SERIES = Array.from({ length: 8 }, (_, i) => `var(--series-${i + 1})`)

interface Props {
  results: SimResults[]
}

/** Queue depth over time: one chart per stage or node (shared y-scale), one line per run. */
export function QueueCharts({ results }: Props) {
  const config = results[0].config
  const duration = Math.max(...results.map((r) => durationOf(r.config)))
  const spikes = spikesOf(config)
  const multiRun = results.length > 1
  // Versions of a design may have different nodes: chart every node any run has.
  const names = [...new Set(results.flatMap((r) => r.stages.map((s) => s.name)))]

  // Shared y-scale so stages can be compared honestly.
  const yTicks = niceTicks(Math.max(1, ...results.flatMap((r) => r.stages.flatMap((s) => s.timeseries.map((p) => p.queue_depth)))))
  const yMax = yTicks[yTicks.length - 1]

  return (
    <div className="queue-charts">
      {multiRun && <Legend results={results} />}
      {names.map((name) => {
        const present = results.map((r) => r.stages.find((s) => s.name === name))
        const stage = present.find((s) => s !== undefined)!
        const workerCounts = new Set(present.filter((s) => s).map((s) => s!.workers))
        const inEvery = present.every((s) => s)
        const workers =
          workerCounts.size > 1
            ? 'workers vary by run'
            : `${stage.workers} workers${multiRun ? (inEvery ? ' in every run' : ` in ${present.filter((s) => s).length} of ${results.length} runs`) : ''}`

        // All series share the API's resampled time grid, so rows line up by index.
        const rows = stage.timeseries.map((p, i) => {
          const row: Record<string, number | null> = { t: p.time }
          present.forEach((s, k) => {
            row[`r${k}`] = s ? (s.timeseries[i]?.queue_depth ?? 0) : null
          })
          return row
        })

        return (
          <figure className="chart-card" key={name}>
            <figcaption>
              <strong>{name}</strong>
              <span>
                {workers} · {seconds(stage.workers / stage.capacity)} per {isGraphRun(results) ? 'call' : 'event'}
              </span>
            </figcaption>
            <div className="chart-body">
              <ResponsiveContainer width="100%" height={180}>
                <LineChart data={rows} syncId="queues" margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
                  <CartesianGrid vertical={false} stroke="var(--grid)" />
                  {outagesOf(results, name).map((o, i) => (
                    <ReferenceArea
                      key={`outage-${i}`}
                      x1={o.start}
                      x2={Math.min(duration, o.start + o.duration)}
                      fill="var(--outage)"
                      fillOpacity={1}
                      ifOverflow="hidden"
                      label={{ value: o.workers ? `outage: ${o.workers} workers` : 'outage', position: 'insideTop', fill: 'var(--status-critical)', fontSize: 11 }}
                    />
                  ))}
                  {spikes.map(({ spike: s, label }, i) => (
                    <ReferenceArea
                      key={i}
                      x1={s.start}
                      x2={Math.min(duration, s.start + s.duration)}
                      fill="var(--spike)"
                      fillOpacity={1}
                      ifOverflow="hidden"
                      label={{ value: label, position: 'insideTop', fill: 'var(--text-muted)', fontSize: 11 }}
                    />
                  ))}
                  <XAxis
                    dataKey="t"
                    type="number"
                    domain={[0, duration]}
                    tickFormatter={clock}
                    stroke="var(--grid)"
                    tick={{ fill: 'var(--text-muted)', fontSize: 11 }}
                    tickLine={false}
                  />
                  <YAxis
                    domain={[0, yMax]}
                    ticks={yTicks}
                    allowDecimals={false}
                    width={44}
                    stroke="var(--grid)"
                    tick={{ fill: 'var(--text-muted)', fontSize: 11 }}
                    tickLine={false}
                    axisLine={false}
                  />
                  <Tooltip
                    content={<ChartTooltip results={results} />}
                    cursor={{ stroke: 'var(--text-muted)', strokeWidth: 1 }}
                    isAnimationActive={false}
                  />
                  {results.map((r, k) => (
                    <Line
                      key={k}
                      dataKey={`r${k}`}
                      name={r.config.name}
                      type="stepAfter"
                      stroke={SERIES[k % SERIES.length]}
                      strokeWidth={2}
                      dot={false}
                      activeDot={{ r: 4, strokeWidth: 2, stroke: 'var(--surface)' }}
                      isAnimationActive={false}
                    />
                  ))}
                </LineChart>
              </ResponsiveContainer>
            </div>
          </figure>
        )
      })}
      <p className="chart-note">
        {isGraphRun(results) ? "Calls waiting in each node's queue" : "Events waiting in each stage's queue"} over simulated
        time (minutes:seconds). Hover to compare runs.
      </p>
    </div>
  )
}

/** A node's outages, from the first run that has that node. */
function outagesOf(results: SimResults[], node: string): Outage[] {
  for (const r of results) {
    if (isGraph(r.config) && r.config.nodes[node]) return r.config.nodes[node].outages ?? []
  }
  return []
}

function isGraphRun(results: SimResults[]): boolean {
  return 'nodes' in results[0].config
}

export function Legend({ results }: { results: SimResults[] }) {
  return (
    <ul className="legend" aria-label="Runs">
      {results.map((r, k) => (
        <li key={k}>
          <span className="line-key" style={{ background: SERIES[k % SERIES.length] }} />
          {r.config.name}
        </li>
      ))}
    </ul>
  )
}

function ChartTooltip({ active, payload, label, results }: TooltipProps<number, string> & { results: SimResults[] }) {
  if (!active || !payload?.length) return null
  return (
    <div className="tooltip">
      <div className="tooltip-head">t = {clock(Number(label))}</div>
      {payload.filter((p) => p.value != null).map((p) => {
        const k = Number(String(p.dataKey).slice(1))
        return (
          <div className="tooltip-row" key={k}>
            <span className="line-key" style={{ background: SERIES[k % SERIES.length] }} />
            <strong>{Number(p.value).toLocaleString()}</strong>
            <span>{results.length > 1 ? results[k].config.name : 'waiting'}</span>
          </div>
        )
      })}
    </div>
  )
}

/** Evenly spaced, round-numbered ticks covering 0..value: 412 -> [0, 100, ..., 500]. */
function niceTicks(value: number, target = 5): number[] {
  const raw = value / target
  const magnitude = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((s) => s * magnitude).find((s) => s >= raw) ?? 10 * magnitude
  const top = Math.max(step, Math.ceil(value / step) * step)
  return Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step)
}
