import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseSSEBlock, useAgentStream } from "./use-agent-stream";

function createSSEStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe("parseSSEBlock", () => {
  it("parses token events", () => {
    const parsed = parseSSEBlock('event: token\ndata: {"text":"hello"}');
    expect(parsed).toEqual({ event: "token", data: { text: "hello" } });
  });

  it("parses tool_call events", () => {
    const parsed = parseSSEBlock(
      'event: tool_call\ndata: {"id":"tc-1","name":"search","arguments":{"q":"vitest"}}',
    );
    expect(parsed).toEqual({
      event: "tool_call",
      data: { id: "tc-1", name: "search", arguments: { q: "vitest" } },
    });
  });

  it("parses tool_result events", () => {
    const parsed = parseSSEBlock(
      'event: tool_result\ndata: {"id":"tc-1","name":"search","output":"3 results"}',
    );
    expect(parsed).toEqual({
      event: "tool_result",
      data: { id: "tc-1", name: "search", output: "3 results" },
    });
  });

  it("parses done events", () => {
    const parsed = parseSSEBlock('event: done\ndata: {"mode":"mock"}');
    expect(parsed).toEqual({ event: "done", data: { mode: "mock" } });
  });

  it("parses error events", () => {
    const parsed = parseSSEBlock('event: error\ndata: {"message":"rate limit"}');
    expect(parsed).toEqual({ event: "error", data: { message: "rate limit" } });
  });

  it("handles CRLF line endings and multi-line data", () => {
    const parsed = parseSSEBlock('event: token\r\ndata: {"text":\r\ndata: "world"}');
    expect(parsed).toEqual({ event: "token", data: { text: "world" } });
  });

  it("returns null for empty or data-less blocks", () => {
    expect(parseSSEBlock("")).toBeNull();
    expect(parseSSEBlock("   \n  ")).toBeNull();
    expect(parseSSEBlock("event: token")).toBeNull();
    expect(parseSSEBlock(": keep-alive")).toBeNull();
  });

  it("returns null for malformed JSON payloads", () => {
    expect(parseSSEBlock("event: token\ndata: {not-json")).toBeNull();
    expect(parseSSEBlock("event: error\ndata: undefined")).toBeNull();
  });
});

const STORAGE_KEY = "fastapi-nextjs-agent-starter:messages:v1";

