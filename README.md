# ArchSim

**Find the bottleneck in your event-driven architecture before your users do.**

ArchSim simulates backend systems built on queues and workers. Describe your architecture and workload in the web UI or a short YAML file, and see in seconds where work piles up, which stage is the bottleneck, and how much capacity you actually need, without deploying anything.

![ArchSim web UI showing a video upload pipeline with transcode as the bottleneck](docs/web-ui.png)

## Why

Capacity decisions are usually guesses: *How many workers do we need? Which service is holding everything up? If traffic doubles for a minute, how long until we recover?* Architecture diagrams show what exists, not how it behaves under load, and load tests only work once the infrastructure is built. ArchSim makes those questions cheap to answer.

Built for backend engineers sizing worker pools, tech leads checking capacity plans, and anyone building intuition for system design.

## Quickstart

Requires Python 3.11+ and Node 18+ (for the web UI).

```bash
python -m venv .venv
.venv\Scripts\Activate.ps1        # macOS/Linux: source .venv/bin/activate
pip install -e ".[dev]"

# Web UI: build once, then serve UI + API at http://localhost:8000
cd web && npm install && npm run build && cd ..
archsim serve

# Or the CLI
archsim run examples/video-upload.yaml --chart chart.png
```

The UI lets you pick an example, edit the workload and stages, compare worker counts, and see the pipeline, bottleneck, and per-stage queue charts update. Graph examples open in a canvas editor. It starts in a simple mode for beginners: servers, databases, caches and traffic, with each card showing its expected load against its capacity before you run anything, and results that open with a one-line verdict. "Show advanced options" adds topics, hand-offs that don't wait, retries, outages and the other failure settings. Each design has versions in the top bar: add services, caches, topics and flows, drag from one card to another to add a call, and change anything in the inspector, or edit the YAML directly (both stay in sync, comments included). Copy a version, change it, and run them side by side. Edits are saved in your browser; "Blank design" starts from scratch. `?example=web-shop` opens an example directly. For frontend development, run `archsim serve --reload` and `npm run dev` (in `web/`) side by side; Vite proxies `/api` to the Python server.

## Describing an architecture

An architecture is a workload flowing through stages in order. Each stage is a queue plus a pool of workers. Here's the upload pipeline from the classic "design YouTube" interview question ([full file](examples/video-upload.yaml)):

```yaml
workload:
  rate: 2               # uploads per second, on average
  arrivals: poisson     # random, like real traffic
  duration: 1800        # 30 minutes
  spikes: [{start: 600, duration: 300, multiplier: 2}]   # a big creator event

stages:
  - name: upload        # validate, virus-scan, store original
    workers: 10
    service_time: 1     # seconds per event, on average
  - name: transcode     # encode into 1080p/720p/480p/...
    workers: 150
    service_time: 60
  - name: publish       # thumbnails, CDN push, notify subscribers
    workers: 12
    service_time: 4
```

Compare variations with `--vary`, e.g. `--vary transcode.workers=150,200,250` or `--vary workload.rate=2,3,4`.

### Graphs: several kinds of traffic sharing components

For anything beyond a straight pipeline, describe **nodes** (components, each a queue plus workers) and **flows** (kinds of traffic, each with its own rate and path through the nodes). `then` hands work on asynchronously: the caller doesn't wait for it. Here password resets and marketing email share one pool of senders ([full file](examples/notifications/v1.yaml)):

```yaml
nodes:
  api:       {workers: 8, service_time: 0.02}
  campaigns: {workers: 4, service_time: 0.005}
  render:    {workers: 20, service_time: 0.05}
  send:      {workers: 40, service_time: 0.4}

flows:
  password_reset:
    rate: 5
    request: {node: api, then: [{node: render, then: [{node: send}]}]}
  marketing:
    rate: 40
    spikes: [{start: 120, duration: 120, multiplier: 3}]
    request: {node: campaigns, then: [{node: render, then: [{node: send}]}]}
```

`calls` makes **synchronous** calls instead: the worker waits, still occupied, for each response. That's how one slow component backs up everything that calls it. `timeout` says how long a caller (or, on a flow's `request`, the client) waits before giving up. The abandoned work still runs, so ArchSim counts it as wasted.

Give several files to compare versions of a design side by side:

