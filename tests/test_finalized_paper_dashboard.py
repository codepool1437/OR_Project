from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import hashlib
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import json
from threading import Thread
import unittest

from src.finalized_paper_dashboard import FinalizedPaperHandler, ROOT, run_paper_study
from src.finalized_paper_forecast import PaperRidgeForecast
from src.finalized_paper_scheduler import PAPER_POLICIES, PAPER_WORKERS, PREDICTIVE, paper_quanta, schedule_finalized_paper
from src.models import Request
from src.traffic import generate_requests


def request(number, tier, duration, *, arrival=0.0, deadline=10.0):
    return Request(number, tier, arrival, duration, 100.0, deadline, 1.0)


class FinalizedPaperSchedulerTests(unittest.TestCase):
    def test_equation_three_combines_forecast_and_backlog_with_half_floor(self):
        backlog = {"VIP": 3.0, "Premium": 1.0, "Free": 2.0}
        quantum = paper_quanta(backlog, {"Free": 4.0})
        self.assertAlmostEqual(quantum["VIP"], 1.05 * 3.0 / 10)
        self.assertAlmostEqual(quantum["Premium"], 0.15)
        self.assertAlmostEqual(quantum["Free"], 1.05 * 6.0 / 10)
        self.assertEqual(paper_quanta({}), {"VIP": 0.6, "Premium": 0.3, "Free": 0.15})

    def test_fifo_within_drr_tiers_and_edf_within_hybrid_tiers(self):
        batch = [request(0, "VIP", 0.25), request(1, "VIP", 0.25, deadline=2.0), request(2, "Free", 0.1)]
        drr = schedule_finalized_paper(batch, "DRR")
        hybrid = schedule_finalized_paper(batch, "EDF+DRR")
        self.assertEqual([r.request.request_id for r in drr], [0, 1, 2])
        self.assertEqual([r.request.request_id for r in hybrid], [1, 0, 2])

    def test_parallel_dispatch_carries_credit_instead_of_rotating_after_every_request(self):
        batch = [request(0, "VIP", 0.25), request(1, "VIP", 0.25), request(2, "Free", 0.1)]
        for policy in ("DRR", "EDF+DRR", PREDICTIVE):
            with self.subTest(policy=policy):
                items = schedule_finalized_paper(batch, policy, 2)
                self.assertEqual([item.request.request_id for item in items if item.start_time == 0], [0, 1])
                self.assertEqual(items[2].start_time, 0.25)

    def test_schedule_respects_release_dates_workers_and_non_preemption(self):
        batch = generate_requests(80, seed=17, arrival_rate=20)
        for workers in PAPER_WORKERS:
            for policy in PAPER_POLICIES:
                with self.subTest(policy=policy, workers=workers):
                    items = schedule_finalized_paper(batch, policy, workers)
                    self.assertCountEqual((item.request.request_id for item in items), range(80))
                    free_at = [0.0] * workers
                    for item in items:
                        self.assertGreaterEqual(item.start_time, item.request.arrival_time)
                        self.assertEqual(item.completion_time, item.start_time + item.request.service_time)
                        lane = min(range(workers), key=lambda index: free_at[index])
                        self.assertLessEqual(free_at[lane], item.start_time)
                        free_at[lane] = item.completion_time
        long_work = [request(0, "Free", 243.0, arrival=50.0, deadline=300.0)]
        single = schedule_finalized_paper(long_work, "DRR", 32)
        self.assertEqual((single[0].start_time, single[0].completion_time), (50.0, 293.0))

    def test_ridge_demand_changes_dispatch_and_is_cached_per_window(self):
        class CountingForecast(PaperRidgeForecast):
            def predict_service(self, bucket, counts):
                calls[bucket] += 1
                return super().predict_service(bucket, counts)

        calls = Counter()
        model = CountingForecast(
            10.0,
            {tier: (10.0 if tier == "Free" else 0.0,) + (0.0,) * 7 for tier in ("VIP", "Premium", "Free")},
            {tier: 1.0 for tier in ("VIP", "Premium", "Free")},
        )
        batch = [request(0, "VIP", 0.25), request(1, "VIP", 0.25), request(2, "Free", 0.1)]
        predicted = schedule_finalized_paper(batch, PREDICTIVE, model=model)
        unpredicted = schedule_finalized_paper(batch, PREDICTIVE)
        self.assertEqual([item.request.request_id for item in predicted], [0, 2, 1])
        self.assertNotEqual(predicted, unpredicted)
        self.assertEqual(calls, {0: 1})
        self.assertEqual(unpredicted, schedule_finalized_paper(batch, PREDICTIVE, model=model, forecast_from_bucket=1))

    def test_no_other_policies_or_workers_are_exposed(self):
        for policy, workers in (("ATC", 1), ("Dynamic EDF+DRR", 1), ("FIFO", 3)):
            with self.subTest(policy=policy, workers=workers), self.assertRaises(ValueError):
                schedule_finalized_paper([], policy, workers)


