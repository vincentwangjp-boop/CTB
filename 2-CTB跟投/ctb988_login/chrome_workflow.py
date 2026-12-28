from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import threading
import time
from typing import Any, Dict, List, Optional, TYPE_CHECKING
from importlib import import_module
from urllib.parse import urljoin, urlsplit, urlencode

if TYPE_CHECKING:
    from playwright.sync_api import Browser, BrowserContext, Page, Playwright

from .captcha import recognize_captcha
from .config import LoginConfig
from .developer_logging import configure_developer_logging, get_logger, safe_url
from .fast_protocol import (
    FastProtocolSession, USER_AGENT,
    protocol_login,
    normalize_login_url,
    extract_member_history_url_via_protocol,
    extract_downline_members_via_protocol,
    write_storage_state,
)
from .trans_history import parse_history_html
from .history_validation import validated_history_snapshot


class _LazyBrowserExport:
    """Load browser-only operations on first use, including workflow class methods."""
    def __init__(self, module, name):
        self.module = module
        self.name = name

    def resolve(self):
        value = getattr(import_module(self.module), self.name)
        globals()[self.name] = value
        return value

    def __call__(self, *args, **kwargs):
        return self.resolve()(*args, **kwargs)

    def __getattr__(self, name):
        return getattr(self.resolve(), name)


for _module, _names in {
    "playwright.sync_api": ("sync_playwright",),
    "ctb988_login.full_flow": ("find_context_url", "wait_for_context_url"),
    "ctb988_login.pin_ocr": ("submit_pin_sequence_by_ocr", "submit_repeated_digit_pin_by_ocr"),
    "ctb988_login.terms_ocr": ("click_agree_by_ocr", "find_terms_frame"),
    "ctb988_login.announcement_ocr": ("click_proceed_by_ocr", "find_announcement_frame", "is_proceed_completed"),
    "ctb988_login.popup_ocr": ("close_player_popup_by_ocr",),
    "ctb988_login.workflow": ("LoginWorkflow",),
}.items():
    for _name in _names:
        globals()[_name] = _LazyBrowserExport(_module, _name)

if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
if hasattr(sys.stderr, "reconfigure"):
    try:
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

logger = get_logger("chrome_workflow")


def _login_failure_code(message: str) -> str:
    """Turn untrusted page text into a fixed, non-sensitive event reason."""
    value = str(message or "").lower()
    if value in ("site_shield", "login_not_confirmed"):
        return value
    if "防火墙" in value or "盾" in value or "shield" in value:
        return "site_shield"
    if any(part in value for part in ("captcha", "驗證碼", "验证码")):
        return "captcha_rejected"
    if any(part in value for part in ("pin", "安全碼", "安全码")):
        return "pin_rejected"
    if "e=5" in value or "密码不正确" in value or "密碼不正確" in value:
        return "password_incorrect"
    if any(part in value for part in ("password", "account", "密码", "密碼", "帐号", "帳號", "账号", "鎖定", "锁定")):
        return "auth_rejected"
    return "site_rejected"



_RETRYABLE_LOGIN_ERRORS = {"login_connection_failed"}


def _protocol_login_with_retry(*args, attempts: int = 3, delays=(2.0, 5.0), **kwargs):
    """连接类失败（网络断、超时、连不上网站）自动重试；密码/PIN/验证码错不重试。

    默认总共尝试 3 次（首次 + 2 次重试），间隔 2 秒、5 秒。调用模块级
    protocol_login，便于测试替换。界面登录默认跳过登录后整页下载（快 0.5 秒）。
    """
    kwargs.setdefault("verify_final_page", False)
    result = protocol_login(*args, **kwargs)
    for index, delay in enumerate(delays):
        if result is None or getattr(result, "success", False):
            return result
        if (getattr(result, "error_message", "") or "") not in _RETRYABLE_LOGIN_ERRORS:
            return result
        if index + 2 > max(1, int(attempts)):
            break
        try:
            time.sleep(delay)
        except Exception:
            pass
        logger.warning("event=protocol_login_retry attempt=%d delay=%.1f", index + 2, delay)
        result = protocol_login(*args, **kwargs)
    return result


def _stop_fast_login(mode: str, plan_name: str, reason: str) -> bool:
    """Report a fixed reason without exposing page text or trying browser login."""
    print(f"SESSION_EVENT:login_failed:{mode}:{plan_name}:{reason}", flush=True)
    return False


def _validated_history_snapshot(content: bytes, member_code: str, member_name: str):
    return validated_history_snapshot(content, member_code, member_name, parser=parse_history_html)


_MEMBER_HISTORY_URL_CACHE: Dict[str, str] = {}


def _history_snapshot(
    session: FastProtocolSession,
    *,
    base_url: str,
    target_member_code: str,
    target_member_name: str,
) -> Optional[Dict[str, Any]]:
    """读取一次目标会员交易页并立即转换为结构化快照。

    页面 HTML 只在此函数内存中存在，不能被记录、写盘或通过 SESSION_EVENT
    传出。调用方只取得 ``parse_history_html`` 的结构化结果。
    """
    cache_key = f"{base_url}_{target_member_code}_{target_member_name}"
    history_url = _MEMBER_HISTORY_URL_CACHE.get(cache_key)
    if not history_url:
        history_url = extract_member_history_url_via_protocol(
            session,
            base_url=base_url,
            target_code=target_member_code,
            target_name=target_member_name,
        )
        if history_url:
            _MEMBER_HISTORY_URL_CACHE[cache_key] = history_url

    if not history_url:
        return None

    status, content, final_url = session.get(history_url)
    if status != 200 or not content:
        logger.warning("event=history_snapshot_request_failed status=%d", status)
        if status in (401, 403, 404):
            _MEMBER_HISTORY_URL_CACHE.pop(cache_key, None)
        return None

    # 最终页若回到登录/会员树等中间页面，不能把它误当交易记录解析。
    if not _is_valid_history_url(final_url):
        logger.warning("event=history_snapshot_invalid_final_page")
        _MEMBER_HISTORY_URL_CACHE.pop(cache_key, None)
        return None

    try:
        snapshot = _validated_history_snapshot(content, target_member_code, target_member_name)
    except Exception as exc:
        logger.warning("event=history_snapshot_parse_failed error=%s", type(exc).__name__)
        return None
    if snapshot is None:
        logger.warning("event=history_snapshot_incomplete")
    return snapshot


def _emit_history_loaded(plan_name: str, snapshot: Dict[str, Any]) -> None:
    """向桌面端传递交易快照，绝不包含 HTML、URL 或凭证。"""
    print(
        "SESSION_EVENT:history_loaded:fetch_history:%s:%s"
        % (plan_name, json.dumps(snapshot, ensure_ascii=True, separators=(",", ":"))),
        flush=True,
    )


def _poll_member_history(
    session: FastProtocolSession,
    *,
    base_url: str,
    target_member_code: str,
    target_member_name: str,
    plan_name: str,
    poll_interval_seconds: float = 1.0,
) -> bool:
    """持续每秒极速抓取一次目标会员记录，直到进程收到停止信号。"""
    interval = float(os.environ.get("CTB988_POLL_INTERVAL", str(poll_interval_seconds)))
    consecutive_failures = 0
    while True:
        try:
            snapshot = _history_snapshot(
                session,
                base_url=base_url,
                target_member_code=target_member_code,
                target_member_name=target_member_name,
            )
        except StopIteration:
            if consecutive_failures > 0:
                print(f"SESSION_EVENT:history_read_failed:fetch_history:{plan_name}:invalid_snapshot", flush=True)
            return False
        except Exception as exc:
            logger.warning("event=history_snapshot_read_failed error=%s", type(exc).__name__)
            snapshot = None
        if snapshot is None:
            consecutive_failures += 1
            if consecutive_failures >= 3:
                print(f"SESSION_EVENT:history_read_failed:fetch_history:{plan_name}:invalid_snapshot", flush=True)
                return False
            time.sleep(0.5)
            continue
        consecutive_failures = 0
        _emit_history_loaded(plan_name, snapshot)
        time.sleep(interval)


