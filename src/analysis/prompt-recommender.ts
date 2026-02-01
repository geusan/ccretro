import type { Database } from "sql.js";
import { classifyPrompt, type PromptCategory } from "./prompt-coach.js";

// ─── Interfaces ──────────────────────────────────────────────────────

export interface ClusterPrompt {
  text: string;
  sessionId: string;
  turnIndex: number;
  timestamp: string;
  pqs: number;
  ptqs: number;
}

export interface PromptCluster {
  representative: string;
  category: PromptCategory;
  prompts: ClusterPrompt[];
  sessionCount: number;
  totalCount: number;
  avgPQS: number;
  avgPTQS: number;
}

export interface CommandRecommendation {
  suggestedName: string;
  description: string;
  templateBody: string;
  cluster: PromptCluster;
  confidence: "high" | "medium";
}

// ─── Korean verb mapping table ───────────────────────────────────────

const KO_VERB_MAP: Array<{ pattern: RegExp; verb: string }> = [
  { pattern: /빌드/, verb: "build" },
  { pattern: /테스트|검증/, verb: "test" },
  { pattern: /커밋/, verb: "commit" },
  { pattern: /배포|디플로이/, verb: "deploy" },
  { pattern: /리뷰/, verb: "review" },
  { pattern: /리팩|리펙/, verb: "refactor" },
  { pattern: /린트|lint/, verb: "lint" },
  { pattern: /포맷|정리/, verb: "format" },
  { pattern: /설치/, verb: "install" },
  { pattern: /업데이트|갱신/, verb: "update" },
  { pattern: /삭제|제거/, verb: "delete" },
  { pattern: /생성|만들|추가/, verb: "create" },
  { pattern: /수정|고치|fix|픽스/, verb: "fix" },
  { pattern: /확인|체크|check/, verb: "check" },
  { pattern: /분석|analyze/, verb: "analyze" },
  { pattern: /검색|찾아|search/, verb: "search" },
  { pattern: /설명|explain/, verb: "explain" },
  { pattern: /마이그레이션|migrate/, verb: "migrate" },
  { pattern: /PR|풀리퀘|pull\s*request/, verb: "pr" },
  { pattern: /타입/, verb: "type" },
  { pattern: /문서|docs/, verb: "docs" },
  { pattern: /로그|log/, verb: "log" },
  { pattern: /디버그|debug/, verb: "debug" },
  { pattern: /클린|clean/, verb: "clean" },
  { pattern: /실행|run/, verb: "run" },
  { pattern: /푸시|push/, verb: "push" },
];

const EN_VERB_PATTERN = /^(build|test|run|fix|create|add|check|lint|deploy|commit|push|review|refactor|update|delete|install|format|analyze|search|explain|migrate|clean|debug)\b/i;

// ─── Trigram similarity ──────────────────────────────────────────────

function getTrigrams(s: string): Set<string> {
  const trigrams = new Set<string>();
  const lower = s.toLowerCase();
  for (let i = 0; i <= lower.length - 3; i++) {
    trigrams.add(lower.slice(i, i + 3));
  }
  return trigrams;
}

