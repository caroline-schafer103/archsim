"""Building blocks wired together into an architecture graph.

A request arrives from a `Source` and makes a tree of calls. Each call visits
one `Node` (a FIFO queue in front of a worker pool). A worker does the call's
own work, then makes its synchronous `calls` one at a time and stays occupied
(blocked) while it waits for each response. Then it responds to its caller,
and its `then` calls go on asynchronously: nobody waits for them.

A call may be made only some of the time (`probability`). A worker can make
its sync calls one at a time, or all at once and wait for every one
(`parallel`).

Calls can fail: a sync call times out, a node's full queue rejects it, the
node fails it at random (`error_rate`), or a circuit breaker refuses to send
it. A failed call may be retried after a backoff. When retries run out, the
caller's own call fails too, so failure travels up to the request. Work that
keeps running after its caller gave up is counted as wasted.
"""

import random
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field

from archsim.engine.core import Simulation
from archsim.engine.distributions import Distribution
from archsim.engine.rates import RateSchedule

class CircuitBreaker:
    """Stops sending calls to a node while too many recent ones fail.

    Closed: calls go through, and the last `window` outcomes are tracked. When
    at least `failure_rate` of them failed, it opens: calls fail at once
    without being sent. After `cooldown` seconds it lets one trial call
    through; success closes it, failure opens it again.
    """

    def __init__(self, failure_rate: float, window: int, cooldown: float) -> None:
        self.failure_rate = failure_rate
        self.window = window
        self.cooldown = cooldown
        self.state = "closed"
        self.opened = 0  # times it opened
        self._recent: deque[bool] = deque(maxlen=window)
        self._open_until = 0.0
        self._trial_in_flight = False

    def allow(self, now: float) -> bool:
        if self.state == "open" and now >= self._open_until:
            self.state = "half_open"
            self._trial_in_flight = False
        if self.state == "half_open":
            if self._trial_in_flight:
                return False
            self._trial_in_flight = True
            return True
        return self.state == "closed"

    def record(self, ok: bool, now: float) -> None:
        if self.state == "half_open":
            if ok:
                self.state = "closed"
                self._recent.clear()
            else:
                self._open(now)
            return
        if self.state == "open":
            return  # a late answer from before it opened
        self._recent.append(ok)
        if len(self._recent) == self.window and self._recent.count(False) >= self.failure_rate * self.window:
            self._open(now)

    def _open(self, now: float) -> None:
        self.state = "open"
        self.opened += 1
        self._open_until = now + self.cooldown
        self._recent.clear()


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
    retries: int = 0  # extra attempts after a failure
    backoff: float = 0.0  # seconds before the first retry; doubles each time
    breaker: CircuitBreaker | None = None

    def retry_delay(self, attempt: int) -> float:
        """Delay before attempt `attempt + 1`, after attempt `attempt` failed."""
        return self.backoff * 2 ** (attempt - 1)


@dataclass
class Call:
    """One attempt by one request at one node."""

    request: "Request"
    plan: CallPlan
    enqueued: float
    parent: "Call | None" = None
    attempt: int = 1
    started: float | None = None
    worked: float | None = None  # own work done; sync calls begin
    finished: float | None = None  # responded to its caller; worker freed
    failed: bool = False
    reason: str | None = None  # why it failed: timeout, rejected, error, circuit_open
    abandoned: bool = False  # its caller stopped waiting (timeout)
    on_response: Callable[["Call"], None] | None = None
    # Sync calls awaited: (call, when sent, its plan, attempt number).
    pending: list[tuple["Call", float, CallPlan, int]] = field(default_factory=list)
    todo: list[CallPlan] = field(default_factory=list)  # sync calls not yet sent
    retrying: int = 0  # sync calls waiting out a backoff before their next attempt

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
    responded: float | None = None  # the client got its answer, or gave up for good
    completed: float | None = None  # every call, async ones included, finished
    failed: bool = False
    failure: str | None = None  # why: timeout, rejected, error, circuit_open
    dead_lettered: int = 0  # async calls that failed after all their retries
    attempts: int = 0  # by the client
    root: Call | None = None  # the client's current attempt
    calls: list[Call] = field(default_factory=list)
    outstanding: int = 0  # calls sent (or waiting to be retried) but not yet finished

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
    attempt: int = 1,
) -> Call:
    """Start a call: count it as outstanding and put it in its node's queue."""
    request.outstanding += 1
    call = Call(request=request, plan=plan, enqueued=sim.now, parent=parent, on_response=on_response, attempt=attempt)
    request.calls.append(call)
    plan.node.receive(call)
    return call


