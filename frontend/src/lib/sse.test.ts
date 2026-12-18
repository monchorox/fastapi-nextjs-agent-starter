import { describe, expect, it } from "vitest";
import { feedSSEBuffer, parseSSEBlock, type AgentSSEEvent } from "./sse";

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
