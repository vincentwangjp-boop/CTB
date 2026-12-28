#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
CTB988 统一自动升级推送与客户端故障日志收集服务
纯 Python 3 标准库实现，零外部依赖，Windows 本机与 Linux 香港服务器开箱即用。
"""
import base64
import datetime
import hashlib
import hmac
import http.cookies
import io
import json
import os
import re
import secrets
import sqlite3
import sys
import threading
import time
import urllib.parse
import zipfile
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
RELEASES_DIR = DATA_DIR / "releases"
LOGS_DIR = DATA_DIR / "logs"
DB_PATH = DATA_DIR / "service.db"
CONFIG_PATH = BASE_DIR / "config.json"
ADMIN_HTML_PATH = BASE_DIR / "admin.html"

CHANNELS = [
    ("ctb988-std", "CTB跟投（普通版）"),
    ("ctb988-copy", "CTB跟投副本"),
    ("ctb988-shared-admin", "988共享管理台 (1)"),
    ("ctb988-shared-2", "988共享跟投 (2-CTB跟投)"),
    ("ctb988-shared-3", "988共享跟投 (3-CTB共享跟投)"),
    ("cc-std", "CC跟投（单机版）"),
    ("cc-shared-server", "CC共享管理台 (cc-share-server)"),
    ("cc-shared-provider", "CC共享提供端 (provider)"),
    ("cc-shared-receiver", "CC共享接收端 (receiver-desktop)"),
]
VALID_CHANNELS = {c[0] for c in CHANNELS}

MAX_PATCH_BYTES = 30 * 1024 * 1024  # 30 MB
MAX_LOG_BYTES = 5 * 1024 * 1024     # 5 MB

DB_LOCK = threading.Lock()
PENDING_LOG_PULLS = {}
PENDING_LOG_PULLS_LOCK = threading.Lock()
LOG_PULL_TTL_SECONDS = 300


def now_iso() -> str:
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def hash_password(password: str, salt: str) -> str:
    return hashlib.sha256(f"{salt}:{password}".encode("utf-8")).hexdigest()


def load_or_create_config() -> dict:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    RELEASES_DIR.mkdir(parents=True, exist_ok=True)
    LOGS_DIR.mkdir(parents=True, exist_ok=True)
    if CONFIG_PATH.exists():
        cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    else:
        salt = secrets.token_hex(12)
        cfg = {
            "host": "0.0.0.0",
            "port": 8788,
            "admin_password_salt": salt,
            "admin_password_hash": hash_password("ctb988admin", salt),
            "session_secret": secrets.token_hex(32),
            "admin_api_token": "ctb988-publish-" + secrets.token_hex(12),
            "client_token": "ctb988-client-2026",
        }
        CONFIG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    return cfg


CONFIG = load_or_create_config()


def get_db() -> sqlite3.Connection:
    conn = sqlite3.connect(str(DB_PATH), timeout=15, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA temp_store=MEMORY")
    return conn


def init_db():
    with DB_LOCK:
        conn = get_db()
        try:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS releases (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    channel TEXT NOT NULL,
                    version TEXT NOT NULL,
                    force INTEGER NOT NULL DEFAULT 1,
                    notes TEXT NOT NULL DEFAULT '',
                    filename TEXT NOT NULL,
                    sha256 TEXT NOT NULL,
                    size INTEGER NOT NULL,
                    file_count INTEGER NOT NULL DEFAULT 0,
                    target_machines TEXT NOT NULL DEFAULT '',
                    active INTEGER NOT NULL DEFAULT 1,
                    published_at TEXT NOT NULL,
                    UNIQUE(channel, version)
                );
                CREATE TABLE IF NOT EXISTS clients (
                    machine_id TEXT NOT NULL,
                    channel TEXT NOT NULL,
                    hostname TEXT NOT NULL DEFAULT '',
                    client_label TEXT NOT NULL DEFAULT '',
                    version TEXT NOT NULL DEFAULT '',
                    ip TEXT NOT NULL DEFAULT '',
                    last_seen TEXT NOT NULL,
                    PRIMARY KEY (machine_id, channel)
                );
                CREATE TABLE IF NOT EXISTS fault_logs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    channel TEXT NOT NULL,
                    version TEXT NOT NULL DEFAULT '',
                    machine_id TEXT NOT NULL DEFAULT '',
                    hostname TEXT NOT NULL DEFAULT '',
                    client_label TEXT NOT NULL DEFAULT '',
                    event_type TEXT NOT NULL DEFAULT 'error',
                    summary TEXT NOT NULL DEFAULT '',
                    ip TEXT NOT NULL DEFAULT '',
                    file_path TEXT NOT NULL,
                    size INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL
                );
                """
            )
            cols = {r[1] for r in conn.execute("PRAGMA table_info(releases)").fetchall()}
            if "target_machines" not in cols:
                conn.execute("ALTER TABLE releases ADD COLUMN target_machines TEXT NOT NULL DEFAULT ''")
            conn.commit()
        finally:
            conn.close()


