"""Serve the scheduling research dashboard using the standard library."""

import argparse
import csv
import heapq
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from math import isfinite
from pathlib import Path
from urllib.parse import parse_qs

from .experiments import POLICY_SPECS, _train_synthetic_model, evaluate_schedule
from .gen_td26 import load_gen_td26_requests
from .models import ScheduledRequest
from .parallel import schedule_parallel
from .scenarios import SCENARIOS, generate_scenario

ROOT = Path(__file__).resolve().parents[1]
SOURCES = {
    "synthetic": "synthetic_summary.csv",
    "paired": "synthetic_paired.csv",
    "trace": "gentd26_capacity_sweep.csv",
    "tracePaired": "gentd26_chunk_paired.csv",
    "benchmark": "milp_summary.csv",
    "instances": "milp_instances.csv",
    "forecast": "forecast_accuracy.csv",
    "sensitivity": "dynamic_sensitivity.csv",
}
ASSETS = {
    "/": ("index.html", "text/html"),
    "/index.html": ("index.html", "text/html"),
    "/styles.css": ("styles.css", "text/css"),
    "/app.js": ("app.js", "text/javascript"),
    "/charts.js": ("charts.js", "text/javascript"),
}
PAPERS = {
    "submitted": "OR_Research_Paper.pdf",
    "aligned": "OR_Research_Paper_Aligned.pdf",
}
SUBMITTED_EVIDENCE = "submitted_paper_evidence.json"
RUN_NUMBERS = {
    # default, minimum, maximum
    "count": (300, 20, 1000),
    "seed": (3, 0, 99_999),
    "workers": (1, 1, 8),
}


class _QueryError(ValueError):
    pass


def _local_file(path: Path) -> Path:
    # Do not serve an allowlisted name that redirects to a different file.
    if path.resolve() != path or not path.is_file():
        raise FileNotFoundError(path.name)
    return path


def _csv_value(value: str) -> int | float | bool | str:
    if value.lower() in {"true", "false"}:
        return value.lower() == "true"
    if value == "inf":
        return value
    try:
        return int(value)
    except ValueError:
        pass
    try:
        number = float(value)
    except ValueError:
        return value
    if not isfinite(number):
        raise ValueError("unexpected non-finite CSV value")
    return number


def _csv_rows(path: Path) -> list[dict[str, object]]:
    with _local_file(path).open(encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle, strict=True)
        if not reader.fieldnames or len(set(reader.fieldnames)) != len(reader.fieldnames):
            raise ValueError(f"invalid CSV header in {path.name}")
        rows = []
        for row in reader:
            if None in row or None in row.values():
                raise ValueError(f"invalid CSV row in {path.name} at line {reader.line_num}")
            rows.append({name: _csv_value(value) for name, value in row.items()})
        return rows


def _evidence(root: Path) -> dict[str, object]:
    tables = {key: _csv_rows(root / "results" / name) for key, name in SOURCES.items()}
    trace = _local_file(root / "data" / "GenTD26" / "lora_request_trace.csv")
    return {
        **tables,
        "scenarios": {name: scenario.description for name, scenario in SCENARIOS.items()},
        "sources": SOURCES,
        "traceRequests": len(load_gen_td26_requests(trace)),
        "policies": [name for name, _, _ in POLICY_SPECS],
        "papers": {
            key: f"/paper/{key}.pdf"
            for key, name in PAPERS.items()
            if (root / name).is_file()
        },
    }


def _query_options(query: str) -> dict[str, str]:
    try:
        params = parse_qs(query, keep_blank_values=True, strict_parsing=True, max_num_fields=4)
    except ValueError:
        raise _QueryError("Invalid query string") from None
    if any(len(values) != 1 for values in params.values()):
        raise _QueryError("Each query option may appear only once")
    return {name: values[0] for name, values in params.items()}


def _run_options(query: str) -> tuple[str, int, int, int]:
    options = _query_options(query)
    if options.keys() - {"scenario", *RUN_NUMBERS}:
        raise _QueryError("Unknown run option")
    scenario = options.get("scenario", "overload")
    if scenario not in SCENARIOS:
        raise _QueryError(f"scenario must be one of: {', '.join(SCENARIOS)}")
    numbers = {}
    for name, (default, low, high) in RUN_NUMBERS.items():
        value = options.get(name, str(default))
        if not (value.isascii() and value.isdecimal() and len(value) <= len(str(high))):
            raise _QueryError(f"{name} must be an integer between {low} and {high}")
        number = int(value)
        if not low <= number <= high:
            raise _QueryError(f"{name} must be an integer between {low} and {high}")
        numbers[name] = number
    return scenario, numbers["count"], numbers["seed"], numbers["workers"]


