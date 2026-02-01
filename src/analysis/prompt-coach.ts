import type { SessionAnalysis, TurnAnalysis } from "./session-analyzer.js";
import { trigramJaccard } from "../utils/text-similarity.js";

// ─── Interfaces ──────────────────────────────────────────────────────

export type PromptIssueType =
  | "vague_target"
  | "missing_context"
  | "overloaded_scope"
  | "too_short"
  | "no_file_ref"
  | "no_error_msg"
  | "ambiguous_pronoun"
  | "first_turn_tip"
  | "repeated_prompt";

export interface PromptIssue {
  type: PromptIssueType;
  severity: "high" | "medium" | "low";
  description: string;
}

export interface PromptTextQuality {
  specificity: number;      // 0-30
  clarity: number;          // 0-30
  scope: number;            // 0-25
  contextProvision: number; // 0-15
  total: number;            // 0-100
  issues: PromptIssue[];
}

export type PromptCategory =
  | "generation"
  | "continuation"
  | "correction"
  | "debugging"
  | "exploration"
  | "review"
  | "refactor"
  | "other";

export interface TurnCoaching {
  turnIndex: number;
  promptText: string;
  category: PromptCategory;
  ptqs: PromptTextQuality;
  structuralPQS: number;
  gap: number; // structuralPQS - ptqs.total
}

export interface SimilarPromptPair {
  turnA: number;
  turnB: number;
  similarity: number;
  ptqsDiff: number;
  pqsDiff: number;
}

export interface HabitPattern {
  pattern: string;
  frequency: number;
  avgPTQS: number;
  avgPQS: number;
  suggestion: string;
}

export interface SessionCoachingData {
  sessionId: string;
  turns: TurnCoaching[];
  avgPTQS: number;
  avgStructuralPQS: number;
  correlation: number;
  worstTurns: TurnCoaching[];
  bestTurns: TurnCoaching[];
  similarPairs: SimilarPromptPair[];
  habitPatterns: HabitPattern[];
}

// ─── Category Baselines ─────────────────────────────────────────────
//
// Expected structural PQS per category. Used to normalize scores so that
// e.g. a debugging prompt scoring 55 isn't penalised the same way as a
// generation prompt scoring 55.

export interface CategoryBaseline {
  /** Expected average structural PQS for this category */
  expectedPQS: number;
  /** Short description (Korean) */
  description: string;
}

export const CATEGORY_BASELINES: Record<PromptCategory, CategoryBaseline> = {
  generation:   { expectedPQS: 72, description: "도구 호출 많고 completion 높음" },
  continuation: { expectedPQS: 82, description: "짧고 단순, 에러 적음" },
  correction:   { expectedPQS: 48, description: "수정 목적이므로 firstAttempt 낮음" },
  debugging:    { expectedPQS: 55, description: "에러/수정 빈번" },
  exploration:  { expectedPQS: 85, description: "읽기 위주, 에러 적음" },
  review:       { expectedPQS: 80, description: "읽기 위주" },
  refactor:     { expectedPQS: 65, description: "복잡한 변경, 에러 가능" },
  other:        { expectedPQS: 70, description: "기본 기준" },
};

/**
 * Compute a normalised PQS relative to category baseline.
 * Returns a value where 100 = meeting expectations for the category.
 * >100 = exceeding, <100 = below.
 */
export function normalizePQS(structuralPQS: number, category: PromptCategory): number {
  const baseline = CATEGORY_BASELINES[category].expectedPQS;
  if (baseline === 0) return 100;
  return Math.round((structuralPQS / baseline) * 100);
}

// ─── Prompt Classification (mirrors session-pattern-analyzer categories) ───

interface CategoryRule {
  category: PromptCategory;
  patterns: RegExp[];
}

