"use strict";

const byId = (id) => document.getElementById(id);
const workerCounts = [1, 2, 4, 8, 16, 32];
const policyLabels = new Map([
  ["FIFO", ["FIFO", "fifo"]],
  ["EDF", ["EDF", "edf"]],
  ["DRR", ["DRR", "drr"]],
  ["EDF+DRR", ["Static EDF+DRR", "static"]],
  ["Predictive EDF+DRR", ["Predictive EDF+DRR", "predictive"]],
  ["MILP (ground truth)", ["MILP (ground truth)", "milp"]],
]);
const scenarioLabels = new Map([
  ["table-ii", "Table II workload"],
  ["normal", "Normal traffic"],
  ["overload", "Sustained overload"],
  ["vip_spike", "VIP spike"],
  ["free_spike", "Free-tier spike"],
  ["mixed_burst", "Mixed-tier burst"],
  ["tight_deadlines", "Tight deadlines"],
  ["relaxed_deadlines", "Relaxed deadlines"],
]);
const formatters = new Map();
const htmlEntities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => htmlEntities[char]);

function number(value, digits = 0) {
  if (!Number.isFinite(value)) return "N/A";
  if (!formatters.has(digits)) {
    formatters.set(digits, new Intl.NumberFormat("en-US", {
      minimumFractionDigits: digits, maximumFractionDigits: digits,
    }));
  }
  return formatters.get(digits).format(value);
}

const percent = (rate, digits) => Number.isFinite(rate) ? `${number(rate * 100, digits)}%` : "N/A";
const workerLabel = (count) => `${number(count)} ${count === 1 ? "worker" : "workers"}`;
const signed = (value) => `${value < 0 ? "&minus;" : value > 0 ? "+" : ""}${number(Math.abs(value), 4)}`;

function policyName(policy) {
  const [label, style] = policyLabels.get(policy) ?? [policy, "other"];
  return `<span class="policy-name"><i class="policy-dot series-${style}" aria-hidden="true"></i>${escapeHtml(label)}</span>`;
}

const policyColumn = ["Policy", (row) => policyName(row.policy)];
const numeric = (label, key, digits = 0) => [label, (row) => number(row[key], digits)];
const meanWait = numeric("Mean wait (s)", "avg_wait", 4);
const jain = numeric("Jain index", "completion_fairness", 6);

function slaColumn(digits, emphasize = () => false) {
  return ["SLA violations", (row) => {
    const value = percent(row.sla_violation_rate, digits);
    return emphasize(row) ? `<strong class="table-accent">${value}</strong>` : value;
  }];
}

function table(caption, columns, rows) {
  if (!Array.isArray(rows) || !rows.length) throw new Error("The server did not return any result rows.");
  const label = escapeHtml(caption);
  const headings = columns.map(([heading]) => `<th scope="col">${escapeHtml(heading)}</th>`).join("");
  const body = rows.map((row) => `<tr>${columns.map(([, cell], index) => index === 0
    ? `<th scope="row">${cell(row)}</th>` : `<td>${cell(row)}</td>`).join("")}</tr>`).join("");
  return `<div class="table-scroll" role="region" aria-label="${label}" tabindex="0">
    <table><caption class="visually-hidden">${label}</caption>
      <thead><tr>${headings}</tr></thead><tbody>${body}</tbody>
    </table></div>`;
}

function syntheticTable(rows, archived) {
  const sla = archived ? slaColumn(1, (row) => row.policy === "EDF") : slaColumn(3);
  return table(archived ? "Table II: archived synthetic results" : "New synthetic results", [
    policyColumn, sla, meanWait, numeric("P95 wait (s)", "p95_wait", 4), jain,
  ], rows);
}

function traceTables(rows, workers, archived) {
  const source = archived ? "Archived" : "New";
  const comparison = table(`${source} GenTD26 policy results at ${workerLabel(workers)}`, [
    policyColumn, numeric("Completed", "completed"), numeric("Backlog", "backlog"),
    slaColumn(3, (row) => archived && workers === 2 &&
      (row.policy === "EDF+DRR" || row.policy === "Predictive EDF+DRR")), jain, meanWait,
  ], rows);
  const tiers = table(`${source} tier backlog at ${workerLabel(workers)}`, [
    policyColumn, numeric("VIP", "VIP_backlog"), numeric("Premium", "Premium_backlog"), numeric("Free", "Free_backlog"),
  ], rows);
  return `<div class="trace-tables">
    <div><h4>Policy results</h4>${comparison}</div>
    <div><h4>Backlog by tier</h4>${tiers}</div>
  </div>`;
}

