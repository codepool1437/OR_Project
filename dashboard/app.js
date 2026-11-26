import { barChart, intervalChart, lineChart, mountTimeline } from "/charts.js";

const $ = (selector, root = document) => root.querySelector(selector);
const view = $("#view");
const reference = "EDF+DRR";
const dynamic = "Dynamic EDF+DRR";
const forecast = "Predictive EDF+DRR (forecast)";
const proxy = "Predictive EDF+DRR (backlog proxy)";
const mainPolicies = ["FIFO", "EDF", "DRR", reference, "ATC", forecast, dynamic];
const tiers = { VIP: "#f5b567", Premium: "#598df5", Free: "#109c82" };

const routeLabels = {
  capacity: "Capacity sweep", synthetic: "Synthetic study", milp: "MILP benchmark",
  mechanisms: "Forecast & ablations", live: "Live simulator", alignment: "Paper alignment",
};
const names = {
  [forecast]: "Predictive (forecast)", [proxy]: "Predictive (proxy)",
  "Dynamic EDF+DRR (aggressive quanta only)": "Aggressive quanta only",
  "Dynamic EDF+DRR (deferral only)": "Deferral only",
};
const palette = {
  FIFO: ["#697d74", "#9aada4"], EDF: ["#2670ab", "#91bfff"], DRR: ["#997342", "#d3ab76"],
  [reference]: ["#247a6b", "#60cdb9"], ATC: ["#ad5731", "#ffad81"],
  [forecast]: ["#775ba7", "#c4a8ec"], [dynamic]: ["#518331", "#ddf28b"],
  [proxy]: ["#6e6699", "#b2a9dc"], "Dynamic EDF+DRR (deferral only)": ["#2c908b", "#81e0d9"],
  "Dynamic EDF+DRR (aggressive quanta only)": ["#9c5577", "#ecacc7"],
};

const esc = value => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const icon = name => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const number = (value, digits = 0) => Number.isFinite(value) ? value.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: digits }) : "N/A";
const seconds = value => number(value, Math.abs(value) < 10 ? 2 : Math.abs(value) < 1000 ? 1 : 0);
const percent = (value, digits = 2) => `${number(100 * value, digits)}%`;
const sign = (value, format) => `${value > 0 ? "+" : value < 0 ? "\u2212" : ""}${format(Math.abs(value))}`;
const scenarioName = key => key.replace(/^synthetic_/, "").replace(/_/g, " ").replace(/^./, char => char.toUpperCase());
const policyName = name => names[name] ?? name;
const color = (name, dark = false) => (palette[name] ?? ["#637d73", "#b7c7bf"])[dark ? 1 : 0];
const dot = hue => `<i class="dot" style="--dot:${hue}" aria-hidden="true"></i>`;
const policy = name => `<span class="policy" title="${esc(name)}">${dot(color(name))}${esc(policyName(name))}</span>`;
const unique = items => [...new Set(items)];

const metrics = {
  sla_violation_rate: { label: "SLA violation rate", short: "SLA misses", format: percent, delta: v => `${sign(v * 100, n => number(n, 2))} pp`, max: 1 },
  avg_wait: { label: "Mean waiting time (s)", short: "Mean wait (s)", format: seconds },
  p95_wait: { label: "P95 waiting time (s)", short: "P95 wait (s)", format: seconds },
  weighted_tardiness: { label: "Weighted tardiness (s)", short: "W. tardiness (s)", format: seconds },
  weighted_tardiness_per_request: { label: "Weighted tardiness per request (s)", short: "W. tardiness / req (s)", format: seconds },
  ontime_fairness: { label: "On-time fairness (Jain)", short: "On-time fairness", format: v => number(v, 4), max: 1, higher: true },
  completion_fairness: { label: "Completion fairness (Jain)", short: "Completion fairness", format: v => number(v, 6), max: 1, higher: true },
  backlog: { label: "Unfinished at cutoff", short: "Cutoff backlog", format: v => number(v, Number.isInteger(v) ? 0 : 1) },
};
const scoreboard = ["sla_violation_rate", "avg_wait", "p95_wait", "weighted_tardiness", "ontime_fairness", "backlog"];
const state = {
  page: "capacity", worker: 2, traceMetric: "sla_violation_rate", traceHidden: new Set(), traceAblations: false,
  scenario: "overload", synthMetric: "sla_violation_rate", synthRef: reference, synthAblations: false,
  size: 10, machines: 1, instance: "", gap: "gap_vs_milp",
  mechanisms: "forecast", forecastWorkload: "gentd26", split: "test", forecastMetric: "mae", sensitivity: "defer_limit_s",
  archiveWorkers: 2,
  live: { options: { scenario: "overload", count: 300, seed: 3, workers: 1 }, run: null, busy: false, error: "", metric: "sla_violation_rate", first: reference, second: dynamic, speed: 1, window: 0, time: 0 },
};
let evidence;
let submitted;
let submittedError = "";
let timeline;
let animation;
let lastTick;

