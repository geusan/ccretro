import type { Turn } from "./turn-builder.js";
import { trigramJaccard, setJaccard, extractFilePaths } from "../utils/text-similarity.js";
import { classifyPrompt } from "./prompt-coach.js";

// ─── Types ──────────────────────────────────────────────────────────

export type KeywordStrength = "strong" | "moderate" | "weak";

export interface CorrectionSignal {
  turnIndex: number;
  targetIndex: number;
  keywordStrength: KeywordStrength;
  matchedKeywords: string[];
  timeDeltaMs: number;
}

export interface ReliabilityFactors {
  keywordSignalScore: number;
  temporalProximityScore: number;
  semanticCoherenceScore: number;
  toolOverlapScore: number;
  resolutionScore: number;
}

export type AnalysisUnit = "chain" | "chain_with_context" | "session";

export interface CorrectionChain {
  chainId: number;
  originTurnIndex: number;
  correctionTurnIndices: number[];
  resolutionTurnIndex: number | null;
  allTurnIndices: number[];
  length: number;
  resolved: boolean;
  reliability: number;
  reliabilityFactors: ReliabilityFactors;
  analysisUnit: AnalysisUnit;
  wasteTokens: number;
  totalTokens: number;
}

export interface ChainDetectionResult {
  chains: CorrectionChain[];
  unchainedTurnIndices: number[];
  avgChainReliability: number;
  sessionAnalysisUnit: AnalysisUnit;
}

// ─── Keyword Strengths ──────────────────────────────────────────────

interface KeywordEntry {
  keyword: string;
  strength: KeywordStrength;
}

const KEYWORD_STRENGTHS: KeywordEntry[] = [
  // Strong: unambiguous correction intent
  { keyword: "wrong", strength: "strong" },
  { keyword: "undo", strength: "strong" },
  { keyword: "revert", strength: "strong" },
  { keyword: "go back", strength: "strong" },
  { keyword: "start over", strength: "strong" },
  { keyword: "잘못", strength: "strong" },
  { keyword: "되돌", strength: "strong" },
  { keyword: "취소", strength: "strong" },
  { keyword: "아닌데", strength: "strong" },
  { keyword: "그게 아니라", strength: "strong" },
  // Moderate
  { keyword: "no,", strength: "moderate" },
  { keyword: "no ", strength: "moderate" },
  { keyword: "not that", strength: "moderate" },
  { keyword: "try again", strength: "moderate" },
  { keyword: "다시", strength: "moderate" },
  { keyword: "아니", strength: "moderate" },
  // Weak
  { keyword: "instead", strength: "weak" },
  { keyword: "actually", strength: "weak" },
];

const STRENGTH_SCORES: Record<KeywordStrength, number> = {
  strong: 1.0,
  moderate: 0.65,
  weak: 0.3,
};

// ─── Signal Detection ───────────────────────────────────────────────

export function buildCorrectionSignals(turns: Turn[]): CorrectionSignal[] {
  const signals: CorrectionSignal[] = [];

  for (let i = 1; i < turns.length; i++) {
    const current = turns[i];
    const prev = turns[i - 1];
    const promptLower = current.promptText.toLowerCase();

    const matched: KeywordEntry[] = [];
    for (const entry of KEYWORD_STRENGTHS) {
      if (promptLower.includes(entry.keyword.toLowerCase())) {
        matched.push(entry);
      }
    }

    if (matched.length === 0) continue;

    // Also check if classifyPrompt marks it as correction
    const cat = classifyPrompt(current.promptText);
    if (cat !== "correction" && matched.every((m) => m.strength === "weak")) {
      continue; // weak keywords alone without category confirmation → skip
    }

    const timeDelta = current.timestamp.getTime() - prev.timestamp.getTime();
    const bestStrength = matched.reduce<KeywordStrength>(
      (best, m) =>
        STRENGTH_SCORES[m.strength] > STRENGTH_SCORES[best]
          ? m.strength
          : best,
      matched[0].strength
    );

    signals.push({
      turnIndex: i,
      targetIndex: i - 1,
      keywordStrength: bestStrength,
      matchedKeywords: matched.map((m) => m.keyword),
      timeDeltaMs: timeDelta,
    });
  }

  return signals;
}