def get_chrome_executable() -> Optional[str]:
    """查找本机安装的 Google Chrome 官方浏览器可执行文件绝对路径。"""
    candidates = []
    if sys.platform == "win32":
        candidates.extend([
            os.path.expandvars(r"%ProgramFiles%\Google\Chrome\Application\chrome.exe"),
            os.path.expandvars(r"%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"),
            os.path.expandvars(r"%LocalAppData%\Google\Chrome\Application\chrome.exe"),
        ])
    else:
        candidates.extend([
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            os.path.expanduser("~/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        ])
    for path in candidates:
        if os.path.isfile(path) and (sys.platform == "win32" or os.access(path, os.X_OK)):
            return path
    return None


def _get_fallback_browser_executables() -> List[str]:
    """查找软件自带 ms-playwright 任意版本 Chromium 以及系统自带 Edge 作为兜底浏览器。"""
    found: List[str] = []
    seen = set()

    def _add(p: str) -> None:
        if p and os.path.isfile(p) and (sys.platform == "win32" or os.access(p, os.X_OK)):
            key = os.path.normcase(os.path.abspath(p))
            if key not in seen:
                seen.add(key)
                found.append(p)

    # 1. 软件目录或环境变量 ms-playwright 中的任意版本 chromium-*
    pw_dirs = []
    env_pw = os.environ.get("PLAYWRIGHT_BROWSERS_PATH", "").strip()
    if env_pw:
        pw_dirs.append(env_pw)
    app_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    pw_dirs.append(os.path.join(app_root, "ms-playwright"))
    for pw_dir in pw_dirs:
        if not os.path.isdir(pw_dir):
            continue
        try:
            subdirs = sorted(
                (d for d in os.listdir(pw_dir) if d.lower().startswith("chromium-")),
                reverse=True,
            )
            for sub in subdirs:
                for rel in ("chrome-win64/chrome.exe", "chrome-win/chrome.exe"):
                    _add(os.path.join(pw_dir, sub, *rel.split("/")))
        except OSError:
            pass

    # 2. Windows 10/11 系统自带 Microsoft Edge 兜底
    if sys.platform == "win32":
        for edge in (
            os.path.expandvars(r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"),
            os.path.expandvars(r"%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"),
            os.path.expandvars(r"%LocalAppData%\Microsoft\Edge\Application\msedge.exe"),
        ):
            _add(edge)
    return found


get_ego_browser_executable = get_chrome_executable


def _disk_cache_args():
    """固定网页缓存目录：CSS/JS 第二次起直接复用，开窗快 1～2 秒。"""
    try:
        cache_dir = os.path.join(os.getcwd(), "logs", "chrome-cache")
        os.makedirs(cache_dir, mode=0o700, exist_ok=True)
    except Exception:
        return []
    return ["--disk-cache-dir=" + cache_dir, "--disk-cache-size=268435456"]


CHROME_LAUNCH_ARGS = [
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-fre",
    "--disable-search-engine-choice-screen",
    "--disable-features=OriginAgentCluster",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-domain-reliability",
    "--disable-client-side-phishing-detection",
    "--no-pings",
    "--disable-gpu",
    "--new-window",
    "--window-position=0,0",
    "--window-size=1060,800",
    # 让本程序可以连上呢个已打开嘅网页窗口，读取「等待吃单」等前端渲染数据。
    "--remote-debugging-port=9333",
]
EGO_LAUNCH_ARGS = CHROME_LAUNCH_ARGS


def _warmup_ocr_engine() -> None:
    """在后台子线程中异步预热 EasyOCR 英文模型，消除填表时的首次加载停顿。"""
    def _preload():
        try:
            from .ocr_reader import get_en_reader
            get_en_reader()
            logger.info("event=ocr_engine_preloaded_ready")
        except Exception:
            pass

    t = threading.Thread(target=_preload, daemon=True)
    t.start()


def _ensure_chinese_url(url: str) -> str:
    """为目标网址注入中文语言参数（lang=CH），确保服务器端渲染即为中文。"""
    if not url:
        return url
    if "lang=" in url:
        return re.sub(r"lang=[^&#]+", "lang=CH", url)
    sep = "&" if "?" in url else "?"
    return f"{url}{sep}lang=CH"


def _launch_native_chrome(url: str) -> bool:
    """以原生独立窗口方式启动 Google Chrome 打开目标网址。
    
    100% 极速秒开、不依赖 CDP 调试管道，退出时秒关秒退无残留。
    """
    if sys.platform != "darwin" and sys.platform != "win32":
        return False
    try:
        logger.info("event=native_chrome_fallback url=%s", safe_url(url))
        if sys.platform == "darwin":
            subprocess.Popen(
                [
                    "open", "-a", "Google Chrome", "--args",
                    "--no-first-run",
                    "--no-default-browser-check",
                    "--disable-fre",
                    "--disable-search-engine-choice-screen",
                    "--new-window",
                    "--window-position=0,0",
                    "--window-size=1060,800",
                    url,
                ],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                close_fds=True,
            )
            return True
        elif sys.platform == "win32":
            chrome_path = get_chrome_executable() or "chrome.exe"
            subprocess.Popen(
                [
                    chrome_path,
                    "--no-first-run",
                    "--no-default-browser-check",
                    "--disable-fre",
                    "--disable-search-engine-choice-screen",
                    "--new-window",
                    "--window-position=0,0",
                    "--window-size=1060,800",
                    url,
                ],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                close_fds=True,
            )
            return True
    except Exception as err:
        logger.error("event=native_chrome_launch_failed error=%s", type(err).__name__)
        return False
    return False


_launch_native_ego_lite = _launch_native_chrome


def _wait_until_browser_closed(
    browser: Optional[Browser],
    context: Optional[BrowserContext],
    page: Optional[Page] = None,
    watch_session_path: str = "",
    recover_url: str = "",
) -> None:
    """智能生命周期阻塞等待：实时监听用户关闭窗口、关闭所有标签或退出应用。
    
    一旦用户在屏幕上关闭浏览器，立即跳出等待循环，绝不在后台死锁或产生僵尸进程。
    """
    if browser is None:
        if page is not None:
            try:
                while not page.is_closed():
                    try:
                        page.wait_for_timeout(300)
                    except Exception:
                        break
            except Exception:
                pass
        return

    is_running = True

    def _mark_closed(*args) -> None:
        nonlocal is_running
        is_running = False

    try:
        browser.on("disconnected", _mark_closed)
    except Exception:
        pass
    if context is not None:
        try:
            context.on("close", _mark_closed)
        except Exception:
            pass

    def _extract_jsid(ck_list) -> str:
        if not isinstance(ck_list, list):
            return ""
        for item in ck_list:
            if isinstance(item, dict) and str(item.get("name") or "").upper() == "JSESSIONID" and item.get("value"):
                return str(item.get("value"))
        return ""

    def _normalize_cookies_for_site(ck_list):
        if not isinstance(ck_list, list):
            return []
        out = []
        for item in ck_list:
            if not isinstance(item, dict) or not item.get("name"):
                continue
            ck = dict(item)
            dom = str(ck.get("domain") or "").strip().lower()
            bare = dom.lstrip(".")
            if bare in ("ctbwp.com", "www.ctbwp.com"):
                ck["domain"] = ".ctbwp.com"
            elif bare in ("ctb988.com", "www.ctb988.com"):
                ck["domain"] = ".ctb988.com"
            elif bare in ("ctb288.net", "www.ctb288.net"):
                ck["domain"] = ".ctb288.net"
            out.append(ck)
        return out

    def _active_member_pages():
        pages_list = []
        if context is not None:
            try:
                for p in list(context.pages):
                    if p is not None and not p.is_closed():
                        pages_list.append(p)
            except Exception:
                pass
        if not pages_list and page is not None:
            try:
                if not page.is_closed():
                    pages_list.append(page)
            except Exception:
                pass
        return pages_list

    def _check_page_hit_login(target_page) -> bool:
        if target_page is None or target_page.is_closed():
            return False
        try:
            pu = (target_page.url or "").lower()
            if any(bad in pu for bad in ("login.jsp", "_login.jsp", "/logout", "validate_pin", "accessdenied")):
                return True
        except Exception:
            pass
        for candidate in list(target_page.frames):
            try:
                cu = (candidate.url or "").lower()
                if any(bad in cu for bad in ("login.jsp", "_login.jsp", "/logout", "validate_pin", "accessdenied")):
                    return True
                if candidate.evaluate("() => !!document.querySelector('#uid2,#pass2,input[name=\"uid2\"],input[name=\"pass2\"]')") is True:
                    return True
            except Exception:
                continue
        return False

    last_session_mtime = 0.0
    if watch_session_path and os.path.isfile(watch_session_path):
        try:
            last_session_mtime = os.path.getmtime(watch_session_path)
        except OSError:
            pass
    last_watch_check = time.monotonic()
    last_login_guard_check = time.monotonic()
    last_login_recover_at = 0.0
    last_reverse_sync_check = time.monotonic()
    last_window_pnl_at = 0.0
    last_emitted_pnl = ""
    last_emitted_pnl_at = 0.0
    last_business_url = recover_url
    dead_jsid_at_logout = ""

    while is_running:
        try:
            if not browser.is_connected():
                logger.info("event=browser_disconnected_detected")
                break

            now_mono = time.monotonic()
            cur_pages = _active_member_pages()
            cur_page = cur_pages[0] if cur_pages else page

            # 1) 后台 -> 窗口热同步：后台续好或轮换 Cookie 后实时注入会员窗口（JSESSIONID 变更或处于登录页时先清空旧失效 Cookie 再注入）
            if watch_session_path and context is not None and (now_mono - last_watch_check) >= 1.0:
                last_watch_check = now_mono
                try:
                    if os.path.isfile(watch_session_path):
                        cur_mtime = os.path.getmtime(watch_session_path)
                        if cur_mtime > last_session_mtime:
                            last_session_mtime = cur_mtime
                            stored = json.loads(Path(watch_session_path).read_text(encoding="utf-8"))
                            cookies = _normalize_cookies_for_site(stored.get("cookies") if isinstance(stored, dict) else None)
                            if cookies:
                                login_pages = [p for p in cur_pages if recover_url and _check_page_hit_login(p)]
                                hit_login = bool(login_pages)
                                file_jsid = _extract_jsid(cookies)
                                live_jsid = _extract_jsid(context.cookies())
                                if hit_login or (file_jsid and file_jsid != live_jsid):
                                    try:
                                        context.clear_cookies()
                                    except Exception:
                                        pass
                                context.add_cookies(cookies)
                                if file_jsid and file_jsid != dead_jsid_at_logout:
                                    dead_jsid_at_logout = ""
                                logger.info("event=member_window_cookies_synced cleared=%s", bool(hit_login or (file_jsid and file_jsid != live_jsid)))
                                if hit_login and recover_url:
                                    last_login_recover_at = now_mono
                                    dest_url = last_business_url or recover_url
                                    for lp in login_pages:
                                        if not lp.is_closed():
                                            lp.goto(dest_url, wait_until="domcontentloaded", timeout=15000)
                                    logger.info("event=member_window_recovered_from_login")
                except Exception:
                    pass

            # 2) 独立登录页巡检兜底：覆盖全部打开标签页；一旦落入登录页通知后台重登（25 秒防抖，绝不 8 秒循环狂发把刚登好的号顶死）
            if recover_url and context is not None and cur_pages and (now_mono - last_login_guard_check) >= 3.0:
                last_login_guard_check = now_mono
                try:
                    login_pages = [p for p in cur_pages if _check_page_hit_login(p)]
                    if login_pages and (now_mono - last_login_recover_at) >= 25.0:
                        last_login_recover_at = now_mono
                        if not dead_jsid_at_logout:
                            try:
                                dead_jsid_at_logout = _extract_jsid(context.cookies())
                            except Exception:
                                pass
                        print(f"SESSION_EVENT:member_window_logged_out:watch:{safe_url(login_pages[0].url)}", flush=True)
                        if watch_session_path and os.path.isfile(watch_session_path):
                            stored = json.loads(Path(watch_session_path).read_text(encoding="utf-8"))
                            cookies = _normalize_cookies_for_site(stored.get("cookies") if isinstance(stored, dict) else None)
                            file_jsid = _extract_jsid(cookies)
                            if cookies and (not dead_jsid_at_logout or (file_jsid and file_jsid != dead_jsid_at_logout)):
                                try:
                                    context.clear_cookies()
                                except Exception:
                                    pass
                                context.add_cookies(cookies)
                                dead_jsid_at_logout = ""
                                dest_url = last_business_url or recover_url
                                for lp in login_pages:
                                    if not lp.is_closed():
                                        lp.goto(dest_url, wait_until="domcontentloaded", timeout=15000)
                except Exception:
                    pass

            # 3) 窗口内每 6 秒纯只读读取页面上已显示的实时盈亏（零额外网络请求、不刷新页面），并记住用户当前看的赛事页面地址
            if recover_url and cur_page is not None and not cur_page.is_closed() and (now_mono - last_window_pnl_at) >= 6.0:
                last_window_pnl_at = now_mono
                try:
                    if not _check_page_hit_login(cur_page):
                        cur_u = (cur_page.url or "").strip()
                        if cur_u.startswith(("http://", "https://")) and any(k in cur_u.lower() for k in ("playerhk.jsp", "q.jsp", "select.jsp")):
                            last_business_url = cur_u
                        pnl_val = None
                        for fr in [cur_page] + list(cur_page.frames):
                            try:
                                pnl_val = fr.evaluate("""() => {
                                    const parseAmt = (raw) => {
                                        if (!raw) return null;
                                        const cleaned = String(raw).replace(/HK\\$|HKD|[\\s,$¥€£]/gi, '').replace(/（/g, '(').replace(/）/g, ')');
                                        const m = cleaned.match(/^([+-]?\\(?\\d+(?:\\.\\d{1,2})?\\)?)$/);
                                        if (!m) return null;
                                        const s = m[1];
                                        const neg = s.includes('-') || (s.startsWith('(') && s.endsWith(')'));
                                        const num = Number(s.replace(/[()+-]/g, ''));
                                        if (!Number.isFinite(num)) return null;
                                        return (neg ? -num : num).toFixed(2);
                                    };
                                    const el = document.getElementById('AC_PL');
                                    if (el) {
                                        const v = parseAmt(el.innerText || el.textContent || '');
                                        if (v !== null) return v;
                                    }
                                    return null;
                                }""")
                                if isinstance(pnl_val, str) and pnl_val:
                                    break
                            except Exception:
                                continue
                        if isinstance(pnl_val, str) and pnl_val and (pnl_val != last_emitted_pnl or (now_mono - last_emitted_pnl_at) >= 10.0):
                            last_emitted_pnl = pnl_val
                            last_emitted_pnl_at = now_mono
                            print(f"SESSION_EVENT:member_window_pnl:{pnl_val}", flush=True)
                except Exception:
                    pass

            # Cookie 只走单向「后台重登写入 -> 注入窗口」，不再由窗口每 15 秒反向写回文件，彻底杜绝旧 Cookie 覆盖后台新登录态。

            # 驱动 Playwright 底层管道通信与事件派发，并检测页面存活
            if context is not None:
                active_pages = []
                for p in list(context.pages):
                    try:
                        if not p.is_closed():
                            active_pages.append(p)
                    except Exception:
                        pass
                if len(active_pages) == 0:
                    logger.info("event=all_pages_closed_detected")
                    break

                # 对第一个活跃页面执行 1000ms 等待，降低云服务器巡检 CPU 占用
                try:
                    active_pages[0].wait_for_timeout(1000)
                except Exception:
                    # 页面关闭或 target closed 时立即进入下一轮检测
                    pass
            elif page is not None:
                if page.is_closed():
                    logger.info("event=page_closed_detected")
                    break
                try:
                    page.wait_for_timeout(1000)
                except Exception:
                    break
            else:
                time.sleep(1.0)
        except Exception:
            break


def _cleanly_terminate_browser(
    browser: Optional[Browser],
    context: Optional[BrowserContext],
    playwright: Optional[Playwright],
) -> None:
    """彻底安全退出看盘浏览器实例与 Playwright 驱动，在 macOS 下若无其他窗口则彻底退出 Chrome 应用（消除 Dock 驻留与小黑点），绝不影响后台已保存会话与自动跟单。"""
    if context is not None:
        try:
            context.close()
        except Exception:
            pass
    if browser is not None:
        try:
            if browser.is_connected():
                browser.close()
        except Exception:
            pass
    if playwright is not None:
        try:
            playwright.stop()
        except Exception:
            pass

    # macOS 彻底退出机制：如果使用系统 Google Chrome 且当前已无其他打开的可见窗口，命令 Chrome 彻底退出（消除 Dock 驻留小黑点）
    if sys.platform == "darwin":
        try:
            subprocess.run(
                [
                    "osascript",
                    "-e",
                    'tell application "Google Chrome" to if (count of windows) = 0 then quit',
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=1.5,
            )
        except Exception:
            pass
        try:
            subprocess.run(
                [
                    "osascript",
                    "-e",
                    'tell application "ego-browser" to if (count of windows) = 0 then quit',
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=1.0,
            )
        except Exception:
            pass

    logger.info("event=browser_cleanly_terminated_no_follow_impact")


_SIMPLIFIED_CHINESE_SCRIPT = """() => {
    let switched = false;

    // 0. 全局预置官方跳转基础 URL 变量（urlX/urlY/urlZ），防止网站脚本未初始化时出现 undefined/playerhk.jsp 404
    try {
        const origin = window.location.protocol + "//" + window.location.host;
        if (typeof window.urlX === 'undefined' || !window.urlX) window.urlX = origin;
        if (typeof window.urlY === 'undefined' || !window.urlY) window.urlY = origin;
        if (typeof window.urlZ === 'undefined' || !window.urlZ) window.urlZ = origin;
    } catch (e) {}

    // 0.1 写入中文 Cookie 兜底 (CH / zh_CN / sc)
    try {
        document.cookie = "lang=CH; path=/";
        document.cookie = "language=CH; path=/";
        document.cookie = "lang=zh_CN; path=/";
        document.cookie = "language=zh_CN; path=/";
        document.cookie = "locale=zh_CN; path=/";
    } catch (e) {}

    const isPlayerhk = window.location.pathname.includes("playerhk.jsp") || window.location.href.includes("playerhk.jsp");
    if (isPlayerhk) {
        // 会员下线与看盘界面 playerhk.jsp 原生自带官方中文（URL 携带 lang=CH），
        // 严禁在此页面执行任何外部 DOM 翻译、变量替换或模拟点击，防止破坏 TrimPath 模板与下注事件绑定导致页面卡死
        return true;
    }

    // 1. 查找语言下拉选择框 select（全面兼容简体与繁体）
    try {
        const selects = Array.from(document.querySelectorAll('select'));
        for (const sel of selects) {
            for (let i = 0; i < sel.options.length; i++) {
                const opt = sel.options[i];
                const text = (opt.text || opt.innerText || '').trim();
                const val = (opt.value || '').trim().toLowerCase();
                if (
                    /^(简体中文|簡體中文|简体|簡體|简|簡|中文|zh[-_]?cn|sc|simplified|ch)$/i.test(text)
                    || /^(zh[-_]?cn|sc|simplified|ch)$/i.test(val)
                    || text.includes("簡體")
                    || text.includes("简体")
                ) {
                    if (sel.selectedIndex !== i) {
                        sel.selectedIndex = i;
                        sel.dispatchEvent(new Event('change', { bubbles: true }));
                        switched = true;
                    }
                }
            }
        }
    } catch (e) {}

    // 2. 查找包含 lang=CH 或 setLanguage('CH') 的链接或元素
    if (!switched) {
        try {
            const links = Array.from(document.querySelectorAll('a, button, span, font, td, div'));
            for (const el of links) {
                const href = (el.getAttribute('href') || '');
                const onclick = (el.getAttribute('onclick') || '');
                if (/lang=CH/i.test(href) || /lang=CH/i.test(onclick) || /Language\\s*\\(\\s*['"](CH|zh|cn)['"]\\s*\\)/i.test(onclick) || /Language\\s*\\(\\s*['"](CH|zh|cn)['"]\\s*\\)/i.test(href)) {
                    // 安全防护：若在看盘页且包含跳转重定向指令，绝不点击，防止触发未初始化的 urlX 导致 404
                    if (isPlayerhk && (/replace/i.test(onclick) || /href/i.test(onclick) || /urlX/i.test(onclick))) {
                        continue;
                    }
                    if (typeof el.click === 'function') {
                        el.click();
                        switched = true;
                        break;
                    }
                }
            }
        } catch (e) {}
    }

    // 3. 查找写明“简体中文”或“简体”的可点击标签（全面兼容繁体字“簡體中文”）
    if (!switched) {
        try {
            const clickables = Array.from(document.querySelectorAll('a, button, span, font, td, div'));
            for (const el of clickables) {
                if (el.children.length > 2) continue;
                const text = (el.innerText || el.textContent || '').trim();
                const title = (el.getAttribute('title') || '').trim();
                const alt = (el.getAttribute('alt') || '').trim();
                if (
                    /^(简体中文|簡體中文|简体|簡體|Simplified|zh[-_]?CN)$/i.test(text)
                    || /^(简体中文|簡體中文|简体|簡體)$/i.test(title)
                    || /^(简体中文|簡體中文|简体|簡體)$/i.test(alt)
                    || text === '簡體' || text === '简体' || text === '簡' || text === '简'
                ) {
                    if (typeof el.click === 'function') {
                        el.click();
                        switched = true;
                        break;
                    }
                }
            }
        } catch (e) {}
    }

    // 4. 常见三语或双语切换：“中文”或“简”
    if (!switched) {
        try {
            const chineseElements = Array.from(document.querySelectorAll('a, button, span')).filter(el => {
                const t = (el.innerText || el.textContent || '').trim();
                return (t === '中文' || t === '中' || t === '简' || t === '簡') && (el.tagName.toLowerCase() === 'a' || typeof el.onclick === 'function');
            });
            if (chineseElements.length >= 2) {
                chineseElements[1].click();
                switched = true;
            } else if (chineseElements.length === 1) {
                chineseElements[0].click();
                switched = true;
            }
        } catch (e) {}
    }

    // 5. 调用全局语言切换函数
    if (!switched) {
        const funcs = ['setLang', 'set_lang', 'changeLang', 'change_lang', 'changeLanguage', 'chgLang', 'selectLang', 'switchLang', 'setLanguage', 'chgLanguage'];
        for (const fn of funcs) {
            if (typeof window[fn] === 'function') {
                try { window[fn]('CH'); switched = true; break; } catch (e) {}
                try { window[fn]('zh_CN'); switched = true; break; } catch (e) {}
                try { window[fn]('sc'); switched = true; break; } catch (e) {}
            }
        }
    }

    // 6. 专业主界面与交易记录实时动态汉化引擎 (DOM-Level Live Translation via MutationObserver)
    try {
        const isHistoryOrSubacc = /history|txn|report|player|statement|subacc|downline|member|main/i.test(window.location.href) ||
                                  Boolean(document.getElementById("trans_history") || document.getElementById("Unsettled") || document.getElementById("alltxn_listbox") || document.querySelector("table"));
        if (!switched || isHistoryOrSubacc) {
            const TERM_MAP = [
                [/Transaction\\s+History/gi, "交易记录"],
                [/Today'?s\\s+Transaction\\s+List/gi, "今日交易列表"],
                [/Settled\\s+Transactions/gi, "已结算交易"],
                [/Unsettled\\s+Transactions/gi, "未结算交易"],
                [/\\bunsettled\\b/gi, "未结算"],
                [/\\bsettled\\b/gi, "已结算"],
                [/Expand\\s+All/gi, "展开全部"],
                [/Hide\\s+All/gi, "折叠全部"],
                [/\\bPrint\\b/gi, "打印"],
                [/exchange\\s+version/gi, "旧版交易"],
                [/Refresh/gi, "刷新"],
                [/Close/gi, "关闭"],
                [/Search/gi, "查询"],
                [/Submit/gi, "提交"],
                [/Reset/gi, "重置"],
                [/WIN\\s*\\/\\s*PLC/gi, "独赢 / 位置"],
                [/\\bWIN\\b/gi, "独赢"],
                [/\\bPLC\\b/gi, "位置"],
                [/\\bPLA\\b/gi, "位置"],
                [/\\bForecast\\b/gi, "连赢"],
                [/\\bQuinella\\b/gi, "位置Q"],
                [/Tierce/gi, "三重彩"],
                [/Trio/gi, "单T"],
                [/First\\s+Four/gi, "四连环"],
                [/Quartet/gi, "四重彩"],
                [/Double/gi, "孖宝"],
                [/Treble/gi, "三宝"],
                [/\\bRace\\b/gi, "场次"],
                [/\\bLocation\\b/gi, "赛事地点"],
                [/\\bAmount\\b/gi, "金额"],
                [/\\bOdds\\b/gi, "赔率"],
                [/\\bStatus\\b/gi, "状态"],
                [/\\bTime\\b/gi, "时间"],
                [/\\bDate\\b/gi, "日期"],
                [/Bet\\s*ID/gi, "注单号"],
                [/Ref\\s*(?:No|Number)/gi, "参考编号"],
                [/Ticket/gi, "注单"],
                [/Selection/gi, "投注选项"],
                [/Runner/gi, "马匹/选手"],
                [/\\bTotal\\b/gi, "合计"],
                [/Sub\\s*Total/gi, "小计"],
                [/Stake/gi, "本金"],
                [/Payout/gi, "派彩"],
                [/Win\\s*\\/\\s*Loss/gi, "输赢"],
                [/Profit\\s*\\/\\s*Loss/gi, "盈亏"],
                [/Balance/gi, "余额"],
                [/No\\s+Record(?:s)?/gi, "暂无记录"],
                [/No\\s+Transaction(?:s)?/gi, "暂无交易"],
                [/Loading(?:\\.{3})?/gi, "加载中..."],
                [/交易紀錄/g, "交易记录"],
                [/今日交易列表/g, "今日交易列表"],
                [/未結算/g, "未结算"],
                [/已結算/g, "已结算"],
                [/獨贏/g, "独赢"],
                [/連贏/g, "连赢"],
                [/展開全部/g, "展开全部"],
                [/隱藏全部/g, "折叠全部"],
                [/場次/g, "场次"],
                [/賽事地點/g, "赛事地点"],
                [/金額/g, "金额"],
                [/賠率/g, "赔率"],
                [/狀態/g, "状态"],
                [/時間/g, "时间"],
                [/注單/g, "注单"],
                [/合計/g, "合计"],
                [/暫無記錄/g, "暂无记录"],
                // 子账号主界面与管理大厅专业繁转简词典
                [/下線資料/g, "下线数据"],
                [/會員列表/g, "会员列表"],
                [/即時注單/g, "即时注单"],
                [/輸贏報表/g, "输赢报表"],
                [/會員管理/g, "会员管理"],
                [/帳號/g, "账号"],
                [/密碼/g, "密码"],
                [/信用額度/g, "信用额度"],
                [/額度/g, "额度"],
                [/餘額/g, "余额"],
                [/成數/g, "成数"],
                [/佣金/g, "佣金"],
                [/登出/g, "退出"],
                [/重設/g, "重置"],
                [/搜尋/g, "搜索"],
                [/查詢/g, "查询"],
                [/功能表/g, "功能菜单"],
                [/確定/g, "确定"],
                [/取消/g, "取消"],
                [/子帳號/g, "子账号"],
                [/總代理/g, "总代理"],
                [/代理/g, "代理"],
                [/會員/g, "会员"],
                [/管理/g, "管理"],
                [/修改/g, "修改"],
                [/新增/g, "新增"],
                [/啟用/g, "启用"],
                [/停用/g, "停用"],
                [/凍結/g, "冻结"]
            ];

            function translateText(text) {
                if (!text || typeof text !== 'string') return text;
                let res = text;
                for (const [re, replacement] of TERM_MAP) {
                    res = res.replace(re, replacement);
                }
                return res;
            }

            function walkAndTranslate(rootNode) {
                if (!rootNode) return;
                if (document.title && /transaction\\s+history/i.test(document.title)) {
                    document.title = "交易记录";
                }

                const walker = document.createTreeWalker(
                    rootNode,
                    NodeFilter.SHOW_TEXT,
                    {
                        acceptNode: function(node) {
                            if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
                            const parent = node.parentElement;
                            if (!parent) return NodeFilter.FILTER_ACCEPT;
                            const tag = parent.tagName.toLowerCase();
                            if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'textarea') {
                                return NodeFilter.FILTER_REJECT;
                            }
                            return NodeFilter.FILTER_ACCEPT;
                        }
                    },
                    false
                );

                let node;
                while ((node = walker.nextNode())) {
                    const original = node.nodeValue;
                    const translated = translateText(original);
                    if (translated !== original) {
                        node.nodeValue = translated;
                    }
                }
            }

            if (document.body) {
                walkAndTranslate(document.body);
            }

            if (!window.__history_observer_installed) {
                window.__history_observer_installed = true;
                const observer = new MutationObserver((mutations) => {
                    for (const m of mutations) {
                        if (m.type === 'childList') {
                            for (const added of m.addedNodes) {
                                if (added.nodeType === Node.ELEMENT_NODE) {
                                    walkAndTranslate(added);
                                } else if (added.nodeType === Node.TEXT_NODE) {
                                    const orig = added.nodeValue;
                                    const trans = translateText(orig);
                                    if (trans !== orig) added.nodeValue = trans;
                                }
                            }
                        } else if (m.type === 'characterData') {
                            const orig = m.target.nodeValue;
                            const trans = translateText(orig);
                            if (trans !== orig) m.target.nodeValue = trans;
                        }
                    }
                });

                observer.observe(document.documentElement || document, {
                    childList: true,
                    subtree: true,
                    characterData: true
                });
            }
            if (isHistoryOrSubacc) switched = true;
        }
    } catch (e) {}

    return switched;
}"""


_HISTORY_CHINESE_TRANSLATOR_SCRIPT = _SIMPLIFIED_CHINESE_SCRIPT


def _ensure_simplified_chinese(context: Optional[BrowserContext], timeout_seconds: float = 2.0) -> bool:
    """在当前浏览会话的所有页面和 Frame 中，智能检测并切换为简体中文显示，且对交易记录实施汉化。"""
    if context is None:
        return False
    switched_any = False
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        for page in list(context.pages):
            for frame in list(page.frames):
                try:
                    res = frame.evaluate(_SIMPLIFIED_CHINESE_SCRIPT)
                    if res:
                        switched_any = True
                        logger.info("event=simplified_chinese_switched page=%s", safe_url(page.url))
                except Exception:
                    continue
        if switched_any:
            time.sleep(0.3)
            break
        time.sleep(0.3)
    return switched_any


def open_chrome_session(
    *,
    mode: str,
    base_url: str,
    username: str = "",
    password: str = "",
    pin: str = "0000",
    target_member_code: str = "",
    target_member_name: str = "",
    plan_name: str = "方案",
    keep_open: bool = True,
    headless: bool = False,
    storage_state_path: str = "",
    load_storage_state: bool = False,
    max_retries: int = 2,
    window_position: str = "",
    race_type: str = "",
    race_date: str = "",
    visible_first: bool = False,
    downline: bool = False,
) -> bool:
    """用快速协议登录，按需在独立窗口打开已登录的页面。"""
    url = normalize_login_url(base_url)

    logger.info("event=browser_launch_start mode=%s target_url=%s headless=%s", mode, safe_url(url), headless)

    # Opening the read-only viewer is independent from background authentication.
    if visible_first and mode in ("member", "subhistory") and not headless:
        target = url.rstrip("/") + ("/playerhk.jsp" if mode == "member" else ("/member/member_tree.jsp" if downline else "/subacc.jsp"))
        if mode == "member" and race_type and race_date:
            target += "?" + urlencode({"race_type": race_type, "race_date": race_date, "lang": "CH"})
        elif mode == "subhistory" and target_member_code:
            # 子账号交易记录页必须带 lang=CH，否则网站返回英文版（日期/表头变英文）。
            target = url.rstrip("/") + "/history.jsp?" + urlencode({"uid": target_member_code, "lang": "CH"})
        if mode == "member" and race_type == "3H" and not race_date and load_storage_state and storage_state_path:
            # 直接秒进中文会员主页，不再开窗前同步发请求干等最多 4 秒捞日期链接
            target = url.rstrip("/") + "/playerhk.jsp?lang=CH"
        # 兜底：所有可见窗口地址统一补 lang=CH，确保打开的是中文版页面。
        try:
            target = _ensure_chinese_url(target)
        except Exception:
            pass
        # 网站的语言是"会话级"的：必须先访问 subacc.jsp?lang=CH 把该会话切到中文，
        # 否则 history.jsp 固定返回英文版（Transaction History）。
        if load_storage_state and storage_state_path and mode == "subhistory":
            try:
                warm = FastProtocolSession(timeout=6.0)
                if warm.load_from_storage_state(storage_state_path, base_url=url):
                    warm.get(url.rstrip("/") + "/subacc.jsp?lang=CH")
                    warm.export_to_storage_state(storage_state_path, base_url=url)
            except Exception:
                pass
        return _open_single_foreground_window(
            target_url=target, storage_state_path=storage_state_path if load_storage_state else "",
            plan_name=plan_name, mode=mode, keep_open=keep_open,
            window_position=window_position, manual_login=True,
        )

    # 极速秒登铁律：子帐交易记录直达子帐号主界面并转成中文 (mode == "subhistory" and not headless)
    if mode == "subhistory" and not headless:
        logger.info("event=subhistory_direct_main_interface_start")
        subacc_target_url = _ensure_chinese_url(url.rstrip("/") + "/subacc.jsp")

        # 1. 优先复用已有有效会话状态，直接秒开直达
        if load_storage_state and storage_state_path and os.path.isfile(storage_state_path):
            if target_member_code:
                try:
                    cached_s = FastProtocolSession(timeout=5.0)
                    if cached_s.load_from_storage_state(storage_state_path, base_url=url):
                        resolved = extract_member_history_url_via_protocol(
                            cached_s, base_url=url, target_code=target_member_code, target_name=target_member_name
                        )
                        if resolved:
                            subacc_target_url = _ensure_chinese_url(resolved)
                except Exception:
                    pass
            opened = _open_single_foreground_window(
                target_url=subacc_target_url,
                storage_state_path=storage_state_path,
                plan_name=plan_name,
                mode="subhistory",
                target_member_code=target_member_code,
                target_member_name=target_member_name,
                keep_open=keep_open,
                window_position=window_position,
            )
            if opened:
                return True

        # 2. 若无有效会话或已过期，后台极速发包登录获取最新会话（0.3s），然后秒开窗口
        if username and password:
            try:
                proto_res = _protocol_login_with_retry(
                    base_url=url,
                    username=username,
                    password=password,
                    pin=pin,
                    timeout=18.0,
                    max_captcha_retries=5,
                    account_type="subaccount",
                )
                if proto_res.success and proto_res.session:
                    if not storage_state_path:
                        sessions_dir = os.path.join(os.getcwd(), "logs", "sessions")
                        try:
                            os.makedirs(sessions_dir, mode=0o700, exist_ok=True)
                            os.chmod(sessions_dir, 0o700)
                            storage_state_path = os.path.join(sessions_dir, f"sub_{username.strip()}.json")
                        except Exception:
                            pass
                    if not storage_state_path or not proto_res.session.export_to_storage_state(storage_state_path, base_url=url):
                        return _stop_fast_login(mode, plan_name, "session_save_failed")
                    if target_member_code:
                        try:
                            resolved = extract_member_history_url_via_protocol(
                                proto_res.session, base_url=url, target_code=target_member_code, target_name=target_member_name
                            )
                            if resolved:
                                subacc_target_url = _ensure_chinese_url(resolved)
                        except Exception:
                            pass
                    opened = _open_single_foreground_window(
                        target_url=subacc_target_url,
                        storage_state_path=storage_state_path,
                        plan_name=plan_name,
                        mode="subhistory",
                        target_member_code=target_member_code,
                        target_member_name=target_member_name,
                        keep_open=keep_open,
                        window_position=window_position,
                    )
                    return True if opened else _stop_fast_login(mode, plan_name, "page_unavailable")
                return _stop_fast_login(mode, plan_name, _login_failure_code(proto_res.error_message) if proto_res.error_message else "protocol_unavailable")
            except Exception as proto_err:
                logger.warning("event=subhistory_fast_protocol_failed error=%s", type(proto_err).__name__)
                return _stop_fast_login(mode, plan_name, "protocol_exception")
        return _stop_fast_login(mode, plan_name, "missing_credentials")

    # 极速秒登快速通道：子账号纯后台验证 (mode == "subhistory" and headless) 优先尝试纯协议，0.3s 极速亮绿
    if mode == "subhistory" and headless and username and password:
        logger.info("event=subhistory_headless_fast_protocol_attempt")
        try:
            proto_res = _protocol_login_with_retry(
                base_url=url,
                username=username,
                password=password,
                pin=pin,
                timeout=15.0,
                account_type="subaccount",
            )
            if proto_res.success and proto_res.session:
                if storage_state_path:
                    if not proto_res.session.export_to_storage_state(storage_state_path, base_url=url):
                        print(f"SESSION_EVENT:login_failed:{mode}:{plan_name}:session_save_failed", flush=True)
                        return False
                logger.info("event=subhistory_headless_fast_protocol_success")
                final_u = proto_res.final_url or (url.rstrip("/") + "/subacc.jsp")
                print(f"SESSION_EVENT:login_success:{mode}:{plan_name}:{safe_url(final_u)}", flush=True)
                return True
            return _stop_fast_login(mode, plan_name, _login_failure_code(proto_res.error_message) if proto_res.error_message else "protocol_unavailable")
        except Exception as proto_err:
            logger.warning("event=subhistory_protocol_failed error=%s", type(proto_err).__name__)
            return _stop_fast_login(mode, plan_name, "protocol_exception")

    # 后台交易采集：优先复用子帐号会话，失效后重新协议登录。
    # 采集循环本身只输出解析后的结构化字段，页面原文不会跨进程离开。
    if mode == "fetch_history":
        if not target_member_code and not target_member_name:
            return _stop_fast_login(mode, plan_name, "missing_target_member")

        active_session: Optional[FastProtocolSession] = None
        if load_storage_state and storage_state_path and os.path.isfile(storage_state_path):
            try:
                cached_session = FastProtocolSession(timeout=15.0)
                if cached_session.load_from_storage_state(storage_state_path, base_url=url):
                    active_session = cached_session
                    logger.info("event=fetch_history_cached_session_ready")
            except Exception as cache_err:
                logger.warning(
                    "event=fetch_history_cached_session_failed error=%s",
                    type(cache_err).__name__,
                )

        while True:
            if active_session is not None:
                print(
                    f"SESSION_EVENT:login_success:{mode}:{plan_name}:cached_session",
                    flush=True,
                )
                if _poll_member_history(
                    active_session,
                    base_url=url,
                    target_member_code=target_member_code,
                    target_member_name=target_member_name,
                    plan_name=plan_name,
                ):
                    return True
                # 会话失效、页面跳回中间页或目标链接失效时，重新登录后继续轮询。
                active_session = None
                logger.info("event=fetch_history_session_refresh_needed")
                time.sleep(3.0)

            if not username or not password:
                return _stop_fast_login(mode, plan_name, "missing_credentials")

            refresh_attempts = 0
            max_refresh_attempts = max(5, max_retries if "max_retries" in locals() else 5)
            proto_res = None

            while refresh_attempts < max_refresh_attempts:
                refresh_attempts += 1
                try:
                    proto_res = protocol_login(
                        base_url=url,
                        username=username,
                        password=password,
                        pin=pin,
                        timeout=15.0,
                        account_type="subaccount",
                    )
                    if proto_res.success and proto_res.session:
                        break

                    fail_code = (
                        _login_failure_code(proto_res.error_message)
                        if proto_res.error_message
                        else "protocol_unavailable"
                    )
                    if fail_code in ("auth_rejected", "pin_rejected"):
                        return _stop_fast_login(mode, plan_name, fail_code)

                    logger.warning(
                        "event=fetch_history_refresh_attempt_failed attempt=%d reason=%s",
                        refresh_attempts,
                        fail_code,
                    )
                except Exception as proto_err:
                    logger.warning(
                        "event=fetch_history_protocol_exception attempt=%d error=%s",
                        refresh_attempts,
                        type(proto_err).__name__,
                    )
                time.sleep(2.0)

            if not proto_res or not proto_res.success or not proto_res.session:
                reason = (
                    _login_failure_code(proto_res.error_message)
                    if proto_res and proto_res.error_message
                    else "protocol_unavailable"
                )
                return _stop_fast_login(mode, plan_name, reason)

            if storage_state_path and not proto_res.session.export_to_storage_state(
                storage_state_path, base_url=url
            ):
                return _stop_fast_login(mode, plan_name, "session_save_failed")

            active_session = proto_res.session
            print(
                f"SESSION_EVENT:login_success:{mode}:{plan_name}:history_polling",
                flush=True,
            )

    # 与跟单帐号一样，先复用仍有效的协议会话；失效时再用当前凭证快速登录。
    if mode == "fetch_members" and load_storage_state and storage_state_path and os.path.isfile(storage_state_path):
        try:
            cached_session = FastProtocolSession(timeout=15.0)
            if cached_session.load_from_storage_state(storage_state_path, base_url=url):
                cached_members = extract_downline_members_via_protocol(cached_session, base_url=url)
                if cached_members:
                    print(f"SESSION_EVENT:members_loaded:subaccount:{json.dumps(cached_members, ensure_ascii=True)}", flush=True)
                    print(f"SESSION_EVENT:login_success:{mode}:{plan_name}:{safe_url(url.rstrip('/') + '/subacc.jsp')}", flush=True)
                    return True
        except Exception as cache_err:
            logger.warning("event=fetch_members_cached_session_failed error=%s", type(cache_err).__name__)

    # 极速秒登快速通道：fetch_members (读取子账号会员) 走子账号专属极速通道。
    if mode == "fetch_members" and username and password:
        logger.info("event=fetch_members_fast_protocol_attempt")
        try:
            proto_res = _protocol_login_with_retry(
                base_url=url,
                username=username,
                password=password,
                pin=pin,
                timeout=15.0,
                account_type="subaccount",
            )
            if proto_res.success and proto_res.session:
                members = extract_downline_members_via_protocol(proto_res.session, base_url=url)
                if storage_state_path:
                    if not proto_res.session.export_to_storage_state(storage_state_path, base_url=url):
                        print(f"SESSION_EVENT:login_failed:{mode}:{plan_name}:session_save_failed", flush=True)
                        return False
                if members and len(members) > 0:
                    logger.info("event=fetch_members_fast_protocol_success count=%d", len(members))
                    print(f"SESSION_EVENT:members_loaded:subaccount:{json.dumps(members, ensure_ascii=True)}", flush=True)
                    print(f"SESSION_EVENT:login_success:{mode}:{plan_name}:{safe_url(proto_res.final_url)}", flush=True)
                    return True
                else:
                    logger.info("event=fetch_members_protocol_found_0_members")
                    return _stop_fast_login(mode, plan_name, "member_list_unavailable")
            return _stop_fast_login(mode, plan_name, _login_failure_code(proto_res.error_message) if proto_res.error_message else "protocol_unavailable")
        except Exception as proto_err:
            logger.warning("event=fetch_members_protocol_failed error=%s", type(proto_err).__name__)
            return _stop_fast_login(mode, plan_name, "protocol_exception")

    # 极速秒登快速通道：跟单账号纯后台验证 (headless) 优先复用有效会话，0.1s 极速亮绿；无会话时纯协议秒登
    if mode == "member" and headless:
        # 1. 优先复用已保存的有效会话
        if load_storage_state and storage_state_path and os.path.isfile(storage_state_path):
            try:
                cached_session = FastProtocolSession(timeout=10.0)
                if cached_session.load_from_storage_state(storage_state_path, base_url=url):
                    chk_status, chk_content, chk_url = cached_session.get(url.rstrip('/') + '/playerhk.jsp')
                    if chk_status == 200 and ("playerhk" in chk_url.lower() or len(chk_content) > 2000):
                        logger.info("event=member_headless_cached_session_success")
                        print(f"SESSION_EVENT:login_success:{mode}:{plan_name}:{safe_url(chk_url)}", flush=True)
                        return True
            except Exception as cache_err:
                logger.warning("event=member_headless_cached_session_failed error=%s", type(cache_err).__name__)

        if not username or not password:
            return _stop_fast_login(mode, plan_name, "missing_credentials")

        logger.info("event=member_headless_fast_protocol_attempt")
        try:
            proto_res = _protocol_login_with_retry(
                base_url=url,
                username=username,
                password=password,
                pin=pin,
                timeout=15.0,
                account_type="member",
            )
            if proto_res.success and proto_res.session:
                if storage_state_path:
                    if not proto_res.session.export_to_storage_state(storage_state_path, base_url=url):
                        print(f"SESSION_EVENT:login_failed:{mode}:{plan_name}:session_save_failed", flush=True)
                        return False
                logger.info("event=member_headless_fast_protocol_success")
                print(f"SESSION_EVENT:login_success:{mode}:{plan_name}:{safe_url(proto_res.final_url)}", flush=True)
                return True
            return _stop_fast_login(mode, plan_name, _login_failure_code(proto_res.error_message) if proto_res.error_message else "protocol_unavailable")
        except Exception as proto_err:
            logger.warning("event=member_protocol_failed error=%s", type(proto_err).__name__)
            return _stop_fast_login(mode, plan_name, "protocol_exception")

    # 极速秒登快速通道：跟单账号前台看盘 (mode == "member" and not headless) 优先协议发包秒登，消除15秒漫长等待
    if mode == "member" and not headless:
        logger.info("event=member_foreground_fast_protocol_attempt")
        if race_type and race_date:
            member_target_url = _ensure_chinese_url(f"{url.rstrip('/')}/playerhk.jsp?race_type={race_type}&race_date={race_date}")
        elif race_type:
            member_target_url = _ensure_chinese_url(f"{url.rstrip('/')}/playerhk.jsp?race_type={race_type}")
        else:
            member_target_url = _ensure_chinese_url(url.rstrip("/") + "/playerhk.jsp")

        # 1. 优先复用已有有效会话状态，直接秒开直达
        if load_storage_state and storage_state_path and os.path.isfile(storage_state_path):
            if race_type == "3H" and not race_date:
                member_target_url = _ensure_chinese_url(url.rstrip("/") + "/playerhk.jsp?lang=CH")
            opened = _open_single_foreground_window(
                target_url=member_target_url,
                storage_state_path=storage_state_path,
                plan_name=plan_name,
                mode="member",
                keep_open=keep_open,
                window_position=window_position,
            )
            if opened:
                return True

        if not username or not password:
            return _stop_fast_login(mode, plan_name, "missing_credentials")

        # 2. 若无有效会话或已过期，后台极速发包登录获取最新会话（0.3s），然后秒开窗口
        try:
            proto_res = _protocol_login_with_retry(
                base_url=url,
                username=username,
                password=password,
                pin=pin,
                timeout=18.0,
                max_captcha_retries=5,
                account_type="member",
            )
            if proto_res.success and proto_res.session:
                if not storage_state_path:
                    sessions_dir = os.path.join(os.getcwd(), "logs", "sessions")
                    try:
                        os.makedirs(sessions_dir, mode=0o700, exist_ok=True)
                        os.chmod(sessions_dir, 0o700)
                        storage_state_path = os.path.join(sessions_dir, f"follow_{username.strip()}.json")
                    except Exception:
                        pass
                if not storage_state_path or not proto_res.session.export_to_storage_state(storage_state_path, base_url=url):
                    return _stop_fast_login(mode, plan_name, "session_save_failed")
                if race_type == "3H" and not race_date:
                    try:
                        resolved_hk = _extract_hk_url_via_protocol(proto_res.session, base_url=url)
                        if resolved_hk:
                            member_target_url = _ensure_chinese_url(resolved_hk)
                    except Exception:
                        pass
                opened = _open_single_foreground_window(
                    target_url=member_target_url,
                    storage_state_path=storage_state_path,
                    plan_name=plan_name,
                    mode="member",
                    keep_open=keep_open,
                    window_position=window_position,
                )
                return True if opened else _stop_fast_login(mode, plan_name, "page_unavailable")
            return _stop_fast_login(mode, plan_name, _login_failure_code(proto_res.error_message) if proto_res.error_message else "protocol_unavailable")
        except Exception as proto_err:
            logger.warning("event=member_foreground_protocol_failed error=%s", type(proto_err).__name__)
            return _stop_fast_login(mode, plan_name, "protocol_exception")

    if mode in ("member", "subhistory", "fetch_members"):
        return _stop_fast_login(mode, plan_name, "missing_credentials")

    playwright: Optional[Playwright] = None
    browser: Optional[Browser] = None
    context: Optional[BrowserContext] = None
    page: Optional[Page] = None

    try:
        playwright = sync_playwright().start()

        # 后台静默隐身模式判定：当 headless 或 fetch_members 时，启动纯软件内置无头后台运行
        is_background = headless or (mode == "fetch_members")
        launch_headless = True if is_background else headless

        launch_args = list(CHROME_LAUNCH_ARGS)
        if is_background:
            launch_args.extend(["--disable-blink-features=AutomationControlled", "--window-position=50,50", "--window-size=1200,800"])

        # 选项 A 铁律：在后台登录与抓取阶段，绝对不触碰系统的 /Applications/Google Chrome.app，彻底杜绝 Dock 栏跳动与外部 Chrome 启动！
        # 仅在人工看盘模式（非后台且有可见窗口需求）时，才寻找并调用本机安装的 Google Chrome。
        chrome_exec = get_chrome_executable() if not is_background else None

        if chrome_exec:
            logger.info("event=chrome_browser_launch_start headless=%s", launch_headless)
            try:
                browser = playwright.chromium.launch(
                    headless=launch_headless,
                    executable_path=chrome_exec,
                    args=launch_args,
                )
            except Exception as err:
                logger.warning("event=chrome_browser_launch_failed error=%s", type(err).__name__)
                browser = None

        if browser is None:
            # 使用软件内置独立 Chromium 引擎，纯后台静默运行
            logger.info("event=internal_bundled_chromium_launch headless=%s is_background=%s", launch_headless, is_background)
            try:
                browser = playwright.chromium.launch(
                    headless=launch_headless,
                    args=launch_args,
                )
            except Exception as e:
                logger.error("event=browser_launch_failed error=%s", type(e).__name__)
                if not is_background and not headless:
                    _launch_native_chrome(url)
                return False

        if is_background and not launch_headless and sys.platform == "darwin":
            try:
                subprocess.run(
                    ["osascript", "-e", 'tell application "System Events" to set visible of process "Google Chrome" to false'],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=1.0,
                )
                subprocess.run(
                    ["osascript", "-e", 'tell application "Electron" to activate'],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=1.0,
                )
            except Exception:
                pass


        if load_storage_state and storage_state_path and os.path.isfile(storage_state_path):
            logger.info("event=loading_saved_storage_state")
            try:
                ctx_kwargs = {"storage_state": storage_state_path}
                if is_background:
                    ctx_kwargs["viewport"] = {"width": 1200, "height": 800}
                    ctx_kwargs["user_agent"] = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
                else:
                    ctx_kwargs["no_viewport"] = True
                context = browser.new_context(**ctx_kwargs)
                try:
                    context.add_init_script("""
                        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
                        Object.defineProperty(document, 'visibilityState', { get: () => 'visible' });
                        Object.defineProperty(document, 'hidden', { get: () => false });
                        window.chrome = { runtime: {} };
                        window.addEventListener('visibilitychange', e => e.stopImmediatePropagation(), true);
                    """)
                except Exception:
                    pass
                page = context.new_page()
                if is_background and not launch_headless and sys.platform == "darwin":
                    try:
                        subprocess.run(
                            ["osascript", "-e", 'tell application "System Events" to set visible of process "Google Chrome" to false'],
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            timeout=1.0,
                        )
                    except Exception:
                        pass
                target_url = url
                if mode == "member" and not target_url.endswith("/playerhk.jsp"):
                    target_url = target_url.rstrip("/") + "/playerhk.jsp"
                elif (mode == "fetch_members" or mode == "subhistory") and not target_url.endswith("/subacc.jsp"):
                    target_url = target_url.rstrip("/") + "/subacc.jsp"
                page.goto(target_url, wait_until="domcontentloaded", timeout=20000)
                logger.info("event=storage_state_loaded_navigated url=%s", safe_url(target_url))

                # 智能判定会话是否有效（轮询检测是否重定向至登录页、PIN、条款或登录输入框）
                session_valid = False
                for _ in range(15):
                    # 检查是否有任何页面或 Frame 跳回登录、PIN 或条款
                    is_login_page = False
                    for p in context.pages:
                        for f in p.frames:
                            fu = (f.url or "").lower()
                            if "login.jsp" in fu or "_login.jsp" in fu or "validate_pin" in fu or "terms.jsp" in fu or "announcement.jsp" in fu or "_incapsula_resource" in fu:
                                is_login_page = True
                                break
                            try:
                                if f.evaluate("() => Boolean(document.querySelector('#uid2') || document.querySelector('#pass2') || document.querySelector('#valid'))"):
                                    is_login_page = True
                                    break
                            except Exception:
                                pass
                        if is_login_page:
                            break
                    if is_login_page:
                        break

                    # 检查当前主页面是否处于后台目标页
                    curr_u = (page.url or "").lower()
                    if "/subacc.jsp" in curr_u or "/playerhk.jsp" in curr_u or "/select.jsp" in curr_u or "/main.jsp" in curr_u or "/member_tree.jsp" in curr_u:
                        session_valid = True
                        break
                    time.sleep(0.1)

                if not session_valid:
                    logger.info("event=storage_state_expired_falling_back_to_login")
                    try:
                        if os.path.exists(storage_state_path):
                            os.remove(storage_state_path)
                            logger.info("event=storage_state_deleted_stale_cache")
                    except Exception:
                        pass
                    try:
                        context.close()
                    except Exception:
                        pass
                else:
                    if mode == "subhistory":
                        _try_navigate_target_member_history(context, target_member_code, target_member_name)
                    elif mode == "fetch_members":
                        logger.info("event=navigating_fetch_members_from_storage")
                        members = _scrape_downline_members(context, timeout_seconds=15.0)
                        # 如果从会话抓取会员返回空列表且页面实际已不在后台，说明中间会话失效，降级回全量登录
                        has_login = False
                        is_shield = False
                        for p in context.pages:
                            for f in p.frames:
                                fu = (f.url or "").lower()
                                if "_incapsula_resource" in fu or "incident_id=" in fu:
                                    is_shield = True
                                    break
                                if "login.jsp" in fu or "_login.jsp" in fu:
                                    has_login = True
                                    break
                            if has_login or is_shield:
                                break
                        if not members and (has_login or is_shield):
                            logger.info("event=storage_scrape_returned_on_login_page_falling_back")
                            try:
                                if os.path.exists(storage_state_path):
                                    os.remove(storage_state_path)
                            except Exception:
                                pass
                            try:
                                context.close()
                            except Exception:
                                pass
                            session_valid = False
                        else:
                            print(f"SESSION_EVENT:members_loaded:subaccount:{json.dumps(members, ensure_ascii=True)}", flush=True)


                    if session_valid:
                        print(f"SESSION_EVENT:session_opened:{mode}:{plan_name}:{safe_url(target_url)}", flush=True)
                        print(f"SESSION_EVENT:login_success:{mode}:{plan_name}:{safe_url(target_url)}", flush=True)
                        if keep_open:
                            _wait_until_browser_closed(
                browser,
                context,
                page,
                watch_session_path=storage_state_path if mode == "member" else "",
                recover_url=target_url if mode == "member" else "",
            )
                        return True
            except Exception as state_err:
                logger.warning("event=load_storage_state_failed error=%s", type(state_err).__name__)
                try:
                    if os.path.exists(storage_state_path):
                        os.remove(storage_state_path)
                except Exception:
                    pass

        ctx_kwargs = {
            "locale": "zh-CN",
            "extra_http_headers": {"Accept-Language": "zh-CN,zh;q=0.9"},
            "user_agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
        }
        if is_background:
            ctx_kwargs["viewport"] = {"width": 1200, "height": 800}
        else:
            ctx_kwargs["no_viewport"] = True
        context = browser.new_context(**ctx_kwargs)
        try:
            context.add_init_script("""
                Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
                Object.defineProperty(document, 'visibilityState', { get: () => 'visible' });
                Object.defineProperty(document, 'hidden', { get: () => false });
                window.chrome = { runtime: {} };
                window.addEventListener('visibilitychange', e => e.stopImmediatePropagation(), true);
            """)
        except Exception:
            pass
        page = context.new_page()

        if is_background and not launch_headless and sys.platform == "darwin":
            try:
                subprocess.run(
                    ["osascript", "-e", 'tell application "System Events" to set visible of process "Google Chrome" to false'],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=1.0,
                )
                subprocess.run(
                    ["osascript", "-e", 'tell application "Electron" to activate'],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=1.0,
                )
            except Exception:
                pass



        # 挂载 dialog 弹窗拦截器，秒级捕获密码错误或提示
        last_dialog_messages: list[str] = []
        def _on_dialog_event(d):
            try:
                msg = (d.message or "").strip()
                if msg:
                    last_dialog_messages.append(msg)
                    logger.warning("event=dialog_intercepted")
                d.accept()
            except Exception:
                pass
        try:
            page.on("dialog", _on_dialog_event)
        except Exception:
            pass

        try:
            logger.info("event=navigating_to_url page=%s", safe_url(url))
            page.goto(url, wait_until="domcontentloaded", timeout=20000)
        except Exception as e:
            logger.warning("event=navigation_warning error=%s", type(e).__name__)
            if not headless and ("TargetClosed" in type(e).__name__ or (page and page.is_closed())):
                logger.warning("event=initial_navigation_target_closed_fallback")
                _launch_native_ego_lite(url)
                return True

        # 秒级检测是否被 Incapsula CDN 防火墙拦截盾挡住，若遇盾支持自动无感切换至备用镜像线路
        has_attempted_shield_fallback = False

        def _check_and_resolve_shield(current_url: str) -> tuple[bool, str]:
            nonlocal has_attempted_shield_fallback
            is_blocked = False
            for f in page.frames:
                fu = (f.url or "").lower()
                if "_incapsula_resource" in fu or "incident_id=" in fu:
                    is_blocked = True
                    break
            if not is_blocked:
                return False, current_url

            if has_attempted_shield_fallback:
                return True, current_url

            fallback_target = ""
            if "ctb988.com" in current_url.lower():
                fallback_target = "https://www.ctbwp.com"
            elif "ctbwp.com" in current_url.lower():
                fallback_target = "https://www.ctb988.com"

            if fallback_target:
                has_attempted_shield_fallback = True
                logger.info("event=shield_auto_fallback_line from=%s to=%s", safe_url(current_url), safe_url(fallback_target))
                try:
                    page.goto(fallback_target, wait_until="domcontentloaded", timeout=20000)
                    time.sleep(1.0)
                    still_blocked = False
                    for f in page.frames:
                        fu = (f.url or "").lower()
                        if "_incapsula_resource" in fu or "incident_id=" in fu:
                            still_blocked = True
                            break
                    if not still_blocked:
                        return False, fallback_target
                except Exception:
                    pass
            return True, current_url

        shield_detected, url = _check_and_resolve_shield(url)
        if shield_detected:
            logger.warning("event=incapsula_shield_blocked url=%s", safe_url(page.url))
            print(f"SESSION_EVENT:login_failed:{mode}:{plan_name}:site_shield", flush=True)
            return False

        # 如果未提供用户名或密码，则仅作为独立窗口打开，保持供用户手动使用
        if not username.strip() or not password.strip():
            logger.info("event=credentials_empty_standby mode=%s", mode)
            if keep_open:
                _wait_until_browser_closed(
                browser,
                context,
                page,
                watch_session_path=storage_state_path if mode == "member" else "",
                recover_url=target_url if mode == "member" else "",
            )
            return True

        # 尝试自动查找登录表单并执行全自动登录流转
        login_success = False
        try:
            for attempt in range(1, max_retries + 2):
                login_frame = None
                form_deadline = time.monotonic() + 10.0
                while time.monotonic() < form_deadline:
                    for frame in page.frames:
                        try:
                            has_form = frame.evaluate(
                                "() => Boolean(document.querySelector('#uid2') && document.querySelector('#pass2'))"
                            )
                            if has_form:
                                login_frame = frame
                                break
                        except Exception:
                            continue
                    if login_frame:
                        break
                    time.sleep(0.08)

                if not login_frame:
                    is_shield, _ = _check_and_resolve_shield(url)
                    if is_shield:
                        logger.warning("event=incapsula_shield_blocked url=%s", safe_url(page.url))
                        print(f"SESSION_EVENT:login_failed:{mode}:{plan_name}:site_shield", flush=True)
                        return False

                if login_frame:
                    logger.info("event=login_frame_detected attempt=%d", attempt)
                    login_frame.eval_on_selector("#uid2", "(el, v) => el.value = v", username)
                    login_frame.eval_on_selector("#pass2", "(el, v) => el.value = v", password)

                    # 安装 mask 脚本并识别填写验证码
                    captcha_submitted = False
                    try:
                        LoginWorkflow._install_mask(login_frame)
                        captcha_bytes = LoginWorkflow(LoginConfig(base_url=url))._download_captcha(login_frame)
                        if captcha_bytes:
                            code = recognize_captcha(captcha_bytes)
                            if code:
                                LoginWorkflow._fill_captcha(login_frame, code)
                                LoginWorkflow(LoginConfig(base_url=url))._prepare_submission(login_frame)
                                LoginWorkflow(LoginConfig(base_url=url))._submit(login_frame)
                                logger.info("event=credentials_submitted attempt=%d", attempt)
                                captcha_submitted = True
                    except Exception as captcha_err:
                        logger.warning("event=captcha_ocr_warning error=%s", type(captcha_err).__name__)

                    if not captcha_submitted and attempt <= max_retries:
                        print(f"SESSION_EVENT:login_retry:{mode}:{plan_name}:{attempt}:captcha_fail", flush=True)
                        time.sleep(0.15)
                        try:
                            page.reload(wait_until="domcontentloaded", timeout=15000)
                        except Exception:
                            pass
                        continue

                    # 提交后秒级检查是否有 dialog 弹窗报错或页面 DOM 明确报错
                    time.sleep(0.1)
                    if last_dialog_messages:
                        dlg_err = " ".join(last_dialog_messages)
                        logger.warning("event=login_failed_by_dialog")
                        print(f"SESSION_EVENT:login_failed:{mode}:{plan_name}:{_login_failure_code(dlg_err)}", flush=True)
                        return False

                    dom_err_text = ""
                    for f in page.frames:
                        try:
                            dom_err_text = f.evaluate("""() => {
                                const errEl = document.querySelector('#errMsg, .err_msg, font[color="red"], .error');
                                if (errEl && errEl.innerText && errEl.innerText.trim()) return errEl.innerText.trim();
                                const bText = document.body ? (document.body.innerText || '') : '';
                                const m = bText.match(/(帳號或密碼錯誤|密码不正确|验证码错误|帳號不存在|帳號已鎖定|Invalid account or password|Invalid captcha)/i);
                                return m ? m[0] : '';
                            }""")
                            if dom_err_text:
                                break
                        except Exception:
                            pass
                    if dom_err_text:
                        logger.warning("event=login_failed_by_dom")
                        print(f"SESSION_EVENT:login_failed:{mode}:{plan_name}:{_login_failure_code(dom_err_text)}", flush=True)
                        return False

                    # 推进流转状态机：依次处理 PIN -> 条款 -> 公告 -> 广告弹窗 -> 直达 playerhk.jsp
                    flow_deadline = time.monotonic() + 105.0
                    pin_attempts = 0
                    pin_handled = False
                    terms_handled = False
                    announcement_handled = False

                    while time.monotonic() < flow_deadline:
                        # 1. 检查是否已到达主操作界面 playerhk.jsp 或后台管理界面
                        is_player = False
                        for p in context.pages:
                            for f in p.frames:
                                f_url = (f.url or "").lower()
                                if "/playerhk.jsp" in f_url or "/main.jsp" in f_url or "/index.jsp" in f_url or "downline" in f_url or "agent" in f_url or "subacc" in f_url:
                                    is_player = True
                                    break
                            if is_player:
                                break

                        if is_player:
                            logger.info("event=backend_reached")
                            try:
                                close_player_popup_by_ocr(context)
                            except Exception:
                                pass
                            login_success = True
                            break

                        # 2. 检查并处理 PIN 软键盘页面（跨页面与跨 Frame 自动追踪，严格排除登录页与纯密码框）
                        if not pin_handled and pin_attempts < 2:
                            pin_target_page = None
                            for p in context.pages:
                                for f in p.frames:
                                    try:
                                        # 严格排除登录页
                                        is_login_page = f.evaluate("""() => {
                                            const u = (window.location.href || '').toLowerCase();
                                            if (u.includes('login.jsp') || u.includes('_login.jsp')) return true;
                                            return Boolean(document.querySelector('#uid2') || document.querySelector('#pass2') || document.querySelector('#valid'));
                                        }""")
                                        if is_login_page:
                                            continue

                                        if "validate_pin" in (f.url or "").lower() or f.evaluate(
                                            """() => Boolean(
                                                document.querySelector('img[src*="keyboard"]') ||
                                                document.querySelector('#pin') ||
                                                document.querySelector('#code') ||
                                                document.querySelector('.pin_pad') ||
                                                document.querySelector('span[id^="keypad"]') ||
                                                (document.body && /Clear.*Submit|Submit.*Clear/is.test(document.body.innerText))
                                            )"""
                                        ):
                                            pin_target_page = p
                                            break
                                    except Exception:
                                        pass
                                if pin_target_page:
                                    break

                            if pin_target_page:
                                try:
                                    clean_pin = pin if pin and pin.isdigit() else "0000"
                                    submit_pin_sequence_by_ocr(pin_target_page, pin=clean_pin)
                                    pin_attempts += 1
                                    logger.info("event=pin_submitted attempt=%d", pin_attempts)
                                    wait_nav_start = time.monotonic()
                                    while time.monotonic() - wait_nav_start < 25.0:
                                        time.sleep(0.15)
                                        # 快速检测是否已直达后台目标页
                                        reached_target = False
                                        for p in context.pages:
                                            for f in p.frames:
                                                fu = (f.url or "").lower()
                                                if "/playerhk.jsp" in fu or "/main.jsp" in fu or "/subacc.jsp" in fu or "/select.jsp" in fu or "downline" in fu:
                                                    reached_target = True
                                                    break
                                            if reached_target:
                                                break
                                        if reached_target:
                                            pin_handled = True
                                            logger.info("event=pin_navigation_success target_reached wait_seconds=%.2f", time.monotonic() - wait_nav_start)
                                            break

                                        if find_terms_frame(context) is not None or find_announcement_frame(context) is not None:
                                            pin_handled = True
                                            logger.info("event=pin_navigation_success next_stage_detected wait_seconds=%.2f", time.monotonic() - wait_nav_start)
                                            break
                                        has_pin_still = False
                                        for p in context.pages:
                                            for f in p.frames:
                                                if "validate_pin" in (f.url or "").lower():
                                                    has_pin_still = True
                                                    break
                                            if has_pin_still:
                                                break
                                        if not has_pin_still:
                                            pin_handled = True
                                            logger.info("event=pin_navigation_success wait_seconds=%.2f", time.monotonic() - wait_nav_start)
                                            break
                                    continue
                                except Exception as pin_err:
                                    logger.warning("event=pin_warning error=%s", type(pin_err).__name__)

                        # 3. 检查并处理条款确认（极速响应）
                        if not terms_handled:
                            terms_frame = find_terms_frame(context)
                            if terms_frame is not None:
                                try:
                                    click_agree_by_ocr(context, timeout_seconds=5.0)
                                    logger.info("event=terms_agreed")
                                    terms_handled = True
                                    time.sleep(0.15)
                                    continue
                                except Exception as terms_err:
                                    logger.warning("event=terms_warning error=%s", type(terms_err).__name__)

                        # 4. 检查并处理公告页面（极速响应与智能完成判定）
                        if not announcement_handled:
                            announcement_frame = find_announcement_frame(context)
                            if announcement_frame is not None:
                                try:
                                    res = click_proceed_by_ocr(context, timeout_seconds=4.0)
                                    if res:
                                        logger.info("event=announcement_proceeded")
                                        announcement_handled = True
                                        time.sleep(0.15)
                                        continue
                                except Exception as ann_err:
                                    logger.warning("event=announcement_warning error=%s", type(ann_err).__name__)
                                    if is_proceed_completed(context):
                                        logger.info("event=announcement_completed_by_state")
                                        announcement_handled = True
                                        time.sleep(0.15)
                                        continue

                        if is_player:
                            try:
                                close_player_popup_by_ocr(context)
                            except Exception:
                                pass

                        time.sleep(0.15)

                    if login_success:
                        break
                    elif attempt <= max_retries:
                        print(f"SESSION_EVENT:login_retry:{mode}:{plan_name}:{attempt}:stage_timeout", flush=True)
                        time.sleep(0.2)
                        try:
                            page.reload(wait_until="domcontentloaded", timeout=15000)
                        except Exception:
                            pass
                        continue
                else:
                    for p in context.pages:
                        for f in p.frames:
                            f_url = (f.url or "").lower()
                            if "/playerhk.jsp" in f_url or "/main.jsp" in f_url or "/index.jsp" in f_url or "downline" in f_url or "agent" in f_url or "subacc" in f_url:
                                login_success = True
                                break
                    if login_success:
                        break

            if not login_success:
                logger.warning("event=login_flow_failed_exhausted mode=%s", mode)
                print(f"SESSION_EVENT:login_failed:{mode}:{plan_name}:auth_timeout", flush=True)
                return False

            # 模式处理：如果是 subhistory，穿透导航到目标会员下线表或交易记录
            members_to_emit = None
            if mode == "subhistory":
                logger.info("event=navigating_subhistory")
                _try_navigate_target_member_history(
                    context,
                    target_code=target_member_code,
                    target_name=target_member_name,
                    timeout_seconds=15.0,
                )
            elif mode == "fetch_members":
                logger.info("event=navigating_fetch_members")
                is_shield = False
                for p in context.pages:
                    for f in p.frames:
                        fu = (f.url or "").lower()
                        if "_incapsula_resource" in fu or "incident_id=" in fu:
                            is_shield = True
                            break
                    if is_shield:
                        break

                if is_shield:
                    logger.warning("event=incapsula_shield_blocked_during_fetch_members")
                    login_success = False
                    print(f"SESSION_EVENT:login_failed:fetch_members:{plan_name}:site_shield", flush=True)
                else:
                    members = _scrape_downline_members(context, timeout_seconds=25.0)
                    in_subacc = any(("subacc" in (f.url or "").lower() or "member_tree" in (f.url or "").lower()) for p in context.pages for f in p.frames)
                    if not members and not in_subacc:
                        login_success = False
                        print(f"SESSION_EVENT:login_failed:fetch_members:{plan_name}:admin_page_unavailable", flush=True)
                    else:
                        members_to_emit = members

            if login_success:
                if storage_state_path and context is not None:
                    try:
                        write_storage_state(storage_state_path, context.storage_state())
                        logger.info("event=storage_state_saved")
                    except Exception as save_err:
                        logger.warning("event=storage_state_save_failed error=%s", type(save_err).__name__)
                        login_success = False
                if login_success:
                    if members_to_emit is not None:
                        print(f"SESSION_EVENT:members_loaded:subaccount:{json.dumps(members_to_emit, ensure_ascii=True)}", flush=True)
                    print(f"SESSION_EVENT:login_success:{mode}:{plan_name}:{safe_url(url)}", flush=True)
                else:
                    print(f"SESSION_EVENT:login_failed:{mode}:{plan_name}:session_save_failed", flush=True)
            elif mode != "fetch_members" or not is_shield:
                print(f"SESSION_EVENT:login_failed:{mode}:{plan_name}:auth_timeout", flush=True)


        except Exception as overall_err:
            logger.warning("event=automation_partial error=%s", type(overall_err).__name__)
            print(f"SESSION_EVENT:login_failed:{mode}:{plan_name}:automation_failed", flush=True)

        # 窗口长开，稳健保留现场，用户一旦在屏幕上关闭浏览器，后台立即自动完全释放
        if keep_open:
            if mode == "member":
                try:
                    _last_nav_logout_at = [0.0]
                    def _on_member_nav(frame):
                        try:
                            fu = (frame.url or "").lower()
                            if any(bad in fu for bad in ("login.jsp", "_login.jsp", "/logout", "validate_pin", "accessdenied")):
                                now_m = time.monotonic()
                                if (now_m - _last_nav_logout_at[0]) < 25.0:
                                    return
                                _last_nav_logout_at[0] = now_m
                                logger.warning("event=member_window_logged_out plan=%s url=%s", plan_name, safe_url(frame.url))
                                print(f"SESSION_EVENT:member_window_logged_out:{plan_name}:{safe_url(frame.url)}", flush=True)
                        except Exception:
                            pass
                    page.on("framenavigated", _on_member_nav)
                except Exception:
                    pass
            _wait_until_browser_closed(
                browser,
                context,
                page,
                watch_session_path=storage_state_path if mode == "member" else "",
                recover_url=target_url if mode == "member" else "",
            )

        return login_success or not (username and password)

    finally:
        _cleanly_terminate_browser(browser, context, playwright)


def _is_valid_history_url(url: str) -> bool:
    """严格验证是否为目标会员的真实交易记录页面 URL，排除所有过渡页面与下线树。"""
    if not url or url.startswith("about:"):
        return False
    u_low = url.lower()
    excluded = (
        "member_tree.jsp",
        "subacc.jsp",
        "main.jsp",
        "select.jsp",
        "login.jsp",
        "_login.jsp",
        "validate_pin",
        "terms.jsp",
        "announcement.jsp",
        "profile_pt.jsp",
        "acc_tree.jsp",
        "profile.jsp",
        "newpayreport.jsp",
        "users_pt_report.jsp",
        "xrate.htm",
        "cust_svc.jsp",
        "carddetails.jsp",
    )
    if any(p in u_low for p in excluded):
        return False
    return any(k in u_low for k in ("history", "horse", "bet", "trade", "txn", "order", "report"))


def _extract_direct_history_url_from_dom(
    context: BrowserContext,
    target_code: str,
    target_name: str = "",
) -> Optional[str]:
    """尝试直接从当前页面（例如 subacc.jsp 左侧树或表格）中提取目标会员专属的交易记录 URL。"""
    clean_code = target_code.replace("会员", "").replace("*", "").strip().lower() if target_code else ""
    clean_name = target_name.strip().lower() if target_name else ""
    if not clean_code and not clean_name:
        return None

    for page in list(context.pages):
        for frame in list(page.frames):
            try:
                extracted = frame.evaluate(
                    """(args) => {
                        const { code, fullCode, name } = args;
                        const c = (code || '').toLowerCase();
                        const fc = (fullCode || '').toLowerCase();
                        const n = (name || '').toLowerCase();

                        // 1. 从 window.TREE_ITEMS 递归提取专属链接
                        try {
                            if (typeof window.TREE_ITEMS !== 'undefined' && Array.isArray(window.TREE_ITEMS)) {
                                const walk = (arr) => {
                                    for (const it of arr) {
                                        if (Array.isArray(it)) {
                                            const label = String(it[0] || '').toLowerCase();
                                            const link = String(it[1] || '');
                                            let matched = false;
                                            if (c && (label.includes(c) || link.toLowerCase().includes(c))) matched = true;
                                            if (fc && (label.includes(fc) || link.toLowerCase().includes(fc))) matched = true;
                                            if (n && (label.includes(n) || link.toLowerCase().includes(n))) matched = true;
                                            if (matched && link && /history/i.test(link)) return link;
                                            for (let idx = 2; idx < it.length; idx++) {
                                                if (Array.isArray(it[idx])) {
                                                    const sub = walk([it[idx]]);
                                                    if (sub) return sub;
                                                }
                                            }
                                        }
                                    }
                                    return null;
                                };
                                const found = walk(window.TREE_ITEMS);
                                if (found) return found;
                            }
                        } catch (e) {}

                        // 2. 从 DOM 中 a[href*="history"] 提取
                        const links = Array.from(document.querySelectorAll('a[href*="history.jsp"], a[href*="history"]'));
                        for (const l of links) {
                            const h = l.getAttribute('href') || '';
                            const t = (l.innerText || l.textContent || '').toLowerCase();
                            const title = (l.getAttribute('title') || '').toLowerCase();
                            const row = l.closest('tr, div[name="combinedDiv"], div[userid], table');
                            const rowText = row ? (row.innerText || row.textContent || '').toLowerCase() : '';
                            const uAttr = row ? (row.getAttribute('userid') || '').toLowerCase() : '';

                            let matched = false;
                            if (c && (t.includes(c) || title.includes(c) || h.toLowerCase().includes(c) || uAttr === c || rowText.includes(c))) matched = true;
                            if (fc && (t.includes(fc) || title.includes(fc) || h.toLowerCase().includes(fc) || uAttr === fc || rowText.includes(fc))) matched = true;
                            if (n && (t.includes(n) || title.includes(n) || h.toLowerCase().includes(n) || rowText.includes(n))) matched = true;

                            if (matched && h) return h;
                        }
                        return null;
                    }""",
                    {"code": clean_code, "fullCode": target_code, "name": clean_name},
                )
                if extracted:
                    full_url = urljoin(page.url, extracted)
                    if _is_valid_history_url(full_url):
                        return full_url
            except Exception:
                continue
    return None


def _try_navigate_target_member_history(
    context: BrowserContext,
    target_code: str,
    target_name: str = "",
    timeout_seconds: float = 15.0,
) -> bool:
    """在后台界面中查找并进入目标会员的投注/交易记录。
    
    1. 自动定位下线会员列表页面（若在主页且尚未打开，先点击下线会员菜单/Member Tree 一次）；
    2. 在会员表格或 div 模拟表格中精确定位目标会员（按编号或姓名）；
    3. 点击该会员对应的“交易记录”/“投注明细”链接；
    4. 选项 A 铁律：若未命中具体会员，安全返回 False，严禁乱弹 Transaction History 总大厅！
    """
    clean_code = target_code.replace("会员", "").replace("*", "").strip() if target_code else ""
    clean_name = target_name.strip() if target_name else ""
    logger.info("event=start_navigate_member_history")

    deadline = time.monotonic() + timeout_seconds
    menu_has_been_clicked = False

    while time.monotonic() < deadline:
        # 检查是否已经打开了 member_tree 页面
        already_in_member_tree = False
        for p in list(context.pages):
            for f in list(p.frames):
                if "member_tree" in (f.url or "").lower():
                    already_in_member_tree = True
                    break
            if already_in_member_tree:
                break

        # 步骤 1：若尚未打开 member_tree 且未点击过菜单，点击一次
        if not already_in_member_tree and not menu_has_been_clicked:
            for page in list(context.pages):
                for frame in list(page.frames):
                    try:
                        menu_clicked = frame.evaluate(
                            """() => {
                                // 0. 最高优先级：原生全局 treeview 函数与 icon3 (Member Tree)
                                if (typeof window.treeview === 'function') {
                                    try { window.treeview(); return { clicked: true, method: 'treeview_func' }; } catch (e) {}
                                }
                                const icon3 = document.querySelector('#icon3 a, li#icon3 a, a[onclick*="treeview"]');
                                if (icon3) {
                                    try { icon3.click(); return { clicked: true, method: 'icon3_click' }; } catch (e) {}
                                }

                                // 1. 普通菜单文本匹配
                                const menuItems = Array.from(document.querySelectorAll('a, button, span, li, td'));
                                for (const el of menuItems) {
                                    const text = (el.innerText || el.textContent || '').trim();
                                    if (/退出|登出|logout|sign\\s*out|change\\s*password|修改密码|密码/i.test(text)) continue;
                                    if (/^(会员下线|下线会员|下线管理|会员管理|下线列表|会员列表|會員下線|下線會員|下線管理|會員管理|下線列表|會員列表|直属会员|直屬會員|會員名冊|会员名册|下线资料|下線資料|户口管理|戶口管理|downline|member|members|member\\s*list|downline\\s*list|direct\\s*member|sub\\s*member|account\\s*list|user\\s*list)$/i.test(text) ||
                                        (((text.includes('会员') || text.includes('會員') || /member/i.test(text))) && (text.includes('下线') || text.includes('下線') || /downline/i.test(text)))) {
                                        if (typeof el.click === 'function') {
                                            el.click();
                                            return { clicked: true, method: 'menu_click', text };
                                        }
                                    }
                                }
                                return false;
                            }"""
                        )
                        if menu_clicked:
                            logger.info("event=downline_menu_clicked")
                            menu_has_been_clicked = True
                            time.sleep(0.1)
                            break
                    except Exception:
                        continue
                if menu_has_been_clicked:
                    break

        # 步骤 2：在所有 Frame 中查找目标会员所在的表格行或 div 模拟表格并点击交易记录
        found_target = False
        if clean_code or clean_name:
            for page in list(context.pages):
                for frame in list(page.frames):
                    try:
                        res = frame.evaluate(
                            """(args) => {
                                const { code, fullCode, name } = args;
                                // 兼容 div 模拟表格与 table 结构
                                const rows = Array.from(document.querySelectorAll('div[name="combinedDiv"], div[userid], tr'));
                                for (const row of rows) {
                                    const uAttr = row.getAttribute('userid') || '';
                                    const rowText = row.innerText || row.textContent || '';
                                    const matchCode = (fullCode && (uAttr === fullCode || rowText.includes(fullCode))) ||
                                                      (code && (uAttr === code || rowText.includes(code)));
                                    const matchName = name && rowText.includes(name);

                                    if (matchCode || matchName) {
                                        const links = Array.from(row.querySelectorAll('a, button, img, input[type="button"]'));
                                        const extractLinkUrl = (el) => {
                                            const h = el.getAttribute('href') || '';
                                            const oc = el.getAttribute('onclick') || '';
                                            const m = (h + ' ' + oc).match(/['"]([^'"]+\\.jsp[^'"]*)['"]/i);
                                            if (m) return m[1];
                                            if (h && !h.startsWith('javascript:')) return h;
                                            return '';
                                        };
                                        // 1. 优先匹配赛马交易记录图标（马头时钟图标）
                                        for (const l of links) {
                                            const src = l.getAttribute('src') || '';
                                            const alt = l.getAttribute('alt') || '';
                                            const title = l.getAttribute('title') || '';
                                            const href = l.getAttribute('href') || '';
                                            if (/horse|race|赛马|賽馬/i.test(src + alt + title + href)) {
                                                const u = extractLinkUrl(l);
                                                l.click();
                                                return { ok: true, action: 'clicked_race_icon', text: title || alt || 'race', extractedUrl: u };
                                            }
                                        }
                                        // 2. 查找文字包含交易/投注/记录/明细
                                        for (const l of links) {
                                            const t = (l.innerText || l.textContent || l.value || '').trim();
                                            if (/交易|投注|记录|明细|history|bet|record/i.test(t)) {
                                                const u = extractLinkUrl(l);
                                                l.click();
                                                return { ok: true, action: 'clicked_history_button', text: t, extractedUrl: u };
                                            }
                                        }
                                        // 3. 查找包含 onclick 或 href 带有 history / trade / bet 的链接
                                        for (const l of links) {
                                            const href = l.getAttribute('href') || '';
                                            const onclick = l.getAttribute('onclick') || '';
                                            if (/history|trade|bet|order|detail/i.test(href + onclick)) {
                                                const u = extractLinkUrl(l);
                                                l.click();
                                                return { ok: true, action: 'clicked_history_link', href, extractedUrl: u };
                                            }
                                        }
                                        // 4. 降级：如果行内有超链接
                                        if (links.length > 0) {
                                            const u = extractLinkUrl(links[0]);
                                            links[0].click();
                                            return { ok: true, action: 'clicked_first_link', extractedUrl: u };
                                        }
                                    }
                                }
                                return { ok: false };
                            }""",
                            {"code": clean_code, "fullCode": target_code, "name": clean_name},
                        )
                        if res and res.get("ok"):
                            logger.info("event=member_history_navigated")
                            found_target = True
                            break
                    except Exception:
                        continue
                if found_target:
                    break

        if found_target:
            time.sleep(0.1)
            return True

        time.sleep(0.1)

    logger.warning("event=member_history_navigation_timeout")
    return False


def _resolve_target_member_history_url(
    context: BrowserContext,
    target_code: str,
    target_name: str = "",
    timeout_seconds: float = 15.0,
) -> Optional[str]:
    """在后台无头上下文中静默穿透导航，并提取目标会员交易记录的最终完整 URL。
    
    严格保证返回的必须是目标会员真实交易记录 URL，绝不返回 member_tree.jsp 等过渡页面。
    """
    # 步骤 0：优先直接从 DOM/树形结构中尝试命中提取专属交易记录 URL（秒级直达）
    direct_url = _extract_direct_history_url_from_dom(context, target_code, target_name)
    if direct_url and _is_valid_history_url(direct_url):
        logger.info("event=resolved_direct_tree_history_url url=%s", safe_url(direct_url))
        return direct_url

    popup_pages: List[Page] = []

    def _on_popup(p: Page) -> None:
        popup_pages.append(p)

    try:
        context.on("page", _on_popup)
    except Exception:
        pass

    # 步骤 1：调用穿透导航函数进行菜单定位与目标会员点击
    _try_navigate_target_member_history(
        context,
        target_code=target_code,
        target_name=target_name,
        timeout_seconds=timeout_seconds,
    )

    # 步骤 2：检查是否有新弹出的 Page、页面重定向或 Frame 跳转到合法的交易明细页面
    for _ in range(30):
        if popup_pages:
            for p in reversed(popup_pages):
                try:
                    p.wait_for_load_state("domcontentloaded", timeout=1500)
                except Exception:
                    pass
                u = (p.url or "").strip()
                if _is_valid_history_url(u):
                    logger.info("event=resolved_popup_history_url url=%s", safe_url(u))
                    return u

        for p in list(context.pages):
            pu = (p.url or "").strip()
            if _is_valid_history_url(pu):
                logger.info("event=resolved_page_history_url url=%s", safe_url(pu))
                return pu

        for p in list(context.pages):
            for f in list(p.frames):
                fu = (f.url or "").strip()
                if _is_valid_history_url(fu):
                    logger.info("event=resolved_frame_history_url url=%s", safe_url(fu))
                    return fu

        # 动态尝试从页面 DOM 中抓取刚刚渲染出来的专属链接
        dynamic_url = _extract_direct_history_url_from_dom(context, target_code, target_name)
        if dynamic_url and _is_valid_history_url(dynamic_url):
            logger.info("event=resolved_dynamic_tree_history_url url=%s", safe_url(dynamic_url))
            return dynamic_url

        time.sleep(0.05)

    logger.warning("event=resolve_target_member_history_url_not_found")
    return None


def _extract_hk_url_via_protocol(session: Any, base_url: str) -> Optional[str]:
    """通过协议极速抓取当前网站香港赛事（3H）的真实日期和链接（如 /playerhk.jsp?race_type=3H&race_date=28-10-2026）。

    页面没有直接给出 3H 直达链接时（例如当前赛事列表里没有香港场次），退回使用页面
    PageConfig.race_date 记录的赛事日期补全链接：网站对只带 race_type 而缺少 race_date
    的地址会返回空白页，必须带上日期才能正常渲染。
    """
    if not session or not base_url:
        return None
    try:
        status, content, _ = session.get(urljoin(base_url, "/playerhk.jsp?lang=CH"))
        if status == 200 and content:
            raw = content.decode("utf-8", errors="ignore") if isinstance(content, bytes) else str(content)
            m = re.search(r"['\"](/playerhk\.jsp\?race_type=3H&race_date=\d{2}-\d{2}-\d{4})['\"]", raw)
            if m:
                return urljoin(base_url, m.group(1))
            page_date = re.search(
                r"PageConfig\.race_date\s*=\s*['\"](\d{2}-\d{2}-\d{4})['\"]", raw
            )
            if page_date:
                logger.info("event=extract_hk_url_uses_page_race_date")
                return urljoin(
                    base_url,
                    f"/playerhk.jsp?race_type=3H&race_date={page_date.group(1)}",
                )
    except Exception as e:
        logger.warning("event=extract_hk_url_failed error=%s", type(e).__name__)
    return None


def _ensure_hk_race_active(page: Optional[Page], target_url: str, timeout_seconds: float = 3.0) -> bool:
    """确保进入香港赛事盘口（3H）。若已经在香港盘口，直接返回，绝不重复点击避免触发 window.open 弹出二个窗口。"""
    if not page or "playerhk.jsp" not in target_url.lower():
        return False

    # 若当前目标链接已经明确锁定了香港盘口（3H）以及比赛日期，首屏已准确呈现，绝不重复触发点击造成多窗口
    target_lower = target_url.lower()
    if "race_type=3h" in target_lower and "race_date=" in target_lower:
        return False

    try:
        try:
            page.wait_for_timeout(1000)
        except Exception:
            pass

        # 检查并自动在当前窗口内切换至香港（3H）赛事，严禁触发 element.click() 导致 CTB988 的 shwMain 调起 window.open
        switch_hk_script = r"""
        () => {
            for (const win of [window, ...Array.from(window.frames || [])]) {
                try {
                    const doc = win.document;
                    if (!doc) continue;
                    // 1. 优先从文档源码中提取香港赛事的直达链接并直接赋值顶层 location.href
                    const m = doc.documentElement.innerHTML.match(/['"](\/playerhk\.jsp\?race_type=3H&race_date=\d{2}-\d{2}-\d{4}[^'"]*)['"]/);
                    if (m && m[1]) {
                        const url = m[1].includes('lang=') ? m[1] : m[1] + '&lang=CH';
                        window.top.location.href = url;
                        return true;
                    }
                    // 2. 检查 .HK_btn 的 onclick 属性并提取直达链接
                    const hkBtn = doc.querySelector('.HK_btn a, a.HK_btn, a[onclick*="race_type=3H"]');
                    if (hkBtn) {
                        const onclickAttr = hkBtn.getAttribute('onclick') || '';
                        const matchOnclick = onclickAttr.match(/['"](\/playerhk\.jsp\?[^'"]+)['"]/);
                        if (matchOnclick && matchOnclick[1]) {
                            const url = matchOnclick[1].includes('lang=') ? matchOnclick[1] : matchOnclick[1] + '&lang=CH';
                            window.top.location.href = url;
                            return true;
                        }
                    }
                } catch (_) {}
            }
            return false;
        }
        """
        switched = False
        try:
            switched = bool(page.evaluate(switch_hk_script))
        except Exception:
            switched = False

        if switched:
            logger.info("event=switched_to_hk_race_in_same_window")
            try:
                page.wait_for_timeout(500)
            except Exception:
                pass
            return True
    except Exception as err:
        logger.warning("event=ensure_hk_race_active_failed error=%s", type(err).__name__)
    return False


def _open_single_foreground_window(
    *,
    target_url: str,
    storage_state_path: str = "",
    plan_name: str = "方案",
    mode: str = "subhistory",
    target_member_code: str = "",
    target_member_name: str = "",
    keep_open: bool = True,
    window_position: str = "",
    manual_login: bool = False,
) -> bool:
    """阶段二：在屏幕前台启动独立可见 Chrome 窗口，直达最终交易记录页面并切换为简体中文。"""
    playwright: Optional[Playwright] = None
    browser: Optional[Browser] = None
    context: Optional[BrowserContext] = None
    page: Optional[Page] = None

    try:
        # 强制将 URL 注入中文语言参数（lang=CH），保证首屏渲染即中文
        target_url = _ensure_chinese_url(target_url)

        playwright = sync_playwright().start()
        chrome_exec = get_chrome_executable()
        launch_args = list(CHROME_LAUNCH_ARGS) + _disk_cache_args()
        if window_position:
            launch_args = [arg for arg in launch_args if not arg.startswith("--window-position=")]
            launch_args.append(f"--window-position={window_position}")
        else:
            h = sum(ord(c) for c in (plan_name or "方案")) % 6
            pos_x = 40 + h * 50
            pos_y = 40 + h * 40
            launch_args = [arg for arg in launch_args if not arg.startswith("--window-position=")]
            launch_args.append(f"--window-position={pos_x},{pos_y}")
        # Playwright launch 会自动为每个实例生成独立临时 profile 与独立进程管道，实现操作系统级多窗口隔离

        if chrome_exec:
            try:
                browser = playwright.chromium.launch(
                    headless=False,
                    executable_path=chrome_exec,
                    args=launch_args,
                )
            except Exception as err:
                logger.warning("event=foreground_chrome_launch_failed error=%s", type(err).__name__)
                browser = None

        if browser is None:
            for fallback_exec in _get_fallback_browser_executables():
                try:
                    browser = playwright.chromium.launch(
                        headless=False,
                        executable_path=fallback_exec,
                        args=launch_args,
                    )
                    if browser is not None:
                        break
                except Exception as e:
                    logger.warning("event=foreground_fallback_browser_failed error=%s", type(e).__name__)
                    browser = None

        if browser is None:
            try:
                browser = playwright.chromium.launch(
                    headless=False,
                    args=launch_args,
                )
            except Exception as e:
                logger.error("event=foreground_bundled_chromium_failed error=%s", type(e).__name__)
                return False

        ctx_kwargs: Dict[str, Any] = {
            "locale": "zh-CN",
            "extra_http_headers": {"Accept-Language": "zh-CN,zh;q=0.9"},
            "no_viewport": True,
            "user_agent": USER_AGENT,
        }
        if storage_state_path and os.path.isfile(storage_state_path):
            from .session_transport import session_user_agent
            try:
                stored = json.loads(Path(storage_state_path).read_text(encoding="utf-8"))
                agent = session_user_agent(stored, target_url)
                if agent:
                    ctx_kwargs["user_agent"] = agent
                ctx_kwargs["storage_state"] = {key: stored.get(key, []) for key in ("cookies", "origins")}
            except (OSError, ValueError, TypeError, AttributeError):
                ctx_kwargs["storage_state"] = storage_state_path

        try:
            context = browser.new_context(**ctx_kwargs)
        except Exception:
            if not manual_login or "storage_state" not in ctx_kwargs:
                raise
            ctx_kwargs.pop("storage_state")
            context = browser.new_context(**ctx_kwargs)
        try:
            context.route("**/*.{mp4,mp3,avi,flv,mkv,wav,ogg,swf}", lambda route: route.abort())
            context.route(
                lambda url: any(bad in url.lower() for bad in ("google-analytics", "cnzz.com", "baidu.com/hm.js", "googletagmanager", "doubleclick.net")),
                lambda route: route.abort()
            )
        except Exception:
            pass
        try:
            context.add_init_script("""
                Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
                Object.defineProperty(document, 'visibilityState', { get: () => 'visible' });
                Object.defineProperty(document, 'hidden', { get: () => false });
                window.chrome = { runtime: {} };
                window.addEventListener('visibilitychange', e => e.stopImmediatePropagation(), true);
                try {
                    document.cookie = "lang=CH; path=/";
                    document.cookie = "language=CH; path=/";
                } catch (e) {}
                try {
                    const origin = window.location.protocol + "//" + window.location.host;
                    if (typeof window.urlX === 'undefined' || !window.urlX) window.urlX = origin;
                    if (typeof window.urlY === 'undefined' || !window.urlY) window.urlY = origin;
                    if (typeof window.urlZ === 'undefined' || !window.urlZ) window.urlZ = origin;
                } catch (e) {}
            """)
            if mode != "member" and "playerhk.jsp" not in target_url.lower():
                context.add_init_script(f"({_HISTORY_CHINESE_TRANSLATOR_SCRIPT})();")
        except Exception:
            pass

        is_allowed_url = _is_valid_history_url(target_url) or ("subacc.jsp" in target_url.lower()) or ("playerhk.jsp" in target_url.lower()) or ("member_tree.jsp" in target_url.lower())
        if not is_allowed_url:
            logger.warning("event=foreground_window_aborted_invalid_target_url url=%s", safe_url(target_url))
            return False

        page = context.new_page()
        try:
            page.on("dialog", lambda dialog: dialog.accept())
        except Exception:
            pass
        navigation_failed = False
        try:
            page.goto(target_url, wait_until="commit", timeout=40000)
            try:
                page.wait_for_load_state("domcontentloaded", timeout=12000)
            except Exception:
                pass
        except Exception:
            if not manual_login or page.is_closed():
                raise
            navigation_failed = True
        # An HTTP-200 empty page is not a usable viewer. Keep this browser and
        # return to the site's real entry once; never retry login or a bet here.
        if manual_login and not navigation_failed:
            try:
                blank = page.evaluate("""() => {
                    const text=(document.body?.innerText || '').trim();
                    return !text && !document.querySelector('form,input,button,frame,iframe,canvas,img,a');
                }""") is True
                if blank:
                    # 慢网环境下给页面多留 3 秒渲染时间，避免还在加载就被误判白屏跳回首页
                    try:
                        page.wait_for_timeout(3000)
                        blank = page.evaluate("""() => {
                            const text=(document.body?.innerText || '').trim();
                            return !text && !document.querySelector('form,input,button,frame,iframe,canvas,img,a');
                        }""") is True
                    except Exception:
                        pass
                if blank:
                    parts = urlsplit(target_url)
                    entry_url = f"{parts.scheme}://{parts.netloc}/"
                    if page.url != entry_url:
                        page.goto(entry_url, wait_until="domcontentloaded", timeout=15000)
                    navigation_failed = page.evaluate("""() => !(document.body?.innerText || '').trim()
                        && !document.querySelector('form,input,button,frame,iframe,canvas,img,a')""") is True
            except Exception:
                navigation_failed = True
        logger.info("event=single_foreground_window_opened url=%s", safe_url(target_url))

        # 智能判定是否被重定向至登录页（会话过期保护）
        # 严格检查：当页面或内层 Frame 跳转至 login.jsp、_login.jsp、validate_pin.jsp、accessdenied 或包含 403 登录白屏特征时，判定会话过期
        curr_u = (page.url or "").lower()
        is_expired = False
        if any(bad in curr_u for bad in ("login.jsp", "_login.jsp", "validate_pin", "accessdenied")):
            is_expired = True

        if not is_expired and page.frames:
            for f in page.frames:
                fu = (f.url or "").lower()
                if any(bad in fu for bad in ("login.jsp", "_login.jsp", "validate_pin", "accessdenied")):
                    is_expired = True
                    break

        if not is_expired:
            try:
                title_low = (page.title() or "").lower()
                if any(bad in title_low for bad in ("login", "登录", "登入")):
                    is_expired = True
                else:
                    html_low = (page.content() or "").lower()
                    if "_login.jsp" in html_low or "accessdenied" in html_low:
                        is_expired = True
            except Exception:
                pass

        if manual_login and not is_expired:
            for candidate in list(page.frames):
                try:
                    if candidate.evaluate("() => !!document.querySelector('#uid2,#pass2')") is True:
                        is_expired = True
                        break
                except Exception:
                    continue

        if is_expired and not manual_login:
            logger.warning("event=foreground_window_session_expired url=%s target=%s", safe_url(page.url), safe_url(target_url))
            if storage_state_path and os.path.isfile(storage_state_path):
                try:
                    os.remove(storage_state_path)
                except Exception:
                    pass
            return False

        # 跟单账号看盘大厅智能守卫：优先进入香港赛事盘口，锁定进入香港赛事盘口
        if mode == "member" and not manual_login and "playerhk.jsp" in target_url.lower():
            _ensure_hk_race_active(page, target_url)

        # 自动切换为简体中文并执行专业汉化（仅对非会员看盘页面生效）
        if not manual_login and mode != "member" and "playerhk.jsp" not in target_url.lower():
            _ensure_simplified_chinese(context, timeout_seconds=3.0)
        try:
            if manual_login and mode == "subhistory":
                title_text = f"子账号主界面 - {plan_name}"
            elif "subacc" in target_url.lower():
                member_display = target_member_name or target_member_code or "子账号"
                title_text = f"子账号主界面 - {member_display}"
            elif "playerhk" in target_url.lower():
                title_text = f"跟单账号 - {plan_name}"
            else:
                member_display = target_member_name or target_member_code or ""
                title_text = f"交易记录 - {member_display}" if member_display else "交易记录"
            page.evaluate(f"document.title = {json.dumps(title_text)};")
        except Exception:
            pass

        if manual_login:
            reason = "navigation_failed" if navigation_failed else "login_required" if is_expired else "view_ready"
            try:
                from .login_evidence import check_challenge, LoginEvidenceError
                check_challenge(200, page.content())
            except LoginEvidenceError:
                reason = "site_shield"
            except Exception:
                pass
            print(f"SESSION_EVENT:window_opened:{mode}:{plan_name}:{reason}", flush=True)
        else:
            print(f"SESSION_EVENT:session_opened:{mode}:{plan_name}:{safe_url(target_url)}", flush=True)
            print(f"SESSION_EVENT:login_success:{mode}:{plan_name}:{safe_url(target_url)}", flush=True)

        if keep_open:
            if mode == "member":
                try:
                    _last_nav_logout_at = [0.0]
                    def _on_member_nav(frame):
                        try:
                            fu = (frame.url or "").lower()
                            if any(bad in fu for bad in ("login.jsp", "_login.jsp", "/logout", "validate_pin", "accessdenied")):
                                now_m = time.monotonic()
                                if (now_m - _last_nav_logout_at[0]) < 25.0:
                                    return
                                _last_nav_logout_at[0] = now_m
                                logger.warning("event=member_window_logged_out plan=%s url=%s", plan_name, safe_url(frame.url))
                                print(f"SESSION_EVENT:member_window_logged_out:{plan_name}:{safe_url(frame.url)}", flush=True)
                        except Exception:
                            pass
                    page.on("framenavigated", _on_member_nav)
                except Exception:
                    pass
            _wait_until_browser_closed(
                browser,
                context,
                page,
                watch_session_path=storage_state_path if mode == "member" else "",
                recover_url=target_url if mode == "member" else "",
            )
        return True
    finally:
        _cleanly_terminate_browser(browser, context, playwright)


def _penetrate_and_get_subhistory_url(
    *,
    base_url: str,
    username: str = "",
    password: str = "",
    pin: str = "0000",
    target_member_code: str = "",
    target_member_name: str = "",
    plan_name: str = "方案",
    storage_state_path: str = "",
    load_storage_state: bool = False,
    max_retries: int = 2,
) -> Optional[str]:
    """阶段一：在后台纯无头静默环境中完成登录与会员下线穿透，提取最终交易记录 URL。"""
    playwright: Optional[Playwright] = None
    browser: Optional[Browser] = None
    context: Optional[BrowserContext] = None

    url = (base_url or "http://www.ctbwp.com").strip()
    if not url.startswith("http://") and not url.startswith("https://"):
        url = "http://" + url

    # 步骤 0：优先尝试从已保存有效会话中 0.1 秒极速直达（彻底免去重新登录）
    if storage_state_path and os.path.isfile(storage_state_path) and load_storage_state:
        try:
            cached_session = FastProtocolSession(timeout=3.5)
            if cached_session.load_from_storage_state(storage_state_path, base_url=url):
                cached_history_url = extract_member_history_url_via_protocol(
                    cached_session,
                    base_url=url,
                    target_code=target_member_code,
                    target_name=target_member_name,
                )
                if cached_history_url and _is_valid_history_url(cached_history_url):
                    logger.info("event=subhistory_cached_protocol_success url=%s", safe_url(cached_history_url))
                    return cached_history_url
        except Exception as cache_err:
            logger.warning("event=subhistory_cached_protocol_failed error=%s", type(cache_err).__name__)

    # 步骤 0.1：若无有效缓存，优先尝试纯网络协议极速发包登录（耗时仅 0.3s~0.5s！）
    if username and password:
        logger.info("event=subhistory_fast_protocol_attempt")
        try:
            proto_res = _protocol_login_with_retry(
                base_url=url,
                username=username,
                password=password,
                pin=pin,
                timeout=5.0,
            )
            if proto_res.success and proto_res.session:
                proto_history_url = extract_member_history_url_via_protocol(
                    proto_res.session,
                    base_url=url,
                    target_code=target_member_code,
                    target_name=target_member_name,
                )
                if proto_history_url and _is_valid_history_url(proto_history_url):
                    if storage_state_path:
                        proto_res.session.export_to_storage_state(storage_state_path, base_url=url)
                    logger.info("event=subhistory_fast_protocol_success url=%s", safe_url(proto_history_url))
                    return proto_history_url
                else:
                    # 选项 A 铁律：协议已成功读取下线树但确认未命中目标会员，坚决不弹窗！
                    logger.warning("event=subhistory_fast_protocol_target_not_found")
                    return None
            elif proto_res.error_message and ("密码" in proto_res.error_message or "不存在" in proto_res.error_message or "锁定" in proto_res.error_message or "盾" in proto_res.error_message):
                logger.warning("event=subhistory_fast_protocol_auth_failed")
                return None
        except Exception as proto_err:
            logger.warning("event=subhistory_fast_protocol_exception error=%s fallback_to_browser", type(proto_err).__name__)

    try:
        playwright = sync_playwright().start()
        launch_args = list(CHROME_LAUNCH_ARGS) + [
            "--disable-blink-features=AutomationControlled",
            "--window-position=50,50",
            "--window-size=1200,800",
        ]
        browser = playwright.chromium.launch(headless=True, args=launch_args)

        # 尝试使用已有 storage_state
        if load_storage_state and storage_state_path and os.path.isfile(storage_state_path):
            try:
                ctx_kwargs = {
                    "storage_state": storage_state_path,
                    "viewport": {"width": 1200, "height": 800},
                    "locale": "zh-CN",
                    "extra_http_headers": {"Accept-Language": "zh-CN,zh;q=0.9"},
                    "user_agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
                }
                context = browser.new_context(**ctx_kwargs)
                try:
                    context.add_init_script("""
                        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
                        Object.defineProperty(document, 'visibilityState', { get: () => 'visible' });
                        Object.defineProperty(document, 'hidden', { get: () => false });
                        window.chrome = { runtime: {} };
                        window.addEventListener('visibilitychange', e => e.stopImmediatePropagation(), true);
                    """)
                except Exception:
                    pass

                page = context.new_page()
                target_url = url.rstrip("/") + "/subacc.jsp"
                page.goto(target_url, wait_until="domcontentloaded", timeout=15000)

                session_valid = False
                for _ in range(15):
                    is_login = False
                    for p in context.pages:
                        for f in p.frames:
                            fu = (f.url or "").lower()
                            if "login.jsp" in fu or "_login.jsp" in fu or "validate_pin" in fu or "terms.jsp" in fu or "announcement.jsp" in fu or "_incapsula_resource" in fu:
                                is_login = True
                                break
                            try:
                                if f.evaluate("() => Boolean(document.querySelector('#uid2') || document.querySelector('#pass2') || document.querySelector('#valid'))"):
                                    is_login = True
                                    break
                            except Exception:
                                pass
                        if is_login: break
                    if is_login: break

                    curr_u = (page.url or "").lower()
                    if "/subacc.jsp" in curr_u or "/member_tree.jsp" in curr_u or "/select.jsp" in curr_u:
                        session_valid = True
                        break
                    time.sleep(0.1)

                if session_valid:
                    final_url = _resolve_target_member_history_url(
                        context,
                        target_code=target_member_code,
                        target_name=target_member_name,
                        timeout_seconds=15.0,
                    )
                    try:
                        write_storage_state(storage_state_path, context.storage_state())
                    except Exception:
                        pass
                    return final_url
                else:
                    try:
                        if os.path.exists(storage_state_path): os.remove(storage_state_path)
                    except Exception:
                        pass
            except Exception as e:
                logger.warning("event=headless_subhistory_storage_failed error=%s", type(e).__name__)
            finally:
                if context is not None:
                    try: context.close()
                    except Exception: pass
                    context = None

        # 若未从 storage_state 获取成功，且具备账号密码，无头后台跑登录流程
        if username and password:
            logger.info("event=headless_subhistory_running_full_login")
            ctx_kwargs = {
                "viewport": {"width": 1200, "height": 800},
                "locale": "zh-CN",
                "extra_http_headers": {"Accept-Language": "zh-CN,zh;q=0.9"},
                "user_agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
            }
            context = browser.new_context(**ctx_kwargs)
            try:
                context.add_init_script("""
                    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
                    Object.defineProperty(document, 'visibilityState', { get: () => 'visible' });
                    Object.defineProperty(document, 'hidden', { get: () => false });
                    window.chrome = { runtime: {} };
                    window.addEventListener('visibilitychange', e => e.stopImmediatePropagation(), true);
                """)
            except Exception:
                pass

            page = context.new_page()
            login_success = False

            for attempt in range(1, max_retries + 1):
                logger.info("event=headless_login_attempt attempt=%d/%d", attempt, max_retries)
                page.goto(url, wait_until="domcontentloaded", timeout=25000)
                flow = LoginWorkflow(page=page, config=LoginConfig(base_url=url, username=username, password=password))
                res = flow.start_login(captcha_solver=recognize_captcha)
                if not res.success:
                    time.sleep(0.15)
                    continue

                pin_frame = flow.find_pin_frame()
                if pin_frame:
                    pin_to_use = pin if (pin and pin != "0000") else "0000"
                    if len(set(pin_to_use)) == 1:
                        submit_repeated_digit_pin_by_ocr(pin_frame, pin_to_use[0], max_retries=2)
                    else:
                        submit_pin_sequence_by_ocr(pin_frame, pin_to_use, max_retries=2)

                # 条款与公告处理
                try:
                    terms_fr = find_terms_frame(context)
                    if terms_fr: click_agree_by_ocr(context, timeout_seconds=5.0)
                except Exception: pass
                try:
                    ann_fr = find_announcement_frame(context)
                    if ann_fr: click_proceed_by_ocr(context, timeout_seconds=4.0)
                except Exception: pass

                # 等待进入后台
                for _ in range(50):
                    for p in context.pages:
                        for f in p.frames:
                            fu = (f.url or "").lower()
                            if "subacc" in fu or "member_tree" in fu or "downline" in fu:
                                login_success = True
                                break
                        if login_success: break
                    if login_success: break
                    time.sleep(0.08)

                if login_success:
                    break

            if login_success:
                if storage_state_path:
                    try:
                        os.makedirs(os.path.dirname(os.path.abspath(storage_state_path)), exist_ok=True)
                        write_storage_state(storage_state_path, context.storage_state())
                    except Exception:
                        pass
                final_url = _resolve_target_member_history_url(
                    context,
                    target_code=target_member_code,
                    target_name=target_member_name,
                    timeout_seconds=15.0,
                )
                if storage_state_path:
                    try: write_storage_state(storage_state_path, context.storage_state())
                    except Exception: pass
                return final_url
            else:
                logger.warning("event=headless_subhistory_login_failed")
                print(f"SESSION_EVENT:login_failed:subhistory:{plan_name}:auth_timeout", flush=True)
                return None

    except Exception as overall_err:
        logger.warning("event=penetrate_subhistory_failed error=%s", type(overall_err).__name__)
        return None
    finally:
        if context is not None:
            try: context.close()
            except Exception: pass
        if browser is not None:
            try:
                if browser.is_connected(): browser.close()
            except Exception: pass
        if playwright is not None:
            try: playwright.stop()
            except Exception: pass
        logger.info("event=headless_penetration_cleanly_exited")

    return None


def _scrape_downline_members(
    context: BrowserContext,
    timeout_seconds: float = 25.0,
) -> list[dict[str, Any]]:
    """在后台界面中查找并提取会员下线表中的全部会员数据。"""
    logger.info("event=start_scrape_downline_members timeout=%.1f", timeout_seconds)
    
    deadline = time.monotonic() + timeout_seconds

    # 步骤 1：寻找并点击“会员下线表/Member Tree”菜单或大图标按钮（若需调出）
    while time.monotonic() < deadline:
        # 首先检查当前是否已经有页面/Frame 处于 member_tree
        target_page_found = False
        for page in list(context.pages):
            for frame in list(page.frames):
                if "member_tree" in frame.url:
                    target_page_found = True
                    break
            if target_page_found:
                break

        if not target_page_found:
            for p_idx, page in enumerate(list(context.pages)):
                for f_idx, frame in enumerate(list(page.frames)):
                    try:
                        menu_clicked = frame.evaluate(
                            """() => {
                                if (window.location && window.location.href && window.location.href.includes('member_tree')) {
                                    return false;
                                }

                                // 0. 最高优先级：原生全局 treeview 函数与 icon3 链接
                                if (typeof window.treeview === 'function') {
                                    try {
                                        window.treeview();
                                        return { clicked: true, method: 'treeview_func' };
                                    } catch (e) {}
                                }

                                const icon3 = document.querySelector('#icon3 a, li#icon3 a, a[onclick*="treeview"]');
                                if (icon3) {
                                    try {
                                        if (typeof icon3.click === 'function') icon3.click();
                                        return { clicked: true, method: 'icon3_click' };
                                    } catch (e) {}
                                }

                                // 1. 严格针对叶子或直接包含文本的元素（避免匹配包含大量子节点的容器如 div#right_part）
                                const candidates = Array.from(document.querySelectorAll('a, button, li, span, b, td, p'));
                                for (const el of candidates) {
                                    if (el.children.length > 2) continue;
                                    const text = (el.innerText || el.textContent || '').trim();
                                    if (/^(会员下线表|會員下線表|member\\s*tree|membertree)$/i.test(text)) {
                                        const clickable = el.closest('a, button, [onclick]') || el;
                                        if (typeof clickable.click === 'function') clickable.click();
                                        return { clicked: true, method: 'exact_leaf_text', text };
                                    }
                                }

                                return false;
                            }"""
                        )
                        if menu_clicked:
                            logger.info("event=downline_menu_clicked_for_scrape frame_url=%s", safe_url(frame.url))
                            time.sleep(0.1)
                            break
                    except Exception:
                        continue

            # 若点击后未弹出新页面，进行当前页面直达导航兜底（带上当前 Cookie/Session）
            member_tree_opened = any("member_tree" in f.url for p in context.pages for f in p.frames)
            if not member_tree_opened and len(context.pages) > 0:
                try:
                    main_p = context.pages[0]
                    if "subacc" in main_p.url:
                        logger.info("event=navigating_direct_to_member_tree")
                        main_p.goto("https://www.ctb988.com/member/member_tree.jsp", timeout=8000)
                        time.sleep(0.2)
                except Exception as nav_err:
                    logger.warning("event=direct_nav_failed error=%s", type(nav_err).__name__)

        # 步骤 2：在所有 Frame 中检测并提取真实会员数据（优先精准适配 member_tree.jsp 的 div 模拟表格与 table 表格）
        for page in list(context.pages):
            for frame in list(page.frames):
                try:
                    extracted = frame.evaluate(
                        """() => {
                            // A. 优先精准适配 member_tree.jsp 的 div 模拟表格架构
                            const allMemberDivs = Array.from(document.querySelectorAll('div[name="combinedDiv"]'));
                            const validDivs = (allMemberDivs.length > 0 ? allMemberDivs : Array.from(document.querySelectorAll('div[userid]'))).filter(d => !d.closest('#mainTemplate') && d.getAttribute('userid'));
                            if (validDivs.length > 0) {
                                const items = [];
                                const seenCodes = new Set();
                                for (const div of validDivs) {
                                    const code = (div.getAttribute('userid') || (div.querySelector('#userID, .dataSecondUserId') ? div.querySelector('#userID, .dataSecondUserId').innerText : '')).trim();
                                    if (!code || seenCodes.has(code)) continue;
                                    seenCodes.add(code);

                                    const nameEl = div.querySelector('#userName, [name="firstGroupLi"], .cate_pl');
                                    let name = nameEl ? nameEl.innerText.trim() : code;
                                    name = name.replace(/^PL[▶\\s]*/i, '').replace(/[▶]/g, '').trim() || code;

                                    const plsEl = div.querySelector('#pls span, #pls, .dataSecondPl:last-child');
                                    const plRaw = plsEl ? plsEl.innerText.trim() : '$0.00';
                                    const isNeg = plRaw.includes('(') || plRaw.includes('-');
                                    const cleanAmtMatch = plRaw.match(/[\\d,]+\\.\\d{2}/);
                                    const cleanAmt = cleanAmtMatch ? cleanAmtMatch[0].replace(/,/g, '') : "0.00";
                                    const pl = isNeg ? `-${cleanAmt}` : `${cleanAmt}`;
                                    const plClass = isNeg ? "color:#d32f2f !important; font-weight:normal;" : "color:#1c1c1e; font-weight:normal;";

                                    const statusEl = div.querySelector('#status, .dataSecondStatus span');
                                    let status = "开启";
                                    let statusClass = "pill-green";
                                    if (statusEl) {
                                        const sc = statusEl.className || '';
                                        if (/lock/i.test(sc)) {
                                            status = "锁定";
                                            statusClass = "pill-gray";
                                        } else if (/suspend|close|inactive/i.test(sc)) {
                                            status = "限制";
                                            statusClass = "pill-gray";
                                        } else {
                                            status = "开启";
                                            statusClass = "pill-green";
                                        }
                                    }

                                    items.push({
                                        id: `m_${items.length + 1}`,
                                        code,
                                        name,
                                        pl,
                                        plClass,
                                        status,
                                        statusClass,
                                    });
                                }
                                if (items.length > 0) return items;
                            }

                            // B. 兼容标准 table 结构
                            const tables = Array.from(document.querySelectorAll('table'));
                            for (const tbl of tables) {
                                const rows = Array.from(tbl.querySelectorAll('tr'));
                                if (rows.length < 2) continue;
                                const fullText = tbl.innerText || tbl.textContent || '';

                                // 严格排除左侧树状菜单导航！
                                if (/\[AG\]|\[SUB\]|Change Password|Logout|PT List/i.test(fullText)) continue;
                                if (!/会员|下线|账号|帐号|信用|额度|盈亏|用戶ID|用户ID|我的输赢|我的輸贏|會員|下線|帳號|用戶|額度|盈虧|account|member|downline|credit|balance|p\/?l|profit|status/i.test(fullText)) continue;

                                let nameCol = -1;
                                let codeCol = -1;
                                let plCol = -1;
                                let statusCol = -1;
                                let headerRowsCount = 0;

                                for (let r = 0; r < Math.min(4, rows.length); r++) {
                                    const rowText = rows[r].innerText || rows[r].textContent || '';
                                    if (/名字|姓名|Name|用户ID|用戶ID|User\s*ID|帐号|账号|货币|貨幣|状况|狀況|status|信用|输赢|輸贏|Win\/?Loss|盈亏|Profit\s*\/\s*Loss/i.test(rowText)) {
                                        headerRowsCount = Math.max(headerRowsCount, r + 1);
                                        const cells = Array.from(rows[r].querySelectorAll('th, td')).map(c => (c.innerText || c.textContent || '').trim());
                                        for (let c = 0; c < cells.length; c++) {
                                            const t = cells[c];
                                            if (/^名字$|^姓名$|^Name$/i.test(t)) nameCol = c;
                                            else if (/用户ID|用戶ID|User\s*ID|帐号|账号|会员号|會員號|帳號|account|username/i.test(t)) codeCol = c;
                                            else if (/我的输赢|我的輸贏|Win\/?Loss|输赢|輸贏|盈亏|盈虧|Profit\s*\/\s*Loss|Profit|Loss/i.test(t)) plCol = c;
                                            else if (/^状况$|^狀況$|状态|狀態|status/i.test(t)) statusCol = c;
                                        }
                                    }
                                }

                                if (headerRowsCount === 0) headerRowsCount = 1;

                                const items = [];
                                for (let r = headerRowsCount; r < rows.length; r++) {
                                    const cells = Array.from(rows[r].querySelectorAll('td'));
                                    if (cells.length < 2) continue;
                                    const rowText = (rows[r].innerText || rows[r].textContent || '').trim();
                                    if (/合计|总计|页次|Note\s*\//i.test(rowText)) continue;

                                    let code = "";
                                    if (codeCol !== -1 && cells[codeCol]) {
                                        code = (cells[codeCol].innerText || cells[codeCol].textContent || '').trim();
                                    } else {
                                        for (let c = 0; c < Math.min(3, cells.length); c++) {
                                            const ct = (cells[c].innerText || cells[c].textContent || '').trim().replace(/^PL[▶\s]*/i, '').replace(/[▶]/g, '').trim();
                                            if (/^[a-zA-Z0-9_]{3,20}$/.test(ct) && !/^(HK|USD|RMB|开启|锁定|限制)$/i.test(ct)) {
                                                code = ct;
                                                break;
                                            }
                                        }
                                    }
                                    if (!code || /合计|总计|页次|Note/i.test(code)) continue;

                                    let name = "";
                                    if (nameCol !== -1 && cells[nameCol]) {
                                        name = (cells[nameCol].innerText || cells[nameCol].textContent || '').trim();
                                        name = name.replace(/^PL[▶\s]*/i, '').replace(/[▶]/g, '').trim();
                                    } else {
                                        const c0 = (cells[0].innerText || cells[0].textContent || '').trim().replace(/^PL[▶\s]*/i, '').replace(/[▶]/g, '').trim();
                                        if (c0 && c0 !== code) name = c0;
                                    }
                                    if (!name) name = code;

                                    let plRaw = "";
                                    if (plCol !== -1 && cells[plCol]) {
                                        plRaw = (cells[plCol].innerText || cells[plCol].textContent || '').trim();
                                    } else {
                                        for (let c = 2; c < cells.length; c++) {
                                            const ct = (cells[c].innerText || '').trim();
                                            if (ct.includes('$') || /[\d,]+\.\d{2}/.test(ct) || /\([\d,.]+\)/.test(ct)) {
                                                plRaw = ct;
                                            }
                                        }
                                    }

                                    const isNeg = plRaw.includes('(') || plRaw.includes('-');
                                    const cleanAmtMatch = plRaw.match(/[\d,]+\.\d{2}/);
                                    const cleanAmt = cleanAmtMatch ? cleanAmtMatch[0].replace(/,/g, '') : "0.00";
                                    const pl = isNeg ? `-${cleanAmt}` : `${cleanAmt}`;
                                    const plClass = isNeg ? "color:#d32f2f !important; font-weight:normal;" : "color:#1c1c1e; font-weight:normal;";

                                    let status = "开启";
                                    let statusClass = "pill-green";
                                    let foundStatusCell = (statusCol !== -1 && cells[statusCol]) ? cells[statusCol] : null;
                                    if (!foundStatusCell) {
                                        for (let c = 0; c < cells.length; c++) {
                                            const inner = (cells[c].innerText || cells[c].innerHTML || '').trim();
                                            if (/开启|開啟|锁定|鎖定|限制|lock|active|limit/i.test(inner)) {
                                                foundStatusCell = cells[c];
                                                break;
                                            }
                                        }
                                    }
                                    if (foundStatusCell) {
                                        const statusHtml = foundStatusCell.innerHTML || '';
                                        const statusText = (foundStatusCell.innerText || '').trim();
                                        if (/锁|鎖|lock/i.test(statusHtml + statusText)) {
                                            status = "锁定";
                                            statusClass = "pill-gray";
                                        } else if (/限|limit/i.test(statusHtml + statusText)) {
                                            status = "限制";
                                            statusClass = "pill-gray";
                                        } else {
                                            status = "开启";
                                            statusClass = "pill-green";
                                        }
                                    }

                                    items.push({
                                        id: `m_${items.length + 1}`,
                                        code,
                                        name,
                                        pl,
                                        plClass,
                                        status,
                                        statusClass,
                                    });
                                }

                                if (items.length > 0) return items;
                            }
                            return null;
                        }"""
                    )
                    if extracted and isinstance(extracted, list) and len(extracted) > 0:
                        logger.info("event=downline_members_extracted count=%d", len(extracted))
                        return extracted
                except Exception:
                    continue
        time.sleep(0.2)

    logger.info("event=scrape_downline_members_finished count=0")
    return []


def _wait_indefinitely(page: Page) -> None:
    """阻塞等待，直到用户手动关闭该浏览器页面。向后兼容包装函数。"""
    try:
        while not page.is_closed():
            time.sleep(0.5)
    except Exception:
        pass


def main() -> None:
    def _sig_handler(sig, frame):
        logger.info("event=signal_received sig=%s", sig)
        sys.exit(0)

    try:
        signal.signal(signal.SIGTERM, _sig_handler)
        signal.signal(signal.SIGINT, _sig_handler)
    except Exception:
        pass

    parser = argparse.ArgumentParser(description="快速协议登录，并按需打开已登录的操作窗口")
    parser.add_argument("--mode", choices=["member", "subhistory", "fetch_members", "fetch_history"], default="member", help="工作模式")
    parser.add_argument("--url", default="http://www.ctbwp.com", help="目标网址")
    parser.add_argument("--username", default="", help="账号")
    parser.add_argument("--password", default="", help="密码")
    parser.add_argument("--pin", default="0000", help="PIN码")
    parser.add_argument("--credentials-stdin", action="store_true", help="从标准输入读取一行 JSON 凭证")
    parser.add_argument("--target-code", default="", help="跟投目标会员号")
    parser.add_argument("--target-name", default="", help="跟投目标会员名")
    parser.add_argument("--plan-name", default="方案", help="方案名称")
    parser.add_argument("--developer-mode", action="store_true", help="启用开发者调试日志")
    parser.add_argument("--log-file", default="", help="日志输出文件路径")
    parser.add_argument("--headless", action="store_true", help="以无头纯后台静默模式运行")
    parser.add_argument("--visible-first", action="store_true", help="先打开只读会员网页，登录失效时保留现场")
    parser.add_argument("--downline", action="store_true", help="打开子账号会员下线表界面")
    parser.add_argument("--storage-state", default="", help="会话存储状态文件路径")
    parser.add_argument("--load-storage-state", action="store_true", help="加载已保存的会话状态直接直达界面")
    parser.add_argument("--max-retries", type=int, default=2, help="验证码与登录失败最大重试次数")
    parser.add_argument("--window-position", default="", help="窗口屏幕坐标 x,y")
    parser.add_argument("--race-type", default="", help="赛事类型代码，如 3H (跑马地/香港)")
    parser.add_argument("--race-date", default="", help="赛事日期，格式 DD-MM-YYYY")
    args = parser.parse_args()

    if args.credentials_stdin:
        if args.username or args.password or args.pin != "0000":
            parser.error("标准输入凭证模式不能同时使用命令行凭证参数")
        try:
            line = sys.stdin.readline(65537)
            if len(line) > 65536:
                raise ValueError("credential input too long")
            credentials = json.loads(line)
            if not isinstance(credentials, dict) or not all(
                isinstance(credentials.get(field), str) for field in ("username", "password", "pin")
            ):
                raise ValueError("invalid credential fields")
        except (ValueError, UnicodeError):
            parser.error("标准输入凭证格式无效")
        args.username = credentials["username"]
        args.password = credentials["password"]
        args.pin = credentials["pin"]

    if args.developer_mode or args.log_file:
        try:
            log_path = Path(args.log_file) if args.log_file else None
            configure_developer_logging(log_path)
        except Exception:
            pass

    kwargs = {
        "mode": args.mode,
        "base_url": args.url,
        "username": args.username,
        "password": args.password,
        "pin": args.pin,
        "target_member_code": args.target_code,
        "target_member_name": args.target_name,
        "plan_name": args.plan_name,
        "keep_open": False if (args.headless or args.mode in ("fetch_members", "fetch_history")) else True,
    }
    if args.visible_first:
        kwargs["visible_first"] = True
    if getattr(args, "downline", False):
        kwargs["downline"] = True
    if args.race_type:
        kwargs["race_type"] = args.race_type
    if args.race_date:
        kwargs["race_date"] = args.race_date
    if args.headless:

        kwargs["headless"] = True
    if args.storage_state:
        kwargs["storage_state_path"] = args.storage_state
    if args.load_storage_state:
        kwargs["load_storage_state"] = True
    if args.max_retries != 2:
        kwargs["max_retries"] = args.max_retries
    if args.window_position:
        kwargs["window_position"] = args.window_position

    return open_chrome_session(**kwargs)


if __name__ == "__main__":
    _res = False
    try:
        _res = main()
    finally:
        try:
            import os
            os._exit(0 if _res else 1)
        except Exception:
            sys.exit(0 if _res else 1)
