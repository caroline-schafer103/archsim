"""Public data contract: what goes into a simulation and what comes out.

These are Pydantic models so config files, the future API (FastAPI) and UI
can all reuse them directly for validation and JSON serialization. The shape
of `SimConfig` is exactly the shape of an architecture YAML file.
"""

import re
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

ArrivalPattern = Literal["constant", "poisson"]
ServicePattern = Literal["constant", "exponential"]


class _Strict(BaseModel):
    # Reject unknown keys so typos in config files fail loudly.
    model_config = ConfigDict(extra="forbid")


class Spike(_Strict):
    """A period of increased (or reduced) traffic."""

    start: float = Field(ge=0, description="Seconds into the simulation")
    duration: float = Field(gt=0, description="Seconds the spike lasts")
    multiplier: float = Field(gt=0, description="Arrival rate multiplier, e.g. 3 = triple traffic")

    @property
    def end(self) -> float:
        return self.start + self.duration


class Workload(_Strict):
    """What arrives at the system, and for how long we simulate."""

    rate: float = Field(gt=0, description="Average events per second")
    duration: float = Field(gt=0, description="Simulated seconds to run")
    arrivals: ArrivalPattern = Field(
        "constant", description="constant: evenly spaced; poisson: random, independent arrivals"
    )
    seed: int | None = Field(None, description="Random seed; same seed gives identical runs")
    spikes: list[Spike] = Field(default_factory=list, description="Traffic spikes during the run")


class Stage(_Strict):
    """A queue plus a pool of workers that process its events."""

    name: str = Field(pattern=r"^[A-Za-z0-9_-]+$")
    workers: int = Field(ge=1, description="Number of parallel workers")
    service_time: float = Field(gt=0, description="Average seconds to process one event")
    service: ServicePattern = Field(
        "constant", description="constant: every event takes service_time; exponential: random around it"
    )

    @property
    def capacity(self) -> float:
        """Events per second this stage can process when fully busy."""
        return self.workers / self.service_time


class SimConfig(_Strict):
    """A pipeline: one workload flowing through stages in order.

    Shorthand for the simplest graph: `to_graph()` turns it into one flow
    named 'workload' whose stages hand work on with `then`.
    """

    name: str = "baseline"
    workload: Workload
    stages: list[Stage] = Field(min_length=1)

    @field_validator("stages")
    @classmethod
    def _unique_stage_names(cls, stages: list[Stage]) -> list[Stage]:
        names = [s.name for s in stages]
        if len(names) != len(set(names)):
            raise ValueError(f"stage names must be unique, got {names}")
        return stages

    @property
    def is_random(self) -> bool:
        return self.workload.arrivals != "constant" or any(s.service != "constant" for s in self.stages)

    @property
    def duration(self) -> float:
        return self.workload.duration

    @property
    def seed(self) -> int | None:
        return self.workload.seed

    def with_seed(self, seed: int) -> "SimConfig":
        return self.model_copy(update={"workload": self.workload.model_copy(update={"seed": seed})})

    def to_graph(self) -> "GraphConfig":
        call: CallSpec | None = None
        for s in reversed(self.stages):
            call = CallSpec(node=s.name, then=[call] if call else [])
        w = self.workload
        return GraphConfig(
            name=self.name,
            duration=w.duration,
            seed=w.seed,
            nodes={s.name: Node(workers=s.workers, service_time=s.service_time, service=s.service) for s in self.stages},
            flows={"workload": Flow(rate=w.rate, arrivals=w.arrivals, spikes=w.spikes, request=call)},
        )

    def stage(self, name: str) -> Stage:
        for s in self.stages:
            if s.name == name:
                return s
        raise KeyError(f"no stage named '{name}' (stages: {', '.join(s.name for s in self.stages)})")

    @classmethod
    def single_stage(
        cls,
        *,
        arrival_rate: float,
        workers: int,
        service_time: float,
        duration: float,
        arrivals: ArrivalPattern = "constant",
        service: ServicePattern = "constant",
        seed: int | None = None,
        spikes: list[Spike] | None = None,
        name: str = "baseline",
    ) -> "SimConfig":
        """Shortcut for the classic Producer -> Queue -> Workers pipeline."""
        return cls(
            name=name,
            workload=Workload(
                rate=arrival_rate, duration=duration, arrivals=arrivals, seed=seed, spikes=spikes or []
            ),
            stages=[Stage(name="workers", workers=workers, service_time=service_time, service=service)],
        )

    def expected_calls(self) -> float:
        return self.to_graph().expected_calls()