```
$ archsim run examples/notifications/v1.yaml examples/notifications/v2.yaml

                      v1-shared-sender  v2-separate-senders
[flow password_reset]
  P95 completion (s)             25.76                 1.27
[flow marketing]
  P95 completion (s)             27.72                47.97
```

When a campaign spikes, password resets wait behind 3,000 marketing emails. v2 splits the same 40 senders into 6 for password resets and 34 for marketing: resets stay fast, and marketing, which can afford to wait, absorbs the spike. Each flow reports **response** latency (until its first call responds) and **completion** latency (until all its async work is done).

With synchronous calls, the place where work piles up is often not the cause. ArchSim follows the waiting to the node responsible ([web shop example](examples/web-shop/v1.yaml)):

```
$ archsim run examples/web-shop/v1.yaml examples/web-shop/v2.yaml

Bottleneck (v1-no-index): db, 96% busy. api queues (97% of all queueing) because its
workers spend 95% of their busy time waiting on catalog; catalog spends 91% waiting on db.

Warning (v1-no-index): 17160 of 49038 requests failed (35%: 17160 timeout).
```

![ArchSim canvas editor showing a web shop: db is the bottleneck, and api queues waiting on it](docs/web-shop-ui.png)

A search query without an index nearly fills the database. During a sale, catalog workers wait on the database, api workers wait on catalog, and requests queue at the api until shoppers give up. Checkout fails too, though it barely uses the database, because it shares the api. The database still runs about 17,700 queries for shoppers who already left. v2 adds the index: no timeouts, and no bottleneck.

## Example: design YouTube's upload pipeline

Uploads double for five minutes during a big creator event. Transcoding is the obvious bottleneck, so let's add workers:

```
$ archsim run examples/video-upload.yaml --vary transcode.workers=150,200,250

                    150 transcode workers  200 transcode workers  250 transcode workers
---------------------------------------------------------------------------------------
P95 latency (s)                    253.22                 214.07                 214.26
Spike recovery (s)                 597.11                 316.96                 317.00
[transcode]
  Max queue depth                     412                    162                     22
  Utilization                        0.90                   0.67                   0.54
[publish]
  Max queue depth                      32                    177                    284
  Utilization                        0.75                   0.75                   0.75
Bottleneck                      transcode                publish                publish
```

**Scaling transcode helps, then stops helping.** 200 workers halve the recovery time, but 250 change nothing. With 150 workers, transcode was throttling the burst and shielding publish from it. Give transcode more capacity and the burst flows straight through to publish, which becomes the new bottleneck. ArchSim names the bottleneck for every configuration, so you can follow it as it moves.

![Queue depth by stage: adding transcode workers moves the backlog to publish](docs/video-upload.png)

Scaling **both** stages fixes it: 250 transcode and 16 publish workers cut recovery from 10 minutes to 41 seconds.

**Bonus insight:** P95 latency never drops much below 3 minutes, however many workers you add. Once nothing is waiting, latency is just processing time, and a long video takes a long time to transcode. More workers can't fix that; the architectural fix is to **split each video into chunks and transcode them in parallel**, which is what real video platforms do.

## Quick single-stage runs

For a single queue and worker pool, skip the file and use flags:

```
$ archsim run --rate 10 --workers 22 25 30 --service-time 2 --duration 600 \
    --arrivals poisson --service exponential --seed 42 --spike 200:60:2

                    22 workers  25 workers  30 workers
------------------------------------------------------
P95 latency (s)          39.83       26.94       13.21
Spike recovery (s)       never      134.02       33.95
```

Recovery depends on **spare capacity**: 30 workers recover from the spike in ~34s; 22 are still recovering five minutes later. And with random traffic, capacity that *exactly* matches average demand isn't enough: at 100% utilization, queues swing wildly; 10-25% headroom mostly eliminates them.

## Options

| Option | Meaning |
|---|---|
| `FILE` | Architecture YAML file (see `examples/`) |
| `--vary` | `STAGE.FIELD=V1,V2,...` to compare variations (`workers`, `service_time`, `service`, or `workload.rate`/`duration`/`arrivals`) |
| `--rate`, `--workers`, `--service-time`, `--duration` | Single-stage run without a file (`--workers` takes several values to compare) |
| `--arrivals`, `--service` | Single-stage randomness: `constant`, `poisson` / `exponential` |
| `--seed` | Reproducible random runs; all configurations share one arrival stream |
| `--spike` | `START:DURATION:MULTIPLIER`, e.g. `200:60:2` (repeatable) |
| `--chart` | Save a queue depth chart, one panel per stage (PNG/SVG) |
| `--json` | Save full results, including per-stage timeseries |