def normalize_target_machines(raw) -> str:
    if not raw:
        return ""
    if isinstance(raw, list):
        items = [str(x).strip() for x in raw if str(x).strip()]
    else:
        items = [x.strip() for x in re.split(r"[\s,;，；]+", str(raw)) if x.strip()]
    seen = []
    for it in items:
        if it not in seen:
            seen.append(it)
    return ",".join(seen)


def split_target_machines(val: str):
    if not val:
        return []
    return [x.strip() for x in str(val).split(",") if x.strip()]


LOG_RETENTION_HOURS = 24
RELEASE_RETENTION_PER_CHANNEL = 5


def cleanup_old_releases(keep_per_channel: int = RELEASE_RETENTION_PER_CHANNEL) -> int:
    """每个通道仅保留最近 N 个历史补丁包（绝不删除当前生效版本），防止云服务器磁盘被旧包占满。"""
    removed = 0
    with DB_LOCK:
        conn = get_db()
        try:
            channels = [r["channel"] for r in conn.execute("SELECT DISTINCT channel FROM releases").fetchall()]
            for ch in channels:
                rows = conn.execute(
                    "SELECT id, filename, active FROM releases WHERE channel = ? ORDER BY id DESC",
                    (ch,),
                ).fetchall()
                stale = [r for r in rows[keep_per_channel:] if not r["active"]]
                for r in stale:
                    try:
                        fp = (RELEASES_DIR / ch / r["filename"]).resolve()
                        if str(fp).startswith(str(RELEASES_DIR.resolve())) and fp.is_file():
                            fp.unlink()
                    except Exception:
                        pass
                    conn.execute("DELETE FROM releases WHERE id = ?", (r["id"],))
                    removed += 1
            if removed:
                conn.commit()
        finally:
            conn.close()
    return removed


def cleanup_expired_logs(retention_hours: int = LOG_RETENTION_HOURS) -> int:
    """自动清理超过指定小时数（默认 24 小时）的已上传故障日志记录与磁盘文件。"""
    cutoff = (datetime.datetime.now() - datetime.timedelta(hours=retention_hours)).strftime("%Y-%m-%d %H:%M:%S")
    removed = 0
    with DB_LOCK:
        conn = get_db()
        try:
            rows = conn.execute("SELECT id, file_path FROM fault_logs WHERE created_at < ?", (cutoff,)).fetchall()
            if rows:
                for r in rows:
                    try:
                        fp = (DATA_DIR / r["file_path"]).resolve()
                        if str(fp).startswith(str(LOGS_DIR.resolve())) and fp.is_file():
                            fp.unlink()
                    except Exception:
                        pass
                conn.execute("DELETE FROM fault_logs WHERE created_at < ?", (cutoff,))
                conn.commit()
                removed = len(rows)
        finally:
            conn.close()
    # 清理已变空的日期子目录
    try:
        if LOGS_DIR.is_dir():
            for child in LOGS_DIR.iterdir():
                if child.is_dir() and not any(child.iterdir()):
                    child.rmdir()
    except Exception:
        pass
    return removed


def _start_log_cleanup_worker():
    def _loop():
        while True:
            try:
                cleanup_expired_logs(LOG_RETENTION_HOURS)
                cleanup_old_releases(RELEASE_RETENTION_PER_CHANNEL)
            except Exception:
                pass
            time.sleep(1800)  # 每 30 分钟巡检清理一次
    t = threading.Thread(target=_loop, daemon=True)
    t.start()