# --- Graph architectures: nodes (capacity) and flows (behavior) ---

NAME_PATTERN = r"^[A-Za-z0-9_-]+$"
MAX_CALL_DEPTH = 10


NodeType = Literal["service", "cache", "topic"]


class Outage(_Strict):
    """A time window when a node has fewer workers, e.g. a crash or a bad deploy."""

    start: float = Field(ge=0, description="Seconds into the simulation")
    duration: float = Field(gt=0, description="Seconds it lasts")
    workers: int = Field(0, ge=0, description="Workers still up during the outage (0 = fully down)")

    @property
    def end(self) -> float:
        return self.start + self.duration


class CircuitBreakerSpec(_Strict):
    """Stop calling a failing node for a while, so callers fail fast instead of piling up."""

    failure_rate: float = Field(0.5, gt=0, le=1, description="Open when this share of recent calls failed")
    window: int = Field(20, ge=1, description="How many recent calls to judge by")
    cooldown: float = Field(5, gt=0, description="Seconds to stay open before trying one call again")

# A topic is a message broker: publishing is cheap and it handles a lot at once.
TOPIC_DEFAULTS = {"workers": 100, "service_time": 0.001}


class Node(_Strict):
    """A component: a FIFO queue in front of a pool of identical workers.

    Every type is built from the same parts. A cache is a node whose calls
    also call `backing` on a miss. A topic is a node whose calls are copied,
    asynchronously, to every subscriber.
    """

    type: NodeType = Field("service", description="service, cache, or topic")
    workers: int = Field(ge=1, description="Requests it handles at once, e.g. instances x threads, or DB connections")
    service_time: float = Field(gt=0, description="Average seconds of work per call")
    service: ServicePattern = Field(
        "exponential", description="exponential: random around service_time; constant: always service_time"
    )
    hit_ratio: float | None = Field(None, ge=0, le=1, description="Cache only: share of lookups found in the cache")
    backing: str | None = Field(None, description="Cache only: the node a miss falls through to, e.g. a database")
    subscribers: list["CallSpec"] = Field(
        default_factory=list, description="Topic only: each subscriber gets every message, asynchronously"
    )
    queue_limit: int | None = Field(
        None, ge=0, description="Reject calls (they fail at once) when this many are already waiting"
    )
    error_rate: float = Field(0, ge=0, le=1, description="Share of calls that fail after doing their work")
    outages: list[Outage] = Field(default_factory=list, description="Windows with fewer workers")

    @model_validator(mode="before")
    @classmethod
    def _topic_defaults(cls, data: object) -> object:
        if isinstance(data, dict) and data.get("type") == "topic":
            return {**TOPIC_DEFAULTS, **data}
        return data

    @model_validator(mode="after")
    def _check_type_fields(self) -> "Node":
        if self.type == "cache":
            if self.hit_ratio is None or self.backing is None:
                raise ValueError("a cache needs hit_ratio and backing")
        elif self.hit_ratio is not None or self.backing is not None:
            raise ValueError("hit_ratio and backing only apply to type: cache")
        if self.type == "topic" and not self.subscribers:
            raise ValueError("a topic needs at least one subscriber")
        if self.type != "topic" and self.subscribers:
            raise ValueError("subscribers only apply to type: topic")
        return self


