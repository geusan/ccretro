import type { SessionAnalysis } from "../analysis/session-analyzer.js";
import type { SessionPatternAnalysis } from "../analysis/session-pattern-analyzer.js";
import type { ProjectAggregation } from "../analysis/project-aggregator.js";
import type { ProjectInfo } from "../parser/project-discovery.js";
import type { CrossSessionAnalysis } from "../analysis/cross-session-analyzer.js";
import type { PlanEntry } from "../cache/cache-manager.js";

// ─── Shared Layout ────────────────────────────────────────

function layout(title: string, content: string, scripts = ""): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — ccretro</title>
<link rel="stylesheet" href="https://unpkg.com/uplot@1.6.31/dist/uPlot.min.css">
<style>
:root {
  --bg: #0d1117;
  --surface: #161b22;
  --border: #30363d;
  --fg: #e6edf3;
  --fg-muted: #8b949e;
  --accent: #58a6ff;
  --green: #3fb950;
  --red: #f85149;
  --yellow: #d29922;
  --orange: #db6d28;
}
* { margin: 0; padding: 0; box-sizing: border-box; }
body {
  font-family: 'SF Mono', 'Cascadia Code', 'Fira Code', 'Consolas', monospace;
  font-size: 13px;
  line-height: 1.5;
  background: var(--bg);
  color: var(--fg);
  max-width: 1280px;
  margin: 0 auto;
  padding: 1.5rem;
}
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
h1 { font-size: 1.3rem; margin-bottom: 0.5rem; }
h2 { font-size: 1.1rem; margin: 1.5rem 0 0.75rem; color: var(--fg-muted); }
nav {
  display: flex;
  gap: 1rem;
  padding: 0.75rem 0;
  border-bottom: 1px solid var(--border);
  margin-bottom: 1.5rem;
}
nav a { color: var(--fg-muted); font-size: 0.9rem; }
nav a:hover { color: var(--accent); }
table {
  width: 100%;
  border-collapse: collapse;
  margin: 0.5rem 0;
}
th, td {
  text-align: left;
  padding: 0.5rem 0.75rem;
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}
th { color: var(--fg-muted); font-weight: 600; font-size: 0.85em; text-transform: uppercase; letter-spacing: 0.05em; }
tr:hover { background: var(--surface); }
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 1rem 1.25rem;
  margin-bottom: 1rem;
}
.metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 1rem;
  margin: 1rem 0;
}
.metric { text-align: center; }
.metric-value { font-size: 1.5rem; font-weight: 700; }
.metric-label { font-size: 0.8rem; color: var(--fg-muted); margin-top: 0.25rem; }
.badge {
  display: inline-block;
  padding: 0.15rem 0.5rem;
  border-radius: 3px;
  font-size: 0.8em;
  font-weight: 600;
}
.badge-stable { background: #1a3a2a; color: var(--green); }
.badge-warmup { background: #3a2a1a; color: var(--yellow); }
.badge-fatigue { background: #3a1a1a; color: var(--orange); }
.badge-volatile { background: #3a1a2a; color: var(--red); }
.badge-recovery { background: #1a2a3a; color: var(--accent); }
.badge-crash { background: #3a0a0a; color: var(--red); }
.badge-mixed { background: #2a2a2a; color: var(--fg-muted); }
.badge-unknown { background: #1a1a1a; color: var(--fg-muted); }
.anomaly-row { border-left: 3px solid var(--red); }
.metric-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 1rem;
  text-align: center;
}
.metric-card .metric-value { font-size: 1.5rem; font-weight: 700; }
.metric-card .metric-label { font-size: 0.8rem; color: var(--fg-muted); margin-top: 0.25rem; }
.pqs-bar {
  display: inline-block;
  width: 60px;
  height: 8px;
  background: var(--border);
  border-radius: 4px;
  overflow: hidden;
  vertical-align: middle;
  margin-right: 0.5rem;
}
.pqs-bar-fill { height: 100%; border-radius: 4px; }
.trend-up { color: var(--green); }
.trend-down { color: var(--red); }
.waste-cell { color: var(--fg-muted); }
.waste-high { color: var(--red); }
.waste-mid { color: var(--yellow); }
.iter-good { color: var(--green); }
.iter-mid { color: var(--yellow); }
.iter-low { color: var(--red); }
.chart-container { margin: 1rem 0; }
.back-link { font-size: 0.85rem; margin-bottom: 1rem; display: inline-block; }
.turn-row-even { background: rgba(22, 27, 34, 0.5); }
.phase-bar {
  display: inline-block;
  height: 6px;
  border-radius: 3px;
  vertical-align: middle;
}
.empty { color: var(--fg-muted); font-style: italic; padding: 2rem; text-align: center; }
.prompt-cell { white-space: normal; max-width: 300px; overflow: hidden; text-overflow: ellipsis; }
</style>
</head>
<body>
<nav>
  <a href="/">ccretro</a>
  <a href="/">Dashboard</a>
  <a href="/plans">Plans</a>
</nav>
${content}
<script src="https://unpkg.com/uplot@1.6.31/dist/uPlot.iife.min.js"><\/script>
${scripts}
</body>
</html>`;
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function pqsColor(pqs: number): string {
  if (pqs >= 75) return "var(--green)";
  if (pqs >= 50) return "var(--yellow)";
  if (pqs >= 25) return "var(--orange)";
  return "var(--red)";
}

function pqsBar(pqs: number): string {
  const color = pqsColor(pqs);
  const pct = Math.min(100, Math.max(0, pqs));
  return `<span class="pqs-bar"><span class="pqs-bar-fill" style="width:${pct}%;background:${color}"></span></span>${pqs}`;
}

function wasteClass(rate: number): string {
  if (rate >= 0.2) return "waste-high";
  if (rate >= 0.1) return "waste-mid";
  return "waste-cell";
}

function iterClass(ratio: number): string {
  if (ratio >= 0.9) return "iter-good";
  if (ratio >= 0.7) return "iter-mid";
  return "iter-low";
}

function patternBadge(pattern: string): string {
  return `<span class="badge badge-${pattern}">${pattern}</span>`;
}

function patternColor(p: string): string {
  const colors: Record<string, string> = {
    stable: '#3fb950',
    warmup: '#d29922',
    fatigue: '#f85149',
    volatile: '#bc8cff',
    recovery: '#58a6ff',
    crash: '#f85149',
    mixed: '#8b949e',
    unknown: '#484f58',
  };
  return colors[p] ?? '#484f58';
}

function formatDate(iso: string | null): string {
  if (!iso) return "\u2014";
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function formatCost(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

function renderContextEfficiency(analysis: SessionAnalysis): string {
  const ce = analysis.contextEfficiency;
  if (!ce) return "";

  const scoreColor = ce.budgetScore >= 80 ? "var(--green)"
    : ce.budgetScore >= 50 ? "var(--yellow)"
    : "var(--red)";

  const peakPct = (ce.peakContextRatio * 100).toFixed(0);
  const peakBarWidth = Math.min(100, Math.round(ce.peakContextRatio * 100));

  const adviceHtml = ce.advice
    .filter(a => a.severity !== "info")
    .map(a => {
      const color = a.severity === "critical" ? "var(--red)" : "var(--yellow)";
      return `<div style="color:${color};margin-top:0.3rem">${esc(a.message)}</div>`;
    })
    .join("");

  const turnsLeft = ce.estimatedTurnsRemaining !== null && ce.compactionCount === 0
    ? `<span style="color:var(--fg-muted);margin-left:1rem">~${ce.estimatedTurnsRemaining} turns remaining</span>`
    : "";

  return `<h2>Context Budget</h2>
<div class="card">
  <div style="display:flex;align-items:center;gap:1.5rem;flex-wrap:wrap">
    <div>
      <span style="font-size:1.3rem;font-weight:bold;color:${scoreColor}">${ce.budgetScore}</span>
      <span style="color:var(--fg-muted)">/100</span>
    </div>
    <div style="flex:1;min-width:200px">
      <div style="color:var(--fg-muted);font-size:0.85em;margin-bottom:2px">Peak context: ${peakPct}% (turn #${ce.peakTurnIndex})${turnsLeft}</div>
      <div style="background:#21262d;border-radius:3px;height:12px;position:relative">
        <div style="width:${peakBarWidth}%;background:${peakBarWidth >= 90 ? 'var(--red)' : peakBarWidth >= 70 ? 'var(--yellow)' : 'var(--green)'};height:100%;border-radius:3px"></div>
      </div>
    </div>
    <div style="color:var(--fg-muted);font-size:0.85em">
      ${ce.compactionCount > 0 ? `<span style="color:var(--red)">${ce.compactionCount} compaction${ce.compactionCount > 1 ? "s" : ""}</span> | ` : ""}
      ${ce.avgContextGrowthPerTurn > 0 ? `+${ce.avgContextGrowthPerTurn.toLocaleString()} tokens/turn` : ""}
    </div>
  </div>
  ${adviceHtml}
</div>`;
}

function renderTaskSegments(analysis: SessionAnalysis): string {
  const segs = analysis.taskSegments;
  if (!segs || segs.length <= 1) return "";

  const ts = analysis.taskSummary;
  const rows = segs.map((seg) => {
    const m = seg.metrics;
    const boundary = seg.boundaryReason
      ? `<span style="color:var(--fg-muted);font-size:0.85em">${seg.boundaryReason}</span>`
      : "\u2014";
    return `<tr>
  <td>${seg.index + 1}</td>
  <td><span style="font-size:0.85em">${esc(seg.category)}</span></td>
  <td>${m.turnCount}</td>
  <td class="${iterClass(m.iterationRatio)}">${(m.iterationRatio * 100).toFixed(0)}%</td>
  <td>${pqsBar(m.avgPQS)}</td>
  <td>${m.toolErrors}</td>
  <td>${m.durationMinutes}m</td>
  <td>${formatCost(m.estimatedCostUsd)}</td>
  <td>${boundary}</td>
  <td class="prompt-cell" title="${esc(seg.label)}">${esc(seg.label.slice(0, 50))}${seg.label.length > 50 ? "\u2026" : ""}</td>
</tr>`;
  }).join("\n");

  return `<h2>Task Segments</h2>
<div class="card" style="margin-bottom:0.5rem;color:var(--fg-muted);font-size:0.85em">
  ${ts.totalTasks} tasks | Avg ${ts.avgTurnsPerTask} turns/task | Avg iteration ${(ts.avgIterationRatio * 100).toFixed(0)}%${ts.inefficientTasks > 0 ? ` | <span style="color:var(--red)">${ts.inefficientTasks} inefficient</span>` : ""}
</div>
<table>
<thead><tr><th>#</th><th>Type</th><th>Turns</th><th>Iter</th><th>PQS</th><th>Errs</th><th>Time</th><th>Cost</th><th>Boundary</th><th>Prompt</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>`;
}

function renderActionableFeedback(analysis: SessionAnalysis): string {
  const fb = analysis.actionableFeedback;
  if (!fb || fb.actions.length === 0) return "";

  const categoryIcon: Record<string, string> = {
    split_session: "✂️",
    improve_prompt: "✍️",
    reduce_context: "📉",
    switch_model: "🔄",
    avoid_retry: "🎯",
  };

  const categoryLabel: Record<string, string> = {
    split_session: "세션 분할",
    improve_prompt: "프롬프트 개선",
    reduce_context: "컨텍스트 절감",
    switch_model: "모델 전환",
    avoid_retry: "반복 방지",
  };

  const rows = fb.actions.map((item) => {
    const icon = categoryIcon[item.category] ?? "💡";
    const label = categoryLabel[item.category] ?? item.category;
    const savingsHtml = item.savingsUsd > 0
      ? `<span style="color:var(--green);font-weight:600">~$${item.savingsUsd.toFixed(2)}</span>`
      : "";
    const turnsHtml = item.turnsSaved > 0
      ? `<span style="color:var(--accent)">${item.turnsSaved}턴</span>`
      : "";
    const sep = savingsHtml && turnsHtml ? " / " : "";

    return `<div style="display:flex;gap:12px;padding:8px 0;border-bottom:1px solid var(--border)">
  <div style="font-size:1.2rem;width:24px;text-align:center">${icon}</div>
  <div style="flex:1">
    <div style="margin-bottom:2px">
      <span style="font-weight:600;margin-right:6px">${item.priority}.</span>
      <span style="background:var(--surface);border:1px solid var(--border);border-radius:3px;padding:1px 6px;font-size:0.8em">${esc(label)}</span>
      ${savingsHtml || turnsHtml ? `<span style="margin-left:8px">${savingsHtml}${sep}${turnsHtml}</span>` : ""}
    </div>
    <div>${esc(item.action)}</div>
    <div style="color:var(--fg-muted);font-size:0.85em;margin-top:2px">근거: ${esc(item.evidence)}</div>
  </div>
</div>`;
  }).join("\n");

  const savingsColor = fb.totalSavingsUsd > 1 ? "var(--green)" : "var(--fg)";

  return `<h2>Action Items</h2>
<div class="card">
  <div style="display:flex;gap:1.5rem;margin-bottom:0.75rem;align-items:center">
    <div>
      <span style="font-size:1.2rem;font-weight:700;color:${savingsColor}">~$${fb.totalSavingsUsd.toFixed(2)}</span>
      <span style="color:var(--fg-muted);font-size:0.85em"> potential savings</span>
    </div>
    ${fb.totalTurnsSaved > 0 ? `<div>
      <span style="font-size:1.2rem;font-weight:700;color:var(--accent)">${fb.totalTurnsSaved}</span>
      <span style="color:var(--fg-muted);font-size:0.85em"> turns saveable</span>
    </div>` : ""}
  </div>
  ${rows}
  <div style="margin-top:0.75rem;padding-top:0.5rem;border-top:1px solid var(--border);color:var(--fg-muted);font-size:0.9em">
    ${esc(fb.verdict)}
  </div>
</div>`;
}

function renderAntiPatterns(analysis: SessionAnalysis): string {
  const aps = analysis.waste.antiPatterns;
  if (!aps || aps.length === 0) return "";

  const severityColor = (s: string) =>
    s === "high" ? "var(--red)" : s === "medium" ? "var(--yellow)" : "var(--fg-muted)";

  const typeLabel: Record<string, string> = {
    shotgun_debugging: "Shotgun Debugging",
    context_stuffing: "Context Stuffing",
    premature_session: "Premature Session",
    blind_retry: "Blind Retry",
    model_mismatch: "Model Mismatch",
  };

  const rows = aps.map((ap) => `<tr>
  <td style="color:${severityColor(ap.severity)};font-weight:600">${ap.severity.toUpperCase()}</td>
  <td><strong>${esc(typeLabel[ap.type] ?? ap.type)}</strong></td>
  <td>${esc(ap.description)}</td>
  <td style="color:var(--fg-muted);font-size:0.9em">${esc(ap.suggestion)}</td>
</tr>`).join("\n");

  return `<h2>Anti-patterns</h2>
<table>
<thead><tr><th>Severity</th><th>Type</th><th>Description</th><th>Suggestion</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>`;
}

function renderCategoryBreakdown(analysis: SessionAnalysis): string {
  const breakdown = analysis.summary.categoryBreakdown;
  if (!breakdown || breakdown.length === 0) return "";

  const rows = breakdown.map((cb) => {
    const normColor = cb.avgNormalizedPQS >= 110 ? "var(--green)"
      : cb.avgNormalizedPQS <= 90 ? "var(--red)"
      : "var(--fg)";
    const normBarWidth = Math.min(100, Math.round(cb.avgNormalizedPQS * 0.6));
    const arrow = cb.avgNormalizedPQS >= 110 ? " ↑" : cb.avgNormalizedPQS <= 90 ? " ↓" : "";
    return `<tr>
  <td><strong>${esc(cb.category)}</strong></td>
  <td>${cb.count}</td>
  <td>${pqsBar(cb.avgPQS)}</td>
  <td style="color:var(--fg-muted)">${cb.baseline}</td>
  <td>
    <div style="display:flex;align-items:center;gap:6px">
      <div style="width:80px;background:#21262d;border-radius:3px;height:8px">
        <div style="width:${normBarWidth}%;background:${normColor};height:100%;border-radius:3px"></div>
      </div>
      <span style="color:${normColor};font-weight:600">${cb.avgNormalizedPQS}%${arrow}</span>
    </div>
  </td>
</tr>`;
  }).join("\n");

  return `<h2>Category Performance</h2>
<div class="card" style="margin-bottom:0.5rem;color:var(--fg-muted);font-size:0.85em">
  PQS normalised against category-specific baselines. 100% = meeting expectations.
</div>
<table>
<thead><tr><th>Category</th><th>Turns</th><th>Avg PQS</th><th>Baseline</th><th>Normalized</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>`;
}

function shortPath(path: string): string {
  const parts = path.split("/");
  return parts.length > 3 ? ".../" + parts.slice(-2).join("/") : path;
}

// ─── Dashboard ────────────────────────────────────────────

interface ProjectData {
  info: ProjectInfo;
  aggregation: ProjectAggregation | null;
}

export function renderDashboard(projects: ProjectData[]): string {
  const sorted = [...projects].sort((a, b) => (b.info.sessionCount ?? 0) - (a.info.sessionCount ?? 0));

  let totalSessions = 0;
  let totalCost = 0;
  let pqsSum = 0;
  let pqsCount = 0;

  for (const p of sorted) {
    totalSessions += p.info.sessionCount;
    if (p.aggregation) {
      totalCost += p.aggregation.totalCostUsd;
      pqsSum += p.aggregation.avgPQS * p.aggregation.sessionCount;
      pqsCount += p.aggregation.sessionCount;
    }
  }

  const avgPQS = pqsCount > 0 ? Math.round((pqsSum / pqsCount) * 10) / 10 : 0;

  const metricsHtml = `
<div class="metrics">
  <div class="metric">
    <div class="metric-value">${sorted.length}</div>
    <div class="metric-label">Projects</div>
  </div>
  <div class="metric">
    <div class="metric-value">${totalSessions}</div>
    <div class="metric-label">Total Sessions</div>
  </div>
  <div class="metric">
    <div class="metric-value">${avgPQS}</div>
    <div class="metric-label">Avg PQS</div>
  </div>
  <div class="metric">
    <div class="metric-value">${formatCost(totalCost)}</div>
    <div class="metric-label">Total Cost</div>
  </div>
</div>`;

  const rows = sorted
    .map((p) => {
      const a = p.aggregation;
      const trendIcon =
        a && a.pqsTrend > 0
          ? `<span class="trend-up">+${a.pqsTrend}</span>`
          : a && a.pqsTrend < 0
            ? `<span class="trend-down">${a.pqsTrend}</span>`
            : "\u2014";
      return `<tr>
  <td><a href="/project/${encodeURIComponent(p.info.encodedName)}">${esc(shortPath(p.info.path))}</a></td>
  <td>${p.info.sessionCount}</td>
  <td>${a ? pqsBar(a.avgPQS) : "\u2014"}</td>
  <td>${trendIcon}</td>
  <td class="${a ? wasteClass(a.overallWasteRate) : ""}">${a ? (a.overallWasteRate * 100).toFixed(1) + "%" : "\u2014"}</td>
  <td>${a ? formatCost(a.totalCostUsd) : "\u2014"}</td>
</tr>`;
    })
    .join("\n");

  const content = `
<h1>Dashboard</h1>
${metricsHtml}
<h2>Projects</h2>
<table>
<thead>
  <tr><th>Project</th><th>Sessions</th><th>Avg PQS</th><th>PQS Trend</th><th>Waste</th><th>Cost</th></tr>
</thead>
<tbody>
${rows || '<tr><td colspan="6" class="empty">No projects found. Run ccretro sync first.</td></tr>'}
</tbody>
</table>`;

  return layout("Dashboard", content);
}

// ─── Project Detail ───────────────────────────────────────

export function renderProjectPage(
  project: ProjectInfo,
  analyses: SessionAnalysis[],
  aggregation: ProjectAggregation | null,
  crossSession?: CrossSessionAnalysis | null,
  sessionMeta?: Map<string, { pattern: string | null; isAnomaly: boolean }>
): string {
  const metricsHtml = aggregation
    ? `
<div class="metrics">
  <div class="metric"><div class="metric-value">${aggregation.sessionCount}</div><div class="metric-label">Sessions</div></div>
  <div class="metric"><div class="metric-value">${aggregation.avgPQS}</div><div class="metric-label">Avg PQS</div></div>
  <div class="metric"><div class="metric-value ${iterClass(aggregation.avgIterationRatio)}">${(aggregation.avgIterationRatio * 100).toFixed(0)}%</div><div class="metric-label">Iteration</div></div>
  <div class="metric"><div class="metric-value">${(aggregation.overallWasteRate * 100).toFixed(1)}%</div><div class="metric-label">Waste Rate</div></div>
  <div class="metric"><div class="metric-value">${(aggregation.overallErrorRate * 100).toFixed(1)}%</div><div class="metric-label">Error Rate</div></div>
  <div class="metric"><div class="metric-value">${aggregation.totalDurationMinutes.toFixed(0)}m</div><div class="metric-label">Total Duration</div></div>
  <div class="metric"><div class="metric-value">${formatCost(aggregation.totalCostUsd)}</div><div class="metric-label">Total Cost</div></div>
</div>`
    : "";

  const crossSessionMetricsHtml = crossSession
    ? `
<div class="metrics">
  <div class="metric-card">
    <div class="metric-value">${crossSession.ewma.current.toFixed(1)}</div>
    <div class="metric-label">EWMA PQS</div>
  </div>
  <div class="metric-card">
    <div class="metric-value">${crossSession.anomalies.total}</div>
    <div class="metric-label">Anomalies</div>
  </div>
</div>`
    : "";

  const weeklyComparisonHtml = crossSession?.weeklyComparison?.deltas
    ? `
<h2>Weekly Comparison</h2>
<div class="card">
<table>
<thead><tr><th>Metric</th><th>This Week</th><th>Last Week</th><th>Delta</th></tr></thead>
<tbody>
  <tr>
    <td>PQS</td>
    <td>${crossSession.weeklyComparison.thisWeek.avgPQS.toFixed(1)}</td>
    <td>${crossSession.weeklyComparison.lastWeek?.avgPQS.toFixed(1) ?? "\u2014"}</td>
    <td style="color:${crossSession.weeklyComparison.deltas.avgPQS > 0 ? 'var(--green)' : 'var(--red)'}">${crossSession.weeklyComparison.deltas.avgPQS > 0 ? '+' : ''}${crossSession.weeklyComparison.deltas.avgPQS.toFixed(1)}</td>
  </tr>
  <tr>
    <td>Waste Rate</td>
    <td>${(crossSession.weeklyComparison.thisWeek.wasteRate * 100).toFixed(1)}%</td>
    <td>${crossSession.weeklyComparison.lastWeek ? (crossSession.weeklyComparison.lastWeek.wasteRate * 100).toFixed(1) + '%' : "\u2014"}</td>
    <td style="color:${crossSession.weeklyComparison.deltas.wasteRate < 0 ? 'var(--green)' : 'var(--red)'}">${crossSession.weeklyComparison.deltas.wasteRate > 0 ? '+' : ''}${(crossSession.weeklyComparison.deltas.wasteRate * 100).toFixed(1)}%</td>
  </tr>
  <tr>
    <td>Error Rate</td>
    <td>${(crossSession.weeklyComparison.thisWeek.errorRate * 100).toFixed(1)}%</td>
    <td>${crossSession.weeklyComparison.lastWeek ? (crossSession.weeklyComparison.lastWeek.errorRate * 100).toFixed(1) + '%' : "\u2014"}</td>
    <td style="color:${crossSession.weeklyComparison.deltas.errorRate < 0 ? 'var(--green)' : 'var(--red)'}">${crossSession.weeklyComparison.deltas.errorRate > 0 ? '+' : ''}${(crossSession.weeklyComparison.deltas.errorRate * 100).toFixed(1)}%</td>
  </tr>
  <tr>
    <td>Cost</td>
    <td>${formatCost(crossSession.weeklyComparison.thisWeek.totalCostUsd)}</td>
    <td>${crossSession.weeklyComparison.lastWeek ? formatCost(crossSession.weeklyComparison.lastWeek.totalCostUsd) : "\u2014"}</td>
    <td style="color:${crossSession.weeklyComparison.deltas.costUsd < 0 ? 'var(--green)' : 'var(--red)'}">${crossSession.weeklyComparison.deltas.costUsd > 0 ? '+' : ''}${formatCost(Math.abs(crossSession.weeklyComparison.deltas.costUsd))}</td>
  </tr>
  <tr>
    <td>Sessions</td>
    <td>${crossSession.weeklyComparison.thisWeek.sessionCount}</td>
    <td>${crossSession.weeklyComparison.lastWeek?.sessionCount ?? "\u2014"}</td>
    <td>${crossSession.weeklyComparison.deltas.sessionCount > 0 ? '+' : ''}${crossSession.weeklyComparison.deltas.sessionCount}</td>
  </tr>
</tbody>
</table>
</div>`
    : "";

  const dailyData = aggregation?.dailyBreakdown ?? [];
  const patternDistributionHtml = crossSession && Object.keys(crossSession.patternDistribution).length > 0
    ? `
<h2>Pattern Distribution</h2>
<div class="card">
${Object.entries(crossSession.patternDistribution)
  .sort((a, b) => b[1] - a[1])
  .map(([p, ratio]) => `
  <div style="margin:4px 0;display:flex;align-items:center;gap:8px">
    <span style="width:80px">${patternBadge(p)}</span>
    <div style="flex:1;background:#21262d;border-radius:3px;height:16px">
      <div style="width:${(ratio * 100).toFixed(0)}%;background:${patternColor(p)};height:100%;border-radius:3px"></div>
    </div>
    <span style="width:40px;text-align:right">${(ratio * 100).toFixed(0)}%</span>
  </div>
`).join("")}
</div>`
    : "";

  const chartDataJson = JSON.stringify({
    dates: dailyData.map((d) => Math.floor(new Date(d.date + "T00:00:00").getTime() / 1000)),
    pqs: dailyData.map((d) => d.avgPQS),
    sessions: dailyData.map((d) => d.sessionCount),
  });

  const rows = analyses
    .map((a) => {
      const wr = a.summary.wasteRate;
      const meta = sessionMeta?.get(a.session.id);
      const rowClass = meta?.isAnomaly ? ' class="anomaly-row"' : '';
      return `<tr${rowClass}>
  <td><a href="/session/${encodeURIComponent(a.session.id)}">${esc(a.session.id.slice(0, 8))}\u2026</a></td>
  <td>${formatDate(a.session.startTime)}</td>
  <td>${a.session.durationMinutes}m</td>
  <td>${a.session.branch ?? "\u2014"}</td>
  <td>${pqsBar(a.summary.avgPQS)}</td>
  <td class="${iterClass(a.summary.iterationRatio)}">${(a.summary.iterationRatio * 100).toFixed(0)}%</td>
  <td class="${wasteClass(wr)}">${(wr * 100).toFixed(1)}%</td>
  <td>${(a.summary.errorRate * 100).toFixed(1)}%</td>
  <td>${a.summary.totalTurns}</td>
  <td>${formatCost(a.tokens.estimatedCostUsd)}</td>
  <td>${meta?.pattern ? patternBadge(meta.pattern) : "\u2014"}</td>
  <td>${meta?.isAnomaly ? '<span style="color:var(--red)">⚠</span>' : ''}</td>
</tr>`;
    })
    .join("\n");

  const topToolsHtml = aggregation?.topTools.length
    ? `<h2>Top Tools</h2><div class="card"><table>
<thead><tr><th>Tool</th><th>Count</th></tr></thead>
<tbody>${aggregation.topTools.map((t) => `<tr><td>${esc(t.name)}</td><td>${t.count}</td></tr>`).join("")}</tbody>
</table></div>`
    : "";

  const content = `
<a href="/" class="back-link">\u2190 Dashboard</a>
<h1>${esc(shortPath(project.path))}</h1>
${metricsHtml}
${crossSessionMetricsHtml}

${weeklyComparisonHtml}
${patternDistributionHtml}

<div class="chart-container" id="daily-chart"></div>

<h2>Sessions</h2>
<table>
<thead>
  <tr><th>ID</th><th>Date</th><th>Duration</th><th>Branch</th><th>PQS</th><th>Iter</th><th>Waste</th><th>Errors</th><th>Turns</th><th>Cost</th><th>Pattern</th><th>Anomaly</th></tr>
</thead>
<tbody>
${rows || '<tr><td colspan="12" class="empty">No sessions found.</td></tr>'}
</tbody>
</table>

${topToolsHtml}`;

  const scripts = `
<script>
(function() {
  var data = ${chartDataJson};
  if (!data.dates.length || typeof uPlot === 'undefined') return;

  var opts = {
    title: "Daily PQS & Sessions",
    width: Math.min(document.getElementById('daily-chart').offsetWidth, 1200),
    height: 250,
    tzDate: function(ts) { return uPlot.tzDate(new Date(ts * 1e3), 'Etc/UTC'); },
    scales: { y: { range: [0, 100] }, sessions: { range: [0, null] } },
    axes: [
      { stroke: '#8b949e', grid: { stroke: '#21262d' } },
      { stroke: '#8b949e', grid: { stroke: '#21262d' }, label: 'PQS' },
      { side: 1, stroke: '#8b949e', grid: { show: false }, label: 'Sessions', scale: 'sessions' },
    ],
    series: [
      {},
      { label: 'Avg PQS', stroke: '#58a6ff', width: 2, fill: 'rgba(88,166,255,0.1)' },
      { label: 'Sessions', stroke: '#3fb950', width: 1, paths: uPlot.paths.bars({ size: [0.6] }), scale: 'sessions', fill: 'rgba(63,185,80,0.3)' },
    ],
  };

  new uPlot(opts, [data.dates, data.pqs, data.sessions], document.getElementById('daily-chart'));
})();
<\/script>`;

  return layout(`Project \u2014 ${shortPath(project.path)}`, content, scripts);
}

// ─── Session Detail ───────────────────────────────────────

export function renderSessionPage(
  analysis: SessionAnalysis,
  patterns: SessionPatternAnalysis | null
): string {
  const s = analysis.session;
  const tok = analysis.tokens;
  const sm = analysis.summary;

  const metricsHtml = `
<div class="metrics">
  <div class="metric"><div class="metric-value">${sm.avgPQS}</div><div class="metric-label">Avg PQS</div></div>
  <div class="metric"><div class="metric-value" style="color:${sm.avgNormalizedPQS >= 110 ? 'var(--green)' : sm.avgNormalizedPQS <= 90 ? 'var(--red)' : 'var(--fg)'}">${sm.avgNormalizedPQS}%</div><div class="metric-label">Normalized PQS</div></div>
  <div class="metric"><div class="metric-value">${sm.totalTurns}</div><div class="metric-label">Turns</div></div>
  <div class="metric"><div class="metric-value ${iterClass(sm.iterationRatio)}">${(sm.iterationRatio * 100).toFixed(0)}%</div><div class="metric-label">Iteration</div></div>
  <div class="metric"><div class="metric-value">${s.durationMinutes}m</div><div class="metric-label">Duration</div></div>
  <div class="metric"><div class="metric-value">${(sm.wasteRate * 100).toFixed(1)}%</div><div class="metric-label">Waste Rate</div></div>
  <div class="metric"><div class="metric-value">${(sm.errorRate * 100).toFixed(1)}%</div><div class="metric-label">Error Rate</div></div>
  <div class="metric"><div class="metric-value">${formatCost(tok.estimatedCostUsd)}</div><div class="metric-label">Cost</div></div>
</div>`;

  const patternHtml = patterns
    ? `<div class="card">
  <strong>Pattern:</strong> ${patternBadge(patterns.pattern)}
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <strong>Baseline PQS:</strong> ${patterns.baselinePQS}
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <strong>Dips:</strong> ${patterns.dips.length}
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <strong>Correction Clusters:</strong> ${patterns.correctionClusters.length}
</div>`
    : "";

  const phasesHtml = patterns?.phases.length
    ? `<h2>Phases</h2><div class="card"><table>
<thead><tr><th>Phase</th><th>Turns</th><th>Avg PQS</th><th>Min</th><th>Max</th><th>StdDev</th><th></th></tr></thead>
<tbody>${patterns.phases
        .map((p) => {
          const width = Math.round(p.avgPQS * 1.2);
          return `<tr>
  <td><strong>${p.phase}</strong></td>
  <td>${p.turnRange[0]}\u2013${p.turnRange[1]}</td>
  <td>${p.avgPQS}</td>
  <td>${p.minPQS}</td>
  <td>${p.maxPQS}</td>
  <td>${p.stddev}</td>
  <td><span class="phase-bar" style="width:${width}px;background:${pqsColor(p.avgPQS)}"></span></td>
</tr>`;
        })
        .join("")}</tbody></table></div>`
    : "";

  const turnPQS = analysis.turns.map((t) => t.structuralPQS.total);
  const turnIndices = analysis.turns.map((_, i) => i);
  const maData = patterns?.movingAverage.map((m) => m.ma5) ?? [];
  const hasMa = maData.length > 0;
  const ctxData = analysis.turns.map((t) => Math.round(t.contextRatio * 100));
  const hasCtx = ctxData.some((v) => v > 0);
  const chartDataJson = JSON.stringify({ indices: turnIndices, pqs: turnPQS, ma: maData, ctx: ctxData });

  const turnsRows = analysis.turns
    .map((turn, i) => {
      const prompt = turn.promptText
        ? esc(turn.promptText.slice(0, 80)) + (turn.promptText.length > 80 ? "\u2026" : "")
        : "\u2014";
      const normColor = turn.normalizedPQS >= 110 ? "var(--green)"
        : turn.normalizedPQS <= 90 ? "var(--red)"
        : "var(--fg-muted)";
      return `<tr class="${i % 2 === 0 ? "turn-row-even" : ""}">
  <td>${turn.index}</td>
  <td><span style="font-size:0.85em;color:var(--fg-muted)">${esc(turn.category)}</span></td>
  <td>${pqsBar(turn.structuralPQS.total)}</td>
  <td style="color:${normColor}">${turn.normalizedPQS}%</td>
  <td>${turn.structuralPQS.firstAttemptSuccess}</td>
  <td>${turn.structuralPQS.scopeEfficiency}</td>
  <td>${turn.structuralPQS.errorAvoidance}</td>
  <td>${turn.structuralPQS.completion}</td>
  <td>${turn.toolErrors}</td>
  <td>${turn.corrections}</td>
  <td>${Math.round(turn.contextRatio * 100)}%</td>
  <td class="prompt-cell" title="${esc(turn.promptText ?? "")}">${prompt}</td>
</tr>`;
    })
    .join("\n");

  const w = analysis.waste;
  const wasteItems: string[] = [];
  if (w.errorRetryLoops.length > 0) {
    wasteItems.push(
      `<strong>Error Retry Loops (${w.errorRetryLoops.length}):</strong><ul>${w.errorRetryLoops
        .map((l) => `<li>Tool: ${esc(l.tool)}, ${l.errorCount} errors, ${l.wasteTokens} tokens wasted</li>`)
        .join("")}</ul>`
    );
  }
  if (w.corrections.length > 0) {
    wasteItems.push(
      `<strong>Correction Chains (${w.corrections.length}):</strong><ul>${w.corrections
        .map((c) => `<li>Turn ${c.turnIndex}: ${esc(c.triggerWords.join(", "))}</li>`)
        .join("")}</ul>`
    );
  }
  if (w.duplicatePrompts.length > 0) {
    wasteItems.push(
      `<strong>Duplicate Prompts (${w.duplicatePrompts.length}):</strong><ul>${w.duplicatePrompts
        .map((d) => `<li>Turns ${d.turnA}\u2194${d.turnB} (similarity ${(d.similarity * 100).toFixed(0)}%)</li>`)
        .join("")}</ul>`
    );
  }
  if (w.inefficientTools.length > 0) {
    wasteItems.push(
      `<strong>Inefficient Tools (${w.inefficientTools.length}):</strong><ul>${w.inefficientTools
        .map((t) => `<li>Turn ${t.turnIndex}: ${esc(t.tool)} \u2014 ${esc(t.suggestion)}</li>`)
        .join("")}</ul>`
    );
  }

  const wasteHtml = wasteItems.length
    ? `<h2>Waste Report</h2><div class="card">${wasteItems.join("")}</div>`
    : "";

  const dipsHtml = patterns?.dips.length
    ? `<h2>PQS Dips</h2><div class="card"><table>
<thead><tr><th>Turn</th><th>Before</th><th>After</th><th>Drop</th><th>Causes</th><th>Prompt</th></tr></thead>
<tbody>${patterns.dips
        .map(
          (d) => `<tr>
  <td>${d.turnIndex}</td>
  <td>${d.pqsBefore}</td>
  <td>${d.pqsAt}</td>
  <td class="waste-high">-${d.drop}</td>
  <td>${d.causes.map((c) => `${c.component}(${c.delta})`).join(", ")}</td>
  <td class="prompt-cell" title="${esc(d.promptSnippet)}">${esc(d.promptSnippet.slice(0, 50))}${d.promptSnippet.length > 50 ? "\u2026" : ""}</td>
</tr>`
        )
        .join("")}</tbody></table></div>`
    : "";

  const tokenHtml = `
<div class="card">
  <strong>Tokens:</strong> ${tok.input.toLocaleString()} in / ${tok.output.toLocaleString()} out
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <strong>Cache:</strong> ${(tok.cacheHitRate * 100).toFixed(1)}% hit (${tok.cacheRead.toLocaleString()} read / ${tok.cacheCreation.toLocaleString()} create)
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <strong>Branch:</strong> ${s.branch ?? "\u2014"}
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <strong>Model:</strong> ${s.model ?? "\u2014"}
</div>`;

  const content = `
<a href="javascript:history.back()" class="back-link">\u2190 Back</a>
<h1>Session ${esc(s.id.slice(0, 12))}\u2026</h1>
<p style="color:var(--fg-muted)">${formatDate(s.startTime)} \u2014 ${formatDate(s.endTime)}</p>

${metricsHtml}
${tokenHtml}
${patternHtml}

<div class="chart-container" id="pqs-chart"></div>

${phasesHtml}
${renderContextEfficiency(analysis)}
${renderCategoryBreakdown(analysis)}
${renderActionableFeedback(analysis)}
${renderAntiPatterns(analysis)}
${dipsHtml}
${wasteHtml}
${renderTaskSegments(analysis)}

<h2>Turns</h2>
<table>
<thead>
  <tr><th>#</th><th>Cat</th><th>PQS</th><th>Norm</th><th>1st</th><th>Eff</th><th>Err</th><th>Cmp</th><th>ToolErr</th><th>Corr</th><th>Ctx</th><th>Prompt</th></tr>
</thead>
<tbody>
${turnsRows}
</tbody>
</table>`;

  const maSeries = hasMa ? `{ label: 'MA(5)', stroke: '#d29922', width: 1.5, dash: [5, 3] },` : "";
  const maPlotData = hasMa ? ", data.ma" : "";
  const ctxSeries = hasCtx ? `{ label: 'Context %', stroke: '#f85149', width: 1, dash: [3, 3], scale: 'ctx', fill: 'rgba(248,81,73,0.05)' },` : "";
  const ctxPlotData = hasCtx ? ", data.ctx" : "";
  const ctxAxis = hasCtx ? `{ side: 1, stroke: '#8b949e', grid: { show: false }, label: 'Context %', scale: 'ctx' },` : "";
  const ctxScale = hasCtx ? `ctx: { range: [0, 100] },` : "";

  const scripts = `
<script>
(function() {
  var data = ${chartDataJson};
  if (!data.indices.length || typeof uPlot === 'undefined') return;

  var opts = {
    title: "Turn-by-Turn PQS & Context Usage",
    width: Math.min(document.getElementById('pqs-chart').offsetWidth, 1200),
    height: 250,
    scales: { x: { time: false }, y: { range: [0, 100] }, ${ctxScale} },
    axes: [
      { stroke: '#8b949e', grid: { stroke: '#21262d' }, label: 'Turn' },
      { stroke: '#8b949e', grid: { stroke: '#21262d' }, label: 'PQS' },
      ${ctxAxis}
    ],
    series: [
      { label: 'Turn' },
      { label: 'PQS', stroke: '#58a6ff', width: 2, points: { size: 4, fill: '#58a6ff' } },
      ${maSeries}
      ${ctxSeries}
    ],
  };

  var plotData = [data.indices, data.pqs${maPlotData}${ctxPlotData}];
  new uPlot(opts, plotData, document.getElementById('pqs-chart'));
})();
<\/script>`;

  return layout(`Session \u2014 ${s.id.slice(0, 12)}`, content, scripts);
}

// ─── Plans List ──────────────────────────────────────────

export function renderPlansPage(plans: PlanEntry[]): string {
  const rows = plans
    .map((p) => {
      const date = new Date(p.mtimeMs);
      const dateStr = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
      const sizeKb = (p.sizeBytes / 1024).toFixed(1);
      return `<tr>
  <td><a href="/plan/${encodeURIComponent(p.filename)}">${esc(p.title ?? p.filename)}</a></td>
  <td style="color:var(--fg-muted);font-size:0.85em">${esc(p.summary ?? "")}</td>
  <td style="color:var(--fg-muted);font-size:0.85em">${esc(p.filename)}</td>
  <td>${dateStr}</td>
  <td>${sizeKb} KB</td>
</tr>`;
    })
    .join("\n");

  const content = `
<h1>Plans</h1>
<p style="color:var(--fg-muted);margin-bottom:1rem">${plans.length} plan documents in ~/.claude/plans/</p>
<table>
<thead>
  <tr><th>Title</th><th>Summary</th><th>Filename</th><th>Modified</th><th>Size</th></tr>
</thead>
<tbody>
${rows || '<tr><td colspan="5" class="empty">No plan documents found.</td></tr>'}
</tbody>
</table>`;

  return layout("Plans", content);
}

// ─── Plan Detail ─────────────────────────────────────────

export function renderPlanDetailPage(
  filename: string,
  title: string | null,
  summary: string | null,
  content: string,
  mtimeMs: number | null
): string {
  const dateStr = mtimeMs
    ? formatDate(new Date(mtimeMs).toISOString())
    : "\u2014";

  // Escape content for safe embedding in JSON
  const contentJson = JSON.stringify(content);

  const pageContent = `
<a href="/plans" class="back-link">\u2190 Plans</a>
<h1>${esc(title ?? filename)}</h1>
${summary ? `<p style="color:var(--fg-muted);margin-bottom:0.5rem">${esc(summary)}</p>` : ""}
<p style="color:var(--fg-muted);font-size:0.85em;margin-bottom:1.5rem">${esc(filename)} \u2014 ${dateStr}</p>
<div id="md-content" class="card" style="line-height:1.7"></div>`;

  const scripts = `
<script src="https://unpkg.com/marked/marked.min.js"><\/script>
<script>
(function() {
  var raw = ${contentJson};
  var el = document.getElementById('md-content');
  if (typeof marked !== 'undefined') {
    el.innerHTML = marked.parse(raw);
  } else {
    el.innerHTML = '<pre>' + raw.replace(/&/g,'&amp;').replace(/</g,'&lt;') + '</pre>';
  }
})();
<\/script>`;

  return layout(`Plan \u2014 ${title ?? filename}`, pageContent, scripts);
}
