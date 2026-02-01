#!/usr/bin/env node

import {
  listProjects,
  listSessionFiles,
  findSessionFile,
} from "./parser/project-discovery.js";
import { readAllRecords } from "./parser/session-reader.js";
import { analyzeSession, type SessionAnalysis } from "./analysis/session-analyzer.js";
import { syncProject, getProjectAnalyses, getCacheStats, clearCache, syncPlans, runSingleSessionLLM } from "./cache/cache-manager.js";
import { LLMClient } from "./llm/client.js";
import { aggregateProject, type ProjectAggregation } from "./analysis/project-aggregator.js";
import { closeDb, getDb, getDbPath } from "./cache/db.js";
import { stat, readFile, writeFile, open } from "node:fs/promises";
import type { AssistantRecord } from "./parser/session-types.js";
import {
  analyzeSessionPatterns,
  type SessionPatternAnalysis,
  type PromptCategory,
} from "./analysis/session-pattern-analyzer.js";
import { getCrossSessionAnalysis, type CrossSessionAnalysis } from "./analysis/cross-session-analyzer.js";
import { startServer } from "./server/http-server.js";
import { buildCoachingData, computePTQS, classifyPrompt, type SessionCoachingData, type PTQSContext } from "./analysis/prompt-coach.js";
import { injectCoaching } from "./analysis/coaching-injector.js";
import { detectRepeatedPatterns, generateRecommendations, type CommandRecommendation } from "./analysis/prompt-recommender.js";
import { buildCorrectionSignals, buildCorrectionChains } from "./analysis/correction-chain.js";
import {
  buildCorrectionContexts,
  buildCorrectionCauseSystemPrompt,
  buildCorrectionCauseUserPrompt,
  parseCorrectionCauseResponse,
  type DetailLevel,
} from "./analysis/correction-cause.js";
import { buildTurns } from "./analysis/turn-builder.js";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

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
      case "inject":
        await cmdInject();
        break;
      case "serve":
        await cmdServe();
        break;
      case "setup":
        await cmdSetup();
        break;
      case "recommend":
        await cmdRecommend();
        break;
      case "hook":
        await cmdHook();
        break;
      case "install-hook":
        await cmdInstallHook();
        break;
      case "correction-causes":
        await cmdCorrectionCauses();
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
  console.log(`ccretro — Claude Code retrospective analysis tool

Commands:
  setup                            Install slash commands into Claude Code
  list-projects                    List all Claude Code projects
  list-sessions --project <path>   List sessions for a project
  analyze --session <id>           Analyze a specific session
  analyze --project <path>         Analyze recent sessions in a project
  patterns --session <id>          Analyze intra-session PQS patterns
  patterns --project <path>        Analyze patterns for recent sessions
  anomalies --project <path>       Show anomalous sessions (z-score outliers)
  coach --session <id>             Analyze prompt quality and get coaching data
  coach --project <path>           Coach recent sessions
  inject --project <path>          Generate coaching.md and add CLAUDE.md reference
  sync --project <path>            Sync project sessions to cache
  aggregate --project <path>       Aggregate project-level statistics
  serve                            Start local web dashboard
  recommend --project <path>       Detect repeated prompts & suggest slash commands
  correction-causes --session <id> Analyze WHY corrections occurred (requires model)
  hook                             Claude Code hook handler (UserPromptSubmit)
  install-hook                     Install/uninstall hook in Claude settings
  cache-status                     Show cache statistics
  cache-clear                      Clear the cache

Options:
  --json           Output as JSON
  --since <date>   Filter sessions from this date (ISO format)
  --limit <n>      Limit number of results
  --no-cache       Skip cache (re-analyze from JSONL)
  --llm            Enable LLM-augmented scoring (uses local claude CLI)
  --llm-model <m>  Model for LLM scoring (default: haiku)
  --detail <level> Detail level: summary|detailed (correction-causes, default: summary)
  --dry-run        Print output without writing files (inject)
  --generate       Auto-create .claude/commands/*.md files (recommend)
  --threshold <n>  PTQS threshold for hook blocking (default: 30)
  --quiet          Suppress systemMessage output (hook)
  --uninstall      Remove hook from settings (install-hook)
  --port <n>       Port for serve command (default: 3000)
  --host <addr>    Host for serve command (default: 127.0.0.1)
  --help           Show this help
`);
}

