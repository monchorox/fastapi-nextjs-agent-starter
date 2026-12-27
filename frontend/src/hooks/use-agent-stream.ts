"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  feedSSEBuffer,
  isValidResponseMeta,
  parseDoneMeta,
  type ChatItem,
  type ToolTrace,
} from "@/lib/sse";

// Re-exported for existing callers; the parser lives in lib/sse.ts.
export { parseSSEBlock } from "@/lib/sse";

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000";
const STORAGE_KEY = "fastapi-nextjs-agent-starter:messages:v1";

function isValidToolTrace(item: unknown): item is ToolTrace {
  if (!item || typeof item !== "object") return false;
  const candidate = item as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.name === "string" &&
    (candidate.status === "running" || candidate.status === "done") &&
    (candidate.output === undefined || typeof candidate.output === "string")
  );
}

function isValidChatItem(item: unknown): item is ChatItem {
  if (!item || typeof item !== "object") return false;
  const candidate = item as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    (candidate.role === "user" || candidate.role === "assistant") &&
    typeof candidate.content === "string" &&
    candidate.content.length > 0 &&
    (candidate.tools === undefined ||
      (Array.isArray(candidate.tools) && candidate.tools.every(isValidToolTrace))) &&
    (candidate.meta === undefined || isValidResponseMeta(candidate.meta))
  );
}

export function useAgentStream() {
  const [messages, setMessages] = useState<ChatItem[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const hasHydratedRef = useRef(false);
  const messagesRef = useRef<ChatItem[]>([]);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const valid = parsed.filter(isValidChatItem);
          if (valid.length > 0) {
            setMessages(valid);
          }
        }
      }
    } catch {
      // Ignore malformed or inaccessible localStorage.
    } finally {
      hasHydratedRef.current = true;
    }
  }, []);

  useLayoutEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    if (!hasHydratedRef.current || isStreaming) return;
    try {
      const persistable = messages.filter((m) => m.content.length > 0);
      if (persistable.length === 0) {
        window.localStorage.removeItem(STORAGE_KEY);
      } else {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(persistable));
      }
    } catch {
      // Ignore storage quota or access errors.
    }
  }, [messages, isStreaming]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY) return;
      if (event.newValue === null) {
        abortRef.current?.abort();
        abortRef.current = null;
        setIsStreaming(false);
        setMessages([]);
        setError(null);
        return;
      }
      try {
        const parsed: unknown = JSON.parse(event.newValue);
        if (Array.isArray(parsed)) {
          setMessages(parsed.filter(isValidChatItem));
        }
      } catch {
        // Ignore malformed cross-tab storage updates.
      }
    };

    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const stop = useCallback(() => {
    if (!abortRef.current) return;
    abortRef.current.abort();
    abortRef.current = null;
    setIsStreaming(false);
    // Keep whatever the assistant already sent, but drop the placeholder when nothing arrived,
    // so an empty assistant turn is neither shown nor sent back as history.
    setMessages((current) => {
      const last = current[current.length - 1];
      if (last?.role === "assistant" && last.content === "" && (last.tools ?? []).length === 0) {
        return current.slice(0, -1);
      }
      return current;
    });
  }, []);

  const clear = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setIsStreaming(false);
    setMessages([]);
    setError(null);
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore storage access errors.
    }
  }, []);

  const send = useCallback(
    async (prompt: string) => {
      const trimmed = prompt.trim();
      if (!trimmed || isStreaming) return;

      setError(null);
      const userMsg: ChatItem = { id: crypto.randomUUID(), role: "user", content: trimmed };
      const assistantId = crypto.randomUUID();
      const nextHistory = [...messagesRef.current, userMsg];

      setMessages([...nextHistory, { id: assistantId, role: "assistant", content: "", tools: [] }]);
      setIsStreaming(true);

      const controller = new AbortController();
      abortRef.current = controller;

      try {
        const res = await fetch(`${API_BASE}/api/chat/stream`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            messages: nextHistory.map(({ role, content }) => ({ role, content })),
          }),
          signal: controller.signal,
        });

        if (res.status === 422) {
          // Rejected before streaming (e.g. prompt over MAX_PROMPT_LENGTH): drop the submission
          // and its empty placeholder so later sends are not blocked, and show the server's reason.
          setMessages((current) =>
            current.filter((message) => message.id !== userMsg.id && message.id !== assistantId),
          );
          let detail = "";
          try {
            const body: unknown = await res.json();
            const value = (body as { detail?: unknown } | null)?.detail;
            if (typeof value === "string") detail = value;
          } catch {
            // Non-JSON error body: fall back to the status message.
          }
          throw new Error(detail || `Request failed (${res.status})`);
        }

        if (!res.ok || !res.body) {
          throw new Error(`Request failed (${res.status})`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const { events, rest } = feedSSEBuffer(buffer, decoder.decode(value, { stream: true }));
          buffer = rest;

          for (const parsed of events) {
            if (parsed.event === "token") {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId ? { ...m, content: m.content + parsed.data.text } : m,
                ),
              );
            } else if (parsed.event === "tool_call") {
              const trace: ToolTrace = {
                id: parsed.data.id,
                name: parsed.data.name,
                status: "running",
              };
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId ? { ...m, tools: [...(m.tools ?? []), trace] } : m,
                ),
              );
            } else if (parsed.event === "tool_result") {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId
                    ? {
                        ...m,
                        tools: (m.tools ?? []).map((t) =>
                          t.id === parsed.data.id
                            ? { ...t, status: "done", output: parsed.data.output }
                            : t,
                        ),
                      }
                    : m,
                ),
              );
            } else if (parsed.event === "done") {
              const meta = parseDoneMeta(parsed.data);
              if (meta) {
                setMessages((prev) =>
                  prev.map((m) => (m.id === assistantId ? { ...m, meta } : m)),
                );
              }
            } else if (parsed.event === "error") {
              setError(parsed.data.message);
            }
          }
        }
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          setError(err instanceof Error ? err.message : "Streaming error");
        }
      } finally {
        // A stopped request may finish after a newer send has installed its controller.
        // Only the request that still owns the ref may clear it or end streaming state.
        if (abortRef.current === controller) {
          abortRef.current = null;
          setIsStreaming(false);
        }
      }
    },
    [isStreaming],
  );

  return { messages, isStreaming, error, send, stop, clear };
}
