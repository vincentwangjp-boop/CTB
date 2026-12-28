"""纯网络协议极速读取目标会员交易记录模块。

根据老细明确指示：“唔好调用浏览器，用网站网页协议，你可以读取目标会员交易记录网页源码文件”。
本模块彻底告别 Playwright 与 Chromium 浏览器，
通过纯 HTTP 协议（FastProtocolSession）直接拉取目标会员交易记录 HTML 源码，
并调用经过严格核验的 trans_history.parse_history_html 解析为结构化数据，
持续扫描复用同源连接，每次重新读取页面；实际耗时取决于网站响应。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
import os
import re
import sys
import time
import urllib.parse
from datetime import datetime
from typing import Any, Dict, Optional
from pathlib import Path

from .developer_logging import configure_developer_logging, get_logger, safe_url
from .fast_protocol import (
    FastProtocolSession,
    extract_member_history_url_via_protocol,
    protocol_login,
    write_storage_state,
)
from .trans_history import parse_history_html
from .history_validation import validated_history_snapshot
from .own_read_session import OwnReadSession as TargetReadSession

logger = get_logger("direct_history")


def close_target_reader(reader_state):
    cached = reader_state.pop("current", None)
    if cached:
        close = getattr(cached["session"], "close", None)
        if callable(close):
            close()


def _matches_target_history_url(candidate, base_url, target):
    if not isinstance(candidate, str):
        return False
    try:
        actual, expected = urllib.parse.urlsplit(candidate), urllib.parse.urlsplit(base_url)
        return bool(target and (actual.scheme, actual.netloc) == (expected.scheme, expected.netloc)
                    and not actual.username and not actual.password and not actual.fragment
                    and actual.path.endswith("history.jsp")
                    and urllib.parse.parse_qs(actual.query).get("uid") == [target])
    except (TypeError, ValueError):
        return False


def _target_route_path(storage_state, base_url, username, target, name):
    if not storage_state or not username or not target:
        return None
    origin = urllib.parse.urlsplit(base_url)
    key = hashlib.sha256(json.dumps([origin.scheme, origin.netloc, username, target, name],
                                   ensure_ascii=False).encode("utf-8")).hexdigest()
    return Path(str(storage_state) + ".target-" + key + ".json")


def _load_target_route(route_path, base_url, target):
    if route_path is None:
        return None
    try:
        if route_path.stat().st_size > 8192:
            return None
        route = json.loads(route_path.read_text(encoding="utf-8"))
        if (isinstance(route, dict) and route.get("version") == 1
                and _matches_target_history_url(route.get("url"), base_url, target)):
            return route["url"]
    except (OSError, ValueError, TypeError):
        pass
    return None


def _save_target_route(route_path, history_url, base_url, target):
    # Store only a verified address. No portfolio, amount, or snapshot is cached.
    if route_path is None or _load_target_route(route_path, base_url, target) == history_url:
        return
    try:
        write_storage_state(str(route_path), {"version": 1, "url": history_url})
    except OSError:
        pass  # The read remains valid if the optional route cache cannot be saved.


_INRUNNING_DIAG_LAST: Dict[tuple, float] = {}
_INRUNNING_DIAG_COUNT = 0
_INRUNNING_DIAG_MAX = 20
_INRUNNING_DIAG_COOLDOWN = 60.0
_INRUNNING_MARKERS_RE = re.compile(
    r"row_livebet|row_liveeat|live_txn|L\s*(?:赌|賭|吃|BET|EAT)|走地|inrunning|tbl_sum_[^\"'>\s]*_live",
    re.IGNORECASE,
)


def _maybe_capture_inrunning_diagnostic(content: bytes, target: str, parsed: Optional[Dict[str, Any]], final_url: str) -> None:
    """只读诊断：在未结算页出现走地标记或解析不完整时保存精简诊断日志与原始HTML样本，不改变任何业务逻辑。"""
    global _INRUNNING_DIAG_COUNT
    try:
        if not content or len(content) < 2000 or _INRUNNING_DIAG_COUNT >= _INRUNNING_DIAG_MAX:
            return
        html = content.decode("utf-8", errors="ignore")
        low = html.lower()
        if "login.jsp" in str(final_url).lower() or "accessdenied" in low or "已在别处登录" in html or "已在別處登入" in html:
            return
        matches = list(_INRUNNING_MARKERS_RE.finditer(html))
        kind = "live_marker" if matches else ("incomplete" if parsed is None else "")
        if not kind:
            return
        now = time.time()
        key = (str(target or ""), kind)
        if now - _INRUNNING_DIAG_LAST.get(key, 0.0) < _INRUNNING_DIAG_COOLDOWN:
            return
        _INRUNNING_DIAG_LAST[key] = now
        _INRUNNING_DIAG_COUNT += 1

        logs_dir = Path(__file__).resolve().parent.parent / "logs"
        logs_dir.mkdir(parents=True, exist_ok=True)
        ts_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        ts_file = datetime.now().strftime("%Y%m%d_%H%M%S")

        raw_parsed = parsed
        if raw_parsed is None:
            try:
                raw_parsed = parse_history_html(html, member_code=str(target or ""))
            except Exception as exc:
                raw_parsed = {"warnings": [f"parse_exception:{exc}"], "detailRows": [], "unrecognized": []}

        detail_rows = raw_parsed.get("detailRows") or []
        ir_rows = [r for r in detail_rows if "走地" in str(r.get("play") or "")]
        table_ids = re.findall(r'<table[^>]*\bid=["\']([^"\']+)["\']', html, re.IGNORECASE)
        snippets = []
        seen_pos = []
        for m in matches:
            pos = m.start()
            if any(abs(pos - p) < 400 for p in seen_pos):
                continue
            seen_pos.append(pos)
            s = max(0, pos - 300)
            e = min(len(html), pos + 900)
            snippets.append(f"[match={m.group(0)!r}@{pos}] " + " ".join(html[s:e].split()))
            if len(snippets) >= 6:
                break

        entry = {
            "ts": ts_str,
            "kind": kind,
            "target": target,
            "url": safe_url(final_url),
            "htmlLen": len(html),
            "validatedOk": parsed is not None,
            "detailRows": len(detail_rows),
            "inrunningRows": len(ir_rows),
            "warnings": (raw_parsed.get("warnings") or [])[:20],
            "unrecognizedCount": len(raw_parsed.get("unrecognized") or []),
            "tableIds": table_ids[:40],
            "inrunningSample": [
                {
                    "section": r.get("section"), "date": r.get("date"), "race": r.get("race"),
                    "horse": r.get("horse"), "play": r.get("play"), "direction": r.get("direction"),
                    "directionRaw": r.get("directionRaw"), "winAmount": r.get("winAmount"),
                    "placeAmount": r.get("placeAmount"), "tableId": r.get("tableId"),
                }
                for r in ir_rows[:10]
            ],
            "snippets": snippets,
        }
        diag_log = logs_dir / "inrunning_diag.log"
        with diag_log.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry, ensure_ascii=False) + "\n")

        samples_dir = logs_dir / "inrunning_samples"
        samples_dir.mkdir(parents=True, exist_ok=True)
        safe_target = re.sub(r"[^A-Za-z0-9_-]+", "_", str(target or "unknown"))[:32]
        sample_path = samples_dir / f"sample_{safe_target}_{kind}_{ts_file}.html"
        sample_path.write_bytes(content)
        existing = sorted(samples_dir.glob("sample_*.html"), key=lambda p: p.stat().st_mtime, reverse=True)
        for old in existing[5:]:
            try:
                old.unlink()
            except OSError:
                pass
    except Exception:
        pass


def _read_history_page(session, history_url, base_url, target, name):
    if not _matches_target_history_url(history_url, base_url, target):
        return {"ok": False, "error": "target_member_mismatch"}
    status, content, final_url = session.get(history_url)
    if status != 200 or not content:
        return {"ok": False, "error": f"http_status_{status}"}
    if not _matches_target_history_url(final_url, base_url, target):
        return {"ok": False, "error": "target_member_mismatch"}
    try:
        parsed = validated_history_snapshot(content, target, name, parser=parse_history_html)
    except Exception:
        parsed = None
    _maybe_capture_inrunning_diagnostic(content, target, parsed, final_url)
    if parsed is None:
        # 登录页/被拒页（网站返回 200 但是登录跳转）要标成会话过期，好触发重新登录；
        # 其他“解析不完整”不算会话问题，避免每轮都白登录一次。
        try:
            html_low = content.decode("utf-8", "ignore").lower()
        except Exception:
            html_low = ""
        if "已在别处登录" in html_low or "別處登入" in html_low or "已在別處登入" in html_low:
            # 网站单会话限制：别处已登录时不要强行再登（会互相踢），交给上层退避重试。
            return {"ok": False, "error": "session_displaced"}
        if "login.jsp" in str(final_url).lower() or "accessdenied" in str(final_url).lower() \
                or "accessdenied" in html_low or len(content) < 2000:
            if os.environ.get("CTB988_DEBUG_LOGIN"):
                print("DEBUG:expired final=%r len=%d head=%r" % (final_url, len(content), html_low[:120]), file=sys.stderr, flush=True)
            return {"ok": False, "error": "session_expired"}
        return {"ok": False, "error": "history_snapshot_incomplete"}
    return {"ok": True, "snapshot": parsed, "content": content}


def fetch_target_member_history_direct(
    url: str,
    username: str,
    password: str,
    pin: str,
    target_code: str,
    target_name: str = "",
    storage_state_path: str = "",
    plan_name: str = "方案",
    save_html_path: str = "",
    reader_state: Optional[Dict[str, Any]] = None,
    include_record_tables: bool = False,
) -> Dict[str, Any]:
    """通过纯协议拉取目标会员交易记录并解析，全程零浏览器启动。"""
    base_url = url.rstrip("/")
    clean_target = (target_code or "").replace("会员", "").replace("會員", "").replace("*", "").strip()
    route_path = _target_route_path(storage_state_path, base_url, username, clean_target, target_name)
    def session_version():
        try:
            stat = os.stat(storage_state_path)
            return (stat.st_mtime_ns, stat.st_size)
        except OSError:
            return None

    identity = (base_url, username, target_code, target_name, storage_state_path, session_version())
    # Cache only a fully validated successful reader, never a business snapshot.
    # Popping first ensures any failed/partial/redirected read retires the cache.
    cached = reader_state.pop("current", None) if reader_state is not None else None
    reusable = cached is not None and cached["identity"] == identity
    if cached and not reusable:
        close_target_reader({"current": cached})
    factory = TargetReadSession if reader_state is not None else FastProtocolSession
    session = cached["session"] if reusable else factory(timeout=10.0)
    if reader_state is not None:
        origin = urllib.parse.urlsplit(base_url)
        session.origin = (origin.scheme, origin.netloc)
    history_url: Optional[str] = cached["url"] if reusable else None
    read_result = None

    try:
        # 1. 优先尝试从 storage_state 载入已有的已认证 Cookie
        has_loaded_session = False
        if not reusable and storage_state_path and os.path.isfile(storage_state_path):
            has_loaded_session = session.load_from_storage_state(storage_state_path, base_url)

        # 网站语言是会话级的：先访问 subacc.jsp?lang=CH，后续 history.jsp 才会是中文版。
        if has_loaded_session:
            try:
                session.get(base_url.rstrip("/") + "/subacc.jsp?lang=CH")
            except Exception:
                pass

        if has_loaded_session:
            saved_url = _load_target_route(route_path, base_url, clean_target)
            if saved_url:
                candidate = _read_history_page(session, saved_url, base_url, clean_target, target_name)
                if candidate["ok"]:
                    history_url, read_result = saved_url, candidate
                else:
                    # Re-discover a changed/expired route without publishing the
                    # failed page or treating it as a zero amount.
                    try:
                        route_path.unlink()
                    except OSError:
                        pass
            if not history_url:
                history_url = extract_member_history_url_via_protocol(session, base_url, target_code, target_name)

        # An expired session follows the original login and exact target lookup.
        if not history_url and username and password:
            logger.info("event=direct_history_relogin")
            if os.environ.get("CTB988_DEBUG_LOGIN"):
                print("DEBUG:primary_login history_url=%r reusable=%r" % (history_url, reusable), file=sys.stderr, flush=True)
            login_res = protocol_login(base_url=base_url, username=username, password=password, pin=pin,
                                       is_sub=True, verify_final_page=False)
            if not login_res.success or not login_res.session:
                from .login_evidence import MANUAL_LOGIN_REASONS
                reason = getattr(login_res, "error_message", "") or "login_failed"
                if reason not in MANUAL_LOGIN_REASONS and reason != "login_connection_failed":
                    reason = "login_failed"
                return {"ok": False, "error": reason}
            if login_res.success and login_res.session:
                if reader_state is not None:
                    # Login keeps its existing transport; only subsequent reads reuse sockets.
                    session.cookie_jar = login_res.session.cookie_jar
                    agent = getattr(login_res.session, "user_agent", None)
                    if isinstance(agent, str):
                        session.user_agent = agent
                else:
                    session = login_res.session
                if storage_state_path and login_res.cookies:
                    try:
                        write_storage_state(storage_state_path, {"cookies": login_res.cookies, "origins": []})
                    except Exception:
                        pass
                try:
                    print(f"SESSION_EVENT:login_success:fetch_history:{plan_name}:{username}", flush=True)
                except Exception:
                    pass
                history_url = extract_member_history_url_via_protocol(session, base_url, target_code, target_name)

        if not history_url:
            return {"ok": False, "error": "target_member_history_url_not_found"}

        if read_result is None:
            read_result = _read_history_page(session, history_url, base_url, clean_target, target_name)
        if not read_result["ok"] and username and password \
                and read_result.get("error") in ("session_expired", "target_member_history_url_not_found"):
            # 缓存地址读到登录页/空页时，说明会话已过期：强制重新登录一次再读，
            # 否则会一直卡在 history_snapshot_incomplete。
            try:
                logger.info("event=direct_history_relogin_after_failed_read reason=%s", read_result.get("error"))
                if os.environ.get("CTB988_DEBUG_LOGIN"):
                    print("DEBUG:fallback_login reason=%r" % (read_result.get("error"),), file=sys.stderr, flush=True)
                login_res = protocol_login(base_url=base_url, username=username, password=password, pin=pin,
                                           is_sub=True, verify_final_page=False)
                if login_res.success and login_res.session:
                    if reader_state is not None:
                        session.cookie_jar = login_res.session.cookie_jar
                        agent = getattr(login_res.session, "user_agent", None)
                        if isinstance(agent, str):
                            session.user_agent = agent
                    else:
                        session = login_res.session
                    # 不在这里回写会话文件：回写会改变身份指纹，导致下一轮又重建会话、
                    # 再登录一次。新 Cookie 只留在内存，文件留待真正重新登录时更新。
                    try:
                        print(f"SESSION_EVENT:login_success:fetch_history:{plan_name}:{username}", flush=True)
                    except Exception:
                        pass
                    try:
                        route_path.unlink()
                    except OSError:
                        pass
                    retry_url = extract_member_history_url_via_protocol(session, base_url, target_code, target_name)
                    if retry_url:
                        retry = _read_history_page(session, retry_url, base_url, clean_target, target_name)
                        if retry["ok"]:
                            history_url, read_result = retry_url, retry
            except Exception:
                pass
        if not read_result["ok"]:
            return read_result
        content, parsed = read_result["content"], read_result["snapshot"]

        html_text = content.decode("utf-8", errors="ignore")
        if include_record_tables:
            from .shared_source import record_tables, sanitize_record_html
            parsed["recordTables"] = record_tables(html_text)
            record_html = sanitize_record_html(html_text)
            if record_html:
                parsed["recordHtml"] = record_html

        # Raw HTML is an explicitly requested artifact, never a default diagnostic log.
        if save_html_path:
            os.makedirs(os.path.dirname(os.path.abspath(save_html_path)), exist_ok=True)
            with open(save_html_path, "w", encoding="utf-8") as f:
                f.write(html_text)

        detail_rows = parsed.get("detailRows", [])
        if not reusable:
            _save_target_route(route_path, history_url, base_url, clean_target)

        if reader_state is not None:
            reader_state["current"] = {"identity": identity,
                                       "session": session, "url": history_url}
            if include_record_tables:
                from .shared_record_navigation import RecordNavigation
                navigation = reader_state.setdefault("record_navigation", RecordNavigation())
                parsed["recordControls"] = navigation.controls(html_text, history_url, base_url, clean_target)

        return {
            "ok": True,
            "planName": plan_name,
            "memberCode": target_code,
            "url": history_url,
            "htmlLength": len(html_text),
            "snapshot": parsed,
            "unsettledCount": len(detail_rows),
        }
    finally:
        if reader_state is None or reader_state.get("current", {}).get("session") is not session:
            close = getattr(session, "close", None)
            if callable(close):
                close()



def main() -> None:
    parser = argparse.ArgumentParser(description="纯网络协议极速读取目标会员交易记录")
    parser.add_argument("--url", default="https://www.ctb988.com")
    parser.add_argument("--username", default="")
    parser.add_argument("--password", default="")
    parser.add_argument("--pin", default="0000")
    parser.add_argument("--credentials-stdin", action="store_true")
    parser.add_argument("--target-code", default="")
    parser.add_argument("--target-name", default="")
    parser.add_argument("--plan-name", default="方案")
    parser.add_argument("--storage-state", default="")
    parser.add_argument("--headless", action="store_true", default=True)
    parser.add_argument("--max-retries", type=int, default=2)
    parser.add_argument("--developer-mode", action="store_true")
    parser.add_argument("--log-file", default="")
    parser.add_argument("--save-html", default="")
    parser.add_argument("--poll-interval", type=float, default=0.0)
    args = parser.parse_args()

    username = args.username
    password = args.password
    pin = args.pin

    if args.credentials_stdin:
        try:
            line = sys.stdin.readline()
            if line:
                creds = json.loads(line)
                username = creds.get("username", username)
                password = creds.get("password", password)
                pin = creds.get("pin", pin)
        except Exception:
            pass

    reader_state: Dict[str, Any] = {}
    last_rows_signature = None
    try:
        while True:
            scan_started = time.monotonic()
            rows_changed = False
            res = fetch_target_member_history_direct(
                url=args.url,
                username=username,
                password=password,
                pin=pin,
                target_code=args.target_code,
                target_name=args.target_name,
                storage_state_path=args.storage_state,
                plan_name=args.plan_name,
                save_html_path=args.save_html,
                reader_state=reader_state,
            )

            if res.get("ok") and "snapshot" in res:
                signature = json.dumps(res["snapshot"].get("detailRows", []), ensure_ascii=False, sort_keys=True)
                rows_changed = signature != last_rows_signature
                last_rows_signature = signature
                snapshot_json = json.dumps(res["snapshot"], ensure_ascii=False)
                print(f"SESSION_EVENT:history_loaded:fetch_history:{args.plan_name}:{snapshot_json}", flush=True)
            else:
                err = res.get("error", "fetch_failed")
                from .login_evidence import MANUAL_LOGIN_REASONS
                terminal_login = err in MANUAL_LOGIN_REASONS
                event_type = "history_failed" if terminal_login else "history_read_failed"
                print(f"SESSION_EVENT:{event_type}:fetch_history:{args.plan_name}:{err}", flush=True)
                if terminal_login:
                    break

            if args.poll_interval <= 0:
                break
            # Count successful reads and publication toward the interval. Each
            # cycle owns its start time: slow reads never overlap or accumulate
            # catch-up ticks. Failures retain a full backoff after completion.
            # 数据没变化时放慢轮询，减少 CPU/网络；有新单或加注立刻回到 0.5 秒。
            # 被别处登录踢下线时退避 15 秒，避免和用户浏览器/另一端互相踢。
            failure_delay = 15.0 if res.get("error") == "session_displaced" else 3.0
            delay_base = 0.5 if (res.get("ok") and rows_changed) else (1.5 if res.get("ok") else failure_delay)
            delay = max(delay_base, args.poll_interval)
            if res.get("ok"):
                elapsed = max(0.0, time.monotonic() - scan_started)
                delay = max(0.0, delay - elapsed)
            time.sleep(delay)
    finally:
        close_target_reader(reader_state)



if __name__ == "__main__":
    main()
