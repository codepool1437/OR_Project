import csv
from contextlib import closing
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from unittest.mock import patch

from src.dashboard import DashboardHandler
from src.experiments import POLICY_SPECS, _train_synthetic_model, evaluate_schedule
from src.finalized_paper_dashboard import run_paper_study
from src.finalized_paper_scheduler import PAPER_POLICIES
from src.parallel import schedule_parallel
from src.scenarios import SCENARIOS, generate_scenario

ROOT = Path(__file__).resolve().parents[1]


def reject_nonfinite(value: str) -> None:
    raise ValueError(f"invalid JSON number: {value}")


class QuietHandler(DashboardHandler):
    def log_message(self, format, *args):
        pass


class DashboardTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
        thread = Thread(target=cls.server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        cls.addClassCleanup(cls.server.server_close)
        cls.addClassCleanup(thread.join)
        cls.addClassCleanup(cls.server.shutdown)

    def get(self, path):
        with closing(HTTPConnection(*self.server.server_address, timeout=10)) as conn:
            conn.request("GET", path)
            response = conn.getresponse()
            return response.status, response.headers, response.read()

    def get_json(self, path, status=200):
        actual, headers, body = self.get(path)
        self.assertEqual(actual, status, body[:200])
        self.assertEqual(headers.get_content_type(), "application/json")
        return json.loads(body, parse_constant=reject_nonfinite)

    def get_error(self, path, status):
        payload = self.get_json(path, status)
        self.assertEqual(payload.keys(), {"error"})
        self.assertIsInstance(payload["error"], str)
        self.assertTrue(payload["error"])
        return payload["error"]

    def test_evidence_matches_archived_csvs(self) -> None:
        evidence = self.get_json("/api/evidence")
        tables = {
            "synthetic": ("synthetic_summary.csv", "weighted_tardiness", float),
            "paired": ("synthetic_paired.csv", "wins", int),
            "trace": ("gentd26_capacity_sweep.csv", "offered", int),
            "tracePaired": ("gentd26_chunk_paired.csv", "mean_delta", float),
            "benchmark": ("milp_summary.csv", "mean_milp_objective", float),
            "instances": ("milp_instances.csv", "milp_proven_optimal", bool),
            "forecast": ("forecast_accuracy.csv", "mae", float),
            "sensitivity": ("dynamic_sensitivity.csv", "value", float),
        }
        self.assertEqual(evidence["sources"], {key: spec[0] for key, spec in tables.items()})
        self.assertEqual(evidence["scenarios"], {name: spec.description for name, spec in SCENARIOS.items()})
        self.assertEqual(evidence["policies"], [name for name, _, _ in POLICY_SPECS])
        self.assertEqual(evidence["traceRequests"], 26_392)
        for key, (filename, field, kind) in tables.items():
            with self.subTest(source=key):
                with (ROOT / "results" / filename).open(encoding="utf-8-sig", newline="") as handle:
                    original = list(csv.DictReader(handle))
                returned = evidence[key]
                self.assertEqual(len(returned), len(original))
                self.assertEqual(returned[0].keys(), original[0].keys())
                self.assertIs(type(returned[0][field]), kind)
                raw_value = original[0][field]
                expected = (raw_value == "True") if kind is bool else kind(raw_value)
                self.assertEqual(returned[0][field], expected)
        self.assertTrue(any(row["milp_proven_optimal"] is False for row in evidence["instances"]))
        self.assertIn("inf", [row["value"] for row in evidence["sensitivity"]])

    def test_submitted_evidence_is_separate_from_current_results(self) -> None:
        archive = self.get_json("/api/submitted")
        source = ROOT / "results" / "submitted_paper_evidence.json"
        self.assertEqual(archive, json.loads(source.read_text(encoding="utf-8")))
        self.assertEqual(archive["revision"][:7], "b237dec")
        self.assertEqual(len(archive["synthetic"]), 5)
        self.assertEqual(len(archive["trace"]), 30)
        self.assertEqual(archive["paired"]["seed_count"], 30)

    def test_paper_views_use_the_finalized_snapshot_only(self) -> None:
        status, _, html = self.get("/")
        self.assertEqual(status, 200)
        for text in (b"queuelab", b"operations research", b"paper alignment", b"evidence loaded", b"local scheduling workspace"):
            self.assertNotIn(text, html.lower())
        paper = self.get_json("/api/paper-evidence")
        archive = self.get_json("/api/submitted")
        self.assertEqual({key: paper[key] for key in archive}, archive)
        self.assertEqual(paper["policies"], list(PAPER_POLICIES))
        self.assertEqual(len(paper["scenarios"]), 7)
        self.assertEqual([round(row["sla_violation_rate"] * 100, 3) for row in paper["trace"] if row["workers"] == 2],
                         [41.791, 36.086, 37.472, 34.565, 34.565])

    def test_paper_replay_uses_the_paper_method_and_five_policies(self) -> None:
        run = self.get_json("/api/paper-run?study=synthetic&scenario=table-ii&forecast=1")
        rows = run_paper_study("synthetic", {"scenario": "table-ii", "forecast": "1"})["rows"]
        self.assertEqual(run["rows"], rows)
        self.assertEqual([entry["policy"] for entry in run["timeline"]], list(PAPER_POLICIES))
        self.assertEqual((run["count"], run["seed"], run["workers"], run["forecast"]), (1000, 42, 1, True))
        for row, entry in zip(rows, run["timeline"]):
            events = entry["events"]
            self.assertCountEqual((event["id"] for event in events), range(run["count"]))
            self.assertEqual(sum(event["late"] for event in events) / run["count"], row["sla_violation_rate"])
            self.assertTrue(all(before["end"] <= after["start"] for before, after in zip(events, events[1:])))
        self.assertEqual(run["duration"], max(track["events"][-1]["end"] for track in run["timeline"]))
        for query in ("study=sensitivity", "study=synthetic&scenario=random_burst", "study=milp&workers=2", "study=forecast&study=milp"):
            with self.subTest(query=query):
                self.get_error(f"/api/paper-run?{query}", 400)

    def test_missing_evidence_reports_error_instead_of_fallback(self) -> None:
        with TemporaryDirectory() as folder, patch.object(QuietHandler, "root", Path(folder).resolve()):
            self.assertIn("synthetic_summary.csv", self.get_error("/api/evidence", 500))
            self.assertIn("Submitted paper evidence", self.get_error("/api/submitted", 404))

    def test_run_preserves_engine_metrics_and_timeline(self) -> None:
        scenario, count, seed, workers = "mixed_burst", 140, 3, 2
        url = f"/api/run?scenario={scenario}&count={count}&seed={seed}&workers={workers}"
        run = self.get_json(url)
        self.assertEqual(run, self.get_json(url))
        for field, value in (("scenario", scenario), ("count", count), ("seed", seed), ("workers", workers)):
            self.assertEqual(run[field], value)
        self.assertEqual(run["laneKind"], "visualization")
        policies = [name for name, _, _ in POLICY_SPECS]
        self.assertEqual([row["policy"] for row in run["rows"]], policies)
        self.assertEqual([line["policy"] for line in run["timeline"]], policies)

        requests = generate_scenario(scenario, count, seed)
        model = _train_synthetic_model(scenario, 4 * count)
        ends = []
        for row, line, (name, engine, uses_model) in zip(run["rows"], run["timeline"], POLICY_SPECS):
            with self.subTest(policy=name):
                schedule = schedule_parallel(requests, engine, workers, model=model if uses_model else None)
                self.assertEqual(row, {"policy": name, **evaluate_schedule(requests, schedule, workers)})
                events = line["events"]
                self.assertCountEqual([event["id"] for event in events], range(count))
                lane_ends = dict.fromkeys(range(1, workers + 1), 0.0)
                for event, item in zip(events, schedule):
                    request = item.request
                    self.assertEqual({k: v for k, v in event.items() if k != "worker"}, {
                        "id": request.request_id,
                        "tier": request.tier,
                        "arrival": request.arrival_time,
                        "start": item.start_time,
                        "end": item.completion_time,
                        "deadline": request.deadline,
                        "late": item.sla_violated,
                    })
                    self.assertIs(event["late"], item.sla_violated)
                    worker = event["worker"]
                    self.assertIn(worker, lane_ends)
                    self.assertGreaterEqual(event["start"], lane_ends[worker])
                    lane_ends[worker] = event["end"]
                ends.extend(lane_ends.values())
        self.assertEqual(run["duration"], max(ends))
        self.assertGreater(run["duration"], 0)

    def test_run_defaults(self) -> None:
        run = self.get_json("/api/run")
        self.assertEqual((run["scenario"], run["count"], run["seed"], run["workers"]), ("overload", 300, 3, 1))

    def test_run_rejects_out_of_range_and_malformed_options(self) -> None:
        for query in (
            "scenario=missing", "scenario=", "count=19", "count=1001", "count=20.5",
            "seed=-1", "seed=100000", "workers=0", "workers=9", "workers=",
            "count=20&count=30", "unexpected=1", "count",
        ):
            with self.subTest(query=query):
                self.get_error(f"/api/run?{query}", 400)

    def test_download_returns_only_whitelisted_results(self) -> None:
        status, headers, body = self.get("/api/download?source=tracePaired")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get_content_type(), "text/csv")
        filename = "gentd26_chunk_paired.csv"
        self.assertEqual(headers["Content-Disposition"], f'attachment; filename="{filename}"')
        self.assertEqual(body, (ROOT / "results" / filename).read_bytes())
        for query in ("", "source=synthetic_summary.csv", "source=../README.md", "source=paired&source=trace"):
            with self.subTest(query=query):
                self.get_error(f"/api/download?{query}", 400)

    def test_only_allowlisted_static_paths_are_served(self) -> None:
        with TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            assets = root / "dashboard"
            assets.mkdir()
            for name in ("index.html", "styles.css", "app.js", "charts.js", "private.txt"):
                (assets / name).write_bytes(name.encode("ascii"))
            (root / "private.txt").write_bytes(b"not a dashboard asset")
            with patch.object(QuietHandler, "root", root):
                for path, name, content_type in (
                    ("/", "index.html", "text/html"),
                    ("/index.html", "index.html", "text/html"),
                    ("/styles.css", "styles.css", "text/css"),
                    ("/app.js", "app.js", "text/javascript"),
                    ("/charts.js", "charts.js", "text/javascript"),
                ):
                    with self.subTest(path=path):
                        status, headers, body = self.get(path)
                        self.assertEqual(status, 200)
                        self.assertEqual(headers.get_content_type(), content_type)
                        self.assertEqual(body, name.encode("ascii"))
                for path in ("/private.txt", "/dashboard/private.txt", "/../private.txt", "/%2e%2e/private.txt"):
                    with self.subTest(path=path):
                        self.get_error(path, 404)

    def test_only_named_papers_can_be_served(self) -> None:
        with TemporaryDirectory() as folder, patch.object(QuietHandler, "root", Path(folder).resolve()):
            root = Path(folder)
            (root / "OR_Research_Paper_Aligned.pdf").write_bytes(b"%PDF-aligned fixture")
            (root / "private.pdf").write_bytes(b"%PDF-unlisted fixture")
            status, headers, body = self.get("/paper/aligned.pdf")
            self.assertEqual(status, 200)
            self.assertEqual(headers["Content-Type"], "application/pdf")
            self.assertEqual(body, b"%PDF-aligned fixture")
            for missing in ("/paper/submitted.pdf", "/paper/private.pdf", "/OR_Research_Paper_Aligned.pdf"):
                self.get_error(missing, 404)


if __name__ == "__main__":
    unittest.main()
