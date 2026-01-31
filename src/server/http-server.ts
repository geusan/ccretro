import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { handleApiRequest } from "./api.js";
import { renderDashboard, renderProjectPage, renderSessionPage, renderPlansPage, renderPlanDetailPage } from "./templates.js";
import { listProjects } from "../parser/project-discovery.js";
import { syncProject, getProjectAnalyses, getCachedAnalysis, getPlans } from "../cache/cache-manager.js";
import { aggregateProject } from "../analysis/project-aggregator.js";
import { getDb } from "../cache/db.js";
import { analyzeSessionPatterns } from "../analysis/session-pattern-analyzer.js";
import { getCrossSessionAnalysis, type CrossSessionAnalysis } from "../analysis/cross-session-analyzer.js";

export interface ServerOptions {
  port: number;
  host: string;
}

function parseUrl(url: string): { pathname: string; query: Record<string, string> } {
  const qIdx = url.indexOf("?");
  const pathname = qIdx >= 0 ? url.slice(0, qIdx) : url;
  const query: Record<string, string> = {};
  if (qIdx >= 0) {
    const qs = url.slice(qIdx + 1);
    for (const pair of qs.split("&")) {
      const [k, v] = pair.split("=");
      if (k) query[decodeURIComponent(k)] = decodeURIComponent(v ?? "");
    }
  }
  return { pathname, query };
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { pathname, query } = parseUrl(req.url ?? "/");

  // JSON API
  if (pathname.startsWith("/api/")) {
    await handleApiRequest(pathname, query, res);
    return;
  }

  try {
    // HTML pages
    if (pathname === "/" || pathname === "") {
      const projects = await listProjects();
      const projectData = await Promise.all(
        projects.map(async (p) => {
          const agg = await aggregateProject(p.path);
          return { info: p, aggregation: agg };
        })
      );
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderDashboard(projectData));
      return;
    }

    const projectMatch = pathname.match(/^\/project\/(.+)$/);
    if (projectMatch) {
      const encodedPath = decodeURIComponent(projectMatch[1]);

      // Resolve project
      const projects = await listProjects();
      const project = projects.find(
        (p) => p.encodedName === encodedPath || p.path === encodedPath || p.path.endsWith(encodedPath)
      );
      if (!project) {
        res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h1>Project not found</h1>");
        return;
      }

      // Sync + fetch
      await syncProject(project.path, { since: query.since });
      const analyses = await getProjectAnalyses(project.path, {
        since: query.since,
        limit: query.limit ? parseInt(query.limit, 10) : undefined,
      });
      const aggregation = await aggregateProject(project.path, {
        since: query.since,
      });

      // Get cross-session analytics
      const db2 = await getDb();
      const crossSession = getCrossSessionAnalysis(db2, project.path);

      // Get anomaly/pattern data for session rows
      const sessionMeta = new Map<string, { pattern: string | null; isAnomaly: boolean }>();
      const db3 = await getDb();
      const metaRows = db3.exec(
        `SELECT s.session_id, s.session_pattern, COALESCE(sa.is_anomaly, 0) as is_anomaly
         FROM sessions s
         LEFT JOIN session_anomalies sa ON s.session_id = sa.session_id
         WHERE s.project_path = ?`,
        [project.path]
      );
      if (metaRows[0]) {
        for (const row of metaRows[0].values) {
          sessionMeta.set(row[0] as string, {
            pattern: row[1] as string | null,
            isAnomaly: (row[2] as number) === 1,
          });
        }
      }

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderProjectPage(project, analyses, aggregation, crossSession, sessionMeta));
      return;
    }

    // Plans list
    if (pathname === "/plans") {
      const plans = await getPlans();
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderPlansPage(plans));
      return;
    }

    // Plan detail
    const planMatch = pathname.match(/^\/plan\/(.+)$/);
    if (planMatch) {
      const filename = decodeURIComponent(planMatch[1]);

      // Path traversal protection
      if (filename.includes("/") || filename.includes("..")) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h1>Invalid filename</h1>");
        return;
      }

      const { readFile } = await import("node:fs/promises");
      const { join } = await import("node:path");
      const { homedir } = await import("node:os");
      const plansDir = join(homedir(), ".claude", "plans");

      try {
        const content = await readFile(join(plansDir, filename), "utf-8");
        const plans = await getPlans();
        const meta = plans.find((p) => p.filename === filename);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderPlanDetailPage(
          filename,
          meta?.title ?? null,
          meta?.summary ?? null,
          content,
          meta?.mtimeMs ?? null
        ));
      } catch {
        res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h1>Plan not found</h1>");
      }
      return;
    }

    const sessionMatch = pathname.match(/^\/session\/(.+)$/);
    if (sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const db = await getDb();
      const analysis = getCachedAnalysis(db, sessionId);
      if (!analysis) {
        res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h1>Session not found</h1>");
        return;
      }
      const patterns = analyzeSessionPatterns(db, sessionId);

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderSessionPage(analysis, patterns));
      return;
    }

    // 404
    res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<h1>Not found</h1>");
  } catch (err) {
    console.error("Server error:", err);
    res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<h1>Internal Server Error</h1><pre>${String(err)}</pre>`);
  }
}

export function startServer(options: ServerOptions): Promise<void> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      handleRequest(req, res).catch((err) => {
        console.error("Unhandled error:", err);
        if (!res.headersSent) {
          res.writeHead(500);
          res.end("Internal Server Error");
        }
      });
    });

    server.listen(options.port, options.host, () => {
      console.log(`retro-claude dashboard: http://${options.host}:${options.port}`);
      resolve();
    });
  });
}
