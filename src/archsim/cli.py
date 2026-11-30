"""Command-line interface.

Architecture files (pipelines or graphs of nodes and flows):

    archsim run examples/video-upload.yaml
    archsim run examples/video-upload.yaml --vary transcode.workers=150,200,250
    archsim run examples/notifications/v1.yaml examples/notifications/v2.yaml

Quick single-stage runs with flags:

    archsim run --rate 10 --workers 5 10 20 --service-time 2 --duration 60
    archsim run ... --arrivals poisson --service exponential --seed 42
    archsim run ... --spike 120:60:3

Any run: --chart chart.png, --json results.json
"""

import argparse
import json
from collections import Counter
import random
import sys
from collections.abc import Callable
from pathlib import Path

from pydantic import ValidationError

from archsim.config import load_config, variations
from archsim.models import AnyConfig, Bottleneck, GraphConfig, SimConfig, SimResults, Spike
from archsim.runner import compare

# Warn when more than this share of events never finished.
UNFINISHED_WARNING_THRESHOLD = 0.05

Row = tuple[str, Callable[[SimResults], object]]

SYSTEM_ROWS: list[Row] = [
    ("Generated", lambda r: r.generated),
    ("Completed", lambda r: r.completed),
    ("Still queued", lambda r: r.in_queue_at_end),
    ("In progress", lambda r: r.in_progress_at_end),
    ("Avg latency (s)", lambda r: r.avg_latency),
    ("P50 latency (s)", lambda r: r.p50_latency),
    ("P95 latency (s)", lambda r: r.p95_latency),
    ("P99 latency (s)", lambda r: r.p99_latency),
    ("Throughput (/s)", lambda r: r.throughput),
]


GRAPH_SYSTEM_ROWS: list[Row] = [
    ("Requests", lambda r: r.generated),
    ("Completed", lambda r: r.completed),
    ("Still queued", lambda r: r.in_queue_at_end),
    ("In progress", lambda r: r.in_progress_at_end),
]


FAILURE_REASONS = ["timeout", "rejected", "error", "circuit_open"]


def _nonzero(rows: list[Row], results: list[SimResults]) -> list[Row]:
    """Only the rows where some configuration has a value: no columns of zeros for unused features."""

    def present(get: Callable[[SimResults], object], r: SimResults) -> bool:
        try:
            return bool(get(r))
        except KeyError:
            return False

    return [(label, get) for label, get in rows if any(present(get, r) for r in results)]


def _flow_rows(name: str, results: list[SimResults], show_completion: bool, show_failed: bool) -> list[Row]:
    rows: list[Row] = [("  Requests", lambda r: r.flow(name).generated)]
    if show_failed:
        rows.append(("  Failed", lambda r: r.flow(name).failed))
        rows += _nonzero(
            [(f"    {reason.replace('_', ' ')}", lambda r, k=reason: r.flow(name).failures.get(k, 0))
             for reason in FAILURE_REASONS],
            results,
        )
    rows += _nonzero(
        [
            ("  Retried by client", lambda r: r.flow(name).retried),
            ("  Dead-lettered", lambda r: r.flow(name).dead_lettered),
        ],
        results,
    )
    rows += [
        ("  Avg response (s)", lambda r: r.flow(name).avg_response_latency),
        ("  P95 response (s)", lambda r: r.flow(name).p95_response_latency),
        ("  P99 response (s)", lambda r: r.flow(name).p99_response_latency),
    ]
    if show_completion:
        rows += [
            ("  Avg completion (s)", lambda r: r.flow(name).avg_completion_latency),
            ("  P95 completion (s)", lambda r: r.flow(name).p95_completion_latency),
            ("  P99 completion (s)", lambda r: r.flow(name).p99_completion_latency),
        ]
    return rows


def _stage_rows(
    name: str, show_waiting: bool = False, show_wasted: bool = False, results: list[SimResults] | None = None
) -> list[Row]:
    rows: list[Row] = [
        ("  Workers", lambda r: r.stage(name).workers),
        ("  Capacity (/s)", lambda r: r.stage(name).capacity),
        ("  Avg queue depth", lambda r: r.stage(name).avg_queue_depth),
        ("  Max queue depth", lambda r: r.stage(name).max_queue_depth),
        ("  Avg wait (s)", lambda r: r.stage(name).avg_wait_time),
        ("  Utilization", lambda r: r.stage(name).utilization),
    ]
    if show_waiting:
        rows.append(("    waiting on calls", lambda r: r.stage(name).waiting_utilization))
    if show_wasted:
        rows.append(("  Wasted calls", lambda r: r.stage(name).wasted))
    if results is not None:
        rows += _nonzero(
            [
                ("  Retries received", lambda r: r.stage(name).retries),
                ("  Rejected (queue full)", lambda r: r.stage(name).rejected),
                ("  Errors", lambda r: r.stage(name).errors),
                ("  Circuit open", lambda r: r.stage(name).short_circuited),
            ],
            results,
        )
    return rows


