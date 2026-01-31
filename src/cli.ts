#!/usr/bin/env node

import {
  listProjects,
  listSessionFiles,
  findSessionFile,
} from "./parser/project-discovery.js";
import { readAllRecords } from "./parser/session-reader.js";
import { analyzeSession, type SessionAnalysis } from "./analysis/session-analyzer.js";
import { syncProject, getProjectAnalyses, getCacheStats, clearCache, syncPlans } from "./cache/cache-manager.js";
import { aggregateProject, type ProjectAggregation } from "./analysis/project-aggregator.js";
import { closeDb, getDb, getDbPath } from "./cache/db.js";
import { stat } from "node:fs/promises";
import type { AssistantRecord } from "./parser/session-types.js";
import {
  analyzeSessionPatterns,
  type SessionPatternAnalysis,
  type PromptCategory,
} from "./analysis/session-pattern-analyzer.js";
import { getCrossSessionAnalysis, type CrossSessionAnalysis } from "./analysis/cross-session-analyzer.js";
import { startServer } from "./server/http-server.js";
import { buildCoachingData, type SessionCoachingData } from "./analysis/prompt-coach.js";

const args = process.argv.slice(2);
const command = args[0];

function getFlag(name: string): string | undefined {
  const idx = args.indexOf(`--${name}`);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function hasFlag(name: string): boolean {
  return args.includes(`--${name}`);
}

const isJson = hasFlag("json");

async function main() {
  try {
    switch (command) {
      case "list-projects":
        await cmdListProjects();
        break;
      case "list-sessions":
        await cmdListSessions();
        break;
      case "analyze":
        await cmdAnalyze();
        break;
      case "sync":
        await cmdSync();
        break;
      case "aggregate":
        await cmdAggregate();
        break;
      case "cache-status":
        await cmdCacheStatus();
        break;
      case "cache-clear":
        await cmdCacheClear();
        break;
      case "patterns":
        await cmdPatterns();
        break;
      case "anomalies":
        await cmdAnomalies();
        break;
      case "coach":
        await cmdCoach();
        break;
      case "serve":
        await cmdServe();
        break;
      case "help":
      case "--help":
      case "-h":
      case undefined:
        printHelp();
        break;
      default:
        console.error(`Unknown command: ${command}`);
        printHelp();
        process.exit(1);
    }
  } finally {
    await closeDb();
  }
}

function printHelp() {
  console.log(`retro-claude — Claude Code retrospective analysis tool

Commands:
  list-projects                    List all Claude Code projects
  list-sessions --project <path>   List sessions for a project
  analyze --session <id>           Analyze a specific session
  analyze --project <path>         Analyze recent sessions in a project
  patterns --session <id>          Analyze intra-session PQS patterns
  patterns --project <path>        Analyze patterns for recent sessions
  anomalies --project <path>       Show anomalous sessions (z-score outliers)
  coach --session <id>             Analyze prompt quality and get coaching data
  coach --project <path>           Coach recent sessions
  sync --project <path>            Sync project sessions to cache
  aggregate --project <path>       Aggregate project-level statistics
  serve                            Start local web dashboard
  cache-status                     Show cache statistics
  cache-clear                      Clear the cache

Options:
  --json         Output as JSON
  --since <date> Filter sessions from this date (ISO format)
  --limit <n>    Limit number of results
  --no-cache     Skip cache (re-analyze from JSONL)
  --port <n>     Port for serve command (default: 3000)
  --host <addr>  Host for serve command (default: 127.0.0.1)
  --help         Show this help
`);
}

async function cmdListProjects() {
  const projects = await listProjects();

  if (isJson) {
    const output = await Promise.all(
      projects.map(async (p) => {
        const sessions = await listSessionFiles(p.encodedName);
        let firstDate: string | null = null;
        let lastDate: string | null = null;

        if (sessions.length > 0) {
          for (const s of [sessions[0], sessions[sessions.length - 1]]) {
            const records = await readAllRecords(s.filePath);
            const timestamps = records
              .filter((r) => "timestamp" in r && r.timestamp)
              .map((r) => (r as { timestamp: string }).timestamp)
              .sort();
            if (timestamps.length > 0) {
              if (!firstDate || timestamps[0] < firstDate)
                firstDate = timestamps[0];
              if (!lastDate || timestamps[timestamps.length - 1] > lastDate)
                lastDate = timestamps[timestamps.length - 1];
            }
          }
        }

        return {
          path: p.path,
          encodedName: p.encodedName,
          sessionCount: p.sessionCount,
          firstDate,
          lastDate,
        };
      })
    );
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log(`Found ${projects.length} projects:\n`);
    for (const p of projects) {
      console.log(`  ${p.path} (${p.sessionCount} sessions)`);
    }
  }
}

async function cmdListSessions() {
  const project = getFlag("project");
  const since = getFlag("since");
  const limitStr = getFlag("limit");
  const limit = limitStr ? parseInt(limitStr, 10) : undefined;

  if (!project) {
    console.error("Error: --project <path> is required");
    process.exit(1);
  }

  const sessions = await listSessionFiles(project);

  const enriched = await Promise.all(
    sessions.map(async (s) => {
      const records = await readAllRecords(s.filePath);
      const timestamps = records
        .filter((r) => "timestamp" in r && r.timestamp)
        .map((r) => new Date((r as { timestamp: string }).timestamp))
        .sort((a, b) => a.getTime() - b.getTime());

      const start = timestamps[0] ?? null;
      const end = timestamps[timestamps.length - 1] ?? null;
      const durationMin =
        start && end
          ? Math.round(((end.getTime() - start.getTime()) / 60000) * 10) / 10
          : 0;

      let inputTokens = 0;
      let outputTokens = 0;
      let cacheRead = 0;
      let cacheCreate = 0;
      let messageCount = 0;
      let model: string | null = null;
      let branch: string | null = null;

      for (const rec of records) {
        if (rec.type === "user" || rec.type === "assistant") messageCount++;
        if (rec.type === "assistant") {
          const asst = rec as AssistantRecord;
          const u = asst.message.usage;
          if (u) {
            inputTokens += u.input_tokens ?? 0;
            outputTokens += u.output_tokens ?? 0;
            cacheRead += u.cache_read_input_tokens ?? 0;
            cacheCreate += u.cache_creation_input_tokens ?? 0;
          }
          if (asst.message.model) model = asst.message.model;
        }
        if ("gitBranch" in rec && rec.gitBranch) {
          branch = rec.gitBranch as string;
        }
      }

      const totalInput = inputTokens + cacheCreate + cacheRead;
      const cacheHitRate = totalInput > 0 ? cacheRead / totalInput : 0;

      return {
        sessionId: s.sessionId,
        start: start?.toISOString() ?? null,
        end: end?.toISOString() ?? null,
        durationMin,
        messageCount,
        inputTokens,
        outputTokens,
        cacheHitRate: Math.round(cacheHitRate * 1000) / 1000,
        model,
        gitBranch: branch,
      };
    })
  );

  let filtered = enriched;
  if (since) {
    const sinceDate = new Date(since);
    filtered = enriched.filter(
      (s) => s.start && new Date(s.start) >= sinceDate
    );
  }

  filtered.sort((a, b) => {
    if (!a.start) return 1;
    if (!b.start) return -1;
    return new Date(b.start).getTime() - new Date(a.start).getTime();
  });

  if (limit && limit > 0) {
    filtered = filtered.slice(0, limit);
  }

  if (isJson) {
    console.log(JSON.stringify(filtered, null, 2));
  } else {
    console.log(`Found ${filtered.length} sessions:\n`);
    for (const s of filtered) {
      const date = s.start ? new Date(s.start).toLocaleDateString() : "?";
      const branch = s.gitBranch ? ` [${s.gitBranch}]` : "";
      console.log(
        `  ${s.sessionId} | ${date} | ${s.durationMin}min | ${s.messageCount} msgs | ${s.outputTokens} out tokens${branch}`
      );
    }
  }
}

async function cmdAnalyze() {
  const sessionId = getFlag("session");
  const project = getFlag("project");
  const since = getFlag("since");
  const limitStr = getFlag("limit");
  const limit = limitStr ? parseInt(limitStr, 10) : undefined;
  const noCache = hasFlag("no-cache");

  if (sessionId) {
    // Single session analysis
    const found = await findSessionFile(sessionId);
    if (!found) {
      console.error(`Session not found: ${sessionId}`);
      process.exit(1);
    }

    const records = await readAllRecords(found.filePath);
    const analysis = analyzeSession(records, sessionId, found.project.path);

    if (isJson) {
      console.log(JSON.stringify(analysis, null, 2));
    } else {
      printSessionAnalysis(analysis);
    }
  } else if (project) {
    if (!noCache) {
      // Sync project to cache first
      const syncResult = await syncProject(project, {
        since,
        onProgress: (msg) => {
          if (!isJson) process.stderr.write(`\r${msg}`);
        },
      });

      if (!isJson && syncResult.indexed > 0) {
        process.stderr.write(
          `\rSynced: ${syncResult.indexed} new, ${syncResult.cached} cached, ${syncResult.removed} removed\n`
        );
      }

      // Fetch from cache
      const analyses = await getProjectAnalyses(project, { since, limit });

      if (isJson) {
        console.log(JSON.stringify(analyses, null, 2));
      } else {
        for (const a of analyses) {
          printSessionAnalysis(a);
          console.log("\n---\n");
        }
      }
    } else {
      // No-cache mode: parse from JSONL directly (original behavior)
      const sessions = await listSessionFiles(project);
      const analyses: SessionAnalysis[] = [];

      for (const s of sessions) {
        const records = await readAllRecords(s.filePath);
        const timestamps = records
          .filter((r) => "timestamp" in r && r.timestamp)
          .map((r) => (r as { timestamp: string }).timestamp)
          .sort();

        if (since && timestamps.length > 0) {
          const sessionStart = new Date(timestamps[0]);
          if (sessionStart < new Date(since)) continue;
        }

        const analysis = analyzeSession(records, s.sessionId, project);
        analyses.push(analysis);
      }

      analyses.sort(
        (a, b) =>
          new Date(b.session.startTime).getTime() -
          new Date(a.session.startTime).getTime()
      );

      const limited = limit ? analyses.slice(0, limit) : analyses;

      if (isJson) {
        console.log(JSON.stringify(limited, null, 2));
      } else {
        for (const a of limited) {
          printSessionAnalysis(a);
          console.log("\n---\n");
        }
      }
    }
  } else {
    console.error("Error: --session <id> or --project <path> is required");
    process.exit(1);
  }
}

async function cmdSync() {
  const project = getFlag("project");
  if (!project) {
    console.error("Error: --project <path> is required");
    process.exit(1);
  }

  const since = getFlag("since");
  const result = await syncProject(project, {
    since,
    onProgress: (msg) => process.stderr.write(`\r${msg}`),
  });

  process.stderr.write("\r");

  if (isJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Sync complete:`);
    console.log(`  Total: ${result.total} sessions`);
    console.log(`  Cached (unchanged): ${result.cached}`);
    console.log(`  Indexed (new/updated): ${result.indexed}`);
    console.log(`  Removed (deleted): ${result.removed}`);
    if (result.errors > 0) {
      console.log(`  Errors: ${result.errors}`);
    }
  }
}

async function cmdAggregate() {
  const project = getFlag("project");
  if (!project) {
    console.error("Error: --project <path> is required");
    process.exit(1);
  }

  const since = getFlag("since");

  // Sync first
  await syncProject(project, {
    since,
    onProgress: (msg) => {
      if (!isJson) process.stderr.write(`\r${msg}`);
    },
  });
  if (!isJson) process.stderr.write("\r");

  // Resolve project path for aggregation
  const projects = await listProjects();
  const projectInfo = projects.find(
    (p) =>
      p.path === project ||
      p.encodedName === project ||
      p.path.endsWith(project)
  );
  const resolvedPath = projectInfo?.path ?? project;

  const aggregation = await aggregateProject(resolvedPath, { since });

  if (!aggregation) {
    console.error("No data found for project");
    process.exit(1);
  }

  if (isJson) {
    const db = await getDb();
    const crossSession = getCrossSessionAnalysis(db, resolvedPath);
    console.log(JSON.stringify({ ...aggregation, crossSessionAnalytics: crossSession }, null, 2));
  } else {
    printAggregation(aggregation);
  }
}

async function cmdCacheStatus() {
  const stats = await getCacheStats();
  const dbPath = getDbPath();

  let dbSize = 0;
  try {
    const s = await stat(dbPath);
    dbSize = s.size;
  } catch {
    // DB doesn't exist yet
  }

  if (isJson) {
    console.log(JSON.stringify({ ...stats, dbPath, dbSizeBytes: dbSize }, null, 2));
  } else {
    console.log(`Cache status:`);
    console.log(`  DB path: ${dbPath}`);
    console.log(`  DB size: ${(dbSize / 1024).toFixed(1)} KB`);
    console.log(`  Sessions: ${stats.totalSessions}`);
    console.log(`  Turns: ${stats.totalTurns}`);
    console.log(`  Tool uses: ${stats.totalToolUses}`);
    if (stats.projects.length > 0) {
      console.log(`  Projects:`);
      for (const p of stats.projects) {
        console.log(`    ${p.path} (${p.sessionCount} sessions)`);
      }
    }
  }
}

async function cmdCacheClear() {
  await clearCache();
  if (isJson) {
    console.log(JSON.stringify({ cleared: true }));
  } else {
    console.log("Cache cleared.");
  }
}

function printSessionAnalysis(a: SessionAnalysis) {
  console.log(`Session: ${a.session.id}`);
  console.log(`Project: ${a.session.project}`);
  console.log(`Branch: ${a.session.branch ?? "n/a"}`);
  console.log(`Duration: ${a.session.durationMinutes} min`);
  console.log(`Model: ${a.session.model ?? "unknown"}`);
  console.log(
    `Tokens: ${a.tokens.input} in / ${a.tokens.output} out / cache hit: ${(a.tokens.cacheHitRate * 100).toFixed(1)}%`
  );
  console.log(`Cost: ~$${a.tokens.estimatedCostUsd}`);
  console.log(`Turns: ${a.summary.totalTurns} | Avg PQS: ${a.summary.avgPQS}`);
  console.log(
    `Waste: ${a.summary.totalWasteTokens} tokens (${(a.summary.wasteRate * 100).toFixed(1)}%)`
  );
  console.log(
    `Error rate: ${(a.summary.errorRate * 100).toFixed(1)}%`
  );
  if (a.summary.topTools.length > 0) {
    console.log(
      `Top tools: ${a.summary.topTools.map((t) => `${t.name}(${t.count})`).join(", ")}`
    );
  }
}

function printAggregation(a: ProjectAggregation) {
  console.log(`\n=== Project Aggregation ===`);
  console.log(`Project: ${a.project}`);
  console.log(`Period: ${a.period.from} ~ ${a.period.to}`);
  console.log(`Sessions: ${a.sessionCount}`);
  console.log(`Total duration: ${a.totalDurationMinutes} min`);
  console.log(`Total cost: ~$${a.totalCostUsd}`);
  console.log(
    `Tokens: ${a.totalTokens.input} in / ${a.totalTokens.output} out / ${a.totalTokens.cacheRead} cache read`
  );
  console.log(`Avg PQS: ${a.avgPQS} (trend: ${a.pqsTrend > 0 ? "+" : ""}${a.pqsTrend}/day)`);
  console.log(
    `Waste: ${a.totalWasteTokens} tokens (${(a.overallWasteRate * 100).toFixed(1)}%)`
  );
  console.log(`Error rate: ${(a.overallErrorRate * 100).toFixed(1)}%`);

  if (a.topTools.length > 0) {
    console.log(`\nTop tools:`);
    for (const t of a.topTools) {
      console.log(`  ${t.name}: ${t.count}`);
    }
  }

  if (a.bestSessions.length > 0) {
    console.log(`\nBest sessions (highest PQS):`);
    for (const s of a.bestSessions) {
      console.log(`  ${s.id} | PQS: ${s.avgPQS} | Waste: ${(s.wasteRate * 100).toFixed(1)}%`);
    }
  }

  if (a.worstSessions.length > 0) {
    console.log(`\nWorst sessions (highest waste):`);
    for (const s of a.worstSessions) {
      console.log(`  ${s.id} | PQS: ${s.avgPQS} | Waste: ${(s.wasteRate * 100).toFixed(1)}%`);
    }
  }

  if (a.dailyBreakdown.length > 0) {
    console.log(`\nDaily breakdown:`);
    for (const d of a.dailyBreakdown) {
      console.log(
        `  ${d.date} | ${d.sessionCount} sessions | ${d.totalTokens} tokens | PQS: ${d.avgPQS} | $${d.costUsd}`
      );
    }
  }
}

async function cmdAnomalies() {
  const project = getFlag("project");
  const since = getFlag("since");

  if (!project) {
    console.error("Error: --project <path> is required");
    process.exit(1);
  }

  await syncProject(project, {
    since,
    onProgress: (msg) => {
      if (!isJson) process.stderr.write(`\r${msg}`);
    },
  });
  if (!isJson) process.stderr.write("\r" + " ".repeat(60) + "\r");

  const db = await getDb();

  // Resolve project path
  const projects = await listProjects();
  const projectInfo = projects.find(
    (p) => p.path === project || p.encodedName === project || p.path.endsWith(project)
  );
  const resolvedPath = projectInfo?.path ?? project;

  const analysis = getCrossSessionAnalysis(db, resolvedPath);
  if (!analysis) {
    console.error("No cross-session analytics available (need synced sessions)");
    process.exit(1);
  }

  if (isJson) {
    console.log(JSON.stringify(analysis, null, 2));
  } else {
    printCrossSessionAnalysis(analysis);
  }
}

function printCrossSessionAnalysis(a: CrossSessionAnalysis) {
  console.log(`Project: ${a.project}`);
  console.log(`Sessions: ${a.sessionCount}`);
  console.log(`EWMA PQS: ${a.ewma.current.toFixed(1)} (mean=${a.ewma.mean.toFixed(1)}, σ=${a.ewma.stddev.toFixed(1)})`);
  console.log(`Waste: mean=${(a.waste.mean * 100).toFixed(1)}% σ=${(a.waste.stddev * 100).toFixed(1)}%`);
  console.log(`Error: mean=${(a.error.mean * 100).toFixed(1)}% σ=${(a.error.stddev * 100).toFixed(1)}%`);

  // Pattern distribution
  console.log(`\nPattern distribution:`);
  for (const [pattern, ratio] of Object.entries(a.patternDistribution).sort((a, b) => b[1] - a[1])) {
    const bar = "█".repeat(Math.round(ratio * 20));
    console.log(`  ${pattern.padEnd(10)} ${bar} ${(ratio * 100).toFixed(0)}%`);
  }

  // Weekly comparison
  if (a.weeklyComparison) {
    const wc = a.weeklyComparison;
    console.log(`\nThis week (${wc.thisWeek.weekStart}):`);
    console.log(`  Sessions: ${wc.thisWeek.sessionCount} | PQS: ${wc.thisWeek.avgPQS.toFixed(1)} | Waste: ${(wc.thisWeek.wasteRate * 100).toFixed(1)}%`);
    if (wc.deltas && wc.lastWeek) {
      console.log(`Last week (${wc.lastWeek.weekStart}):`);
      console.log(`  Sessions: ${wc.lastWeek.sessionCount} | PQS: ${wc.lastWeek.avgPQS.toFixed(1)} | Waste: ${(wc.lastWeek.wasteRate * 100).toFixed(1)}%`);
      const arrow = (v: number) => v > 0 ? `+${v.toFixed(1)}` : v.toFixed(1);
      console.log(`Delta: PQS ${arrow(wc.deltas.avgPQS)} | Waste ${arrow(wc.deltas.wasteRate * 100)}% | Cost ${arrow(wc.deltas.costUsd)}$`);
    }
  }

  // Anomalies
  if (a.anomalies.total > 0) {
    console.log(`\nAnomalous sessions (${a.anomalies.total}):`);
    for (const s of a.anomalies.sessions) {
      const severity = s.severity === "high" ? "!!" : "! ";
      const types = s.anomalyTypes.join(",");
      console.log(`  ${severity} ${s.sessionId.slice(0, 8)} PQS=${s.avgPQS} waste=${(s.wasteRate * 100).toFixed(1)}% [${types}] z(pqs=${s.zScores.pqs.toFixed(1)},waste=${s.zScores.waste.toFixed(1)},err=${s.zScores.error.toFixed(1)}) ${s.pattern ?? ""}`);
    }
  } else {
    console.log(`\nNo anomalous sessions detected.`);
  }

  // Weekly trend
  if (a.weeklyTrend.length > 1) {
    console.log(`\nWeekly PQS trend:`);
    for (const w of a.weeklyTrend) {
      const bar = "█".repeat(Math.round(w.avgPQS / 5));
      console.log(`  ${w.weekStart} ${bar} ${w.avgPQS.toFixed(1)} (${w.sessionCount} sessions, $${w.totalCostUsd.toFixed(2)})`);
    }
  }
}

async function cmdPatterns() {
  const sessionId = getFlag("session");
  const project = getFlag("project");
  const since = getFlag("since");
  const limitStr = getFlag("limit");
  const limit = limitStr ? parseInt(limitStr, 10) : 5;

  if (!sessionId && !project) {
    console.error("Error: --session <id> or --project <path> is required");
    process.exit(1);
  }

  // Ensure cache is populated
  if (project) {
    await syncProject(project, {
      since,
      onProgress: (msg) => {
        if (!isJson) process.stderr.write(`\r${msg}`);
      },
    });
    if (!isJson) process.stderr.write("\r");
  }

  const db = await getDb();

  if (sessionId) {
    // Sync the session's project first if needed
    const found = await findSessionFile(sessionId);
    if (found) {
      await syncProject(found.project.path, {
        onProgress: (msg) => {
          if (!isJson) process.stderr.write(`\r${msg}`);
        },
      });
      if (!isJson) process.stderr.write("\r");
    }

    const result = analyzeSessionPatterns(db, sessionId);
    if (!result) {
      console.error("Session not found or too few turns (need >= 3)");
      process.exit(1);
    }

    if (isJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printPatternAnalysis(result);
    }
  } else if (project) {
    // Get recent sessions from cache
    const projects = await listProjects();
    const projectInfo = projects.find(
      (p) =>
        p.path === project ||
        p.encodedName === project ||
        p.path.endsWith(project)
    );
    const resolvedPath = projectInfo?.path ?? project;

    let query = "SELECT session_id, total_turns FROM sessions WHERE project_path = ?";
    const params: (string | number)[] = [resolvedPath];
    if (since) {
      query += " AND start_time >= ?";
      params.push(since);
    }
    query += " ORDER BY start_time DESC";
    if (limit) {
      query += " LIMIT ?";
      params.push(limit);
    }

    const rows = db.exec(query, params);
    if (!rows[0] || rows[0].values.length === 0) {
      console.error("No sessions found");
      process.exit(1);
    }

    const results: SessionPatternAnalysis[] = [];
    for (const row of rows[0].values) {
      const sid = row[0] as string;
      const result = analyzeSessionPatterns(db, sid);
      if (result) results.push(result);
    }

    if (isJson) {
      console.log(JSON.stringify(results, null, 2));
    } else {
      for (const r of results) {
        printPatternAnalysis(r);
        console.log("\n" + "─".repeat(60) + "\n");
      }

      // Summary across sessions
      if (results.length > 1) {
        const patternCounts = new Map<string, number>();
        for (const r of results) {
          patternCounts.set(r.pattern, (patternCounts.get(r.pattern) ?? 0) + 1);
        }
        console.log("Pattern distribution:");
        for (const [p, c] of [...patternCounts.entries()].sort((a, b) => b[1] - a[1])) {
          const bar = "█".repeat(c);
          console.log(`  ${p.padEnd(10)} ${bar} ${c}`);
        }
      }
    }
  }
}

const CATEGORY_LABELS: Record<string, string> = {
  generation: "generation",
  continuation: "continuation",
  correction: "correction",
  debugging: "debugging",
  exploration: "exploration",
  review: "review",
  refactor: "refactor",
  other: "other",
};

function formatCategoryDist(dist: Partial<Record<PromptCategory, number>>): string {
  return Object.entries(dist)
    .sort((a, b) => (b[1] as number) - (a[1] as number))
    .map(([k, v]) => `${CATEGORY_LABELS[k] ?? k}(${v})`)
    .join(" ");
}

function printPatternAnalysis(a: SessionPatternAnalysis) {
  const patternLabels: Record<string, string> = {
    stable: "Stable — consistent PQS throughout",
    warmup: "Warmup — rough start, improves mid-session",
    fatigue: "Fatigue — degrades toward end",
    volatile: "Volatile — high PQS variance throughout",
    recovery: "Recovery — dips but always bounces back quickly",
    crash: "Crash — late dip with no recovery",
    mixed: "Mixed — no clear single pattern",
  };

  console.log(`Session: ${a.sessionId}`);
  console.log(`Turns: ${a.turnCount} | Baseline PQS: ${a.baselinePQS}`);
  console.log(`Pattern: ${patternLabels[a.pattern] ?? a.pattern}`);

  // Moving average sparkline
  if (a.movingAverage.length > 0) {
    const blocks = ["\u2581", "\u2582", "\u2583", "\u2584", "\u2585", "\u2586", "\u2587", "\u2588"];

    const maValues = a.movingAverage.map((p) => p.ma5);
    const maMin = Math.min(...maValues);
    const maMax = Math.max(...maValues);
    const maRange = maMax - maMin || 1;
    const maSparkline = maValues
      .map((v) => {
        const idx = Math.min(
          blocks.length - 1,
          Math.floor(((v - maMin) / maRange) * (blocks.length - 1))
        );
        return blocks[idx];
      })
      .join("");
    console.log(`MA(5):     ${maSparkline}  (${maMin}~${maMax})`);

    // Context ratio sparkline (from phases → per-turn data not directly available,
    // so we compute from DB query results stored in movingAverage indices)
    // We use phase avgContextRatio for a summary line instead
    if (a.phases.length > 0 && a.phases.some((p) => p.profile.avgContextRatio > 0)) {
      const ctxValues = a.phases.map((p) => p.profile.avgContextRatio);
      const ctxLabels = a.phases.map((p) => {
        const pct = Math.round(p.profile.avgContextRatio * 100);
        const warn = pct >= 80 ? " \u26a0" : "";
        return `${p.phase}=${pct}%${warn}`;
      });
      console.log(`Context:   ${ctxLabels.join(" | ")}`);
    }
  }

  // Phases with profile
  if (a.phases.length > 0) {
    console.log(`\nPhases:`);
    for (const p of a.phases) {
      const catStr = formatCategoryDist(p.profile.categoryDistribution);
      const toolsStr = `tools avg ${p.profile.avgToolCallCount}`;
      const idleStr = p.profile.avgIdleSeconds !== null
        ? ` | idle avg ${p.profile.avgIdleSeconds}s`
        : "";
      const ctxPct = Math.round(p.profile.avgContextRatio * 100);
      const ctxStr = ctxPct > 0 ? ` | ctx avg ${ctxPct}%${ctxPct >= 80 ? " \u26a0" : ""}` : "";
      console.log(
        `  ${p.phase.padEnd(5)} [turn ${p.turnRange[0]}-${p.turnRange[1]}] avg=${p.avgPQS} stddev=${p.stddev}`
      );
      console.log(
        `        ${catStr} | ${toolsStr}${ctxStr}${idleStr}`
      );
    }
  }

  // Dips with reasons
  if (a.dips.length > 0) {
    console.log(`\nDips (${a.dips.length}):`);
    for (const d of a.dips) {
      console.log(`  turn ${d.turnIndex}: ${d.pqsBefore} -> ${d.pqsAt} (drop ${d.drop}) [${d.promptCategory}]`);
      console.log(`    reason: ${d.reason.description}`);
      if (d.reason.evidence.length > 0) {
        console.log(`    evidence: ${d.reason.evidence.join("; ")}`);
      }
      if (d.promptSnippet) {
        console.log(`    prompt: "${d.promptSnippet.slice(0, 80)}..."`);
      }
    }
  }

  // Recoveries
  if (a.recoveries.length > 0) {
    console.log(`\nRecoveries:`);
    for (const r of a.recoveries) {
      if (r.turnsToRecover !== null) {
        console.log(
          `  turn ${r.dipTurnIndex} (PQS ${r.dipPQS}) -> recovered at turn ${r.recoveredTurnIndex} (PQS ${r.recoveredPQS}) in ${r.turnsToRecover} turns`
        );
      } else {
        console.log(
          `  turn ${r.dipTurnIndex} (PQS ${r.dipPQS}) -> never recovered`
        );
      }
    }
  }

  // Correction clusters
  if (a.correctionClusters.length > 0) {
    console.log(`\nCorrection clusters:`);
    for (const c of a.correctionClusters) {
      console.log(
        `  turns ${c.startTurn}-${c.endTurn} (${c.turnCount} turns) | avgPQS=${c.avgPQS} | corrections=${c.totalCorrections} | errors=${c.totalToolErrors}`
      );
    }
  }

  // Insights
  if (a.insights.length > 0) {
    console.log(`\nInsights:`);
    for (const ins of a.insights) {
      console.log(`  * ${ins.description}`);
      console.log(`    -> ${ins.recommendation}`);
    }
  }
}

async function cmdCoach() {
  const sessionId = getFlag("session");
  const project = getFlag("project");
  const since = getFlag("since");
  const limitStr = getFlag("limit");
  const limit = limitStr ? parseInt(limitStr, 10) : 5;

  if (sessionId) {
    // Single session coaching
    const found = await findSessionFile(sessionId);
    if (!found) {
      console.error(`Session not found: ${sessionId}`);
      process.exit(1);
    }

    const records = await readAllRecords(found.filePath);
    const analysis = analyzeSession(records, sessionId, found.project.path);
    const coaching = buildCoachingData(analysis);

    if (isJson) {
      console.log(JSON.stringify(coaching, null, 2));
    } else {
      printCoachingReport(coaching);
    }
  } else if (project) {
    // Sync first
    await syncProject(project, {
      since,
      onProgress: (msg) => {
        if (!isJson) process.stderr.write(`\r${msg}`);
      },
    });
    if (!isJson) process.stderr.write("\r");

    const analyses = await getProjectAnalyses(project, { since, limit });
    const coachings = analyses.map((a) => buildCoachingData(a));

    if (isJson) {
      console.log(JSON.stringify(coachings, null, 2));
    } else {
      for (const c of coachings) {
        printCoachingReport(c);
        console.log("\n" + "─".repeat(60) + "\n");
      }
    }
  } else {
    console.error("Error: --session <id> or --project <path> is required");
    process.exit(1);
  }
}

function printCoachingReport(c: SessionCoachingData) {
  console.log(`Session: ${c.sessionId}`);
  console.log(`Avg PTQS: ${c.avgPTQS}/100 | Avg PQS: ${c.avgStructuralPQS}/100 | Correlation: ${c.correlation}`);

  if (c.habitPatterns.length > 0) {
    console.log(`\nHabit Patterns:`);
    for (const h of c.habitPatterns) {
      console.log(`  [${h.pattern}] freq=${h.frequency} avgPTQS=${h.avgPTQS} avgPQS=${h.avgPQS}`);
      console.log(`    → ${h.suggestion}`);
    }
  }

  if (c.similarPairs.length > 0) {
    console.log(`\nSimilar Prompts, Different Outcomes:`);
    for (const p of c.similarPairs) {
      console.log(`  turn ${p.turnA} vs ${p.turnB} (sim=${p.similarity}) PTQS diff=${p.ptqsDiff} PQS diff=${p.pqsDiff}`);
    }
  }

  console.log(`\nTurn-by-turn:`);
  for (const t of c.turns) {
    const grade =
      t.ptqs.total >= 70 ? "A" :
      t.ptqs.total >= 50 ? "B" :
      t.ptqs.total >= 30 ? "C" : "D";
    const prompt = t.promptText.slice(0, 80).replace(/\n/g, " ");
    console.log(`  [${t.turnIndex}] ${grade} PTQS=${t.ptqs.total} PQS=${t.structuralPQS} gap=${t.gap > 0 ? "+" : ""}${t.gap} [${t.category}]`);
    console.log(`      "${prompt}${t.promptText.length > 80 ? "..." : ""}"`);
    if (t.ptqs.issues.length > 0) {
      for (const issue of t.ptqs.issues) {
        console.log(`      ${issue.severity === "high" ? "!!" : "! "} ${issue.description}`);
      }
    }
  }
}

async function cmdServe() {
  const port = parseInt(getFlag("port") ?? "3000", 10);
  const host = getFlag("host") ?? "127.0.0.1";

  // Sync all projects before starting
  const projects = await listProjects();
  for (const p of projects) {
    process.stderr.write(`Syncing ${p.path}...\r`);
    await syncProject(p.path);
  }
  process.stderr.write("\r" + " ".repeat(60) + "\r");

  // Sync plan documents
  process.stderr.write("Syncing plans...\r");
  const planResult = await syncPlans({
    onProgress: (msg) => process.stderr.write(`${msg}\r`),
  });
  process.stderr.write("\r" + " ".repeat(60) + "\r");
  if (planResult.updated > 0 || planResult.removed > 0) {
    process.stderr.write(
      `Plans: ${planResult.total} total, ${planResult.updated} updated, ${planResult.removed} removed\n`
    );
  }

  await startServer({ port, host });

  // Keep process alive
  await new Promise(() => {});
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