class CallSpec(_Strict):
    """One visit to a node, and the work it hands on afterwards."""

    node: str
    service_time: float | None = Field(None, gt=0, description="Override the node's service_time for this call")
    calls: list["CallSpec"] = Field(
        default_factory=list, description="Sync, in order: the worker waits for each response"
    )
    then: list["CallSpec"] = Field(
        default_factory=list, description="Async: sent after this call responds; nobody waits for them"
    )
    timeout: float | None = Field(
        None, gt=0, description="Seconds the caller (or, on a flow's request, the client) waits before giving up"
    )
    repeat: int = Field(1, ge=1, le=100, description="Make this call this many times")
    probability: float = Field(1, gt=0, le=1, description="Make this call only this share of the time")
    parallel: bool = Field(False, description="Make all of this call's sync `calls` at once, and wait for all of them")
    retries: int = Field(0, ge=0, le=10, description="Try again this many times after a failure or timeout")
    backoff: float = Field(0, ge=0, description="Seconds before the first retry; doubles for each later one")
    circuit_breaker: CircuitBreakerSpec | None = Field(
        None, description="Sync calls only: stop sending while too many recent calls fail"
    )

    def walk(self):
        """This call and every call written below it (not cache misses or topic subscribers)."""
        yield self
        for child in [*self.calls, *self.then]:
            yield from child.walk()


class Flow(_Strict):
    """A kind of traffic: how often requests arrive and what each one does."""

    rate: float = Field(gt=0, description="Average requests per second")
    arrivals: ArrivalPattern = Field("poisson", description="poisson: random; constant: evenly spaced")
    spikes: list[Spike] = Field(default_factory=list, description="Traffic spikes for this flow")
    request: CallSpec = Field(description="The first call each request makes")

    @property
    def has_timeouts(self) -> bool:
        return any(c.timeout is not None for c in self.request.walk())


