"""打开共享目标会员的独立 Chrome 浏览器窗口（带完整地址栏、防休眠保活与新通行证实时热同步自愈）。"""

from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

from .chrome_workflow import CHROME_LAUNCH_ARGS, get_chrome_executable, _get_fallback_browser_executables


def _normalize_site_cookies(ck_list):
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


def _extract_jsid(ck_list) -> str:
    if not isinstance(ck_list, list):
        return ""
    for item in ck_list:
        if isinstance(item, dict) and str(item.get("name") or "").upper() == "JSESSIONID" and item.get("value"):
            return str(item.get("value"))
    return ""


def _is_on_login(target_page) -> bool:
    if target_page is None or target_page.is_closed():
        return False
    for frame in list(target_page.frames):
        try:
            fu = (frame.url or "").lower()
            if any(bad in fu for bad in ("login.jsp", "_login.jsp", "/logout", "validate_pin", "accessdenied")):
                return True
            if frame.evaluate("() => !!document.querySelector('#uid2,#pass2,input[name=\"uid2\"],input[name=\"pass2\"]')") is True:
                return True
        except Exception:
            continue
    return False


def main() -> int:
    raw = sys.stdin.readline()
    if not raw:
        return 1
    payload = json.loads(raw)
    target_url = str(payload.get("url") or "").strip()
    storage_state_raw = payload.get("storageState") or ""
    watch_session_path = str(payload.get("watchSessionPath") or "").strip()
    if not target_url or not storage_state_raw:
        return 1
    storage_state = json.loads(storage_state_raw) if isinstance(storage_state_raw, str) else storage_state_raw
    parsed = urlparse(target_url)
    _ = f"{parsed.scheme}://{parsed.netloc}" if parsed.scheme and parsed.netloc else ""

    chrome_path = get_chrome_executable()
    with sync_playwright() as pw:
        launch_args = [
            arg for arg in CHROME_LAUNCH_ARGS
            if not arg.startswith("--app=")
            and not arg.startswith("--remote-debugging-port=")
            and not arg.startswith("--window-size=")
            and not arg.startswith("--window-position=")
        ] + ["--lang=zh-CN", "--window-size=1060,800"]
        browser = None
        candidates = ([chrome_path] if chrome_path else []) + _get_fallback_browser_executables()
        for exec_path in candidates:
            try:
                browser = pw.chromium.launch(headless=False, executable_path=exec_path, args=launch_args)
                if browser is not None:
                    break
            except Exception:
                browser = None
        if browser is None:
            browser = pw.chromium.launch(headless=False, args=launch_args)
        context = browser.new_context(storage_state=storage_state, no_viewport=True, locale="zh-CN")
        page = context.pages[0] if context.pages else context.new_page()
        try:
            page.goto(target_url, wait_until="domcontentloaded", timeout=20000)
        except Exception:
            pass

        last_mtime = 0.0
        if watch_session_path and os.path.isfile(watch_session_path):
            try:
                last_mtime = os.path.getmtime(watch_session_path)
            except OSError:
                pass
        latest_cookies = storage_state.get("cookies") if isinstance(storage_state, dict) else []
        last_sync_at = time.monotonic()
        last_recover_at = 0.0
        last_keepwarm_at = time.monotonic()

        while browser.is_connected():
            try:
                active_pages = [p for p in list(context.pages) if not p.is_closed()]
                if not active_pages:
                    break
                cur_page = page if (page is not None and not page.is_closed()) else active_pages[0]
            except Exception:
                break

            now_mono = time.monotonic()

            # 1) 实时同步上传端推送的新通行证并在掉回登录页时清旧换新自动恢复
            if (now_mono - last_sync_at) >= 2.0:
                last_sync_at = now_mono
                try:
                    file_updated = False
                    if watch_session_path and os.path.isfile(watch_session_path):
                        cur_mtime = os.path.getmtime(watch_session_path)
                        if cur_mtime > last_mtime:
                            last_mtime = cur_mtime
                            stored = json.loads(Path(watch_session_path).read_text(encoding="utf-8"))
                            cks = _normalize_site_cookies(stored.get("cookies") if isinstance(stored, dict) else None)
                            if cks:
                                latest_cookies = cks
                                file_updated = True

                    hit_login = _is_on_login(cur_page)
                    if file_updated and isinstance(latest_cookies, list) and latest_cookies:
                        new_jsid = _extract_jsid(latest_cookies)
                        cur_jsid = _extract_jsid(context.cookies())
                        if hit_login or (new_jsid and new_jsid != cur_jsid):
                            try:
                                context.clear_cookies()
                            except Exception:
                                pass
                        context.add_cookies(latest_cookies)

                    if hit_login and isinstance(latest_cookies, list) and latest_cookies and (now_mono - last_recover_at) >= 8.0:
                        last_recover_at = now_mono
                        try:
                            context.clear_cookies()
                        except Exception:
                            pass
                        context.add_cookies(latest_cookies)
                        cur_page.goto(target_url, wait_until="domcontentloaded", timeout=15000)
                except Exception:
                    pass

            # 2) 每 90 秒窗口内静默轻量保活，不刷新 DOM、不闪屏
            if (now_mono - last_keepwarm_at) >= 90.0:
                last_keepwarm_at = now_mono
                try:
                    if not _is_on_login(cur_page):
                        cur_page.evaluate("() => fetch(location.origin + '/datastore', { credentials: 'include', cache: 'no-store' }).catch(() => null)")
                except Exception:
                    pass

            try:
                cur_page.wait_for_timeout(400)
            except Exception:
                time.sleep(0.4)

        try:
            browser.close()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