def parse_spike(text: str) -> Spike:
    """Parse START:DURATION:MULTIPLIER, e.g. '120:60:3'."""
    try:
        start, duration, multiplier = (float(x) for x in text.split(":"))
        return Spike(start=start, duration=duration, multiplier=multiplier)
    except ValueError as e:
        raise argparse.ArgumentTypeError(
            f"invalid spike '{text}': expected START:DURATION:MULTIPLIER, e.g. 120:60:3"
        ) from e


def _fmt(value: object) -> str:
    if value is None:
        return "never"
    if isinstance(value, list):
        return ", ".join(_fmt(v) for v in value)
    return f"{value:.2f}" if isinstance(value, float) else str(value)


def _ordered_union(lists: list[list[str]]) -> list[str]:
    return list(dict.fromkeys(name for names in lists for name in names))


def _cell(get: Callable[[SimResults], object], r: SimResults) -> str:
    try:
        return _fmt(get(r))
    except KeyError:
        return "-"  # this configuration has no such node or flow


def _sections(results: list[SimResults]) -> list[tuple[str | None, list[Row]]]:
    graphs = [r.config for r in results if isinstance(r.config, GraphConfig)]
    node_names = _ordered_union([[s.name for s in r.stages] for r in results])
    has_spikes = any(r.spike_recovery for r in results)

    if not graphs:  # pipelines: one flow, so system rows are that flow's rows
        sections: list[tuple[str | None, list[Row]]] = [(None, list(SYSTEM_ROWS))]
        if has_spikes:
            sections[0][1].append(("Spike recovery (s)", lambda r: r.spike_recovery))
        sections += [(f"[{name}]", _stage_rows(name)) for name in node_names]
    else:
        sections = [(None, list(GRAPH_SYSTEM_ROWS))]
        if has_spikes:
            sections[0][1].append(("Spike recovery (s)", lambda r: r.spike_recovery))
        any_failed = any(f.failed for r in results for f in r.flows)
        has_timeouts = any(f.has_timeouts for g in graphs for f in g.flows.values()) or any_failed
        for name in _ordered_union([[f.name for f in r.flows] for r in results]):
            flows = [g.flows[name] for g in graphs if name in g.flows]
            has_async = any(g.has_async(g.flows[name]) for g in graphs if name in g.flows)
            show_failed = any(f.has_timeouts for f in flows) or any_failed
            sections.append((f"[flow {name}]", _flow_rows(name, results, has_async, show_failed)))
        for name in node_names:
            waits = any(s.name == name and s.waiting_on for r in results for s in r.stages)
            sections.append((f"[node {name}]", _stage_rows(name, waits, has_timeouts, results)))
    if len(node_names) > 1:
        sections.append((None, [("Bottleneck", lambda r: r.bottleneck.stage if r.bottleneck else "none")]))
    return sections


def print_table(results: list[SimResults]) -> None:
    headers = [""] + [r.config.name for r in results]
    body: list[list[str] | str] = []
    for title, rows in _sections(results):
        if title:
            body.append(title)
        body.extend([label] + [_cell(get, r) for r in results] for label, get in rows)

    table_rows = [row for row in body if isinstance(row, list)]
    widths = [max(len(row[i]) for row in [headers, *table_rows]) for i in range(len(headers))]

    def line(cells: list[str]) -> str:
        first = cells[0].ljust(widths[0])
        rest = [c.rjust(w) for c, w in zip(cells[1:], widths[1:])]
        return "  ".join([first, *rest])

    print(line(headers))
    print("-" * len(line(headers)))
    for row in body:
        print(row if isinstance(row, str) else line(row))