class GraphConfig(_Strict):
    """An architecture: nodes provide capacity, flows describe traffic through them."""

    name: str = "baseline"
    duration: float = Field(gt=0, description="Simulated seconds to run")
    seed: int | None = Field(None, description="Random seed; same seed gives identical runs")
    nodes: dict[str, Node] = Field(min_length=1)
    flows: dict[str, Flow] = Field(min_length=1)
    layout: dict[str, tuple[float, float]] = Field(
        default_factory=dict,
        description="Where the canvas editor draws each node (and 'flow:<name>'); ignored by the simulation",
    )

    @model_validator(mode="after")
    def _check_names_and_calls(self) -> "GraphConfig":
        for name in [*self.nodes, *self.flows]:
            if not re.match(NAME_PATTERN, name):
                raise ValueError(f"invalid name '{name}': use letters, digits, '-' and '_'")
        shared = set(self.nodes) & set(self.flows)
        if shared:
            raise ValueError(f"nodes and flows need different names, both use: {', '.join(sorted(shared))}")
        for name, node in self.nodes.items():
            for o in node.outages:
                if o.workers >= node.workers:
                    raise ValueError(f"node '{name}': an outage must leave fewer than its {node.workers} workers")
            if node.type == "cache" and node.backing not in self.nodes:
                raise ValueError(f"cache '{name}': unknown backing node '{node.backing}'")
            if node.backing == name:
                raise ValueError(f"cache '{name}' can't be its own backing node")
        for flow_name, flow in self.flows.items():
            if flow.request.probability < 1:
                raise ValueError(f"{flow_name}: the first call always happens; remove its probability")
            self._check_call(flow.request, [flow_name], sync=True)  # the client waits for it
        return self

    def _check_call(self, call: CallSpec, path: list[str], sync: bool) -> None:
        path = [*path, call.node]
        where = " > ".join(path)
        if call.node not in self.nodes:
            raise ValueError(f"{where}: unknown node '{call.node}' (nodes: {', '.join(self.nodes)})")
        if len(path) - 1 > MAX_CALL_DEPTH:
            raise ValueError(
                f"{where}: calls nest more than {MAX_CALL_DEPTH} deep (check for caches or topics that lead in a circle)"
            )
        if call.timeout is not None and not sync:
            raise ValueError(f"{where}: timeout only applies to calls someone waits for, not 'then' calls")
        if call.circuit_breaker is not None and (not sync or len(path) == 2):
            raise ValueError(f"{where}: circuit_breaker only applies to sync calls between nodes")
        if call.parallel and len(call.calls) + (self.nodes[call.node].type == "cache") < 2:
            raise ValueError(f"{where}: parallel needs at least two sync calls")
        for child in self.sync_calls(call):
            self._check_call(child, path, sync=True)
        for child in self.async_calls(call):
            self._check_call(child, path, sync=False)

    def sync_calls(self, call: CallSpec) -> list[CallSpec]:
        """The calls a worker waits for: a cache's miss first, then the calls written in the file."""
        node = self.nodes[call.node]
        if node.type == "cache":
            miss = CallSpec(node=node.backing, probability=round(1 - node.hit_ratio, 12))
            return [miss, *call.calls] if node.hit_ratio < 1 else list(call.calls)
        return list(call.calls)

    def async_calls(self, call: CallSpec) -> list[CallSpec]:
        """The calls handed on without waiting: `then`, plus a topic's subscribers."""
        node = self.nodes[call.node]
        return [*call.then, *(node.subscribers if node.type == "topic" else [])]

    def walk(self, call: CallSpec):
        """This call and every call below it, cache misses and topic subscribers included."""
        yield call
        for child in [*self.sync_calls(call), *self.async_calls(call)]:
            yield from self.walk(child)

    def has_async(self, flow: Flow) -> bool:
        return any(self.async_calls(c) for c in self.walk(flow.request))

    def calls_per_request(self, flow: Flow) -> float:
        """Expected node visits per request, counting repeats, probabilities, misses and subscribers."""

        def expected(call: CallSpec) -> float:
            below = sum(expected(c) for c in [*self.sync_calls(call), *self.async_calls(call)])
            return call.probability * call.repeat * (1 + below)

        return expected(flow.request)

    @property
    def is_random(self) -> bool:
        return (
            any(f.arrivals != "constant" for f in self.flows.values())
            or any(n.service != "constant" or n.type == "cache" or n.error_rate > 0 for n in self.nodes.values())
            or any(c.probability < 1 for f in self.flows.values() for c in f.request.walk())
        )

    def with_seed(self, seed: int) -> "GraphConfig":
        return self.model_copy(update={"seed": seed})

    def to_graph(self) -> "GraphConfig":
        return self

    def expected_calls(self) -> float:
        """Roughly how many node visits a run makes: the base rate, plus the extra during each spike."""
        total = 0.0
        for f in self.flows.values():
            requests = f.rate * self.duration
            for s in f.spikes:
                overlap = max(0.0, min(s.end, self.duration) - s.start)
                requests += f.rate * (s.multiplier - 1) * overlap
            total += requests * self.calls_per_request(f)
        return total

    def node(self, name: str) -> Node:
        if name not in self.nodes:
            raise KeyError(f"no node named '{name}' (nodes: {', '.join(self.nodes)})")
        return self.nodes[name]


Node.model_rebuild()  # subscribers refer to CallSpec, defined after Node

AnyConfig = SimConfig | GraphConfig


class Sample(BaseModel):
    """Queue and worker state at a moment in simulated time."""

    time: float
    queue_depth: int
    busy_workers: int


