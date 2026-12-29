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

The sequence below shows request validation, provider selection, and how SSE events update the browser.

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
  API->>API: Validate message content (1–16,000 chars each) and system_prompt (max 10,000 chars)
  API->>API: Check latest user prompt against configured MAX_PROMPT_LENGTH

  alt Request is rejected (HTTP 422)
    API-->>MW: Validation or prompt-length error
    MW-->>Hook: HTTP 422 response
    Hook->>Hook: Restore prior messages and set error from response detail
    Note over Hook,UI: Submitted message and empty assistant placeholder are removed
    Hook-->>UI: Expose validation error
    UI-->>User: Display server detail or Request failed (422)
  else Request is accepted
    API-->>MW: StreamingResponse (text/event-stream)
    MW-->>Hook: HTTP 200 SSE stream
    API->>Agent: stream_agent_response(request, settings)

    alt LLM_API_KEY is not configured
      Agent->>Mock: stream_mock_agent(prompt)
      loop For each tool_call, tool_result, or token event
        Mock-->>Agent: Yield typed SSE event
        Agent-->>API: Forward event
        API-->>MW: Stream event frame
        MW-->>Hook: Forward SSE frame
        Hook->>Hook: Parse event
        alt tool_call
          Hook->>Hook: Add running tool trace
        else tool_result
          Hook->>Hook: Mark matching tool trace done
        else token
          Hook->>Hook: Append assistant text
        end
        Hook-->>UI: Publish updated messages
        UI-->>User: Render message or tool trace
      end
      Mock-->>Agent: Yield done(mock)
      Agent-->>API: Forward completion event
    else LLM_API_KEY is configured
      Agent->>LLM: POST /chat/completions (stream=true)
      loop For each provider content chunk
        LLM-->>Agent: SSE data chunk
        Agent->>Agent: Convert content to token event
        Agent-->>API: Yield typed SSE event
        API-->>MW: Stream event frame
        MW-->>Hook: Forward SSE frame
        Hook->>Hook: Append assistant text
        Hook-->>UI: Publish updated messages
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
| `done` | `{"mode": "mock" \| "live", "duration_ms": 1234, "usage"?: {"prompt_tokens": 20, "completion_tokens": 148}}` | Stream completed cleanly. `usage` is present only when the provider reports it (live mode requests it with `stream_options.include_usage`) |
| `error` | `{"message"}` | Recoverable upstream/runtime error |

## Environment Variables

Copy `.env.example` to `.env`:

| Variable | Default | Description |
|---|---|---|
| `LLM_API_KEY` | `""` | Leave empty for mock mode; set for live LLM streaming |
| `LLM_BASE_URL` | `https://api.openai.com/v1` | Any OpenAI-compatible base URL |
| `LLM_MODEL` | `gpt-4o-mini` | Model ID sent to the provider |
| `RATE_LIMIT_REQUESTS` | `60` | Max requests per client IP per window on `/api/*` (`/health` and `/health/ready` are exempt). Over the limit the API answers HTTP 429 with a `Retry-After` header (seconds until a slot frees up). `0` turns the limiter off |
| `RATE_LIMIT_WINDOW_SECONDS` | `60` | Sliding window duration in seconds |
| `MAX_PROMPT_LENGTH` | `8000` | Longest new user message (characters, 1–16000) `/api/chat/stream` accepts; longer ones get HTTP 422 |
| `API_AUTH_TOKEN` | `""` | Optional shared secret. When set, `/api/*` requires `Authorization: Bearer <token>` (checked in constant time) and answers HTTP 401 otherwise; `/health` and `/health/ready` stay public. Leave empty for open local development. The bundled frontend does not send it (a token in browser code is public), so set it when the API is called from a server-side proxy or another backend |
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
