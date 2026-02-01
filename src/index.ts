// Public API for programmatic usage
export { computePTQS, classifyPrompt, buildCoachingData } from "./analysis/prompt-coach.js";
export type {
  PromptTextQuality,
  PromptCategory,
  PromptIssue,
  PTQSContext,
  SessionCoachingData,
  TurnCoaching,
} from "./analysis/prompt-coach.js";

export { analyzeSession } from "./analysis/session-analyzer.js";
export type { SessionAnalysis, TurnAnalysis } from "./analysis/session-analyzer.js";

export { readAllRecords, readSessionRecords } from "./parser/session-reader.js";
export { listProjects, listSessionFiles, findSessionFile } from "./parser/project-discovery.js";