function trigramJaccard(a: string, b: string): number {
  if (a.length < 3 || b.length < 3) return 0;
  const trigramsA = getTrigrams(a);
  const trigramsB = getTrigrams(b);
  let intersection = 0;
  for (const t of trigramsA) {
    if (trigramsB.has(t)) intersection++;
  }
  const union = trigramsA.size + trigramsB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

// ─── Core: detect repeated patterns ──────────────────────────────────

export function detectRepeatedPatterns(
  db: Database,
  projectPath: string,
  options?: { minSessions?: number; minCount?: number }
): PromptCluster[] {
  const minSessions = options?.minSessions ?? 3;
  const minCount = options?.minCount ?? 3;

  // Fetch all prompts for the project (exclude continuation/correction — context-dependent)
  const rows = db.exec(
    `SELECT t.prompt_text, t.session_id, t.turn_index, t.timestamp,
            t.pqs_total, t.ptqs_total
     FROM turns t
     JOIN session_files sf ON t.session_id = sf.session_id
     WHERE sf.project_path = ?
       AND t.prompt_text IS NOT NULL
       AND length(t.prompt_text) >= 10
     ORDER BY t.timestamp`,
    [projectPath]
  );

  if (!rows[0] || rows[0].values.length === 0) return [];

  const prompts: ClusterPrompt[] = rows[0].values.map((row) => ({
    text: row[0] as string,
    sessionId: row[1] as string,
    turnIndex: row[2] as number,
    timestamp: row[3] as string,
    pqs: (row[4] as number) ?? 0,
    ptqs: (row[5] as number) ?? 0,
  }));

  // Filter out continuation/correction prompts, slash commands, and system messages
  const actionable = prompts.filter((p) => {
    const text = p.text.trim();
    if (text.startsWith("/") || text.startsWith("<command-message>")) return false;
    const cat = classifyPrompt(text);
    return cat !== "continuation" && cat !== "correction";
  });

  // Greedy single-linkage clustering (O(n²) — fine for typical sizes)
  const clusters: ClusterPrompt[][] = [];
  const assigned = new Set<number>();

  for (let i = 0; i < actionable.length; i++) {
    if (assigned.has(i)) continue;

    const cluster: ClusterPrompt[] = [actionable[i]];
    assigned.add(i);

    for (let j = i + 1; j < actionable.length; j++) {
      if (assigned.has(j)) continue;

      // Check similarity against any member in the cluster
      const sim = trigramJaccard(actionable[i].text, actionable[j].text);
      if (sim > 0.5) {
        cluster.push(actionable[j]);
        assigned.add(j);
      }
    }

    clusters.push(cluster);
  }

  // Build PromptCluster objects, filter by minSessions and minCount
  const result: PromptCluster[] = [];

  for (const members of clusters) {
    if (members.length < minCount) continue;

    const uniqueSessions = new Set(members.map((m) => m.sessionId));
    if (uniqueSessions.size < minSessions) continue;

    // Find representative (most frequent text by exact match, fallback to longest)
    const textCounts = new Map<string, number>();
    for (const m of members) {
      textCounts.set(m.text, (textCounts.get(m.text) ?? 0) + 1);
    }
    const representative = [...textCounts.entries()]
      .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)[0][0];

    const avgPQS = Math.round(
      members.reduce((s, m) => s + m.pqs, 0) / members.length
    );
    const avgPTQS = Math.round(
      members.reduce((s, m) => s + m.ptqs, 0) / members.length
    );

    result.push({
      representative,
      category: classifyPrompt(representative),
      prompts: members,
      sessionCount: uniqueSessions.size,
      totalCount: members.length,
      avgPQS,
      avgPTQS,
    });
  }

  // Sort by session count desc, then total count desc
  result.sort(
    (a, b) => b.sessionCount - a.sessionCount || b.totalCount - a.totalCount
  );

  return result;
}

// ─── Command name inference ──────────────────────────────────────────

function inferCommandName(text: string): string {
  const parts: string[] = [];

  // Try Korean verb mapping first
  for (const { pattern, verb } of KO_VERB_MAP) {
    if (pattern.test(text)) {
      if (!parts.includes(verb)) parts.push(verb);
    }
  }

  // Try English verb extraction
  if (parts.length === 0) {
    const words = text.trim().split(/\s+/);
    for (const word of words) {
      const match = word.match(EN_VERB_PATTERN);
      if (match && !parts.includes(match[1].toLowerCase())) {
        parts.push(match[1].toLowerCase());
      }
    }
  }

  // Fallback: use first 2-3 alphanumeric words
  if (parts.length === 0) {
    const words = text
      .replace(/[^\w\s가-힣]/g, "")
      .trim()
      .split(/\s+/)
      .filter((w) => w.length >= 2)
      .slice(0, 3);
    parts.push(...words.map((w) => w.toLowerCase()));
  }

  // Limit to 3 parts, kebab-case
  return parts.slice(0, 3).join("-") || "pattern";
}

// ─── Recommendation generation ───────────────────────────────────────

export function generateRecommendations(
  clusters: PromptCluster[]
): CommandRecommendation[] {
  const usedNames = new Set<string>();
  const recommendations: CommandRecommendation[] = [];

  for (const cluster of clusters) {
    let name = inferCommandName(cluster.representative);

    // Deduplicate names
    if (usedNames.has(name)) {
      let suffix = 2;
      while (usedNames.has(`${name}-${suffix}`)) suffix++;
      name = `${name}-${suffix}`;
    }
    usedNames.add(name);

    const confidence =
      cluster.sessionCount >= 5 && cluster.totalCount >= 8 ? "high" : "medium";

    const description = `Auto-detected pattern: "${truncate(cluster.representative, 60)}"`;

    const templateBody = [
      `${truncate(cluster.representative, 200)}`,
      "",
      `## Context`,
      `- Detected across ${cluster.sessionCount} sessions (${cluster.totalCount} times)`,
      `- Average PQS: ${cluster.avgPQS} | Average PTQS: ${cluster.avgPTQS}`,
      `- Category: ${cluster.category}`,
      "",
      `## Variants`,
      ...getUniqueTexts(cluster.prompts, 5).map((t) => `- "${truncate(t, 100)}"`),
    ].join("\n");

    recommendations.push({
      suggestedName: name,
      description,
      templateBody,
      cluster,
      confidence,
    });
  }

  return recommendations;
}

// ─── Helpers ─────────────────────────────────────────────────────────

function truncate(s: string, maxLen: number): string {
  return s.length <= maxLen ? s : s.slice(0, maxLen - 3) + "...";
}

function getUniqueTexts(prompts: ClusterPrompt[], max: number): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const p of prompts) {
    if (!seen.has(p.text)) {
      seen.add(p.text);
      result.push(p.text);
      if (result.length >= max) break;
    }
  }
  return result;
}
