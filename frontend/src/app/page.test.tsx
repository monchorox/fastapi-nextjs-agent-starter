import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatItem } from "@/lib/sse";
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
