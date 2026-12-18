export type Role = "user" | "assistant";

export interface ToolTrace {
  id: string;
  name: string;
  status: "running" | "done";
  output?: string;
}

export interface ChatItem {
  id: string;
  role: Role;
  content: string;
  tools?: ToolTrace[];
}

export type AgentSSEEvent =
  | { event: "token"; data: { text: string } }
  | { event: "tool_call"; data: { id: string; name: string; arguments?: Record<string, unknown> } }
  | { event: "tool_result"; data: { id: string; name: string; output: string } }
  | { event: "done"; data: { mode: "mock" | "live" } }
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
