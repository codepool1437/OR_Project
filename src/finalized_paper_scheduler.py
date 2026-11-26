"""Five-policy non-preemptive scheduler from OR_Research_Paper.pdf."""

from collections import defaultdict, deque
from heapq import heappop, heappush
from math import ceil, floor
from typing import Iterable, Mapping

from .drr import DEFAULT_QUANTA
from .finalized_paper_forecast import PaperRidgeForecast
from .models import Request, ScheduledRequest


PREDICTIVE = "Predictive EDF+DRR"
PAPER_POLICIES = ("FIFO", "EDF", "DRR", "EDF+DRR", PREDICTIVE)
PAPER_WORKERS = (1, 2, 4, 8, 16, 32)
_CREDIT_TOLERANCE = 1e-10


def replay_events(schedule: list[ScheduledRequest], workers: int) -> list[dict[str, object]]:
    """Reconstruct non-overlapping visualization lanes for a start-ordered schedule."""
    available = [(0.0, worker) for worker in range(1, workers + 1)]
    events = []
    for item in schedule:
        free_at, worker = heappop(available)
        if free_at > item.start_time:
            raise ValueError("Schedule has more overlapping requests than workers")
        heappush(available, (item.completion_time, worker))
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


def paper_quanta(
    backlog: Mapping[str, float], forecast: Mapping[str, float] | None = None
) -> dict[str, float]:
    """Apply Eq. (3) to pending and predicted service seconds, with a half floor."""
    forecast = forecast or {}
    demand = {tier: backlog.get(tier, 0.0) + forecast.get(tier, 0.0) for tier in DEFAULT_QUANTA}
    total = sum(demand.values())
    if not total:
        return dict(DEFAULT_QUANTA)
    budget = sum(DEFAULT_QUANTA.values())
    return {
        tier: max(base / 2, budget * demand[tier] / total)
        for tier, base in DEFAULT_QUANTA.items()
    }


def schedule_finalized_paper(
    requests: Iterable[Request],
    policy: str,
    workers: int = 1,
    *,
    model: PaperRidgeForecast | None = None,
    forecast_from_bucket: int = 0,
) -> list[ScheduledRequest]:
    """Dispatch using only the policies and capacities in the finalized paper."""
    if policy not in PAPER_POLICIES:
        raise ValueError(f"unsupported finalized-paper policy: {policy}")
    if workers not in PAPER_WORKERS:
        raise ValueError("workers must be one of 1, 2, 4, 8, 16, 32")
    ordered = sorted(requests, key=lambda request: (request.arrival_time, request.request_id))
    if not ordered:
        return []
    if any(request.tier not in DEFAULT_QUANTA for request in ordered):
        raise ValueError("the finalized paper defines VIP, Premium, and Free tiers")

    tiers = tuple(DEFAULT_QUANTA)
    fifo: deque[Request] = deque()
    edf: list[tuple[float, float, int, Request]] = []
    tier_fifo = {tier: deque() for tier in tiers}
    tier_edf = {tier: [] for tier in tiers}
    deficit = dict.fromkeys(tiers, 0.0)
    backlog = dict.fromkeys(tiers, 0.0)
    quantum = DEFAULT_QUANTA
    observed = {tier: defaultdict(int) for tier in tiers}
    forecast: Mapping[str, float] = {}
    last_window = -1
    cursor = next_index = waiting = 0
    visiting = False
    now = 0.0
    available = [(0.0, worker) for worker in range(workers)]
    scheduled: list[ScheduledRequest] = []
    if policy != PREDICTIVE:
        model = None

    def enqueue() -> None:
        nonlocal next_index, waiting
        while next_index < len(ordered) and ordered[next_index].arrival_time <= now:
            request = ordered[next_index]
            tier = request.tier
            entry = (request.deadline, request.arrival_time, request.request_id, request)
            if policy == "FIFO":
                fifo.append(request)
            elif policy == "EDF":
                heappush(edf, entry)
            elif policy == "DRR":
                tier_fifo[tier].append(request)
            else:
                heappush(tier_edf[tier], entry)
                backlog[tier] += request.service_time
            if model is not None:
                observed[tier][floor(request.arrival_time / model.window_seconds)] += 1
            waiting += 1
            next_index += 1

    def advance_tier() -> None:
        nonlocal cursor, visiting
        cursor = (cursor + 1) % len(tiers)
        visiting = False

    def tier_head(tier: str) -> Request | None:
        if policy == "DRR":
            return tier_fifo[tier][0] if tier_fifo[tier] else None
        return tier_edf[tier][0][3] if tier_edf[tier] else None

    def dispatch() -> Request:
        nonlocal visiting, quantum
        if policy == "FIFO":
            return fifo.popleft()
        if policy == "EDF":
            return heappop(edf)[3]

        while True:
            if cursor == 0 and not visiting:
                if policy == PREDICTIVE:
                    quantum = paper_quanta(backlog, forecast)
                # With unchanged time and queues, skip rounds that cannot fund a dispatch.
                skipped = min(
                    max(0, ceil((head.service_time - deficit[tier] - _CREDIT_TOLERANCE) / quantum[tier]) - 1)
                    for tier in tiers if (head := tier_head(tier)) is not None
                )
                if skipped:
                    for tier in tiers:
                        if tier_head(tier) is not None:
                            deficit[tier] += skipped * quantum[tier]
            tier = tiers[cursor]
            head = tier_head(tier)
            if head is not None:
                if not visiting:
                    deficit[tier] += quantum[tier]
                    visiting = True
                if head.service_time <= deficit[tier] + _CREDIT_TOLERANCE:
                    deficit[tier] = max(0.0, deficit[tier] - head.service_time)
                    if policy == "DRR":
                        return tier_fifo[tier].popleft()
                    request = heappop(tier_edf[tier])[3]
                    backlog[tier] = max(0.0, backlog[tier] - request.service_time) if tier_edf[tier] else 0.0
                    return request
            advance_tier()

    while next_index < len(ordered) or waiting:
        ready_at, worker = heappop(available)
        now = max(now, ready_at)
        enqueue()
        if not waiting:
            if visiting:
                advance_tier()
            now = ordered[next_index].arrival_time
            enqueue()
        if model is not None:
            bucket = floor(now / model.window_seconds)
            if bucket != last_window and bucket >= forecast_from_bucket:
                forecast = model.predict_service(bucket, observed)
                last_window = bucket
        request = dispatch()
        waiting -= 1
        end = now + request.service_time
        scheduled.append(ScheduledRequest(request, now, end))
        heappush(available, (end, worker))

    return scheduled