async function cmdSetup() {
  const { mkdirSync, copyFileSync, readdirSync, existsSync } = await import("node:fs");
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const commandsDir = join(__dirname, "..", "commands");
  const targetDir = join(homedir(), ".claude", "commands");

  if (!existsSync(commandsDir)) {
    console.error("commands directory not found. Reinstall ccretro.");
    process.exit(1);
  }

  const files = readdirSync(commandsDir).filter((f) => f.endsWith(".md"));
  if (files.length === 0) {
    console.error("No command files found.");
    process.exit(1);
  }

  mkdirSync(targetDir, { recursive: true });

  for (const file of files) {
    copyFileSync(join(commandsDir, file), join(targetDir, file));
  }

  console.log(`Installed ${files.length} slash commands → ${targetDir}`);
  for (const file of files) {
    const name = file.replace(/\.md$/, "");
    console.log(`  /${name}`);
  }
  console.log(`\nOpen Claude Code and type /retro to get started.`);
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

  const useLLM = hasFlag("llm");
  const llmModel = getFlag("llm-model");

  if (sessionId) {
    // Single session analysis
    const found = await findSessionFile(sessionId);
    if (!found) {
      console.error(`Session not found: ${sessionId}`);
      process.exit(1);
    }

    const records = await readAllRecords(found.filePath);
    let analysis = analyzeSession(records, sessionId, found.project.path);

    // LLM evaluation (opt-in)
    if (useLLM) {
      if (!(await LLMClient.isAvailable())) {
        console.error("Warning: claude CLI not found. Skipping LLM evaluation.");
      } else {
        analysis = await runSingleSessionLLM(sessionId, analysis, {
          llmModel,
          onProgress: (msg) => {
            if (!isJson) process.stderr.write(`\r${msg}`);
          },
        });
        if (!isJson) process.stderr.write("\r");
      }
    }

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
        llm: useLLM,
        llmModel,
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
  const iterPct = (a.summary.iterationRatio * 100).toFixed(0);
  const normPqs = a.summary.avgNormalizedPQS;
  const normLabel = normPqs >= 110 ? `${normPqs}% ↑` : normPqs <= 90 ? `${normPqs}% ↓` : `${normPqs}%`;
  const pqsLine = a.summary.avgCompositePQS !== undefined
    ? `Turns: ${a.summary.totalTurns} | Avg PQS: ${a.summary.avgPQS} (norm: ${normLabel}) | Composite PQS: ${a.summary.avgCompositePQS} | Iteration: ${iterPct}%`
    : `Turns: ${a.summary.totalTurns} | Avg PQS: ${a.summary.avgPQS} (norm: ${normLabel}) | Iteration: ${iterPct}%`;
  console.log(pqsLine);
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

  // Context efficiency
  if (a.contextEfficiency) {
    const ce = a.contextEfficiency;
    const parts = [`Context: budget ${ce.budgetScore}/100`];
    parts.push(`peak ${(ce.peakContextRatio * 100).toFixed(0)}%`);
    if (ce.compactionCount > 0) {
      parts.push(`compactions: ${ce.compactionCount}`);
    }
    if (ce.estimatedTurnsRemaining !== null && ce.compactionCount === 0) {
      parts.push(`~${ce.estimatedTurnsRemaining} turns left`);
    }
    console.log(parts.join(" | "));
    for (const adv of ce.advice) {
      if (adv.severity !== "info") {
        const marker = adv.severity === "critical" ? "!!" : "!";
        console.log(`  ${marker} ${adv.message}`);
      }
    }
  }

  // Task segments
  if (a.taskSegments && a.taskSegments.length > 0) {
    const ts = a.taskSummary;
    console.log(
      `\nTasks: ${ts.totalTasks} | Avg turns/task: ${ts.avgTurnsPerTask} | Avg iteration: ${(ts.avgIterationRatio * 100).toFixed(0)}%` +
      (ts.inefficientTasks > 0 ? ` | Inefficient: ${ts.inefficientTasks}` : "")
    );
    for (const seg of a.taskSegments) {
      const m = seg.metrics;
      const iterPctSeg = (m.iterationRatio * 100).toFixed(0);
      const boundary = seg.boundaryReason ? ` [${seg.boundaryReason}]` : "";
      const flag = m.iterationRatio < 0.7 ? " ⚠" : "";
      console.log(
        `  #${seg.index + 1} ${seg.category.padEnd(12)} ${m.turnCount}t ${iterPctSeg}% iter  PQS:${m.avgPQS}  ~$${m.estimatedCostUsd}${boundary}${flag}`
      );
    }
  }

  // Anti-patterns
  if (a.waste.antiPatterns && a.waste.antiPatterns.length > 0) {
    console.log(`\nAnti-patterns (${a.waste.antiPatterns.length}):`);
    for (const ap of a.waste.antiPatterns) {
      const marker = ap.severity === "high" ? "!!" : ap.severity === "medium" ? "! " : "  ";
      console.log(`  ${marker} [${ap.type}] ${ap.description}`);
      console.log(`     → ${ap.suggestion}`);
    }
  }

  // Category breakdown
  if (a.summary.categoryBreakdown && a.summary.categoryBreakdown.length > 0) {
    console.log(`\nCategory PQS (norm = actual vs baseline):`);
    for (const cb of a.summary.categoryBreakdown) {
      const arrow = cb.avgNormalizedPQS >= 110 ? " ↑" : cb.avgNormalizedPQS <= 90 ? " ↓" : "";
      console.log(
        `  ${cb.category.padEnd(12)} ${cb.count}t  PQS:${cb.avgPQS} / base:${cb.baseline}  norm:${cb.avgNormalizedPQS}%${arrow}`
      );
    }
  }

  // Actionable feedback
  if (a.actionableFeedback && a.actionableFeedback.actions.length > 0) {
    const fb = a.actionableFeedback;
    console.log(`\n💡 Action Items (potential savings: ~$${fb.totalSavingsUsd} / ${fb.totalTurnsSaved} turns):`);
    for (const item of fb.actions) {
      const badge = item.category === "split_session" ? "세션분할"
        : item.category === "improve_prompt" ? "프롬프트"
        : item.category === "reduce_context" ? "컨텍스트"
        : item.category === "switch_model" ? "모델전환"
        : "반복방지";
      console.log(`  ${item.priority}. [${badge}] ${item.action}`);
      console.log(`     근거: ${item.evidence}`);
    }
    console.log(`\n${fb.verdict}`);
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
  console.log(`Iteration ratio: ${(a.avgIterationRatio * 100).toFixed(0)}%`);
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

async function cmdInject() {
  const project = getFlag("project");
  const since = getFlag("since");
  const limitStr = getFlag("limit");
  const limit = limitStr ? parseInt(limitStr, 10) : 20;
  const dryRun = hasFlag("dry-run");

  if (!project) {
    console.error("Error: --project <path> is required");
    process.exit(1);
  }

  // Sync project
  await syncProject(project, {
    since,
    onProgress: (msg) => {
      if (!isJson) process.stderr.write(`\r${msg}`);
    },
  });
  if (!isJson) process.stderr.write("\r" + " ".repeat(60) + "\r");

  // Get analyses
  const analyses = await getProjectAnalyses(project, { since, limit });
  if (analyses.length === 0) {
    console.error("No sessions found for project");
    process.exit(1);
  }

  // Build coaching data
  const coachings = analyses.map((a) => buildCoachingData(a));

  // Get cross-session analytics
  const projects = await listProjects();
  const projectInfo = projects.find(
    (p) => p.path === project || p.encodedName === project || p.path.endsWith(project)
  );
  const resolvedPath = projectInfo?.path ?? project;

  const db = await getDb();
  const crossSession = getCrossSessionAnalysis(db, resolvedPath);

  // Inject
  const result = await injectCoaching(
    { analyses, coachings, crossSession, projectPath: resolvedPath },
    { dryRun }
  );

  if (isJson) {
    console.log(JSON.stringify(result, null, 2));
  } else if (!dryRun) {
    console.log(`Coaching file written: ${result.coachingFilePath}`);
    console.log(`Sessions analyzed: ${result.stats.sessionsAnalyzed}`);
    console.log(`Avg PQS: ${result.stats.avgPQS} | Avg PTQS: ${result.stats.avgPTQS}`);
    console.log(`Waste rate: ${(result.stats.wasteRate * 100).toFixed(1)}%`);
    if (result.referenceAdded && result.claudeMdPath) {
      console.log(`CLAUDE.md reference added: ${result.claudeMdPath}`);
    } else if (result.claudeMdPath) {
      console.log(`CLAUDE.md already has reference: ${result.claudeMdPath}`);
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

// ─── Recommend support ──────────────────────────────────────────────

async function cmdRecommend() {
  const project = getFlag("project");
  const generate = hasFlag("generate");
  const since = getFlag("since");

  if (!project) {
    console.error("Error: --project <path> is required");
    process.exit(1);
  }

  // Sync first
  await syncProject(project, {
    since,
    onProgress: (msg) => {
      if (!isJson) process.stderr.write(`\r${msg}`);
    },
  });
  if (!isJson) process.stderr.write("\r" + " ".repeat(60) + "\r");

  // Resolve project path
  const projects = await listProjects();
  const projectInfo = projects.find(
    (p) => p.path === project || p.encodedName === project || p.path.endsWith(project)
  );
  const resolvedPath = projectInfo?.path ?? project;

  const db = await getDb();
  const clusters = detectRepeatedPatterns(db, resolvedPath);
  const recommendations = generateRecommendations(clusters);

  if (recommendations.length === 0) {
    if (isJson) {
      console.log(JSON.stringify([]));
    } else {
      console.log("No repeated patterns detected (need 3+ sessions with similar prompts).");
    }
    return;
  }

  if (isJson) {
    console.log(JSON.stringify(recommendations.map((r) => ({
      name: r.suggestedName,
      description: r.description,
      confidence: r.confidence,
      sessionCount: r.cluster.sessionCount,
      totalCount: r.cluster.totalCount,
      avgPQS: r.cluster.avgPQS,
      avgPTQS: r.cluster.avgPTQS,
      representative: r.cluster.representative,
      category: r.cluster.category,
    })), null, 2));
    return;
  }

  console.log(`Found ${recommendations.length} repeated pattern(s):\n`);

  for (const rec of recommendations) {
    const badge = rec.confidence === "high" ? "[HIGH]" : "[MED] ";
    console.log(`  ${badge} /${rec.suggestedName}`);
    console.log(`         "${rec.cluster.representative.slice(0, 80)}${rec.cluster.representative.length > 80 ? "..." : ""}"`);
    console.log(`         ${rec.cluster.sessionCount} sessions, ${rec.cluster.totalCount} times | PQS=${rec.cluster.avgPQS} PTQS=${rec.cluster.avgPTQS} | ${rec.cluster.category}`);
    console.log();
  }

  if (generate) {
    const { mkdir } = await import("node:fs/promises");
    const { access } = await import("node:fs/promises");
    const cmdDir = join(resolvedPath, ".claude", "commands");
    await mkdir(cmdDir, { recursive: true });

    let created = 0;
    let skipped = 0;
    for (const rec of recommendations) {
      const filePath = join(cmdDir, `${rec.suggestedName}.md`);
      try {
        await access(filePath);
        skipped++;
        console.log(`  Skipped (exists): ${filePath}`);
      } catch {
        await writeFile(filePath, rec.templateBody, "utf-8");
        created++;
        console.log(`  Created: ${filePath}`);
      }
    }

    console.log(`\n${created} command(s) created, ${skipped} skipped (already exist).`);
  } else {
    console.log("Use --generate to auto-create .claude/commands/*.md files.");
  }
}

// ─── Hook support ───────────────────────────────────────────────────

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (chunk: string) => { data += chunk; });
    process.stdin.on("end", () => resolve(data));
    process.stdin.resume();
  });
}

/**
 * Tail-read a JSONL transcript file to extract context for the current prompt.
 * Reads the last ~64KB to find the most recent user/assistant records.
 */
async function readTranscriptContext(transcriptPath: string): Promise<PTQSContext | undefined> {
  try {
    const TAIL_BYTES = 64 * 1024;
    const fh = await open(transcriptPath, "r");
    try {
      const fileStat = await fh.stat();
      const readStart = Math.max(0, fileStat.size - TAIL_BYTES);
      const buf = Buffer.alloc(Math.min(TAIL_BYTES, fileStat.size));
      await fh.read(buf, 0, buf.length, readStart);
      const text = buf.toString("utf-8");

      // Parse JSONL lines (skip partial first line if we started mid-file)
      const lines = text.split("\n");
      if (readStart > 0) lines.shift(); // partial line

      const records: Array<{ type: string; message?: { role?: string; content?: unknown } }> = [];
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          records.push(JSON.parse(trimmed));
        } catch {
          // skip malformed
        }
      }

      // Count user turns and find previous user/assistant records
      let userTurnCount = 0;
      let lastUserPrompt: string | undefined;
      let lastAssistantToolCount = 0;

      for (const rec of records) {
        if (rec.type === "user") {
          userTurnCount++;
          const msg = rec.message;
          if (msg?.role === "user") {
            if (typeof msg.content === "string") {
              lastUserPrompt = msg.content;
            } else if (Array.isArray(msg.content)) {
              const textBlock = (msg.content as Array<{ type: string; text?: string }>).find(
                (b) => b.type === "text"
              );
              if (textBlock?.text) lastUserPrompt = textBlock.text;
            }
          }
        } else if (rec.type === "assistant") {
          const content = rec.message?.content;
          if (Array.isArray(content)) {
            lastAssistantToolCount = (content as Array<{ type: string }>).filter(
              (b) => b.type === "tool_use"
            ).length;
          }
        }
      }

      // The current prompt is NOT in the transcript yet, so userTurnCount
      // is the index of the current (incoming) prompt
      const previousCategory = lastUserPrompt
        ? classifyPrompt(lastUserPrompt)
        : undefined;

      return {
        turnIndex: userTurnCount,
        previousPrompt: lastUserPrompt,
        previousCategory: previousCategory as PromptCategory | undefined,
        previousToolCount: lastAssistantToolCount > 0 ? lastAssistantToolCount : undefined,
        sessionTurnCount: userTurnCount,
      };
    } finally {
      await fh.close();
    }
  } catch {
    // Transcript not readable — return undefined (no context)
    return undefined;
  }
}

