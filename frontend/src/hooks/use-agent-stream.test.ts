import { describe, expect, it } from "vitest";
import { parseSSEBlock } from "./use-agent-stream";

describe("parseSSEBlock", () => {
  it("parses token events", () => {
    expect(parseSSEBlock('event: token\ndata: {"text":"hi"}')).toEqual({
      event: "token",
      data: { text: "hi" },
    });
  });

  it("parses tool_call events", () => {
    expect(
      parseSSEBlock(
        'event: tool_call\ndata: {"id":"1","name":"search","arguments":{"q":"test"}}',
      ),
    ).toEqual({
      event: "tool_call",
      data: { id: "1", name: "search", arguments: { q: "test" } },
    });
  });

  it("parses tool_result events", () => {
    expect(
      parseSSEBlock(
        'event: tool_result\ndata: {"id":"1","name":"search","output":"ok"}',
      ),
    ).toEqual({
      event: "tool_result",
      data: { id: "1", name: "search", output: "ok" },
    });
  });

  it("parses done and error events", () => {
    expect(parseSSEBlock('event: done\ndata: {"mode":"mock"}')).toEqual({
      event: "done",
      data: { mode: "mock" },
    });
    expect(parseSSEBlock('event: error\ndata: {"message":"boom"}')).toEqual({
      event: "error",
      data: { message: "boom" },
    });
  });

  it("returns null for malformed chunks", () => {
    expect(parseSSEBlock("")).toBeNull();
    expect(parseSSEBlock("event: token")).toBeNull();
    expect(parseSSEBlock("event: token\ndata: {bad-json")).toBeNull();
  });
});
