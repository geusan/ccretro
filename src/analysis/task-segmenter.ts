import type { TurnAnalysis } from "./session-analyzer.js";
import type { WasteReport } from "./waste-detector.js";
import { classifyPrompt, type PromptCategory } from "./prompt-coach.js";
import { estimateCost } from "../utils/cost.js";
import type { TokenUsage } from "../parser/session-types.js";
import { trigramJaccard } from "../utils/text-similarity.js";

// ─── Interfaces ──────────────────────────────────────────────────────

export interface TaskSegment {
  /** Segment index within the session */
  index: number;
  /** Turn indices belonging to this segment */
  turnIndices: number[];
  /** Boundary reason that started this segment (null for the first) */
  boundaryReason: BoundaryReason | null;
  /** Dominant prompt category in this segment */
  category: PromptCategory;
  /** First prompt text (as label) */
  label: string;
  /** Metrics */
  metrics: TaskMetrics;
}

export type BoundaryReason =
  | "time_gap"      // >5 min gap between turns
  | "cwd_change"    // working directory changed
  | "compaction"    // context compaction occurred (prior context lost)
  | "topic_shift";  // low prompt similarity to previous turn

export interface TaskMetrics {
  turnCount: number;
  effectiveTurns: number;   // turns that are not corrections/duplicates
  correctionTurns: number;
  iterationRatio: number;   // effectiveTurns / turnCount
  totalInputTokens: number;
  totalOutputTokens: number;
  estimatedCostUsd: number;
  durationMinutes: number;
  toolErrors: number;
  avgPQS: number;
}

export interface TaskSegmentSummary {
  totalTasks: number;
  avgTurnsPerTask: number;
  avgIterationRatio: number;
  /** Tasks where iteration ratio < 0.7 */
  inefficientTasks: number;
  /** Most common boundary reason */
  primaryBoundaryReason: BoundaryReason | null;
}

// ─── Constants ───────────────────────────────────────────────────────

const TIME_GAP_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
const TOPIC_SIMILARITY_THRESHOLD = 0.15;      // below this = topic shift

// ─── Segmentation ────────────────────────────────────────────────────

/**
 * Segment session turns into logical task groups.
 * Boundaries are detected by: time gaps, cwd changes, compaction, topic shifts.
 */
export function segmentTasks(
  turns: TurnAnalysis[],
  waste: WasteReport,
  sessionModel: string | null,
): TaskSegment[] {
  if (turns.length === 0) return [];

  // Build correction/duplicate sets for iteration ratio per segment
  const correctionTurnSet = new Set<number>();
  for (const c of waste.corrections) {
    // The correction event marks the turn that was corrected;
    // the actual correction turn is c.turnIndex + 1
    if (c.turnIndex + 1 < turns.length) {
      correctionTurnSet.add(c.turnIndex + 1);
    }
  }
  for (const d of waste.duplicatePrompts) {
    correctionTurnSet.add(d.turnB);
  }

  const segments: TaskSegment[] = [];
  let currentTurnIndices: number[] = [0];

  for (let i = 1; i < turns.length; i++) {
    const prev = turns[i - 1];
    const curr = turns[i];
    const boundary = detectBoundary(prev, curr);

    if (boundary) {
      // Finalize previous segment
      segments.push(buildSegment(
        segments.length,
        currentTurnIndices,
        segments.length === 0 ? null : segments[segments.length - 1].boundaryReason,
        turns,
        correctionTurnSet,
        sessionModel,
      ));
      currentTurnIndices = [i];
      // Store the boundary reason on the NEW segment
      // (we'll set it after push below)
    } else {
      currentTurnIndices.push(i);
    }
  }

  // Finalize last segment
  segments.push(buildSegment(
    segments.length,
    currentTurnIndices,
    null, // will be overwritten below
    turns,
    correctionTurnSet,
    sessionModel,
  ));

  // Set boundary reasons: segment N's boundaryReason is why it split from segment N-1
  for (let i = 1; i < turns.length; i++) {
    const prev = turns[i - 1];
    const curr = turns[i];
    const boundary = detectBoundary(prev, curr);
    if (boundary) {
      // Find which segment starts with turn i
      const seg = segments.find(s => s.turnIndices[0] === i);
      if (seg) seg.boundaryReason = boundary;
    }
  }
  // First segment has no boundary
  if (segments.length > 0) segments[0].boundaryReason = null;

  return segments;
}

function detectBoundary(prev: TurnAnalysis, curr: TurnAnalysis): BoundaryReason | null {
  // 1. Time gap
  const prevTime = new Date(prev.timestamp).getTime();
  const currTime = new Date(curr.timestamp).getTime();
  if (currTime - prevTime > TIME_GAP_THRESHOLD_MS) {
    return "time_gap";
  }

  // 2. Context compaction (strong signal — prior context was lost)
  if (curr.hadCompaction) {
    return "compaction";
  }

  // 3. CWD change
  if (prev.cwd && curr.cwd && prev.cwd !== curr.cwd) {
    return "cwd_change";
  }

  // 4. Topic shift (trigram similarity)
  if (prev.promptText.length >= 10 && curr.promptText.length >= 10) {
    const sim = trigramJaccard(prev.promptText, curr.promptText);
    // Also check if the category changed — combined signal is stronger
    const prevCat = classifyPrompt(prev.promptText);
    const currCat = classifyPrompt(curr.promptText);
    // Corrections and continuations don't constitute topic shifts
    if (currCat !== "correction" && currCat !== "continuation") {
      if (sim < TOPIC_SIMILARITY_THRESHOLD && prevCat !== currCat) {
        return "topic_shift";
      }
    }
  }

  return null;
}

