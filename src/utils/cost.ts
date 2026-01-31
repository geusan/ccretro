import type { TokenUsage } from "../parser/session-types.js";

interface ModelConfig {
  inputPerMillion: number;
  outputPerMillion: number;
  cacheCreatePerMillion: number;
  cacheReadPerMillion: number;
  contextWindow: number;
}

const MODELS: Record<string, ModelConfig> = {
  // Opus 4.5
  "claude-opus-4-5-20251101": {
    inputPerMillion: 15,
    outputPerMillion: 75,
    cacheCreatePerMillion: 18.75,
    cacheReadPerMillion: 1.5,
    contextWindow: 200_000,
  },
  // Sonnet 4.5
  "claude-sonnet-4-5-20250929": {
    inputPerMillion: 3,
    outputPerMillion: 15,
    cacheCreatePerMillion: 3.75,
    cacheReadPerMillion: 0.3,
    contextWindow: 200_000,
  },
  // Haiku 3.5
  "claude-haiku-3-5-20241022": {
    inputPerMillion: 0.8,
    outputPerMillion: 4,
    cacheCreatePerMillion: 1,
    cacheReadPerMillion: 0.08,
    contextWindow: 200_000,
  },
};

const DEFAULT_MODEL: ModelConfig = MODELS["claude-sonnet-4-5-20250929"];

function getModel(model: string): ModelConfig {
  if (MODELS[model]) return MODELS[model];

  if (model.includes("opus")) return MODELS["claude-opus-4-5-20251101"];
  if (model.includes("haiku")) return MODELS["claude-haiku-3-5-20241022"];
  if (model.includes("sonnet")) return MODELS["claude-sonnet-4-5-20250929"];

  return DEFAULT_MODEL;
}

export function getContextWindow(model: string): number {
  return getModel(model).contextWindow;
}

export function estimateCost(usage: TokenUsage, model: string): number {
  const pricing = getModel(model);
  const cost =
    (usage.input_tokens * pricing.inputPerMillion +
      usage.output_tokens * pricing.outputPerMillion +
      usage.cache_creation_input_tokens * pricing.cacheCreatePerMillion +
      usage.cache_read_input_tokens * pricing.cacheReadPerMillion) /
    1_000_000;
  return Math.round(cost * 10000) / 10000; // 4 decimal places
}

export function formatCost(usd: number): string {
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}
