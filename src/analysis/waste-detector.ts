import type { SessionRecord, SystemRecord } from "../parser/session-types.js";
import type { Turn } from "./turn-builder.js";

export interface ErrorRetryLoop {
  turnIndex: number;
  tool: string;
  errorCount: number;
  wasteTokens: number;
}

export interface CorrectionEvent {
  turnIndex: number;
  triggerWords: string[];
}

export interface DuplicatePrompt {
  turnA: number;
  turnB: number;
  similarity: number;
}

export interface InefficientToolUse {
  turnIndex: number;
  tool: string;
  suggestion: string;
}

export interface WasteReport {
  errorRetryLoops: ErrorRetryLoop[];
  corrections: CorrectionEvent[];
  duplicatePrompts: DuplicatePrompt[];
  inefficientTools: InefficientToolUse[];
  contextCompactions: number;
  totalWasteTokens: number;
  wasteRate: number;
}

const CORRECTION_KEYWORDS_EN = [
  "no,",
  "no ",
  "not that",
  "wrong",
  "instead",
  "actually",
  "try again",
  "undo",
  "revert",
  "go back",
  "start over",
];
const CORRECTION_KEYWORDS_KO = [
  "아니",
  "다시",
  "되돌",
  "취소",
  "잘못",
  "아닌데",
  "그게 아니라",
];
const ALL_CORRECTION_KEYWORDS = [
  ...CORRECTION_KEYWORDS_EN,
  ...CORRECTION_KEYWORDS_KO,
];