function buildSegment(
  index: number,
  turnIndices: number[],
  boundaryReason: BoundaryReason | null,
  turns: TurnAnalysis[],
  correctionTurnSet: Set<number>,
  sessionModel: string | null,
): TaskSegment {
  const segmentTurns = turnIndices.map(i => turns[i]);

  // Category: most common non-correction category
  const catCounts = new Map<PromptCategory, number>();
  for (const t of segmentTurns) {
    const cat = classifyPrompt(t.promptText);
    if (cat !== "correction" && cat !== "continuation") {
      catCounts.set(cat, (catCounts.get(cat) ?? 0) + 1);
    }
  }
  const category: PromptCategory = catCounts.size > 0
    ? [...catCounts.entries()].sort((a, b) => b[1] - a[1])[0][0]
    : "other";

  // Label: first non-correction prompt, truncated
  const firstPrompt = segmentTurns.find(t => {
    const cat = classifyPrompt(t.promptText);
    return cat !== "correction" && cat !== "continuation";
  })?.promptText ?? segmentTurns[0].promptText;
  const label = firstPrompt.slice(0, 80) + (firstPrompt.length > 80 ? "\u2026" : "");

  // Metrics
  const correctionTurns = turnIndices.filter(i => correctionTurnSet.has(i)).length;
  const effectiveTurns = turnIndices.length - correctionTurns;
  const iterationRatio = turnIndices.length > 0
    ? Math.round((effectiveTurns / turnIndices.length) * 1000) / 1000
    : 1.0;

  const totalInputTokens = segmentTurns.reduce((s, t) => s + t.inputTokens, 0);
  const totalOutputTokens = segmentTurns.reduce((s, t) => s + t.outputTokens, 0);
  const toolErrors = segmentTurns.reduce((s, t) => s + t.toolErrors, 0);

  const avgPQS = segmentTurns.length > 0
    ? Math.round(segmentTurns.reduce((s, t) => s + t.structuralPQS.total, 0) / segmentTurns.length)
    : 0;

  // Duration
  const firstTime = new Date(segmentTurns[0].timestamp).getTime();
  const lastTime = new Date(segmentTurns[segmentTurns.length - 1].timestamp).getTime();
  const durationMinutes = Math.round((lastTime - firstTime) / 60000 * 10) / 10;

  // Cost
  const model = sessionModel ?? "claude-sonnet-4-5-20250929";
  const usage: TokenUsage = {
    input_tokens: totalInputTokens,
    output_tokens: totalOutputTokens,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };
  const estimatedCost = estimateCost(usage, model);

  return {
    index,
    turnIndices,
    boundaryReason,
    category,
    label,
    metrics: {
      turnCount: turnIndices.length,
      effectiveTurns,
      correctionTurns,
      iterationRatio,
      totalInputTokens,
      totalOutputTokens,
      estimatedCostUsd: estimatedCost,
      durationMinutes,
      toolErrors,
      avgPQS,
    },
  };
}

// ─── Summary ─────────────────────────────────────────────────────────

export function summarizeSegments(segments: TaskSegment[]): TaskSegmentSummary {
  if (segments.length === 0) {
    return {
      totalTasks: 0,
      avgTurnsPerTask: 0,
      avgIterationRatio: 1.0,
      inefficientTasks: 0,
      primaryBoundaryReason: null,
    };
  }

  const totalTurns = segments.reduce((s, seg) => s + seg.metrics.turnCount, 0);
  const avgTurnsPerTask = Math.round((totalTurns / segments.length) * 10) / 10;

  // Weighted average iteration ratio (by turn count)
  const weightedSum = segments.reduce(
    (s, seg) => s + seg.metrics.iterationRatio * seg.metrics.turnCount,
    0,
  );
  const avgIterationRatio = totalTurns > 0
    ? Math.round((weightedSum / totalTurns) * 1000) / 1000
    : 1.0;

  const inefficientTasks = segments.filter(s => s.metrics.iterationRatio < 0.7).length;

  // Most common boundary reason (excluding first segment which is null)
  const reasonCounts = new Map<BoundaryReason, number>();
  for (const seg of segments) {
    if (seg.boundaryReason) {
      reasonCounts.set(seg.boundaryReason, (reasonCounts.get(seg.boundaryReason) ?? 0) + 1);
    }
  }
  const primaryBoundaryReason = reasonCounts.size > 0
    ? [...reasonCounts.entries()].sort((a, b) => b[1] - a[1])[0][0]
    : null;

  return {
    totalTasks: segments.length,
    avgTurnsPerTask,
    avgIterationRatio,
    inefficientTasks,
    primaryBoundaryReason,
  };
}

// ─── Utilities ───────────────────────────────────────────────────────

