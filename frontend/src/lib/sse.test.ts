import { describe, expect, it } from "vitest";
import {
  describeResponseMeta,
  feedSSEBuffer,
  formatResponseMeta,
  isValidResponseMeta,
  parseDoneMeta,
  parseSSEBlock,
  type AgentSSEEvent,
} from "./sse";

/** Feeds chunks in order, as the stream reader does, and collects every parsed event. */
function feedAll(chunks: string[]): { events: AgentSSEEvent[]; rest: string } {
  let buffer = "";
  const events: AgentSSEEvent[] = [];
  for (const chunk of chunks) {
    const result = feedSSEBuffer(buffer, chunk);
    events.push(...result.events);
    buffer = result.rest;
  }
  return { events, rest: buffer };
}

describe("parseSSEBlock", () => {
  it("parses a complete frame", () => {
    expect(parseSSEBlock('event: token\ndata: {"text":"hi"}')).toEqual({
      event: "token",
      data: { text: "hi" },
    });
  });

  it("ignores comment lines inside a frame", () => {
    expect(parseSSEBlock(': keep-alive\nevent: done\ndata: {"mode":"live"}')).toEqual({
      event: "done",
      data: { mode: "live" },
    });
  });

  it("returns null for a comment-only frame", () => {
    expect(parseSSEBlock(": keep-alive")).toBeNull();
  });

  it("returns null for malformed JSON instead of throwing", () => {
    expect(() => parseSSEBlock('event: token\ndata: {"text":')).not.toThrow();
    expect(parseSSEBlock('event: token\ndata: {"text":')).toBeNull();
  });
});

describe("feedSSEBuffer", () => {
  it("parses a single complete frame delivered in one chunk", () => {
    expect(feedSSEBuffer("", 'event: token\ndata: {"text":"a"}\n\n')).toEqual({
      events: [{ event: "token", data: { text: "a" } }],
      rest: "",
    });
  });

  it("reassembles a frame split across chunk boundaries", () => {
    const { events, rest } = feedAll([
      "event: tok",
      'en\ndata: {"te',
      'xt":"split"}',
      "\n",
      "\n",
    ]);
    expect(events).toEqual([{ event: "token", data: { text: "split" } }]);
    expect(rest).toBe("");
  });

  it("reassembles a CRLF frame whose separator is split between chunks", () => {
    const { events } = feedAll(['event: token\r\ndata: {"text":"crlf"}\r\n\r', "\n"]);
    expect(events).toEqual([{ event: "token", data: { text: "crlf" } }]);
  });

  it("returns every event when several frames arrive in one chunk", () => {
    const chunk =
      'event: tool_call\ndata: {"id":"t1","name":"search"}\n\n' +
      'event: tool_result\ndata: {"id":"t1","name":"search","output":"ok"}\n\n' +
      'event: token\ndata: {"text":"done"}\n\n' +
      'event: done\ndata: {"mode":"mock"}\n\n';
    expect(feedSSEBuffer("", chunk).events).toEqual([
      { event: "tool_call", data: { id: "t1", name: "search" } },
      { event: "tool_result", data: { id: "t1", name: "search", output: "ok" } },
      { event: "token", data: { text: "done" } },
      { event: "done", data: { mode: "mock" } },
    ]);
  });

  it("skips keep-alive comments and blank lines between frames", () => {
    const { events, rest } = feedAll([
      ": keep-alive\n\n",
      "\n\n",
      'event: token\ndata: {"text":"x"}\n\n',
      ": ping\n\n",
    ]);
    expect(events).toEqual([{ event: "token", data: { text: "x" } }]);
    expect(rest).toBe("");
  });

  it("buffers a trailing incomplete frame until the next chunk completes it", () => {
    const first = feedSSEBuffer("", 'event: token\ndata: {"text":"1"}\n\nevent: token\ndata: {"te');
    expect(first.events).toEqual([{ event: "token", data: { text: "1" } }]);
    expect(first.rest).toBe('event: token\ndata: {"te');

    const second = feedSSEBuffer(first.rest, 'xt":"2"}\n\n');
    expect(second.events).toEqual([{ event: "token", data: { text: "2" } }]);
    expect(second.rest).toBe("");
  });

  it("drops a malformed frame and keeps parsing the frames around it", () => {
    const { events } = feedAll([
      'event: token\ndata: {"text":"before"}\n\n',
      "event: token\ndata: {not json}\n\n",
      'event: token\ndata: {"text":"after"}\n\n',
    ]);
    expect(events).toEqual([
      { event: "token", data: { text: "before" } },
      { event: "token", data: { text: "after" } },
    ]);
  });
});

describe("parseDoneMeta", () => {
  it("reads duration and token usage from a done payload", () => {
    expect(
      parseDoneMeta({
        duration_ms: 1234,
        usage: { prompt_tokens: 20, completion_tokens: 148, total_tokens: 168 },
      }),
    ).toEqual({ durationMs: 1234, usage: { prompt_tokens: 20, completion_tokens: 148 } });
  });

  it("keeps the duration when usage is missing or has no valid counts", () => {
    expect(parseDoneMeta({ duration_ms: 50 })).toEqual({ durationMs: 50 });
    expect(parseDoneMeta({ duration_ms: 50, usage: { completion_tokens: "3" } })).toEqual({
      durationMs: 50,
    });
  });

  it("returns undefined when the backend sent no usable duration", () => {
    expect(parseDoneMeta({})).toBeUndefined();
    expect(parseDoneMeta({ duration_ms: -1 })).toBeUndefined();
    expect(parseDoneMeta({ duration_ms: 1.5 })).toBeUndefined();
  });
});

describe("formatResponseMeta", () => {
  it("shows seconds and completion tokens", () => {
    expect(formatResponseMeta({ durationMs: 1234, usage: { completion_tokens: 148 } })).toBe(
      "1.2s · 148 tokens",
    );
  });

  it("uses milliseconds under one second and the singular for one token", () => {
    expect(formatResponseMeta({ durationMs: 850, usage: { completion_tokens: 1 } })).toBe(
      "850 ms · 1 token",
    );
  });

  it("shows only the duration when there are no completion tokens", () => {
    expect(formatResponseMeta({ durationMs: 2000, usage: { prompt_tokens: 9 } })).toBe("2.0s");
  });

  it("describes every value it has for the tooltip", () => {
    expect(
      describeResponseMeta({
        durationMs: 1234,
        usage: { prompt_tokens: 20, completion_tokens: 148 },
      }),
    ).toBe("Response time 1.2s, 20 prompt tokens, 148 completion tokens");
    expect(describeResponseMeta({ durationMs: 40 })).toBe("Response time 40 ms");
  });
});

describe("isValidResponseMeta", () => {
  it("accepts well-formed meta and rejects anything else", () => {
    expect(isValidResponseMeta({ durationMs: 10 })).toBe(true);
    expect(isValidResponseMeta({ durationMs: 10, usage: { completion_tokens: 2 } })).toBe(true);
    expect(isValidResponseMeta({ durationMs: "10" })).toBe(false);
    expect(isValidResponseMeta({ durationMs: 10, usage: { completion_tokens: -2 } })).toBe(false);
    expect(isValidResponseMeta({ durationMs: 10, usage: null })).toBe(false);
    expect(isValidResponseMeta(null)).toBe(false);
  });
});
