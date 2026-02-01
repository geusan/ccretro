import type { ToolUseContent } from "../parser/session-types.js";

/**
 * Generate trigram set from a string.
 */
export function getTrigrams(s: string): Set<string> {
  const trigrams = new Set<string>();
  for (let i = 0; i <= s.length - 3; i++) {
    trigrams.add(s.slice(i, i + 3));
  }
  return trigrams;
}

/**
 * Compute Jaccard similarity between trigram sets of two strings.
 */
export function trigramJaccard(a: string, b: string): number {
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

/**
 * Jaccard similarity between two sets.
 */
export function setJaccard<T>(a: Set<T>, b: Set<T>): number {
  if (a.size === 0 && b.size === 0) return 0;

  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection++;
  }

  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

/**
 * Extract file paths from tool use inputs.
 */
export function extractFilePaths(toolUses: ToolUseContent[]): Set<string> {
  const paths = new Set<string>();
  for (const tool of toolUses) {
    const input = tool.input;
    if (typeof input.file_path === "string") paths.add(input.file_path);
    if (typeof input.path === "string") paths.add(input.path);
    if (typeof input.pattern === "string" && input.pattern.includes("/")) {
      paths.add(input.pattern);
    }
    if (typeof input.command === "string") {
      const matches = input.command.match(/(?:\/[\w\-./]+)+/g);
      if (matches) matches.forEach((m) => paths.add(m));
    }
  }
  return paths;
}