function pairedIntervals(paired) {
  const metrics = [
    ["Mean waiting time", " s", paired.average_waiting_time_delta],
    ["SLA violation rate (fraction)", "", paired.sla_violation_rate_delta],
  ];
  return `<div class="paired-plots">${metrics.map(([label, unit, result]) => {
    const [low, high] = result["95_percent_ci"];
    const { mean, wins } = result;
    if (![low, high, mean].every(Number.isFinite)) throw new Error("The server returned an invalid confidence interval.");
    const bound = 1.1 * Math.max(Math.abs(low), Math.abs(high), Math.abs(mean)) || 0.0001;
    const position = (value) => (50 + 50 * value / bound).toFixed(3);
    const includesZero = low <= 0 && high >= 0;
    const reading = includesZero
      ? `Includes zero; no statistically significant ${unit ? "wait" : "SLA"} change.`
      : `Excludes zero; Predictive had ${high < 0 ? "lower" : "higher"} ${unit ? "waiting time" : "SLA violations"}.`;
    return `<div class="interval-card">
      <h4>${label}</h4>
      <p class="interval-values"><strong>${signed(mean)}${unit}</strong><span>${number(wins)}/${number(paired.seed_count)} wins</span></p>
      <div class="interval-track" aria-hidden="true">
        <i class="interval-zero"></i>
        <i class="interval-line" style="left:${position(low)}%; width:${position(high) - position(low)}%"></i>
        <i class="interval-mean" style="left:${position(mean)}%"></i>
      </div>
      <div class="interval-scale" aria-hidden="true"><span>${signed(-bound)}</span><span>0</span><span>${signed(bound)}</span></div>
      <p class="interval-bounds">95% CI [${signed(low)}, ${signed(high)}]</p>
      <p class="interval-reading">${reading}</p>
    </div>`;
  }).join("")}</div>`;
}

function milpTable(rows, archived) {
  const columns = [
    policyColumn, numeric("Weighted tardiness", "weighted_tardiness", 6),
    archived ? numeric("Mean wait (s)", "average_waiting_time", 4) : meanWait,
    archived ? numeric("Jain index", "fairness_index", 6) : jain,
  ];
  columns.push(["Gap (%)", (row) => number(row.objective_gap_percent, 3)]);
  return table(archived ? "Table V: archived MILP reference" : "New MILP results", columns, rows);
}

const plotMetrics = {
  sla_violation_rate: { label: "SLA violation rate", ticks: [0, 0.2, 0.4, 0.6, 0.8, 1], format: (value) => percent(value, 0) },
  avg_wait: { label: "Mean waiting time in seconds", ticks: [0, 2000, 4000, 6000, 8000, 10000], format: number },
  completion_fairness: { label: "Jain completion index (zoomed scale)", ticks: [0.99975, 0.9998, 0.99985, 0.9999, 0.99995, 1], format: (value) => number(value, 5) },
  backlog: { label: "Unfinished requests at cutoff", ticks: [0, 200, 400, 600, 800], format: number },
};
const traceWorkerPicker = byId("trace-workers");
const traceMetricPicker = byId("trace-metric");
const capacityPlot = byId("capacity-plot");
const selectedWorkers = () => Number(traceWorkerPicker.querySelector("input:checked").value);
let evidence;