describe("useAgentStream", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("streams token, tool_call, tool_result, and done events into messages", async () => {
    const stream = createSSEStream([
      'event: tool_call\ndata: {"id":"t1","name":"lookup"}\n\n',
      'event: tool_result\ndata: {"id":"t1","name":"lookup","output":"ok"}\n\n',
      'event: token\ndata: {"text":"Hi "}\n\n',
      'event: token\ndata: {"text":"there"}\n\n',
      'event: done\ndata: {"mode":"mock"}\n\n',
    ]);

    const fetchMock = vi.fn().mockResolvedValue(new Response(stream, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useAgentStream());

    await act(async () => {
      await result.current.send("hello");
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.isStreaming).toBe(false);
    expect(result.current.error).toBeNull();
    expect(result.current.messages).toHaveLength(2);
    expect(result.current.messages[0]).toMatchObject({ role: "user", content: "hello" });
    expect(result.current.messages[1]).toMatchObject({
      role: "assistant",
      content: "Hi there",
      tools: [{ id: "t1", name: "lookup", status: "done", output: "ok" }],
    });
  });

  it("drops a submission rejected with 422 from state, storage, and later request history", async () => {
    const ok = createSSEStream(['event: token\ndata: {"text":"first"}\n\n', 'event: done\ndata: {}\n\n']);
    const nextOk = createSSEStream(['event: token\ndata: {"text":"second"}\n\n', 'event: done\ndata: {}\n\n']);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(ok, { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: "Prompt is too long: the maximum is 5 characters (MAX_PROMPT_LENGTH)." }), {
          status: 422,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(new Response(nextOk, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useAgentStream());

    await act(async () => {
      await result.current.send("hello");
    });
    await act(async () => {
      await result.current.send("way too long");
    });

    expect(result.current.error).toBe("Prompt is too long: the maximum is 5 characters (MAX_PROMPT_LENGTH).");
    expect(result.current.isStreaming).toBe(false);
    expect(result.current.messages).toHaveLength(2);
    expect(result.current.messages[0]).toMatchObject({ role: "user", content: "hello" });
    expect(result.current.messages[1]).toMatchObject({ role: "assistant", content: "first" });

    const storedAfterRejection = window.localStorage.getItem(STORAGE_KEY) ?? "";
    expect(storedAfterRejection).not.toContain("way too long");

    await act(async () => {
      await result.current.send("ok");
    });

    const laterRequest = JSON.parse(fetchMock.mock.calls[2][1].body as string);
    expect(laterRequest.messages).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "first" },
      { role: "user", content: "ok" },
    ]);
    expect(JSON.stringify(laterRequest.messages)).not.toContain("way too long");
  });

  it("sets error when an SSE error event is received", async () => {
    const stream = createSSEStream(['event: error\ndata: {"message":"upstream failed"}\n\n']);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(stream, { status: 200 })));

    const { result } = renderHook(() => useAgentStream());

    await act(async () => {
      await result.current.send("trigger error");
    });

    expect(result.current.error).toBe("upstream failed");
    expect(result.current.isStreaming).toBe(false);
  });

  it("aborts the active stream via AbortController without setting an error", async () => {
    let capturedSignal: AbortSignal | undefined;
    let releaseRead: (() => void) | undefined;

    const pendingStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        return new Promise<void>((resolve, reject) => {
          releaseRead = () => {
            const abortErr = new DOMException("Aborted", "AbortError");
            controller.error(abortErr);
            reject(abortErr);
          };
          capturedSignal?.addEventListener("abort", () => {
            const abortErr = new DOMException("Aborted", "AbortError");
            reject(abortErr);
          });
          void resolve;
        });
      },
    });

    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return Promise.resolve(new Response(pendingStream, { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useAgentStream());

    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = result.current.send("long request");
    });

    await waitFor(() => {
      expect(result.current.isStreaming).toBe(true);
      expect(capturedSignal).toBeDefined();
    });

    expect(capturedSignal?.aborted).toBe(false);

    act(() => {
      result.current.stop();
    });

    expect(capturedSignal?.aborted).toBe(true);
    expect(result.current.isStreaming).toBe(false);

    if (releaseRead) releaseRead();
    await act(async () => {
      await sendPromise;
    });

    expect(result.current.error).toBeNull();
    expect(result.current.isStreaming).toBe(false);
  });

  it("does not let an aborted request clear a newer stream controller", async () => {
    let rejectFirst: ((reason?: unknown) => void) | undefined;
    let firstSignal: AbortSignal | undefined;
    let secondSignal: AbortSignal | undefined;
    let secondStreamController: ReadableStreamDefaultController<Uint8Array> | undefined;

    const pendingSecondStream = new ReadableStream<Uint8Array>({
      start(controller) {
        secondStreamController = controller;
      },
    });

    const fetchMock = vi
      .fn()
      .mockImplementationOnce((_url: string, init?: RequestInit) => {
        firstSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          rejectFirst = reject;
        });
      })
      .mockImplementationOnce((_url: string, init?: RequestInit) => {
        secondSignal = init?.signal ?? undefined;
        return Promise.resolve(new Response(pendingSecondStream, { status: 200 }));
      });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useAgentStream());

    let firstSend!: Promise<void>;
    act(() => {
      firstSend = result.current.send("first request");
    });
    await waitFor(() => expect(firstSignal).toBeDefined());

    act(() => {
      result.current.stop();
    });
    expect(firstSignal?.aborted).toBe(true);

    let secondSend!: Promise<void>;
    act(() => {
      secondSend = result.current.send("second request");
    });
    await waitFor(() => {
      expect(result.current.isStreaming).toBe(true);
      expect(secondSignal).toBeDefined();
    });

    await act(async () => {
      rejectFirst?.(new DOMException("Aborted", "AbortError"));
      await firstSend;
    });

    expect(result.current.isStreaming).toBe(true);
    expect(secondSignal?.aborted).toBe(false);

    act(() => {
      result.current.stop();
      secondStreamController?.close();
    });
    await act(async () => {
      await secondSend;
    });
  });

  it("hydrates valid persisted messages from localStorage and ignores malformed entries", () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([
        { id: "m1", role: "user", content: "Saved question" },
        {
          id: "m2",
          role: "assistant",
          content: "Saved answer",
          tools: [{ id: "t1", name: "lookup", status: "done", output: "ok" }],
        },
        { id: "m3", role: "assistant", content: "" },
        { id: "m4", role: "assistant", content: "Bad tools", tools: "not-an-array" },
        {
          id: "m5",
          role: "assistant",
          content: "Bad tool item",
          tools: [{ id: "t2", name: "lookup", status: "invalid" }],
        },
        { id: 123, role: "invalid", content: null },
      ]),
    );

    const { result } = renderHook(() => useAgentStream());

    expect(result.current.messages).toEqual([
      { id: "m1", role: "user", content: "Saved question" },
      {
        id: "m2",
        role: "assistant",
        content: "Saved answer",
        tools: [{ id: "t1", name: "lookup", status: "done", output: "ok" }],
      },
    ]);
  });

  it("persists completed non-streaming messages and resets state + storage on clear()", async () => {
    const stream = createSSEStream([
      'event: token\ndata: {"text":"Persisted reply"}\n\n',
      'event: done\ndata: {"mode":"mock"}\n\n',
    ]);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(stream, { status: 200 })));

    const { result } = renderHook(() => useAgentStream());

    await act(async () => {
      await result.current.send("Keep me");
    });

    const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
    expect(stored).toHaveLength(2);
    expect(stored[0]).toMatchObject({ role: "user", content: "Keep me" });
    expect(stored[1]).toMatchObject({ role: "assistant", content: "Persisted reply" });

    act(() => {
      result.current.clear();
    });

    expect(result.current.messages).toEqual([]);
    expect(result.current.error).toBeNull();
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("does not persist messages while streaming is in progress", async () => {
    let releaseRead: (() => void) | undefined;
    const pendingStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        return new Promise<void>((resolve) => {
          releaseRead = () => {
            controller.close();
            resolve();
          };
        });
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(pendingStream, { status: 200 })),
    );

    const { result } = renderHook(() => useAgentStream());

    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = result.current.send("In flight");
    });

    await waitFor(() => {
      expect(result.current.isStreaming).toBe(true);
    });

    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();

    act(() => {
      result.current.stop();
    });
    if (releaseRead) releaseRead();
    await act(async () => {
      await sendPromise;
    });
  });

  it("omits empty-content assistant placeholders from localStorage after a failed stream", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })));

    const { result } = renderHook(() => useAgentStream());

    await act(async () => {
      await result.current.send("Will fail");
    });

    const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ role: "user", content: "Will fail" });
  });

  it("clears messages when another tab removes the storage key", () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([{ id: "m1", role: "user", content: "From tab 1" }]),
    );

    const { result } = renderHook(() => useAgentStream());
    expect(result.current.messages).toHaveLength(1);

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: STORAGE_KEY,
          newValue: null,
        }),
      );
    });

    expect(result.current.messages).toEqual([]);
    expect(result.current.error).toBeNull();
  });
});

