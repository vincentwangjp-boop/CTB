from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class LoginConfig:
    """Non-secret runtime settings for the browser login flow."""

    base_url: str = "https://www.ctb988.com/"
    form_timeout_seconds: float = 45.0
    result_timeout_seconds: float = 30.0
    poll_interval_seconds: float = 0.5
    navigation_timeout_ms: int = 60_000
