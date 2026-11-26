"""Causal per-tier ridge forecasting for Section IV of the finalized paper."""

from collections import Counter
from dataclasses import dataclass
import math
from statistics import mean
from typing import Any, Iterable, Mapping

from .models import Request
from .research_metrics import classification_metrics, regression_metrics
from .traffic import DEFAULT_TIERS
from .traffic_model import _solve_ridge


def _features(bucket: int, counts: Mapping[int, int]) -> list[float]:
    oldest, middle, latest = (counts.get(bucket - lag, 0) for lag in (3, 2, 1))
    average = (oldest + middle + latest) / 3.0
    phase = math.tau * (bucket % 24) / 24
    return [oldest, middle, latest, average, latest - oldest, math.sin(phase), math.cos(phase)]


def _validated_window(window_seconds: float) -> float:
    if not math.isfinite(window_seconds) or window_seconds <= 0:
        raise ValueError("window_seconds must be finite and positive")
    return float(window_seconds)


@dataclass(frozen=True)
class PaperRidgeForecast:
    """Forecast request counts or service demand in a bucket before it begins."""

    window_seconds: float
    coefficients: dict[str, tuple[float, ...]]
    mean_service_seconds: dict[str, float]

    def predict_counts(
        self, bucket: int, counts: Mapping[str, Mapping[int, int]]
    ) -> dict[str, float]:
        """Use only the three preceding buckets, treating missing counts as zero."""
        predictions = {}
        for tier in DEFAULT_TIERS:
            intercept, *weights = self.coefficients[tier]
            features = _features(bucket, counts.get(tier, {}))
            value = intercept + sum(
                weight * feature for weight, feature in zip(weights, features)
            )
            predictions[tier] = max(0.0, value)
        return predictions

    def predict_service(
        self, bucket: int, counts: Mapping[str, Mapping[int, int]]
    ) -> dict[str, float]:
        """Convert the count forecast to service seconds for Equation (3)."""
        return {
            tier: count * self.mean_service_seconds[tier]
            for tier, count in self.predict_counts(bucket, counts).items()
        }

    def to_dict(self) -> dict[str, object]:
        return {
            "window_seconds": self.window_seconds,
            "coefficients": {tier: list(weights) for tier, weights in self.coefficients.items()},
            "mean_service_seconds": dict(self.mean_service_seconds),
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> "PaperRidgeForecast":
        return cls(
            _validated_window(float(data["window_seconds"])),
            {
                tier: tuple(float(weight) for weight in data["coefficients"][tier])
                for tier in DEFAULT_TIERS
            },
            {tier: float(data["mean_service_seconds"][tier]) for tier in DEFAULT_TIERS},
        )


def _bucket_requests(
    requests: Iterable[Request], window_seconds: float, stop: int | None = None
) -> tuple[dict[str, Counter[int]], dict[str, float], int]:
    counts: dict[str, Counter[int]] = {tier: Counter() for tier in DEFAULT_TIERS}
    service_totals = dict.fromkeys(DEFAULT_TIERS, 0.0)
    observed_windows = 0
    for request in requests:
        if request.tier not in counts:
            continue
        bucket = math.floor(request.arrival_time / window_seconds)
        if stop is not None and bucket >= stop:
            continue
        counts[request.tier][bucket] += 1
        service_totals[request.tier] += request.service_time
        observed_windows = max(observed_windows, bucket + 1)
    return counts, service_totals, observed_windows


def train_finalized_forecaster(
    requests: Iterable[Request],
    window_seconds: float = 1.0,
    train_windows: int | None = None,
) -> PaperRidgeForecast:
    """Fit the paper's three tiers on buckets [0, train_windows), including gaps.

    Without a cutoff, fit through the last bucket observed in those tiers.
    Buckets before time zero provide zero counts for cold-start features.
    """
    window_seconds = _validated_window(window_seconds)
    if train_windows is not None and train_windows < 0:
        raise ValueError("train_windows must be non-negative")
    counts, service_totals, observed_windows = _bucket_requests(
        requests, window_seconds, train_windows
    )
    buckets = range(observed_windows if train_windows is None else train_windows)
    coefficients = {}
    mean_service_seconds = {}
    for tier, series in counts.items():
        if not series:
            coefficients[tier] = (0.0,) * 8
            mean_service_seconds[tier] = 0.0
            continue
        # The shared solver inserts an intercept but sizes the system from
        # the input width. Reserve one slot so it retains all seven features.
        rows = [_features(bucket, series) + [0.0] for bucket in buckets]
        targets = [series[bucket] for bucket in buckets]
        coefficients[tier] = _solve_ridge(rows, targets, 1e-3)
        mean_service_seconds[tier] = service_totals[tier] / series.total()
    return PaperRidgeForecast(window_seconds, coefficients, mean_service_seconds)


def evaluate_finalized_forecast(
    requests: Iterable[Request], window_seconds: float = 600.0
) -> dict[str, object]:
    """Score tier-buckets in chronological 60/20/20 splits (zero for empty splits)."""
    window_seconds = _validated_window(window_seconds)
    batch = list(requests)
    counts, _, bucket_count = _bucket_requests(batch, window_seconds)
    train_end = max(1, 3 * bucket_count // 5) if bucket_count else 0
    validation_end = max(train_end, 4 * bucket_count // 5)
    model = train_finalized_forecaster(batch, window_seconds, train_end)

    rows = []
    for split, start, end in (
        ("train", 0, train_end),
        ("validation", train_end, validation_end),
        ("test", validation_end, bucket_count),
    ):
        actual, predicted, actual_spikes, predicted_spikes = [], [], [], []
        for bucket in range(start, end):
            forecast = model.predict_counts(bucket, counts)
            for tier, series in counts.items():
                target, prediction = series[bucket], forecast[tier]
                previous = [series[index] for index in range(max(0, bucket - 6), bucket)]
                # Use the spike_labels threshold over actual history for both labels.
                threshold = math.inf
                if len(previous) >= 2:
                    average = mean(previous)
                    threshold = average + 2 * math.sqrt(
                        mean((count - average) ** 2 for count in previous)
                    )
                actual.append(target)
                predicted.append(prediction)
                actual_spikes.append(target > threshold)
                predicted_spikes.append(prediction > threshold)
        rows.append({
            "split": split,
            "samples": len(actual),
            **regression_metrics(actual, predicted),
            **classification_metrics(actual_spikes, predicted_spikes),
        })
    return {"window_seconds": window_seconds, "rows": rows}
