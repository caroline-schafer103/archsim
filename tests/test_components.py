"""Call options (repeat, probability, parallel) and node types (cache, topic)."""

import pytest
from pydantic import ValidationError

from archsim.cli import main
from archsim.runner import run

from tests.test_graph import EXAMPLES, constant_node, graph


def one_flow(request: dict, nodes: dict, rate: float = 1, arrivals: str = "constant", duration: float = 60):
    return graph({"f": {"rate": rate, "arrivals": arrivals, "request": request}}, nodes, duration=duration)


def test_repeat_makes_the_call_several_times_in_a_row():
    request = {"node": "a", "calls": [{"node": "b", "repeat": 3}]}
    r = run(one_flow(request, {"a": constant_node(1, 0.1), "b": constant_node(1, 0.1)}))
    assert r.stage("b").completed == 3 * r.stage("a").completed
    assert r.flow("f").avg_response_latency == pytest.approx(0.4)


def test_parallel_waits_for_the_slowest_call():
    request = {"node": "a", "parallel": True, "calls": [{"node": "b"}, {"node": "c"}]}
    nodes = {"a": constant_node(1, 0.1), "b": constant_node(1, 0.2), "c": constant_node(1, 0.5)}
    r = run(one_flow(request, nodes))
    assert r.flow("f").avg_response_latency == pytest.approx(0.6)  # 0.1 + max(0.2, 0.5)


def test_parallel_repeats_run_at_once_when_workers_allow():
    request = {"node": "a", "parallel": True, "calls": [{"node": "b", "repeat": 4}, {"node": "c"}]}
    nodes = {"a": constant_node(1, 0.1), "b": constant_node(4, 0.2), "c": constant_node(1, 0.1)}
    assert run(one_flow(request, nodes)).flow("f").avg_response_latency == pytest.approx(0.3)


def test_parallel_timeout_abandons_the_other_calls():
    request = {"node": "a", "parallel": True, "calls": [{"node": "b", "timeout": 0.3}, {"node": "c"}]}
    nodes = {"a": constant_node(1, 0.1), "b": constant_node(1, 1), "c": constant_node(1, 0.5)}
    r = run(one_flow(request, nodes, rate=0.5))
    flow = r.flow("f")
    assert flow.failed == flow.responded > 0
    assert r.stage("c").wasted > 0  # c was still running when a gave up


def test_probability_makes_a_call_some_of_the_time():
    request = {"node": "a", "calls": [{"node": "b", "probability": 0.25}]}
    nodes = {"a": {"workers": 50, "service_time": 0.01}, "b": {"workers": 50, "service_time": 0.01}}
    r = run(one_flow(request, nodes, rate=100, arrivals="poisson", duration=100))
    assert r.stage("b").completed / r.stage("a").completed == pytest.approx(0.25, abs=0.02)


def test_first_call_cannot_have_a_probability():
    with pytest.raises(ValidationError, match="first call always happens"):
        one_flow({"node": "a", "probability": 0.5}, {"a": constant_node(1, 1)})


def test_cache_misses_fall_through_to_the_backing_node():
    nodes = {
        "cache": {"type": "cache", "workers": 50, "service_time": 0.001, "hit_ratio": 0.9, "backing": "db"},
        "db": {"workers": 50, "service_time": 0.01},
    }
    r = run(one_flow({"node": "cache"}, nodes, rate=100, arrivals="poisson", duration=100))
    assert r.stage("db").completed / r.stage("cache").completed == pytest.approx(0.1, abs=0.01)
    assert r.stage("cache").waiting_on == {"db": 1.0}


def test_cache_needs_hit_ratio_and_backing():
    with pytest.raises(ValidationError, match="needs hit_ratio and backing"):
        one_flow({"node": "c"}, {"c": {"type": "cache", "workers": 1, "service_time": 1}})
    with pytest.raises(ValidationError, match="unknown backing node"):
        one_flow({"node": "c"}, {"c": {"type": "cache", "workers": 1, "service_time": 1, "hit_ratio": 0.5, "backing": "x"}})
    with pytest.raises(ValidationError, match="only apply to type: cache"):
        one_flow({"node": "a"}, {"a": {"workers": 1, "service_time": 1, "hit_ratio": 0.5}})


def test_caches_that_back_each_other_are_rejected():
    nodes = {
        "a": {"type": "cache", "workers": 1, "service_time": 1, "hit_ratio": 0.5, "backing": "b"},
        "b": {"type": "cache", "workers": 1, "service_time": 1, "hit_ratio": 0.5, "backing": "a"},
    }
    with pytest.raises(ValidationError, match="in a circle"):
        one_flow({"node": "a"}, nodes)


def test_topic_copies_every_message_to_every_subscriber():
    nodes = {
        "api": constant_node(1, 0.01),
        "events": {"type": "topic", "subscribers": [{"node": "x"}, {"node": "y"}]},
        "x": constant_node(1, 0.2),
        "y": constant_node(1, 0.3),
    }
    r = run(one_flow({"node": "api", "calls": [{"node": "events"}]}, nodes))
    assert r.stage("x").completed == r.stage("y").completed == r.stage("events").completed
    flow = r.flow("f")
    assert flow.avg_response_latency < 0.05  # publishing doesn't wait for subscribers
    assert flow.avg_completion_latency == pytest.approx(0.01 + 0.001 + 0.3, abs=0.01)


def test_topic_needs_subscribers():
    with pytest.raises(ValidationError, match="at least one subscriber"):
        one_flow({"node": "t"}, {"t": {"type": "topic"}})


def test_expected_calls_count_options_and_types():
    nodes = {
        "c": {"type": "cache", "workers": 1, "service_time": 1, "hit_ratio": 0.9, "backing": "a"},
        "a": constant_node(1, 1),
        "t": {"type": "topic", "subscribers": [{"node": "a"}]},
    }
    g = one_flow({"node": "c", "repeat": 2, "then": [{"node": "t"}]}, nodes)
    assert g.calls_per_request(g.flows["f"]) == pytest.approx(2 * (1 + 0.1 + 2))


def test_news_feed_versions_each_improve(capsys):
    main(["run", *[str(EXAMPLES / "news-feed" / f"v{i}.yaml") for i in (1, 2, 3, 4)]])
    out = capsys.readouterr().out
    assert "api -> feed -> (db, db x10, ads)" in out
    assert "Warning (v1-direct)" in out and "Warning (v2-cache)" not in out