def hold_until_retry(sim: Simulation, request: Request, delay: float, retry: Callable[[], None]) -> None:
    """Run `retry` after `delay`, keeping the request open (not complete) meanwhile."""
    request.outstanding += 1

    def go() -> None:
        retry()
        request.outstanding -= 1

    sim.schedule(delay, go)


class Node:
    """N identical workers pulling calls from one FIFO queue, one call each at a time."""

    def __init__(
        self,
        sim: Simulation,
        name: str,
        size: int,
        rng: random.Random,
        routing_rng: random.Random | None = None,
        queue_limit: int | None = None,
        error_rate: float = 0.0,
        error_rng: random.Random | None = None,
    ) -> None:
        self.sim = sim
        self.name = name
        self.size = size  # workers available now (fewer during an outage)
        self.rng = rng  # service times
        self.routing_rng = routing_rng or random.Random(0)  # which `probability` calls happen
        self.queue_limit = queue_limit
        self.error_rate = error_rate
        self.error_rng = error_rng or random.Random(0)
        self.busy = 0  # workers occupied: working or blocked
        self.blocked = 0  # workers waiting on a sync call
        self.blocked_on: dict[str, float] = {}  # node name -> seconds of waiting on it
        self.wasted = 0  # calls finished after their caller had given up
        self.rejected = 0  # turned away because the queue was full
        self.errors = 0  # failed by error_rate
        self.retries = 0  # calls received that were retries
        self.short_circuited = 0  # calls a circuit breaker refused to send here
        self.calls: list[Call] = []  # every call that has entered this node
        self._queue: deque[Call] = deque()
        self.on_complete: Callable[[Request], None] | None = None

    def __len__(self) -> int:
        return len(self._queue)

    def set_capacity(self, workers: int) -> None:
        """Change how many workers can take calls, e.g. during an outage. Busy ones finish their call."""
        self.size = workers
        self.pull()

    def receive(self, call: Call) -> None:
        self.calls.append(call)
        if call.attempt > 1:
            self.retries += 1
        if self.queue_limit is not None and self.busy >= self.size and len(self._queue) >= self.queue_limit:
            self.rejected += 1
            # Answer on the next tick, so the caller has finished recording the call first.
            self.sim.schedule(0, lambda: self._reject(call))
            return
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
        if self.error_rate > 0 and self.error_rng.random() < self.error_rate:
            self.errors += 1
            call.failed, call.reason = True, "error"
            self._finish(call)
            return
        call.todo = [p for p in call.plan.calls if self._chosen(p)]
        if not call.todo:
            self._finish(call)
            return
        self.blocked += 1
        self._send_sync(call)

    # --- Sync calls: send, wait, retry ---

    def _send_sync(self, call: Call) -> None:
        """Send the next sync call, or all of them at once when parallel."""
        batch = call.todo if call.plan.parallel else call.todo[:1]
        call.todo = [] if call.plan.parallel else call.todo[1:]
        for plan in batch:
            self._attempt(call, plan, 1)

    def _attempt(self, call: Call, plan: CallPlan, attempt: int) -> None:
        if plan.breaker and not plan.breaker.allow(self.sim.now):
            plan.node.short_circuited += 1
            # Fail on the next tick, never in the middle of sending a parallel batch.
            call.retrying += 1

            def refused() -> None:
                call.retrying -= 1
                self._attempt_failed(call, plan, attempt, "circuit_open")

            self.sim.schedule(0, refused)
            return
        child = send(
            self.sim, call.request, plan, parent=call,
            on_response=lambda c: self._sync_done(call, c, timed_out=False),
            attempt=attempt,
        )
        call.pending.append((child, self.sim.now, plan, attempt))
        if plan.timeout is not None:
            self.sim.schedule(plan.timeout, lambda: self._sync_done(call, child, timed_out=True))

    def _sync_done(self, call: Call, child: Call, timed_out: bool) -> None:
        """A sync call responded or timed out. Whichever comes second is ignored."""
        index = next((i for i, entry in enumerate(call.pending) if entry[0] is child), None)
        if index is None:
            return
        _, sent, plan, attempt = call.pending.pop(index)
        self._record_wait(child, sent)
        ok = not timed_out and not child.failed
        if plan.breaker:
            plan.breaker.record(ok, self.sim.now)
        if ok:
            self._maybe_done(call)
            return
        if timed_out:
            child.abandoned = True
        self._attempt_failed(call, plan, attempt, "timeout" if timed_out else child.reason or "error")

    def _attempt_failed(self, call: Call, plan: CallPlan, attempt: int, reason: str) -> None:
        if not call.failed and attempt <= plan.retries:
            call.retrying += 1

            def retry() -> None:
                call.retrying -= 1
                if call.failed:  # a parallel sibling failed meanwhile
                    self._maybe_done(call)
                else:
                    self._attempt(call, plan, attempt + 1)

            self.sim.schedule(plan.retry_delay(attempt), retry)
            return
        if not call.failed:
            call.failed, call.reason = True, reason
            # Stop waiting for anything else in flight: its work is now wasted.
            for other, other_sent, _, _ in call.pending:
                self._record_wait(other, other_sent)
                other.abandoned = True
            call.pending.clear()
            call.todo.clear()
        self._maybe_done(call)

    def _maybe_done(self, call: Call) -> None:
        if call.pending or call.retrying:
            return  # still waiting for a parallel call or a retry
        if call.todo:
            self._send_sync(call)
            return
        self.blocked -= 1
        self._finish(call)

    def _record_wait(self, child: Call, sent: float) -> None:
        name = child.plan.node.name
        self.blocked_on[name] = self.blocked_on.get(name, 0.0) + self.sim.now - sent

    # --- Finishing ---

    def _reject(self, call: Call) -> None:
        call.failed, call.reason = True, "rejected"
        self._complete(call)

    def _finish(self, call: Call) -> None:
        self.busy -= 1
        if call.abandoned or _caller_gave_up(call):
            self.wasted += 1
        self._complete(call)
        self.pull()

    def _complete(self, call: Call) -> None:
        """Answer the caller, hand on async work, and close the call."""
        call.finished = self.sim.now
        request = call.request
        if call.on_response:
            call.on_response(call)
        if not call.failed:
            for child in call.plan.then:
                if self._chosen(child):
                    self._send_async(request, child, 1)
        request.outstanding -= 1
        if request.outstanding == 0:
            request.completed = self.sim.now
            if self.on_complete:
                self.on_complete(request)

    def _send_async(self, request: Request, plan: CallPlan, attempt: int) -> None:
        def done(child: Call) -> None:
            if not child.failed:
                return
            if attempt <= plan.retries:  # the queue redelivers it
                hold_until_retry(
                    self.sim, request, plan.retry_delay(attempt), lambda: self._send_async(request, plan, attempt + 1)
                )
            else:
                request.dead_lettered += 1

        send(self.sim, request, plan, on_response=done, attempt=attempt)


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
        self._attempt(request, 1)
        self._schedule_next()

    def _attempt(self, request: Request, attempt: int) -> None:
        """The client sends the request (again, if this is a retry)."""
        request.attempts = attempt
        call = send(
            self.sim, request, self.plan,
            on_response=lambda c: self._answered(request, c, timed_out=False),
            attempt=attempt,
        )
        request.root = call
        if self.plan.timeout is not None:
            self.sim.schedule(self.plan.timeout, lambda: self._answered(request, call, timed_out=True))

    def _answered(self, request: Request, call: Call, timed_out: bool) -> None:
        """The attempt answered, or the client gave up waiting. Retry, or settle the request."""
        if request.root is not call or (timed_out and call.finished is not None):
            return  # an old attempt, or a timeout after the answer came
        request.root = None
        if not timed_out and not call.failed:
            request.responded = self.sim.now
            return
        if timed_out:
            call.abandoned = True  # the system keeps working on it: wasted
        if request.attempts <= self.plan.retries:
            hold_until_retry(
                self.sim, request, self.plan.retry_delay(request.attempts),
                lambda: self._attempt(request, request.attempts + 1),
            )
            return
        request.failed = True
        request.failure = "timeout" if timed_out else call.reason or "error"
        request.responded = self.sim.now
