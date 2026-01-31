import { readdir, stat, access } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";

const CLAUDE_DIR = join(homedir(), ".claude", "projects");

export interface ProjectInfo {
  path: string;
  encodedName: string;
  dirPath: string;
  sessionCount: number;
  sessionFiles: string[];
}

export interface SessionFileInfo {
  sessionId: string;
  filePath: string;
  sizeBytes: number;
  isAgent: boolean;
}

/**
 * Decode a Claude Code project directory name back to the original path.
 * The encoding replaces `/` with `-`, but directory names can also contain `-`.
 * We resolve ambiguity by checking which path actually exists on the filesystem.
 * e.g. "-Users-geusan-workspaces-projects-ocho-ocho-service"
 *    → "/Users/geusan/workspaces/projects/ocho/ocho-service"
 */
export async function decodeProjectPath(encodedName: string): Promise<string> {
  // Split by dashes (skip leading dash)
  const parts = encodedName.startsWith("-")
    ? encodedName.slice(1).split("-")
    : encodedName.split("-");

  // Greedily build the path by checking filesystem existence
  const resolved = await resolvePathParts(parts, 0, "/");
  return resolved ?? encodedName.replace(/-/g, "/"); // fallback
}

async function resolvePathParts(
  parts: string[],
  idx: number,
  currentPath: string
): Promise<string | null> {
  if (idx >= parts.length) return currentPath;

  // Try consuming multiple parts as a single directory name (with dashes)
  // Start from the longest possible match and work down
  for (let end = parts.length; end > idx; end--) {
    const segment = parts.slice(idx, end).join("-");
    const candidate = join(currentPath, segment);

    try {
      await access(candidate);
      const s = await stat(candidate);

      if (end === parts.length) {
        // We consumed all remaining parts
        return candidate;
      }

      if (s.isDirectory()) {
        const result = await resolvePathParts(parts, end, candidate);
        if (result) return result;
      }
    } catch {
      // Path doesn't exist, try shorter
    }
  }

  return null;
}

/**
 * List all Claude Code projects found in ~/.claude/projects/
 */
export async function listProjects(): Promise<ProjectInfo[]> {
  let entries: string[];
  try {
    entries = await readdir(CLAUDE_DIR);
  } catch {
    return [];
  }

  const projects: ProjectInfo[] = [];

  for (const entry of entries) {
    const dirPath = join(CLAUDE_DIR, entry);
    const s = await stat(dirPath).catch(() => null);
    if (!s?.isDirectory()) continue;

    const files = await readdir(dirPath).catch(() => [] as string[]);
    const sessionFiles = files.filter(
      (f) => f.endsWith(".jsonl") && !f.startsWith("agent-")
    );

    projects.push({
      path: await decodeProjectPath(entry),
      encodedName: entry,
      dirPath,
      sessionCount: sessionFiles.length,
      sessionFiles,
    });
  }

  return projects.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * List session files for a specific project.
 */
export async function listSessionFiles(
  projectPathOrEncoded: string
): Promise<SessionFileInfo[]> {
  // Try to find the project directory
  const projects = await listProjects();
  const project = projects.find(
    (p) =>
      p.path === projectPathOrEncoded ||
      p.encodedName === projectPathOrEncoded ||
      p.path.endsWith(projectPathOrEncoded)
  );

  if (!project) return [];

  const results: SessionFileInfo[] = [];

  for (const file of project.sessionFiles) {
    const filePath = join(project.dirPath, file);
    const s = await stat(filePath).catch(() => null);
    if (!s) continue;

    const sessionId = file.replace(".jsonl", "");
    results.push({
      sessionId,
      filePath,
      sizeBytes: s.size,
      isAgent: file.startsWith("agent-"),
    });
  }

  return results.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
}

/**
 * Find a session file by session ID (searches all projects).
 */
export async function findSessionFile(
  sessionId: string
): Promise<{ filePath: string; project: ProjectInfo } | null> {
  const projects = await listProjects();

  for (const project of projects) {
    const fileName = `${sessionId}.jsonl`;
    if (project.sessionFiles.includes(fileName)) {
      return {
        filePath: join(project.dirPath, fileName),
        project,
      };
    }
  }

  return null;
}
