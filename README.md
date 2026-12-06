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
