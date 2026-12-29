import json
from unittest.mock import patch

import httpx
import pytest
from starlette.responses import PlainTextResponse

from app.config import Settings
from app.main import create_app
from app.middleware import RateLimitMiddleware
from app.streaming import ChatMessage, ChatStreamRequest


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


@pytest.mark.anyio
async def test_health_and_security_headers() -> None:
    app = create_app(Settings())
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        res = await client.get("/health")
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "ok"
    assert body["mode"] == "mock"
    assert res.headers["x-content-type-options"] == "nosniff"
    assert res.headers["x-frame-options"] == "DENY"
    assert res.headers["referrer-policy"] == "no-referrer"
    assert res.headers["x-request-id"]


@pytest.mark.anyio
async def test_chat_stream_emits_typed_sse_events() -> None:
    app = create_app(Settings())
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        res = await client.post(
            "/api/chat/stream",
            json={"messages": [{"role": "user", "content": "hello agent"}]},
        )
    assert res.status_code == 200
    assert res.headers["content-type"].startswith("text/event-stream")

    events: list[tuple[str, dict]] = []
    for block in res.text.strip().split("\n\n"):
        lines = block.splitlines()
        event_name = lines[0].removeprefix("event: ").strip()
        payload = json.loads(lines[1].removeprefix("data: ").strip())
        events.append((event_name, payload))

    names = [name for name, _ in events]
    assert "tool_call" in names
    assert "tool_result" in names
    assert "token" in names
    assert names[-1] == "done"

@pytest.mark.anyio
async def test_chat_stream_rejects_http_provider_with_real_api_key() -> None:
    from app import streaming

    settings = Settings(
        llm_api_key="real-secret-key",
        llm_base_url="http://localhost:11434/v1",
    )
    app = create_app(settings)

    async def fail_if_called(*args, **kwargs):
        raise AssertionError("Upstream provider must not be called over HTTP")

    with patch.object(streaming, "httpx") as mocked_httpx:
        mocked_httpx.AsyncClient = fail_if_called

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://test",
        ) as client:
            res = await client.post(
                "/api/chat/stream",
                json={"messages": [{"role": "user", "content": "hello"}]},
            )

    assert res.status_code == 200
    assert "Provider URL must use HTTPS" in res.text

@pytest.mark.anyio
async def test_rate_limit_enforced_with_security_headers() -> None:
    app = create_app(Settings(rate_limit_requests=2, rate_limit_window_seconds=60))
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        payload = {"messages": [{"role": "user", "content": "ping"}]}
        assert (await client.post("/api/chat/stream", json=payload)).status_code == 200
        assert (await client.post("/api/chat/stream", json=payload)).status_code == 200
        limited = await client.post("/api/chat/stream", json=payload)
    assert limited.status_code == 429
    assert limited.headers["x-content-type-options"] == "nosniff"
    assert limited.headers["x-frame-options"] == "DENY"
    assert limited.headers["referrer-policy"] == "no-referrer"

class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


async def ok_app(scope, receive, send) -> None:
    await PlainTextResponse("ok")(scope, receive, send)


def limited_client(limiter: RateLimitMiddleware, ip: str = "203.0.113.1") -> httpx.AsyncClient:
    transport = httpx.ASGITransport(app=limiter, client=(ip, 50000))
    return httpx.AsyncClient(transport=transport, base_url="http://test")


@pytest.mark.anyio
async def test_rate_limit_window_slides_with_the_clock() -> None:
    clock = FakeClock()
    limiter = RateLimitMiddleware(ok_app, max_requests=2, window_seconds=60, clock=clock)
    async with limited_client(limiter) as client:
        assert (await client.get("/api/x")).status_code == 200
        clock.now += 20
        assert (await client.get("/api/x")).status_code == 200
        clock.now += 10
        limited = await client.get("/api/x")
        assert limited.status_code == 429
        # The first hit (t=1000) leaves the window at t=1060; now is t=1030.
        assert limited.headers["retry-after"] == "30"
        assert limited.json() == {
            "detail": "Rate limit exceeded. Try again shortly.",
            "retry_after": 30,
        }
        clock.now += 30
        assert (await client.get("/api/x")).status_code == 200
        assert (await client.get("/api/x")).status_code == 429