function renderCapacityPlot() {
  if (!evidence) return;
  const metric = traceMetricPicker.value;
  const { label, ticks, format } = plotMetrics[metric];
  const workers = selectedWorkers();
  const width = capacityPlot.clientWidth;
  if (!width) return;
  const height = capacityPlot.clientHeight;
  const left = 57, right = width - 16, top = 15, bottom = height - 31;
  const min = ticks[0], max = ticks[ticks.length - 1];
  const step = (right - left) / (workerCounts.length - 1);
  const x = (index) => left + step * index;
  const y = (value) => bottom - (value - min) / (max - min) * (bottom - top);
  const selectedX = x(workerCounts.indexOf(workers));
  const band = Math.min(step * 0.34, 20);
  const bandLeft = Math.max(left, selectedX - band);
  const bandRight = Math.min(right, selectedX + band);
  const grid = ticks.map((value) => `<line class="plot-grid" x1="${left}" x2="${right}" y1="${y(value)}" y2="${y(value)}"/>
    <text x="${left - 8}" y="${y(value) + 4}" text-anchor="end">${format(value)}</text>`).join("");
  const workerTicks = workerCounts.map((count, index) => `<text class="${count === workers ? "tick-selected" : ""}"
    x="${x(index)}" y="${bottom + 21}" text-anchor="middle">${count}</text>`).join("");
  const series = evidence.policies.filter((policy) => policyLabels.has(policy)).map((policy) => {
    const style = policyLabels.get(policy)[1];
    const points = workerCounts.flatMap((count, index) => {
      const row = evidence.trace.find((item) => item.workers === count && item.policy === policy);
      return Number.isFinite(row?.[metric]) ? [[x(index), y(row[metric])]] : [];
    });
    const markers = points.map(([px, py]) => {
      if (style === "edf") return `<rect class="plot-mark" x="${px - 3.25}" y="${py - 3.25}" width="6.5" height="6.5"/>`;
      if (style === "drr") return `<path class="plot-mark" d="M${px} ${py - 4}l4 8h-8z"/>`;
      if (style === "predictive") return `<path class="plot-mark" d="M${px} ${py - 3.4}l3.4 3.4 -3.4 3.4 -3.4 -3.4z"/>`;
      return `<circle class="plot-mark" cx="${px}" cy="${py}" r="${style === "static" ? 5 : 3.5}"/>`;
    }).join("");
    return `<g class="series-${style}"><polyline class="plot-series" points="${points.map((point) => point.join(",")).join(" ")}"/>${markers}</g>`;
  }).join("");
  capacityPlot.innerHTML = `<svg role="img" aria-label="${label} by worker count in the finalized PDF. ${workerLabel(workers)} selected. Exact values are in the table below."
    viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
    <rect class="plot-selection" x="${bandLeft}" y="${top}" width="${bandRight - bandLeft}" height="${bottom - top}"/>
    ${grid}<path class="plot-axes" d="M${left} ${top}V${bottom}H${right}" fill="none"/>${workerTicks}${series}
  </svg>`;
  byId("plot-scale-note").textContent = metric === "completion_fairness"
    ? " The Jain axis is zoomed to 0.99975 through 1.00000." : "";
}

function renderTraceArchive() {
  const workers = selectedWorkers();
  const label = `${workers === 2 ? "Table III" : "Selected archived capacity"} \u00b7 ${workerLabel(workers)}`;
  byId("trace-table-title").textContent = label;
  byId("trace-selection").textContent = `${workerLabel(workers)} selected.`;
  byId("trace-archive").innerHTML = traceTables(evidence.trace.filter((row) => row.workers === workers), workers, true);
}

function resultPanel(title, summary, content) {
  return `<header class="panel-heading panel-heading-inline"><h3>${escapeHtml(title)}</h3>
    <span class="tag run-tag">Paper method / new run</span></header>
    <p class="result-summary">${escapeHtml(summary)}</p>${content}`;
}

async function getJson(url) {
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  const data = await response.json().catch(() => null);
  if (typeof data?.error === "string") throw new Error(data.error);
  if (!response.ok) throw new Error(`Request failed (HTTP ${response.status}).`);
  if (!data) throw new Error("The server did not return JSON evidence.");
  return data;
}

function bindRun(study, render, parameters = () => ({}), fieldsets = []) {
  const form = byId(`${study}-form`);
  const button = form.querySelector("button[type=submit]");
  const status = byId(`${study}-status`);
  const output = byId(`${study}-result`);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (button.disabled || button.hasAttribute("aria-disabled")) return;
    const query = new URLSearchParams({ study, ...parameters(new FormData(form)) });
    button.setAttribute("aria-disabled", "true");
    fieldsets.forEach((fieldset) => { fieldset.disabled = true; });
    output.hidden = true;
    status.classList.remove("error");
    status.textContent = "Running experiment\u2026";
    try {
      const data = await getJson(`/api/paper-run?${query}`);
      if (data.study !== study) throw new Error("The server returned results for a different experiment.");
      output.innerHTML = render(data);
      output.hidden = false;
      status.textContent = "New results are shown below.";
    } catch (error) {
      status.classList.add("error");
      status.textContent = `Could not complete the run. ${error.message}`;
    } finally {
      button.removeAttribute("aria-disabled");
      fieldsets.forEach((fieldset) => { fieldset.disabled = false; });
    }
  });
}

const scenarioPicker = byId("scenario");
const syntheticInputs = byId("synthetic-inputs");
const traceInputs = byId("trace-inputs");
const forecastParam = (form) => form.has("forecast") ? "1" : "0";
const forecastLabel = (data) => data.forecast ? "trained ridge forecast on" : "trained ridge forecast off";

bindRun("synthetic", (data) => {
  const scenario = scenarioLabels.get(data.scenario) ?? data.scenario;
  const rate = Number.isFinite(data.arrival_rate) ? ` \u00b7 ${number(data.arrival_rate)} req/s` : "";
  return resultPanel(`Synthetic: ${scenario}`, `${number(data.count)} requests \u00b7 seed ${number(data.seed)}${rate} \u00b7 ${workerLabel(data.workers)} \u00b7 ${forecastLabel(data)}`,
    syntheticTable(data.rows, false));
}, (form) => ({ scenario: form.get("scenario"), forecast: forecastParam(form) }), [syntheticInputs]);

