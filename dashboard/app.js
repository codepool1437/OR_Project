import { barChart, intervalChart, lineChart, mountTimeline } from "/charts.js";

const $ = (selector, root = document) => root.querySelector(selector);
const view = $("#view");
const reference = "EDF+DRR";
const predictive = "Predictive EDF+DRR";
const optimum = "MILP (ground truth)";
const tiers = { VIP: "#f5b567", Premium: "#598df5", Free: "#109c82" };

const routeLabels = {
  capacity: "Capacity sweep", synthetic: "Synthetic study", milp: "MILP benchmark",
  forecast: "Traffic forecasting", live: "Live simulator",
};
const palette = {
  FIFO: ["#697d74", "#9aada4"], EDF: ["#2670ab", "#91bfff"], DRR: ["#997342", "#d3ab76"],
  [reference]: ["#247a6b", "#60cdb9"], [predictive]: ["#518331", "#ddf28b"],
  [optimum]: ["#775ba7", "#c4a8ec"],
};

const esc = value => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const icon = name => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const number = (value, digits = 0) => Number.isFinite(value) ? value.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: digits }) : "N/A";
const seconds = value => number(value, Math.abs(value) < 10 ? 2 : Math.abs(value) < 1000 ? 1 : 0);
const percent = (value, digits = 3) => Number.isFinite(value) ? `${number(100 * value, digits)}%` : "N/A";
const sign = (value, format) => `${value > 0 ? "+" : value < 0 ? "\u2212" : ""}${format(Math.abs(value))}`;
const scenarioName = key => ({ "table-ii": "Table II workload", normal: "Normal traffic", overload: "Sustained overload", free_spike: "Free-tier spike", mixed_burst: "Mixed-tier burst" })[key]
  ?? key.replace(/_/g, " ").replace(/^vip/, "VIP").replace(/^./, char => char.toUpperCase());
const policyName = name => name === reference ? "Static EDF+DRR" : name === optimum ? "MILP" : name;
const workerName = workers => `${workers} worker${workers === 1 ? "" : "s"}`;
const color = (name, dark = false) => (palette[name] ?? ["#637d73", "#b7c7bf"])[dark ? 1 : 0];
const dot = hue => `<i class="dot" style="--dot:${hue}" aria-hidden="true"></i>`;
const policy = name => `<span class="policy" title="${esc(name)}">${dot(color(name))}${esc(policyName(name))}</span>`;
const unique = items => [...new Set(items)];

