"""Persistent loopback protocol login worker for fast member & subaccount login."""
from __future__ import annotations

import contextlib
import hmac
import io
import json
import os
import re
import socketserver
import sys
import threading
import time

from .captcha_service import _watch_parent_pipe

MAX_REQUEST = 65_536
_OCR_LOCK = threading.Lock()


class LoginWorkerServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = False
    daemon_threads = True
    request_queue_size = 16

    def __init__(self, token: str):
        self.token = token
        self.warmup_ms = 0
        self.ready = False
        super().__init__(("127.0.0.1", 0), LoginWorkerHandler)

    def handle_error(self, request, client_address):
        pass


def _is_terminal_credential_error(err: str) -> bool:
    low = (err or "").lower()
    if any(k in low for k in ("e=1", "e=5", "password_incorrect", "pin_rejected", "invalid account", "invalid pin")):
        return True
    if any(k in (err or "") for k in ("密码", "密碼", "账号或密码", "帳號或密碼", "帳號不存在", "帳號已鎖定", "PIN", "安全码", "安全碼")):
        return True
    return False


class LoginWorkerHandler(socketserver.StreamRequestHandler):
    def handle(self):
        self.connection.settimeout(45.0)
        response = {"ok": False, "fallback": True, "error": "invalid_request"}
        try:
            line = self.rfile.readline(MAX_REQUEST + 1)
            if len(line) > MAX_REQUEST or not line.endswith(b"\n"):
                raise ValueError("oversized")
            req = json.loads(line)
            token = req.get("token")
            if not isinstance(token, str) or not hmac.compare_digest(token, self.server.token):
                raise ValueError("unauthorized")

            action = req.get("action", "login")
            if action == "ping":
                response = {"ok": True, "ready": self.server.ready, "warmup_ms": self.server.warmup_ms}
            else:
                response = self._handle_login(req)
        except Exception as exc:
            response = {"ok": False, "fallback": True, "error": type(exc).__name__}
        try:
            self.wfile.write(json.dumps(response, ensure_ascii=False).encode("utf-8") + b"\n")
            self.wfile.flush()
        except OSError:
            pass

    def _handle_login(self, req: dict) -> dict:
        started = time.monotonic()
        mode = str(req.get("mode") or "member")
        base_url = str(req.get("url") or "https://www.ctbwp.com").strip().rstrip("/")
        username = str(req.get("username") or "").strip()
        password = str(req.get("password") or "")
        pin = str(req.get("pin") or "0000").strip()
        storage_state = str(req.get("storageState") or "").strip()
        if not username or not password:
            return {"ok": False, "terminal": True, "error": "missing_credentials", "elapsed_ms": 0}

        from .fast_protocol import (
            DownlineReadError,
            extract_downline_members_via_protocol,
            protocol_login,
        )

        is_sub = mode in ("subhistory", "subaccount", "fetch_members")
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            login_res = protocol_login(
                base_url,
                username,
                password,
                pin=pin,
                is_sub=is_sub,
                verify_final_page=False,
            )

        elapsed_ms = int((time.monotonic() - started) * 1000)
        if not login_res.success or not login_res.session:
            err = login_res.error_message or "auth_failed"
            terminal = _is_terminal_credential_error(err)
            return {
                "ok": False,
                "terminal": terminal,
                "fallback": not terminal,
                "error": err,
                "elapsed_ms": elapsed_ms,
            }

        members = None
        if mode == "fetch_members":
            try:
                with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                    members = extract_downline_members_via_protocol(login_res.session, base_url)
            except DownlineReadError as exc:
                return {
                    "ok": False,
                    "fallback": True,
                    "error": str(exc),
                    "elapsed_ms": int((time.monotonic() - started) * 1000),
                }
            except Exception:
                return {
                    "ok": False,
                    "fallback": True,
                    "error": "members_fetch_failed",
                    "elapsed_ms": int((time.monotonic() - started) * 1000),
                }

        if storage_state:
            try:
                saved = login_res.session.export_to_storage_state(storage_state, base_url=base_url)
                if not saved:
                    return {
                        "ok": False,
                        "fallback": True,
                        "error": "session_save_failed",
                        "elapsed_ms": int((time.monotonic() - started) * 1000),
                    }
            except Exception:
                return {
                    "ok": False,
                    "fallback": True,
                    "error": "session_save_failed",
                    "elapsed_ms": int((time.monotonic() - started) * 1000),
                }

        res = {
            "ok": True,
            "finalUrl": login_res.final_url or "",
            "elapsed_ms": int((time.monotonic() - started) * 1000),
        }
        if mode == "fetch_members":
            res["members"] = members if isinstance(members, list) else []
        return res


def main():
    try:
        config = json.loads(sys.stdin.readline(1025))
        token = config.get("token", "")
        if not re.fullmatch(r"[0-9a-f]{64}", token):
            return
    except Exception:
        return

    with LoginWorkerServer(token) as server:
        print("LOGIN_SERVICE:" + json.dumps({"port": server.server_address[1]}), flush=True)
        threading.Thread(target=_watch_parent_pipe, daemon=True).start()
        started = time.monotonic()
        try:
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                from . import fast_protocol as _fp  # noqa: F401
                from .captcha import _get_dddd_ocr
                _get_dddd_ocr()
        except Exception:
            pass
        server.warmup_ms = int((time.monotonic() - started) * 1000)
        server.ready = True
        print("LOGIN_READY", flush=True)
        server.serve_forever(poll_interval=0.2)


if __name__ == "__main__":
    main()
