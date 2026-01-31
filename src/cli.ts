#!/usr/bin/env node

import {
  listProjects,
  listSessionFiles,
  findSessionFile,
} from "./parser/project-discovery.js";
import { readAllRecords } from "./parser/session-reader.js";
import { analyzeSession, type SessionAnalysis } from "./analysis/session-analyzer.js";
import { syncProject, getProjectAnalyses, getCacheStats, clearCache } from "./cache/cache-manager.js";
import { aggregateProject, type ProjectAggregation } from "./analysis/project-aggregator.js";
import { closeDb, getDbPath } from "./cache/db.js";
import { stat } from "node:fs/promises";
import type { AssistantRecord } from "./parser/session-types.js";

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
  console.log(`review-claude — Claude Code retrospective analysis tool

Commands:
  list-projects                    List all Claude Code projects
  list-sessions --project <path>   List sessions for a project
  analyze --session <id>           Analyze a specific session
  analyze --project <path>         Analyze recent sessions in a project
  sync --project <path>            Sync project sessions to cache
  aggregate --project <path>       Aggregate project-level statistics
  cache-status                     Show cache statistics
  cache-clear                      Clear the cache

Options:
  --json         Output as JSON
  --since <date> Filter sessions from this date (ISO format)
  --limit <n>    Limit number of results
  --no-cache     Skip cache (re-analyze from JSONL)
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
    console.log(JSON.stringify(aggregation, null, 2));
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

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
