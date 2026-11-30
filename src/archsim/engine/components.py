"""Building blocks wired together into an architecture graph.

A request arrives from a `Source` and makes a tree of calls. Each call visits
one `Node` (a FIFO queue in front of a worker pool). When a call finishes,
its `then` calls go on to their nodes asynchronously: nobody waits for them.
"""

import random
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field

from archsim.engine.core import Simulation
from archsim.engine.distributions import Distribution
from archsim.engine.rates import RateSchedule


@dataclass
class CallPlan:
    """What one call does: which node, how long its work takes, what follows."""

    node: "Node"
    service_time: Distribution
    then: list["CallPlan"] = field(default_factory=list)


@dataclass
class Call:
    """One visit of one request to one node."""

    request: "Request"
    plan: CallPlan
    enqueued: float
    started: float | None = None
    finished: float | None = None

    @property
    def wait_time(self) -> float | None:
        return None if self.started is None else self.started - self.enqueued

    @property
    def processing_time(self) -> float | None:
        if self.started is None or self.finished is None:
            return None
        return self.finished - self.started


@dataclass
class Request:
    id: int
    flow: str
    arrival_time: float
    responded: float | None = None  # the first call finished
    completed: float | None = None  # every call, async ones included, finished
    calls: list[Call] = field(default_factory=list)
    outstanding: int = 0  # calls sent but not yet finished

    @property
    def response_latency(self) -> float | None:
        return None if self.responded is None else self.responded - self.arrival_time

    @property
    def completion_latency(self) -> float | None:
        return None if self.completed is None else self.completed - self.arrival_time

    @property
    def total_wait(self) -> float:
        return sum(c.wait_time for c in self.calls if c.wait_time is not None)

    @property
    def total_processing(self) -> float:
        return sum(c.processing_time for c in self.calls if c.processing_time is not None)


def send(sim: Simulation, request: Request, plan: CallPlan) -> None:
    """Start a call: count it as outstanding and put it in its node's queue."""
    request.outstanding += 1
    call = Call(request=request, plan=plan, enqueued=sim.now)
    request.calls.append(call)
    plan.node.receive(call)


class Node:
    """N identical workers pulling calls from one FIFO queue, one call each at a time."""

    def __init__(self, sim: Simulation, name: str, size: int, rng: random.Random) -> None:
        self.sim = sim
        self.name = name
        self.size = size
        self.rng = rng
        self.busy = 0
        self.calls: list[Call] = []  # every call that has entered this node
        self._queue: deque[Call] = deque()
        self.on_complete: Callable[[Request], None] | None = None

    def __len__(self) -> int:
        return len(self._queue)

    def receive(self, call: Call) -> None:
        self.calls.append(call)
        self._queue.append(call)
        self.pull()

    def pull(self) -> None:
        while self.busy < self.size and self._queue:
            self._start(self._queue.popleft())

    def _start(self, call: Call) -> None:
        call.started = self.sim.now
        self.busy += 1
        self.sim.schedule(call.plan.service_time.sample(self.rng), lambda: self._finish(call))

    def _finish(self, call: Call) -> None:
        call.finished = self.sim.now
        self.busy -= 1
        request = call.request
        if request.responded is None:
            request.responded = self.sim.now  # the first call is the one the caller waits for
        for child in call.plan.then:
            send(self.sim, request, child)
        request.outstanding -= 1
        if request.outstanding == 0:
            request.completed = self.sim.now
            if self.on_complete:
                self.on_complete(request)
        self.pull()


class Source:
    """Generates one flow's requests following a (possibly time-varying) arrival rate.

    `gap_for(mean)` returns the distribution of gaps between arrivals for a
    given mean gap: Constant for evenly spaced, Exponential for Poisson.
    The first request arrives after one gap (t = 1/rate for constant arrivals).
    """

    def __init__(
        self,
        sim: Simulation,
        flow: str,
        rates: RateSchedule,
        gap_for: Callable[[float], Distribution],
        rng: random.Random,
        plan: CallPlan,
    ) -> None:
        self.sim = sim
        self.flow = flow
        self.rates = rates
        self.gap_for = gap_for
        self.rng = rng
        self.plan = plan
        self.generated: list[Request] = []
        self._next_time = 0.0

    def start(self) -> None:
        self._schedule_next()

    def _schedule_next(self) -> None:
        t = self._next_time
        while True:
            gap = self.gap_for(1 / self.rates.rate_at(t)).sample(self.rng)
            # Round away float drift from repeated adds (e.g. 600 x 0.1 != 60.0),
            # which would otherwise make arrivals at the horizon flaky.
            candidate = round(t + gap, 9)
            change = self.rates.next_change_after(t)
            if change is None or candidate <= change:
                break
            # The rate changes before this arrival: redraw from the change point
            # at the new rate. Exact for Poisson arrivals (they're memoryless).
            t = change
        self._next_time = candidate
        self.sim.schedule_at(candidate, self._emit)

    def _emit(self) -> None:
        request = Request(id=len(self.generated), flow=self.flow, arrival_time=self.sim.now)
        self.generated.append(request)
        send(self.sim, request, self.plan)
        self._schedule_next()
