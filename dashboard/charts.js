const DARK = "#142b28";
const GRID = "#36504a";
const MUTED = "#b9cec6";
const TIER_COLORS = new Map([
  ["free", "#109c82"], ["premium", "#598df5"], ["vip", "#f5b567"],
]);
const escape = (value) => String(value).replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[character]);
const numberFormat = new Intl.NumberFormat("en", { maximumSignificantDigits: 5 });
const formatNumber = (value) => numberFormat.format(value);
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
let nextClipId = 0;

function chartColor(value) {
  // Permit paint values, not additional inline CSS declarations or SVG URLs.
  const color = typeof value === "string" ? value.trim() : "";
  return /^(?:#[\da-f]{3,8}|[a-z]+|(?:rgba?|hsla?|oklch|var)\([-\w.% ,/+()]+\))$/i.test(color)
    ? color : "#109c82";
}

export function lineChart({
  series, xValues, selected = null, xLabel = "Workers", format = formatNumber, tickFormat = format,
  title = "Capacity by workers", min, max,
}) {
  const xs = [...new Set(xValues.filter(Number.isFinite))];
  const byX = series.map((item) => new Map(item.points.map(({ x, value }) => [x, value])));
  let low = 0;
  let high = 0;
  for (const points of byX) {
    for (const x of xs) {
      const value = points.get(x);
      if (!Number.isFinite(value)) continue;
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
  }
  if (Number.isFinite(min)) low = min;
  if (Number.isFinite(max)) high = max;
  if (high <= low) {
    const padding = Math.abs(high || low) * 0.1 || 1;
    if (Number.isFinite(max) && !Number.isFinite(min)) low = high - padding;
    else high = low + padding;
  }

  const width = 560;
  const height = 300;
  const top = 20;
  const right = width - 22;
  const bottom = height - 59;
  const ticks = Array.from({ length: 5 }, (_, index) => {
    const value = index === 4 ? high : low + (high - low) * index / 4;
    return { value, label: String(tickFormat(value)) };
  });
  const left = clamp(Math.max(...ticks.map(({ label }) => label.length)) * 9 + 13, 54, 144);
  const xAt = (index) => left + (right - left) * (xs.length <= 1 ? 0.5 : index / (xs.length - 1));
  const yAt = (value) => bottom - (bottom - top) * (value - low) / (high - low);
  const grid = ticks.map(({ value, label }) => {
    const y = yAt(value);
    return `<path d="M${left},${y}H${right}" stroke="${GRID}" vector-effect="non-scaling-stroke"/><text x="${left - 10}" y="${y}" text-anchor="end" dominant-baseline="middle">${escape(label)}</text>`;
  }).join("");
  const selectedIndex = xs.indexOf(selected);
  const guide = selectedIndex < 0 ? "" : `<path class="line-guide" d="M${xAt(selectedIndex)},${top}V${bottom}" stroke="#8ca89d" stroke-dasharray="4 4" vector-effect="non-scaling-stroke"/>`;
  const categories = xs.map((x, index) => `<text x="${xAt(index)}" y="${bottom + 22}"${index === selectedIndex ? ' fill="#fff2d9" font-weight="700"' : ""}>${escape(x)}</text>`).join("");
  const lines = [];
  const markers = [];
  series.forEach(({ label, color, dashed }, seriesIndex) => {
    const paint = chartColor(color);
    const segments = [];
    let connected = false;
    xs.forEach((workers, index) => {
      const value = byX[seriesIndex].get(workers);
      if (!Number.isFinite(value)) {
        connected = false;
        return;
      }
      const x = xAt(index);
      const y = yAt(value);
      segments.push(`${connected ? "L" : "M"}${x},${y}`);
      connected = true;
      if (value < low || value > high) return;
      const active = workers === selected;
      const description = escape(`${label} at ${workers} ${workers === 1 ? "worker" : "workers"}: ${format(value)}`);
      markers.push(`<circle class="line-point${active ? " is-selected" : ""}" cx="${x}" cy="${y}" r="${active ? 6.5 : 5}" fill="${paint}" stroke="${DARK}" stroke-width="1.5" vector-effect="non-scaling-stroke" data-workers="${escape(workers)}" role="button" tabindex="0" aria-pressed="${active}" aria-label="${description}"><title>${description}</title></circle>`);
    });
    if (segments.length) lines.push(`<path d="${segments.join("")}" stroke="${paint}"${dashed ? ' stroke-dasharray="6 4"' : ""} vector-effect="non-scaling-stroke"/>`);
  });

  // Only clip the paths so markers at either end of the scale remain usable.
  const clip = `capacity-clip-${++nextClipId}`;
  return `<svg class="line-chart" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" style="display:block;width:100%;height:auto" role="group" aria-label="${escape(title)}">
    <defs><clipPath id="${clip}"><rect x="${left}" y="${top - 2}" width="${right - left}" height="${bottom - top + 4}"/></clipPath></defs>
    <g aria-hidden="true" pointer-events="none" fill="${MUTED}" font-size="16">${grid}${guide}
      <g text-anchor="middle">${categories}<text x="${(left + right) / 2}" y="${height - 12}">${escape(xLabel)}</text></g>
      <g clip-path="url(#${clip})" fill="none" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round">${lines.join("")}</g>
    </g>
    <g style="cursor:pointer">${markers.join("")}</g>
  </svg>`;
}

export function barChart({ rows, format = formatNumber, title = "Comparison", max }) {
  const values = rows.filter(({ value }) => Number.isFinite(value));
  const low = Math.min(0, ...values.map(({ value }) => value));
  const high = Math.max(0, Number.isFinite(max) ? max : 0, ...values.map(({ value }) => value));
  const position = (value) => (value - low) / (high - low || 1) * 100;
  const zero = position(0);
  return `<div class="bar-chart" role="list" aria-label="${escape(title)}">${values.map(({ label, color, value }) => {
    const point = position(value);
    return `<div class="bar-row" role="listitem"><span class="bar-label">${escape(label)}</span><span class="bar-track" aria-hidden="true">
      <span class="bar-fill" style="left:${Math.min(zero, point)}%;width:${Math.abs(point - zero)}%;background-color:${chartColor(color)}"></span>
      ${low < 0 ? `<span class="bar-zero" style="left:${zero}%"></span>` : ""}
    </span><span class="bar-value">${escape(format(value))}</span></div>`;
  }).join("")}</div>`;
}

export function intervalChart({ rows, format = formatNumber, title = "Paired intervals" }) {
  const values = rows.filter(({ value, low, high }) => [value, low, high].every(Number.isFinite));
  const endpoints = values.flatMap(({ value, low, high }) => [value, low, high]);
  const min = Math.min(0, ...endpoints);
  const max = Math.max(0, ...endpoints);
  const position = (value) => max === min ? 50 : (value - min) / (max - min) * 100;
  const zero = position(0);
  const ticks = min === max ? [0] : zero > 18 && zero < 82 ? [min, 0, max] : [min, max];
  const scale = `<div class="interval-scale" aria-hidden="true"><span></span><span class="interval-track">${ticks.map((value) => {
    const x = position(value);
    return `<span class="interval-tick" style="left:${x}%;transform:translateX(${x === 0 ? 0 : x === 100 ? -100 : -50}%)">${escape(format(value))}</span>`;
  }).join("")}</span><span></span></div>`;
  return `<div class="interval-chart" role="list" aria-label="${escape(title)}">${values.map(({ label, color, value, low, high }) => {
    const from = position(Math.min(low, high));
    const to = position(Math.max(low, high));
    const paint = chartColor(color);
    const estimate = escape(format(value));
    const bounds = `[${escape(format(low))}, ${escape(format(high))}]`;
    return `<div class="interval-row" role="listitem" title="${escape(label)}: ${estimate}; confidence interval ${bounds}" style="--interval-color:${paint}"><span class="interval-label">${escape(label)}</span><span class="interval-track" aria-hidden="true">
      <span class="interval-zero" style="left:${zero}%"></span><span class="interval-whisker" style="left:${from}%;width:${to - from}%;background-color:${paint}"></span><span class="interval-dot" style="left:${position(value)}%;background-color:${paint}"></span>
    </span><span class="interval-value">${estimate} <small class="interval-bounds">${bounds}</small></span></div>`;
  }).join("")}${values.length ? scale : ""}</div>`;
}

// The reconstructed intervals in each lane do not overlap, so ends are sorted too.
function firstEndingAfter(lane, seconds) {
  let low = 0;
  let high = lane.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (lane[mid].end <= seconds) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function mountTimeline(container, { tracks, workers, duration }) {
  const laneCount = Number.isInteger(workers) && workers > 0 ? workers : 1;
  const total = Number.isFinite(duration) && duration > 0 ? duration : 1;
  const laneHeight = 20;
  const heading = 26;
  const block = heading + laneCount * laneHeight + 12;
  const laneTop = (track) => 8 + track * block + heading;
  const axis = laneTop(Math.max(0, tracks.length - 1)) + laneCount * laneHeight;
  const height = axis + 30;
  const left = 53;
  const right = 16;
  const root = document.createElement("div");
  root.className = "timeline-chart";
  root.style.position = "relative";
  const canvas = document.createElement("canvas");
  canvas.className = "timeline-canvas";
  Object.assign(canvas.style, { width: "100%", height: `${height}px`, display: "block" });
  canvas.tabIndex = 0;
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", `Schedule timeline: ${tracks.map(({ label }) => label).join(" and ")}. Use left and right arrow keys to inspect requests in view.`);
  const tooltip = document.createElement("div");
  tooltip.className = "timeline-tooltip";
  tooltip.setAttribute("role", "tooltip");
  tooltip.hidden = true;
  Object.assign(tooltip.style, {
    position: "absolute", pointerEvents: "none", zIndex: "2", whiteSpace: "pre-line",
    maxWidth: "min(18rem, calc(100% - 12px))", overflowWrap: "anywhere",
  });
  const announcement = document.createElement("span");
  announcement.setAttribute("role", "status");
  Object.assign(announcement.style, { position: "absolute", width: "1px", height: "1px", clipPath: "inset(50%)", overflow: "hidden" });

  const ordered = [];
  const lanes = tracks.map(({ events }, track) => {
    const result = Array.from({ length: laneCount }, () => []);
    for (const event of events) {
      const lane = result[event.worker - 1];
      if (!lane || !Number.isFinite(event.start) || !Number.isFinite(event.end) || event.end <= event.start) continue;
      const late = event.end > event.deadline;
      const tolerance = Number.EPSILON * 8 * Math.max(1, event.end, event.deadline);
      const hopeless = late && event.arrival + (event.end - event.start) > event.deadline + tolerance;
      const view = { ...event, track, late, hopeless, color: TIER_COLORS.get(String(event.tier).toLowerCase()) ?? MUTED };
      lane.push(view);
      ordered.push(view);
    }
    for (const lane of result) lane.sort((a, b) => a.start - b.start);
    return result;
  });
  ordered.sort((a, b) => a.start - b.start);

  const playheads = tracks.map((_, track) => {
    const line = document.createElement("span");
    line.className = "timeline-playhead";
    line.setAttribute("aria-hidden", "true");
    Object.assign(line.style, {
      position: "absolute", left: "0", top: `${laneTop(track)}px`, height: `${laneCount * laneHeight}px`,
      width: "2px", pointerEvents: "none", backgroundColor: "var(--timeline-playhead-color, #ddf28b)",
      boxShadow: `0 0 0 1px ${DARK}`, transform: `translateX(calc(var(--timeline-playhead-x, ${left}px) - 1px))`,
    });
    return line;
  });
  root.append(canvas, ...playheads, tooltip, announcement);
  container.replaceChildren(root);
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) {
    root.textContent = "Timeline unavailable in this browser.";
    return { setTime() {}, destroy: () => root.remove() };
  }

  let width = 0;
  let pixelRatio = 0;
  let start = 0;
  let span = total;
  let time = 0;
  let focus = null;
  let destroyed = false;
  const xAt = (seconds) => left + (seconds - start) / span * (width - left - right);

  function draw() {
    const end = start + span;
    ctx.fillStyle = DARK;
    ctx.fillRect(0, 0, width, height);
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    tracks.forEach(({ label }, track) => {
      const top = laneTop(track);
      ctx.font = "600 13px system-ui, sans-serif";
      ctx.fillStyle = "#fff3d7";
      ctx.fillText(label, 12, top - 13, width - 24);
      ctx.font = "11px system-ui, sans-serif";
      for (let lane = 0; lane < laneCount; lane++) {
        const y = top + lane * laneHeight;
        ctx.fillStyle = lane % 2 ? "#1b332f" : "#213a35";
        ctx.fillRect(left, y, width - left - right, laneHeight - 1);
        ctx.fillStyle = MUTED;
        ctx.fillText(`Lane ${lane + 1}`, 12, y + laneHeight / 2);
      }
    });

    const approx = span / Math.max(2, Math.floor((width - left - right) / 82));
    const power = 10 ** Math.floor(Math.log10(approx));
    const step = power * [1, 2, 5, 10].find((factor) => factor * power >= approx);
    const precision = clamp(-Math.floor(Math.log10(step)), 0, 8);
    ctx.font = "11px system-ui, sans-serif";
    for (let index = Math.ceil(start / step); index <= end / step; index++) {
      const seconds = index * step;
      const x = xAt(seconds);
      ctx.fillStyle = GRID;
      for (let track = 0; track < tracks.length; track++) {
        ctx.fillRect(x, laneTop(track), 1, laneCount * laneHeight);
      }
      ctx.fillStyle = MUTED;
      ctx.textAlign = x > width - 38 ? "right" : "center";
      ctx.fillText(`${Number(seconds.toFixed(precision))} s`, x, axis + 16, 74);
    }

    lanes.forEach((track, trackIndex) => track.forEach((lane, laneIndex) => {
      const y = laneTop(trackIndex) + laneIndex * laneHeight + 3;
      for (let index = firstEndingAfter(lane, start); index < lane.length && lane[index].start < end; index++) {
        const event = lane[index];
        const x = xAt(Math.max(start, event.start));
        const length = xAt(Math.min(end, event.end)) - x;
        ctx.fillStyle = event.color;
        ctx.fillRect(x, y, length, laneHeight - 7);
        if (event.late) {
          ctx.fillStyle = "#ff8777";
          ctx.fillRect(x, y + laneHeight - 10, length, 3);
        }
        if (event.hopeless) {
          ctx.fillStyle = "#fff3d7";
          ctx.fillRect(x, y, Math.min(length, 3), 4);
        }
      }
    }));
  }

  function hideTooltip() {
    tooltip.hidden = true;
    focus = null;
  }

  function showTooltip(event, x, y, announce = false) {
    if (event !== focus || tooltip.hidden) {
      const status = event.hopeless ? "Late; deadline infeasible on arrival" : event.late ? "Late" : "On time";
      tooltip.textContent = `${tracks[event.track].label}\nRequest #${event.id} | ${event.tier} | Lane ${event.worker}\nArrival: ${event.arrival} s\nStart: ${event.start} s\nEnd: ${event.end} s\nDeadline: ${event.deadline} s\n${status}`;
      focus = event;
    }
    tooltip.hidden = false;
    tooltip.style.left = `${clamp(x + 10, 6, width - tooltip.offsetWidth - 6)}px`;
    tooltip.style.top = `${clamp(y + 10, 6, height - tooltip.offsetHeight - 6)}px`;
    if (announce) announcement.textContent = tooltip.textContent;
  }

  function inspect(pointer) {
    const x = pointer.offsetX;
    const y = pointer.offsetY;
    if (!width || x < left || x >= width - right) return hideTooltip();
    const track = Math.floor((y - laneTop(0)) / block);
    const lane = Math.floor((y - laneTop(track)) / laneHeight);
    const events = lanes[track]?.[lane];
    if (!events) return hideTooltip();
    const seconds = start + (x - left) / (width - left - right) * span;
    const event = events[firstEndingAfter(events, seconds)];
    if (event && event.start <= seconds) showTooltip(event, x, y);
    else hideTooltip();
  }

  const controller = new AbortController();
  const options = { signal: controller.signal };
  canvas.addEventListener("pointermove", inspect, options);
  canvas.addEventListener("pointerdown", inspect, options);
  canvas.addEventListener("pointerleave", (pointer) => {
    if (pointer.pointerType !== "touch") hideTooltip();
  }, options);
  canvas.addEventListener("blur", hideTooltip, options);
  canvas.addEventListener("keydown", (key) => {
    if (key.key === "Escape") return hideTooltip();
    const direction = key.key === "ArrowLeft" ? -1 : key.key === "ArrowRight" ? 1 : 0;
    if (!direction || !width) return;
    key.preventDefault();
    const visible = ordered.filter(({ start: from, end }) => end > start && from < start + span);
    const current = visible.indexOf(focus);
    const event = visible[current < 0 ? (direction > 0 ? 0 : visible.length - 1) : clamp(current + direction, 0, visible.length - 1)];
    if (event) showTooltip(event, xAt(Math.max(start, event.start)), laneTop(event.track) + (event.worker - 1) * laneHeight, true);
    else announcement.textContent = "No requests in this time window.";
  }, options);

  function movePlayhead() {
    root.style.setProperty("--timeline-playhead-x", `${xAt(clamp(time, start, start + span))}px`);
  }

  function resize() {
    const next = root.clientWidth;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    if (destroyed || next <= left + right || (next === width && ratio === pixelRatio)) return;
    width = next;
    pixelRatio = ratio;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
    hideTooltip();
    draw();
    movePlayhead();
  }

  const observer = new ResizeObserver(resize);
  observer.observe(root);
  resize();
  return {
    setTime(seconds, windowSeconds = duration) {
      if (destroyed) return;
      time = clamp(Number.isFinite(seconds) ? seconds : 0, 0, total);
      const length = Number.isFinite(windowSeconds) && windowSeconds > 0
        ? clamp(windowSeconds, total * Number.EPSILON * 8, total) : total;
      const from = clamp(time - length / 2, 0, total - length);
      if (span !== length || start !== from) {
        span = length;
        start = from;
        hideTooltip();
        if (width) draw();
      }
      if (width) movePlayhead();
    },
    destroy() {
      destroyed = true;
      observer.disconnect();
      controller.abort();
      root.remove();
    },
  };
}