function field(id, label, options, selected) {
  return `<div class="field"><label for="${id}">${esc(label)}</label><select id="${id}">${options.map(option => {
    const [value, text] = Array.isArray(option) ? option : [option, option];
    return `<option value="${esc(value)}" ${value === selected ? "selected" : ""}>${esc(text)}</option>`;
  }).join("")}</select></div>`;
}
function segments(key, label, options, selected) {
  return `<div class="segments" role="group" aria-label="${esc(label)}">${options.map(option => {
    const [value, text] = Array.isArray(option) ? option : [option, option];
    return `<button type="button" data-segment="${key}" data-value="${esc(value)}" aria-pressed="${value === selected}">${esc(text)}</button>`;
  }).join("")}</div>`;
}
function toggle(id, label, checked) {
  return `<label class="check"><input id="${id}" type="checkbox" ${checked ? "checked" : ""}>${esc(label)}</label>`;
}
function hero(eyebrow, title, description, source, detail, variant = "") {
  return `<section class="hero"><div><div class="eyebrow">${esc(eyebrow)}</div><h1>${esc(title)}</h1><p>${esc(description)}</p></div>
    <div class="hero-side"><span class="source ${variant}">${esc(source)}</span><span class="table-meta">${esc(detail)}</span></div></section>`;
}
function kpi(label, value, detail, accent = false, tone = "") {
  return `<div class="kpi ${accent ? "feature" : ""}"><span class="kpi-label">${esc(label)}</span><strong>${esc(value)}</strong><small class="${tone}">${esc(detail)}</small></div>`;
}
function panel(title, subtitle, content, className = "", kicker = "") {
  return `<section class="panel ${className}"><div class="panel-title"><div>${kicker ? `<div class="eyebrow">${esc(kicker)}</div>` : ""}<h2>${esc(title)}</h2>${subtitle ? `<p>${esc(subtitle)}</p>` : ""}</div></div>${content}</section>`;
}
function sourceLink(key, label = evidence.sources[key]) {
  return `<a href="/api/download?source=${key}" download>${esc(label)}</a>`;
}
function gridTable(head, rows, label) {
  return `<div class="scroller" tabindex="0" role="region" aria-label="${esc(label)}"><table aria-label="${esc(label)}"><thead><tr>${head.map(header => `<th scope="col">${esc(header)}</th>`).join("")}</tr></thead><tbody>${rows.map(row => `<tr${row.highlight ? ' class="highlight"' : ""}><th scope="row">${row.name}</th>${row.cells.map(cell => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}
function metricTable(rows, fields, label) {
  const best = fields.map(key => (metrics[key].higher ? Math.max : Math.min)(...rows.map(row => row[key])));
  return gridTable(["Policy", ...fields.map(key => metrics[key].short)], rows.map(row => ({
    name: policy(row.policy), highlight: row.policy === dynamic,
    cells: fields.map((key, i) => row[key] === best[i] ? `<strong class="best">${metrics[key].format(row[key])}</strong>` : metrics[key].format(row[key])),
  })), label);
}
function tierTable(rows) {
  return gridTable(["Policy", ...Object.keys(tiers)], rows.map(row => ({
    name: policy(row.policy), highlight: row.policy === dynamic,
    cells: Object.keys(tiers).map(tier => percent(row[`${tier}_violation_rate`])),
  })), "SLA violation rate by tier");
}
function pickPolicies(rows, expanded) {
  return (expanded ? evidence.policies : mainPolicies).flatMap(name => rows.filter(row => row.policy === name));
}
function rankedBars(rows, metric) {
  const meta = metrics[metric];
  return barChart({
    rows: [...rows].sort((a, b) => (a[metric] - b[metric]) * (meta.higher ? -1 : 1))
      .map(row => ({ label: policyName(row.policy), color: color(row.policy), value: row[metric] })),
    title: meta.label, format: meta.format, max: meta.max,
  });
}
function pairPanel(rows, metric, baseline, subtitle) {
  if (!rows.length) return panel("Paired differences", subtitle, `<p class="panel-note">No paired rows are available for this configuration.</p>`);
  const meta = metrics[metric];
  const format = meta.delta ?? (v => sign(v, meta.format));
  return panel(`Paired vs. ${baseline}`, subtitle, intervalChart({
    title: `Paired differences from ${baseline}`, format,
    rows: rows.map(row => ({ label: policyName(row.policy), color: color(row.policy), value: row.mean_delta, low: row.ci_low, high: row.ci_high })),
  }) + `<details class="paired-detail"><summary>Exact intervals and win counts</summary>${gridTable(["Policy", "Mean", "95% interval", "W / L / T", "Verdict"], rows.map(row => ({
    name: policy(row.policy), cells: [format(row.mean_delta), `${format(row.ci_low)} to ${format(row.ci_high)}`, `${row.wins} / ${row.losses} / ${row.ties}`, esc(row.verdict)],
  })), "Paired confidence intervals")}</details>`);
}

function capacity() {
  const all = evidence.trace;
  const workers = unique(all.map(row => row.workers)).sort((a, b) => a - b);
  if (!workers.includes(state.worker)) state.worker = workers[0];
  const rows = pickPolicies(all.filter(row => row.workers === state.worker), state.traceAblations);
  const workerLabel = `${state.worker} worker${state.worker === 1 ? "" : "s"}`;
  const lookup = name => rows.find(row => row.policy === name);
  const chosen = lookup(dynamic);
  const delta = chosen.sla_violation_rate - lookup(reference).sla_violation_rate;
  const best = [...rows].sort((a, b) => a.weighted_tardiness_per_request - b.weighted_tardiness_per_request)[0];
  const metric = metrics[state.traceMetric];
  const panels = rows.map(row => row.policy);
  const series = panels.filter(name => !state.traceHidden.has(name)).map(name => ({
    label: policyName(name), color: color(name, true), dashed: name === forecast,
    points: all.filter(row => row.policy === name).map(row => ({ x: row.workers, value: row[state.traceMetric] })),
  }));
  const legend = `<ul class="legend" aria-label="Toggle plot series">${panels.map(name => `<li><button type="button" data-series="${esc(name)}" aria-pressed="${!state.traceHidden.has(name)}">${dot(color(name, true))}${esc(policyName(name))}</button></li>`).join("")}</ul>`;
  const values = all.filter(row => panels.includes(row.policy)).map(row => row[state.traceMetric]);
  const min = metric.higher ? Math.max(0, Math.min(...values) - Math.max(.00001, (1 - Math.min(...values)) * .1)) : 0;
  const chart = series.length ? lineChart({ series, xValues: workers, selected: state.worker, format: metric.format, title: `${metric.label} across GenTD26 worker counts`, min, max: metric.max }) : `<p class="panel-note">Select a legend entry to show its series.</p>`;
  const paired = evidence.tracePaired.filter(row => row.workers === state.worker && row.reference === reference && row.metric === "sla_violation_rate" && ["ATC", forecast, dynamic].includes(row.policy));
  const tied = rows.filter(row => Math.abs(row.weighted_tardiness_per_request - best.weighted_tardiness_per_request) < 1e-9).length;
  return hero("01 / Real trace replay", "Capacity sweep", "One arrival trace, identical workloads across policies. Change worker capacity or the objective to see where the scheduling decision matters.", "Saved experiment", `Alibaba GenTD26 / ${workers.length} worker counts`) +
    `<div class="kpis">
      ${kpi("Trace requests", number(evidence.traceRequests), `${number(chosen.offered)} offered before the backlog cutoff`)}
      ${kpi("Dynamic SLA misses", percent(chosen.sla_violation_rate), `${metrics.sla_violation_rate.delta(delta)} vs. static EDF+DRR`, true, delta < 0 ? "good" : delta > 0 ? "bad" : "")}
      ${kpi("Lowest W. tardiness / req", `${seconds(best.weighted_tardiness_per_request)} s`, tied > 1 ? `${tied} policies tied among those shown` : `${policyName(best.policy)} at ${workerLabel}`)}
      ${kpi("Dynamic on-time fairness", number(chosen.ontime_fairness, 4), "Jain index across modeled VIP, Premium and Free tiers")}
    </div>
    <div class="controls panel">
      <div class="field"><span>Workers</span>${segments("worker", "Workers", workers, state.worker)}</div>
      ${field("traceMetric", "Metric", ["sla_violation_rate", "avg_wait", "p95_wait", "weighted_tardiness_per_request", "backlog", "ontime_fairness", "completion_fairness"].map(key => [key, metrics[key].label]), state.traceMetric)}
      <span class="spacer"></span>${toggle("traceAblations", "Include ablations", state.traceAblations)}
    </div>
    <div class="split">
      ${panel(metric.label, `${metric.higher ? "Vertical scale zoomed for fairness. " : ""}Click a data point to select its worker count.`, `<div class="plot-slot">${chart}</div>${legend}`, "dark", "Across capacity")}
      ${panel(`At ${workerLabel}`, `Ranked by ${metric.short.toLowerCase()}.`, rankedBars(rows, state.traceMetric), "", "Selected capacity")}
    </div>
    <div class="stack">
      <div class="callout"><strong>Read the metrics separately.</strong> SLA, wait, weighted tardiness and on-time fairness use all ${number(evidence.traceRequests)} scheduled requests. Backlog and completion fairness use the ${number(chosen.offered)} arrivals before ${number(chosen.horizon_s)} s. The trace provides arrival and duration; SLA tiers and deadlines are assigned for the study.</div>
      <div class="split balanced">
        ${panel("Tier outcomes", "A high fairness index does not mean that few requests missed their deadlines.", tierTable(rows))}
        ${pairPanel(paired, "sla_violation_rate", reference, "Held-out chronological segments. Differences are in percentage points (pp).")}
      </div>
      ${panel("Capacity scorecard", "Saved replay metrics at the selected capacity.", metricTable(rows, ["sla_violation_rate", "weighted_tardiness_per_request", "avg_wait", "p95_wait", "ontime_fairness", "backlog"], "Capacity scorecard") + `<p class="panel-note">Data: ${sourceLink("trace")} and ${sourceLink("tracePaired")}.</p>`)}
    </div>`;
}

function synthetic() {
  const rows = pickPolicies(evidence.synthetic.filter(row => row.scenario === state.scenario), state.synthAblations);
  const meta = metrics[state.synthMetric];
  const deltas = evidence.paired.filter(row => row.scenario === state.scenario && row.reference === state.synthRef && row.metric === state.synthMetric && rows.some(r => r.policy === row.policy));
  const dynamicRow = rows.find(row => row.policy === dynamic);
  const staticRow = rows.find(row => row.policy === reference);
  const tardinessDelta = dynamicRow.weighted_tardiness - staticRow.weighted_tardiness;
  const missDelta = dynamicRow.sla_violation_rate - staticRow.sla_violation_rate;
  return hero("02 / Controlled workloads", "Synthetic study", "Compare aggregate results on identical seeded workloads. Paired intervals are computed on the policy differences, not on independent policy means.", "Saved experiment", `${Object.keys(evidence.scenarios).length} scenarios / ${rows[0].n} paired seeds each`) +
    `<div class="kpis">
      ${kpi("Samples", number(rows[0].n), `${scenarioName(state.scenario)} / ${rows[0].workers} worker(s)`)}
      ${kpi("Dynamic SLA misses", percent(dynamicRow.sla_violation_rate), `${metrics.sla_violation_rate.delta(missDelta)} vs. static`, true, missDelta < 0 ? "good" : "bad")}
      ${kpi("Dynamic W. tardiness", `${seconds(dynamicRow.weighted_tardiness)} s`, `${sign(tardinessDelta, seconds)} s vs. static`, false, tardinessDelta < 0 ? "good" : "bad")}
      ${kpi("Dynamic P95 wait", `${seconds(dynamicRow.p95_wait)} s`, `${sign(dynamicRow.p95_wait - staticRow.p95_wait, seconds)} s vs. static`)}
    </div>
    <div class="controls panel">
      ${field("scenario", "Scenario", Object.keys(evidence.scenarios).map(key => [key, scenarioName(key)]), state.scenario)}
      ${field("synthMetric", "Metric", ["sla_violation_rate", "weighted_tardiness", "avg_wait", "p95_wait", "ontime_fairness"].map(key => [key, metrics[key].label]), state.synthMetric)}
      ${field("synthRef", "Paired reference", [reference, "EDF", "DRR"], state.synthRef)}
      <span class="spacer"></span>${toggle("synthAblations", "Include ablations", state.synthAblations)}
    </div>
    <div class="split balanced">
      ${panel(meta.label, evidence.scenarios[state.scenario], rankedBars(rows, state.synthMetric), "", "Mean over seeds")}
      ${pairPanel(deltas, state.synthMetric, state.synthRef, `95% Student-t intervals. ${meta.higher ? "Positive" : "Negative"} is better. An interval crossing zero does not establish a difference.`)}
    </div>
    <div class="stack">
      ${panel("Scenario scorecard", "Best values in each column are highlighted; compare objectives before choosing a policy.", metricTable(rows, scoreboard, "Synthetic scorecard") + `<p class="panel-note">Data: ${sourceLink("synthetic")} and ${sourceLink("paired")}.</p>`)}
      ${panel("Tier outcomes", "Mean share of requests that finish after their deadline, by tier.", tierTable(rows))}
    </div>`;
}

function milp() {
  const summaries = evidence.benchmark;
  const sizes = unique(summaries.map(row => row.size));
  const machines = unique(summaries.filter(row => row.size === state.size).map(row => row.machines));
  if (!machines.includes(state.machines)) state.machines = machines[0];
  const row = summaries.find(result => result.size === state.size && result.machines === state.machines);
  const policies = mainPolicies.map(name => name === forecast ? proxy : name);
  const subset = evidence.instances.filter(result => result.size === state.size && result.machines === state.machines);
  const key = instance => `${instance.scenario}/${instance.seed}`;
  const sample = subset.find(instance => key(instance) === state.instance) ?? subset[0];
  const sampleBars = policies.map(name => ({ label: policyName(name), color: color(name), value: sample[`obj::${name}`] }));
  const gapLabel = state.gap === "gap_vs_milp" ? "MILP incumbent" : "solver lower bound";
  const excess = policies.map(name => ({ label: policyName(name), color: color(name), value: row[`${name}::${state.gap}`] })).sort((a, b) => a.value - b.value);
  return hero("03 / Offline reference", "MILP benchmark", "Compare online heuristics with a time-limited offline solver on congested small batches. The objective is penalty-weighted tardiness, not the count of missed SLAs.", "Saved experiment", `${number(evidence.instances.length)} instances / ${unique(evidence.instances.map(r => r.milp_solver)).join(", ")}`) +
    `<div class="kpis">
      ${kpi("Proven optimal", `${row.proven_optimal} / ${row.instances}`, row.proven_optimal === row.instances ? "All incumbents certified in this group" : "Other instances have feasible incumbents only", true)}
      ${kpi("Mean incumbent", `${number(row.mean_milp_objective, 3)} s`, "Best feasible weighted-tardiness objective")}
      ${kpi("Mean lower bound", `${number(row.mean_milp_lower_bound, 3)} s`, "Solver bound on the optimum")}
      ${kpi("Mean solve time", `${number(row.mean_milp_seconds, 2)} s`, "Wall time in the saved benchmark")}
    </div>
    <div class="controls panel">
      ${field("size", "Requests per instance", sizes, state.size)}
      ${field("machines", "Machines", machines, state.machines)}
      ${field("gap", "Gap reference", [["gap_vs_milp", "MILP incumbent"], ["gap_vs_bound", "Solver lower bound"]], state.gap)}
    </div>
    <div class="split balanced">
      ${panel(`Mean excess over ${gapLabel}`, "Absolute difference in weighted seconds. Lower is better.", barChart({ rows: excess, format: v => number(v, 3), title: `Mean excess over ${gapLabel}` }) + `<p class="panel-note">The incumbent is a feasible result. Without an optimality proof, excess over the incumbent is a lower estimate of the true gap; excess over the solver bound is an upper estimate.</p>`)}
      ${panel("Inspect an instance", "Choose one recorded solver run and compare feasible objectives.", `<div class="controls">${field("instance", "Scenario / seed", subset.map(item => [key(item), `${scenarioName(item.scenario)} / ${item.seed}`]), key(sample))}</div>
        <p class="panel-note"><span class="pill ${sample.milp_proven_optimal ? "good" : "bad"}">${sample.milp_proven_optimal ? "Proven optimal" : "Feasible only"}</span> &nbsp; ${esc(sample.milp_solver)} &middot; ${number(sample.milp_seconds, 2)} s &middot; bound ${number(sample.milp_lower_bound, 3)} s</p>
        ${barChart({ rows: [{ label: "MILP incumbent", value: sample.milp_objective, color: "#477d35" }, ...sampleBars], format: v => number(v, 3), title: "Instance weighted-tardiness objectives" })}`)}
    </div>
    <div class="callout"><strong>Interpretation.</strong> The benchmark uses the model-free backlog proxy for its predictive-style baseline. A zero objective means no weighted tardiness on that batch, not that those policies are equivalent for other objectives. Data: ${sourceLink("benchmark")} and ${sourceLink("instances")}.</div>`;
}

function mechanisms() {
  const controls = `<div class="controls">${segments("mechanisms", "Mechanism study", [["forecast", "Forecast accuracy"], ["sensitivity", "Dynamic sensitivity"]], state.mechanisms)}</div>`;
  const heading = hero("04 / Why it works", "Forecast & ablations", "Inspect the forecast separately from scheduling, and isolate the effect of late-work deferral from changes to tier credit.", "Saved experiment", "Chronological splits / disjoint tuning seeds");
  if (state.mechanisms === "sensitivity") {
    const isAging = state.sensitivity === "defer_limit_s";
    const rows = evidence.sensitivity.filter(row => row.parameter === state.sensitivity);
    const label = row => row.value === "inf" ? "No aging limit" : `${number(row.value, 2)}${isAging ? " s" : " floor"}`;
    return heading + controls + `<div class="controls panel">${field("sensitivity", "Parameter", [["defer_limit_s", "Deferral aging threshold"], ["quanta_floor", "Quantum floor"]], state.sensitivity)}</div>
      <div class="split balanced">
        ${panel("SLA misses avoided (pp)", "Static minus variant; positive means fewer misses.", barChart({ rows: rows.map(row => ({ label: label(row), value: -100 * row.mean_sla_rate_delta_vs_edf_drr, color: "#4d803a" })), format: v => number(v, 2), title: "Percentage points of SLA misses avoided" }))}
        ${panel("Weighted tardiness ratio", "Variant divided by static; 1.00 is equal, higher is worse.", barChart({ rows: rows.map(row => ({ label: label(row), value: row.mean_tardiness_ratio_vs_edf_drr, color: "#a95c33" })), format: v => `${number(v, 2)}×`, title: "Weighted tardiness ratio vs. static" }))}
      </div>
      <div class="callout"><strong>${isAging ? "Deferral only." : "Deferral remains enabled."}</strong> ${isAging ? "The aging threshold changes when a request that cannot meet its deadline regains priority. It is not a hard bound on tardiness." : "The floor sweep uses Dynamic EDF+DRR with unlimited deferral, not the quanta-only policy."} ${number(rows[0].instances)} tuning instances per setting. Data: ${sourceLink("sensitivity")}.</div>`;
  }
  const rows = evidence.forecast.filter(row => row.workload === state.forecastWorkload && row.split === state.split);
  const fields = [["mae", "Mean absolute error"], ["rmse", "Root mean squared error"], ["precision", "Spike precision"], ["recall", "Spike recall"], ["f1", "Spike F1"]];
  const title = fields.find(([key]) => key === state.forecastMetric)[1];
  const lower = ["mae", "rmse"].includes(state.forecastMetric);
  const format = lower ? v => number(v, 3) : v => percent(v, 1);
  const workload = key => key === "gentd26" ? "GenTD26" : scenarioName(key);
  return heading + controls + `<div class="controls panel">
      ${field("forecastWorkload", "Workload", unique(evidence.forecast.map(row => row.workload)).map(key => [key, workload(key)]), state.forecastWorkload)}
      ${field("split", "Chronological split", [["test", "Test"], ["validation", "Validation"]], state.split)}
      ${field("forecastMetric", "Forecast metric", fields, state.forecastMetric)}
    </div>
    <div class="split balanced">
      ${panel(title, `${lower ? "Lower" : "Higher"} is better. ${number(rows[0].samples)} tier-window samples.`, barChart({ rows: rows.map((row, i) => ({ label: row.model, value: row[state.forecastMetric], color: ["#697d74", "#997342", "#247a6b", "#775ba7"][i] })), format, title, max: lower ? undefined : 1 }))}
      ${panel("Forecast scorecard", `Spike prevalence: ${percent(rows[0].spike_prevalence, 1)}. A spike exceeds the recent mean by two standard deviations.`, gridTable(["Model", "MAE", "RMSE", "Precision", "Recall", "F1"], rows.map(row => ({ name: esc(row.model), cells: [number(row.mae, 3), number(row.rmse, 3), percent(row.precision, 1), percent(row.recall, 1), percent(row.f1, 1)] })), "Forecast scorecard"))}
    </div>
    <div class="callout"><strong>Forecast accuracy is not scheduling performance.</strong> The scheduler uses ridge forecasts when its demand threshold is crossed; XGBoost is an accuracy comparator, not a dispatch policy. Data: ${sourceLink("forecast")}.</div>`;
}

function live() {
  const { options, busy, error, run } = state.live;
  const numeric = (name, label, min, max) => `<div class="field"><label for="run-${name}">${label}</label><input class="number" id="run-${name}" name="${name}" type="number" min="${min}" max="${max}" step="1" value="${options[name]}" required></div>`;
  const choices = Object.keys(evidence.scenarios).map(key => `<option value="${key}" ${key === options.scenario ? "selected" : ""}>${esc(scenarioName(key))}</option>`).join("");
  const head = hero("05 / Run the Python engine", "Live simulator", "Generate one seeded workload, schedule it with all ten policies and variants, then inspect any two policies on the same replay clock.", "Computed locally", "New run / not a paper average", "live") +
    `<form id="run-form" class="controls panel">
      <div class="field"><label for="run-scenario">Scenario</label><select id="run-scenario" name="scenario">${choices}</select></div>
      ${numeric("count", "Requests", 20, 1000)}${numeric("seed", "Seed", 0, 99999)}${numeric("workers", "Workers", 1, 8)}
      <button class="button primary" id="run-button" type="submit" ${busy ? "disabled" : ""}>${icon("play")}${busy ? "Running..." : "Run simulator"}</button>
    </form>
    ${error ? `<div class="callout error" role="alert">${esc(error)}</div>` : ""}
    <div id="run-status" role="status" ${!busy ? 'class="table-meta"' : 'class="loading"'}>${busy ? '<span class="spinner" aria-hidden="true"></span> Running policies on the same generated requests...' : run ? `Last run: ${scenarioName(run.scenario)} / ${number(run.count)} requests / seed ${run.seed} / ${run.workers} worker(s)` : ""}</div>`;
  if (!run) return head + panel("Start a new run", "The results are generated by the same simulator used for the saved study.", `<p class="panel-note">Try one worker under sustained overload, then try two workers with the same seed. Or switch to Tight deadlines and compare weighted tardiness with SLA misses.</p>`, "dark replay-empty", "Request replay");
  const rows = run.rows;
  const a = rows.find(row => row.policy === state.live.first);
  const b = rows.find(row => row.policy === state.live.second);
  const selectors = rows.map(row => [row.policy, policyName(row.policy)]);
  const watch = `<div class="replay-controls">
      <button type="button" id="play" class="button secondary">${icon("play")} Play</button>
      <label class="field" for="scrub"><span>Replay time <output class="time-label" id="sim-time" for="scrub"></output></span><input id="scrub" type="range" min="0" max="${run.duration}" step="any" value="${state.live.time}"></label>
      ${field("speed", "Replay speed", [[0.5, "0.5×"], [1, "1×"], [2, "2×"], [4, "4×"]], state.live.speed)}
      ${field("replayWindow", "Time window", [[0, "Whole run"], [5, "5 s"], [15, "15 s"]], state.live.window)}
    </div>
    <div id="timeline" class="timeline"></div>
    <div class="track-legend">${Object.entries(tiers).map(([tier, hue]) => `<span>${dot(hue)}${tier}</span>`).join("")}<span>${dot("#ff8777")} Late finish</span><span>${dot("#fff3d7")} Infeasible at arrival (notch)</span></div>
    <div class="replay-counts" id="replay-counts"></div>`;
  return head + `<div class="kpis live-kpis">
      ${kpi("Simulated requests", number(run.count), `${run.workers} worker(s) / seed ${run.seed}`)}
      ${kpi("First policy SLA misses", percent(a.sla_violation_rate), policyName(a.policy))}
      ${kpi("Second policy SLA misses", percent(b.sla_violation_rate), policyName(b.policy), true)}
      ${kpi("Second minus first W. tardiness", `${sign(b.weighted_tardiness - a.weighted_tardiness, seconds)} s`, "Signed difference; lower is better")}
    </div>
    <div class="controls panel replay-layout">${field("first", "First policy", selectors, a.policy)}${field("second", "Second policy", selectors, b.policy)}</div>
    ${panel("Schedule replay", "Bars show real simulated service intervals. Lanes are reconstructed, not worker IDs. Hover a bar for its timings.", watch, "dark", "Shared simulation clock")}
    <div class="split balanced live-scorecards">
      ${panel("Policy ranking", "Results for the current run only.", `<div class="controls">${field("liveMetric", "Metric", ["sla_violation_rate", "weighted_tardiness", "avg_wait", "p95_wait", "ontime_fairness"].map(key => [key, metrics[key].label]), state.live.metric)}</div>` + rankedBars(rows, state.live.metric))}
      ${panel("Tier outcomes", "Compare the two selected policies.", tierTable([a, b]))}
    </div>
    ${panel("Run scorecard", "Backlog counts unfinished requests at the final arrival time, excluding arrivals at that exact time. SLA and waiting metrics use the drained workload.", metricTable(rows, scoreboard, "Live scorecard"))}`;
}

function paperLink(key, label) {
  const url = evidence.papers[key];
  return url ? `<a class="button ${key === "aligned" ? "primary" : "secondary"}" href="${esc(url)}" target="_blank" rel="noopener">${icon("external")}${esc(label)}</a>` : `<p class="table-meta">PDF not present in this checkout.</p>`;
}
function alignment() {
  const head = hero("06 / Version history", "Paper alignment", "The submitted PDF describes the five-policy implementation. Its historical measurements are shown below, separately from the current seven-policy study and live simulator.", "Research provenance", "Submitted snapshot / current revision", "archive") +
    `<div class="stack">
      <div class="grid-two">
        <article class="panel paper-card"><span class="source archive">Older submission</span><h2>Original paper</h2><p>Five policies, a single-seed synthetic example, a finite-horizon GenTD26 sweep and a 20-request MILP sanity check.</p>${paperLink("submitted", "Open original PDF")}</article>
        <article class="panel paper-card"><span class="source">Current implementation</span><h2>Aligned revision</h2><p>Separates Dynamic from Predictive EDF+DRR, includes ATC and ablations, and reports solver bounds and proof status.</p>${paperLink("aligned", "Open aligned PDF")}</article>
      </div>
      <div class="callout archive"><strong>Do not compare the SLA rates across versions as a before/after improvement.</strong> The older trace sweep counts late completions by the cutoff divided by offered requests. The current study scores all requests through completion. Parallel quanta were not enforced in the submitted trace sweep, and its forecast was not enabled there. The legacy paired study trained on evaluation data.</div>`;
  if (!submitted) return head + `<p class="panel-note" role="status">${esc(submittedError || "Loading archived evidence...")}</p></div>`;
  const workers = unique(submitted.trace.map(row => row.workers));
  const rows = submitted.trace.filter(row => row.workers === state.archiveWorkers);
  const { paired } = submitted;
  const pairedStats = [["Mean wait (s)", paired.average_waiting_time_delta, v => number(v, 4)], ["SLA violation rate", paired.sla_violation_rate_delta, v => number(v, 4)]];
  return head + `<div class="controls panel"><div class="field"><span>Archived GenTD26 workers</span>${segments("archiveWorkers", "Archived GenTD26 workers", workers, state.archiveWorkers)}</div><span class="spacer"></span><span class="table-meta">Revision ${esc(submitted.revision.slice(0, 7))}</span></div>
    ${panel(`Archived GenTD26 at ${state.archiveWorkers} worker(s)`, `${number(rows[0].offered)} offered. This is Table III at two workers.`, gridTable(["Policy", "Completed", "Backlog", "Legacy SLA rate", "Jain completion"], rows.map(row => ({ name: policy(row.policy), cells: [number(row.completed), number(row.backlog), percent(row.sla_violation_rate, 3), number(row.completion_fairness, 6)] })), "Submitted GenTD26 table") + `<p class="panel-note"><a href="/api/submitted" download="submitted_paper_evidence.json">Download the archived tables and source provenance</a>.</p>`)}
    <div class="grid-two">
      ${panel("Archived synthetic comparison", "Table II: seed 42, 1,000 requests, one worker.", metricTable(submitted.synthetic, ["sla_violation_rate", "avg_wait", "p95_wait"], "Submitted synthetic table"))}
      ${panel("Archived paired evaluation", "Table IV: predictive minus static. Historical, in-sample result.", gridTable(["Metric", "Mean delta", "95% interval", "Wins"], pairedStats.map(([label, stats, format]) => ({ name: esc(label), cells: [sign(stats.mean, format), stats["95_percent_ci"].map(v => sign(v, format)).join(" to "), `${stats.wins} / ${paired.seed_count}`] })), "Submitted paired table"))}
    </div>
    ${panel("Archived MILP sanity check", "Table V: one 20-request batch. Zero tardiness for every policy does not separate them.", gridTable(["Policy", "Weighted tardiness (s)", "Mean wait (s)"], submitted.milp.map(row => ({ name: policy(row.policy), cells: [number(row.weighted_tardiness, 6), number(row.average_waiting_time, 4)] })), "Submitted MILP table"))}
    </div>`;
}

const renderers = { capacity, synthetic, milp, mechanisms, live, alignment };
const exportsByPage = { capacity: "trace", synthetic: "synthetic", milp: "benchmark" };
function updateExport() {
  const button = $("#export");
  let path = exportsByPage[state.page];
  if (state.page === "mechanisms") path = state.mechanisms === "sensitivity" ? "sensitivity" : "forecast";
  const isLive = state.page === "live" && !!state.live.run;
  button.hidden = !path && !isLive;
  button.href = isLive ? "#live" : path ? `/api/download?source=${path}` : "#";
  button.title = isLive ? "Export the current run metrics" : path ? `Download ${evidence.sources[path]}` : "";
}

function stopPlayback() {
  if (animation !== undefined) cancelAnimationFrame(animation);
  animation = undefined;
  lastTick = undefined;
  const button = $("#play");
  if (button) button.innerHTML = `${icon("play")} Play`;
}
function render(restore) {
  if (!evidence) return;
  stopPlayback();
  timeline?.destroy();
  timeline = undefined;
  $("#crumb").textContent = routeLabels[state.page];
  for (const link of document.querySelectorAll("a[data-view]")) {
    if (link.dataset.view === state.page) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  view.innerHTML = renderers[state.page]();
  updateExport();
  if (state.page === "live" && state.live.run) {
    const { run, first, second } = state.live;
    timeline = mountTimeline($("#timeline"), {
      duration: run.duration, workers: run.workers,
      tracks: [first, second].map(name => ({ label: policyName(name), events: run.timeline.find(row => row.policy === name).events })),
    });
    updateClock();
  }
  if (restore) $(restore, view)?.focus({ preventScroll: true });
}
function updateClock() {
  const { time, run, first, second, window: windowSize } = state.live;
  timeline?.setTime(time, windowSize || run.duration);
  $("#scrub").value = time;
  $("#sim-time").textContent = `${number(time, 2)} / ${number(run.duration, 2)} s`;
  $("#replay-counts").innerHTML = [first, second].map(name => {
    const counts = { queued: 0, active: 0, finished: 0, late: 0 };
    for (const item of run.timeline.find(row => row.policy === name).events) {
      if (item.end <= time) { counts.finished++; counts.late += Number(item.late); }
      else if (item.start <= time) counts.active++;
      else if (item.arrival <= time) counts.queued++;
    }
    return `<div><strong>${esc(policyName(name))}</strong> &nbsp; ${counts.queued} waiting / ${counts.active} active / ${counts.finished} done / ${counts.late} late</div>`;
  }).join("");
}
function play() {
  if (animation !== undefined) { stopPlayback(); return; }
  const { run } = state.live;
  if (state.live.time >= run.duration) state.live.time = 0;
  $("#play").innerHTML = `${icon("pause")} Pause`;
  function tick(now) {
    const step = lastTick === undefined ? 0 : now - lastTick;
    lastTick = now;
    state.live.time = Math.min(run.duration, state.live.time + step * run.duration * state.live.speed / 14000);
    updateClock();
    if (state.live.time < run.duration) animation = requestAnimationFrame(tick);
    else stopPlayback();
  }
  animation = requestAnimationFrame(tick);
}

async function requestJson(path) {
  const response = await fetch(path);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}
async function runSimulation(form) {
  const config = state.live;
  if (config.busy) return;
  config.options = Object.fromEntries(new FormData(form));
  config.busy = true;
  config.error = "";
  render();
  try {
    config.run = await requestJson(`/api/run?${new URLSearchParams(config.options)}`);
    config.time = 0;
  } catch (error) {
    config.error = `Simulation failed: ${error.message}`;
  } finally {
    config.busy = false;
    if (state.page === "live") render("#run-button");
  }
}
async function loadArchive() {
  try { submitted = await requestJson("/api/submitted"); }
  catch (error) { submittedError = `Archive unavailable: ${error.message}. Regenerate it with python -m src.archive_paper_results.`; }
  if (state.page === "alignment") render();
}
function selectRoute() {
  const route = location.hash.slice(1);
  if (route === "view") return;
  state.page = Object.hasOwn(renderers, route) ? route : "capacity";
  render();
  if (state.page === "alignment" && !submitted && !submittedError) loadArchive();
  window.scrollTo(0, 0);
}
function exportLive(event) {
  if (state.page !== "live" || !state.live.run) return;
  event.preventDefault();
  const { run } = state.live;
  const rows = run.rows.map(row => ({ scenario: run.scenario, count: run.count, seed: run.seed, workers: run.workers, ...row }));
  const keys = Object.keys(rows[0]);
  const csvCell = value => typeof value === "number" ? value : `"${String(value).replaceAll('"', '""')}"`;
  const contents = [keys.join(","), ...rows.map(row => keys.map(key => csvCell(row[key])).join(","))].join("\n");
  const url = URL.createObjectURL(new Blob([contents], { type: "text/csv" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `queuelab-${run.scenario}-seed${run.seed}-w${run.workers}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

view.addEventListener("change", event => {
  const { id, value, checked } = event.target;
  if (!id || id === "scrub") return;
  if (["traceAblations", "synthAblations"].includes(id)) state[id] = checked;
  else if (["size", "machines"].includes(id)) state[id] = Number(value);
  else if (id === "liveMetric") state.live.metric = value;
  else if (["first", "second"].includes(id)) state.live[id] = value;
  else if (id === "speed") { state.live.speed = Number(value); return; }
  else if (id === "replayWindow") { state.live.window = Number(value); updateClock(); return; }
  else if (Object.hasOwn(state, id)) state[id] = value;
  else return;
  render(`#${id}`);
});
view.addEventListener("click", event => {
  const segment = event.target.closest("[data-segment]");
  const series = event.target.closest("[data-series]");
  const point = event.target.closest("[data-workers]");
  if (segment) {
    const { segment: key, value } = segment.dataset;
    state[key] = key === "mechanisms" ? value : Number(value);
    render(`[data-segment="${key}"][data-value="${value}"]`);
  } else if (series) {
    const name = series.dataset.series;
    if (state.traceHidden.has(name)) state.traceHidden.delete(name);
    else state.traceHidden.add(name);
    render(`[data-series="${CSS.escape(name)}"]`);
  } else if (point) {
    state.worker = Number(point.dataset.workers);
    render(`[data-segment="worker"][data-value="${state.worker}"]`);
  } else if (event.target.closest("#play")) play();
});
view.addEventListener("keydown", event => {
  if (!event.target.matches("[data-workers]") || !["Enter", " "].includes(event.key)) return;
  event.preventDefault();
  state.worker = Number(event.target.dataset.workers);
  render(`[data-segment="worker"][data-value="${state.worker}"]`);
});
view.addEventListener("input", event => {
  if (event.target.id !== "scrub") return;
  stopPlayback();
  state.live.time = Number(event.target.value);
  updateClock();
});
view.addEventListener("submit", event => {
  if (event.target.id !== "run-form") return;
  event.preventDefault();
  runSimulation(event.target);
});
$("#export").addEventListener("click", exportLive);
const present = $("#present");
function setPresentation(enabled) {
  document.body.classList.toggle("presenting", enabled);
  present.setAttribute("aria-pressed", String(enabled));
  $("span", present).textContent = enabled ? "Exit presentation" : "Presentation";
}
present.addEventListener("click", () => setPresentation(!document.body.classList.contains("presenting")));
document.addEventListener("keydown", event => { if (event.key === "Escape") setPresentation(false); });
window.addEventListener("hashchange", selectRoute);

try {
  evidence = await requestJson("/api/evidence");
  selectRoute();
  document.body.dataset.ready = "true";
  $("#connection").textContent = "Evidence loaded";
} catch (error) {
  $("#connection").textContent = "Evidence unavailable";
  view.innerHTML = `<div class="loading"><div class="callout error" role="alert"><strong>Dashboard could not load.</strong> ${esc(error.message)} Use <code>python -m src.dashboard</code> from the repository root and verify the saved results are present.</div></div>`;
} finally {
  view.setAttribute("aria-busy", "false");
}
