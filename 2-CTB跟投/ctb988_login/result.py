from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from typing import Iterable, Optional
from urllib.parse import urlsplit


class LoginStatus(str, Enum):
    AUTHENTICATED = "authenticated"
    PIN_REQUIRED = "pin_required"
    REJECTED = "rejected"
    TIMEOUT = "timeout"


@dataclass(frozen=True)
class LoginResult:
    status: LoginStatus
    page_url: str
    message: str
    cookie_names: tuple[str, ...] = ()


def find_validate_pin_url(frame_urls: Iterable[str]) -> Optional[str]:
    """返回 validate_pin.jsp 所在的真实页面/Frame URL。"""

    for url in frame_urls:
        candidate = url or ""
        path = urlsplit(candidate).path.rstrip("/").lower()
        if path.endswith("/validate_pin.jsp"):
            return candidate
    return None


def classify_state(
    frame_urls: Iterable[str],
    cookie_names: Iterable[str],
    *,
    main_url: str,
    pin_control_visible: bool = False,
) -> Optional[LoginResult]:
    """Classify non-sensitive browser signals; return None while unsettled."""

    urls = tuple(url or "" for url in frame_urls)
    names = tuple(sorted(set(cookie_names)))
    validate_pin_url = find_validate_pin_url(urls)

    if validate_pin_url or pin_control_visible:
        return LoginResult(
            LoginStatus.PIN_REQUIRED,
            validate_pin_url or main_url,
            "已进入 validate_pin.jsp PIN 二阶段页面。",
            names,
        )

    if any("_login.jsp" in url for url in urls):
        return LoginResult(
            LoginStatus.REJECTED,
            main_url,
            "站点返回登录错误页面，请核对验证码、凭证或页面令牌。",
            names,
        )

    # JSESSIONID can be issued before the PIN page finishes loading. It is not
    # a terminal success signal by itself, so keep polling for a real page.
    return None
