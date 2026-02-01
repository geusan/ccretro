/**
 * LLM client that delegates to the local `claude` CLI.
 * No API key required — uses the user's existing Claude Code authentication.
 *
 * Long prompts are written to a temp file and piped via stdin to avoid
 * OS argument-length limits.
 */

import { spawn } from "node:child_process";
import { tmpdir } from "node:os";

export interface LLMClientConfig {
  /** Model alias: "haiku", "sonnet", "opus", or full model ID */
  model: string;
  maxRetries: number;
}

export interface LLMMessage {
  role: "user" | "assistant";
  content: string;
}

const DEFAULT_CONFIG: LLMClientConfig = {
  model: "haiku",
  maxRetries: 1,
};

export class LLMClient {
  private config: LLMClientConfig;

  constructor(config?: Partial<LLMClientConfig>) {
    // Filter out undefined values so they don't override defaults
    const cleaned: Partial<LLMClientConfig> = {};
    if (config) {
      for (const [k, v] of Object.entries(config)) {
        if (v !== undefined) (cleaned as Record<string, unknown>)[k] = v;
      }
    }
    this.config = { ...DEFAULT_CONFIG, ...cleaned };
  }

  /** Check if `claude` CLI is available on the system. */
  static async isAvailable(): Promise<boolean> {
    return new Promise((resolve) => {
      const child = spawn("claude", ["--version"], {
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.on("close", (code) => resolve(code === 0));
      child.on("error", () => resolve(false));
    });
  }

  /**
   * Send a prompt to Claude CLI and get a text response.
   * Returns null if CLI fails after retries.
   */
  async complete(
    messages: LLMMessage[],
    options?: { system?: string }
  ): Promise<{ text: string } | null> {
    const parts: string[] = [];
    for (const msg of messages) {
      parts.push(msg.content);
    }
    const prompt = parts.join("\n\n");

    for (let attempt = 0; attempt <= this.config.maxRetries; attempt++) {
      try {
        const text = await this.runClaude(prompt, options?.system);
        if (text !== null) {
          return { text };
        }
      } catch {
        // retry
      }
      if (attempt < this.config.maxRetries) {
        await sleep(1000 * (attempt + 1));
      }
    }

    return null;
  }

  /**
   * Send a prompt and parse the response as JSON.
   * Returns null if parsing fails or CLI fails.
   */
  async completeJSON<T>(
    messages: LLMMessage[],
    options?: { system?: string }
  ): Promise<{ data: T } | null> {
    const result = await this.complete(messages, options);
    if (!result) {
      process.stderr.write("[ccretro] LLM: claude CLI returned no result\n");
      return null;
    }

    try {
      const jsonStr = extractJSON(result.text);
      const data = JSON.parse(jsonStr) as T;
      return { data };
    } catch {
      process.stderr.write(
        `[ccretro] LLM: JSON parse failed. Response preview: ${result.text.slice(0, 200)}\n`
      );
      return null;
    }
  }

  /**
   * Spawn `claude -p` and pipe the prompt via stdin to avoid arg-length limits.
   */
  private runClaude(prompt: string, systemPrompt?: string): Promise<string | null> {
    return new Promise<string | null>((resolve, reject) => {
      const args = [
        "-p",
        "--model", this.config.model,
        "--output-format", "text",
      ];
      if (systemPrompt) {
        args.push("--system-prompt", systemPrompt);
      }

      const child = spawn("claude", args, {
        timeout: 120_000,
        cwd: tmpdir(),
        env: { ...process.env },
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
      child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });

      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`claude exited with code ${code}: ${stderr.slice(0, 300)}`));
          return;
        }
        resolve(stdout.trim() || null);
      });
      child.on("error", reject);

      // Write prompt to stdin and close
      child.stdin.write(prompt);
      child.stdin.end();
    });
  }
}

/** Extract JSON from a string that may contain markdown code blocks. */
function extractJSON(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    return trimmed;
  }

  const codeBlockMatch = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
  if (codeBlockMatch) {
    return codeBlockMatch[1].trim();
  }

  const startIdx = Math.min(
    trimmed.indexOf("[") === -1 ? Infinity : trimmed.indexOf("["),
    trimmed.indexOf("{") === -1 ? Infinity : trimmed.indexOf("{")
  );
  if (startIdx !== Infinity) {
    return trimmed.slice(startIdx);
  }

  return trimmed;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