@pytest.mark.anyio
async def test_rate_limit_counts_each_client_ip_separately() -> None:
    clock = FakeClock()
    limiter = RateLimitMiddleware(ok_app, max_requests=1, window_seconds=60, clock=clock)
    async with limited_client(limiter, "203.0.113.1") as first:
        assert (await first.get("/api/x")).status_code == 200
        assert (await first.get("/api/x")).status_code == 429
    async with limited_client(limiter, "203.0.113.2") as second:
        assert (await second.get("/api/x")).status_code == 200


@pytest.mark.anyio
async def test_rate_limit_exempts_health_routes() -> None:
    limiter = RateLimitMiddleware(ok_app, max_requests=1, window_seconds=60, clock=FakeClock())
    async with limited_client(limiter) as client:
        for _ in range(3):
            assert (await client.get("/health")).status_code == 200
            assert (await client.get("/health/ready")).status_code == 200
        assert (await client.get("/api/x")).status_code == 200
        assert (await client.get("/api/x")).status_code == 429


@pytest.mark.anyio
async def test_rate_limit_zero_disables_the_limiter() -> None:
    limiter = RateLimitMiddleware(ok_app, max_requests=0, window_seconds=60, clock=FakeClock())
    async with limited_client(limiter) as client:
        for _ in range(5):
            assert (await client.get("/api/x")).status_code == 200


@pytest.mark.anyio
async def test_rate_limit_setting_zero_disables_it_in_the_app() -> None:
    app = create_app(Settings(rate_limit_requests=0))
    transport = httpx.ASGITransport(app=app)
    payload = {"messages": [{"role": "user", "content": "ping"}]}
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        for _ in range(3):
            assert (await client.post("/api/chat/stream", json=payload)).status_code == 200


def test_rate_limit_settings_reject_negative_or_empty_windows() -> None:
    with pytest.raises(ValueError):
        Settings(rate_limit_requests=-1)
    with pytest.raises(ValueError):
        Settings(rate_limit_window_seconds=0)


@pytest.mark.anyio
async def test_rate_limit_forgets_idle_clients() -> None:
    clock = FakeClock()
    limiter = RateLimitMiddleware(ok_app, max_requests=5, window_seconds=60, clock=clock)
    for i in range(3):
        async with limited_client(limiter, f"203.0.113.{i}") as client:
            assert (await client.get("/api/x")).status_code == 200
    assert len(limiter._hits) == 3
    clock.now += 61
    async with limited_client(limiter, "198.51.100.7") as client:
        assert (await client.get("/api/x")).status_code == 200
    assert list(limiter._hits) == ["198.51.100.7"]


@pytest.mark.anyio
async def test_get_config_mock_mode_and_security_headers() -> None:
    app = create_app(Settings(llm_api_key="", llm_model="gpt-4o-mini"))
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        res = await client.get("/api/config")
    assert res.status_code == 200
    assert res.json() == {"mode": "mock", "model": "gpt-4o-mini"}
    assert "llm_api_key" not in res.text
    assert res.headers["x-content-type-options"] == "nosniff"
    assert res.headers["x-frame-options"] == "DENY"
    assert res.headers["referrer-policy"] == "no-referrer"


@pytest.mark.anyio
async def test_get_config_live_mode_hides_api_key() -> None:
    secret_key = "sk-test-secret-do-not-expose"
    app = create_app(Settings(llm_api_key=secret_key, llm_model="gpt-4o"))
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        res = await client.get("/api/config")
    assert res.status_code == 200
    body = res.json()
    assert body == {"mode": "live", "model": "gpt-4o"}
    assert "llm_api_key" not in body
    assert secret_key not in res.text

def test_system_prompt_is_optional() -> None:
    request = ChatStreamRequest(
        messages=[{"role": "user", "content": "Hello"}]
    )
    assert request.system_prompt is None


def test_system_prompt_is_accepted() -> None:
    request = ChatStreamRequest(
        messages=[{"role": "user", "content": "Hello"}],
        system_prompt="You are a Python tutor",
    )
    assert request.system_prompt == "You are a Python tutor"


