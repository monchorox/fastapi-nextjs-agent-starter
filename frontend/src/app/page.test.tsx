import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatItem } from "@/lib/sse";
import { exportAsJson, exportAsMarkdown, exportFileName } from "@/lib/export";
import { useAgentStream } from "@/hooks/use-agent-stream";
import HomePage from "./page";

vi.mock("@/hooks/use-agent-stream", () => ({
  useAgentStream: vi.fn(),
}));

const mockedUseAgentStream = vi.mocked(useAgentStream);
const writeText = vi.fn<() => Promise<void>>();
const mockedSend = vi.fn().mockResolvedValue(undefined);

function mockMessages(messages: ChatItem[], isStreaming = false) {
  mockedUseAgentStream.mockReturnValue({
    messages,
    isStreaming,
    error: null,
    send: mockedSend,
    stop: vi.fn(),
    clear: vi.fn(),
  });
}

describe("assistant message copy button", () => {
  beforeEach(() => {
    writeText.mockReset().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("copies non-empty assistant messages and announces success", async () => {
    mockMessages([
      { id: "user-1", role: "user", content: "Question" },
      { id: "assistant-1", role: "assistant", content: "Answer" },
      { id: "assistant-empty", role: "assistant", content: "" },
      { id: "assistant-whitespace", role: "assistant", content: " \n " },
    ]);

    render(createElement(HomePage));
    const buttons = await screen.findAllByRole("button", { name: "Copy assistant message" });
    expect(buttons).toHaveLength(1);

    fireEvent.click(buttons[0]!);

    expect(writeText).toHaveBeenCalledWith("Answer");
    expect((await screen.findByRole("status")).textContent).toBe("Copied!");
  });

  it("hides copy for the streaming message but keeps completed messages copyable", async () => {
    mockMessages(
      [
        { id: "assistant-done", role: "assistant", content: "Completed answer" },
        { id: "user-2", role: "user", content: "Next question" },
        { id: "assistant-streaming", role: "assistant", content: "Partial answer" },
      ],
      true,
    );

    render(createElement(HomePage));

    expect(await screen.findAllByRole("button", { name: "Copy assistant message" })).toHaveLength(1);
  });

  it("does not render a copy button when the clipboard API is unavailable", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    mockMessages([{ id: "assistant-1", role: "assistant", content: "Answer" }]);

    render(createElement(HomePage));

    expect(screen.queryByRole("button", { name: "Copy assistant message" })).toBeNull();
  });
});

describe("chat composer", () => {
  beforeEach(() => {
    mockedSend.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows the keyboard hint", () => {
    mockMessages([]);
    render(createElement(HomePage));

    expect(
      screen.getByText("Enter to send · Shift+Enter for newline"),
    ).toBeTruthy();
  });

  it("shows and updates the character counter", () => {
    mockMessages([]);
    render(createElement(HomePage));

    const textarea = screen.getByRole("textbox", { name: "Message" });

    expect(screen.queryByText("0 characters")).toBeNull();

    fireEvent.change(textarea, { target: { value: "Hello" } });
    expect(screen.getByText("5 characters")).toBeTruthy();

    fireEvent.change(textarea, { target: { value: "Hello!" } });
    expect(screen.getByText("6 characters")).toBeTruthy();
  });

  it("submits when Enter is pressed", () => {
    mockMessages([]);
    render(createElement(HomePage));

    const textarea = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(textarea, { target: { value: "Hello agent" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });

    expect(mockedSend).toHaveBeenCalledWith("Hello agent");
    expect((textarea as HTMLTextAreaElement).value).toBe("");
  });

  it("does not submit when Shift+Enter is pressed", () => {
    mockMessages([]);
    render(createElement(HomePage));

    const textarea = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(textarea, { target: { value: "Hello" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });

    expect(mockedSend).not.toHaveBeenCalled();
  });

  it("does not submit whitespace-only messages", () => {
    mockMessages([]);
    render(createElement(HomePage));

    const textarea = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(textarea, { target: { value: "   " } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(mockedSend).not.toHaveBeenCalled();
  });

  it("does not submit when Enter is pressed during IME composition", () => {
    mockMessages([]);
    render(createElement(HomePage));

    const textarea = screen.getByRole("textbox", { name: "Message" });

    fireEvent.change(textarea, {
      target: { value: "Japanese text" },
    });

    fireEvent.keyDown(textarea, {
      key: "Enter",
      isComposing: true,
    });

    expect(mockedSend).not.toHaveBeenCalled();
    expect((textarea as HTMLTextAreaElement).value).toBe("Japanese text");
  });
});

describe("conversation export", () => {
  const conversation: ChatItem[] = [
    { id: "u1", role: "user", content: "What is 2+2?" },
    {
      id: "a1",
      role: "assistant",
      content: "It is **4**.",
      tools: [{ id: "t1", name: "calc", status: "done", output: "line 1\nline 2" }],
    },
    { id: "a2", role: "assistant", content: "", tools: [] },
  ];

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("formats Markdown with roles, quoted tool output and no empty replies", () => {
    expect(exportAsMarkdown(conversation)).toBe(
      "# Agent chat\n\n## User\n\nWhat is 2+2?\n\n" +
        "## Assistant\n\n> Tool calc: line 1\n> line 2\n\nIt is **4**.\n",
    );
  });

  it("formats JSON without internal message ids or empty replies", () => {
    expect(JSON.parse(exportAsJson(conversation))).toEqual([
      { role: "user", content: "What is 2+2?" },
      {
        role: "assistant",
        content: "It is **4**.",
        tools: [{ id: "t1", name: "calc", status: "done", output: "line 1\nline 2" }],
      },
    ]);
  });

  it("pads the date in the file name", () => {
    expect(exportFileName("md", new Date(2026, 0, 5))).toBe("agent-chat-2026-01-05.md");
    expect(exportFileName("json", new Date(2026, 11, 31))).toBe("agent-chat-2026-12-31.json");
  });

  it.each([
    ["Export Markdown", "md", exportAsMarkdown(conversation)],
    ["Export JSON", "json", exportAsJson(conversation)],
  ])("%s downloads the conversation", async (name, extension, expected) => {
    const createObjectURL = vi.fn<(blob: Blob) => string>(() => "blob:chat");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
    let download = "";
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.href).toBe("blob:chat");
      download = this.download;
    });
    mockMessages(conversation);
    render(createElement(HomePage));

    fireEvent.click(screen.getByRole("button", { name }));

    expect(download).toMatch(new RegExp(`^agent-chat-\\d{4}-\\d{2}-\\d{2}\\.${extension}$`));
    const blob = createObjectURL.mock.calls[0]![0];
    const text = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsText(blob);
    });
    expect(text).toBe(expected);
    await vi.waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:chat"));
  });

  it.each([
    ["the conversation is empty", [], false],
    ["only an empty reply exists", [conversation[2]!], false],
    ["a reply is streaming", conversation, true],
  ])("disables export when %s", (_case, messages, isStreaming) => {
    mockMessages(messages, isStreaming);
    render(createElement(HomePage));

    for (const name of ["Export Markdown", "Export JSON"]) {
      expect(screen.getByRole("button", { name })).toHaveProperty("disabled", true);
    }
  });
});