async function cmdHook() {
  const threshold = parseInt(getFlag("threshold") ?? "30", 10);
  const quiet = hasFlag("quiet");

  const input = await readStdin();
  let hookData: { prompt?: string; session_id?: string; transcript_path?: string };
  try {
    hookData = JSON.parse(input);
  } catch {
    // Invalid JSON — skip silently
    process.exit(0);
  }

  const prompt = hookData.prompt ?? "";

  // Skip empty prompts and slash commands
  if (!prompt.trim() || prompt.startsWith("/")) {
    process.exit(0);
  }

  // Build context from transcript if available
  const context = hookData.transcript_path
    ? await readTranscriptContext(hookData.transcript_path)
    : undefined;

  const ptqs = computePTQS(prompt, context);
  const category = classifyPrompt(prompt);

  if (ptqs.total >= threshold) {
    // Pass: inject coaching context as systemMessage
    if (!quiet) {
      const issuesSummary = ptqs.issues.length > 0
        ? ` | Issues: ${ptqs.issues.map((i) => `${i.type}(${i.severity})`).join(", ")}`
        : "";
      const turnInfo = context ? ` | Turn #${context.turnIndex}` : "";
      const msg = `[Prompt Coach] PTQS ${ptqs.total}/100 (Spec:${ptqs.specificity} Clar:${ptqs.clarity} Scope:${ptqs.scope} Ctx:${ptqs.contextProvision}) | ${category}${turnInfo}${issuesSummary}`;
      process.stdout.write(JSON.stringify({ systemMessage: msg }));
    }
    process.exit(0);
  } else {
    // Block: show improvement suggestions on stderr
    const lines = [
      `[PTQS ${ptqs.total}/100] 프롬프트 품질이 임계값(${threshold}) 미만입니다.`,
    ];
    if (ptqs.issues.length > 0) {
      lines.push("개선 포인트:");
      for (const issue of ptqs.issues) {
        lines.push(`  - [${issue.severity}] ${issue.description}`);
      }
    }
    lines.push("프롬프트를 보완한 후 다시 시도하세요.");
    process.stderr.write(lines.join("\n"));
    process.exit(2);
  }
}