// Tool inefficiency patterns: { badPattern, suggestion }
const TOOL_INEFFICIENCIES: Array<{
  pattern: RegExp;
  suggestion: string;
}> = [
  { pattern: /^Bash\(cat\s/, suggestion: "Read tool is more efficient than Bash(cat)" },
  { pattern: /^Bash\(grep\s/, suggestion: "Grep tool is more efficient than Bash(grep)" },
  { pattern: /^Bash\(find\s/, suggestion: "Glob tool is more efficient than Bash(find)" },
  { pattern: /^Bash\(head\s/, suggestion: "Read tool with offset/limit is more efficient" },
  { pattern: /^Bash\(tail\s/, suggestion: "Read tool with offset/limit is more efficient" },
];

export function detectWaste(
  turns: Turn[],
  records: SessionRecord[]
): WasteReport {
  const errorRetryLoops = detectErrorRetryLoops(turns);
  const corrections = detectCorrections(turns);
  const duplicatePrompts = detectDuplicatePrompts(turns);
  const inefficientTools = detectInefficientTools(turns);
  const contextCompactions = countCompactions(records);

  // Calculate waste tokens
  let totalWasteTokens = 0;
  for (const loop of errorRetryLoops) {
    totalWasteTokens += loop.wasteTokens;
  }
  // Corrections waste = output tokens of turns that were corrected
  for (const corr of corrections) {
    if (corr.turnIndex < turns.length) {
      totalWasteTokens += turns[corr.turnIndex].outputTokens;
    }
  }
  // Duplicate prompts waste = output tokens of the later (redundant) turn
  const countedDupTurns = new Set<number>();
  for (const dup of duplicatePrompts) {
    if (!countedDupTurns.has(dup.turnB) && dup.turnB < turns.length) {
      totalWasteTokens += turns[dup.turnB].outputTokens;
      countedDupTurns.add(dup.turnB);
    }
  }
  // Inefficient tool waste = proportional output tokens for each inefficient tool call
  for (const ineff of inefficientTools) {
    if (ineff.turnIndex < turns.length) {
      const turn = turns[ineff.turnIndex];
      const tokensPerTool = turn.outputTokens / Math.max(turn.toolUses.length, 1);
      totalWasteTokens += Math.round(tokensPerTool);
    }
  }
  // Context compaction waste = output tokens of turns where compaction occurred
  // (compacted context means prior work was partially lost, requiring regeneration)
  for (const turn of turns) {
    if (turn.hadCompaction) {
      totalWasteTokens += turn.outputTokens;
    }
  }

  const totalOutputTokens = turns.reduce((s, t) => s + t.outputTokens, 0);
  const wasteRate =
    totalOutputTokens > 0 ? totalWasteTokens / totalOutputTokens : 0;

  return {
    errorRetryLoops,
    corrections,
    duplicatePrompts,
    inefficientTools,
    contextCompactions,
    totalWasteTokens,
    wasteRate: Math.round(wasteRate * 1000) / 1000,
  };
}

function detectErrorRetryLoops(turns: Turn[]): ErrorRetryLoop[] {
  const loops: ErrorRetryLoop[] = [];

  for (const turn of turns) {
    // Group consecutive tool uses by name, checking for errors between them
    const toolSequence: Array<{
      name: string;
      hadError: boolean;
      tokens: number;
    }> = [];

    for (let i = 0; i < turn.toolUses.length; i++) {
      const toolUse = turn.toolUses[i];
      // Check if there's a corresponding error result
      const result = turn.toolResults.find(
        (r) => r.tool_use_id === toolUse.id
      );
      const hadError = result?.is_error === true;
      toolSequence.push({
        name: toolUse.name,
        hadError,
        tokens: turn.outputTokens / Math.max(turn.toolUses.length, 1),
      });
    }

    // Find consecutive same-tool calls with errors
    let currentTool: string | null = null;
    let errorCount = 0;
    let wasteTokens = 0;

    for (const item of toolSequence) {
      if (item.name === currentTool && item.hadError) {
        errorCount++;
        wasteTokens += item.tokens;
      } else if (item.hadError) {
        if (errorCount >= 2) {
          loops.push({
            turnIndex: turn.index,
            tool: currentTool!,
            errorCount,
            wasteTokens: Math.round(wasteTokens),
          });
        }
        currentTool = item.name;
        errorCount = 1;
        wasteTokens = item.tokens;
      } else {
        if (errorCount >= 2 && currentTool) {
          loops.push({
            turnIndex: turn.index,
            tool: currentTool,
            errorCount,
            wasteTokens: Math.round(wasteTokens),
          });
        }
        currentTool = item.name;
        errorCount = 0;
        wasteTokens = 0;
      }
    }

    if (errorCount >= 2 && currentTool) {
      loops.push({
        turnIndex: turn.index,
        tool: currentTool,
        errorCount,
        wasteTokens: Math.round(wasteTokens),
      });
    }
  }

  return loops;
}

function detectCorrections(turns: Turn[]): CorrectionEvent[] {
  const corrections: CorrectionEvent[] = [];

  for (let i = 1; i < turns.length; i++) {
    const prev = turns[i - 1];
    const curr = turns[i];

    const timeDiff = curr.timestamp.getTime() - prev.timestamp.getTime();
    if (timeDiff > 60_000) continue; // More than 60s apart

    const promptLower = curr.promptText.toLowerCase();
    const found = ALL_CORRECTION_KEYWORDS.filter((kw) =>
      promptLower.includes(kw.toLowerCase())
    );

    if (found.length > 0) {
      corrections.push({
        turnIndex: i - 1, // The turn that was corrected
        triggerWords: found,
      });
    }
  }

  return corrections;
}

function detectDuplicatePrompts(turns: Turn[]): DuplicatePrompt[] {
  const duplicates: DuplicatePrompt[] = [];

  for (let i = 0; i < turns.length; i++) {
    for (let j = i + 1; j < turns.length; j++) {
      const sim = trigramJaccard(turns[i].promptText, turns[j].promptText);
      if (sim > 0.7) {
        duplicates.push({
          turnA: i,
          turnB: j,
          similarity: Math.round(sim * 100) / 100,
        });
      }
    }
  }

  return duplicates;
}

function detectInefficientTools(turns: Turn[]): InefficientToolUse[] {
  const inefficient: InefficientToolUse[] = [];

  for (const turn of turns) {
    for (const toolUse of turn.toolUses) {
      const toolName = toolUse.name;
      const input = JSON.stringify(toolUse.input);
      const fullName = `${toolName}(${input.slice(0, 50)}`;

      for (const { pattern, suggestion } of TOOL_INEFFICIENCIES) {
        if (pattern.test(fullName)) {
          inefficient.push({
            turnIndex: turn.index,
            tool: toolName,
            suggestion,
          });
          break;
        }
      }
    }
  }

  return inefficient;
}

function countCompactions(records: SessionRecord[]): number {
  return records.filter(
    (r): r is SystemRecord =>
      r.type === "system" &&
      (r as SystemRecord).subtype === "compact_boundary"
  ).length;
}

/**
 * Compute Jaccard similarity between trigram sets of two strings.
 */
function trigramJaccard(a: string, b: string): number {
  if (a.length < 3 || b.length < 3) return 0;

  const trigramsA = getTrigrams(a.toLowerCase());
  const trigramsB = getTrigrams(b.toLowerCase());

  let intersection = 0;
  for (const t of trigramsA) {
    if (trigramsB.has(t)) intersection++;
  }

  const union = trigramsA.size + trigramsB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function getTrigrams(s: string): Set<string> {
  const trigrams = new Set<string>();
  for (let i = 0; i <= s.length - 3; i++) {
    trigrams.add(s.slice(i, i + 3));
  }
  return trigrams;
}
