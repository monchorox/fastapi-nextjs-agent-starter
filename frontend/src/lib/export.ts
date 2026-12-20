import type { ChatItem } from "@/lib/sse";

export type ExportFormat = "md" | "json";

/** Messages worth saving: skips the empty placeholder left by a stopped or failed reply. */
export function exportableMessages(messages: ChatItem[]): ChatItem[] {
  return messages.filter((m) => m.content.trim().length > 0 || (m.tools?.length ?? 0) > 0);
}

export function exportAsMarkdown(messages: ChatItem[]): string {
  const sections = exportableMessages(messages).map((m) => {
    const parts = [`## ${m.role === "user" ? "User" : "Assistant"}`];
    for (const tool of m.tools ?? []) {
      // Quote every line so multi-line tool output cannot run into the reply.
      const text = `Tool ${tool.name}: ${tool.output ?? tool.status}`;
      parts.push(text.split(/\r?\n/).map((line) => `> ${line}`).join("\n"));
    }
    if (m.content.trim().length > 0) parts.push(m.content);
    return parts.join("\n\n");
  });
  return `${["# Agent chat", ...sections].join("\n\n")}\n`;
}

export function exportAsJson(messages: ChatItem[]): string {
  // Message ids are React keys generated in the browser, so they are left out.
  const data = exportableMessages(messages).map(({ role, content, tools }) =>
    tools && tools.length > 0 ? { role, content, tools } : { role, content },
  );
  return `${JSON.stringify(data, null, 2)}\n`;
}

/** `agent-chat-YYYY-MM-DD.{md,json}`, using the user's local date. */
export function exportFileName(format: ExportFormat, date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `agent-chat-${date.getFullYear()}-${month}-${day}.${format}`;
}