def parse_version_tuple(v: str):
    nums = re.findall(r"\d+", str(v or ""))
    return tuple(int(x) for x in nums) if nums else (0,)


def is_newer_version(latest: str, current: str) -> bool:
    if not latest:
        return False
    if latest.strip() == (current or "").strip():
        return False
    lt = parse_version_tuple(latest)
    ct = parse_version_tuple(current)
    max_len = max(len(lt), len(ct))
    lt = lt + (0,) * (max_len - len(lt))
    ct = ct + (0,) * (max_len - len(ct))
    return lt > ct


def sanitize_text(text: str) -> str:
    if not text:
        return ""
    patterns = [
        (r'(?i)("?(?:password|pass2|passwd|pin|pinCode|cookie|JSESSIONID|authorization|secret|token)"?\s*[:=]\s*)"[^"]*"', r'\1"***"'),
        (r"(?i)('?(?:password|pass2|passwd|pin|pinCode|cookie|JSESSIONID|authorization|secret|token)'?\s*[:=]\s*)'[^']*'", r"\1'***'"),
        (r"(?i)\b(password|pass2|passwd|pin|cookie|JSESSIONID|token)\s*=\s*([^\s&;,\r\n]+)", r"\1=***"),
    ]
    out = text
    for pat, rep in patterns:
        out = re.sub(pat, rep, out)
    return out


def validate_patch_zip(raw_bytes: bytes):
    """校验补丁 zip 合法性，严防路径穿越与敏感数据覆盖。"""
    forbidden_prefixes = ("data/", "logs/", ".venv/", "node_modules/", "ms-playwright/")
    forbidden_exact = {"update_config.json"}
    try:
        zf = zipfile.ZipFile(io.BytesIO(raw_bytes), "r")
    except zipfile.BadZipFile:
        raise ValueError("上传的文件不是有效的 ZIP 压缩包")
    file_count = 0
    with zf:
        for info in zf.infolist():
            name = info.filename.replace("\\", "/")
            if name.endswith("/"):
                continue
            if name.startswith("/") or ".." in name.split("/") or re.match(r"^[a-zA-Z]:", name):
                raise ValueError(f"压缩包包含非法路径: {name}")
            low = name.lower()
            if low in forbidden_exact or any(low.startswith(p) for p in forbidden_prefixes) or low.endswith(".db"):
                raise ValueError(f"补丁包禁止覆盖本地配置或数据文件: {name}")
            file_count += 1
    if file_count == 0:
        raise ValueError("补丁压缩包内没有任何文件")
    return file_count