describe("useAgentStream stop", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // A response that sends the given chunks, then stays open until the request is aborted.
  function stubOpenStream(chunks: string[]) {
    const encoder = new TextEncoder();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
            init?.signal?.addEventListener("abort", () => {
              controller.error(new DOMException("Aborted", "AbortError"));
            });
          },
        });
        return Promise.resolve(new Response(body, { status: 200 }));
      }),
    );
  }

  it("keeps the partial reply received before stopping", async () => {
    stubOpenStream(['event: token\ndata: {"text":"Partial ans"}\n\n']);
    const { result } = renderHook(() => useAgentStream());

    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = result.current.send("question");
    });
    await waitFor(() => {
      expect(result.current.messages.at(-1)?.content).toBe("Partial ans");
    });

    act(() => {
      result.current.stop();
    });
    await act(async () => {
      await sendPromise;
    });

    expect(result.current.isStreaming).toBe(false);
    expect(result.current.error).toBeNull();
    expect(result.current.messages.map(({ role, content }) => ({ role, content }))).toEqual([
      { role: "user", content: "question" },
      { role: "assistant", content: "Partial ans" },
    ]);
  });

  it("drops the empty assistant placeholder when stopped before any output", async () => {
    stubOpenStream([]);
    const { result } = renderHook(() => useAgentStream());

    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = result.current.send("question");
    });
    await waitFor(() => {
      expect(result.current.isStreaming).toBe(true);
    });

    act(() => {
      result.current.stop();
    });
    await act(async () => {
      await sendPromise;
    });

    expect(result.current.error).toBeNull();
    expect(result.current.messages.map(({ role, content }) => ({ role, content }))).toEqual([
      { role: "user", content: "question" },
    ]);
  });

  it("keeps an assistant turn that only has tool calls so far", async () => {
    stubOpenStream(['event: tool_call\ndata: {"id":"tc-1","name":"search","arguments":{}}\n\n']);
    const { result } = renderHook(() => useAgentStream());

    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = result.current.send("question");
    });
    await waitFor(() => {
      expect(result.current.messages.at(-1)?.tools).toHaveLength(1);
    });

    act(() => {
      result.current.stop();
    });
    await act(async () => {
      await sendPromise;
    });

    expect(result.current.messages).toHaveLength(2);
    expect(result.current.messages[1]?.tools?.[0]?.name).toBe("search");
  });

  it("does nothing when no stream is active", () => {
    const { result } = renderHook(() => useAgentStream());

    act(() => {
      result.current.stop();
    });

    expect(result.current.messages).toEqual([]);
    expect(result.current.isStreaming).toBe(false);
  });
});

