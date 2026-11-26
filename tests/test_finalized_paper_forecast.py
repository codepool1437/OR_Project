import json
import math
import unittest
from unittest.mock import patch

from src.finalized_paper_forecast import (
    PaperRidgeForecast,
    evaluate_finalized_forecast,
    train_finalized_forecaster,
)
from src.models import Request
from src.traffic import DEFAULT_TIERS


def _request(request_id, tier, arrival, service=0.5):
    return Request(request_id, tier, arrival, service, 10.0, arrival + 10.0, 1.0)


def _batch(series_by_tier, window_seconds=1.0):
    requests = []
    for tier, series in series_by_tier.items():
        for bucket, count in enumerate(series):
            for _ in range(count):
                arrival = (bucket + 0.25) * window_seconds
                requests.append(_request(len(requests), tier, arrival))
    return requests


class PaperRidgeForecastTests(unittest.TestCase):
    def test_fit_uses_temporal_lags_not_current_future_or_older_counts(self):
        batch = _batch({"VIP": [2, 7, 0] * 30, "Premium": [3] * 90})
        model = train_finalized_forecaster(batch)
        bucket = 96
        sparse = {"VIP": {93: 2, 94: 7}}
        original = model.predict_counts(bucket, sparse)
        self.assertAlmostEqual(original["VIP"], 2.0, delta=0.5)
        self.assertAlmostEqual(original["Premium"], 3.0)

        changed = {"VIP": {92: 100, 93: 2, 94: 7, 95: 0, 96: 200, 97: 300}}
        self.assertEqual(model.predict_counts(bucket, changed), original)
        shifted = model.predict_counts(bucket, {"VIP": {93: 7, 95: 2}})
        self.assertAlmostEqual(shifted["VIP"], 7.0, delta=0.5)
        self.assertEqual(shifted["Premium"], original["Premium"])

    def test_training_cutoff_excludes_counts_and_service_at_or_after_boundary(self):
        prefix = [_request(i, "VIP", 0.5 * i, 1.0 + 2.0 * (i % 2)) for i in range(6)]
        prefix.append(_request(6, "Premium", 0.1, 0.25))
        later = [_request(7, "VIP", 3.0, 100.0), _request(8, "Free", 30, 200.0)]
        expected = train_finalized_forecaster(prefix, window_seconds=0.5, train_windows=6)
        model = train_finalized_forecaster(iter(later + prefix), 0.5, 6)
        self.assertEqual(model.to_dict(), expected.to_dict())

        counts = {"VIP": {3: 1, 4: 1, 5: 1}}
        arrivals = model.predict_counts(6, counts)
        service = model.predict_service(6, counts)
        self.assertGreater(arrivals["VIP"], 0.0)
        self.assertAlmostEqual(service["VIP"], 2.0 * arrivals["VIP"])
        self.assertAlmostEqual(service["Premium"], 0.25 * arrivals["Premium"])
        self.assertEqual(service["Free"], 0.0)

    def test_json_round_trip_preserves_forecasts(self):
        batch = _batch({"VIP": [1, 6, 3, 2, 1, 4], "Free": [4, 1, 2, 3, 0, 5]}, 2)
        model = train_finalized_forecaster(batch, window_seconds=2)
        restored = PaperRidgeForecast.from_dict(json.loads(json.dumps(model.to_dict())))
        counts = {"VIP": {5: 4}, "Free": {4: 2, 5: 5}}
        self.assertIsInstance(restored.window_seconds, float)
        self.assertEqual(restored.window_seconds, 2.0)
        self.assertEqual(restored.to_dict(), model.to_dict())
        self.assertEqual(restored.predict_counts(6, counts), model.predict_counts(6, counts))
        self.assertEqual(restored.predict_service(6, counts), model.predict_service(6, counts))

    def test_both_cyclical_features_and_nonnegative_predictions(self):
        data = train_finalized_forecaster([]).to_dict()
        data["coefficients"] = {
            "VIP": [0.0] * 6 + [2.0, 3.0],
            "Premium": [0.0] * 8,
            "Free": [0.0] * 8,
        }
        model = PaperRidgeForecast.from_dict(data)
        self.assertAlmostEqual(model.predict_counts(24, {})["VIP"], 3.0)
        self.assertAlmostEqual(model.predict_counts(30, {})["VIP"], 2.0)
        self.assertEqual(model.predict_counts(36, {})["VIP"], 0.0)

    def test_sparse_evaluation_uses_actual_history_for_both_spike_labels(self):
        batch = _batch({"VIP": [4, 0, 0, 0, 0, 0, 5, 0, 6, 8]}, 600)
        vip_predictions = [4.0] * 7 + [5.0, 5.0, 0.0]

        def predict(bucket, _counts):
            return {"VIP": vip_predictions[bucket], "Premium": 0.0, "Free": 0.0}

        with patch.object(PaperRidgeForecast, "predict_counts", side_effect=predict):
            report = evaluate_finalized_forecast(iter(batch))

        self.assertEqual(report["window_seconds"], 600.0)
        rows = report["rows"]
        self.assertEqual([row["split"] for row in rows], ["train", "validation", "test"])
        self.assertEqual([row["samples"] for row in rows], [18, 6, 6])
        expected = (
            (20 / 18, math.sqrt(80 / 18), 0.0, 0.0, 0.0),
            (1.0, math.sqrt(26 / 6), 0.5, 1.0, 2 / 3),
            (1.5, math.sqrt(65 / 6), 1.0, 0.5, 2 / 3),
        )
        for row, values in zip(rows, expected):
            for metric, value in zip(("mae", "rmse", "precision", "recall", "f1"), values):
                self.assertAlmostEqual(row[metric], value, msg=f"{row['split']} {metric}")

    def test_held_out_requests_do_not_change_earlier_metrics(self):
        profile = [1, 2, 5, 0, 2, 3, 1, 4, 2, 3]
        original = evaluate_finalized_forecast(_batch({"VIP": profile}), 1.0)["rows"]
        changed_test = evaluate_finalized_forecast(
            _batch({"VIP": profile[:8] + [20, 30]}), 1.0
        )["rows"]
        changed_validation = evaluate_finalized_forecast(
            _batch({"VIP": profile[:6] + [20, 30] + profile[8:]}), 1.0
        )["rows"]
        self.assertEqual(changed_test[:2], original[:2])
        self.assertEqual(changed_validation[0], original[0])
        self.assertNotEqual(changed_test[2], original[2])

    def test_empty_and_single_bucket_workloads(self):
        batch = [_request(0, "VIP", 0.25)]
        empty_model = train_finalized_forecaster(batch, train_windows=0)
        self.assertEqual(
            empty_model.predict_counts(1, {"VIP": {0: 4}}), dict.fromkeys(DEFAULT_TIERS, 0.0)
        )
        model = train_finalized_forecaster(batch)
        self.assertAlmostEqual(model.predict_counts(1, {})["VIP"], 1.0)
        self.assertEqual(model.predict_service(1, {})["Premium"], 0.0)

        empty_rows = evaluate_finalized_forecast([])["rows"]
        self.assertEqual(len(empty_rows), 3)
        for row in empty_rows:
            self.assertTrue(all(value == 0 for key, value in row.items() if key != "split"))
        short_rows = evaluate_finalized_forecast(batch)["rows"]
        self.assertEqual([row["samples"] for row in short_rows], [3, 0, 0])
