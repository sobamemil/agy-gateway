import { h } from "./dom.js";
import { formatCompactNumber, formatNumber, formatUsd } from "./format.js";
import { t } from "./i18n.js";

const SVG_NS = "http://www.w3.org/2000/svg";

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== null && value !== undefined) {
      node.setAttribute(key, String(value));
    }
  }
  return node;
}

function metricValue(point, metric) {
  if (!point || typeof point !== "object") {
    return 0;
  }
  const raw = metric === "tokens" ? point.totalTokens : point.requests;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function formatMetric(value, metric) {
  return metric === "tokens"
    ? t("common.tokensUnit", { value: formatCompactNumber(value) })
    : t("common.callsUnit", { value: formatNumber(value) });
}

function formatTick(value, metric) {
  if (value === 0) return "0";
  return metric === "tokens" ? formatCompactNumber(value) : formatNumber(Math.round(value));
}

function buildReadout(point, metric) {
  if (!point) return t("chart.hoverHint");
  const parts = [point.label, formatMetric(metricValue(point, metric), metric)];
  if (metric === "requests" && point.errors > 0) parts.push(t("chart.errorCount", { n: point.errors }));
  if (metric === "tokens" && point.cacheReadTokens > 0) parts.push(t("chart.cacheCount", { value: formatCompactNumber(point.cacheReadTokens) }));
  if (point.estimatedSavedUsd > 0) parts.push(t("chart.estUsd", { value: formatUsd(point.estimatedSavedUsd) }));
  return parts.join(" · ");
}

function computeNiceMax(rawMax, metric, gridCount) {
  if (rawMax <= 0) {
    return metric === "tokens" ? 1000 : gridCount;
  }
  if (metric === "requests") {
    return Math.max(gridCount, Math.ceil(rawMax / gridCount) * gridCount);
  }
  const perStep = rawMax / gridCount;
  const magnitude = Math.pow(10, Math.floor(Math.log10(Math.max(1, perStep))));
  const normalized = perStep / magnitude;
  const niceNorm = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10;
  return niceNorm * magnitude * gridCount;
}

export function buildSparkBars(timeseries, metric = "requests") {
  const points = Array.isArray(timeseries) && timeseries.length > 0 ? timeseries : [];
  const maxVal = points.reduce((max, pt) => Math.max(max, metricValue(pt, metric)), 0);
  const width = 560;
  const height = 52;
  const padY = 4;
  const innerH = height - padY * 2;
  const count = Math.max(points.length, 24);
  const slotW = width / count;
  const barW = Math.max(6, Math.round(slotW * 0.56));
  const svg = svgEl("svg", {
    class: "spark-svg",
    viewBox: `0 0 ${width} ${height}`,
    preserveAspectRatio: "xMidYMid meet",
    role: "img",
    "aria-label": t("chart.sparkAria"),
  });
  const readout = h("span", { class: "spark-readout mono", text: t("chart.sparkDefault") });

  svg.append(svgEl("line", { x1: 0, y1: height - padY, x2: width, y2: height - padY, class: "chart-baseline" }));
  points.forEach((pt, idx) => {
    const val = metricValue(pt, metric);
    const barH = maxVal > 0 && val > 0 ? Math.max(5, (val / maxVal) * innerH) : 2;
    const x = idx * slotW + (slotW - barW) / 2;
    const y = height - padY - barH;
    const cls = val === 0 ? "spark-bar is-empty" : pt.errors > 0 ? "spark-bar has-error" : "spark-bar";
    const rect = svgEl("rect", { x: x.toFixed(1), y: y.toFixed(1), width: barW.toFixed(1), height: barH.toFixed(1), rx: 2, class: cls });
    rect.addEventListener("pointerenter", () => {
      const base = t("chart.sparkHover", { label: pt.label, calls: t("common.callsUnit", { value: formatNumber(pt.requests) }) });
      readout.textContent = pt.errors > 0 ? `${base}${t("chart.sparkHoverErr", { n: pt.errors })}` : base;
    });
    rect.addEventListener("pointerleave", () => { readout.textContent = t("chart.sparkDefault"); });
    const title = svgEl("title");
    title.textContent = buildReadout(pt, metric);
    rect.append(title);
    svg.append(rect);
  });

  return { svg, readout };
}

function axisStepIndices(count) {
  if (count <= 8) return Array.from({ length: count }, (_, i) => i);
  const step = count <= 14 ? 2 : count <= 24 ? 4 : 5;
  const indices = [];
  for (let i = 0; i < count; i += step) indices.push(i);
  if (indices[indices.length - 1] !== count - 1) indices.push(count - 1);
  return indices;
}

export function buildReportChart(timeseries, metric = "requests") {
  const points = Array.isArray(timeseries) ? timeseries : [];
  const rawMax = points.reduce((max, pt) => Math.max(max, metricValue(pt, metric)), 0);
  const gridCount = 4;
  const niceMax = computeNiceMax(rawMax, metric, gridCount);
  const width = 920;
  const height = 240;
  const padL = 52;
  const padR = 16;
  const padT = 16;
  const padB = 34;
  const chartW = width - padL - padR;
  const chartH = height - padT - padB;
  const readout = h("div", { class: "chart-readout", "aria-live": "polite", text: buildReadout(null, metric) });

  const svg = svgEl("svg", {
    class: "report-svg",
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    "aria-label": metric === "tokens" ? t("chart.reportTokensAria") : t("chart.reportCallsAria"),
  });

  for (let i = 0; i <= gridCount; i += 1) {
    const ratio = i / gridCount;
    const y = padT + chartH * (1 - ratio);
    svg.append(svgEl("line", { x1: padL, y1: y.toFixed(1), x2: width - padR, y2: y.toFixed(1), class: i === 0 ? "chart-baseline" : "chart-gridline" }));
    const label = svgEl("text", { x: padL - 10, y: (y + 4).toFixed(1), class: "chart-axis-y", "text-anchor": "end" });
    label.textContent = formatTick(niceMax * ratio, metric);
    svg.append(label);
  }

  const slotW = points.length > 0 ? chartW / points.length : chartW;
  const barW = Math.max(6, Math.min(34, slotW * 0.62));
  const xTicks = new Set(axisStepIndices(points.length));

  points.forEach((pt, idx) => {
    const val = metricValue(pt, metric);
    const barH = val > 0 ? Math.max(3, (val / niceMax) * chartH) : 0;
    const cx = padL + idx * slotW + slotW / 2;
    const hit = svgEl("rect", { x: (padL + idx * slotW).toFixed(1), y: padT, width: slotW.toFixed(1), height: chartH, class: "chart-hit" });
    hit.addEventListener("pointerenter", () => { readout.textContent = buildReadout(pt, metric); });
    hit.addEventListener("pointerleave", () => { readout.textContent = buildReadout(null, metric); });

    if (barH > 0) {
      const y = padT + chartH - barH;
      const bar = svgEl("rect", {
        x: (cx - barW / 2).toFixed(1),
        y: y.toFixed(1),
        width: barW.toFixed(1),
        height: barH.toFixed(1),
        rx: 2,
        class: "chart-bar",
      });
      svg.append(bar);
      if (metric === "requests" && pt.errors > 0 && val > 0) {
        const errH = Math.max(2, (pt.errors / val) * barH);
        svg.append(svgEl("rect", { x: (cx - barW / 2).toFixed(1), y: y.toFixed(1), width: barW.toFixed(1), height: errH.toFixed(1), rx: 2, class: "chart-bar-error" }));
      }
    }
    const title = svgEl("title");
    title.textContent = buildReadout(pt, metric);
    hit.append(title);
    svg.append(hit);

    if (xTicks.has(idx)) {
      const label = svgEl("text", { x: cx.toFixed(1), y: height - 10, class: "chart-axis-x", "text-anchor": "middle" });
      label.textContent = pt.label;
      svg.append(label);
    }
  });

  return h("div", { class: "report-chart" }, readout, h("div", { class: "report-chart__frame" }, svg));
}

export function buildShareBar(items) {
  const rows = Array.isArray(items) ? items.filter((item) => item.sharePct > 0) : [];
  if (rows.length === 0) {
    return h("div", { class: "share-bar is-empty", "aria-hidden": "true" });
  }
  const track = h("div", { class: "share-bar", role: "img", "aria-label": t("chart.shareBarAria") });
  rows.forEach((item, idx) => {
    const cls = `share-bar__seg share-bar__seg--${Math.min(idx, 3)}`;
    track.append(h("span", { class: cls, style: { width: `${Math.max(1.5, item.sharePct)}%` }, title: `${item.model} · ${item.sharePct}%` }));
  });
  return track;
}
