"""Building blocks wired together into an architecture graph.

A request arrives from a `Source` and makes a tree of calls. Each call visits
one `Node` (a FIFO queue in front of a worker pool). A worker does the call's
own work, then makes its synchronous `calls` one at a time and stays occupied
(blocked) while it waits for each response. Then it responds to its caller,
and its `then` calls go on asynchronously: nobody waits for them.

A call may be made only some of the time (`probability`). A worker can make
its sync calls one at a time, or all at once and wait for every one
(`parallel`).

A sync call may have a timeout. When it expires, the caller gives up: its own
call fails, and the failure travels up to the request. The abandoned call
still runs to the end, so its work is wasted.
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
    calls: list["CallPlan"] = field(default_factory=list)  # sync, in order
    then: list["CallPlan"] = field(default_factory=list)  # async
    timeout: float | None = None  # how long the caller waits for this call
    probability: float = 1.0  # share of the time this call is made at all
    parallel: bool = False  # make all `calls` at once instead of one by one


@dataclass
class Call:
    """One visit of one request to one node."""

    request: "Request"
    plan: CallPlan
    enqueued: float
    parent: "Call | None" = None
    started: float | None = None
    worked: float | None = None  # own work done; sync calls begin
    finished: float | None = None  # responded to its caller; worker freed
    failed: bool = False  # a sync call below it timed out
    abandoned: bool = False  # its caller stopped waiting (timeout)
    on_response: Callable[["Call"], None] | None = None
    pending: list[tuple["Call", float]] = field(default_factory=list)  # sync calls awaited, with when sent
    todo: list[CallPlan] = field(default_factory=list)  # sync calls not yet sent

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
    responded: float | None = None  # the first call responded
    completed: float | None = None  # every call, async ones included, finished
    failed: bool = False  # the first call failed (a timeout somewhere below it)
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


def send(
    sim: Simulation,
    request: Request,
    plan: CallPlan,
    parent: Call | None = None,
    on_response: Callable[[Call], None] | None = None,
) -> Call:
    """Start a call: count it as outstanding and put it in its node's queue."""
    request.outstanding += 1
    call = Call(request=request, plan=plan, enqueued=sim.now, parent=parent, on_response=on_response)
    request.calls.append(call)
    plan.node.receive(call)
    return call


class Node:
    """N identical workers pulling calls from one FIFO queue, one call each at a time."""

    def __init__(
        self, sim: Simulation, name: str, size: int, rng: random.Random, routing_rng: random.Random | None = None
    ) -> None:
        self.sim = sim
        self.name = name
        self.size = size
        self.rng = rng  # service times
        self.routing_rng = routing_rng or random.Random(0)  # which `probability` calls happen
        self.busy = 0  # workers occupied: working or blocked
        self.blocked = 0  # workers waiting on a sync call
        self.blocked_on: dict[str, float] = {}  # node name -> seconds of waiting on it
        self.wasted = 0  # calls finished after their caller had given up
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
        self.sim.schedule(call.plan.service_time.sample(self.rng), lambda: self._after_work(call))

    def _chosen(self, plan: CallPlan) -> bool:
        # Draw only for calls that might not happen, so adding one leaves other randomness alone.
        return plan.probability >= 1 or self.routing_rng.random() < plan.probability

    def _after_work(self, call: Call) -> None:
        call.worked = self.sim.now
        call.todo = [p for p in call.plan.calls if self._chosen(p)]
        if not call.todo:
            self._finish(call)
            return
        self.blocked += 1
        self._send_sync(call)

    def _send_sync(self, call: Call) -> None:
        """Send the next sync call, or all of them at once when parallel."""
        batch = call.todo if call.plan.parallel else call.todo[:1]
        call.todo = [] if call.plan.parallel else call.todo[1:]
        for plan in batch:
            child = send(
                self.sim, call.request, plan, parent=call,
                on_response=lambda c: self._sync_done(call, c, timed_out=False),
            )
            call.pending.append((child, self.sim.now))
            if plan.timeout is not None:
                self.sim.schedule(plan.timeout, lambda c=child: self._sync_done(call, c, timed_out=True))

    def _sync_done(self, call: Call, child: Call, timed_out: bool) -> None:
        """A sync call responded or timed out. Whichever comes second is ignored."""
        index = next((i for i, (c, _) in enumerate(call.pending) if c is child), None)
        if index is None:
            return
        _, sent = call.pending.pop(index)
        self._record_wait(child, sent)
        if timed_out:
            child.abandoned = True
        if timed_out or child.failed:
            call.failed = True
            # Stop waiting for anything else in flight: its work is now wasted.
            for other, other_sent in call.pending:
                self._record_wait(other, other_sent)
                other.abandoned = True
            call.pending.clear()
            call.todo.clear()
        if call.pending:
            return  # parallel: still waiting for the others
        if call.todo:
            self._send_sync(call)
            return
        self.blocked -= 1
        self._finish(call)

    def _record_wait(self, child: Call, sent: float) -> None:
        name = child.plan.node.name
        self.blocked_on[name] = self.blocked_on.get(name, 0.0) + self.sim.now - sent

    def _finish(self, call: Call) -> None:
        call.finished = self.sim.now
        self.busy -= 1
        request = call.request
        if call.abandoned or _caller_gave_up(call):
            self.wasted += 1
        if call is request.calls[0]:  # the request's first call: what the client waits for
            request.responded = self.sim.now
            request.failed = request.failed or call.failed
        if call.on_response:
            call.on_response(call)
        if not call.failed:
            for child in call.plan.then:
                if self._chosen(child):
                    send(self.sim, request, child)
        request.outstanding -= 1
        if request.outstanding == 0:
            request.completed = self.sim.now
            if self.on_complete:
                self.on_complete(request)
        self.pull()


def _caller_gave_up(call: Call) -> bool:
    """Whether any sync caller above this call stopped waiting for it."""
    parent = call.parent
    while parent is not None:
        if parent.abandoned:
            return True
        parent = parent.parent
    return False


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
        call = send(self.sim, request, self.plan)
        if self.plan.timeout is not None:
            self.sim.schedule(self.plan.timeout, lambda: self._client_timeout(call))
        self._schedule_next()

    def _client_timeout(self, call: Call) -> None:
        """The client stops waiting. The system keeps working on the request."""
        if call.finished is None:
            call.abandoned = True
            call.request.failed = True
