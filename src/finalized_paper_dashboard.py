"""Serve the reproducibility dashboard for the unmodified finalized paper."""

import argparse
from dataclasses import replace
from functools import cache
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from typing import Sequence
from urllib.parse import parse_qs, urlsplit

from .fifo import calculate_metrics
from .finalized_paper_forecast import evaluate_finalized_forecast, train_finalized_forecaster
from .finalized_paper_scheduler import PAPER_POLICIES, PAPER_WORKERS, PREDICTIVE, replay_events, schedule_finalized_paper
from .gen_td26 import load_gen_td26_requests
from .milp import solve_milp_detailed, weighted_tardiness_of
from .models import Request, ScheduledRequest
from .research_metrics import mean_ci
from .scenarios import SCENARIOS, generate_scenario
from .traffic import generate_requests


ROOT = Path(__file__).resolve().parents[1]
PAPER_SCENARIOS = (
    "normal", "overload", "vip_spike", "free_spike", "mixed_burst", "tight_deadlines", "relaxed_deadlines",
)
TRACE_HORIZON = 1_750_000
TRACE_WINDOW = 600.0
SYNTHETIC_SEED = 42
TRAINING_SEED = 100_000
_STATIC = {
    "/": ("finalized_paper_dashboard/finalized_paper.html", "text/html; charset=utf-8"),
    "/finalized_paper.css": ("finalized_paper_dashboard/finalized_paper.css", "text/css; charset=utf-8"),
    "/finalized_paper.js": ("finalized_paper_dashboard/finalized_paper.js", "text/javascript; charset=utf-8"),
    "/paper.pdf": ("OR_Research_Paper.pdf", "application/pdf"),
}


def load_paper_evidence(root: Path = ROOT) -> dict:
    data = json.loads((root / "results/submitted_paper_evidence.json").read_text(encoding="utf-8"))
    return {
        **data,
        "policies": PAPER_POLICIES,
        "scenarios": {name: SCENARIOS[name].description for name in PAPER_SCENARIOS},
    }


@cache
def _trace() -> tuple[Request, ...]:
    return tuple(
        request for request in load_gen_td26_requests(ROOT / "data/GenTD26/lora_request_trace.csv")
        if request.arrival_time < TRACE_HORIZON
    )


def _benchmark_row(
    requests: Sequence[Request], schedule: list[ScheduledRequest], policy: str,
    workers: int, horizon: float | None,
) -> dict:
    metrics = calculate_metrics(requests, schedule, cpu_capacity=100 * workers, horizon=horizon)
    return {
        "policy": policy,
        "offered": metrics.request_count,
        "completed": metrics.completed_requests,
        "backlog": sum(metrics.per_tier_backlog.values()),
        "sla_violation_rate": metrics.sla_violation_rate,
        "avg_wait": metrics.average_waiting_time,
        "p95_wait": metrics.p95_waiting_time,
        "completion_fairness": metrics.fairness_index,
        "weighted_tardiness": weighted_tardiness_of(
            item for item in schedule if horizon is None or item.request.arrival_time < horizon
        ),
        "cpu_utilization": metrics.cpu_utilization,
        "throughput": metrics.throughput,
        "per_tier_completion_rate": metrics.per_tier_completion_rate,
        "per_tier_sla_violation_rate": metrics.per_tier_sla_violation_rate,
        **{f"{tier}_backlog": metrics.per_tier_backlog.get(tier, 0) for tier in ("VIP", "Premium", "Free")},
    }


def _paired_requests(count: int, seed: int) -> list[Request]:
    # The mixed-burst generator averages 4.4 arrivals/s long term. Compress
    # arrivals to 20/s without changing service times or relative deadlines.
    factor = 4.4 / 20.0
    return [
        replace(
            request,
            arrival_time=request.arrival_time * factor,
            deadline=request.arrival_time * factor + (request.deadline - request.arrival_time),
        )
        for request in generate_scenario("mixed_burst", count=count, seed=seed)
    ]


def _paired() -> dict:
    model = train_finalized_forecaster(_paired_requests(4_000, TRAINING_SEED))
    wait_deltas = []
    sla_deltas = []
    for seed in range(30):
        requests = [request for request in _paired_requests(1_000, seed) if request.arrival_time < 20]
        static = calculate_metrics(requests, schedule_finalized_paper(requests, "EDF+DRR"), horizon=20)
        adaptive = calculate_metrics(
            requests, schedule_finalized_paper(requests, PREDICTIVE, model=model), horizon=20,
        )
        wait_deltas.append(adaptive.average_waiting_time - static.average_waiting_time)
        sla_deltas.append(adaptive.sla_violation_rate - static.sla_violation_rate)

    def summary(deltas: list[float]) -> dict:
        mean, low, high = mean_ci(deltas)
        return {"mean": mean, "95_percent_ci": [low, high], "wins": sum(delta < 0 for delta in deltas)}

    return {
        "seed_count": 30,
        "comparison": "Predictive EDF+DRR minus EDF+DRR",
        "average_waiting_time_delta": summary(wait_deltas),
        "sla_violation_rate_delta": summary(sla_deltas),
    }