describe("useAgentStream response metadata", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function sendWith(done: string) {
    const stream = createSSEStream([
      'event: token\ndata: {"text":"Hi"}\n\n',
      `event: done\ndata: ${done}\n\n`,
    ]);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(stream, { status: 200 })));
    const { result } = renderHook(() => useAgentStream());
    await act(async () => {
      await result.current.send("hello");
    });
    return result;
  }

  it("stores duration and usage from the done event on the assistant message", async () => {
    const result = await sendWith(
      '{"mode":"live","duration_ms":1234,"usage":{"prompt_tokens":20,"completion_tokens":148}}',
    );

    expect(result.current.messages[0]?.meta).toBeUndefined();
    expect(result.current.messages[1]).toMatchObject({
      role: "assistant",
      content: "Hi",
      meta: { durationMs: 1234, usage: { prompt_tokens: 20, completion_tokens: 148 } },
    });
    await waitFor(() => {
      const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
      expect(saved[1]?.meta).toEqual({
        durationMs: 1234,
        usage: { prompt_tokens: 20, completion_tokens: 148 },
      });
    });
  });

  it("leaves meta unset when the done event has no duration", async () => {
    const result = await sendWith('{"mode":"mock"}');

    expect(result.current.messages[1]?.content).toBe("Hi");
    expect(result.current.messages[1]?.meta).toBeUndefined();
  });

  it("hydrates stored meta and drops messages whose meta is malformed", () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([
        { id: "m1", role: "assistant", content: "Kept", meta: { durationMs: 900 } },
        { id: "m2", role: "assistant", content: "Bad", meta: { durationMs: "slow" } },
      ]),
    );

    const { result } = renderHook(() => useAgentStream());

    expect(result.current.messages).toEqual([
      { id: "m1", role: "assistant", content: "Kept", meta: { durationMs: 900 } },
    ]);
  });
});