// ─── Chain Building ─────────────────────────────────────────────────

export function buildCorrectionChains(
  turns: Turn[],
  signals: CorrectionSignal[]
): ChainDetectionResult {
  if (signals.length === 0) {
    return {
      chains: [],
      unchainedTurnIndices: turns.map((_, i) => i),
      avgChainReliability: 0,
      sessionAnalysisUnit: "session",
    };
  }

  const sorted = [...signals].sort((a, b) => a.turnIndex - b.turnIndex);
  const chains: CorrectionChain[] = [];
  let chainId = 0;

  let currentOrigin = sorted[0].targetIndex;
  let currentCorrections = [sorted[0].turnIndex];

  for (let i = 1; i < sorted.length; i++) {
    const sig = sorted[i];
    const lastCorrection = currentCorrections[currentCorrections.length - 1];

    // Continuation: gap of at most 1 non-correction turn
    if (sig.turnIndex - lastCorrection <= 2 && sig.targetIndex >= currentOrigin) {
      currentCorrections.push(sig.turnIndex);
    } else {
      // Finalize current chain
      chains.push(
        finalizeChain(chainId++, currentOrigin, currentCorrections, turns, sorted)
      );
      currentOrigin = sig.targetIndex;
      currentCorrections = [sig.turnIndex];
    }
  }

  // Finalize last chain
  chains.push(
    finalizeChain(chainId++, currentOrigin, currentCorrections, turns, sorted)
  );

  // Determine unchained turns
  const chainedTurnSet = new Set<number>();
  for (const chain of chains) {
    for (const idx of chain.allTurnIndices) {
      chainedTurnSet.add(idx);
    }
  }
  const unchainedTurnIndices = turns
    .map((_, i) => i)
    .filter((i) => !chainedTurnSet.has(i));

  // Session-level analysis unit
  const avgReliability =
    chains.length > 0
      ? chains.reduce((sum, c) => sum + c.reliability, 0) / chains.length
      : 0;

  const highConfidenceCount = chains.filter(
    (c) => c.analysisUnit === "chain"
  ).length;
  const sessionAnalysisUnit: AnalysisUnit =
    chains.length > 0 && highConfidenceCount / chains.length >= 0.6
      ? "chain"
      : "session";

  return {
    chains,
    unchainedTurnIndices,
    avgChainReliability: Math.round(avgReliability * 1000) / 1000,
    sessionAnalysisUnit,
  };
}

// ─── Chain Finalization ─────────────────────────────────────────────

