import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type {
  SessionRecord,
  AssistantRecord,
  MergedAssistantResponse,
  TokenUsage,
  ContentBlock,
} from "./session-types.js";

/**
 * Stream-parse a JSONL session file, yielding one record per line.
 */
export async function* readSessionRecords(
  filePath: string
): AsyncGenerator<SessionRecord> {
  const rl = createInterface({
    input: createReadStream(filePath, "utf-8"),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      yield JSON.parse(trimmed) as SessionRecord;
    } catch {
      // skip malformed lines
    }
  }
}

/**
 * Read all records from a session file into memory.
 */
export async function readAllRecords(
  filePath: string
): Promise<SessionRecord[]> {
  const records: SessionRecord[] = [];
  for await (const record of readSessionRecords(filePath)) {
    records.push(record);
  }
  return records;
}

/**
 * Merge assistant records that share the same requestId.
 * Claude Code emits multiple JSONL lines per request as content blocks stream in.
 * We keep the union of all content blocks and the final usage stats.
 */
export function mergeAssistantRecords(
  records: AssistantRecord[]
): MergedAssistantResponse[] {
  const byRequestId = new Map<string, AssistantRecord[]>();

  for (const rec of records) {
    const id = rec.requestId;
    if (!byRequestId.has(id)) {
      byRequestId.set(id, []);
    }
    byRequestId.get(id)!.push(rec);
  }

  const merged: MergedAssistantResponse[] = [];

  for (const [requestId, group] of byRequestId) {
    // Sort by timestamp
    group.sort(
      (a, b) =>
        new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
    );

    // Take content blocks from the last record (most complete)
    const last = group[group.length - 1];
    // Collect all unique content blocks across all records
    const seenToolIds = new Set<string>();
    const allBlocks: ContentBlock[] = [];

    for (const rec of group) {
      for (const block of rec.message.content) {
        if (block.type === "tool_use") {
          if (!seenToolIds.has(block.id)) {
            seenToolIds.add(block.id);
            allBlocks.push(block);
          }
        } else {
          allBlocks.push(block);
        }
      }
    }

    // Sum usage across all records in the group
    const usage = sumUsage(group.map((r) => r.message.usage));

    merged.push({
      requestId,
      model: last.message.model,
      contentBlocks: allBlocks.length > 0 ? allBlocks : last.message.content,
      usage,
      stopReason: last.message.stop_reason,
      timestamps: group.map((r) => new Date(r.timestamp)),
    });
  }

  // Sort by first timestamp
  merged.sort((a, b) => a.timestamps[0].getTime() - b.timestamps[0].getTime());

  return merged;
}

function sumUsage(usages: TokenUsage[]): TokenUsage {
  const result: TokenUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };

  for (const u of usages) {
    result.input_tokens += u.input_tokens ?? 0;
    result.output_tokens += u.output_tokens ?? 0;
    result.cache_creation_input_tokens += u.cache_creation_input_tokens ?? 0;
    result.cache_read_input_tokens += u.cache_read_input_tokens ?? 0;
  }

  return result;
}
