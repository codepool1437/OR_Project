# AI-Predictive API Gateway Scheduler

This project compares queue scheduling policies for tiered API gateways using
seeded synthetic workloads and Alibaba's GenTD26 arrival and service trace.
Its two adaptive hybrids are distinct: Predictive EDF+DRR uses a traffic
forecast, while Dynamic EDF+DRR reacts to queue urgency and defers requests
that can no longer meet their deadline. The offline MILP compares
penalty-weighted tardiness on small batches.

## Dashboard and recording

From the repository root, run:

```text
python -m src.dashboard
```

Open [127.0.0.1:8000](http://127.0.0.1:8000/). The dashboard uses the local
Python engine and saved CSVs; opening `dashboard/index.html` directly will not
work. No npm install, network service, or optimizer is needed to view the
results or run a live synthetic simulation. Use `--port 8001` if 8000 is busy.
The server binds to localhost by default and is intended for a local demo.

Suggested recording sequence (about two minutes):

1. Turn on **Presentation**. In **Capacity sweep**, start at two workers:
   Dynamic misses **10.25%** of modeled deadlines versus **29.02%** for static
   EDF+DRR. Switch the metric to weighted tardiness per request to show why ATC
   can be preferable. Try 1 and 16 workers to show the effect of capacity.
2. In **Synthetic study**, use Overload and then Tight deadlines. Switch from
   SLA violations to weighted tardiness and show the paired 95% intervals.
   These are 30-seed averages, not a single favorable seed.
3. In **Live simulator**, run Overload with 300 requests, seed 3, one worker.
   Press **Play**, scrub to a burst, or choose a 5-second window and inspect a
   request. The default pair misses 52.33% (static) and 21.00% (Dynamic) on this
   particular run. Switch the second policy to ATC to compare objectives.
4. In **MILP benchmark**, switch from 10 to 18 requests with one machine. The
   proof count goes from 32/32 to 0/32. Explain that the latter still has a
   feasible incumbent, but its gap is not a measured gap to the optimum.
5. End on **Paper alignment**. Show how the earlier PDF and the aligned
   paper differ, without presenting the older metrics as current results.

**Export CSV** downloads the saved table or the metrics from your latest live
run. Press `Esc` to exit the presentation layout.

## Paper versions

[`OR_Research_Paper.pdf`](OR_Research_Paper.pdf) is the original five-policy
paper. It is preserved. [`OR_Research_Paper_Aligned.pdf`](OR_Research_Paper_Aligned.pdf)
is the updated build from [`paper.tex`](paper.tex), including the original
author block and current evidence. To rebuild from the repository root, use
`pdflatex -jobname=OR_Research_Paper_Aligned paper.tex` twice, or compile
`paper.tex` with `results/tables/` and `results/figures/` in Overleaf.

| Topic | Submitted snapshot | Current study |
|---|---|---|
| Policies | Five; a model-free path also used the predictive label | Seven primary policies plus three variants; separates forecasting, the backlog proxy, and urgency/deferral |
| Trace SLA rate | Late completions by the cutoff divided by 24,522 offered requests | All 26,392 requests are replayed through completion for SLA, wait, and tardiness; only cutoff metrics use the 24,522 offered before 1,750,000 s |
| Trace quantum and forecast | Parallel dispatcher did not enforce DRR credit; no model in the saved trace sweep | Service cost is charged against deficit; the trace model is trained on the first 40%, and paired test segments exclude that prefix |
| Synthetic evidence | Single seed 42 comparison; a separate paired evaluation trained on its own test batches | Eight scenarios with 30 paired seeds each; model trained on a separate seed |
| MILP | One 20-request zero-tardiness batch | 192 congested instances; separate incumbent, lower bound, and proof status |

The historical values are exported from Git revision `b237dec` in
[`results/submitted_paper_evidence.json`](results/submitted_paper_evidence.json).
With that revision available in local Git history, run
`python -m src.archive_paper_results` to regenerate the archive without changing
branches. The initial hypotheses are preserved in
[`docs/research_design.md`](docs/research_design.md).

## Reproduce the current study

```text
python -m pip install -r requirements.txt
python -m src.experiments synthetic --seeds 30 --requests 1000 --workers 1
python -m src.experiments sensitivity --requests 1000
python -m src.experiments gentd26 --chunks 6 --jobs 8
python -m src.experiments forecast                  # MAE/RMSE + spike P/R/F1
python -m src.experiments milp --milp-seeds 8 --milp-sizes 10 14 18 --milp-machines 1 2 --milp-time-limit 30
python -m src.make_figures                          # results/figures/*.png
python -m src.make_tables                           # results/tables/*.tex (used by paper.tex)
python -m unittest discover -s tests -v
```

Policies (all in one engine, `src/parallel.py`, any worker count): FIFO, EDF,
DRR, EDF+DRR, ATC (weighted-tardiness dispatching rule), Predictive EDF+DRR
(forecast-driven quanta), and Dynamic EDF+DRR (`src/dynamic_edf_drr.py`:
urgency-driven quanta plus late-work deferral), with ablations
`Dynamic EDF+DRR (aggressive quanta only)` and `(deferral only)`.
The MILP (`src/milp.py`) supports multiple machines and a time limit. Use HiGHS
(`highspy`) to reproduce the benchmark with solver dual bounds. The benchmark
keeps a heuristic schedule as a feasible fallback if it beats the solver's
incumbent. Elapsed solve times and time-limited incumbent quality can vary
by hardware and solver version.

Headline findings (see `paper.tex`, generated artifacts in `results/`): Dynamic
EDF+DRR lowers the SLA-violation rate versus static EDF+DRR in all eight
scenarios, but significantly increases weighted tardiness in five. ATC has the
lowest mean weighted tardiness in these scenarios. The forecast-driven variant
gives no supported improvement in the main paired comparisons.

## Run the baseline

From the repository root:

```text
python -m src.run_baseline --requests 1000 --seed 42
```

The command prints JSON containing:

- `average_waiting_time`: mean time from arrival until service starts
- `p95_waiting_time`: 95th percentile waiting time
- `sla_violations`: requests completing after their deadline
- `sla_violation_rate`: SLA violations divided by total requests
- `throughput`: completed requests per elapsed experiment second
- `cpu_utilization`: consumed CPU-seconds divided by available CPU-seconds
- `fairness_index`: Jain's index over tier completion rates; 1.0 is perfectly equal

## Run tests

```text
python -m unittest discover -s tests -v
```

## Baseline assumptions

- One FIFO server processes one request at a time.
- Requests arrive according to an exponential inter-arrival distribution.
- Service time and CPU demand are sampled synthetically.
- VIP, Premium, and Free tiers have different deadline-slack distributions.
- The random seed makes experiments reproducible.
- All generated requests are allowed to complete; the paper separately reports
  cutoff metrics. The system does not do admission control or drop requests.

## Production workload: Alibaba GenTD26

The project can also evaluate the real request-level workload from Alibaba's
[GenTD26 dataset](https://github.com/alibaba/clusterdata/tree/master/cluster-trace-v2026-GenAI).
Download the dataset from its official repository and pass the extracted
`lora_request_trace.csv` to the comparison runner:

```text
python -m src.run_comparison --dataset path/to/lora_request_trace.csv --max-requests 10000 --horizon 1000
```

The adapter in `src/gen_td26.py` uses these transparent preprocessing rules:

- `gmt_create` becomes relative `arrival_time`.
- `exec_time_seconds` becomes `service_time`.
- `predict_type` and other request attributes remain available in the source row;
	the common scheduler model uses the request timing fields.
- `groupId` is mapped deterministically using SHA-256: 20% VIP, 30% Premium,
	and 50% Free by hash bucket. This is an experimental assignment, not a
	claim about the original users' commercial tiers.
- Deadlines are arrival time plus `2x`, `4x`, or `8x` service time for VIP,
	Premium, or Free, respectively, with a 0.25-second minimum relative deadline.
- Penalties are `10`, `4`, and `1` for VIP, Premium, and Free.
- CPU demand is a bounded proxy from execution time, inference steps, image
	count, prompt length, and LoRA count. GenTD26 reports GPU-oriented metrics,
	so this is not measured CPU usage and must be identified as a modeling
	assumption in the final report.

GenTD26 is a replay of logged request timing, not an observation of production
SLA compliance. The paper reports it separately from the synthetic workloads.

## Run a single comparison

The comparison CLI evaluates the main schedulers on the same workload:

```text
python -m src.run_comparison --requests 1000 --seed 42
```

To evaluate behavior during a fixed operating window, pass a finite horizon:

```text
python -m src.run_comparison --requests 1000 --seed 42 --horizon 100
```

This CLI retains a cutoff-scored mode: it counts late completions by the
cutoff in the SLA numerator. It is not the primary paper's full-batch SLA
metric. Unfinished requests (including in-service ones) count as backlog.

To replay GenTD26 with a parallel worker pool, for example 16 workers:

```text
python -m src.run_comparison --dataset data/GenTD26/lora_request_trace.csv --max-requests 26823 --workers 16
```

For more realistic backlog/fairness results, combine workers with a finite
horizon. The reported CPU capacity scales as `100 * workers`; this is a
simulation abstraction, while GenTD26's actual infrastructure is GPU- and
container-based.

The current capacity sweep is saved in `results/gentd26_capacity_sweep.csv`.
Its cutoff is deliberately before the end of the trace to expose backlog at
low worker capacities, without excluding late completions from its SLA rate.

EDF is currently non-preemptive. It chooses the available request with the
earliest deadline whenever the server becomes free.

DRR maintains one FIFO queue per tier. Its default quantum is `0.60` for VIP,
`0.30` for Premium, and `0.15` for Free, giving higher tiers more service
opportunities while still allowing every non-empty tier to progress. DRR uses
service time as the request cost and carries unused deficit between rounds.

The simulator also defines a fairness-oriented sensitivity profile in
`src/drr.py`: VIP `0.20`, Premium `0.40`, and Free `0.60`. This profile is not
the default because it intentionally trades VIP priority for more equal
completion rates. Quantum selection must be evaluated across multiple seeds;
the profile must not be chosen from a single workload result.

The current study distinguishes Jain fairness of on-time rates over all
scheduled requests from Jain fairness of completion rates at the cutoff.
Check actual tier violation rates alongside either fairness index.

EDF+DRR combines the policies: DRR selects the next tier, then EDF selects the
earliest-deadline request within that tier. This prevents one busy tier from
monopolizing the server while still prioritizing urgent requests within each
tier.

The predictive backlog proxy uses pending service demand, not a forecast. The
forecast-driven version uses predicted demand to increase quanta within bounds.
Dynamic EDF+DRR uses urgency of requests that can still meet their deadlines
and defers the others; it does not need a trained model.

## Train the traffic-spike model

The project includes a dependency-free lightweight ridge-regression forecaster
that predicts next-window request demand per tier from recent bucket counts,
trend, and cyclical time features. Train it on synthetic or GenTD26 traffic:

```text
python -m src.train_traffic_model --requests 5000 --output results/traffic_model.json
python -m src.run_comparison --requests 1000 --traffic-model results/traffic_model.json
```

For GenTD26:

```text
python -m src.train_traffic_model --dataset data/GenTD26/lora_request_trace.csv --max-requests 10000
python -m src.run_comparison --dataset data/GenTD26/lora_request_trace.csv --max-requests 10000 --traffic-model results/traffic_model.json
```

The ridge model serializes to JSON and needs no ML runtime for inference.
XGBoost is an optional forecast accuracy comparator through
`src.xgboost_model`, not a dispatch policy. Forecast accuracy is evaluated
separately from scheduling results.

The paper evaluation must use chronological train/validation/test splits,
report MAE/RMSE for demand forecasts, define spikes using a preceding-window
threshold, and report precision, recall, and F1. The simulator also reports
expired requests and useful work ratio so overload results do not hide wasted
service.

For the separate exploratory cutoff stress test, run:

```text
python -m src.evaluate_research --seeds 30 --output results/research_evaluation.json
```

Report the mean and 95% confidence interval of paired deltas against static
EDF+DRR. Do not claim a predictive improvement unless the interval excludes
zero in the favorable direction on unseen test traffic.

## MILP theoretical benchmark

Install the optimization dependency from `requirements.txt`, then run the
offline benchmark on a small batch:

```text
python -m pip install -r requirements.txt
python -m src.run_milp --requests 20 --seed 42
```

To run the exact benchmark on a sampled GenTD26 production batch:

```text
python -m src.run_milp --dataset path/to/lora_request_trace.csv --max-requests 20
```

Keep `--max-requests` small: pairwise ordering variables grow quadratically,
and the MILP is not intended for the full trace or live scheduling. It
minimizes penalty-weighted SLA tardiness subject to release dates and
non-overlap on each machine. It is a reference for this objective only.

Generate a paper-ready table comparing every policy with MILP ground truth:

```text
python -m src.compare_ground_truth --requests 20 --seed 42
```

The report includes weighted tardiness, objective gap versus MILP, mean and
P95 waiting time, SLA violation rate, useful work ratio, throughput, and
fairness. MILP is the ground truth only for its weighted-tardiness objective;
another policy may be better on a different operational metric.