bindRun("trace", (data) => {
  const offered = data.offered ?? data.count ?? data.rows?.[0]?.offered;
  const forecast = data.forecast ? `ridge forecast active from ${number(data.forecast_activates_s)} s (after the training prefix)` : forecastLabel(data);
  return resultPanel(`GenTD26: ${workerLabel(data.workers)}`, `${number(offered)} offered \u00b7 ${number(data.horizon_s)} s cutoff \u00b7 ${forecast}`,
    traceTables(data.rows, data.workers, false));
}, (form) => ({ workers: selectedWorkers(), forecast: forecastParam(form) }), [traceInputs, traceWorkerPicker]);

bindRun("paired", (data) => resultPanel("Paired deltas: Predictive minus Static EDF+DRR",
  `${number(data.paired.seed_count)} seeds \u00b7 ${number(data.count)} generated requests per seed \u00b7 ${number(data.arrival_rate)} req/s nominal mean \u00b7 ${number(data.horizon_s)} s cutoff \u00b7 ${workerLabel(data.workers)}`,
  pairedIntervals(data.paired)));

bindRun("milp", (data) => resultPanel("Single-server MILP reference",
  `${number(data.count)} requests \u00b7 seed ${number(data.seed)} \u00b7 ${workerLabel(data.workers)}. ${data.proven_optimal ? "Solver proved optimality." : "Solver did not prove optimality."}`,
  milpTable(data.rows, false)));

bindRun("forecast", (data) => resultPanel("Ridge forecast evaluation",
  `GenTD26 \u00b7 ${number(data.window_seconds)} s windows \u00b7 chronological splits`, table("New chronological ridge forecast metrics", [
    ["Split", (row) => escapeHtml(row.split.charAt(0).toUpperCase() + row.split.slice(1))],
    numeric("Samples", "samples"), numeric("MAE", "mae", 4), numeric("RMSE", "rmse", 4),
    numeric("Precision", "precision", 4), numeric("Recall", "recall", 4), numeric("F1", "f1", 4),
  ], data.rows)));

traceWorkerPicker.addEventListener("change", () => {
  byId("trace-result").hidden = true;
  byId("trace-status").textContent = "";
  renderCapacityPlot();
  renderTraceArchive();
});
traceMetricPicker.addEventListener("change", renderCapacityPlot);
if (typeof ResizeObserver === "function") {
  new ResizeObserver(renderCapacityPlot).observe(capacityPlot);
} else {
  window.addEventListener("resize", renderCapacityPlot);
}

scenarioPicker.addEventListener("change", () => {
  byId("scenario-note").textContent = scenarioPicker.value === "table-ii"
    ? "1,000 requests, seed 42, 5 req/s, one worker."
    : evidence.scenarios[scenarioPicker.value];
});

async function loadEvidence() {
  const message = byId("archive-message");
  const status = byId("archive-status");
  const retry = byId("archive-retry");
  retry.hidden = true;
  status.classList.remove("error");
  status.textContent = "Loading finalized paper evidence\u2026";
  try {
    const data = await getJson("/api/paper-evidence");
    const snapshot = data.trace.find((row) => row.workers === 2 && row.policy === "EDF+DRR");
    if (!snapshot) throw new Error("The archive is missing the two-worker result.");
    byId("snapshot-rate").textContent = percent(snapshot.sla_violation_rate, 3);
    byId("synthetic-archive").innerHTML = syntheticTable(data.synthetic, true);
    byId("paired-archive").innerHTML = pairedIntervals(data.paired);
    byId("milp-archive").innerHTML = milpTable(data.milp, true);
    byId("plot-legend").innerHTML = data.policies.filter((policy) => policyLabels.has(policy))
      .map((policy) => `<li>${policyName(policy)}</li>`).join("");
    for (const [key, label] of scenarioLabels) {
      if (key !== "table-ii" && Object.hasOwn(data.scenarios, key)) scenarioPicker.add(new Option(label, key));
    }
    evidence = data;
    renderTraceArchive();
    renderCapacityPlot();
    for (const field of [traceWorkerPicker, traceMetricPicker, traceInputs, syntheticInputs,
      byId("synthetic-form").querySelector("button"), byId("trace-form").querySelector("button")]) {
      field.disabled = false;
    }
    status.textContent = "Finalized paper evidence loaded.";
    message.classList.add("visually-hidden");
  } catch (error) {
    status.classList.add("error");
    status.textContent = `Could not load the finalized paper evidence. ${error.message}`;
    retry.hidden = false;
  }
}

byId("archive-retry").addEventListener("click", loadEvidence);
loadEvidence();