def _events(schedule: list[ScheduledRequest], workers: int) -> list[dict[str, object]]:
    available = [(0.0, worker) for worker in range(1, workers + 1)]
    events = []
    # The engine emits start-ordered intervals, but not the actual worker identities.
    for item in schedule:
        free_at, worker = available[0]
        if free_at > item.start_time:
            raise ValueError("Schedule has more overlapping requests than workers")
        heapq.heapreplace(available, (item.completion_time, worker))
        request = item.request
        events.append({
            "id": request.request_id,
            "tier": request.tier,
            "arrival": request.arrival_time,
            "start": item.start_time,
            "end": item.completion_time,
            "deadline": request.deadline,
            "worker": worker,
            "late": item.sla_violated,
        })
    return events


def _run(scenario: str, count: int, seed: int, workers: int) -> dict[str, object]:
    requests = generate_scenario(scenario, count, seed)
    model = _train_synthetic_model(scenario, 4 * count)
    rows, timeline = [], []
    duration = 0.0
    for name, engine, uses_model in POLICY_SPECS:
        schedule = schedule_parallel(requests, engine, workers, model=model if uses_model else None)
        rows.append({"policy": name, **evaluate_schedule(requests, schedule, workers)})
        timeline.append({"policy": name, "events": _events(schedule, workers)})
        duration = max(duration, max(item.completion_time for item in schedule))
    return {
        "scenario": scenario, "count": count, "seed": seed, "workers": workers,
        "rows": rows, "timeline": timeline, "duration": duration, "laneKind": "visualization",
    }


def _json_bytes(payload: dict[str, object]) -> bytes:
    return json.dumps(payload, allow_nan=False, separators=(",", ":")).encode("utf-8")


class DashboardHandler(BaseHTTPRequestHandler):
    root = ROOT

    def _send(
        self, body: bytes, content_type: str, status: int = HTTPStatus.OK,
        attachment: str | None = None,
    ) -> None:
        self.send_response(status)
        if content_type != "application/pdf":
            content_type += "; charset=utf-8"
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if attachment is not None:
            self.send_header("Content-Disposition", f'attachment; filename="{attachment}"')
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_error(self, code: int, message: str | None = None, explain: str | None = None) -> None:
        self.close_connection = True
        message = message or self.responses.get(code, ("Request failed", ""))[0]
        self._send(_json_bytes({"error": message}), "application/json", code)

    def do_GET(self) -> None:
        path, _, query = self.path.partition("?")
        content_type = "application/json"
        attachment = None
        try:
            if path == "/api/evidence":
                body = _json_bytes(_evidence(self.root))
            elif path == "/api/submitted":
                body = _local_file(self.root / "results" / SUBMITTED_EVIDENCE).read_bytes()
            elif path == "/api/run":
                body = _json_bytes(_run(*_run_options(query)))
            elif path == "/api/download":
                options = _query_options(query)
                if options.keys() != {"source"} or options["source"] not in SOURCES:
                    raise _QueryError(f"source must be one of: {', '.join(SOURCES)}")
                attachment = SOURCES[options["source"]]
                content_type = "text/csv"
                body = _local_file(self.root / "results" / attachment).read_bytes()
            elif path in ASSETS:
                name, content_type = ASSETS[path]
                body = _local_file(self.root / "dashboard" / name).read_bytes()
            elif path == "/paper/submitted.pdf" or path == "/paper/aligned.pdf":
                key = path.removeprefix("/paper/").removesuffix(".pdf")
                body = _local_file(self.root / PAPERS[key]).read_bytes()
                content_type = "application/pdf"
            else:
                self.send_error(HTTPStatus.NOT_FOUND)
                return
        except _QueryError as error:
            self.send_error(HTTPStatus.BAD_REQUEST, str(error))
            return
        except FileNotFoundError as error:
            if path == "/api/evidence":
                name = Path(error.filename).name if error.filename else str(error)
                self.send_error(HTTPStatus.INTERNAL_SERVER_ERROR, f"Evidence file unavailable: {name}")
            elif path == "/api/submitted":
                self.send_error(HTTPStatus.NOT_FOUND, "Submitted paper evidence is missing")
            else:
                self.send_error(HTTPStatus.NOT_FOUND)
            return
        except (OSError, ValueError, csv.Error, RuntimeError) as error:
            self.log_error("Dashboard request failed: %s", error)
            self.send_error(HTTPStatus.INTERNAL_SERVER_ERROR, "Could not process dashboard request")
            return
        self._send(body, content_type, attachment=attachment)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1", help="bind address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8000, help="bind port (default: 8000)")
    args = parser.parse_args()
    if not 0 <= args.port <= 65_535:
        parser.error("--port must be between 0 and 65535")
    with ThreadingHTTPServer((args.host, args.port), DashboardHandler) as server:
        print(f"Dashboard: http://{args.host}:{server.server_port}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
