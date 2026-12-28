from __future__ import annotations

import getpass
import argparse
import os
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterable, Optional
from urllib.parse import urljoin, urlsplit

from playwright.sync_api import BrowserContext

from .announcement_ocr import click_proceed_by_ocr
from .developer_logging import configure_developer_logging, get_logger, safe_url
from .fast_protocol import ProtocolLoginResult, protocol_login
from .pin_ocr import submit_repeated_digit_pin_by_ocr
from .player_markdown import export_player_page_to_markdown
from .player_visible_ocr import clean_player_markdown_with_ocr
from .popup_ocr import close_player_popup_by_ocr
from .result import LoginStatus
from .terms_ocr import click_agree_by_ocr
from .workflow import LoginWorkflow


logger = get_logger("full_flow")


class FullLoginFlowError(RuntimeError):
    pass


class FastLoginAuthError(FullLoginFlowError):
    pass


class FastLoginCaptchaError(FullLoginFlowError):
    pass


class FastLoginPinError(FullLoginFlowError):
    pass


class FastLoginSiteError(FullLoginFlowError):
    pass


class FastLoginShieldError(FullLoginFlowError):
    pass


class FastLoginSessionError(FullLoginFlowError):
    pass


class FastLoginPageError(FullLoginFlowError):
    pass


@dataclass(frozen=True)
class FullLoginResult:
    pin_url: str
    terms_url: str
    announcement_url: str
    final_url: str
    popup_closed: bool


def _fast_login_error(message: str) -> FullLoginFlowError:
    """Classify site text without including it in UI events or logs."""
    value = str(message or "").lower()
    if "防火墙" in value or "盾" in value or "shield" in value:
        return FastLoginShieldError("快速登录失败：网站线路暂时拦截")
    if any(word in value for word in ("captcha", "驗證碼", "验证码")):
        return FastLoginCaptchaError("快速登录失败：验证码未通过")
    if any(word in value for word in ("pin", "安全碼", "安全码")):
        return FastLoginPinError("快速登录失败：PIN 未通过")
    if any(word in value for word in ("password", "account", "密码", "密碼", "帳號", "帐号", "账号", "鎖定", "锁定")):
        return FastLoginAuthError("快速登录失败：帐号认证未通过")
    return FastLoginSiteError("快速登录失败：网站未确认登录")


def authenticate_fast(
    *,
    base_url: str,
    username: str,
    password: str,
    pin: str,
) -> ProtocolLoginResult:
    """Finish authentication by HTTP before any browser context is started."""
    if not username or not password or not pin or not pin.isdigit():
        raise ValueError("用户名、密码和数字 PIN 均不能为空。")
    try:
        result = protocol_login(base_url=base_url, username=username, password=password, pin=pin)
    except Exception as exc:
        logger.warning("event=fast_login_exception exception=%s", type(exc).__name__)
        raise FastLoginSiteError("快速登录过程异常中断") from None
    if not result.success or result.session is None:
        raise _fast_login_error(result.error_message)
    if not any(True for _ in result.session.cookie_jar):
        raise FastLoginSessionError("快速登录未取得有效会话")
    return result


def fast_login_to_player(
    workflow: LoginWorkflow,
    *,
    authenticated: ProtocolLoginResult,
    progress: Optional[ProgressCallback] = None,
) -> FullLoginResult:
    """Open the collection page with a session authenticated before browser launch."""
    if workflow.page is None or workflow.context is None:
        raise FullLoginFlowError("LoginWorkflow 必须在 with 语句中使用。")
    if not authenticated.success or authenticated.session is None:
        raise FastLoginSessionError("快速登录未取得有效会话")

    base_url = workflow.config.base_url
    host = urlsplit(base_url).hostname or ""
    cookies = [
        {
            "name": cookie.name,
            "value": cookie.value,
            "domain": cookie.domain or host,
            "path": cookie.path or "/",
            "expires": cookie.expires if cookie.expires else -1,
            "httpOnly": bool(cookie.has_nonstandard_attr("HttpOnly")),
            "secure": bool(cookie.secure),
            "sameSite": "Lax",
        }
        for cookie in authenticated.session.cookie_jar
    ]
    if not cookies:
        raise FastLoginSessionError("快速登录未取得有效会话")
    try:
        workflow.context.add_cookies(cookies)
    except Exception as exc:
        logger.warning("event=fast_login_session_install_failed exception=%s", type(exc).__name__)
        raise FastLoginSessionError("快速登录会话无法用于采集页面") from None
    if progress:
        progress("fast_login_ready", authenticated.final_url)

    target_url = urljoin(base_url, "/playerhk.jsp")
    try:
        response = workflow.page.goto(
            target_url,
            wait_until="domcontentloaded",
            timeout=workflow.config.navigation_timeout_ms,
        )
        final_url = find_context_url(workflow.context, ("/playerhk.jsp",))
        status = response.status if response is not None else 0
        if status != 200 or not final_url:
            raise FastLoginPageError("快速登录后未能进入采集页面")
        for frame in workflow.page.frames:
            if urlsplit(frame.url or "").path.lower() in ("/login.jsp", "/_login.jsp", "/validate_pin.jsp"):
                raise FastLoginPageError("快速登录会话已失效")
    except FastLoginPageError:
        raise
    except Exception as exc:
        logger.warning("event=fast_login_page_failed exception=%s", type(exc).__name__)
        raise FastLoginPageError("快速登录后未能进入采集页面") from None

    if progress:
        progress("player_ready", final_url)
    popup_closed = close_player_popup_by_ocr(workflow.context)
    if progress:
        progress("popup_closed" if popup_closed else "popup_not_present", final_url)
    return FullLoginResult("", "", "", final_url, popup_closed)