def test_system_prompt_max_length_validation() -> None:
    with pytest.raises(ValueError):
        ChatStreamRequest(
            messages=[{"role": "user", "content": "Hello"}],
            system_prompt="x" * 10_001,
        )


@pytest.mark.anyio
async def test_chat_stream_accepts_prompt_at_max_length() -> None:
    app = create_app(Settings(max_prompt_length=50))
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        res = await client.post(
            "/api/chat/stream",
            json={"messages": [{"role": "user", "content": "x" * 50}]},
        )
    assert res.status_code == 200
    assert res.headers["content-type"].startswith("text/event-stream")


@pytest.mark.anyio
async def test_chat_stream_rejects_prompt_over_max_length() -> None:
    app = create_app(Settings(max_prompt_length=50))
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        res = await client.post(
            "/api/chat/stream",
            json={
                "messages": [
                    {"role": "user", "content": "short"},
                    {"role": "assistant", "content": "ok"},
                    {"role": "user", "content": "x" * 51},
                ]
            },
        )
    assert res.status_code == 422
    assert "MAX_PROMPT_LENGTH" in res.json()["detail"]
    assert res.headers["x-content-type-options"] == "nosniff"


@pytest.mark.anyio
async def test_chat_stream_allows_long_earlier_turns_in_history() -> None:
    app = create_app(Settings(max_prompt_length=50))
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        res = await client.post(
            "/api/chat/stream",
            json={
                "messages": [
                    {"role": "user", "content": "x" * 51},
                    {"role": "assistant", "content": "ok"},
                    {"role": "user", "content": "short"},
                ]
            },
        )
    assert res.status_code == 200


@pytest.mark.parametrize("value", ["0", "16001"])
def test_max_prompt_length_rejects_out_of_range_values(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("MAX_PROMPT_LENGTH", value)
    with pytest.raises(ValueError):
        Settings()


def test_max_prompt_length_reads_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MAX_PROMPT_LENGTH", "1234")
    assert Settings().max_prompt_length == 1234



@pytest.mark.anyio
async def test_chat_stream_mentions_system_prompt() -> None:
    app = create_app(Settings())
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://test",
    ) as client:
        res = await client.post(
            "/api/chat/stream",
            json={
                "messages": [
                    {"role": "user", "content": "Hello"}
                ],
                "system_prompt": "You are a Python tutor",
            },
        )

    assert res.status_code == 200
    events = [
        json.loads(line.removeprefix("data: "))
        for line in res.text.splitlines()
        if line.startswith("data: ")
    ]

    streamed_text = "".join(
        event["text"]
        for event in events
        if "text" in event
    )
    assert "System prompt: You are a Python tutor." in streamed_text


@pytest.mark.anyio
async def test_system_prompt_prepended_without_mutation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app import streaming

    captured: dict = {}

    class MockResponse:
        status_code = 200

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def aiter_lines(self):
            yield "data: [DONE]"

    class MockClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        def stream(self, method, url, **kwargs):
            captured.update(kwargs["json"])
            return MockResponse()

    monkeypatch.setattr(streaming.httpx, "AsyncClient", MockClient)

    messages = [
        ChatMessage(role="user", content="Hello")
    ]
    original_messages = [message.model_dump() for message in messages]

    settings = Settings(llm_api_key="test-key")

    async for _ in streaming.stream_openai_compatible(
        messages,
        settings,
        system_prompt="You are a helpful assistant",
    ):
        pass

    assert captured["messages"][0] == {
        "role": "system",
        "content": "You are a helpful assistant",
    }

    assert captured["messages"][1] == {
        "role": "user",
        "content": "Hello",
    }

    assert [message.model_dump() for message in messages] == original_messages


@pytest.mark.anyio
async def test_unhandled_500_preserves_security_headers() -> None:
    app = create_app(Settings())

    @app.get("/_test-boom")
    async def _boom() -> None:
        raise RuntimeError("boom")

    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        res = await client.get("/_test-boom")

    assert res.status_code == 500
    assert res.headers["x-content-type-options"] == "nosniff"
    assert res.headers["x-frame-options"] == "DENY"
    assert res.headers["referrer-policy"] == "no-referrer"



