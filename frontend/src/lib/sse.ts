export type Role = "user" | "assistant";

export interface ToolTrace {
  id: string;
  name: string;
  status: "running" | "done";
  output?: string;
}

/** Token counts the provider reported for one reply; either may be missing. */
export interface ResponseUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
}

/** Telemetry from the final `done` event of one assistant reply. */
export interface ResponseMeta {
  durationMs: number;
  usage?: ResponseUsage;
}

export interface ChatItem {
  id: string;
  role: Role;
  content: string;
  tools?: ToolTrace[];
  meta?: ResponseMeta;
}

export type AgentSSEEvent =
  | { event: "token"; data: { text: string } }
  | { event: "tool_call"; data: { id: string; name: string; arguments?: Record<string, unknown> } }
  | { event: "tool_result"; data: { id: string; name: string; output: string } }
  | {
      event: "done";
      data: { mode: "mock" | "live"; duration_ms?: unknown; usage?: unknown };
    }
  | { event: "error"; data: { message: string } };

/** Parses one SSE frame (the text between blank lines). Returns null for comment-only,
 * data-less or malformed-JSON frames. */
export function parseSSEBlock(block: string): AgentSSEEvent | null {
  let event = "message";
  let dataLine = "";
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
  }
  if (!dataLine) return null;
  try {
    return { event, data: JSON.parse(dataLine) } as AgentSSEEvent;
  } catch {
    return null;
  }
}

/** Appends a decoded chunk to the pending buffer and returns every complete frame parsed so
 * far, plus the trailing partial frame to keep for the next chunk. */
export function feedSSEBuffer(
  buffer: string,
  chunk: string,
): { events: AgentSSEEvent[]; rest: string } {
  const blocks = (buffer + chunk).split(/\r?\n\r?\n/);
  const rest = blocks.pop() ?? "";
  const events: AgentSSEEvent[] = [];
  for (const block of blocks) {
    const parsed = parseSSEBlock(block);
    if (parsed) events.push(parsed);
  }
  return { events, rest };
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** Checks a stored or received meta object, so bad data never reaches the UI. */
export function isValidResponseMeta(value: unknown): value is ResponseMeta {
  if (!value || typeof value !== "object") return false;
  const meta = value as Record<string, unknown>;
  if (!isCount(meta.durationMs)) return false;
  if (meta.usage === undefined) return true;
  if (!meta.usage || typeof meta.usage !== "object") return false;
  const usage = meta.usage as Record<string, unknown>;
  return (
    (usage.prompt_tokens === undefined || isCount(usage.prompt_tokens)) &&
    (usage.completion_tokens === undefined || isCount(usage.completion_tokens))
  );
}

/** Reads `duration_ms` and `usage` from a `done` payload. Returns undefined when the backend
 * sent no duration (older backends) and drops token counts that are not whole numbers. */
export function parseDoneMeta(data: {
  duration_ms?: unknown;
  usage?: unknown;
}): ResponseMeta | undefined {
  if (!isCount(data.duration_ms)) return undefined;
  const meta: ResponseMeta = { durationMs: data.duration_ms };
  if (data.usage && typeof data.usage === "object") {
    const raw = data.usage as Record<string, unknown>;
    const usage: ResponseUsage = {};
    if (isCount(raw.prompt_tokens)) usage.prompt_tokens = raw.prompt_tokens;
    if (isCount(raw.completion_tokens)) usage.completion_tokens = raw.completion_tokens;
    if (Object.keys(usage).length > 0) meta.usage = usage;
  }
  return meta;
}

/** Short label for the footer chip, e.g. `1.2s · 148 tokens` or `850 ms`. */
export function formatResponseMeta(meta: ResponseMeta): string {
  const duration =
    meta.durationMs < 1000 ? `${meta.durationMs} ms` : `${(meta.durationMs / 1000).toFixed(1)}s`;
  const tokens = meta.usage?.completion_tokens;
  if (tokens === undefined) return duration;
  return `${duration} · ${tokens} ${tokens === 1 ? "token" : "tokens"}`;
}

/** Longer description for the chip's tooltip and accessible name. */
export function describeResponseMeta(meta: ResponseMeta): string {
  const parts = [`Response time ${formatResponseMeta({ durationMs: meta.durationMs })}`];
  if (meta.usage?.prompt_tokens !== undefined) parts.push(`${meta.usage.prompt_tokens} prompt tokens`);
  if (meta.usage?.completion_tokens !== undefined) {
    parts.push(`${meta.usage.completion_tokens} completion tokens`);
  }
  return parts.join(", ");
}