const CATEGORY_RULES: CategoryRule[] = [
  {
    category: "correction",
    patterns: [
      /^(no[, ]|not that|wrong|instead|actually|try again|undo|revert|go back|start over)/i,
      /^(아니|다시|되돌|취소|잘못|아닌데|그게 아니라)/,
    ],
  },
  {
    category: "debugging",
    patterns: [
      /\b(error|에러|bug|버그|fail|실패|왜|why|안 ?되|안 ?돼|doesn't work|not working|broken|문제|issue|로그|log|stack ?trace)\b/i,
    ],
  },
  {
    category: "exploration",
    patterns: [
      /^(어떻게|뭐가|how|what|where|찾아|search|find|show me|보여|explain|설명|알려)/i,
      /\?$/,
    ],
  },
  {
    category: "review",
    patterns: [
      /\b(확인|검토|review|check|verify|테스트|test|validate|검증|보여줘|diff)\b/i,
    ],
  },
  {
    category: "refactor",
    patterns: [
      /\b(리팩|refactor|개선|optimize|정리|clean ?up|simplify|rename|extract|reorganize)\b/i,
    ],
  },
  {
    category: "continuation",
    patterns: [
      /^(계속|continue|다음|next|그리고|and then|go ahead|진행|이어서|ㄱㄱ)/i,
    ],
  },
  {
    category: "generation",
    patterns: [
      /\b(만들어|생성|create|add|구현|implement|build|write|작성|new|추가|설치|install|배포|deploy)\b/i,
    ],
  },
];

export function classifyPrompt(text: string): PromptCategory {
  const trimmed = text.trim();
  for (const rule of CATEGORY_RULES) {
    if (rule.patterns.some((p) => p.test(trimmed))) {
      return rule.category;
    }
  }
  return "other";
}

// ─── Context-aware PTQS ──────────────────────────────────────────────

export interface PTQSContext {
  turnIndex: number;
  previousPrompt?: string;
  previousCategory?: PromptCategory;
  previousToolCount?: number;
  sessionTurnCount?: number;
}

// ─── PTQS Computation ────────────────────────────────────────────────

// Regex patterns for specificity detection
const FILE_PATH_PATTERN = /(?:@[\w\-./]+|(?:\/[\w\-.]+)+\.[\w]+|\b[\w\-]+\.(?:ts|tsx|js|jsx|py|go|rs|java|kt|swift|vue|svelte|css|scss|html|json|yaml|yml|toml|md|sql)\b)/gi;
const IDENTIFIER_PATTERN = /\b[a-zA-Z_]\w{2,}\(/g;
const ERROR_MSG_PATTERN = /(?:Error:|에러|error|TypeError|SyntaxError|ReferenceError|Cannot|Uncaught|Exception|stack ?trace|ENOENT|EACCES|EPERM)/i;
const CONCRETE_REF_PATTERN = /(?:\bv?\d+\.\d+(?:\.\d+)?|https?:\/\/\S+|\b[a-f0-9]{7,40}\b|\bline\s+\d+|\b\d{3,5}\s*번)/i;

// Scope detection
const MULTI_REQUEST_PATTERNS = [
  /\d+\.\s/g,                        // numbered list: "1. ... 2. ..."
  /\n\s*[-*]\s/g,                     // bullet list
  /(?:그리고|하고|and then|also|또)\s/gi,  // conjunctions
];
const BROAD_SCOPE_PATTERNS = [
  /\b(all files|전체|모든|throughout|everywhere|across the)\b/i,
  /\b(전부|다\s+(?:바꿔|고쳐|수정))/,
];

// Context provision
const CODE_BLOCK_PATTERN = /```[\s\S]*?```|`[^`]+`/;
const AT_MENTION_PATTERN = /@[\w\-./]+/;
const SITUATIONAL_CONTEXT_PATTERN = /(?:~?할\s*때|~?하면|when|after|before|during|while)\b/i;

// Clarity
const AMBIGUOUS_PRONOUNS_EN = /\b(it|this|that|those|these|they|them)\b/gi;
const AMBIGUOUS_PRONOUNS_KO = /(?:그거|그것|이거|이것|저거|저것|거기|여기)\b/g;
const VERB_OBJECT_KO = /(?:[\uAC00-\uD7AF]+(?:를|을|에|로|으로)\s+[\uAC00-\uD7AF]+(?:해|해줘|하자|만들어|추가|수정|삭제|변경|생성))/;
const VERB_OBJECT_EN = /\b(?:add|create|fix|update|remove|implement|build|write|change|move|rename|delete|install|configure|deploy)\s+(?:a |the |an )?[\w\-./]+/i;

function computeSpecificity(text: string): { score: number; issues: PromptIssue[] } {
  let score = 0;
  const issues: PromptIssue[] = [];

  // File paths: +10 each, max 15
  const filePaths = text.match(FILE_PATH_PATTERN) ?? [];
  const uniquePaths = new Set(filePaths.map((p) => p.toLowerCase()));
  score += Math.min(uniquePaths.size * 10, 15);

  // Identifiers: +5 each, max 10
  const identifiers = text.match(IDENTIFIER_PATTERN) ?? [];
  score += Math.min(identifiers.length * 5, 10);

  // Error messages: +10
  if (ERROR_MSG_PATTERN.test(text)) {
    score += 10;
  }

  // Concrete references: +5
  if (CONCRETE_REF_PATTERN.test(text)) {
    score += 5;
  }

  // Cap at 30
  score = Math.min(score, 30);

  // Issues
  if (uniquePaths.size === 0) {
    issues.push({
      type: "no_file_ref",
      severity: "medium",
      description: "파일 경로나 @mention이 없음 — 대상 파일을 명시하면 정확도 향상",
    });
  }

  return { score, issues };
}

function computeClarity(text: string): { score: number; issues: PromptIssue[] } {
  let score = 0;
  const issues: PromptIssue[] = [];
  const len = text.length;

  // Length sweet spot: 20-300 chars = 10
  if (len >= 20 && len <= 300) {
    score += 10;
  } else if (len >= 10 && len <= 500) {
    score += 5;
  }

  // Sentence count: 1-3 = 10
  const sentences = text.split(/[.!?\n。？！]/).filter((s) => s.trim().length > 3);
  if (sentences.length >= 1 && sentences.length <= 3) {
    score += 10;
  } else if (sentences.length <= 5) {
    score += 5;
  }

  // Ambiguous pronouns: <10% = 5
  const pronounsEn = text.match(AMBIGUOUS_PRONOUNS_EN) ?? [];
  const pronounsKo = text.match(AMBIGUOUS_PRONOUNS_KO) ?? [];
  const totalPronouns = pronounsEn.length + pronounsKo.length;
  const words = text.split(/\s+/).length;
  const pronounRatio = words > 0 ? totalPronouns / words : 0;
  if (pronounRatio < 0.1) {
    score += 5;
  } else {
    issues.push({
      type: "ambiguous_pronoun",
      severity: "low",
      description: "모호한 대명사 비율이 높음 (it/this/그거) — 구체적 명사로 대체 권장",
    });
  }

  // Verb+object structure: +5
  if (VERB_OBJECT_KO.test(text) || VERB_OBJECT_EN.test(text)) {
    score += 5;
  }

  // Cap at 30
  score = Math.min(score, 30);

  // Issues
  if (len < 15) {
    issues.push({
      type: "too_short",
      severity: "high",
      description: "프롬프트가 너무 짧음 — 의도와 맥락을 추가하면 결과 향상",
    });
  }

  return { score, issues };
}

function computeScope(text: string): { score: number; issues: PromptIssue[] } {
  const issues: PromptIssue[] = [];

  // Count distinct requests
  let requestCount = 1;
  for (const pattern of MULTI_REQUEST_PATTERNS) {
    const matches = text.match(pattern);
    if (matches && matches.length > 0) {
      requestCount = Math.max(requestCount, matches.length + 1);
    }
  }

  let score: number;
  if (requestCount === 1) {
    score = 25;
  } else if (requestCount === 2) {
    score = 17;
  } else {
    score = 8;
    issues.push({
      type: "overloaded_scope",
      severity: "high",
      description: `한 프롬프트에 ${requestCount}개 이상의 요청 — 분할하면 각각의 품질 향상`,
    });
  }

  // Broad scope penalty
  for (const pattern of BROAD_SCOPE_PATTERNS) {
    if (pattern.test(text)) {
      score = Math.max(0, score - 8);
      issues.push({
        type: "vague_target",
        severity: "medium",
        description: "광범위한 범위 지정 ('전체', 'all files') — 구체적 대상 한정 권장",
      });
      break;
    }
  }

  return { score, issues };
}

function computeContextProvision(text: string): { score: number; issues: PromptIssue[] } {
  let score = 0;
  const issues: PromptIssue[] = [];

  // Code block: +5
  if (CODE_BLOCK_PATTERN.test(text)) {
    score += 5;
  }

  // @mention: +5
  if (AT_MENTION_PATTERN.test(text)) {
    score += 5;
  }

  // Situational context: +5
  if (SITUATIONAL_CONTEXT_PATTERN.test(text)) {
    score += 5;
  }

  // Cap at 15
  score = Math.min(score, 15);

  // Issue for debugging prompts with no context
  const isDebugRelated = /\b(error|에러|bug|버그|fix|고쳐|수정)\b/i.test(text);
  if (isDebugRelated && score === 0) {
    issues.push({
      type: "missing_context",
      severity: "high",
      description: "디버깅 요청에 에러 메시지나 상황 맥락이 없음 — 에러 로그 첨부 권장",
    });
  }

  return { score, issues };
}

/**
 * Compute Prompt Text Quality Score for a single prompt.
 * Optional context enables conversation-aware scoring adjustments.
 */
export function computePTQS(promptText: string, context?: PTQSContext): PromptTextQuality {
  if (!promptText || promptText.trim().length === 0) {
    return {
      specificity: 0,
      clarity: 0,
      scope: 25, // empty prompt has no scope issue
      contextProvision: 0,
      total: 25,
      issues: [],
    };
  }

  // Strip system/command prefixes
  const cleaned = promptText
    .replace(/<command-message>[\s\S]*?<\/command-message>/g, "")
    .replace(/<command-name>[\s\S]*?<\/command-name>/g, "")
    .replace(/<command-args>/g, "")
    .replace(/<\/command-args>/g, "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .trim();

  if (cleaned.length === 0) {
    return {
      specificity: 0,
      clarity: 0,
      scope: 25,
      contextProvision: 0,
      total: 25,
      issues: [],
    };
  }

  const spec = computeSpecificity(cleaned);
  let clarityResult = computeClarity(cleaned);
  let scopeResult = computeScope(cleaned);
  const contextResult = computeContextProvision(cleaned);

  let issues = [...spec.issues, ...clarityResult.issues, ...scopeResult.issues, ...contextResult.issues];
  let specScore = spec.score;
  let clarityScore = clarityResult.score;
  let scopeScore = scopeResult.score;

  // ─── Context-aware adjustments ──────────────────────────────────
  if (context) {
    const category = classifyPrompt(cleaned);

    // Continuation after active work: short prompts are valid
    if (
      category === "continuation" &&
      context.turnIndex > 0 &&
      (context.previousToolCount ?? 0) >= 3
    ) {
      clarityScore = Math.min(30, clarityScore + 15);
      issues = issues.filter((i) => i.type !== "too_short");
    }

    // Correction prompts: narrow scope is expected
    if (category === "correction" && context.turnIndex > 0) {
      scopeScore = Math.min(25, scopeScore + 10);
    }

    // First turn: add tip if no context provided
    if (context.turnIndex === 0 && contextResult.score === 0) {
      issues.push({
        type: "first_turn_tip",
        severity: "low",
        description: "첫 턴에서는 충분한 맥락 제공이 결과에 큰 영향 — @파일, 에러 로그, 요구사항을 포함하세요",
      });
    }

    // Repeated prompt detection
    if (context.previousPrompt && cleaned.length >= 3 && context.previousPrompt.length >= 3) {
      const sim = trigramJaccard(cleaned, context.previousPrompt);
      if (sim > 0.7) {
        specScore = Math.max(0, specScore - 5);
        issues.push({
          type: "repeated_prompt",
          severity: "medium",
          description: "직전 프롬프트와 매우 유사 — 다르게 접근하거나 추가 맥락을 포함하세요",
        });
      }
    }
  }

  const total = specScore + clarityScore + scopeScore + contextResult.score;

  return {
    specificity: specScore,
    clarity: clarityScore,
    scope: scopeScore,
    contextProvision: contextResult.score,
    total,
    issues,
  };
}

// ─── Coaching Data Builder ───────────────────────────────────────────


/**
 * Pearson correlation coefficient between two arrays.
 */
function pearsonCorrelation(xs: number[], ys: number[]): number {
  const n = xs.length;
  if (n < 3) return 0;

  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;

  let num = 0;
  let denomX = 0;
  let denomY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    denomX += dx * dx;
    denomY += dy * dy;
  }

  const denom = Math.sqrt(denomX * denomY);
  return denom > 0 ? Math.round((num / denom) * 1000) / 1000 : 0;
}

/**
 * Detect habit patterns from coaching turns grouped by category.
 */
function detectHabitPatterns(turns: TurnCoaching[]): HabitPattern[] {
  const patterns: HabitPattern[] = [];

  // Group by category
  const byCategory = new Map<PromptCategory, TurnCoaching[]>();
  for (const t of turns) {
    const arr = byCategory.get(t.category) ?? [];
    arr.push(t);
    byCategory.set(t.category, arr);
  }

  for (const [category, categoryTurns] of byCategory) {
    if (categoryTurns.length < 2) continue;

    const avgPTQS = Math.round(
      categoryTurns.reduce((s, t) => s + t.ptqs.total, 0) / categoryTurns.length
    );
    const avgPQS = Math.round(
      categoryTurns.reduce((s, t) => s + t.structuralPQS, 0) / categoryTurns.length
    );

    // Check for specific sub-patterns
    const shortCount = categoryTurns.filter((t) => t.promptText.length < 20).length;
    const noFileRefCount = categoryTurns.filter(
      (t) => t.ptqs.issues.some((i) => i.type === "no_file_ref")
    ).length;
    const overloadedCount = categoryTurns.filter(
      (t) => t.ptqs.issues.some((i) => i.type === "overloaded_scope")
    ).length;

    if (shortCount >= 2) {
      patterns.push({
        pattern: `short_${category}`,
        frequency: shortCount,
        avgPTQS,
        avgPQS,
        suggestion: `${category} 프롬프트가 너무 짧은 경향 (${shortCount}/${categoryTurns.length}회) — 의도와 제약 조건을 추가하면 결과 향상`,
      });
    }

    if (noFileRefCount >= 2) {
      patterns.push({
        pattern: `no_file_ref_${category}`,
        frequency: noFileRefCount,
        avgPTQS,
        avgPQS,
        suggestion: `${category} 프롬프트에 파일 경로 미포함 (${noFileRefCount}/${categoryTurns.length}회) — @파일 또는 경로 명시 권장`,
      });
    }

    if (overloadedCount >= 2) {
      patterns.push({
        pattern: `overloaded_${category}`,
        frequency: overloadedCount,
        avgPTQS,
        avgPQS,
        suggestion: `${category} 프롬프트에 다중 요청 포함 (${overloadedCount}/${categoryTurns.length}회) — 1턴 1요청으로 분할 권장`,
      });
    }

    // General category quality pattern (if below average)
    if (avgPTQS < 50 && categoryTurns.length >= 2) {
      patterns.push({
        pattern: `low_quality_${category}`,
        frequency: categoryTurns.length,
        avgPTQS,
        avgPQS,
        suggestion: `${category} 프롬프트의 평균 PTQS가 ${avgPTQS}으로 낮음 — 구체성과 맥락 제공을 강화할 것`,
      });
    }
  }

  return patterns.sort((a, b) => a.avgPTQS - b.avgPTQS);
}

/**
 * Build coaching data for a session analysis.
 */
export function buildCoachingData(analysis: SessionAnalysis): SessionCoachingData {
  const turnCoachings: TurnCoaching[] = analysis.turns.map((turn) => {
    const ptqs = computePTQS(turn.promptText);
    const category = classifyPrompt(turn.promptText);
    return {
      turnIndex: turn.index,
      promptText: turn.promptText,
      category,
      ptqs,
      structuralPQS: turn.structuralPQS.total,
      gap: turn.structuralPQS.total - ptqs.total,
    };
  });

  // Averages
  const avgPTQS = turnCoachings.length > 0
    ? Math.round(turnCoachings.reduce((s, t) => s + t.ptqs.total, 0) / turnCoachings.length)
    : 0;
  const avgStructuralPQS = analysis.summary.avgPQS;

  // Correlation
  const ptqsValues = turnCoachings.map((t) => t.ptqs.total);
  const pqsValues = turnCoachings.map((t) => t.structuralPQS);
  const correlation = pearsonCorrelation(ptqsValues, pqsValues);

  // Best/worst by PTQS
  const sorted = [...turnCoachings].sort((a, b) => a.ptqs.total - b.ptqs.total);
  const worstTurns = sorted.slice(0, 3);
  const bestTurns = sorted.slice(-3).reverse();

  // Similar prompt pairs with different outcomes
  const similarPairs: SimilarPromptPair[] = [];
  for (let i = 0; i < turnCoachings.length; i++) {
    for (let j = i + 1; j < turnCoachings.length; j++) {
      const a = turnCoachings[i];
      const b = turnCoachings[j];
      const sim = trigramJaccard(a.promptText, b.promptText);
      if (sim > 0.5 && Math.abs(a.structuralPQS - b.structuralPQS) >= 15) {
        similarPairs.push({
          turnA: a.turnIndex,
          turnB: b.turnIndex,
          similarity: Math.round(sim * 100) / 100,
          ptqsDiff: b.ptqs.total - a.ptqs.total,
          pqsDiff: b.structuralPQS - a.structuralPQS,
        });
      }
    }
  }

  // Habit patterns
  const habitPatterns = detectHabitPatterns(turnCoachings);

  return {
    sessionId: analysis.session.id,
    turns: turnCoachings,
    avgPTQS,
    avgStructuralPQS,
    correlation,
    worstTurns,
    bestTurns,
    similarPairs,
    habitPatterns,
  };
}