describe("stop generation", () => {
  const mockedStop = vi.fn();

  function mockStreaming(isStreaming: boolean) {
    mockedUseAgentStream.mockReturnValue({
      messages: [
        { id: "user-1", role: "user", content: "Question" },
        { id: "assistant-1", role: "assistant", content: "Partial" },
      ],
      isStreaming,
      error: null,
      send: mockedSend,
      stop: mockedStop,
      clear: vi.fn(),
    });
  }

  beforeEach(() => {
    mockedStop.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows a Stop button with an Escape hint while streaming", () => {
    mockStreaming(true);
    render(createElement(HomePage));

    const stopButton = screen.getByRole("button", { name: "Stop" });
    expect(stopButton.getAttribute("aria-keyshortcuts")).toBe("Escape");
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(screen.getByText("Esc to stop")).toBeTruthy();

    fireEvent.click(stopButton);
    expect(mockedStop).toHaveBeenCalledTimes(1);
  });

  it("stops the stream when Escape is pressed", () => {
    mockStreaming(true);
    render(createElement(HomePage));

    fireEvent.keyDown(window, { key: "Escape" });

    expect(mockedStop).toHaveBeenCalledTimes(1);
  });

  it("ignores Escape while an IME composition is active", () => {
    mockStreaming(true);
    render(createElement(HomePage));

    fireEvent.keyDown(window, { key: "Escape", isComposing: true });

    expect(mockedStop).not.toHaveBeenCalled();
  });

  it("ignores Escape when nothing is streaming", () => {
    mockStreaming(false);
    render(createElement(HomePage));

    fireEvent.keyDown(window, { key: "Escape" });

    expect(mockedStop).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });
});

describe("assistant response metadata chip", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows duration and tokens on completed assistant replies that have meta", () => {
    mockMessages([
      { id: "user-1", role: "user", content: "Question" },
      {
        id: "assistant-1",
        role: "assistant",
        content: "Answer",
        meta: { durationMs: 1234, usage: { prompt_tokens: 20, completion_tokens: 148 } },
      },
      { id: "assistant-2", role: "assistant", content: "No telemetry" },
    ]);

    const { container } = render(createElement(HomePage));
    const chips = container.querySelectorAll(".response-meta");

    expect(chips).toHaveLength(1);
    expect(chips[0]?.textContent).toBe("1.2s · 148 tokens");
    expect(chips[0]?.getAttribute("title")).toBe(
      "Response time 1.2s, 20 prompt tokens, 148 completion tokens",
    );
    expect(chips[0]?.closest("article")?.textContent).toContain("Answer");
  });
});