def make_session_cookie() -> str:
    ts = str(int(time.time()))
    nonce = secrets.token_hex(8)
    payload = f"{ts}.{nonce}"
    sig = hmac.new(CONFIG["session_secret"].encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"{payload}.{sig}"


def verify_session_cookie(val: str) -> bool:
    if not val:
        return False
    parts = val.split(".")
    if len(parts) != 3:
        return False
    ts_str, nonce, sig = parts
    try:
        ts = int(ts_str)
    except ValueError:
        return False
    if time.time() - ts > 7 * 86400:
        return False
    expected = hmac.new(
        CONFIG["session_secret"].encode("utf-8"),
        f"{ts_str}.{nonce}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(sig, expected)


class UpdateLogHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stdout.write(f"[{now_iso()}] {self.address_string()} {fmt % args}\n")
        sys.stdout.flush()

    def client_ip(self) -> str:
        xff = self.headers.get("X-Forwarded-For", "").split(",")[0].strip()
        return xff or self.client_address[0]

    def send_json(self, obj: dict, status: int = 200, extra_headers: dict = None):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def send_html(self, html: str, status: int = 200):
        body = html.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def read_json_body(self, max_bytes: int) -> dict:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise ValueError("无效的 Content-Length")
        if length <= 0 or length > max_bytes:
            raise ValueError(f"请求体大小超限 (允许最大 {max_bytes // (1024 * 1024)}MB)")
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def is_admin(self) -> bool:
        tok = self.headers.get("X-Admin-Token", "").strip()
        if tok and hmac.compare_digest(tok, CONFIG.get("admin_api_token", "")):
            return True
        cookie_hdr = self.headers.get("Cookie", "")
        if cookie_hdr:
            c = http.cookies.SimpleCookie()
            try:
                c.load(cookie_hdr)
                if "ctb_admin_sid" in c and verify_session_cookie(c["ctb_admin_sid"].value):
                    return True
            except Exception:
                pass
        return False

    def verify_client_token(self) -> bool:
        expected = CONFIG.get("client_token", "")
        if not expected:
            return True
        got = self.headers.get("X-Client-Token", "").strip()
        return bool(got and hmac.compare_digest(got, expected))

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path == "/" or path == "/admin":
            if ADMIN_HTML_PATH.exists():
                self.send_html(ADMIN_HTML_PATH.read_text(encoding="utf-8"))
            else:
                self.send_html("<h1>admin.html missing</h1>", 500)
            return

        if path == "/api/health":
            self.send_json({"ok": True, "time": now_iso()})
            return

        if path == "/api/update/check":
            self.handle_update_check(qs)
            return

        if path == "/api/logs/pull-check":
            self.handle_log_pull_check(qs)
            return

        if path.startswith("/api/update/download/"):
            self.handle_update_download(path)
            return

        if path == "/api/admin/me":
            self.send_json({
                "ok": True,
                "authenticated": self.is_admin(),
                "channels": [{"id": c[0], "name": c[1]} for c in CHANNELS],
            })
            return

        if path.startswith("/api/admin/"):
            if not self.is_admin():
                self.send_json({"ok": False, "error": "未登录或会话已过期"}, 401)
                return
            if path == "/api/admin/releases":
                self.handle_admin_list_releases()
                return
            if path == "/api/admin/clients":
                self.handle_admin_list_clients()
                return
            if path == "/api/admin/logs":
                self.handle_admin_list_logs(qs)
                return
            m_log = re.match(r"^/api/admin/logs/(\d+)(/download)?$", path)
            if m_log:
                self.handle_admin_get_log(int(m_log.group(1)), bool(m_log.group(2)))
                return

        self.send_json({"ok": False, "error": "Not Found"}, 404)

    def do_POST(self):
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path

        if path == "/api/logs/upload":
            self.handle_log_upload()
            return

        if path == "/api/admin/login":
            self.handle_admin_login()
            return

        if path == "/api/admin/logout":
            self.send_json(
                {"ok": True},
                extra_headers={"Set-Cookie": "ctb_admin_sid=; Path=/; HttpOnly; Max-Age=0; SameSite=Lax"},
            )
            return

        if path.startswith("/api/admin/"):
            if not self.is_admin():
                self.send_json({"ok": False, "error": "未登录或会话已过期"}, 401)
                return
            if path == "/api/admin/releases/publish":
                self.handle_admin_publish()
                return
            if path == "/api/admin/releases/activate":
                self.handle_admin_activate()
                return
            if path == "/api/admin/clients/label":
                self.handle_admin_client_label()
                return
            if path == "/api/admin/clients/pull-log":
                self.handle_admin_pull_log()
                return
            if path == "/api/admin/password":
                self.handle_admin_change_password()
                return

        self.send_json({"ok": False, "error": "Not Found"}, 404)

    def handle_update_check(self, qs: dict):
        channel = (qs.get("channel", [""])[0]).strip()
        version = (qs.get("version", ["0.0.0"])[0]).strip()
        machine_id = (qs.get("machine", [""])[0]).strip()[:80]
        hostname = (qs.get("hostname", [""])[0]).strip()[:80]
        label = (qs.get("label", [""])[0]).strip()[:80]

        if channel not in VALID_CHANNELS:
            self.send_json({"ok": False, "error": f"未知通道: {channel}"}, 400)
            return

        with DB_LOCK:
            conn = get_db()
            try:
                if machine_id:
                    conn.execute(
                        """
                        INSERT INTO clients (machine_id, channel, hostname, client_label, version, ip, last_seen)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(machine_id, channel) DO UPDATE SET
                            hostname=excluded.hostname,
                            client_label=CASE WHEN excluded.client_label != '' THEN excluded.client_label ELSE clients.client_label END,
                            version=excluded.version,
                            ip=excluded.ip,
                            last_seen=excluded.last_seen
                        """,
                        (machine_id, channel, hostname, label, version, self.client_ip(), now_iso()),
                    )
                    conn.commit()
                active_rows = conn.execute(
                    "SELECT * FROM releases WHERE channel=? AND active=1 ORDER BY id DESC",
                    (channel,),
                ).fetchall()
            finally:
                conn.close()

        row = None
        if machine_id:
            for r in active_rows:
                targets = split_target_machines(r["target_machines"])
                if targets and machine_id in targets:
                    row = r
                    break
        if row is None:
            for r in active_rows:
                if not split_target_machines(r["target_machines"]):
                    row = r
                    break

        if not row:
            self.send_json({"ok": True, "hasUpdate": False, "channel": channel, "currentVersion": version})
            return

        latest = row["version"]
        has_update = is_newer_version(latest, version)
        self.send_json({
            "ok": True,
            "hasUpdate": has_update,
            "force": bool(row["force"]),
            "channel": channel,
            "currentVersion": version,
            "latestVersion": latest,
            "notes": row["notes"],
            "sha256": row["sha256"],
            "size": row["size"],
            "fileCount": row["file_count"],
            "publishedAt": row["published_at"],
            "downloadUrl": f"/api/update/download/{urllib.parse.quote(channel)}/{urllib.parse.quote(row['filename'])}",
        })

    def handle_update_download(self, path: str):
        parts = [urllib.parse.unquote(p) for p in path.split("/") if p]
        # api / update / download / <channel> / <filename>
        if len(parts) != 5:
            self.send_json({"ok": False, "error": "Invalid download path"}, 400)
            return
        channel, filename = parts[3], parts[4]
        if channel not in VALID_CHANNELS or "/" in filename or "\\" in filename or ".." in filename:
            self.send_json({"ok": False, "error": "Forbidden"}, 403)
            return
        target = (RELEASES_DIR / channel / filename).resolve()
        if not str(target).startswith(str(RELEASES_DIR.resolve())) or not target.is_file():
            self.send_json({"ok": False, "error": "补丁文件不存在"}, 404)
            return
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "application/zip")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.end_headers()
        self.wfile.write(data)

    def handle_log_upload(self):
        if not self.verify_client_token():
            self.send_json({"ok": False, "error": "客户端凭证无效"}, 403)
            return
        try:
            body = self.read_json_body(MAX_LOG_BYTES)
        except Exception as e:
            self.send_json({"ok": False, "error": str(e)}, 400)
            return

        channel = str(body.get("channel") or "unknown").strip()[:64]
        version = str(body.get("version") or "").strip()[:64]
        machine_id = str(body.get("machineId") or "").strip()[:80]
        hostname = str(body.get("hostname") or "").strip()[:80]
        client_label = str(body.get("clientLabel") or "").strip()[:80]
        event_type = str(body.get("eventType") or "error").strip()[:64]
        summary = sanitize_text(str(body.get("summary") or "").strip())[:500]
        logs_in = body.get("logs") or []

        sanitized_logs = []
        if isinstance(logs_in, list):
            for item in logs_in[:12]:
                if isinstance(item, dict):
                    sanitized_logs.append({
                        "name": str(item.get("name") or "log.txt")[:120],
                        "content": sanitize_text(str(item.get("content") or ""))[-120000:],
                    })

        day_dir = LOGS_DIR / datetime.datetime.now().strftime("%Y-%m-%d")
        day_dir.mkdir(parents=True, exist_ok=True)
        fname = f"{datetime.datetime.now().strftime('%H%M%S')}_{secrets.token_hex(4)}.json"
        fpath = day_dir / fname
        payload_obj = {
            "channel": channel,
            "version": version,
            "machineId": machine_id,
            "hostname": hostname,
            "clientLabel": client_label,
            "eventType": event_type,
            "summary": summary,
            "ip": self.client_ip(),
            "createdAt": now_iso(),
            "logs": sanitized_logs,
        }
        raw_saved = json.dumps(payload_obj, ensure_ascii=False, indent=2).encode("utf-8")
        fpath.write_bytes(raw_saved)
        rel_path = str(fpath.relative_to(DATA_DIR)).replace("\\", "/")

        with DB_LOCK:
            conn = get_db()
            try:
                cur = conn.execute(
                    """
                    INSERT INTO fault_logs (channel, version, machine_id, hostname, client_label, event_type, summary, ip, file_path, size, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (channel, version, machine_id, hostname, client_label, event_type, summary, self.client_ip(), rel_path, len(raw_saved), now_iso()),
                )
                log_id = cur.lastrowid
                conn.commit()
            finally:
                conn.close()

        self.send_json({"ok": True, "logId": log_id})

    def handle_admin_login(self):
        try:
            body = self.read_json_body(4096)
        except Exception as e:
            self.send_json({"ok": False, "error": str(e)}, 400)
            return
        pwd = str(body.get("password") or "")
        expected = CONFIG.get("admin_password_hash", "")
        salt = CONFIG.get("admin_password_salt", "")
        if not hmac.compare_digest(hash_password(pwd, salt), expected):
            self.send_json({"ok": False, "error": "管理密码错误"}, 401)
            return
        sid = make_session_cookie()
        self.send_json(
            {"ok": True},
            extra_headers={"Set-Cookie": f"ctb_admin_sid={sid}; Path=/; HttpOnly; Max-Age=604800; SameSite=Lax"},
        )

    def handle_admin_change_password(self):
        try:
            body = self.read_json_body(4096)
        except Exception as e:
            self.send_json({"ok": False, "error": str(e)}, 400)
            return
        new_pwd = str(body.get("newPassword") or "").strip()
        if len(new_pwd) < 6:
            self.send_json({"ok": False, "error": "新密码至少 6 位"}, 400)
            return
        salt = secrets.token_hex(12)
        CONFIG["admin_password_salt"] = salt
        CONFIG["admin_password_hash"] = hash_password(new_pwd, salt)
        CONFIG_PATH.write_text(json.dumps(CONFIG, ensure_ascii=False, indent=2), encoding="utf-8")
        self.send_json({"ok": True})

    def handle_admin_list_releases(self):
        with DB_LOCK:
            conn = get_db()
            try:
                rows = [dict(r) for r in conn.execute("SELECT * FROM releases ORDER BY id DESC LIMIT 100").fetchall()]
            finally:
                conn.close()
        self.send_json({"ok": True, "releases": rows})

    def handle_admin_publish(self):
        try:
            body = self.read_json_body(MAX_PATCH_BYTES + 1024 * 1024)
        except Exception as e:
            self.send_json({"ok": False, "error": str(e)}, 400)
            return
        channel = str(body.get("channel") or "").strip()
        version = str(body.get("version") or "").strip()
        force = 1 if body.get("force", True) else 0
        notes = str(body.get("notes") or "").strip()[:1000]
        target_machines = normalize_target_machines(body.get("targetMachines"))
        zip_b64 = str(body.get("zipBase64") or "").strip()

        if channel not in VALID_CHANNELS:
            self.send_json({"ok": False, "error": f"无效通道: {channel}"}, 400)
            return
        if not re.match(r"^[0-9A-Za-z._-]{1,40}$", version):
            self.send_json({"ok": False, "error": "版本号格式不合法（例如 2026.11.30.1）"}, 400)
            return
        try:
            raw_zip = base64.b64decode(zip_b64)
            file_count = validate_patch_zip(raw_zip)
        except Exception as e:
            self.send_json({"ok": False, "error": str(e)}, 400)
            return

        sha = hashlib.sha256(raw_zip).hexdigest()
        ch_dir = RELEASES_DIR / channel
        ch_dir.mkdir(parents=True, exist_ok=True)
        filename = f"{channel}_{version}.zip"
        (ch_dir / filename).write_bytes(raw_zip)

        with DB_LOCK:
            conn = get_db()
            try:
                if not target_machines:
                    # 全量发布时，停用同通道所有旧版本（含旧的定向测试版），避免旧定向版优先级盖住新全量版
                    conn.execute("UPDATE releases SET active=0 WHERE channel=?", (channel,))
                conn.execute(
                    """
                    INSERT INTO releases (channel, version, force, notes, filename, sha256, size, file_count, target_machines, active, published_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                    ON CONFLICT(channel, version) DO UPDATE SET
                        force=excluded.force,
                        notes=excluded.notes,
                        filename=excluded.filename,
                        sha256=excluded.sha256,
                        size=excluded.size,
                        file_count=excluded.file_count,
                        target_machines=excluded.target_machines,
                        active=1,
                        published_at=excluded.published_at
                    """,
                    (channel, version, force, notes, filename, sha, len(raw_zip), file_count, target_machines, now_iso()),
                )
                conn.commit()
            finally:
                conn.close()

        self.send_json({
            "ok": True,
            "channel": channel,
            "version": version,
            "targetMachines": split_target_machines(target_machines),
            "sha256": sha,
            "size": len(raw_zip),
            "fileCount": file_count,
        })

    def handle_admin_activate(self):
        try:
            body = self.read_json_body(4096)
        except Exception as e:
            self.send_json({"ok": False, "error": str(e)}, 400)
            return
        rel_id = int(body.get("id") or 0)
        force = body.get("force", None)
        with DB_LOCK:
            conn = get_db()
            try:
                row = conn.execute("SELECT * FROM releases WHERE id=?", (rel_id,)).fetchone()
                if not row:
                    self.send_json({"ok": False, "error": "版本记录不存在"}, 404)
                    return
                if force is not None:
                    conn.execute("UPDATE releases SET force=? WHERE id=?", (1 if force else 0, rel_id))
                if body.get("promoteAll", False):
                    conn.execute("UPDATE releases SET active=0 WHERE channel=?", (row["channel"],))
                    conn.execute("UPDATE releases SET target_machines='', active=1 WHERE id=?", (rel_id,))
                elif body.get("deactivate", False):
                    conn.execute("UPDATE releases SET active=0 WHERE id=?", (rel_id,))
                elif body.get("activate", False):
                    if not split_target_machines(row["target_machines"]):
                        conn.execute("UPDATE releases SET active=0 WHERE channel=?", (row["channel"],))
                    conn.execute("UPDATE releases SET active=1 WHERE id=?", (rel_id,))
                conn.commit()
            finally:
                conn.close()
        self.send_json({"ok": True})

    def handle_log_pull_check(self, qs: dict):
        expected = CONFIG.get("client_token", "")
        if expected and self.headers.get("X-Client-Token", "").strip() != expected:
            self.send_json({"ok": False, "error": "Invalid client token"}, 403)
            return
        channel = (qs.get("channel", [""])[0]).strip()[:64]
        machine_id = (qs.get("machine", [""])[0]).strip()[:80]
        if not channel or not machine_id:
            self.send_json({"ok": True, "pull": False})
            return
        now_ts = time.time()
        should_pull = False
        with PENDING_LOG_PULLS_LOCK:
            expired = [k for k, v in PENDING_LOG_PULLS.items() if now_ts - v > LOG_PULL_TTL_SECONDS]
            for k in expired:
                PENDING_LOG_PULLS.pop(k, None)
            if (machine_id, channel) in PENDING_LOG_PULLS:
                PENDING_LOG_PULLS.pop((machine_id, channel), None)
                should_pull = True
        with DB_LOCK:
            conn = get_db()
            try:
                conn.execute(
                    "UPDATE clients SET last_seen=?, ip=? WHERE machine_id=? AND channel=?",
                    (now_iso(), self.client_ip(), machine_id, channel),
                )
                conn.commit()
            finally:
                conn.close()
        self.send_json({"ok": True, "pull": should_pull})

    def handle_admin_pull_log(self):
        try:
            body = self.read_json_body(4096)
        except Exception as e:
            self.send_json({"ok": False, "error": str(e)}, 400)
            return
        machine_id = str(body.get("machineId") or "").strip()[:80]
        channel = str(body.get("channel") or "").strip()[:64]
        if not machine_id or not channel:
            self.send_json({"ok": False, "error": "缺少机器 ID 或通道"}, 400)
            return
        with PENDING_LOG_PULLS_LOCK:
            PENDING_LOG_PULLS[(machine_id, channel)] = time.time()
        self.send_json({"ok": True, "machineId": machine_id, "channel": channel})

    def handle_admin_client_label(self):
        try:
            body = self.read_json_body(4096)
        except Exception as e:
            self.send_json({"ok": False, "error": str(e)}, 400)
            return
        machine_id = str(body.get("machineId") or "").strip()[:80]
        channel = str(body.get("channel") or "").strip()[:64]
        label = str(body.get("label") or "").strip()[:80]
        if not machine_id or not channel:
            self.send_json({"ok": False, "error": "缺少机器 ID 或通道"}, 400)
            return
        with DB_LOCK:
            conn = get_db()
            try:
                conn.execute(
                    "UPDATE clients SET client_label=? WHERE machine_id=? AND channel=?",
                    (label, machine_id, channel),
                )
                conn.commit()
            finally:
                conn.close()
        self.send_json({"ok": True})

    def handle_admin_list_clients(self):
        with DB_LOCK:
            conn = get_db()
            try:
                rows = [dict(r) for r in conn.execute("SELECT * FROM clients ORDER BY last_seen DESC LIMIT 200").fetchall()]
            finally:
                conn.close()
        self.send_json({"ok": True, "clients": rows})

    def handle_admin_list_logs(self, qs: dict):
        cleanup_expired_logs(LOG_RETENTION_HOURS)
        channel = (qs.get("channel", [""])[0]).strip()
        keyword = (qs.get("q", [""])[0]).strip()
        sql = "SELECT * FROM fault_logs WHERE 1=1"
        params = []
        if channel:
            sql += " AND channel=?"
            params.append(channel)
        if keyword:
            sql += " AND (summary LIKE ? OR hostname LIKE ? OR client_label LIKE ? OR machine_id LIKE ? OR event_type LIKE ?)"
            kw = f"%{keyword}%"
            params.extend([kw, kw, kw, kw, kw])
        sql += " ORDER BY id DESC LIMIT 150"
        with DB_LOCK:
            conn = get_db()
            try:
                rows = [dict(r) for r in conn.execute(sql, params).fetchall()]
            finally:
                conn.close()
        self.send_json({"ok": True, "logs": rows})

    def handle_admin_get_log(self, log_id: int, download: bool):
        with DB_LOCK:
            conn = get_db()
            try:
                row = conn.execute("SELECT * FROM fault_logs WHERE id=?", (log_id,)).fetchone()
            finally:
                conn.close()
        if not row:
            self.send_json({"ok": False, "error": "日志不存在"}, 404)
            return
        fpath = (DATA_DIR / row["file_path"]).resolve()
        if not fpath.is_file():
            self.send_json({"ok": False, "error": "日志文件已丢失"}, 404)
            return
        content_obj = json.loads(fpath.read_text(encoding="utf-8"))
        if download:
            lines = [
                f"=== CTB988 客户机故障日志 #{log_id} ===",
                f"时间: {content_obj.get('createdAt')}",
                f"通道: {content_obj.get('channel')}  版本: {content_obj.get('version')}",
                f"机器: {content_obj.get('hostname')} ({content_obj.get('machineId')})  备注: {content_obj.get('clientLabel')}",
                f"IP: {content_obj.get('ip')}  事件: {content_obj.get('eventType')}",
                f"摘要: {content_obj.get('summary')}",
                "",
            ]
            for item in content_obj.get("logs", []):
                lines.append(f"---------------- {item.get('name')} ----------------")
                lines.append(item.get("content", ""))
                lines.append("")
            raw = "\n".join(lines).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Content-Disposition", f'attachment; filename="ctb988_log_{log_id}.txt"')
            self.end_headers()
            self.wfile.write(raw)
            return
        self.send_json({"ok": True, "detail": content_obj})


def main():
    init_db()
    cleanup_expired_logs(LOG_RETENTION_HOURS)
    cleanup_old_releases(RELEASE_RETENTION_PER_CHANNEL)
    _start_log_cleanup_worker()
    host = CONFIG.get("host", "0.0.0.0")
    port = int(os.environ.get("PORT", CONFIG.get("port", 8788)))
    server = ThreadingHTTPServer((host, port), UpdateLogHandler)
    print(f"[{now_iso()}] CTB988 升级与日志服务已启动: http://{host}:{port}")
    print(f"[{now_iso()}] 管理后台地址: http://127.0.0.1:{port}/")
    print(f"[{now_iso()}] 初始管理密码: ctb988admin (可在 config.json 或网页后台修改)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n正在关闭服务...")
        server.server_close()


if __name__ == "__main__":
    main()
