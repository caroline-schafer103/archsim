"""Failures: outages, bounded queues, errors, retries, circuit breakers, dead letters."""

import pytest
from pydantic import ValidationError

from archsim.cli import main
from archsim.engine import CircuitBreaker
from archsim.runner import run

from tests.test_graph import EXAMPLES, constant_node, graph


def one_flow(request: dict, nodes: dict, rate: float = 1, arrivals: str = "constant", duration: float = 60):
    return graph({"f": {"rate": rate, "arrivals": arrivals, "request": request}}, nodes, duration=duration)


def test_outage_reduces_capacity_for_its_window():
    nodes = {"a": {**constant_node(2, 1), "outages": [{"start": 10, "duration": 10, "workers": 0}]}}
    r = run(one_flow({"node": "a"}, nodes, rate=1, duration=60))
    a = r.stage("a")
    assert a.max_queue_depth >= 9  # nothing served for 10s at 1/s
    assert a.in_queue_at_end == 0  # and it catches up afterwards
    # Requests that arrived during the outage waited for it to end.
    assert r.flow("f").p99_response_latency == pytest.approx(10, abs=1.1)


def test_outage_must_leave_fewer_workers():
    with pytest.raises(ValidationError, match="fewer than"):
        one_flow({"node": "a"}, {"a": {**constant_node(2, 1), "outages": [{"start": 0, "duration": 1, "workers": 2}]}})


def test_full_queue_rejects_calls_immediately():
    nodes = {"a": {**constant_node(1, 1), "queue_limit": 2}}
    r = run(one_flow({"node": "a"}, nodes, rate=4, duration=30))
    flow, a = r.flow("f"), r.stage("a")
    assert a.max_queue_depth <= 2
    assert flow.failures == {"rejected": flow.failed} and flow.failed > 0
    assert a.rejected == flow.failed


def test_rejection_reaches_a_waiting_caller():
    nodes = {"a": constant_node(10, 0.01), "b": {**constant_node(1, 1), "queue_limit": 0}}
    r = run(one_flow({"node": "a", "calls": [{"node": "b"}]}, nodes, rate=4, duration=30))
    flow = r.flow("f")
    assert flow.failures.get("rejected", 0) == r.stage("b").rejected > 0
    assert flow.responded >= flow.generated - 3  # callers aren't left waiting forever


def test_error_rate_fails_that_share_of_calls():
    nodes = {"a": {"workers": 50, "service_time": 0.01, "error_rate": 0.2}}
    r = run(one_flow({"node": "a"}, nodes, rate=100, arrivals="poisson", duration=60))
    flow = r.flow("f")
    assert flow.failed / flow.generated == pytest.approx(0.2, abs=0.02)
    assert flow.failures == {"error": flow.failed}


def test_retries_recover_from_random_errors():
    nodes = {"a": constant_node(50, 0.01), "b": {"workers": 50, "service_time": 0.01, "error_rate": 0.3}}
    request = {"node": "a", "calls": [{"node": "b", "retries": 3}]}
    r = run(one_flow(request, nodes, rate=100, arrivals="poisson", duration=60))
    flow, b = r.flow("f"), r.stage("b")
    assert flow.failed / flow.generated == pytest.approx(0.3**4, abs=0.005)
    # Retries per request: 0.3 + 0.3^2 + 0.3^3 on average.
    assert b.retries / flow.generated == pytest.approx(0.3 + 0.09 + 0.027, abs=0.03)


def test_backoff_doubles_between_attempts():
    nodes = {"a": constant_node(1, 0.1), "b": {**constant_node(1, 0.1), "error_rate": 1}}
    request = {"node": "a", "calls": [{"node": "b", "retries": 2, "backoff": 1}]}
    r = run(one_flow(request, nodes, rate=0.2, duration=20))
    # a's work, then 3 attempts at b of 0.1s with 1s and 2s between them.
    assert r.stage("a").avg_processing_time == pytest.approx(0.1 + 0.1 + 1 + 0.1 + 2 + 0.1)


def test_client_retries_resend_the_whole_request():
    nodes = {"a": {**constant_node(1, 0.1), "error_rate": 1}}
    r = run(one_flow({"node": "a", "retries": 2}, nodes, rate=0.5, duration=20))
    flow = r.flow("f")
    assert flow.failed > 0 and flow.retried >= flow.failed
    assert r.stage("a").retries >= 2 * flow.failed  # each failed request was sent 3 times


def test_client_retry_after_timeout_succeeds_when_capacity_returns():
    nodes = {"a": {**constant_node(1, 0.1), "outages": [{"start": 0, "duration": 12, "workers": 0}]}}
    r = run(one_flow({"node": "a", "timeout": 2, "retries": 3, "backoff": 1}, nodes, rate=0.2, duration=30))
    assert r.flow("f").failed == 0
    assert r.stage("a").wasted > 0  # the abandoned first attempt still ran


def test_failed_async_work_is_dead_lettered_after_retries():
    nodes = {"a": constant_node(1, 0.01), "q": {**constant_node(1, 0.01), "error_rate": 1}}
    request = {"node": "a", "then": [{"node": "q", "retries": 2}]}
    r = run(one_flow(request, nodes, rate=1, duration=10))
    flow = r.flow("f")
    assert flow.failed == 0  # the client already had its answer
    assert flow.dead_lettered >= flow.generated - 1  # the last one may still be in flight
    assert r.stage("q").retries >= 2 * flow.dead_lettered


def test_circuit_breaker_opens_then_tries_again():
    breaker = CircuitBreaker(failure_rate=0.5, window=4, cooldown=5)
    for _ in range(4):
        breaker.record(False, now=0)
    assert breaker.state == "open" and not breaker.allow(1)
    assert breaker.allow(6)  # one trial after the cooldown
    assert not breaker.allow(6)  # only one
    breaker.record(True, now=6)
    assert breaker.state == "closed" and breaker.allow(7)


def test_circuit_breaker_fails_fast_during_an_outage():
    nodes = {
        "a": constant_node(20, 0.01),
        "b": {**constant_node(5, 0.1), "outages": [{"start": 10, "duration": 20, "workers": 0}]},
    }
    call = {"node": "b", "timeout": 1}
    without = run(one_flow({"node": "a", "calls": [call]}, nodes, rate=10, duration=60))
    breaker = {"failure_rate": 0.5, "window": 10, "cooldown": 2}
    with_ = run(one_flow({"node": "a", "calls": [{**call, "circuit_breaker": breaker}]}, nodes, rate=10, duration=60))
    assert with_.stage("b").short_circuited > 0
    assert with_.flow("f").failures.get("circuit_open", 0) > 0
    assert with_.stage("b").wasted < without.stage("b").wasted


def test_circuit_breaker_only_on_sync_calls_between_nodes():
    with pytest.raises(ValidationError, match="circuit_breaker only applies"):
        one_flow({"node": "a", "circuit_breaker": {}}, {"a": constant_node(1, 1)})


def test_payments_versions_show_the_retry_storm(capsys):
    main(["run", *[str(EXAMPLES / "payments" / f"v{i}.yaml") for i in (1, 2, 3)]])
    out = capsys.readouterr().out
    assert "Retried by client" in out and "Circuit open" in out
    assert "requests failed (70%: " in out