async function cmdInstallHook() {
  const threshold = getFlag("threshold") ?? "30";
  const uninstall = hasFlag("uninstall");
  const settingsPath = join(homedir(), ".claude", "settings.json");

  let settings: Record<string, unknown> = {};
  try {
    const raw = await readFile(settingsPath, "utf-8");
    settings = JSON.parse(raw);
  } catch {
    // File doesn't exist or is invalid — start fresh
  }

  const hooks = (settings.hooks ?? {}) as Record<string, unknown>;
  const hookCommand = `npx ccretro hook --threshold ${threshold}`;

  if (uninstall) {
    // Remove ccretro hook entries
    const existing = hooks.UserPromptSubmit as Array<{ matcher: string; hooks: Array<{ command?: string }> }> | undefined;
    if (existing) {
      const filtered = existing.filter(
        (entry) => !entry.hooks?.some((h) => h.command?.includes("ccretro hook"))
      );
      if (filtered.length > 0) {
        hooks.UserPromptSubmit = filtered;
      } else {
        delete hooks.UserPromptSubmit;
      }
      settings.hooks = hooks;
      await writeFile(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf-8");
      console.log("Hook uninstalled from " + settingsPath);
    } else {
      console.log("No ccretro hook found in settings.");
    }
    return;
  }

  // Check if already installed
  const existing = hooks.UserPromptSubmit as Array<{ matcher: string; hooks: Array<{ command?: string }> }> | undefined;
  if (existing?.some((entry) => entry.hooks?.some((h) => h.command?.includes("ccretro hook")))) {
    console.log("Hook already installed. Use --uninstall to remove first.");
    return;
  }

  // Install
  const hookEntry = {
    matcher: "*",
    hooks: [
      {
        type: "command",
        command: hookCommand,
      },
    ],
  };

  if (!hooks.UserPromptSubmit) {
    hooks.UserPromptSubmit = [hookEntry];
  } else {
    (hooks.UserPromptSubmit as unknown[]).push(hookEntry);
  }

  settings.hooks = hooks;
  await writeFile(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf-8");
  console.log(`Hook installed in ${settingsPath}`);
  console.log(`  Command: ${hookCommand}`);
  console.log(`  Threshold: PTQS < ${threshold} will block prompt submission`);
}

async function cmdCorrectionCauses() {
  const sessionId = getFlag("session");
  const detailFlag = getFlag("detail") as DetailLevel | null;
  const detail: DetailLevel = detailFlag === "detailed" ? "detailed" : "summary";

  if (!sessionId) {
    console.error("Error: --session <id> is required");
    process.exit(1);
  }

  const found = await findSessionFile(sessionId);
  if (!found) {
    console.error(`Session not found: ${sessionId}`);
    process.exit(1);
  }

  const records = await readAllRecords(found.filePath);
  const turns = buildTurns(records);

  if (turns.length === 0) {
    console.error("No turns found in session");
    process.exit(1);
  }

  // Build correction chains
  const signals = buildCorrectionSignals(turns);
  const chainResult = buildCorrectionChains(turns, signals);

  if (chainResult.chains.length === 0) {
    if (isJson) {
      console.log(JSON.stringify({
        sessionId,
        project: found.project.path,
        chains: [],
        contexts: [],
        message: "No correction chains detected in this session",
      }, null, 2));
    } else {
      console.log("No correction chains detected in this session.");
    }
    return;
  }

  // Build contexts for model consumption
  const contexts = buildCorrectionContexts(chainResult.chains, turns, detail);

  // Session info for the prompt
  const timestamps = turns.map((t) => t.timestamp).sort((a, b) => a.getTime() - b.getTime());
  const branch = turns.find((t) => t.cwd)?.cwd ?? null;
  const model = turns.find((t) => t.model)?.model ?? null;

  const systemPrompt = buildCorrectionCauseSystemPrompt();
  const userPrompt = buildCorrectionCauseUserPrompt(contexts, {
    project: found.project.path,
    branch,
    model,
    totalTurns: turns.length,
  });

  if (isJson) {
    console.log(JSON.stringify({
      sessionId,
      project: found.project.path,
      detail,
      chainSummary: {
        totalChains: chainResult.chains.length,
        avgReliability: chainResult.avgChainReliability,
        sessionAnalysisUnit: chainResult.sessionAnalysisUnit,
      },
      chains: chainResult.chains.map((c) => ({
        chainId: c.chainId,
        originTurnIndex: c.originTurnIndex,
        correctionTurnIndices: c.correctionTurnIndices,
        resolutionTurnIndex: c.resolutionTurnIndex,
        length: c.length,
        resolved: c.resolved,
        reliability: c.reliability,
        analysisUnit: c.analysisUnit,
      })),
      contexts,
      prompts: {
        system: systemPrompt,
        user: userPrompt,
      },
    }, null, 2));
  } else {
    console.log(`Session: ${sessionId}`);
    console.log(`Project: ${found.project.path}`);
    console.log(`Detail: ${detail}`);
    console.log(`Chains: ${chainResult.chains.length} (avg reliability: ${chainResult.avgChainReliability.toFixed(2)})`);
    console.log(`Analysis Unit: ${chainResult.sessionAnalysisUnit}`);
    console.log();

    for (const chain of chainResult.chains) {
      const originPrompt = turns[chain.originTurnIndex]?.promptText.slice(0, 100) ?? "";
      console.log(`Chain #${chain.chainId}: turn ${chain.originTurnIndex} → [${chain.correctionTurnIndices.join(",")}]${chain.resolutionTurnIndex !== null ? ` → ${chain.resolutionTurnIndex}` : ""}`);
      console.log(`  Length: ${chain.length} | Reliability: ${chain.reliability.toFixed(2)} | Unit: ${chain.analysisUnit} | Resolved: ${chain.resolved}`);
      console.log(`  Origin: "${originPrompt}${originPrompt.length >= 100 ? "..." : ""}"`);
      for (const idx of chain.correctionTurnIndices) {
        const corrPrompt = turns[idx]?.promptText.slice(0, 80) ?? "";
        console.log(`  Correction [${idx}]: "${corrPrompt}${corrPrompt.length >= 80 ? "..." : ""}"`);
      }
      console.log();
    }

    console.log("─".repeat(60));
    console.log("Use --json to get structured output with system/user prompts for model analysis.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
