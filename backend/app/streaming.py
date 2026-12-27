"""Typed SSE event helpers and agent streaming engine (mock + OpenAI-compatible)."""

import asyncio
import json
import time
from collections.abc import AsyncIterator
from typing import Any, Literal
from urllib.parse import urlsplit

import httpx
from pydantic import BaseModel, Field

from .config import Settings


class ChatMessage(BaseModel):
    role: Literal["user", "assistant", "system"]
    content: str = Field(..., min_length=1, max_length=16_000)


class ChatStreamRequest(BaseModel):
    messages: list[ChatMessage] = Field(..., min_length=1)
    model: str | None = None
    system_prompt: str | None = Field(default=None, max_length=10_000)


def format_sse(event: str, data: dict[str, Any]) -> str:
    """Serialize a typed event into the standard text/event-stream wire format."""
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


def _token_count(value: Any) -> int | None:
    # bool is an int subclass; a provider sending true/false is not a count.
    if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
        return value
    return None


def parse_usage(raw: Any) -> dict[str, int] | None:
    """Keep the prompt/completion token counts an OpenAI-compatible chunk reports, if any."""
    if not isinstance(raw, dict):
        return None
    usage = {
        key: count
        for key in ("prompt_tokens", "completion_tokens")
        if (count := _token_count(raw.get(key))) is not None
    }
    return usage or None


def done_event(mode: str, started: float, usage: dict[str, int] | None = None) -> str:
    """The final `done` event, with the elapsed time and token usage when the provider sent it."""
    data: dict[str, Any] = {
        "mode": mode,
        "duration_ms": round((time.perf_counter() - started) * 1000),
    }
    if usage:
        data["usage"] = usage
    return format_sse("done", data)


async def stream_mock_agent(
    prompt: str,
    system_prompt: str | None = None,
) -> AsyncIterator[str]:
    """Zero-config local agent stream so the starter works immediately without API keys."""
    started = time.perf_counter()
    yield format_sse(
        "tool_call",
        {"id": "call_1", "name": "analyze_prompt", "arguments": {"chars": len(prompt)}},
    )
    await asyncio.sleep(0.05)
    yield format_sse(
        "tool_result",
        {"id": "call_1", "name": "analyze_prompt", "output": f"Received {len(prompt)} chars"},
    )

    reply = (
        f"Echo agent ready. You asked: \"{prompt}\". "
        f"{f'System prompt: {system_prompt}. ' if system_prompt else ''}"
        "Set LLM_API_KEY in backend/.env to connect any OpenAI-compatible model "
        "(OpenAI, OpenRouter, Ollama, vLLM, or Gemini)."
    )
    for word in reply.split(" "):
        yield format_sse("token", {"text": f"{word} "})
        await asyncio.sleep(0.015)

    yield done_event("mock", started)


async def stream_openai_compatible(
    messages: list[ChatMessage],
    settings: Settings,
    model_override: str | None = None,
    system_prompt: str | None = None,
) -> AsyncIterator[str]:
    """Stream tokens from any OpenAI-compatible /chat/completions endpoint."""
    started = time.perf_counter()
    base_url = settings.llm_base_url.rstrip("/")

    try:
        parsed_url = urlsplit(base_url)
        hostname = parsed_url.hostname
        _ = parsed_url.port  # raises ValueError if the port is invalid
    except ValueError:
        yield format_sse(
            "error",
            {"message": "Invalid provider URL configuration."},
        )
        return

    is_ollama_marker = settings.llm_api_key.strip().lower() == "ollama"

    local_ollama_hosts = {
        "localhost",
        "127.0.0.1",
        "::1",
        "ollama",
    }

    is_credential_free_local_ollama = (
        is_ollama_marker
        and parsed_url.scheme == "http"
        and hostname in local_ollama_hosts
    )

    if (
        not hostname
        or parsed_url.scheme not in {"http", "https"}
        or parsed_url.query
        or parsed_url.fragment
        or (
            parsed_url.scheme != "https"
            and not is_credential_free_local_ollama
        )
    ):
        yield format_sse(
            "error",
            {"message": "Provider URL must use HTTPS when sending API credentials."},
        )
        return

    url = f"{base_url}/chat/completions"
    prepared_messages = [m.model_dump() for m in messages]

    if system_prompt is not None:
        prepared_messages.insert(
            0,
            {
                "role": "system",
                "content": system_prompt,
            },
        )

    payload = {
        "model": model_override or settings.llm_model,
        "messages": prepared_messages,
        "stream": True,
        # Ask for a final usage chunk; providers that do not support it simply omit it.
        "stream_options": {"include_usage": True},
    }
    headers = {

        "Content-Type": "application/json",
    }

    if not is_ollama_marker:
        headers["Authorization"] = f"Bearer {settings.llm_api_key}"

    async with (
        httpx.AsyncClient(timeout=60.0) as client,
        client.stream("POST", url, json=payload, headers=headers) as response,
    ):
        if response.status_code >= 400:
            detail = (await response.aread()).decode("utf-8", errors="replace")[:300]
            yield format_sse(
                "error",
                {"message": f"Upstream provider error ({response.status_code}): {detail}"},
            )
            return

        usage: dict[str, int] | None = None
        async for line in response.aiter_lines():
            if not line.startswith("data: "):
                continue
            raw = line[6:].strip()
            if raw == "[DONE]":
                yield done_event("live", started, usage)
                return
            try:
                chunk = json.loads(raw)
            except json.JSONDecodeError:
                continue
            usage = parse_usage(chunk.get("usage")) or usage
            delta = (chunk.get("choices") or [{}])[0].get("delta") or {}
            if text := delta.get("content"):
                yield format_sse("token", {"text": text})

        yield done_event("live", started, usage)


async def stream_agent_response(
    request: ChatStreamRequest,
    settings: Settings,
) -> AsyncIterator[str]:
    """Route to a live OpenAI-compatible provider when LLM_API_KEY is set, else mock.

    Starlette may leave the response body iterator suspended when a client
    disconnects during an ASGI send. ClosingStreamingResponse closes this
    generator at the response layer; once closed, this finally block closes
    the provider iterator so HTTPX exits its response context promptly.
    """
    if not settings.llm_api_key:
        last_user = next(
            (m.content for m in reversed(request.messages) if m.role == "user"),
            request.messages[-1].content,
        )
        source = stream_mock_agent(last_user, request.system_prompt)
    else:
        source = stream_openai_compatible(
            request.messages,
            settings,
            request.model,
            request.system_prompt,
        )

    try:
        async for chunk in source:
            yield chunk
    except asyncio.CancelledError:
        # A disconnected client is not a provider error; preserve ASGI cancellation.
        raise
    except httpx.HTTPError as exc:
        yield format_sse("error", {"message": f"Provider request failed: {exc}"})
    finally:
        await source.aclose()
