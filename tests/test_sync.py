"""Synchronous calls, timeouts, wasted work, and tracing the bottleneck to its cause."""

import pytest
from pydantic import ValidationError

from archsim.cli import main
from archsim.runner import run

from tests.test_graph import EXAMPLES, constant_node, graph


def one_flow(request: dict, nodes: dict, rate: float = 1, arrivals: str = "constant", duration: float = 60):
    return graph({"f": {"rate": rate, "arrivals": arrivals, "request": request}}, nodes, duration=duration)


def test_caller_waits_for_sync_calls_in_order():
    request = {"node": "a", "calls": [{"node": "b"}, {"node": "c"}]}
    config = one_flow(request, {"a": constant_node(1, 0.1), "b": constant_node(1, 0.2), "c": constant_node(1, 0.3)})
    r = run(config)
    assert r.flow("f").avg_response_latency == pytest.approx(0.6)
    a = r.stage("a")
    # a's worker is occupied 0.6s per request, 0.5s of it waiting on b and c.
    assert a.utilization == pytest.approx(0.6, abs=0.02)
    assert a.waiting_utilization == pytest.approx(0.5, abs=0.02)
    assert a.waiting_on == pytest.approx({"b": 0.4, "c": 0.6})


def test_then_runs_after_the_response():
    request = {"node": "a", "calls": [{"node": "b"}], "then": [{"node": "c"}]}
    config = one_flow(request, {"a": constant_node(1, 0.1), "b": constant_node(1, 0.2), "c": constant_node(1, 0.5)})
    flow = run(config).flow("f")
    assert flow.avg_response_latency == pytest.approx(0.3)
    assert flow.avg_completion_latency == pytest.approx(0.8)


def test_nested_sync_calls_hold_every_caller():
    request = {"node": "a", "calls": [{"node": "b", "calls": [{"node": "c"}]}]}
    config = one_flow(request, {"a": constant_node(1, 0.1), "b": constant_node(1, 0.1), "c": constant_node(1, 0.3)})
    r = run(config)
    assert r.flow("f").avg_response_latency == pytest.approx(0.5)
    assert r.stage("b").waiting_utilization == pytest.approx(0.3, abs=0.02)
    assert r.stage("a").waiting_utilization == pytest.approx(0.4, abs=0.02)


def test_sync_call_timeout_fails_the_request_and_wastes_work():
    request = {"node": "a", "calls": [{"node": "b", "timeout": 0.5}, {"node": "c"}]}
    config = one_flow(request, {"a": constant_node(1, 0.1), "b": constant_node(1, 2), "c": constant_node(1, 0.1)})
    r = run(config)
    flow = r.flow("f")
    assert flow.failed == flow.responded > 0
    assert r.stage("c").completed == 0  # the caller gave up before making the next call
    assert r.stage("b").wasted == r.stage("b").completed > 0
    assert r.completed == 0


def test_client_timeout_fails_slow_requests():
    request = {"node": "a", "timeout": 1}
    # 1 worker, 0.5s each, 3 arrivals per second: the queue grows without bound.
    r = run(one_flow(request, {"a": constant_node(1, 0.5)}, rate=3, duration=30))
    flow = r.flow("f")
    assert flow.failed > 0
    assert flow.p99_response_latency <= 1
    assert r.stage("a").wasted > 0


def test_timeout_on_async_call_is_rejected():
    with pytest.raises(ValidationError, match="timeout only applies"):
        one_flow({"node": "a", "then": [{"node": "a", "timeout": 1}]}, {"a": constant_node(1, 1)})


def test_blame_follows_waiting_to_the_slow_node():
    # db can serve 50/s but gets 60/s, so api's workers pile up waiting on it.
    request = {"node": "api", "calls": [{"node": "db"}]}
    nodes = {"api": {"workers": 10, "service_time": 0.001}, "db": {"workers": 1, "service_time": 0.02}}
    r = run(one_flow(request, nodes, rate=60, arrivals="poisson", duration=120))
    b = r.bottleneck
    assert b.stage == "db"
    assert [(s.node, s.waits_on) for s in b.chain] == [("api", "db")]
    assert b.chain[0].waiting_share > 0.9


def test_no_bottleneck_when_nothing_waits():
    nodes = {"a": {"workers": 50, "service_time": 0.01}, "b": {"workers": 50, "service_time": 0.01}}
    r = run(one_flow({"node": "a", "calls": [{"node": "b"}]}, nodes, rate=5, arrivals="poisson"))
    assert r.bottleneck is None


def test_cli_explains_the_bottleneck(capsys):
    main(["run", str(EXAMPLES / "web-shop" / "v1.yaml"), str(EXAMPLES / "web-shop" / "v2.yaml")])
    out = capsys.readouterr().out
    assert "Bottleneck (v1-no-index): db" in out
    assert "waiting on catalog" in out and "catalog spends" in out
    assert "requests failed (35%: 17160 timeout)" in out
    assert "api -> catalog -> db" in out