Results include end-to-end latency (average, P50/P95/P99), throughput, and spike recovery time, plus per-stage queue depth, wait time, and utilization, and the bottleneck stage. ArchSim warns when many events never finished, since latency then understates the real delay.

### Reading the chart

| Shape | Meaning |
|---|---|
| Steady upward slope | Under capacity; the backlog grows forever |
| Flat at zero | Enough capacity (possibly over-provisioned) |
| Spike, then drain | Recovering from a burst; the width is the recovery time |
| Hovering above zero | Near capacity; fragile under any increase |

### Building blocks

| In the file | What it models |
|---|---|
| a node with `workers`, `service_time` | a service, database, or worker pool: how many requests it handles at once, and how long each takes |
| `calls` / `then` | calling another node and waiting for the answer / handing work on without waiting |
| `timeout` | how long a caller (or, on a flow's `request`, the user) waits before giving up |
| `repeat: 10` | the same call several times, e.g. one query per item (the "N+1 queries" problem) |
| `probability: 0.2` | a call made only some of the time |
| `parallel: true` | make all of a call's `calls` at once and wait for the slowest |
| `type: cache` with `hit_ratio`, `backing` | a cache: misses fall through to the backing node |
| `type: topic` with `subscribers` | a message broker: every subscriber gets a copy, asynchronously |
| `outages: [{start, duration, workers}]` | a crash or bad deploy: fewer workers (or none) for a while |
| `queue_limit` | load shedding: calls fail at once when this many are already waiting |
| `error_rate` | a share of calls that fail after doing their work |
| `retries`, `backoff` | try a failed or timed-out call again, waiting `backoff` seconds (doubling) first; on a flow's `request`, the user retries |
| `circuit_breaker` | stop calling a node while most recent calls to it fail, so callers fail fast |

[The payments example](examples/payments/) shows a retry storm: a 30-second bank outage that never ends, because retries add load and the api's queue fills with checkouts whose shoppers already left. Shedding load at the api fixes it; backoff and a circuit breaker cut the wasted work further. Failures are broken down by reason (timed out, rejected, error, circuit open).

[The news feed example](examples/news-feed/) uses the first set of building blocks across four versions, each making one change: a cache for the N+1 profile lookups, parallel loading, and a topic so posting doesn't wait on timelines, search and notifications.

## How it works

ArchSim is a **discrete-event simulator**: a virtual clock jumps between scheduled events (a job arrives, a job finishes), so an hour of traffic runs in milliseconds. The engine (`src/archsim/engine/`) is independent of the interfaces: the CLI and a FastAPI server (`src/archsim/api.py`) share the same Pydantic models, and the React + TypeScript UI (`web/`) talks to the API. Every component connects through a single `receive(job)` interface, so stages chain together from the same parts. Results are tested against hand-computed answers and queueing theory (M/M/1).

Current simplifications: a node's work happens before its downstream calls, queues are FIFO (unbounded unless you set `queue_limit`), requests don't carry deadlines (a node can't tell its caller already gave up), and spikes and outages are instant step changes. See [the design doc](docs/design/system-graph.md) for where this is heading.

## Roadmap

- [x] Side-by-side comparison, queue depth chart
- [x] Random traffic, spikes and recovery time, latency percentiles
- [x] Multi-stage pipelines with bottleneck detection
- [x] Graphs: several flows sharing nodes, async fan-out, comparing versions of a design
- [x] Synchronous calls, timeouts, and tracing a bottleneck to its cause
- [x] Caches, topics, and call options (`repeat`, `parallel`, `probability`)
- [x] Failure modeling: outages, bounded queues, errors, retries with backoff, circuit breakers, dead letters
- [ ] Requirement checks, e.g. "P95 latency under 5s"
- [x] Web UI and API
- [x] Canvas editor for graph designs, with versions saved in the browser
- [ ] Hosted live demo
- [ ] Architecture recommendations
