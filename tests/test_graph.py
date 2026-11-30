"""Graph architectures: nodes, flows, and async `then` calls."""

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from archsim.api import app
from archsim.cli import main
from archsim.config import load_config, variations
from archsim.models import GraphConfig, SimConfig
from archsim.runner import run

from tests.test_multistage import EXAMPLES


def graph(flows: dict, nodes: dict, duration: float = 60, seed: int | None = 1) -> GraphConfig:
    return GraphConfig.model_validate({"duration": duration, "seed": seed, "nodes": nodes, "flows": flows})


def chain(*nodes: str) -> dict:
    """A call to the first node, handing on to each next node with `then`."""
    call: dict | None = None
    for name in reversed(nodes):
        call = {"node": name, "then": [call] if call else []}
    return call


def constant_node(workers: int, service_time: float) -> dict:
    return {"workers": workers, "service_time": service_time, "service": "constant"}


def test_response_is_first_call_and_completion_includes_async_work():
    config = graph(
        {"f": {"rate": 1, "arrivals": "constant", "request": chain("a", "b")}},
        {"a": constant_node(1, 0.2), "b": constant_node(1, 0.5)},
    )
    flow = run(config).flow("f")
    assert flow.avg_response_latency == pytest.approx(0.2)
    assert flow.avg_completion_latency == pytest.approx(0.7)


def test_call_can_override_service_time():
    config = graph(
        {"f": {"rate": 1, "arrivals": "constant", "request": {"node": "a", "service_time": 0.3}}},
        {"a": constant_node(1, 0.1)},
    )
    assert run(config).flow("f").avg_response_latency == pytest.approx(0.3)


def test_fan_out_sends_every_then_call():
    request = {"node": "a", "then": [{"node": "b"}, {"node": "c"}]}
    config = graph(
        {"f": {"rate": 1, "arrivals": "constant", "request": request}},
        {"a": constant_node(1, 0.1), "b": constant_node(1, 0.2), "c": constant_node(1, 0.4)},
    )
    r = run(config)
    assert r.stage("b").completed == r.stage("c").completed == r.stage("a").completed
    assert r.flow("f").avg_completion_latency == pytest.approx(0.5)  # waits for the slower branch


def test_shared_node_lets_one_flow_slow_another():
    nodes = {"front": constant_node(10, 0.01), "shared": {"workers": 10, "service_time": 0.1}}
    quiet = {"rate": 5, "request": chain("front", "shared")}
    alone = run(graph({"quiet": quiet}, nodes, duration=300)).flow("quiet")
    noisy = {"rate": 95, "request": chain("front", "shared")}
    shared = run(graph({"quiet": quiet, "noisy": noisy}, nodes, duration=300)).flow("quiet")
    assert shared.avg_completion_latency > 2 * alone.avg_completion_latency


def test_adding_a_flow_keeps_other_flows_arrivals():
    nodes = {"a": {"workers": 100, "service_time": 0.01}}
    one = run(graph({"x": {"rate": 10, "request": {"node": "a"}}}, nodes))
    two = run(graph({"x": {"rate": 10, "request": {"node": "a"}}, "y": {"rate": 3, "request": {"node": "a"}}}, nodes))
    assert one.flow("x").generated == two.flow("x").generated


def test_calls_are_conserved():
    config = graph(
        {"f": {"rate": 50, "request": chain("a", "b")}},
        {"a": {"workers": 2, "service_time": 0.05}, "b": {"workers": 1, "service_time": 0.05}},
    )
    r = run(config)
    a, b = r.stage("a"), r.stage("b")
    assert a.completed + a.in_queue_at_end + a.in_progress_at_end == r.generated
    assert b.completed + b.in_queue_at_end + b.in_progress_at_end == a.completed
    assert r.completed == b.completed


def test_pipeline_is_a_one_flow_graph():
    config = SimConfig.single_stage(arrival_rate=2, workers=1, service_time=0.25, duration=10)
    g = config.to_graph()
    assert list(g.flows) == ["workload"]
    assert g.nodes["workers"].service == "constant"
    assert run(config).flow("workload").generated == run(config).generated


def test_unknown_node_names_the_path():
    with pytest.raises(ValidationError, match="f > a > nope: unknown node 'nope'"):
        graph({"f": {"rate": 1, "request": chain("a", "nope")}}, {"a": constant_node(1, 1)})


def test_node_and_flow_names_must_differ():
    with pytest.raises(ValidationError, match="different names"):
        graph({"a": {"rate": 1, "request": {"node": "a"}}}, {"a": constant_node(1, 1)})


def test_vary_node_and_flow_fields():
    config = graph({"f": {"rate": 1, "request": {"node": "a"}}}, {"a": constant_node(1, 1)})
    assert [c.nodes["a"].workers for c in variations(config, "a.workers=2,3")] == [2, 3]
    assert [c.flows["f"].rate for c in variations(config, "f.rate=4,5")] == [4, 5]
    with pytest.raises(ValueError):
        variations(config, "f.workers=2")
    with pytest.raises(KeyError):
        variations(config, "nope.workers=2")


def test_example_versions_load():
    v1 = load_config(EXAMPLES / "notifications" / "v1.yaml")
    v2 = load_config(EXAMPLES / "notifications" / "v2.yaml")
    assert isinstance(v1, GraphConfig) and isinstance(v2, GraphConfig)
    assert set(v1.flows) == set(v2.flows)


def test_cli_compares_several_files(capsys):
    main(["run", str(EXAMPLES / "notifications" / "v1.yaml"), str(EXAMPLES / "notifications" / "v2.yaml")])
    out = capsys.readouterr().out
    assert "Comparing: v1-shared-sender, v2-separate-senders" in out
    assert "[flow password_reset]" in out
    assert "[node send_marketing]" in out


def test_cli_rejects_vary_with_several_files():
    with pytest.raises(SystemExit):
        main(["run", str(EXAMPLES / "video-upload.yaml"), str(EXAMPLES / "video-upload.yaml"),
              "--vary", "transcode.workers=1,2"])


def test_cli_rejects_spike_flag_for_graphs():
    with pytest.raises(SystemExit):
        main(["run", str(EXAMPLES / "notifications" / "v1.yaml"), "--spike", "1:1:2"])


def test_api_simulates_graphs():
    config = graph({"f": {"rate": 5, "request": chain("a", "b")}},
                   {"a": constant_node(1, 0.01), "b": constant_node(1, 0.01)}).model_dump()
    res = TestClient(app).post("/api/simulate", json={"config": config, "vary": "b.workers=1,2"})
    assert res.status_code == 200
    results = res.json()["results"]
    assert [r["config"]["nodes"]["b"]["workers"] for r in results] == [1, 2]
    assert results[0]["flows"][0]["name"] == "f"


def test_layout_is_kept_but_ignored_by_the_simulation():
    nodes = {"a": constant_node(1, 0.1)}
    flows = {"f": {"rate": 1, "arrivals": "constant", "request": {"node": "a"}}}
    plain = run(graph(flows, nodes))
    placed = GraphConfig.model_validate(
        {"duration": 60, "seed": 1, "nodes": nodes, "flows": flows, "layout": {"a": [10, 20], "flow:f": [0, 0]}}
    )
    assert placed.layout["a"] == (10, 20)
    assert run(placed).flow("f").avg_response_latency == plain.flow("f").avg_response_latency
