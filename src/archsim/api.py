"""HTTP API for the web UI.

    archsim serve              # http://localhost:8000

Reuses the same models and runner as the CLI: the request body is a
`SimConfig` or `GraphConfig` (the same shape as an architecture YAML file),
or the YAML texts themselves.
"""

import random
from pathlib import Path

import yaml
from fastapi import FastAPI, HTTPException
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, ValidationError

from archsim.config import load_config, parse_config, variations
from archsim.models import AnyConfig, Sample, SimResults
from archsim.runner import compare

ROOT = Path(__file__).resolve().parents[2]
EXAMPLES_DIR = ROOT / "examples"
WEB_DIST = ROOT / "web" / "dist"

MAX_RUNS = 8
MAX_CALLS = 1_000_000  # expected node visits across all runs; keeps requests fast
CHART_POINTS = 600  # timeseries are resampled to this many points per series


class SimulateRequest(BaseModel):
    config: AnyConfig | None = Field(None, description="One architecture, as JSON")
    vary: str | None = Field(None, description="e.g. 'transcode.workers=150,200,250'")
    sources: list[str] | None = Field(
        None, description="Instead of `config`: architecture YAML texts, e.g. versions of a design, compared side by side"
    )


class SimulateResponse(BaseModel):
    results: list[SimResults]


class Version(BaseModel):
    id: str
    title: str
    description: str
    source: str = Field(description="The YAML file, comments included")
    config: AnyConfig


class Example(BaseModel):
    id: str
    title: str
    description: str
    config: AnyConfig = Field(description="The first version")
    versions: list[Version] = Field(description="A pipeline file has one version; a folder holds a design's versions")


app = FastAPI(title="ArchSim", description="Event-driven architecture simulator")


@app.get("/api/health")
def health() -> dict:
    return {"status": "ok"}


def _version(path: Path) -> Version:
    config = load_config(path)
    title, description = _header_comment(path)
    return Version(
        id=path.stem,
        title=title or config.name,
        description=description,
        source=path.read_text(encoding="utf-8"),
        config=config,
    )


@app.get("/api/examples")
def examples() -> list[Example]:
    """Pipeline files (examples/*.yaml) and designs with versions (examples/<design>/*.yaml)."""
    out = []
    for path in sorted(EXAMPLES_DIR.glob("*.yaml")):
        v = _version(path)
        out.append(Example(id=v.id, title=v.title, description=v.description, config=v.config, versions=[v]))
    for folder in sorted(p for p in EXAMPLES_DIR.iterdir() if p.is_dir()):
        versions = [_version(p) for p in sorted(folder.glob("*.yaml"))]
        if versions:
            first = versions[0]
            title = first.title.split(":")[0]  # "Web shop v1: one database" -> "Web shop v1"
            title = title.rsplit(" v", 1)[0] if " v" in title else title
            out.append(
                Example(id=folder.name, title=title, description=first.description, config=first.config, versions=versions)
            )
    return out


def _parse_sources(sources: list[str]) -> list[AnyConfig]:
    configs = []
    for i, text in enumerate(sources, 1):
        where = f"version {i}" if len(sources) > 1 else "file"
        try:
            data = yaml.safe_load(text)
        except yaml.YAMLError as e:
            mark = getattr(e, "problem_mark", None)
            line = f" at line {mark.line + 1}" if mark else ""
            raise HTTPException(status_code=400, detail=f"{where}: invalid YAML{line}: {getattr(e, 'problem', e)}")
        if not isinstance(data, dict):
            raise HTTPException(status_code=400, detail=f"{where}: expected a mapping with 'nodes' and 'flows'")
        data.setdefault("name", f"v{i}")
        try:
            configs.append(parse_config(data))
        except ValidationError as e:
            raise HTTPException(status_code=400, detail=f"{where}: {_validation_message(e)}")
    return configs


def _validation_message(e: ValidationError) -> str:
    parts = []
    for err in e.errors():
        path = " → ".join(str(p) for p in err["loc"])
        msg = err["msg"].removeprefix("Value error, ")
        parts.append(f"{path}: {msg}" if path else msg)
    return "; ".join(parts)


@app.post("/api/simulate")
def simulate(req: SimulateRequest) -> SimulateResponse:
    # Sync endpoint: FastAPI runs it in a worker thread, so a long simulation
    # doesn't block other requests.
    if (req.config is None) == (req.sources is None):
        raise HTTPException(status_code=400, detail="send either 'config' or 'sources'")
    if req.sources is not None:
        if not req.sources:
            raise HTTPException(status_code=400, detail="'sources' is empty")
        if req.vary:
            raise HTTPException(status_code=400, detail="'vary' works with 'config', not 'sources'")
        configs = _parse_sources(req.sources)
    else:
        try:
            configs = variations(req.config, req.vary)
        except (ValueError, KeyError) as e:
            raise HTTPException(status_code=400, detail=str(e).strip('"'))
    _check_limits(configs)

    # One shared seed, so every run sees the same arrival stream.
    if any(c.is_random and c.seed is None for c in configs):
        seed = random.randrange(2**31)
        configs = [c.with_seed(seed) for c in configs]

    results = [_for_chart(r) for r in compare(configs)]
    return SimulateResponse(results=results)


def _check_limits(configs: list[AnyConfig]) -> None:
    if len(configs) > MAX_RUNS:
        raise HTTPException(status_code=400, detail=f"at most {MAX_RUNS} variations per request")
    expected = sum(c.expected_calls() for c in configs)
    if expected > MAX_CALLS:
        raise HTTPException(
            status_code=400,
            detail=f"that's ~{expected:,.0f} calls to simulate; keep it under {MAX_CALLS:,} "
            "(lower the rate or duration)",
        )


def resample(samples: list[Sample], duration: float, points: int = CHART_POINTS) -> list[Sample]:
    """Resample a step series onto an even time grid, keeping peaks.

    Each grid point carries the *maximum* queue depth seen since the previous
    point, so short spikes survive downsampling. Every series ends up on the
    same grid, which lets the UI line runs up point-for-point.
    """
    if not samples:
        return []
    grid = [duration * i / points for i in range(points + 1)]
    out: list[Sample] = []
    i = 0
    current = samples[0]
    for t in grid:
        peak_depth = current.queue_depth
        while i < len(samples) and samples[i].time <= t:
            current = samples[i]
            peak_depth = max(peak_depth, current.queue_depth)
            i += 1
        out.append(Sample(time=t, queue_depth=peak_depth, busy_workers=current.busy_workers))
    return out


def _for_chart(r: SimResults) -> SimResults:
    duration = r.config.duration
    return r.model_copy(
        update={
            "timeseries": resample(r.timeseries, duration),
            "stages": [s.model_copy(update={"timeseries": resample(s.timeseries, duration)}) for s in r.stages],
        }
    )


def _header_comment(path: Path) -> tuple[str, str]:
    """Title and description from an example file's leading comment block."""
    lines = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.startswith("#"):
            break
        lines.append(line.lstrip("#").strip())
    title = lines[0] if lines else ""
    rest = []
    for line in lines[1:]:
        if not line:
            break
        rest.append(line)
    return title.rstrip(":"), " ".join(rest)


# Serve the built frontend (npm run build) from the same server.
if WEB_DIST.exists():
    app.mount("/", StaticFiles(directory=WEB_DIST, html=True), name="web")