class StageResults(BaseModel):
    name: str
    workers: int
    capacity: float = Field(description="Events per second when fully busy")
    completed: int = Field(description="Events this stage finished processing")
    in_queue_at_end: int
    in_progress_at_end: int
    avg_queue_depth: float = Field(description="Time-weighted average")
    max_queue_depth: int
    avg_wait_time: float = Field(description="Queue wait at this stage, over events that started")
    avg_processing_time: float = Field(description="Over events this stage finished")
    utilization: float = Field(description="Fraction of worker capacity in use, working or waiting")
    waiting_utilization: float = Field(
        0.0, description="Fraction of worker capacity spent waiting on sync calls (part of utilization)"
    )
    waiting_on: dict[str, float] = Field(
        default_factory=dict, description="Share of this node's waiting time spent on each downstream node"
    )
    wasted: int = Field(0, description="Calls finished after their caller had already given up (timeout)")
    rejected: int = Field(0, description="Calls turned away because the queue was full")
    errors: int = Field(0, description="Calls failed by error_rate")
    retries: int = Field(0, description="Calls received that were retries of a failed attempt")
    short_circuited: int = Field(0, description="Calls a circuit breaker refused to send here")
    timeseries: list[Sample]


class BlameStep(BaseModel):
    """A node whose workers spend most of their busy time waiting on another node."""

    node: str
    waits_on: str
    waiting_share: float = Field(description="Fraction of this node's busy time spent waiting on `waits_on`")


class Bottleneck(BaseModel):
    stage: str = Field(description="The node causing the waiting")
    utilization: float
    wait_share: float = Field(description="Fraction of all queueing time spent at the node where work piles up")
    chain: list[BlameStep] = Field(
        default_factory=list,
        description="From the node where work piles up to the cause; empty when they are the same node",
    )


class FlowResults(BaseModel):
    """One flow's requests. Latencies are over successful requests (seconds)."""

    name: str
    generated: int
    responded: int = Field(description="Requests whose first call responded, successfully or not")
    failed: int = Field(description="Requests that timed out: the client, or a sync call below it, gave up")
    completed: int = Field(description="Successful requests whose every call, async ones included, finished")
    failures: dict[str, int] = Field(
        default_factory=dict, description="Failed requests by reason: timeout, rejected, error, circuit_open"
    )
    retried: int = Field(0, description="Requests the client sent more than once")
    dead_lettered: int = Field(0, description="Async calls that failed after all their retries")
    avg_response_latency: float = Field(description="Arrival until the first call responded")
    p50_response_latency: float
    p95_response_latency: float
    p99_response_latency: float
    avg_completion_latency: float = Field(description="Arrival until every call finished")
    p50_completion_latency: float
    p95_completion_latency: float
    p99_completion_latency: float
    throughput: float = Field(description="Completed requests per simulated second")


class SimResults(BaseModel):
    config: SimConfig | GraphConfig

    # End-to-end counts
    generated: int
    completed: int = Field(description="Events that made it through every stage")
    in_queue_at_end: int = Field(description="Waiting in any stage's queue")
    in_progress_at_end: int = Field(description="Being processed at any stage")

    # System-wide queueing
    avg_queue_depth: float = Field(description="Time-weighted average, all queues combined")
    max_queue_depth: int = Field(description="All queues combined")

    # End-to-end timing (seconds), over completed events
    avg_wait_time: float = Field(description="Total time spent waiting in queues")
    avg_processing_time: float = Field(description="Total time being processed")
    avg_latency: float = Field(description="Arrival to completion")
    p50_latency: float
    p95_latency: float
    p99_latency: float

    throughput: float = Field(description="Completed events per simulated second")

    spike_recovery: list[float | None] = Field(
        description="Per spike: seconds after it ended until the total backlog returned to its "
        "pre-spike level (None = never recovered during the run)"
    )

    flows: list[FlowResults] = Field(description="Per flow; a pipeline has one flow, 'workload'")
    stages: list[StageResults] = Field(description="Per node (a pipeline's nodes are its stages)")
    bottleneck: Bottleneck | None = Field(description="Stage where most queueing happens; None if nothing waited")

    timeseries: list[Sample] = Field(description="All stages combined")

    def stage(self, name: str) -> StageResults:
        for s in self.stages:
            if s.name == name:
                return s
        raise KeyError(name)

    def flow(self, name: str) -> FlowResults:
        for f in self.flows:
            if f.name == name:
                return f
        raise KeyError(name)