function finalizeChain(
  chainId: number,
  originIndex: number,
  correctionIndices: number[],
  turns: Turn[],
  signals: CorrectionSignal[]
): CorrectionChain {
  const lastCorrection = correctionIndices[correctionIndices.length - 1];

  // Find resolution: first non-correction turn after chain
  let resolutionIndex: number | null = null;
  let resolved = false;
  if (lastCorrection + 1 < turns.length) {
    const candidate = turns[lastCorrection + 1];
    const candidateSignals = signals.filter(
      (s) => s.turnIndex === lastCorrection + 1
    );
    if (candidateSignals.length === 0) {
      resolutionIndex = lastCorrection + 1;
      resolved = candidate.toolErrors === 0;
    }
  }

  const allTurnIndices = [originIndex, ...correctionIndices];
  if (resolutionIndex !== null) allTurnIndices.push(resolutionIndex);

  // Compute reliability factors
  const reliabilityFactors = computeReliability(
    originIndex,
    correctionIndices,
    resolutionIndex,
    resolved,
    turns,
    signals
  );

  const reliability =
    0.20 * reliabilityFactors.keywordSignalScore +
    0.15 * reliabilityFactors.temporalProximityScore +
    0.20 * reliabilityFactors.semanticCoherenceScore +
    0.20 * reliabilityFactors.toolOverlapScore +
    0.10 * reliabilityFactors.resolutionScore +
    0.15 * 0.5; // neutral LLM score (no LLM data by default)

  // Renormalize without LLM weight
  const totalWeight = 0.20 + 0.15 + 0.20 + 0.20 + 0.10;
  const reliabilityNoLLM =
    (0.20 * reliabilityFactors.keywordSignalScore +
      0.15 * reliabilityFactors.temporalProximityScore +
      0.20 * reliabilityFactors.semanticCoherenceScore +
      0.20 * reliabilityFactors.toolOverlapScore +
      0.10 * reliabilityFactors.resolutionScore) /
    totalWeight;

  const finalReliability = Math.round(reliabilityNoLLM * 1000) / 1000;

  // Waste & total tokens
  let wasteTokens = 0;
  let totalTokens = 0;
  for (const idx of [originIndex, ...correctionIndices]) {
    const turn = turns[idx];
    if (turn) {
      totalTokens += turn.inputTokens + turn.outputTokens;
    }
  }
  // Waste = tokens from correction turns only
  for (const idx of correctionIndices) {
    const turn = turns[idx];
    if (turn) {
      wasteTokens += turn.outputTokens;
    }
  }

  const analysisUnit = determineAnalysisUnit(finalReliability);

  return {
    chainId,
    originTurnIndex: originIndex,
    correctionTurnIndices: correctionIndices,
    resolutionTurnIndex: resolutionIndex,
    allTurnIndices,
    length: correctionIndices.length,
    resolved,
    reliability: finalReliability,
    reliabilityFactors,
    analysisUnit,
    wasteTokens,
    totalTokens,
  };
}

// ─── Reliability Scoring ────────────────────────────────────────────

function computeReliability(
  originIndex: number,
  correctionIndices: number[],
  resolutionIndex: number | null,
  resolved: boolean,
  turns: Turn[],
  signals: CorrectionSignal[]
): ReliabilityFactors {
  // 1. Keyword signal score
  const chainSignals = signals.filter((s) =>
    correctionIndices.includes(s.turnIndex)
  );
  const keywordSignalScore =
    chainSignals.length > 0
      ? chainSignals.reduce(
          (sum, s) => sum + STRENGTH_SCORES[s.keywordStrength],
          0
        ) / chainSignals.length
      : 0;

  // 2. Temporal proximity score
  const allIndices = [originIndex, ...correctionIndices];
  const timeGaps: number[] = [];
  for (let i = 1; i < allIndices.length; i++) {
    const prev = turns[allIndices[i - 1]];
    const curr = turns[allIndices[i]];
    if (prev && curr) {
      timeGaps.push(curr.timestamp.getTime() - prev.timestamp.getTime());
    }
  }
  const avgGapMs =
    timeGaps.length > 0
      ? timeGaps.reduce((a, b) => a + b, 0) / timeGaps.length
      : Infinity;
  const temporalProximityScore = scoreTemporalProximity(avgGapMs);

  // 3. Semantic coherence (trigram Jaccard between correction prompts)
  const correctionPrompts = correctionIndices
    .map((i) => turns[i]?.promptText ?? "")
    .filter((p) => p.length >= 3);

  let semanticCoherenceScore = 0.5; // default if not enough data
  if (correctionPrompts.length >= 2) {
    let totalSim = 0;
    let pairs = 0;
    for (let i = 0; i < correctionPrompts.length; i++) {
      for (let j = i + 1; j < correctionPrompts.length; j++) {
        totalSim += trigramJaccard(correctionPrompts[i], correctionPrompts[j]);
        pairs++;
      }
    }
    const avgSim = pairs > 0 ? totalSim / pairs : 0;
    if (avgSim > 0.4) semanticCoherenceScore = 1.0;
    else if (avgSim > 0.2) semanticCoherenceScore = 0.6;
    else semanticCoherenceScore = 0.3;

    // Bonus if all share same category
    const categories = correctionIndices.map((i) =>
      classifyPrompt(turns[i]?.promptText ?? "")
    );
    const allSameCategory = categories.every((c) => c === categories[0]);
    if (
      allSameCategory &&
      (categories[0] === "correction" || categories[0] === "debugging")
    ) {
      semanticCoherenceScore = Math.min(1.0, semanticCoherenceScore + 0.2);
    }
  }

  // 4. Tool overlap score
  const chainTurnIndices = [originIndex, ...correctionIndices];
  if (resolutionIndex !== null) chainTurnIndices.push(resolutionIndex);

  const allToolSets = chainTurnIndices.map(
    (i) => new Set(turns[i]?.toolsUsed ?? [])
  );
  const allFileSets = chainTurnIndices.map((i) =>
    extractFilePaths(turns[i]?.toolUses ?? [])
  );

  let toolOverlapScore = 0.5;
  if (allToolSets.length >= 2) {
    let toolSim = 0;
    let fileSim = 0;
    let pairs = 0;
    for (let i = 0; i < allToolSets.length; i++) {
      for (let j = i + 1; j < allToolSets.length; j++) {
        toolSim += setJaccard(allToolSets[i], allToolSets[j]);
        fileSim += setJaccard(allFileSets[i], allFileSets[j]);
        pairs++;
      }
    }
    if (pairs > 0) {
      toolOverlapScore = 0.6 * (toolSim / pairs) + 0.4 * (fileSim / pairs);
    }
  }

  // 5. Resolution score
  let resolutionScore: number;
  if (resolved) {
    resolutionScore = 1.0;
  } else if (resolutionIndex !== null) {
    // Resolution exists but had errors
    resolutionScore = 0.6;
  } else {
    // No resolution (session ended mid-chain)
    resolutionScore = 0.3;
  }

  return {
    keywordSignalScore: Math.round(keywordSignalScore * 1000) / 1000,
    temporalProximityScore: Math.round(temporalProximityScore * 1000) / 1000,
    semanticCoherenceScore: Math.round(semanticCoherenceScore * 1000) / 1000,
    toolOverlapScore: Math.round(toolOverlapScore * 1000) / 1000,
    resolutionScore: Math.round(resolutionScore * 1000) / 1000,
  };
}

