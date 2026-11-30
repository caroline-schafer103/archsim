"""Builds an architecture from a config, runs it, and summarizes the results.

This is the seam between the public models and the engine. The engine knows
nothing about configs; this module wires components together and turns raw
measurements into `SimResults`.
"""

import random
from collections import Counter
from dataclasses import dataclass
from statistics import fmean

from archsim.engine import (
    CallPlan,
    CircuitBreaker,
    Constant,
    Distribution,
    Exponential,
    Node,
    RateSchedule,
    RateWindow,
    Recorder,
    Request,
    Simulation,
    Source,
    percentile,
    recovery_time,
)
from archsim.models import (
    AnyConfig,
    BlameStep,
    Bottleneck,
    CallSpec,
    FlowResults,
    GraphConfig,
    Sample,
    SimConfig,
    SimResults,
    StageResults,
)


def _mean(values: list[float]) -> float:
    return fmean(values) if values else 0.0


def _distribution(pattern: str, mean: float) -> Distribution:
    return Constant(mean) if pattern == "constant" else Exponential(mean)


def _samples(recorder: Recorder) -> list[Sample]:
    return [Sample(time=t, queue_depth=d, busy_workers=b) for t, d, b in recorder.samples]


class _Streams:
    """Names of the random streams, so the same seed always means the same randomness.

    Graph files key streams by name: adding a node or flow in a new version
    of a design leaves everyone else's randomness alone, so versions compare
    fairly. Pipelines keep their original index-based names, so their results
    are identical to earlier versions of ArchSim for the same seed.
    """

    def __init__(self, seed: int | None, legacy: bool) -> None:
        self.seed = seed
        self.legacy = legacy

    def service(self, index: int, node: str) -> random.Random:
        if self.legacy:
            suffix = "" if index == 0 else f"-{index}"
            return random.Random(f"{self.seed}-service{suffix}")
        return random.Random(f"{self.seed}-service-{node}")

    def errors(self, node: str) -> random.Random:
        return random.Random(f"{self.seed}-errors-{node}")

    def routing(self, node: str) -> random.Random:
        return random.Random(f"{self.seed}-routing-{node}")

    def arrivals(self, flow: str) -> random.Random:
        if self.legacy:
            return random.Random(f"{self.seed}-arrivals")
        return random.Random(f"{self.seed}-arrivals-{flow}")


@dataclass
class _BuiltNode:
    name: str
    node: Node
    recorder: Recorder


def run(config: AnyConfig) -> SimResults:
    # Pin a seed so every run is reproducible, even if the user didn't pick one.
    if config.seed is None and config.is_random:
        config = config.with_seed(random.randrange(2**31))
    graph = config.to_graph()
    streams = _Streams(graph.seed, legacy=isinstance(config, SimConfig))
    duration = graph.duration

    sim = Simulation()
    completed: list[Request] = []

    built: dict[str, _BuiltNode] = {}
    for index, (name, spec) in enumerate(graph.nodes.items()):
        node = Node(
            sim, name, spec.workers, streams.service(index, name), streams.routing(name),
            queue_limit=spec.queue_limit, error_rate=spec.error_rate, error_rng=streams.errors(name),
        )
        for outage in spec.outages:
            sim.schedule_at(outage.start, lambda n=node, w=outage.workers: n.set_capacity(w))
            if outage.end < duration:
                sim.schedule_at(outage.end, lambda n=node, w=spec.workers: n.set_capacity(w))
        node.on_complete = completed.append
        built[name] = _BuiltNode(name, node, Recorder(sim, [node]))
    system = Recorder(sim, [b.node for b in built.values()])

    def plan(call: CallSpec) -> CallPlan:
        spec = graph.nodes[call.node]
        mean = call.service_time if call.service_time is not None else spec.service_time
        return CallPlan(
            built[call.node].node,
            _distribution(spec.service, mean),
            calls=plans(graph.sync_calls(call)),
            then=plans(graph.async_calls(call)),
            timeout=call.timeout,
            probability=call.probability,
            parallel=call.parallel,
            retries=call.retries,
            backoff=call.backoff,
            breaker=(
                CircuitBreaker(b.failure_rate, b.window, b.cooldown) if (b := call.circuit_breaker) else None
            ),
        )

    def plans(calls: list[CallSpec]) -> list[CallPlan]:
        # `repeat` is just the same call several times in a row.
        return [p for c in calls for p in [plan(c)] * c.repeat]

    # Each flow's arrivals use their own stream, so every config with the same
    # seed sees the same traffic, and comparisons are apples-to-apples.
    sources = [
        Source(
            sim,
            flow_name,
            RateSchedule(flow.rate, [RateWindow(s.start, s.end, s.multiplier) for s in flow.spikes]),
            gap_for=lambda mean, pattern=flow.arrivals: _distribution(pattern, mean),
            rng=streams.arrivals(flow_name),
            plan=plan(flow.request),
        )
        for flow_name, flow in graph.flows.items()
    ]

    for source in sources:
        source.start()
    sim.run(until=duration)
    for b in built.values():
        b.recorder.finish(duration)
    system.finish(duration)

    nodes = list(built.values())
    stages = [_node_results(b, graph, duration) for b in nodes]
    completed = [r for r in completed if not r.failed]
    latencies = [r.completion_latency for r in completed]
    spikes = [s for f in graph.flows.values() for s in f.spikes]

    return SimResults(
        config=config,
        generated=sum(len(s.generated) for s in sources),
        completed=len(completed),
        in_queue_at_end=sum(s.in_queue_at_end for s in stages),
        in_progress_at_end=sum(s.in_progress_at_end for s in stages),
        avg_queue_depth=system.queue_area / duration,
        max_queue_depth=system.max_queue_depth,
        avg_wait_time=_mean([r.total_wait for r in completed]),
        avg_processing_time=_mean([r.total_processing for r in completed]),
        avg_latency=_mean(latencies),
        p50_latency=percentile(latencies, 50),
        p95_latency=percentile(latencies, 95),
        p99_latency=percentile(latencies, 99),
        throughput=len(completed) / duration,
        spike_recovery=[recovery_time(system.samples, s.start, s.end) for s in spikes],
        flows=[_flow_results(s, duration) for s in sources],
        stages=stages,
        bottleneck=_bottleneck(nodes, stages, duration),
        timeseries=_samples(system),
    )


