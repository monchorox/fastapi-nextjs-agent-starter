"""Runtime configuration loaded from environment variables."""

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    app_name: str = "FastAPI + Next.js Agent Starter"
    app_version: str = "0.1.0"
    cors_origins: list[str] = ["http://localhost:3000"]
    # Requests allowed per client IP per window on /api/*. 0 turns the limiter off.
    rate_limit_requests: int = Field(default=60, ge=0)
    rate_limit_window_seconds: int = Field(default=60, ge=1)
    # Capped at ChatMessage.content max_length (16_000): larger values could never be reached.
    max_prompt_length: int = Field(default=8000, ge=1, le=16_000)
    # Optional shared bearer token for /api/*. Empty keeps the API open (local dev default).
    api_auth_token: str = ""

    # Optional OpenAI-compatible provider (OpenAI, OpenRouter, Ollama, vLLM, Gemini OpenAI compat)
    llm_api_key: str = ""
    llm_base_url: str = "https://api.openai.com/v1"
    llm_model: str = "gpt-4o-mini"