ProgressCallback = Callable[[str, str], None]


def _matches_path(url: str, expected_paths: Iterable[str]) -> bool:
    path = urlsplit(url or "").path.rstrip("/").lower()
    return any(path.endswith(expected.lower()) for expected in expected_paths)


def find_context_url(
    context: BrowserContext, expected_paths: Iterable[str]
) -> Optional[str]:
    paths = tuple(expected_paths)
    for page in context.pages:
        for frame in page.frames:
            try:
                if _matches_path(frame.url, paths):
                    return frame.url
            except Exception:
                # 页面切换期间 Frame 可能刚好被替换，继续扫描当前上下文。
                continue
    return None


def wait_for_context_url(
    context: BrowserContext,
    expected_paths: Iterable[str],
    *,
    timeout_seconds: float = 30.0,
) -> str:
    paths = tuple(expected_paths)
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        url = find_context_url(context, paths)
        if url:
            return url
        pages = context.pages
        if pages:
            try:
                # Playwright 的同步事件只在 API 调用期间派发；这里必须让出事件循环，
                # 才能把 PIN 提交后新开的 terms.jsp 窗口加入 context.pages。
                pages[0].wait_for_timeout(250)
                continue
            except Exception:
                pass
        time.sleep(0.25)
    expected = "、".join(paths)
    observed_paths: set[str] = set()
    for page in context.pages:
        for frame in page.frames:
            try:
                observed_paths.add(urlsplit(frame.url or "").path or "about:blank")
            except Exception:
                continue
    observed = "、".join(sorted(observed_paths)) or "无可用页面"
    raise FullLoginFlowError(f"等待页面超时：{expected}；当前路径：{observed}")


def complete_login_to_player(
    workflow: LoginWorkflow,
    *,
    username: str,
    password: str,
    pin_digit: str,
    pin_repeat: int,
    transition_timeout_seconds: float = 30.0,
    progress: Optional[ProgressCallback] = None,
) -> FullLoginResult:
    """串联登录、PIN、条款和公告步骤，精确验证 playerhk.jsp。"""

    if len(pin_digit) != 1 or not pin_digit.isdigit():
        raise ValueError("pin_digit 必须是单个数字。")
    if pin_repeat <= 0:
        raise ValueError("pin_repeat 必须大于 0。")
    if workflow.page is None or workflow.context is None:
        raise FullLoginFlowError("LoginWorkflow 必须在 with 语句中使用。")

    try:
        login_result = workflow.login(username, password)
        if login_result.status is not LoginStatus.PIN_REQUIRED:
            raise FullLoginFlowError(
                f"账号登录未进入 PIN 页面：{login_result.status.value}"
            )
        if progress:
            progress("pin_required", login_result.page_url)
        logger.info("event=stage stage=pin_required page=%s", safe_url(login_result.page_url))

        submit_repeated_digit_pin_by_ocr(
            workflow.page,
            digit=pin_digit,
            repeat=pin_repeat,
        )
        if progress:
            progress("pin_submitted", login_result.page_url)
        logger.info("event=stage stage=pin_submitted")
        terms_url = wait_for_context_url(
            workflow.context,
            ("/terms.jsp",),
            timeout_seconds=transition_timeout_seconds,
        )
        if progress:
            progress("terms_ready", terms_url)
        logger.info("event=stage stage=terms_ready page=%s", safe_url(terms_url))

        announcement_url = click_agree_by_ocr(
            workflow.context,
            timeout_seconds=transition_timeout_seconds,
        )
        if progress:
            progress("announcement_ready", announcement_url)
        logger.info("event=stage stage=announcement_ready page=%s", safe_url(announcement_url))
        click_proceed_by_ocr(
            workflow.context,
            timeout_seconds=transition_timeout_seconds,
        )
        final_url = wait_for_context_url(
            workflow.context,
            ("/playerhk.jsp",),
            timeout_seconds=transition_timeout_seconds,
        )
        if progress:
            progress("player_ready", final_url)
        logger.info("event=stage stage=player_ready page=%s", safe_url(final_url))
        popup_closed = close_player_popup_by_ocr(workflow.context)
        if progress:
            progress("popup_closed" if popup_closed else "popup_not_present", final_url)
        logger.info("event=stage stage=%s", "popup_closed" if popup_closed else "popup_not_present")

        return FullLoginResult(
            pin_url=login_result.page_url,
            terms_url=terms_url,
            announcement_url=announcement_url,
            final_url=final_url,
            popup_closed=popup_closed,
        )
    finally:
        username = ""
        password = ""
        pin_digit = ""