class QuietHandler(FinalizedPaperHandler):
    def log_message(self, format, *args):
        pass


class FinalizedPaperDashboardTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
        thread = Thread(target=cls.server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        cls.addClassCleanup(cls.server.server_close)
        cls.addClassCleanup(thread.join)
        cls.addClassCleanup(cls.server.shutdown)

    def get(self, path):
        with closing(HTTPConnection(*self.server.server_address, timeout=20)) as conn:
            conn.request("GET", path)
            response = conn.getresponse()
            return response.status, response.headers.get_content_type(), response.read()

    def get_json(self, path, status=200):
        actual, content_type, body = self.get(path)
        self.assertEqual(actual, status, body[:200])
        self.assertEqual(content_type, "application/json")
        return json.loads(body)

    def test_archive_uses_exact_finalized_paper_values(self):
        evidence = self.get_json("/api/paper-evidence")
        self.assertEqual(evidence["policies"], list(PAPER_POLICIES))
        self.assertEqual(len(evidence["scenarios"]), 7)
        self.assertEqual(len(evidence["trace"]), 30)
        self.assertEqual([row["sla_violation_rate"] for row in evidence["synthetic"]], [0.183, 0.107, 0.114, 0.115, 0.128])
        trace = [row for row in evidence["trace"] if row["workers"] == 2]
        self.assertEqual([round(row["sla_violation_rate"] * 100, 3) for row in trace], [41.791, 36.086, 37.472, 34.565, 34.565])
        self.assertEqual([row["backlog"] for row in trace], [123, 119, 152, 146, 146])
        self.assertAlmostEqual(evidence["paired"]["average_waiting_time_delta"]["mean"], -0.0702, places=4)
        self.assertEqual(evidence["paired"]["average_waiting_time_delta"]["wins"], 23)
        self.assertTrue(all(row["weighted_tardiness"] == 0 for row in evidence["milp"]))
        self.assertAlmostEqual(evidence["milp"][-1]["average_waiting_time"], 0.1326, places=4)

    def test_separate_assets_and_untouched_pdf_are_served(self):
        status, content_type, original = self.get("/paper.pdf")
        self.assertEqual((status, content_type), (200, "application/pdf"))
        self.assertEqual(original, (ROOT / "OR_Research_Paper.pdf").read_bytes())
        self.assertEqual(hashlib.sha256(original).hexdigest(), "9668e31a5b0588d911b7e28c05c8704160a2fbe8ddec9c077bf3d9e7c9ae1184")
        self.assertIn(b"Finalized Paper Notebook", self.get("/")[2])
        self.assertEqual(self.get("/finalized_paper.css")[0], 200)
        self.assertEqual(self.get("/finalized_paper.js")[0], 200)
        for path in ("/paper/aligned.pdf", "/app.js", "/api/evidence", "/../OR_Research_Paper.pdf"):
            with self.subTest(path=path):
                self.get_json(path, 404)

    def test_synthetic_run_is_repeatable_and_does_not_overwrite_the_archive(self):
        archive = self.get_json("/api/paper-evidence")
        path = "/api/paper-run?study=synthetic&scenario=table-ii&forecast=0"
        run = self.get_json(path)
        self.assertEqual(run, self.get_json(path))
        self.assertEqual((run["count"], run["seed"], run["workers"], run["arrival_rate"]), (1_000, 42, 1, 5))
        self.assertEqual([row["policy"] for row in run["rows"]], list(PAPER_POLICIES))
        self.assertEqual([row["sla_violation_rate"] for row in run["rows"][:4]], [row["sla_violation_rate"] for row in archive["synthetic"][:4]])
        self.assertNotEqual(run["rows"][-1]["sla_violation_rate"], archive["synthetic"][-1]["sla_violation_rate"])
        self.assertEqual(archive, self.get_json("/api/paper-evidence"))
        for scenario in archive["scenarios"]:
            result = run_paper_study("synthetic", {"scenario": scenario})
            self.assertEqual(len(result["rows"]), 5)

    def test_live_trace_uses_cutoff_and_real_credits(self):
        def fetch(forecast):
            return self.get_json(f"/api/paper-run?study=trace&workers=2&forecast={forecast}")

        with ThreadPoolExecutor(2) as pool:
            off, on = pool.map(fetch, (0, 1))
        for data in (off, on):
            self.assertEqual((data["count"], data["horizon_s"], data["workers"]), (24_522, 1_750_000, 2))
            for row in data["rows"]:
                self.assertEqual(row["offered"], row["completed"] + row["backlog"])
                self.assertEqual(row["backlog"], sum(row[f"{tier}_backlog"] for tier in ("VIP", "Premium", "Free")))
        self.assertEqual(off["rows"][:4], on["rows"][:4])
        self.assertNotEqual(off["rows"][-1]["sla_violation_rate"], off["rows"][-2]["sla_violation_rate"])
        self.assertNotEqual(off["rows"][-1]["sla_violation_rate"], on["rows"][-1]["sla_violation_rate"])

    def test_live_paired_and_forecast_reports_are_separate(self):
        paired = self.get_json("/api/paper-run?study=paired")
        self.assertEqual((paired["count"], paired["arrival_rate"], paired["horizon_s"], paired["paired"]["seed_count"]), (1000, 20, 20, 30))
        self.assertNotEqual(paired["paired"], self.get_json("/api/paper-evidence")["paired"])
        forecast = self.get_json("/api/paper-run?study=forecast")
        self.assertEqual(forecast["window_seconds"], 600)
        self.assertEqual([row["split"] for row in forecast["rows"]], ["train", "validation", "test"])
        self.assertEqual([row["samples"] for row in forecast["rows"]], [5_250, 1_749, 1_752])

    def test_live_milp_proves_zero_optimum_and_gap_is_undefined(self):
        try:
            import pulp
        except ImportError:
            self.skipTest("PuLP not installed")
        if not pulp.PULP_CBC_CMD(msg=False).available():
            self.skipTest("CBC not installed")
        data = self.get_json("/api/paper-run?study=milp")
        self.assertEqual((data["count"], data["workers"]), (20, 1))
        self.assertTrue(data["proven_optimal"])
        self.assertEqual([row["policy"] for row in data["rows"]], [*PAPER_POLICIES, "MILP (ground truth)"])
        self.assertTrue(all(row["weighted_tardiness"] == 0 and row["objective_gap_percent"] is None for row in data["rows"]))

    def test_rejects_experiments_and_options_outside_finalized_paper(self):
        for query in ("", "study=dynamic", "study=trace&workers=3", "study=milp&workers=2", "study=trace&forecast=yes",
                      "study=trace&workers=2&workers=4", "study=synthetic&scenario=random_burst"):
            with self.subTest(query=query):
                self.assertIn("error", self.get_json(f"/api/paper-run?{query}", 400))