function scoreTemporalProximity(avgGapMs: number): number {
  const seconds = avgGapMs / 1000;
  if (seconds <= 15) return 1.0;
  if (seconds <= 30) return 0.85;
  if (seconds <= 60) return 0.7;
  if (seconds <= 120) return 0.5;
  if (seconds <= 300) return 0.3;
  return 0.1;
}

function determineAnalysisUnit(reliability: number): AnalysisUnit {
  if (reliability >= 0.8) return "chain";
  if (reliability >= 0.5) return "chain_with_context";
  return "session";
}

// ─── Turn Annotation ────────────────────────────────────────────────

export type ChainRole = "origin" | "correction" | "resolution";

export function annotateTurnsWithChains(
  turns: Turn[],
  chains: CorrectionChain[]
): void {
  for (const chain of chains) {
    const originTurn = turns[chain.originTurnIndex];
    if (originTurn) {
      (originTurn as Turn & { chainId?: number; chainRole?: ChainRole }).chainId = chain.chainId;
      (originTurn as Turn & { chainId?: number; chainRole?: ChainRole }).chainRole = "origin";
    }
    for (const idx of chain.correctionTurnIndices) {
      const turn = turns[idx];
      if (turn) {
        (turn as Turn & { chainId?: number; chainRole?: ChainRole }).chainId = chain.chainId;
        (turn as Turn & { chainId?: number; chainRole?: ChainRole }).chainRole = "correction";
      }
    }
    if (chain.resolutionTurnIndex !== null) {
      const resTurn = turns[chain.resolutionTurnIndex];
      if (resTurn) {
        (resTurn as Turn & { chainId?: number; chainRole?: ChainRole }).chainId = chain.chainId;
        (resTurn as Turn & { chainId?: number; chainRole?: ChainRole }).chainRole = "resolution";
      }
    }
  }
}