def run_paper_study(study: str, options: dict[str, str], *, replay: bool = False) -> dict:
    """Rerun a paper experiment without altering its archived values."""
    allowed = {
        "synthetic": {"scenario", "forecast"}, "trace": {"workers", "forecast"},
        "paired": set(), "milp": set(), "forecast": set(),
    }
    if study not in allowed:
        raise ValueError("unknown finalized-paper study")
    if options.keys() - allowed[study]:
        raise ValueError("unsupported option for this study")
    forecast = options.get("forecast", "0")
    if forecast not in ("0", "1"):
        raise ValueError("forecast must be 0 or 1")
    model = None
    forecast_from_bucket = 0
    horizon = None
    workers = 1
    result = {"study": study}
    if study == "forecast":
        return {**result, **evaluate_finalized_forecast(_trace(), window_seconds=TRACE_WINDOW)}
    if study == "paired":
        return {**result, "paired": _paired(), "count": 1000, "horizon_s": 20, "arrival_rate": 20, "workers": 1}
    if study == "trace":
        if options.get("workers", "2") not in {str(value) for value in PAPER_WORKERS}:
            raise ValueError("workers must be one of 1, 2, 4, 8, 16, 32")
        workers = int(options.get("workers", "2"))
        horizon = TRACE_HORIZON
        requests = _trace()
        if not requests:
            raise RuntimeError("No GenTD26 requests arrive before the paper cutoff")
        if forecast == "1":
            observed_windows = int(requests[-1].arrival_time / TRACE_WINDOW) + 1
            forecast_from_bucket = 3 * observed_windows // 5
            model = train_finalized_forecaster(requests, TRACE_WINDOW, train_windows=forecast_from_bucket)
            result["forecast_activates_s"] = forecast_from_bucket * TRACE_WINDOW
        result.update(horizon_s=horizon, offered=len(requests), forecast=forecast == "1")
    elif study == "synthetic":
        scenario = options.get("scenario", "table-ii")
        if scenario == "table-ii":
            requests = generate_requests(count=1_000, seed=SYNTHETIC_SEED, arrival_rate=5)
            result["arrival_rate"] = 5
            if forecast == "1":
                model = train_finalized_forecaster(generate_requests(count=4_000, seed=TRAINING_SEED, arrival_rate=5))
        elif scenario in PAPER_SCENARIOS:
            requests = generate_scenario(scenario, count=1_000, seed=SYNTHETIC_SEED)
            if forecast == "1":
                model = train_finalized_forecaster(generate_scenario(scenario, count=4_000, seed=TRAINING_SEED))
        else:
            raise ValueError("unknown finalized-paper scenario")
        result.update(scenario=scenario, seed=SYNTHETIC_SEED, forecast=forecast == "1")
    else:
        requests = generate_requests(count=20, seed=SYNTHETIC_SEED, arrival_rate=5)
        result.update(seed=SYNTHETIC_SEED, arrival_rate=5)

    rows, timeline = [], []
    duration = 0.0
    for policy in PAPER_POLICIES:
        schedule = schedule_finalized_paper(
            requests, policy, workers, model=model, forecast_from_bucket=forecast_from_bucket,
        )
        rows.append(_benchmark_row(requests, schedule, policy, workers, horizon))
        if replay and study == "synthetic":
            timeline.append({"policy": policy, "events": replay_events(schedule, workers)})
            duration = max(duration, schedule[-1].completion_time)
    if timeline:
        result.update(timeline=timeline, duration=duration, laneKind="visualization")
    if study == "milp":
        solved = solve_milp_detailed(requests, machines=1, solver_name="cbc", time_limit=15)
        rows.append(_benchmark_row(requests, solved.schedule, "MILP (ground truth)", 1, None))
        result["proven_optimal"] = solved.proven_optimal
        objective = rows[-1]["weighted_tardiness"]
        for row in rows:
            row["objective_gap_percent"] = (
                (row["weighted_tardiness"] - objective) / objective * 100
                if solved.proven_optimal and objective > 0 else None
            )
    return {**result, "rows": rows, "count": len(requests), "workers": workers}


class FinalizedPaperHandler(BaseHTTPRequestHandler):
    def _send(self, status: int, body: bytes, content_type: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def _json(self, data: dict, status: int = HTTPStatus.OK) -> None:
        self._send(status, json.dumps(data, allow_nan=False).encode("utf-8"), "application/json")

    def do_GET(self) -> None:
        url = urlsplit(self.path)
        try:
            if url.path in _STATIC:
                name, content_type = _STATIC[url.path]
                self._send(HTTPStatus.OK, (ROOT / name).read_bytes(), content_type)
            elif url.path == "/api/paper-evidence":
                self._json(load_paper_evidence())
            elif url.path == "/api/paper-run":
                params = parse_qs(url.query, strict_parsing=True, keep_blank_values=True, max_num_fields=3)
                if any(len(values) != 1 for values in params.values()):
                    raise ValueError("options must not be repeated")
                options = {key: values[0] for key, values in params.items()}
                self._json(run_paper_study(options.pop("study", ""), options))
            else:
                self._json({"error": "Not found in the finalized-paper dashboard"}, HTTPStatus.NOT_FOUND)
        except FileNotFoundError as error:
            code = HTTPStatus.NOT_FOUND if url.path in _STATIC else HTTPStatus.INTERNAL_SERVER_ERROR
            self._json({"error": f"Required file unavailable: {Path(error.filename).name}"}, code)
        except RuntimeError as error:
            self._json({"error": str(error)}, HTTPStatus.INTERNAL_SERVER_ERROR)
        except ValueError as error:
            self._json({"error": str(error)}, HTTPStatus.BAD_REQUEST)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8001)
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", args.port), FinalizedPaperHandler) as server:
        print(f"Finalized paper dashboard: http://127.0.0.1:{server.server_port}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