def _read_hidden(name: str, prompt: str) -> str:
    value = os.environ.get(name, "")
    while not value:
        value = getpass.getpass(prompt)
    return value


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="完成登录流程并可选导出 playerhk.jsp 数据。")
    parser.add_argument(
        "--markdown-output",
        type=Path,
        help="以只读方式将 playerhk.jsp 的结构化数据保存到指定 .md 文件。",
    )
    parser.add_argument(
        "--overwrite-markdown",
        action="store_true",
        help="允许覆盖已存在的 Markdown 输出文件。",
    )
    parser.add_argument(
        "--ocr-visible-only",
        action="store_true",
        help="用逐 Frame 截图 OCR 对照并将现有 Markdown 清洗为页面可见数据。",
    )
    parser.add_argument(
        "--developer-mode",
        action="store_true",
        help="启用不含凭证、PIN、Cookie 值和 URL 查询参数的本地调试日志。",
    )
    parser.add_argument(
        "--log-file",
        type=Path,
        help="开发者日志路径；仅可与 --developer-mode 一起使用。",
    )
    args = parser.parse_args(argv)
    if args.ocr_visible_only and args.markdown_output is None:
        parser.error("--ocr-visible-only 必须同时指定 --markdown-output。")
    if args.log_file is not None and not args.developer_mode:
        parser.error("--log-file 必须同时指定 --developer-mode。")
    if args.developer_mode:
        log_path = configure_developer_logging(args.log_file)
        print(f"开发者日志：{log_path}")

    username = _read_hidden("CTB988_USERNAME", "用户名（隐藏输入）：").strip()
    password = _read_hidden("CTB988_PASSWORD", "密码：")
    pin = _read_hidden("CTB988_PIN", "PIN：").strip()

    try:
        if not pin.isdigit():
            print("PIN 必须是数字。")
            return 2

        try:
            workflow = LoginWorkflow()
            authenticated = authenticate_fast(
                base_url=workflow.config.base_url,
                username=username,
                password=password,
                pin=pin,
            )
            with workflow:
                try:
                    result = fast_login_to_player(
                        workflow,
                        authenticated=authenticated,
                        progress=lambda stage, url: print(f"阶段：{stage}；页面：{safe_url(url)}"),
                    )
                    print("完整登录状态：player_ready")
                    print(f"最终页面：{safe_url(result.final_url)}")
                    if args.markdown_output is not None:
                        if args.ocr_visible_only:
                            report = clean_player_markdown_with_ocr(
                                workflow.context,
                                args.markdown_output,
                            )
                            print(f"可见数据 Markdown 已保存：{report.output_path}")
                            print(f"原始 Markdown 备份：{report.backup_path}")
                            print(
                                "OCR 清洗统计："
                                f"frames={report.frames}, "
                                f"ocr_lines={report.ocr_lines}, "
                                f"visible_tables={report.visible_tables}, "
                                f"visible_form_fields={report.visible_form_fields}, "
                                f"scrolled_frames={report.scrolled_frames}, "
                                f"scroll_captures={report.scroll_captures}"
                            )
                        else:
                            markdown_path = export_player_page_to_markdown(
                                workflow.context,
                                args.markdown_output,
                                overwrite=args.overwrite_markdown,
                            )
                            print(f"结构化 Markdown 已保存：{markdown_path}")
                except Exception as exc:
                    logger.error("event=full_flow_failed exception=%s", type(exc).__name__)
                    print(f"完整登录流程失败：{type(exc).__name__}: {exc}")
                    return 1
                try:
                    input("浏览器会话保持中，按回车关闭……")
                except EOFError:
                    pass
        except KeyboardInterrupt:
            print("\n已由用户取消。")
            return 130
        except Exception as exc:
            logger.error("event=full_flow_start_failed exception=%s", type(exc).__name__)
            print(f"完整登录流程启动失败：{type(exc).__name__}: {exc}")
            return 1
    finally:
        username = ""
        password = ""
        pin = ""

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
