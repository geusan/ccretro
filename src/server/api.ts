import type { ServerResponse } from "node:http";
import { listProjects } from "../parser/project-discovery.js";
import { syncProject, getProjectAnalyses, getCachedAnalysis, getPlans } from "../cache/cache-manager.js";
import { aggregateProject } from "../analysis/project-aggregator.js";
import { getDb } from "../cache/db.js";
import { analyzeSessionPatterns } from "../analysis/session-pattern-analyzer.js";
import { getCrossSessionAnalysis } from "../analysis/cross-session-analyzer.js";

function json(res: ServerResponse, data: unknown, status = 200): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(data));
}

export async function handleApiRequest(
  pathname: string,
  query: Record<string, string>,
  res: ServerResponse
): Promise<void> {
  try {
    // GET /api/projects
    if (pathname === "/api/projects") {
      const projects = await listProjects();
      const result = await Promise.all(
        projects.map(async (p) => {
          const agg = await aggregateProject(p.path);
          return {
            path: p.path,
            encodedName: p.encodedName,
            sessionCount: p.sessionCount,
            avgPQS: agg?.avgPQS ?? null,
            totalCostUsd: agg?.totalCostUsd ?? null,
            pqsTrend: agg?.pqsTrend ?? null,
          };
        })
      );
      json(res, result);
      return;
    }

    // GET /api/sessions?project=X&since=Y&limit=N
    if (pathname === "/api/sessions") {
      const project = query.project;
      if (!project) {
        json(res, { error: "project parameter required" }, 400);
        return;
      }

      const projects = await listProjects();
      const projectInfo = projects.find(
        (p) => p.path === project || p.encodedName === project || p.path.endsWith(project)
      );
      const resolvedPath = projectInfo?.path ?? project;

      await syncProject(resolvedPath, { since: query.since });
      const analyses = await getProjectAnalyses(resolvedPath, {
        since: query.since,
        limit: query.limit ? parseInt(query.limit, 10) : undefined,
      });

      const db = await getDb();

      // Fetch anomaly flags for these sessions
      const anomalyMap = new Map<string, { isAnomaly: boolean; pqsZ: number; wasteZ: number; errorZ: number }>();
      const anomalyRows = db.exec(
        `SELECT session_id, is_anomaly, pqs_zscore, waste_rate_zscore, error_rate_zscore
         FROM session_anomalies WHERE project_path = ?`,
        [resolvedPath]
      );
      if (anomalyRows[0]) {
        for (const row of anomalyRows[0].values) {
          anomalyMap.set(row[0] as string, {
            isAnomaly: (row[1] as number) === 1,
            pqsZ: row[2] as number,
            wasteZ: row[3] as number,
            errorZ: row[4] as number,
          });
        }
      }

      // Fetch pattern data
      const patternMap = new Map<string, string>();
      const patternRows = db.exec(
        "SELECT session_id, session_pattern FROM sessions WHERE project_path = ? AND session_pattern IS NOT NULL",
        [resolvedPath]
      );
      if (patternRows[0]) {
        for (const row of patternRows[0].values) {
          patternMap.set(row[0] as string, row[1] as string);
        }
      }

      const result = analyses.map((a) => ({
        sessionId: a.session.id,
        startTime: a.session.startTime,
        endTime: a.session.endTime,
        durationMinutes: a.session.durationMinutes,
        branch: a.session.branch,
        model: a.session.model,
        messageCount: a.session.messageCount,
        avgPQS: a.summary.avgPQS,
        wasteRate: a.summary.wasteRate,
        errorRate: a.summary.errorRate,
        estimatedCostUsd: a.tokens.estimatedCostUsd,
        totalTurns: a.summary.totalTurns,
        sessionPattern: patternMap.get(a.session.id) ?? null,
        isAnomaly: anomalyMap.get(a.session.id)?.isAnomaly ?? false,
      }));

      json(res, result);
      return;
    }

    // GET /api/session/:id
    const sessionMatch = pathname.match(/^\/api\/session\/(.+)$/);
    if (sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const db = await getDb();
      const analysis = getCachedAnalysis(db, sessionId);
      if (!analysis) {
        json(res, { error: "Session not found" }, 404);
        return;
      }
      const patterns = analyzeSessionPatterns(db, sessionId);
      json(res, { analysis, patterns });
      return;
    }

    // GET /api/aggregate?project=X&since=Y
    if (pathname === "/api/aggregate") {
      const project = query.project;
      if (!project) {
        json(res, { error: "project parameter required" }, 400);
        return;
      }

      const projects = await listProjects();
      const projectInfo = projects.find(
        (p) => p.path === project || p.encodedName === project || p.path.endsWith(project)
      );
      const resolvedPath = projectInfo?.path ?? project;

      await syncProject(resolvedPath, { since: query.since });
      const aggregation = await aggregateProject(resolvedPath, { since: query.since });
      if (!aggregation) {
        json(res, { error: "No data found" }, 404);
        return;
      }
      json(res, aggregation);
      return;
    }

    // GET /api/cross-session?project=X
    if (pathname === "/api/cross-session") {
      const project = query.project;
      if (!project) {
        json(res, { error: "project parameter required" }, 400);
        return;
      }

      const projects = await listProjects();
      const projectInfo = projects.find(
        (p) => p.path === project || p.encodedName === project || p.path.endsWith(project)
      );
      const resolvedPath = projectInfo?.path ?? project;

      await syncProject(resolvedPath, { since: query.since });
      const db = await getDb();
      const analysis = getCrossSessionAnalysis(db, resolvedPath);
      if (!analysis) {
        json(res, { error: "No cross-session data available" }, 404);
        return;
      }
      json(res, analysis);
      return;
    }

    // GET /api/plans
    if (pathname === "/api/plans") {
      const plans = await getPlans();
      json(res, { plans });
      return;
    }

    // GET /api/plan/:filename
    const planMatch = pathname.match(/^\/api\/plan\/(.+)$/);
    if (planMatch) {
      const filename = decodeURIComponent(planMatch[1]);

      // Path traversal protection
      if (filename.includes("/") || filename.includes("..")) {
        json(res, { error: "Invalid filename" }, 400);
        return;
      }

      const { readFile } = await import("node:fs/promises");
      const { join } = await import("node:path");
      const { homedir } = await import("node:os");
      const plansDir = join(homedir(), ".claude", "plans");
      const filePath = join(plansDir, filename);

      try {
        const content = await readFile(filePath, "utf-8");
        const plans = await getPlans();
        const meta = plans.find((p) => p.filename === filename);
        json(res, {
          filename,
          title: meta?.title ?? null,
          summary: meta?.summary ?? null,
          content,
          mtime: meta?.mtimeMs ?? null,
        });
      } catch {
        json(res, { error: "Plan not found" }, 404);
      }
      return;
    }

    json(res, { error: "Not found" }, 404);
  } catch (err) {
    console.error("API error:", err);
    json(res, { error: String(err) }, 500);
  }
}