const metrics = {
  sla_violation_rate: { label: "SLA violation rate", short: "SLA misses", format: percent, max: 1 },
  avg_wait: { label: "Mean waiting time (s)", short: "Mean wait (s)", format: v => number(v, 4), axis: seconds },
  p95_wait: { label: "P95 waiting time (s)", short: "P95 wait (s)", format: v => number(v, 4), axis: seconds },
  weighted_tardiness: { label: "Weighted tardiness (s)", short: "W. tardiness (s)", format: seconds },
  completion_fairness: { label: "Completion fairness (Jain)", short: "Completion fairness", format: v => number(v, 6), max: 1, higher: true },
  backlog: { label: "Unfinished at cutoff", short: "Cutoff backlog", format: v => number(v) },
  completed: { label: "Completed requests", short: "Completed", format: v => number(v), higher: true },
};
const traceFields = ["sla_violation_rate", "avg_wait", "completion_fairness", "backlog"];
const syntheticFields = ["sla_violation_rate", "avg_wait", "p95_wait", "completion_fairness"];
const forecastFields = [["mae", "MAE"], ["rmse", "RMSE"], ["precision", "Spike precision"], ["recall", "Spike recall"], ["f1", "Spike F1"]];
const experiment = () => ({ run: null, busy: false, error: "" });
const state = {
  page: "capacity", worker: 2, traceMetric: "sla_violation_rate", traceHidden: new Set(),
  synthMetric: "sla_violation_rate", milpMetric: "avg_wait", milp: experiment(), forecast: experiment(), forecastMetric: "mae",
  live: { ...experiment(), options: { scenario: "table-ii", forecast: "0" }, metric: "sla_violation_rate", first: reference, second: predictive, speed: 1, window: 0, time: 0 },
};
let evidence;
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
function hero(eyebrow, title, description, source, detail, variant = "") {
  return `<section class="hero"><div><div class="eyebrow">${esc(eyebrow)}</div><h1>${esc(title)}</h1><p>${esc(description)}</p></div>
    <div class="hero-side"><span class="source ${variant}">${esc(source)}</span><span class="table-meta">${esc(detail)}</span></div></section>`;
}
function kpi(label, value, detail, accent = false) {
  return `<div class="kpi ${accent ? "feature" : ""}"><span class="kpi-label">${esc(label)}</span><strong>${esc(value)}</strong><small>${esc(detail)}</small></div>`;
}
function panel(title, subtitle, content, className = "", kicker = "") {
  return `<section class="panel ${className}"><div class="panel-title"><div>${kicker ? `<div class="eyebrow">${esc(kicker)}</div>` : ""}<h2>${esc(title)}</h2>${subtitle ? `<p>${esc(subtitle)}</p>` : ""}</div></div>${content}</section>`;
}
const paperLink = `<a href="/paper/submitted.pdf" target="_blank" rel="noopener">Finalized paper (PDF)</a>`;
const metricOptions = fields => fields.map(key => [key, metrics[key].label]);
function gridTable(head, rows, label) {
  return `<div class="scroller" tabindex="0" role="region" aria-label="${esc(label)}"><table aria-label="${esc(label)}"><thead><tr>${head.map(header => `<th scope="col">${esc(header)}</th>`).join("")}</tr></thead><tbody>${rows.map(row => `<tr${row.highlight ? ' class="highlight"' : ""}><th scope="row">${row.name}</th>${row.cells.map(cell => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}
function metricTable(rows, fields, label, formats = {}) {
  const best = fields.map(key => (metrics[key].higher ? Math.max : Math.min)(...rows.map(row => row[key])));
  return gridTable(["Policy", ...fields.map(key => metrics[key].short)], rows.map(row => ({
    name: policy(row.policy), highlight: row.policy === predictive,
    cells: fields.map((key, i) => {
      const value = (formats[key] ?? metrics[key].format)(row[key]);
      return row[key] === best[i] ? `<strong class="best">${value}</strong>` : value;
    }),
  })), label);
}
function tierTable(rows, backlog = false) {
  return gridTable(["Policy", ...Object.keys(tiers)], rows.map(row => ({
    name: policy(row.policy), highlight: row.policy === predictive,
    cells: Object.keys(tiers).map(tier => backlog ? number(row[`${tier}_backlog`]) : percent(row.per_tier_sla_violation_rate[tier])),
  })), backlog ? "Backlog by tier" : "SLA violation rate by tier");
}
function rankedBars(rows, metric, format) {
  const meta = metrics[metric];
  return barChart({
    rows: [...rows].sort((a, b) => (a[metric] - b[metric]) * (meta.higher ? -1 : 1))
      .map(row => ({ label: policyName(row.policy), color: color(row.policy), value: row[metric] })),
    title: meta.label, format: format ?? meta.format, max: meta.max,
  });
}
function pairPanel(paired) {
  // Use separate scales: waiting deltas are in seconds and SLA deltas are fractions.
  const stats = [
    ["Mean wait (s)", paired.average_waiting_time_delta], ["SLA rate (fraction)", paired.sla_violation_rate_delta],
  ];
  const format = value => sign(value, v => number(v, 4));
  return panel("Predictive vs. Static", `${paired.seed_count} paired seeds, 20 requests/s, 20 s cutoff. Negative favors Predictive.`, stats.map(([label, { mean, wins, "95_percent_ci": [low, high] }]) => `
    <div class="paired-interval"><h3>${label}</h3>${intervalChart({
      title: `${label} paired difference`, format,
      rows: [{ label: `${wins}/${paired.seed_count} wins`, color: color(predictive), value: mean, low, high }],
    })}</div>`).join("") + `<p class="panel-note">The 95% interval excludes zero for waiting time, but not for SLA violations. The archived forecaster was fit on the evaluation batches.</p>`, "", "Table IV / Finalized paper");
}

function capacity() {
  const all = evidence.trace;
  const workers = unique(all.map(row => row.workers)).sort((a, b) => a - b);
  const rows = all.filter(row => row.workers === state.worker);
  const workerLabel = workerName(state.worker);
  const chosen = rows.find(row => row.policy === predictive);
  const baseline = rows.find(row => row.policy === reference);
  const best = Math.min(...rows.map(row => row.backlog));
  const leaders = rows.filter(row => row.backlog === best);
  const metric = metrics[state.traceMetric];
  const panels = evidence.policies;
  const series = panels.filter(name => !state.traceHidden.has(name)).map(name => ({
    label: policyName(name), color: color(name, true), dashed: name === predictive,
    points: all.filter(row => row.policy === name).map(row => ({ x: row.workers, value: row[state.traceMetric] })),
  }));
  const legend = `<ul class="legend" aria-label="Toggle plot series">${panels.map(name => `<li><button type="button" data-series="${esc(name)}" aria-pressed="${!state.traceHidden.has(name)}">${dot(color(name, true))}${esc(policyName(name))}</button></li>`).join("")}</ul>`;
  const lowest = Math.min(...all.map(row => row[state.traceMetric]));
  const min = metric.higher ? Math.max(0, lowest - Math.max(.00001, (1 - lowest) * .1)) : 0;
  const chart = series.length ? lineChart({ series, xValues: workers, selected: state.worker, format: metric.format, tickFormat: metric.axis, title: `${metric.label} across GenTD26 worker counts`, min, max: metric.max }) : `<p class="panel-note">Select a legend entry to show its series.</p>`;
  return hero("01 / GenTD26 trace replay", "Capacity sweep", "Explore the five policies in the finalized paper across six worker capacities. Select a metric or worker count to inspect the experiment.", "Finalized PDF", "Figure 1 / Table III") +
    `<div class="kpis">
      ${kpi("Offered requests", number(chosen.offered), `Arrivals before ${number(chosen.horizon_s)} s`)}
      ${kpi("Predictive SLA misses", percent(chosen.sla_violation_rate), chosen.sla_violation_rate === baseline.sla_violation_rate ? "Tied with Static EDF+DRR" : `${percent(baseline.sla_violation_rate)} for Static EDF+DRR`, true)}
      ${kpi("Lowest cutoff backlog", number(best), leaders.length > 1 ? `${leaders.length} policies tied` : policyName(leaders[0].policy))}
      ${kpi("Predictive completion fairness", number(chosen.completion_fairness, 6), "Jain index across VIP, Premium and Free")}
    </div>
    <div class="controls panel">
      <div class="field"><span>Workers</span>${segments("worker", "Workers", workers, state.worker)}</div>
      ${field("traceMetric", "Metric", metricOptions(traceFields), state.traceMetric)}
    </div>
    <div class="split">
      ${panel(metric.label, `${metric.higher ? "Vertical scale zoomed for fairness. " : ""}Click a data point to select its worker count.`, `<div class="plot-slot">${chart}</div>${legend}`, "dark", "Across capacity")}
      ${panel(`At ${workerLabel}`, `Ranked by ${metric.short.toLowerCase()}.`, rankedBars(rows, state.traceMetric), "", "Selected capacity")}
    </div>
    <div class="stack">
      <div class="callout"><strong>How to read the sweep.</strong> The SLA rate is late completions by the cutoff divided by offered requests. Tiers and deadlines are modeled. The published replay did not enable the ridge forecast or enforce parallel DRR credits, so the tie does not establish that forecasting has no effect. ${paperLink}.</div>
      <div class="split">
        ${panel("Capacity scorecard", "Published measures at the selected capacity.", metricTable(rows, ["completed", "backlog", "sla_violation_rate", "completion_fairness"], "GenTD26 capacity scorecard"))}
        ${panel("Backlog by tier", "Offered requests still unfinished at the cutoff.", tierTable(rows, true))}
      </div>
    </div>`;
}

function synthetic() {
  const rows = evidence.synthetic;
  const meta = metrics[state.synthMetric];
  const formats = { sla_violation_rate: v => percent(v, 1) };
  const fifo = rows.find(row => row.policy === "FIFO");
  const edf = rows.find(row => row.policy === "EDF");
  const pred = rows.find(row => row.policy === predictive);
  return hero("02 / Controlled workloads", "Synthetic study", "Compare the published single-seed batch and the separate 30-seed evaluation of Predictive versus Static EDF+DRR.", "Finalized PDF", "Tables II & IV") +
    `<div class="kpis">
      ${kpi("Table II workload", "1,000 requests", "Seed 42 / 5 requests/s / 1 worker")}
      ${kpi("EDF SLA misses", percent(edf.sla_violation_rate, 1), `${percent(fifo.sla_violation_rate, 1)} for FIFO`, true)}
      ${kpi("Predictive SLA misses", percent(pred.sla_violation_rate, 1), "Predictive used the archived backlog-only rule")}
      ${kpi("FIFO P95 wait", `${number(fifo.p95_wait, 2)} s`, "Shortest P95 wait in this batch")}
    </div>
    <div class="controls panel">${field("synthMetric", "Metric", metricOptions(syntheticFields), state.synthMetric)}</div>
    <div class="split balanced">
      ${panel(meta.label, "Single-seed results. The SLA ranking does not imply a lower P95 wait.", rankedBars(rows, state.synthMetric, formats[state.synthMetric]), "", "Table II / Finalized paper")}
      ${pairPanel(evidence.paired)}
    </div>
    ${panel("Synthetic scorecard", "All policies complete every request in the published batch, giving a Jain index of 1.000000.", metricTable(rows, syntheticFields, "Synthetic scorecard", formats))}`;
}

function runControl(study, label) {
  const { busy, error, run } = state[study];
  return `<form class="controls" data-run="${study}"><button id="run-${study}" type="submit" class="button primary" ${busy ? "disabled" : ""}>${icon("play")}${busy ? "Running..." : label}</button></form>
    <p class="table-meta run-status" role="status">${busy ? "Running the paper-method experiment..." : run && !error ? "New run complete." : ""}</p>
    ${error ? `<p class="callout error" role="alert">${esc(error)}</p>` : ""}`;
}

function benchmark() {
  const rows = evidence.milp.map(row => ({ ...row, avg_wait: row.average_waiting_time, completion_fairness: row.fairness_index }));
  const referenceRow = rows.find(row => row.policy === optimum);
  const formats = { weighted_tardiness: v => number(v, 6) };
  const fields = ["weighted_tardiness", "avg_wait", "completion_fairness"];
  const result = state.milp.run;
  return hero("03 / Offline reference", "MILP benchmark", "The paper compares the five online policies with a single-server optimizer on one 20-request batch. The objective is penalty-weighted tardiness, not waiting time.", "Finalized PDF", "Table V / Seed 42") +
    `<div class="kpis">
      ${kpi("Batch size", "20 requests", "Single server / 5 requests/s")}
      ${kpi("MILP weighted tardiness", `${number(referenceRow.weighted_tardiness, 6)} s`, "All five online policies also reach zero", true)}
      ${kpi("MILP mean wait", `${number(referenceRow.avg_wait, 4)} s`, "Waiting time is not the objective")}
      ${kpi("Relative objective gap", "N/A", "The reference objective is zero")}
    </div>
    <div class="controls panel">${field("milpMetric", "Metric", metricOptions(fields.slice(0, 2)), state.milpMetric)}</div>
    <div class="split">
      ${panel(metrics[state.milpMetric].label, "Published results for the five policies and the MILP reference.", rankedBars(rows, state.milpMetric, formats[state.milpMetric]))}
      ${panel("Re-run the benchmark", "Solve the same 20-request workload. Fresh solver results do not replace Table V.", runControl("milp", "Re-run MILP"), "", "Paper method / new run")}
    </div>
    <div class="stack">
      ${panel("MILP scorecard", "This batch is a sanity check. Zero tardiness does not distinguish the policies.", metricTable(rows, fields, "Published MILP scorecard", formats))}
      ${result ? panel("New MILP result", result.proven_optimal ? "The solver proved optimality on this run." : "The solver did not prove optimality on this run.", metricTable(result.rows, fields, "New MILP results", formats), "", "Paper method / new run") : ""}
    </div>`;
}

function forecast() {
  const result = state.forecast.run;
  const metric = state.forecastMetric;
  const title = forecastFields.find(([key]) => key === metric)[1];
  const lower = metric === "mae" || metric === "rmse";
  const format = value => number(value, 4);
  return hero("04 / Chronological evaluation", "Traffic forecasting", "Evaluate the paper's per-tier ridge model using earlier arrival counts, trends, and cyclical features to forecast the next window.", "Paper method", "Section IV / Ridge regression") +
    `<div class="split balanced">
      ${panel("Evaluation method", "Train, validation, and test windows are ordered in time. Each sample is one tier in one window.", `<p class="panel-note">MAE and RMSE measure count error. Precision, recall, and F1 measure spike detection. The finalized PDF defines these metrics but does not publish a numeric forecast table.</p>`)}
      ${panel("Evaluate on GenTD26", "Compute the forecast metrics from the trace. These values are not published results.", runControl("forecast", "Compute forecast metrics"), "", "Paper method / new run")}
    </div>
    ${result ? `<div class="split balanced">
      ${panel(title, `${lower ? "Lower" : "Higher"} is better.`, `<div class="controls">${field("forecastMetric", "Metric", forecastFields, metric)}</div>` + barChart({
        rows: result.rows.map((row, index) => ({ label: scenarioName(row.split), color: ["#697d74", "#247a6b", "#518331"][index], value: row[metric] })), format, title, max: lower ? undefined : 1,
      }))}
      ${panel("Forecast scorecard", `${number(result.window_seconds)} s windows. Spike scores are fractions.`, gridTable(["Split", "Samples", ...forecastFields.map(([, label]) => label)], result.rows.map(row => ({
        name: esc(scenarioName(row.split)), cells: [number(row.samples), ...forecastFields.map(([key]) => format(row[key]))],
      })), "New forecast results"))}
    </div>` : ""}`;
}

function live() {
  const { options, busy, error, run } = state.live;
  const choices = ["table-ii", ...Object.keys(evidence.scenarios)].map(key => `<option value="${esc(key)}" ${key === options.scenario ? "selected" : ""}>${esc(scenarioName(key))}</option>`).join("");
  const head = hero("05 / Run the paper method", "Live simulator", "Run the paper's five policies on an identical synthetic batch, then inspect two schedules on the same replay clock. Fresh runs enforce DRR credits and use the adaptive quanta in Equation (3).", "Paper method / new run", "1,000 requests / seed 42 / 1 worker", "live") +
    `<form data-run="live" class="controls panel">
      <div class="field"><label for="run-scenario">Scenario</label><select id="run-scenario" name="scenario" ${busy ? "disabled" : ""}>${choices}</select></div>
      <label class="check"><input type="checkbox" name="forecast" value="1" ${options.forecast === "1" ? "checked" : ""} ${busy ? "disabled" : ""}>Use ridge forecast</label>
      <button class="button primary" id="run-live" type="submit" ${busy ? "disabled" : ""}>${icon("play")}${busy ? "Running..." : "Run simulator"}</button>
    </form>
    <p class="table-meta run-status" role="status">${busy ? "Running five policies on the same requests..." : run ? `Last run: ${esc(scenarioName(run.scenario))} / ${run.forecast ? "ridge forecast on" : "backlog only"}` : ""}</p>
    ${error ? `<div class="callout error" role="alert">${esc(error)}</div>` : ""}
    `;
  if (!run) return head + panel("Start a new run", "Use the Table II workload or choose one of the seven synthetic scenarios described in the paper.", `<p class="panel-note">Forecasting is optional. If it is off, the predictive policy still adapts its quanta using pending service demand.</p>`, "dark", "Request replay");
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
      ${kpi("Simulated requests", number(run.count), `${workerName(run.workers)} / seed ${run.seed}`)}
      ${kpi("First policy SLA misses", percent(a.sla_violation_rate), policyName(a.policy))}
      ${kpi("Second policy SLA misses", percent(b.sla_violation_rate), policyName(b.policy), true)}
      ${kpi("Second minus first W. tardiness", `${sign(b.weighted_tardiness - a.weighted_tardiness, seconds)} s`, "Signed difference; lower is better")}
    </div>
    <div class="controls panel replay-layout">${field("first", "First policy", selectors, a.policy)}${field("second", "Second policy", selectors, b.policy)}</div>
    ${panel("Schedule replay", "Bars show real simulated service intervals. Lanes are reconstructed, not worker IDs. Hover a bar for its timings.", watch, "dark", "Shared simulation clock")}
    <div class="split balanced live-scorecards">
      ${panel("Policy ranking", "Results for the current run only.", `<div class="controls">${field("liveMetric", "Metric", metricOptions([...syntheticFields, "weighted_tardiness"]), state.live.metric)}</div>` + rankedBars(rows, state.live.metric))}
      ${panel("Tier outcomes", "Compare the two selected policies.", tierTable([a, b]))}
    </div>
    ${panel("Run scorecard", "No cutoff: every request is allowed to finish. These metrics do not replace the published results.", metricTable(rows, [...syntheticFields, "weighted_tardiness"], "Live scorecard"))}`;
}

const renderers = { capacity, synthetic, milp: benchmark, forecast, live };
const paperExports = { capacity: "trace", synthetic: "synthetic", milp: "milp" };
function updateExport() {
  const button = $("#export");
  const published = Object.hasOwn(paperExports, state.page);
  button.hidden = !published && !state[state.page]?.run;
  button.title = state.page === "synthetic" ? "Export the published Table II results" : published ? "Export the published results" : "Export the latest run metrics";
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
async function runExperiment(form) {
  const page = form.dataset.run;
  const config = state[page];
  if (config.busy) return;
  const query = new URLSearchParams({ study: page === "live" ? "synthetic" : page });
  if (page === "live") {
    const fields = new FormData(form);
    config.options = { scenario: fields.get("scenario"), forecast: fields.get("forecast") ?? "0" };
    for (const [key, value] of Object.entries(config.options)) query.set(key, value);
  }
  config.busy = true;
  config.error = "";
  render();
  try {
    config.run = await requestJson(`/api/paper-run?${query}`);
    if (page === "live") config.time = 0;
  } catch (error) {
    config.error = `Run failed: ${error.message}`;
  } finally {
    config.busy = false;
    if (state.page === page) render(`#run-${page}`);
  }
}
function selectRoute() {
  const route = location.hash.slice(1);
  if (route === "view" && view.querySelector(".hero")) return;
  if (route !== "view") state.page = route === "mechanisms" ? "forecast" : Object.hasOwn(renderers, route) ? route : "capacity";
  render();
  window.scrollTo(0, 0);
}
function exportCsv() {
  const source = paperExports[state.page];
  const run = state[state.page]?.run;
  let rows = source ? evidence[source] : run?.rows;
  if (!rows?.length) return;
  let filename = `finalized-paper-${source}.csv`;
  if (!source) {
    const { rows: _rows, timeline: _timeline, duration: _duration, laneKind: _laneKind, ...info } = run;
    rows = rows.map(row => ({ ...info, ...row }));
    filename = state.page === "live" ? `paper-run-${run.scenario}-seed${run.seed}.csv` : "paper-run-forecast.csv";
  }
  const keys = Object.keys(rows[0]);
  const csvCell = value => {
    if (typeof value === "number" || typeof value === "boolean") return value;
    const text = value && typeof value === "object" ? JSON.stringify(value) : String(value ?? "");
    return `"${text.replaceAll('"', '""')}"`;
  };
  const contents = [keys.join(","), ...rows.map(row => keys.map(key => csvCell(row[key])).join(","))].join("\n");
  const url = URL.createObjectURL(new Blob([contents], { type: "text/csv" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

view.addEventListener("change", event => {
  const { id, value, name, checked } = event.target;
  if (id === "run-scenario") { state.live.options.scenario = value; return; }
  if (name === "forecast") { state.live.options.forecast = checked ? "1" : "0"; return; }
  if (id === "liveMetric") state.live.metric = value;
  else if (["first", "second"].includes(id)) state.live[id] = value;
  else if (id === "speed") { state.live.speed = Number(value); return; }
  else if (id === "replayWindow") { state.live.window = Number(value); updateClock(); return; }
  else if (["traceMetric", "synthMetric", "milpMetric", "forecastMetric"].includes(id)) state[id] = value;
  else return;
  render(`#${id}`);
});
view.addEventListener("click", event => {
  const segment = event.target.closest("[data-segment]");
  const series = event.target.closest("[data-series]");
  const point = event.target.closest("[data-workers]");
  if (segment) {
    const { segment: key, value } = segment.dataset;
    state[key] = Number(value);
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
  if (!event.target.matches("form[data-run]")) return;
  event.preventDefault();
  runExperiment(event.target);
});
$("#export").addEventListener("click", exportCsv);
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
  evidence = await requestJson("/api/paper-evidence");
  selectRoute();
} catch (error) {
  view.innerHTML = `<div class="loading"><div class="callout error" role="alert"><strong>Could not load the finalized paper results.</strong> ${esc(error.message)}</div></div>`;
} finally {
  view.setAttribute("aria-busy", "false");
}