def _flow_results(source: Source, duration: float) -> FlowResults:
    ok = [r for r in source.generated if not r.failed]
    responses = [r.response_latency for r in ok if r.responded is not None]
    completions = [r.completion_latency for r in ok if r.completed is not None]
    return FlowResults(
        name=source.flow,
        generated=len(source.generated),
        responded=sum(1 for r in source.generated if r.responded is not None),
        failed=sum(1 for r in source.generated if r.failed),
        failures=dict(Counter(r.failure for r in source.generated if r.failed)),
        retried=sum(1 for r in source.generated if r.attempts > 1),
        dead_lettered=sum(r.dead_lettered for r in source.generated),
        completed=len(completions),
        avg_response_latency=_mean(responses),
        p50_response_latency=percentile(responses, 50),
        p95_response_latency=percentile(responses, 95),
        p99_response_latency=percentile(responses, 99),
        avg_completion_latency=_mean(completions),
        p50_completion_latency=percentile(completions, 50),
        p95_completion_latency=percentile(completions, 95),
        p99_completion_latency=percentile(completions, 99),
        throughput=len(completions) / duration,
    )


def _node_results(b: _BuiltNode, graph: GraphConfig, duration: float) -> StageResults:
    spec = graph.nodes[b.name]
    calls = b.node.calls
    return StageResults(
        name=b.name,
        workers=spec.workers,
        capacity=spec.workers / spec.service_time,
        completed=sum(1 for c in calls if c.finished is not None),
        in_queue_at_end=len(b.node),
        in_progress_at_end=b.node.busy,
        avg_queue_depth=b.recorder.queue_area / duration,
        max_queue_depth=b.recorder.max_queue_depth,
        avg_wait_time=_mean([c.wait_time for c in calls if c.wait_time is not None]),
        avg_processing_time=_mean([c.processing_time for c in calls if c.processing_time is not None]),
        utilization=b.recorder.busy_area / (spec.workers * duration),
        waiting_utilization=b.recorder.blocked_area / (spec.workers * duration),
        waiting_on=_shares(b.node.blocked_on),
        wasted=b.node.wasted,
        rejected=b.node.rejected,
        errors=b.node.errors,
        retries=b.node.retries,
        short_circuited=b.node.short_circuited,
        timeseries=_samples(b.recorder),
    )


def _shares(seconds: dict[str, float]) -> dict[str, float]:
    total = sum(seconds.values())
    return {name: t / total for name, t in seconds.items()} if total > 0 else {}


# Below this time-weighted queue depth, all queues combined, nothing really
# waits, so no node is called the bottleneck.
MIN_QUEUEING = 0.01

# A node is blamed on another when its workers spend more than this share of
# their busy time waiting on sync calls.
BLAME_THRESHOLD = 0.5


def _bottleneck(nodes: list[_BuiltNode], stages: list[StageResults], duration: float) -> Bottleneck | None:
    """Where work piles up, traced back to the node causing it.

    Work piles up at the node holding the most queued work over time: by
    Little's law, its time-weighted queue depth is proportional to the time
    calls spend waiting there. But with sync calls, a node can queue only
    because its workers are stuck waiting on a slower node downstream. So
    while most of a node's busy time is waiting, follow the node it waits on
    most, and blame the last one.
    """
    areas = [b.recorder.queue_area for b in nodes]
    total = sum(areas)
    if total <= 1e-9 or total / duration < MIN_QUEUEING:
        return None
    i = max(range(len(areas)), key=areas.__getitem__)
    by_name = {s.name: s for s in stages}
    current = stages[i]
    chain: list[BlameStep] = []
    seen = {current.name}
    while current.utilization > 0 and current.waiting_on:
        waiting = current.waiting_utilization / current.utilization
        if waiting <= BLAME_THRESHOLD:
            break
        target = max(current.waiting_on, key=current.waiting_on.__getitem__)
        if target in seen:
            break
        chain.append(BlameStep(node=current.name, waits_on=target, waiting_share=waiting * current.waiting_on[target]))
        seen.add(target)
        current = by_name[target]
    return Bottleneck(stage=current.name, utilization=current.utilization, wait_share=areas[i] / total, chain=chain)


def compare(configs: list[AnyConfig]) -> list[SimResults]:
    return [run(c) for c in configs]