@pytest.mark.anyio
async def test_readiness_mock_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def unexpected_call(*args, **kwargs):
        raise AssertionError("Mock mode must not call upstream")

    monkeypatch.setattr("app.main.AsyncClient", unexpected_call)

    app = create_app(Settings())
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://test",
    ) as client:
        response = await client.get("/health/ready")

    assert response.status_code == 200
    assert response.json() == {"status": "ready", "mode": "mock"}


@pytest.mark.anyio
async def test_readiness_openai_success(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class MockResponse:
        status_code = 200
        is_success = True

    class MockClient:
        def __init__(self, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def get(self, url, headers):
            assert url == "https://api.openai.com/v1/models"
            assert headers["Authorization"] == "Bearer test-key"
            return MockResponse()

    monkeypatch.setattr("app.main.AsyncClient", MockClient)

    app = create_app(Settings(llm_api_key="test-key"))
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://test",
    ) as client:
        response = await client.get("/health/ready")

    assert response.status_code == 200
    assert response.json() == {"status": "ready", "mode": "live"}


@pytest.mark.anyio
async def test_readiness_ollama_success(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class MockResponse:
        status_code = 200
        is_success = True

    class MockClient:
        def __init__(self, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def get(self, url, headers):
            assert url == "http://localhost:11434/api/tags"
            assert headers == {}
            return MockResponse()

    monkeypatch.setattr("app.main.AsyncClient", MockClient)

    settings = Settings(
        llm_api_key="ollama",
        llm_base_url="http://localhost:11434/v1",
        llm_model="llama3.2",
    )

    app = create_app(settings)
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://test",
    ) as client:
        response = await client.get("/health/ready")

    assert response.status_code == 200
    assert response.json() == {"status": "ready", "mode": "live"}


@pytest.mark.anyio
async def test_readiness_provider_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class MockResponse:
        status_code = 503
        is_success = False

    class MockClient:
        def __init__(self, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def get(self, url, headers):
            return MockResponse()

    monkeypatch.setattr("app.main.AsyncClient", MockClient)

    app = create_app(Settings(llm_api_key="test-key"))
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://test",
    ) as client:
        response = await client.get("/health/ready")

    assert response.status_code == 503
    assert response.json() == {
        "status": "not_ready",
        "reason": "provider_unavailable",
    }

@pytest.mark.anyio
@pytest.mark.parametrize("status_code", [401, 403])
async def test_readiness_authentication_failure(
    monkeypatch: pytest.MonkeyPatch,
    status_code: int,
) -> None:
    class MockResponse:
        is_success = False

        def __init__(self, status_code):
            self.status_code = status_code

    class MockClient:
        def __init__(self, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def get(self, url, headers):
            return MockResponse(status_code)

    monkeypatch.setattr("app.main.AsyncClient", MockClient)

    secret = "test-secret-key"
    app = create_app(Settings(llm_api_key=secret))
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://test",
    ) as client:
        response = await client.get("/health/ready")

    assert response.status_code == 503
    assert response.json() == {
        "status": "not_ready",
        "reason": "provider_authentication_failed",
    }
    assert secret not in response.text

@pytest.mark.anyio
async def test_readiness_provider_unreachable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class MockClient:
        def __init__(self, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def get(self, url, headers):
            raise httpx.ConnectError("Connection failed")

    monkeypatch.setattr("app.main.AsyncClient", MockClient)

    app = create_app(Settings(llm_api_key="test-key"))
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://test",
    ) as client:
        response = await client.get("/health/ready")

    assert response.status_code == 503
    assert response.json()["reason"] == "provider_unreachable"
    assert "test-key" not in response.text


@pytest.mark.anyio
async def test_readiness_invalid_provider_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def unexpected_call(*args, **kwargs):
        raise AssertionError("Invalid URL must not call upstream")

    monkeypatch.setattr("app.main.AsyncClient", unexpected_call)

    app = create_app(
        Settings(
            llm_api_key="test-key",
            llm_base_url="ftp://invalid-provider.com",
        )
    )
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://test",
    ) as client:
        response = await client.get("/health/ready")

    assert response.status_code == 503
    assert response.json()["reason"] == "invalid_provider_configuration"

@pytest.mark.anyio
async def test_health_does_not_call_upstream(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def unexpected_call(*args, **kwargs):
        raise AssertionError("Liveness must not call upstream")

    monkeypatch.setattr("app.main.AsyncClient", unexpected_call)

    app = create_app(Settings(llm_api_key="test-key"))
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://test",
    ) as client:
        response = await client.get("/health")

    assert response.status_code == 200
    assert response.json()["status"] == "ok"



@pytest.mark.anyio
async def test_cancelled_live_stream_closes_upstream_response(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Client cancellation must close the HTTPX response instead of leaving generation running."""
    import asyncio

    from app import streaming

    upstream_waiting = asyncio.Event()
    upstream_closed = asyncio.Event()

    class MockResponse:
        status_code = 200

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            upstream_closed.set()

        async def aiter_lines(self):
            yield 'data: {"choices":[{"delta":{"content":"first token"}}]}'
            upstream_waiting.set()
            await asyncio.Event().wait()

    class MockClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        def stream(self, method, url, **kwargs):
            assert method == "POST"
            assert url == "https://provider.example/v1/chat/completions"
            return MockResponse()

    monkeypatch.setattr(streaming.httpx, "AsyncClient", MockClient)

    payload = ChatStreamRequest(
        messages=[ChatMessage(role="user", content="hello")],
    )
    settings = Settings(
        llm_api_key="test-key",
        llm_base_url="https://provider.example/v1",
    )

    async def consume_stream():
        async for _ in streaming.stream_agent_response(payload, settings):
            pass

    task = asyncio.create_task(consume_stream())
    await asyncio.wait_for(upstream_waiting.wait(), timeout=1)
    task.cancel()

    with pytest.raises(asyncio.CancelledError):
        await task

    assert upstream_closed.is_set()

@pytest.mark.anyio
async def test_stream_response_closes_body_iterator_when_send_is_cancelled() -> None:
    import asyncio

    from app.main import ClosingStreamingResponse

    body_closed = asyncio.Event()

    async def body():
        try:
            yield 'event: token\ndata: {"text":"hello"}\n\n'
        finally:
            body_closed.set()

    response = ClosingStreamingResponse(body(), media_type="text/event-stream")

    async def cancel_on_body(message):
        if message["type"] == "http.response.body":
            raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        await response.stream_response(cancel_on_body)

    assert body_closed.is_set()


def _sse_events(chunks: list[str]) -> list[tuple[str, dict]]:
    events = []
    for chunk in chunks:
        lines = chunk.strip().splitlines()
        events.append(
            (
                lines[0].removeprefix("event: ").strip(),
                json.loads(lines[1].removeprefix("data: ").strip()),
            )
        )
    return events


def _mock_provider(monkeypatch: pytest.MonkeyPatch, lines: list[str]) -> dict:
    from app import streaming

    captured: dict = {}

    class MockResponse:
        status_code = 200

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def aiter_lines(self):
            for line in lines:
                yield line

    class MockClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        def stream(self, method, url, **kwargs):
            captured.update(kwargs["json"])
            return MockResponse()

    monkeypatch.setattr(streaming.httpx, "AsyncClient", MockClient)
    return captured


@pytest.mark.anyio
async def test_mock_done_event_reports_duration_without_usage() -> None:
    from app import streaming

    chunks = [chunk async for chunk in streaming.stream_mock_agent("hi")]
    name, done = _sse_events(chunks)[-1]

    assert name == "done"
    assert done["mode"] == "mock"
    assert isinstance(done["duration_ms"], int)
    assert done["duration_ms"] >= 0
    assert "usage" not in done


@pytest.mark.anyio
async def test_live_done_event_reports_provider_usage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app import streaming

    captured = _mock_provider(
        monkeypatch,
        [
            'data: {"choices": [{"delta": {"content": "Hi"}}]}',
            (
                'data: {"choices": [], "usage": {"prompt_tokens": 12, '
                '"completion_tokens": 3, "total_tokens": 15}}'
            ),
            "data: [DONE]",
        ],
    )

    chunks = [
        chunk
        async for chunk in streaming.stream_openai_compatible(
            [ChatMessage(role="user", content="Hello")],
            Settings(llm_api_key="test-key"),
        )
    ]
    events = _sse_events(chunks)

    assert captured["stream_options"] == {"include_usage": True}
    assert events[0] == ("token", {"text": "Hi"})
    name, done = events[-1]
    assert name == "done"
    assert done["mode"] == "live"
    assert isinstance(done["duration_ms"], int)
    assert done["usage"] == {"prompt_tokens": 12, "completion_tokens": 3}


@pytest.mark.anyio
async def test_live_done_event_omits_usage_when_provider_sends_none(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app import streaming

    _mock_provider(
        monkeypatch,
        ['data: {"choices": [{"delta": {"content": "Hi"}}]}'],
    )

    chunks = [
        chunk
        async for chunk in streaming.stream_openai_compatible(
            [ChatMessage(role="user", content="Hello")],
            Settings(llm_api_key="test-key"),
        )
    ]
    name, done = _sse_events(chunks)[-1]

    assert name == "done"
    assert "duration_ms" in done
    assert "usage" not in done


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ({"prompt_tokens": 5, "completion_tokens": 7}, {"prompt_tokens": 5, "completion_tokens": 7}),
        ({"completion_tokens": 7}, {"completion_tokens": 7}),
        ({"prompt_tokens": True, "completion_tokens": -1}, None),
        ({"prompt_tokens": "5", "completion_tokens": 1.5}, None),
        (None, None),
        ([], None),
    ],
)
def test_parse_usage_keeps_only_valid_counts(raw, expected) -> None:
    from app.streaming import parse_usage

    assert parse_usage(raw) == expected


TOKEN = "s3cret-token"
CHAT_BODY = {"messages": [{"role": "user", "content": "hello agent"}]}


async def _call(app, method: str, path: str, headers: dict[str, str] | None = None):
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        if method == "POST":
            return await client.post(path, json=CHAT_BODY, headers=headers)
        return await client.get(path, headers=headers)


@pytest.mark.anyio
async def test_api_is_open_when_auth_token_unset() -> None:
    app = create_app(Settings())
    assert (await _call(app, "GET", "/api/config")).status_code == 200
    assert (await _call(app, "POST", "/api/chat/stream")).status_code == 200


@pytest.mark.anyio
@pytest.mark.parametrize(
    "headers",
    [
        None,
        {"Authorization": "Bearer wrong-token"},
        {"Authorization": f"Basic {TOKEN}"},
        {"Authorization": "Bearer"},
        {"Authorization": TOKEN},
    ],
)
@pytest.mark.parametrize(("method", "path"), [("GET", "/api/config"), ("POST", "/api/chat/stream")])
async def test_api_rejects_missing_or_invalid_token(method: str, path: str, headers) -> None:
    app = create_app(Settings(api_auth_token=TOKEN))
    res = await _call(app, method, path, headers)
    assert res.status_code == 401
    assert res.json() == {"detail": "Unauthorized"}
    assert res.headers["www-authenticate"] == "Bearer"
    assert res.headers["x-content-type-options"] == "nosniff"
    assert TOKEN not in res.text


@pytest.mark.anyio
async def test_api_accepts_valid_token() -> None:
    app = create_app(Settings(api_auth_token=TOKEN))
    headers = {"Authorization": f"Bearer {TOKEN}"}
    assert (await _call(app, "GET", "/api/config", headers)).status_code == 200
    res = await _call(app, "POST", "/api/chat/stream", {"Authorization": f"bearer {TOKEN}"})
    assert res.status_code == 200
    assert res.headers["content-type"].startswith("text/event-stream")


@pytest.mark.anyio
async def test_health_stays_public_when_auth_token_set() -> None:
    app = create_app(Settings(api_auth_token=TOKEN))
    assert (await _call(app, "GET", "/health")).status_code == 200
    assert (await _call(app, "GET", "/health/ready")).status_code == 200


@pytest.mark.anyio
async def test_auth_runs_before_body_validation() -> None:
    app = create_app(Settings(api_auth_token=TOKEN))
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        res = await client.post("/api/chat/stream", json={"messages": "not-a-list"})
    assert res.status_code == 401
