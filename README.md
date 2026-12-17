# FastAPI + Next.js Agent Starter

A lightweight, production-hardened starter template for AI agent applications built with **FastAPI** (`uv`) and **Next.js App Router** (TypeScript).

Works out of the box with zero API keys (built-in mock streaming agent) and switches to any OpenAI-compatible provider (OpenAI, OpenRouter, Ollama, vLLM, Gemini) by setting `LLM_API_KEY`.

## Features

- **Typed SSE Streaming (`POST /api/chat/stream`)** with structured `token`, `tool_call`, `tool_result`, `done`, and `error` events.
- **React Hook (`useAgentStream`)** with live token updates, tool execution pills, and `AbortController` cancellation.
- **Production Middlewares** built directly into FastAPI:
  - `SecurityHeadersMiddleware` (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, including unhandled 500s)
  - `RateLimitMiddleware` (sliding-window per IP with `Retry-After`)
  - `RequestIDMiddleware` (`X-Request-ID` propagation)
- **Fast DX**: `uv` for Python, `pytest` + `ruff` + `tsc` + GitHub Actions CI preconfigured.

## Architecture

```mermaid
flowchart LR
  UI["Next.js App Router (useAgentStream)"] -- "POST /api/chat/stream" --> MW["FastAPI Middlewares (CORS, RateLimit, RequestID, SecurityHeaders)"]
  MW --> Agent["stream_agent_response"]
  Agent -- "LLM_API_KEY unset" --> Mock["Mock Echo Agent (tool_call + token)"]
  Agent -- "LLM_API_KEY set" --> LLM["OpenAI-compatible /chat/completions"]
```

The sequence below shows the request path, the mock/live provider branch, and how server-sent events reach the browser.

```mermaid
sequenceDiagram
  autonumber
  actor User
  participant UI as Next.js UI
  participant Hook as useAgentStream
  participant MW as FastAPI middleware
  participant API as POST /api/chat/stream
  participant Agent as stream_agent_response
  participant Mock as Mock agent
  participant LLM as OpenAI-compatible provider

  User->>UI: Submit a prompt
  UI->>Hook: send(prompt)
  Hook->>MW: POST messages as JSON
  MW->>API: Apply middleware and dispatch request
  API->>API: Validate each message (1–16,000 chars) and optional system_prompt (max 10,000 chars)

  alt Request fails Pydantic validation
    API-->>MW: HTTP 422 validation response
    MW-->>Hook: HTTP 422 response
    Hook->>Hook: Set error to "Request failed (422)"
    Note over Hook,UI: Submitted user message and empty assistant placeholder remain in the transcript
    Hook-->>UI: Expose error state
    UI-->>User: Display "Request failed (422)"
  else Request is accepted
    API-->>MW: StreamingResponse (text/event-stream)
    MW-->>Hook: HTTP 200 SSE stream
    API->>Agent: stream_agent_response(request, settings)

    alt LLM_API_KEY is not configured
      Agent->>Mock: stream_mock_agent(prompt)
      loop For each mock tool_call, tool_result, or token event
        Mock-->>Agent: Yield next SSE event
        Agent-->>API: Forward typed event
        API-->>MW: Stream event frame
        MW-->>Hook: Forward SSE frame
        Hook->>Hook: Parse event
        Hook-->>UI: Update message or tool trace
        UI-->>User: Render the latest chat state
      end
      Mock-->>Agent: Yield done(mock)
      Agent-->>API: Forward completion event
    else LLM_API_KEY is configured
      Agent->>LLM: POST /chat/completions (stream=true)
      loop For each provider data chunk
        LLM-->>Agent: SSE data chunk
        Agent->>Agent: Convert content to token event
        Agent-->>API: Yield typed SSE event
        API-->>MW: Stream event frame
        MW-->>Hook: Forward SSE frame
        Hook->>Hook: Parse token event
        Hook-->>UI: Append assistant text
        UI-->>User: Render incremental response
      end
      LLM-->>Agent: [DONE]
      Agent-->>API: Yield done(live)
    end
  end
```

## Quick Start

### 1. Backend (FastAPI + uv)

```bash
cd backend
uv run uvicorn app.main:app --reload --port 8000
```

Run tests and linter:

```bash
cd backend
uv run --extra dev pytest -v
uv run --extra dev ruff check app tests
```

### 2. Frontend (Next.js)

```bash
cd frontend
npm install
npm run dev
```

Open `http://localhost:3000` and send a message.

## SSE Event Contract

| Event | Payload | Purpose |
|---|---|---|
| `tool_call` | `{"id", "name", "arguments"}` | Agent invoked a tool |
| `tool_result` | `{"id", "name", "output"}` | Tool returned output |
| `token` | `{"text"}` | Incremental assistant text chunk |
| `done` | `{"mode": "mock" \| "live"}` | Stream completed cleanly |
| `error` | `{"message"}` | Recoverable upstream/runtime error |

## Environment Variables

Copy `.env.example` to `.env`:

| Variable | Default | Description |
|---|---|---|
| `LLM_API_KEY` | `""` | Leave empty for mock mode; set for live LLM streaming |
| `LLM_BASE_URL` | `https://api.openai.com/v1` | Any OpenAI-compatible base URL |
| `LLM_MODEL` | `gpt-4o-mini` | Model ID sent to the provider |
| `RATE_LIMIT_REQUESTS` | `60` | Max requests per IP per window |
| `RATE_LIMIT_WINDOW_SECONDS` | `60` | Sliding window duration in seconds |
| `NEXT_PUBLIC_API_URL` | `http://localhost:8000` | Backend base URL used by Next.js |

## Local Ollama Setup

To run a local model with [Ollama](https://ollama.com) without any cloud API keys:

```bash
ollama pull llama3.2
```

Set these values in `.env`:

```env
LLM_API_KEY=ollama
LLM_BASE_URL=http://localhost:11434/v1
LLM_MODEL=llama3.2
```

Or start Ollama via Docker Compose using the `ollama` profile:

```bash
docker compose --profile ollama up -d
```

## License

MIT
