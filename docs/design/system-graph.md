# Design: generic system design simulator

Status: draft for review
Date: 2026-11-30

## Goal

Turn ArchSim from a pipeline capacity planner into a **system design sandbox for learning**. A user describes an architecture (for example, a simplified Uber), runs it, sees where it breaks, changes the design, and watches performance improve version by version.

The audience is people learning system design: interview prep, students, engineers building intuition. That decides the trade-offs below. A component's behavior should be explainable in one sentence, every number should be easy to type, and the output should say *why*, not only *what*. Fidelity matters only as far as it keeps the lessons true.

## Non-goals

- Calibrated predictions of real production systems.
- Modeling networks, CPUs, memory, or disks directly. Everything is a queue plus workers with a service time.
- Simulating real internet scale (millions of requests per second). The examples model one city or one region (see [Scale](#scale-and-performance)).

## Core concepts

An architecture has two parts:

- **Nodes** are the components: services, databases, caches, queues. A node describes *capacity*: how many workers it has and how long one unit of work takes. Every node is a FIFO queue in front of a worker pool, which is exactly today's `Stage`.
- **Flows** are the kinds of traffic: location pings, ride requests, feed reads. A flow describes *behavior*: its arrival rate and the tree of calls one request makes through the nodes.

Keeping capacity (nodes) apart from behavior (flows) lets several flows share a node and compete for it. That competition is how most real bottlenecks happen. For example, cheap location pings starve expensive ride requests at the same database.

### Calls

A request is a tree of **calls**. Each call visits one node. There are two ways to call onward from a node:

| Keyword | Meaning | Real-world equivalent |
|---|---|---|
| `calls` | **Synchronous.** The worker waits, still occupied, until each downstream call responds. | HTTP/gRPC request to another service, a DB query |
| `then` | **Asynchronous.** After the node responds, the work continues downstream. Nobody waits for it. | Publish to a queue or topic, fire-and-forget job |

The two keywords are deliberately different words. Whether a caller waits is the most important distinction in system design, so the file should make it visible.

### What happens at a node

When a call reaches a node:

1. It joins the node's queue. One FIFO queue is shared by all flows.
2. A free worker takes it and does the local work. The duration is sampled from the call's `service_time`, or from the node's default.
3. The worker makes its `calls` one after another and stays occupied (**blocked**) while it waits for each response.
4. The node responds to its caller and the worker is freed.
5. The node sends its `then` calls. Each one starts its own subtree, and nobody waits for it.

Local work happens before downstream calls. Splitting work into before and after is possible later, but it adds little for learning.

### Two latencies

- **Response latency** is the time from arrival until the root call responds. This is what the user waits for.
- **Completion latency** is the time from arrival until every call in the tree, async ones included, has finished. This is how stale the system is. Example: how long until a new location is visible to matching.

A flow with no `then` calls has equal response and completion latency.

## File format

Illustration only: a simplified Uber for one mid-sized city, with 4,000 online drivers each sending a location every 4 seconds. Nothing in the design is specific to this example. Any architecture made of services, data stores and queues uses the same few primitives.

```yaml
name: uber-v1
duration: 300          # seconds
seed: 1

nodes:
  api:       {workers: 64, service_time: 0.002}
  matching:  {workers: 16, service_time: 0.05}
  db:        {workers: 20, service_time: 0.015}   # workers = connection pool

flows:
  location_ping:
    rate: 1000                     # 4,000 drivers / 4s
    arrivals: poisson
    request:
      node: api
      calls:
        - node: db                 # UPDATE drivers SET location = ...

  ride_request:
    rate: 5
    arrivals: poisson
    spikes: [{start: 120, duration: 60, multiplier: 3}]   # concert lets out
    request:
      node: api
      calls:
        - node: matching
          calls:
            - node: db             # find nearby drivers
              service_time: 0.2    # override: much heavier than a ping write
            - node: db             # assign the driver
```

Uber v2 changes a few lines. It moves location writes off the database onto an in-memory geo store:

```yaml
nodes:
  geo: {workers: 4, service_time: 0.0005}          # in-memory geospatial index
flows:
  location_ping:
    request: {node: api, calls: [{node: geo}]}
  # ride_request: matching queries geo for nearby drivers instead of db
```

Then `archsim run uber/v1.yaml uber/v2.yaml` shows the two versions side by side, with the bottleneck moving.

### Schema

```
name:      string
duration:  seconds
seed:      int (optional)
nodes:     map name -> Node
flows:     map name -> Flow

Node:
  type:          service (default). More types in step 3.
  workers:       int >= 1
  service_time:  seconds, mean
  service:       constant | exponential (default exponential)

Flow:
  rate:      requests per second
  arrivals:  constant | poisson (default poisson)
  spikes:    [{start, duration, multiplier}] (same as today)
  request:   Call

Call:
  node:          node name
  service_time:  optional override for this call only
  calls:         [Call]   sync, in order (step 2)
  then:          [Call]   async (step 1)
  # step 3: repeat: n, parallel: bool, probability: p
```

Node and flow names share one namespace, so `--vary` stays unambiguous: `--vary db.workers=20,30,40` and `--vary ride_request.rate=5,10,20`.

Validation catches unknown node names, empty flows, call trees deeper than 10, and a run whose expected number of calls exceeds the engine budget. Error messages name the flow and the path (for example, `ride_request > matching > dbb: unknown node 'dbb'`).

### Backward compatibility

The existing `workload` + `stages` format stays supported as a shorthand for a single-flow pipeline. It is translated internally into one flow whose stages chain through `then`. This is exactly today's semantics, because a pipeline stage frees its worker and hands the job on. For these files, the reported latency is completion latency.

Equivalence requirement: every existing test and example produces **identical numbers** for the same seed after the refactor. This requires:

- Event order: respond, then send `then` calls, then pull the next job. This matches today's `_finish`: send downstream, then `pull`.
- RNG stream names: translated stages keep today's index-based names (`{seed}-service`, `{seed}-service-1`, ...), and the single flow keeps `{seed}-arrivals`.

New-format files key random streams by name: `{seed}-service-{node}` and `{seed}-arrivals-{flow}`. Adding a node or flow in v2 then does not reshuffle the randomness of everything else, and version comparisons stay apples-to-apples.

## Engine changes

The kernel (`core.py`) and `Source` are unchanged. `Source` emits a `Request` instead of a `Job`.

```python
@dataclass
class Request:
    id: int
    flow: str
    arrival_time: float
    responded: float | None = None    # root call responded
    completed: float | None = None    # all calls, async included, finished
    calls: list["Call"]               # every call, in creation order
    _outstanding: int = 0             # calls not yet finished; 0 means complete

@dataclass
class Call:
    request: Request
    spec: CallSpec                    # node, service_time override, children
    parent: "Call | None"
    enqueued: float
    started: float | None = None      # worker picked it up
    worked: float | None = None       # local work done, downstream calls begin
    responded: float | None = None    # worker freed
    on_response: Callable[["Call"], None] | None = None   # None for async
```

`Visit` becomes `Call`. `Job` becomes `Request`, keeping `latency`, `total_wait` and `total_processing` for the legacy results.

`Queue` + `WorkerPool` become one `Node` with `receive(call)`. The worker lifecycle is a small continuation chain:

```
_start(call)        -> schedule(local work) -> _after_work(call)
_after_work(call)   -> _next_sync(call, 0)
_next_sync(call, i) -> if i < len(calls): node.receive(child, on_response=lambda: _next_sync(call, i + 1))
                       else: _respond(call)
_respond(call)      -> free worker; call.on_response(); send `then` children; pull()
```

The pool tracks `busy` (working + blocked) and `blocked` separately, so the recorder can split utilization.

## Metrics

Per flow:

- generated, responded, completed, and throughput.
- Response latency average/P50/P95/P99.
- Completion latency, shown when it differs from response latency.

Per node:

- Utilization split into **working** and **waiting on downstream**. This split is the key teaching metric: "api workers are 95% busy, but 80% of that is waiting on db".
- Queue depth avg/max, wait time, calls served by flow, timeseries.

System:

- Total queue depth timeseries and spike recovery, both computed as today.
- Bottleneck.

### Bottleneck with sync calls

Step 1 keeps today's rule: the node with the largest time-weighted queue depth. By Little's law, that is where requests spend the most time waiting.

Step 2 adds **blame following**. With sync calls, a slow database makes the API's queue grow, because API workers are stuck waiting. The queue is at the API, but the cause is the database. Rule: start at the node with the largest queue area. If more than half of its busy time is blocked, move to the child node that accounts for the most of its blocked time, and repeat. Report the chain:

> Bottleneck: **db**. api queues because its workers spend 82% of their time waiting on matching, and matching spends 74% waiting on db.

This one sentence teaches cascading slowdowns better than any chart, which makes it the most valuable output of the project.

## Scale and performance

Python discrete-event simulation handles roughly 0.5 to 1 million actions per second. One call costs about 3 actions, so a 5-minute run at 1,000 requests per second with 2 calls each is about 1.8 million actions, which runs in a few seconds. That sets the budget:

- Examples model one city or region, at hundreds to a few thousand requests per second, for 5 to 10 minutes.
- The API keeps a hard cap on expected actions per run (extending today's `_check_limits`), with an error that suggests a shorter duration or a lower rate.
- If larger scale becomes necessary later, the options are a `scale` factor (divide rates and workers by k, with a caveat about smaller pools queueing more), or moving the hot loop to a faster engine. Neither is needed for learning.

## Interfaces

- **CLI:** `archsim run FILE [FILE ...]`. Several files compare side by side, one column each. This is the cheapest way to show "v1 vs v2 vs v3". `--vary` works on node and flow fields.
- **API:** `/api/simulate` accepts both formats. Results add `flows`. Per-node results stay in the existing `stages` field (a pipeline's nodes are its stages) until the UI work in step 5 renames it. Top-level latency fields are completion latency over all requests, which for pipelines equals today's latency.
- **UI:** pulled forward after step 2, in a small form. Graph examples (subfolders of `examples/`, one file per version) open as YAML, one tab per version, and all versions run side by side through `/api/simulate` with `sources`. Results show a read-only diagram (sync and async arrows, the blame chain highlighted), per-flow and per-node tables, and the bottleneck sentence. The canvas editor stays in step 5.

## Plan

Each step ships independently and ends with an example that demonstrates it.

1. **Graph and flows (async).** Nodes, flows, `then`, per-call `service_time`, multi-file compare, legacy translation with identical numbers. Results gain `flows` and `nodes`.
   *Accept:* all existing tests pass unchanged, and an async event pipeline with two flows sharing a node shows one flow starving the other.
2. **Sync calls, timeouts, blame.** `calls`, the blocked-utilization split, blame-following bottleneck, and `timeout` on a call. On timeout, the caller gives up, but the callee still does the work. Wasted work is a lesson in itself.
   As built: `timeout` also works on a flow's `request`, as the client's timeout. Requests mostly wait in the first node's queue, before any downstream call starts, so a client timeout is what makes overload show up as failures. A failed call skips its `then` calls, but `then` calls already sent by successful calls below it still run (the order is placed even though the shopper saw an error). No node is named the bottleneck when the time-weighted queue depth of all nodes combined is below 0.01.
   *Accept:* a two-version example of a plain web app (api > service > db), where v1 names db as the bottleneck with a blame chain, and v2 fixes it and the bottleneck moves.
3. **Generic call options and a few node types.** (Built. `repeat` expands into copies of the call; `probability` draws from a per-node routing stream, only for calls below 1, so files without it keep their randomness; a parallel call that fails or times out abandons its siblings. A topic's workers and service_time default to 100 and 1ms. In the UI and CLI, the node where most waiting happens is only called the bottleneck when it is at least 70% busy or waiting cascades into it.) Call options: `repeat`, `parallel`, `probability`. Node types only where a primitive can't express the idea simply: `cache` (hit ratio + backing node) and `topic` (async fan-out to subscriber groups). Each type compiles down to the step 1 and 2 primitives, so the engine does not grow. A database stays a plain node whose workers are its connection pool.
4. **Failures.** Node outages over a time window, retries with backoff, retry storms, circuit breakers, dead-letter queues. Add bounded queues with rejection here.
   As built: `outages` set a node's workers for a window (busy workers finish their call). `queue_limit` rejects calls at once; `error_rate` fails a share of calls after their work. `retries`/`backoff` (doubling) work on sync calls (the caller's worker stays blocked during the backoff), on `then` calls (redelivery), and on a flow's `request` (the user retries). A circuit breaker sits on one sync call site and fails calls with reason `circuit_open` while open. Async calls that fail after their retries are counted as dead-lettered per flow, with no separate DLQ node. Failures are reported by reason, the last attempt's reason for retried requests. Failures also make the bottleneck count as real even when average utilization is low, because averages hide an outage.
5. **UI.** Graph canvas editor (React Flow), saved versions of a design, a version-comparison view, and the bottleneck explanation rendered next to the diagram.
   As built: the YAML text stays the single source of truth. The canvas and inspector edit it through a comment-preserving YAML document (`web/src/design/doc.ts`), so the YAML tab and the canvas always agree and the diagram updates as you type. Positions are saved under a `layout:` key the simulation ignores. Dragging from one card to another adds a call; when the source node is called from several places, a dialog asks which, and whether the caller waits. Versions autosave in localStorage per example, with "Reset to the original". Saving to disk is left out on purpose, so the same UI works as a hosted demo.
6. **Scenarios and hosted demo.** A guided scenario library (URL shortener, news feed, Uber, YouTube), each with 3 to 4 evolution steps and short explanations. Deploy publicly.

The README pitch moves from "find the bottleneck in your event-driven architecture" to the sandbox framing when step 2 lands, because that is the first time a "change the design, watch it improve" story works end to end.

## Decisions

1. **Service times are random by default.** New-format files default to `service: exponential`, which is realistic and makes queueing effects visible. `constant` is available per node.
2. **Per-flow priority at a shared node is deferred.** All flows share one FIFO queue per node. Revisit after step 4.
3. **No "what to try next" hints for now.** Results explain the bottleneck (the blame sentence) but do not suggest fixes.
4. **Stay generic.** Build primitives that any architecture uses. Add no feature only because one example (Uber or another) needs it. Scenarios are content built from the primitives, not drivers of the engine.