def print_notes(results: list[SimResults]) -> None:
    for r in results:
        b = r.bottleneck
        failed = sum(f.failed for f in r.flows)
        if len(r.stages) > 1 and b:
            print(f"\n{bottleneck_sentence(r.config.name, b, failures=failed > 0)}")
        if failed:
            reasons = Counter()
            for f in r.flows:
                reasons.update(f.failures)
            why = ", ".join(f"{n} {k.replace('_', ' ')}" for k, n in reasons.most_common())
            print(
                f"\nWarning ({r.config.name}): {failed} of {r.generated} requests failed "
                f"({failed / r.generated:.0%}: {why}). Latency figures cover successful requests only."
            )
        unfinished = r.generated - r.completed - failed
        if r.generated and unfinished / r.generated > UNFINISHED_WARNING_THRESHOLD:
            print(
                f"\nWarning ({r.config.name}): {unfinished} of {r.generated} "
                f"{'requests' if isinstance(r.config, GraphConfig) else 'events'} never finished. "
                "Latency figures only cover completed events, so they understate the real delay."
            )


# Below this utilization (with no waiting cascade), the node where most waiting
# happens isn't really a bottleneck: nothing is overloaded.
OVERLOADED = 0.7


def bottleneck_sentence(name: str, b: Bottleneck, failures: bool = False) -> str:
    # Failures mean something was overloaded at some point, even if it's calm on average.
    if not b.chain and b.utilization < OVERLOADED and not failures:
        return (
            f"Bottleneck ({name}): nothing is overloaded. The little waiting there is happens mostly at "
            f"{b.stage} ({b.wait_share:.0%} of it), which is {b.utilization:.0%} busy."
        )
    if not b.chain:
        return (
            f"Bottleneck ({name}): {b.stage} is {b.utilization:.0%} busy "
            f"and accounts for {b.wait_share:.0%} of all time spent waiting in queues."
        )
    first = b.chain[0]
    steps = [
        f"{first.node} queues ({b.wait_share:.0%} of all queueing) because its workers spend "
        f"{first.waiting_share:.0%} of their busy time waiting on {first.waits_on}"
    ]
    steps += [f"{s.node} spends {s.waiting_share:.0%} waiting on {s.waits_on}" for s in b.chain[1:]]
    return f"Bottleneck ({name}): {b.stage}, {b.utilization:.0%} busy. " + "; ".join(steps) + "."


def print_summary(configs: list[AnyConfig], vary: str | None, several_files: bool = False) -> None:
    config = configs[0]
    comparing = vary.replace("=", " = ") if vary else ", ".join(c.name for c in configs) if several_files else None
    if isinstance(config, GraphConfig):
        if comparing:
            print(f"Comparing: {comparing}")
        _print_graph_summary(config)
        return
    w = config.workload
    pipeline = " -> ".join(s.name for s in config.stages)
    line = f"Arrivals: {w.rate:g}/s {w.arrivals}"
    if config.is_random:
        line += f" | Seed: {w.seed}"
    if len(config.stages) > 1:
        print(f"Pipeline: {pipeline}")
    if comparing:
        print(f"Comparing: {comparing}")
    print(line)
    for s in w.spikes:
        print(f"Spike: {s.multiplier:g}x traffic from t={s.start:g}s to t={s.end:g}s")
    print()


def _print_graph_summary(config: GraphConfig) -> None:
    for name, flow in config.flows.items():
        print(f"Flow {name}: {flow.rate:g}/s {flow.arrivals}, {_call_path(flow.request)}")
        for s in flow.spikes:
            print(f"  Spike: {s.multiplier:g}x traffic from t={s.start:g}s to t={s.end:g}s")
    if config.is_random:
        print(f"Seed: {config.seed}")
    print()


def _call_path(call) -> str:
    """A call tree as text, e.g. 'api -> db x2 => email 10%'.

    -> waits, => doesn't; (a, b) one after another, (a & b) at the same time.
    """
    text = call.node
    if call.repeat > 1:
        text += f" x{call.repeat}"
    if call.probability < 1:
        text += f" {call.probability:.0%}"
    for arrow, children, joiner in (
        ("->", call.calls, " & " if call.parallel else ", "),
        ("=>", call.then, ", "),
    ):
        if children:
            parts = [_call_path(c) for c in children]
            text += f" {arrow} " + (parts[0] if len(parts) == 1 else "(" + joiner.join(parts) + ")")
    return text


def _configs_from_flags(args: argparse.Namespace, parser: argparse.ArgumentParser) -> list[SimConfig]:
    missing = [f for f in ("rate", "workers", "service_time", "duration") if getattr(args, f) is None]
    if missing:
        flags = ", ".join("--" + f.replace("_", "-") for f in missing)
        parser.error(f"give an architecture file, or all of: {flags}")
    return [
        SimConfig.single_stage(
            name=f"{w} workers",
            arrival_rate=args.rate,
            workers=w,
            service_time=args.service_time,
            duration=args.duration,
            arrivals=args.arrivals or "constant",
            service=args.service or "constant",
        )
        for w in args.workers
    ]


def _configs_from_files(args: argparse.Namespace, parser: argparse.ArgumentParser) -> list[AnyConfig]:
    flag_only = [f for f in ("rate", "workers", "service_time", "duration", "arrivals", "service") if getattr(args, f)]
    if flag_only:
        flags = ", ".join("--" + f.replace("_", "-") for f in flag_only)
        parser.error(f"{flags} can't be combined with an architecture file; edit the file or use --vary")
    if args.vary and len(args.files) > 1:
        parser.error("--vary works on one file; to compare several files, list them without --vary")
    configs = [load_config(f) for f in args.files]
    if args.spike and any(isinstance(c, GraphConfig) for c in configs):
        parser.error("--spike only applies to pipelines; add spikes to a flow in the file instead")
    return variations(configs[0], args.vary) if args.vary else configs


def build_configs(args: argparse.Namespace, parser: argparse.ArgumentParser) -> list[AnyConfig]:
    if args.vary and not args.files:
        parser.error("--vary needs an architecture file (with flags, list several --workers instead)")
    configs = _configs_from_files(args, parser) if args.files else _configs_from_flags(args, parser)

    if args.spike:
        configs = [
            c.model_copy(update={"workload": c.workload.model_copy(update={"spikes": args.spike})})
            for c in configs
        ]
    # One shared seed so every configuration sees the same arrival stream.
    if args.seed is not None:
        seed = args.seed
    elif any(c.is_random and c.seed is None for c in configs):
        seed = random.randrange(2**31)
    else:
        return configs
    return [c.with_seed(seed) for c in configs]


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="archsim", description="Event-driven architecture simulator")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("run", help="Simulate an architecture")
    p.add_argument(
        "files", type=Path, nargs="*", metavar="FILE", help="Architecture YAML file(s); several files compare side by side"
    )
    p.add_argument(
        "--vary",
        metavar="STAGE.FIELD=V1,V2,...",
        help="Compare variations of a file, e.g. transcode.workers=150,200,250 or workload.rate=2,3",
    )

    quick = p.add_argument_group("single-stage runs without a file")
    quick.add_argument("--rate", type=float, help="Arrivals per second")
    quick.add_argument("--workers", type=int, nargs="+", help="One or more worker counts to compare")
    quick.add_argument("--service-time", type=float, help="Seconds per event")
    quick.add_argument("--duration", type=float, help="Simulated seconds")
    quick.add_argument(
        "--arrivals", choices=["constant", "poisson"], help="constant: evenly spaced (default); poisson: random"
    )
    quick.add_argument(
        "--service", choices=["constant", "exponential"], help="constant (default) or exponential: random"
    )

    common = p.add_argument_group("any run")
    common.add_argument("--seed", type=int, help="Random seed for reproducible runs")
    common.add_argument(
        "--spike",
        type=parse_spike,
        action="append",
        default=[],
        metavar="START:DURATION:MULTIPLIER",
        help="Traffic spike, e.g. 120:60:3 = 3x traffic from t=120s for 60s (repeatable; replaces file spikes)",
    )
    common.add_argument("--json", type=Path, help="Write full results (incl. timeseries) to this file")
    common.add_argument("--chart", type=Path, help="Save a queue-depth chart (.png or .svg)")

    s = sub.add_parser("serve", help="Start the web UI and API")
    s.add_argument("--host", default="127.0.0.1")
    s.add_argument("--port", type=int, default=8000)
    s.add_argument("--reload", action="store_true", help="Restart on code changes (development)")

    args = parser.parse_args(argv)

    if args.command == "serve":
        import uvicorn

        print(f"ArchSim running at http://{args.host}:{args.port}")
        uvicorn.run("archsim.api:app", host=args.host, port=args.port, reload=args.reload)
        return

    try:
        configs = build_configs(args, parser)
    except (ValidationError, ValueError, KeyError, OSError) as e:
        sys.exit(f"archsim: error: {e}")

    results = compare(configs)

    print_summary([r.config for r in results], args.vary, several_files=len(args.files) > 1)
    print_table(results)
    print_notes(results)

    if args.json:
        args.json.write_text(json.dumps([r.model_dump() for r in results], indent=2))
        print(f"\nWrote {args.json}")

    if args.chart:
        from archsim.charts import plot_queue_depth  # lazy: matplotlib is slow to import

        plot_queue_depth(results, args.chart)
        print(f"\nWrote {args.chart}")


if __name__ == "__main__":
    main()
