from __future__ import annotations

import gzip
import hashlib
import http.cookiejar
import json
import logging
import os
import re
import ssl
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from html import unescape
from pathlib import Path
from dataclasses import dataclass
from contextlib import contextmanager
from typing import Any, Dict, List, Optional, Tuple

from .developer_logging import configure_developer_logging, diagnostic_stage, get_logger, safe_url

logger = get_logger("fast_protocol")


@contextmanager
def _http_timing(method, url):
    # No timing/logging work on the default (diagnostics disabled) path.
    if not logger.isEnabledFor(logging.INFO):
        yield
        return
    logger.info("event=protocol_http_target method=%s url=%s", method, safe_url(url))
    with diagnostic_stage(logger, "http_" + method.lower()):
        yield


def recognize_captcha(image_bytes: bytes) -> str:
    # Saved-session reads do not need image libraries or a recognition model.
    from .captcha import recognize_captcha as recognize
    return recognize(image_bytes)

USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36"


def write_storage_state(file_path: str, data: Dict[str, Any]) -> None:
    """Atomically save session secrets with owner-only file permissions."""
    parent = os.path.dirname(os.path.abspath(file_path))
    os.makedirs(parent, mode=0o700, exist_ok=True)
    if os.path.basename(parent) == "sessions":
        os.chmod(parent, 0o700)
    fd, temporary_path = tempfile.mkstemp(prefix=".storage-state-", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            os.fchmod(output.fileno(), 0o600)
            json.dump(data, output, ensure_ascii=False, indent=2)
        os.replace(temporary_path, file_path)
    finally:
        if os.path.exists(temporary_path):
            os.unlink(temporary_path)


def compute_login_hashes(username: str, password: str, valid_code: str, captcha_code: str) -> str:
    """根据网站官方 SHA-1 加密算法计算登录密码散列 (mask.js 等价实现)。"""
    def _sha1(val: str) -> str:
        return hashlib.sha1(val.encode("utf-8")).hexdigest()

    inner = _sha1("voodoo_people_" + username + _sha1(password))
    return _sha1(valid_code + captcha_code + inner)


def compute_pin_hash(username: str, pin: str, r1: str, r2: str) -> str:
    """根据网站官方 SHA-1 加密算法计算 PIN 码散列 (validate_pin.jsp 等价实现)。"""
    def _sha1(val: str) -> str:
        return hashlib.sha1(val.encode("utf-8")).hexdigest()

    inner = _sha1("pin_" + username + pin)
    return _sha1(r1 + r2 + inner)


@dataclass
class ProtocolLoginResult:
    success: bool
    final_url: str
    error_message: str = ""
    session: Optional[FastProtocolSession] = None
    cookies: Optional[List[Dict[str, Any]]] = None


_CACHED_SSL_CONTEXT = None


def _get_shared_ssl_context() -> ssl.SSLContext:
    global _CACHED_SSL_CONTEXT
    if _CACHED_SSL_CONTEXT is not None:
        return _CACHED_SSL_CONTEXT
    vendor_ca = os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor", "cacert.pem")
    cafile = os.environ.get("SSL_CERT_FILE") or None
    if not cafile or not os.path.isfile(cafile):
        if os.path.isfile(vendor_ca):
            cafile = vendor_ca
    if not cafile or not os.path.isfile(cafile):
        try:
            import certifi
            cafile = certifi.where()
        except Exception:
            cafile = None
    if not cafile or not os.path.isfile(cafile):
        try:
            from pip._vendor import certifi as _pip_certifi
            cafile = _pip_certifi.where()
        except Exception:
            cafile = None
    ctx = ssl.create_default_context()
    if cafile and os.path.isfile(cafile):
        try:
            ctx.load_verify_locations(cafile=cafile)
        except Exception:
            ctx = ssl.create_default_context(cafile=cafile)
    _CACHED_SSL_CONTEXT = ctx
    return _CACHED_SSL_CONTEXT


class FastProtocolSession:
    """基于 Python 标准库实现的轻量高速 HTTP 协议会话，零额外依赖、毫秒级响应。"""

    def __init__(self, timeout: float = 15.0) -> None:
        self.timeout = timeout
        self.ssl_context = _get_shared_ssl_context()

        self.cookie_jar = http.cookiejar.CookieJar()
        self.cookie_handler = urllib.request.HTTPCookieProcessor(self.cookie_jar)
        from .login_transport import LoginConnectionPool, LoginHTTPHandler, LoginHTTPSHandler
        from .business_read import BusinessReadRedirectGuard
        self._read_pool = LoginConnectionPool(
            self.ssl_context, reuse_connections=True, guarded_reuse=True, auto_recover=True
        )
        self.https_handler = LoginHTTPSHandler(self._read_pool)
        self.opener = urllib.request.build_opener(
            self.cookie_handler, LoginHTTPHandler(self._read_pool), self.https_handler, BusinessReadRedirectGuard(self)
        )
        self.user_agent = USER_AGENT
        self.last_url = ""
        self._last_response = None
        # 读取链路优先用 curl_cffi（模拟 Chrome TLS 指纹）：网站的防护会按 TLS 指纹
        # 拒绝标准库请求，但对 Chrome 指纹正常返回业务页。不可用时自动回退 urllib。
        self._curl_session = None
        self._curl_disabled = False
        self._pending_set_cookies = []

    def pop_set_cookies(self):
        pending = getattr(self, "_pending_set_cookies", None)
        if not pending:
            return []
        out = list(pending)
        pending.clear()
        return out

    def _bridge_enabled(self) -> bool:
        return bool(os.environ.get("CTB988_CHROME_BRIDGE_URL") and os.environ.get("CTB988_CHROME_BRIDGE_TOKEN"))

    def _absorb_set_cookie_headers(self, set_cookies, request_url: str) -> None:
        if not set_cookies:
            return
        pending = self.__dict__.setdefault("_pending_set_cookies", [])
        from http.cookies import SimpleCookie
        parsed = urllib.parse.urlsplit(request_url)
        req_host = (parsed.hostname or "").lower()
        for raw in set_cookies:
            if not raw:
                continue
            raw_str = str(raw)
            if len(pending) < 64:
                pending.append(raw_str)
            try:
                sc = SimpleCookie()
                sc.load(raw_str)
                for name, morsel in sc.items():
                    if not name:
                        continue
                    raw_domain = (morsel["domain"] or "").strip()
                    c_domain = raw_domain or req_host
                    c_path = (morsel["path"] or "").strip() or "/"
                    c_secure = bool(morsel["secure"])
                    self.cookie_jar.set_cookie(http.cookiejar.Cookie(
                        0, name, morsel.value, None, False,
                        c_domain, bool(raw_domain), c_domain.startswith("."),
                        c_path, True, c_secure, None, False, None, None, {}
                    ))
            except Exception:
                continue

    def _bridge_request(self, method: str, url: str, headers, data=None):
        import base64
        import json as _json
        bridge_url = os.environ.get("CTB988_CHROME_BRIDGE_URL", "")
        bridge_token = os.environ.get("CTB988_CHROME_BRIDGE_TOKEN", "")
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        current_url, current_method, current_data = url, method, data
        self._blocked_redirect = False
        last_status = 0
        last_content = b""
        with _http_timing(method, url):
            for _hop in range(6):
                req_headers = dict(headers or {})
                cookie = self._cookie_header(current_url)
                if cookie:
                    req_headers["Cookie"] = cookie
                payload = {
                    "url": current_url,
                    "method": current_method,
                    "headers": req_headers,
                    "timeoutMs": int(max(1000, min(30000, float(self.timeout or 15.0) * 1000))),
                }
                if current_data is not None:
                    raw_bytes = current_data if isinstance(current_data, (bytes, bytearray)) else str(current_data).encode("utf-8")
                    payload["bodyBase64"] = base64.b64encode(bytes(raw_bytes)).decode("ascii")
                bridge_req = urllib.request.Request(
                    bridge_url,
                    data=_json.dumps(payload).encode("utf-8"),
                    headers={
                        "Content-Type": "application/json",
                        "X-Bridge-Token": bridge_token,
                    },
                    method="POST",
                )
                with opener.open(bridge_req, timeout=max(5.0, float(self.timeout or 15.0) + 2.0)) as bresp:
                    res_obj = _json.loads(bresp.read().decode("utf-8"))
                if not res_obj.get("ok") and not res_obj.get("statusCode"):
                    raise RuntimeError(res_obj.get("error") or res_obj.get("reason") or "bridge_failed")
                self._absorb_set_cookie_headers(res_obj.get("setCookies") or [], current_url)
                status = int(res_obj.get("statusCode") or 0)
                location = str(res_obj.get("location") or "").strip()
                last_status = status
                last_content = base64.b64decode(res_obj.get("bodyBase64") or "") if res_obj.get("bodyBase64") else b""
                if status in (301, 302, 303, 307, 308) and location:
                    target = urllib.parse.urljoin(current_url, location)
                    nav = self.__dict__.get("_business_navigation")
                    if nav is not None:
                        try:
                            nav.reserve(target)
                        except Exception:
                            self._blocked_redirect = True
                            return self._remember_response(0, b"", url)
                    if urllib.parse.urlsplit(target)[:2] == urllib.parse.urlsplit(url)[:2]:
                        current_url = target
                        if status == 303:
                            current_method, current_data = "GET", None
                        continue
                    self._blocked_redirect = True
                    return self._remember_response(0, b"", url)
                break
        self.last_url = current_url
        return self._remember_response(last_status, last_content, self.last_url)

    def _curl_enabled(self) -> bool:
        if self._curl_disabled:
            return False
        if self._curl_session is not None:
            return True
        try:
            import curl_cffi.requests  # noqa: F401
        except Exception:
            self._curl_disabled = True
            return False
        return True

    def _cookie_header(self, url: str) -> str:
        try:
            request = urllib.request.Request(url)
            self.cookie_jar.add_cookie_header(request)
            return request.get_header("Cookie") or ""
        except Exception:
            return ""

    def _absorb_cookies(self, response) -> None:
        try:
            cookie_holder = getattr(response, "cookies", None)
            jar = getattr(cookie_holder, "jar", None)
            cookies = list(jar) if jar is not None else list(cookie_holder or [])
        except Exception:
            return
        for cookie in cookies:
            name = getattr(cookie, "name", "")
            value = getattr(cookie, "value", "")
            domain = getattr(cookie, "domain", "") or ""
            path = getattr(cookie, "path", "/") or "/"
            if not name:
                continue
            if isinstance(cookie, http.cookiejar.Cookie):
                try:
                    self.cookie_jar.set_cookie(cookie)
                    continue
                except Exception:
                    pass
            try:
                self.cookie_jar.set_cookie(http.cookiejar.Cookie(
                    0, name, value, None, False, domain, True, domain.startswith("."),
                    path, True, False, None, False, None, None, {}))
            except Exception:
                pass

    def _curl_request(self, method: str, url: str, headers, data=None):
        import curl_cffi.requests as curl_requests
        if self._curl_session is None:
            impersonate = os.environ.get("CTB988_CURL_IMPERSONATE", "chrome133")
            try:
                self._curl_session = curl_requests.Session(impersonate=impersonate)
            except Exception:
                self._curl_session = curl_requests.Session(impersonate="chrome124")
        request_headers = dict(headers or {})
        cookie = self._cookie_header(url)
        if cookie:
            request_headers["Cookie"] = cookie
        current_url, current_method, current_data = url, method, data
        self._blocked_redirect = False
        with _http_timing(method, url):
            for _hop in range(6):
                response = self._curl_session.request(current_method, current_url, headers=request_headers,
                                                      data=current_data, timeout=self.timeout, allow_redirects=False)
                self._absorb_cookies(response)
                status = int(getattr(response, "status_code", 0))
                location = (getattr(response, "headers", {}) or {}).get("Location")
                # 只跟随同源跳转；跨站地址一律不请求（避免把会话带到别的站点）。
                if status in (301, 302, 303, 307, 308) and location:
                    target = urllib.parse.urljoin(current_url, location)
                    if urllib.parse.urlsplit(target)[:2] == urllib.parse.urlsplit(url)[:2]:
                        current_url = target
                        if status == 303:
                            current_method, current_data = "GET", None
                        continue
                    # 跨站跳转：不请求目标站，按“被拦截”处理（与旧版读取守卫一致）。
                    self._blocked_redirect = True
                    return self._remember_response(0, b"", url)
                break
        self.last_url = str(getattr(response, "url", current_url))
        content = getattr(response, "content", b"") or b""
        encoding = (getattr(response, "headers", {}) or {}).get("Content-Encoding")
        return self._remember_response(int(getattr(response, "status_code", 0)),
                                       _decode_content(content, encoding), self.last_url)

    def _remember_response(self, status, content, final_url):
        self._last_response = (status, content, final_url)
        return self._last_response

    def take_last_response(self):
        """Consume the just-fetched login page once; never cache member records."""
        response, self._last_response = self._last_response, None
        return response

    @contextmanager
    def login_connections(self, reuse_connections=True, guarded_reuse=False):
        """Only a full login uses pooling; restore ordinary reads on every exit."""
        from .login_transport import LoginConnectionPool, LoginHTTPHandler, LoginHTTPSHandler
        original = self.opener
        pool = LoginConnectionPool(self.ssl_context, reuse_connections=reuse_connections,
                                   guarded_reuse=guarded_reuse)
        from .business_read import BusinessReadRedirectGuard
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(self.cookie_jar), LoginHTTPHandler(pool), LoginHTTPSHandler(pool),
            BusinessReadRedirectGuard(self))
        try:
            yield pool
        finally:
            self.opener = original
            pool.close()

    def load_from_storage_state(self, file_path: str, base_url: str) -> bool:
        """从已保存的标准 storage_state.json 快速载入会话 Cookie，实现 0.1s 极速复用。"""
        if not file_path or not os.path.isfile(file_path):
            return False
        try:
            with open(file_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            from .session_transport import session_user_agent
            self.user_agent = session_user_agent(data, base_url) or USER_AGENT
            cookies = data.get("cookies", [])
            parsed = urllib.parse.urlsplit(base_url)
            default_domain = parsed.hostname or ""
            for c in cookies:
                name = c.get("name")
                value = c.get("value")
                domain = c.get("domain") or default_domain
                path = c.get("path") or "/"
                if name and value:
                    cookie = http.cookiejar.Cookie(
                        version=0,
                        name=name,
                        value=value,
                        port=None,
                        port_specified=False,
                        domain=domain,
                        domain_specified=bool(domain),
                        domain_initial_dot=domain.startswith("."),
                        path=path,
                        path_specified=bool(path),
                        secure=bool(c.get("secure")),
                        expires=c.get("expires") if c.get("expires") and c.get("expires") > 0 else None,
                        discard=False,
                        comment=None,
                        comment_url=None,
                        rest={},
                    )
                    self.cookie_jar.set_cookie(cookie)
            logger.info("event=storage_state_loaded_to_protocol_session count=%d", len(cookies))
            return True
        except Exception as e:
            logger.warning("event=load_storage_state_to_protocol_failed error=%s", type(e).__name__)
            return False

    def get(self, url: str, headers: Optional[Dict[str, str]] = None) -> Tuple[int, bytes, str]:
        req_headers = {
            "User-Agent": self.user_agent,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            # 网站页面 284KB，gzip 后约 48KB，读取时间可从数秒降到约 1 秒。
            "Accept-Encoding": "gzip",
            "Connection": "keep-alive",
        }
        if headers:
            req_headers.update(headers)

        if self._bridge_enabled():
            try:
                return self._bridge_request("GET", url, req_headers)
            except Exception as error:
                self._last_http_error = f"bridge:{type(error).__name__}:{str(error)[:80]}"
                logger.warning("event=fast_protocol_bridge_get_failed error=%s", type(error).__name__)

        if self._curl_enabled():
            try:
                return self._curl_request("GET", url, req_headers)
            except Exception as error:
                self._last_http_error = f"curl:{type(error).__name__}:{str(error)[:80]}"
                logger.warning("event=fast_protocol_curl_get_failed error=%s", type(error).__name__)

        req = urllib.request.Request(url, headers=req_headers, method="GET")
        try:
            with _http_timing("GET", url), self.opener.open(req, timeout=self.timeout) as resp:
                self.last_url = resp.geturl()
                status = resp.status if hasattr(resp, "status") else 200
                content = _decode_content(resp.read(), resp.headers.get("Content-Encoding"))
                return self._remember_response(status, content, self.last_url)
        except urllib.error.HTTPError as e:
            self.last_url = e.geturl()
            return self._remember_response(e.code, _decode_content(e.read(), e.headers.get("Content-Encoding")), self.last_url)
        except Exception as e:
            self._last_http_error = f"{getattr(self, '_last_http_error', '')}|url:{type(e).__name__}:{str(e)[:80]}"
            logger.warning("event=fast_protocol_get_failed url=%s error=%s", safe_url(url), type(e).__name__)
            return self._remember_response(0, b"", url)

    def post(
        self,
        url: str,
        data: Dict[str, Any],
        headers: Optional[Dict[str, str]] = None,
    ) -> Tuple[int, bytes, str]:
        encoded_data = urllib.parse.urlencode(data).encode("utf-8")
        req_headers = {
            "User-Agent": self.user_agent,
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            "Origin": urllib.parse.urlsplit(url).scheme + "://" + urllib.parse.urlsplit(url).netloc,
            "Referer": url,
        }
        if headers:
            req_headers.update(headers)

        if self._bridge_enabled():
            try:
                return self._bridge_request("POST", url, req_headers, data=encoded_data)
            except Exception as error:
                logger.warning("event=fast_protocol_bridge_post_failed error=%s", type(error).__name__)

        if self._curl_enabled():
            try:
                return self._curl_request("POST", url, req_headers, data=encoded_data)
            except Exception as error:
                logger.warning("event=fast_protocol_curl_post_failed error=%s", type(error).__name__)

        req = urllib.request.Request(url, data=encoded_data, headers=req_headers, method="POST")
        try:
            with _http_timing("POST", url), self.opener.open(req, timeout=self.timeout) as resp:
                self.last_url = resp.geturl()
                status = resp.status if hasattr(resp, "status") else 200
                content = resp.read()
                return self._remember_response(status, content, self.last_url)
        except urllib.error.HTTPError as e:
            self.last_url = e.geturl()
            return self._remember_response(e.code, e.read(), self.last_url)
        except Exception as e:
            logger.warning("event=fast_protocol_post_failed url=%s error=%s", safe_url(url), type(e).__name__)
            return self._remember_response(0, b"", url)

    def get_cookies_list(self, base_url: str = "") -> List[Dict[str, Any]]:
        domain = ""
        if base_url:
            try:
                parsed = urllib.parse.urlsplit(base_url)
                domain = parsed.hostname or ""
            except Exception:
                domain = ""

        cookies_list = []
        for cookie in self.cookie_jar:
            c_domain = cookie.domain
            if not c_domain or c_domain == "":
                c_domain = domain
            # Playwright/Chromium 需要前导点才会把父域 Cookie 发给 www 子域；
            # curl_cffi 返回的 "ctbwp.com" 不带点，会让浏览器窗口变成未登录白板。
            elif not c_domain.startswith(".") and domain and c_domain != domain and domain.endswith("." + c_domain):
                c_domain = "." + c_domain
            cookies_list.append({
                "name": cookie.name,
                "value": cookie.value,
                "domain": c_domain,
                "path": cookie.path or "/",
                "expires": cookie.expires if cookie.expires else -1,
                "httpOnly": bool(cookie.has_nonstandard_attr("HttpOnly")),
                "secure": bool(cookie.secure),
                "sameSite": "Lax",
            })

        if domain:
            cookies_list.append({
                "name": "lang",
                "value": "CH",
                "domain": domain,
                "path": "/",
                "expires": -1,
                "httpOnly": False,
                "secure": False,
                "sameSite": "Lax",
            })
            cookies_list.append({
                "name": "language",
                "value": "CH",
                "domain": domain,
                "path": "/",
                "expires": -1,
                "httpOnly": False,
                "secure": False,
                "sameSite": "Lax",
            })
        return cookies_list

    def export_to_storage_state(self, file_path: str, base_url: str) -> bool:
        """将当前会话的 Cookie 导出为标准 Playwright storageState JSON 文件，供浏览器秒开。"""
        if not file_path:
            return False
        try:
            parsed = urllib.parse.urlsplit(base_url)
            cookies_list = self.get_cookies_list(base_url)
            data = {
                "cookies": cookies_list,
                "origins": [
                    {
                        "origin": f"{parsed.scheme}://{parsed.netloc}",
                        "localStorage": [],
                    }
                ],
            }
            if self.user_agent != USER_AGENT:
                from .session_transport import save_session_identity
                save_session_identity(data, f"{parsed.scheme}://{parsed.netloc}", self.user_agent)
            write_storage_state(file_path, data)
            logger.info("event=storage_state_exported_success cookies_count=%d", len(cookies_list))
            return True
        except Exception as e:
            logger.warning("event=storage_state_export_failed error=%s", type(e).__name__)
            return False


def extract_js_redirect_url(html_or_script: str) -> Optional[str]:
    """从页面 HTML 或 JavaScript 脚本中解析 location 重定向或 goTo 目标。
    
    能够完美处理被网站反爬虫机制混淆拆分的字符串拼接（如 'ht' + 'tp://www.' + 'ctbwp.com/login.jsp?e=5'）。
    """
    if not html_or_script:
        return None
    # 剔除块级注释 /* ... */，防止注释内的示例代码干扰真实跳转
    clean_text = re.sub(r"/\*.*?\*/", "", html_or_script, flags=re.DOTALL)
    # 若输入是完整 HTML 页面，只在 <script> 块内解析 JS 跳转，避免误匹配 <a onclick="location.href=..."> 等按钮属性
    has_html_markup = bool(re.search(r"<(?:!doctype|html|head|body|form|div|table|a\b)", clean_text, re.I))
    if has_html_markup:
        script_blocks = re.findall(r"<script\b[^>]*>([\s\S]*?)</script>", clean_text, re.I)
        js_targets = script_blocks
    else:
        js_targets = [clean_text]
    patterns = [
        r"(?:(?:window|top|parent|self|document)\.)*location\.(?:replace|assign)\s*\(([^;\r\n<>]+)\)",
        r"(?:(?:window|top|parent|self|document)\.)*location(?:\.href)?\s*=\s*([^;\r\n<>]+)",
        r"var\s+goTo\s*=\s*([^;\r\n<>]+)",
    ]
    for target in js_targets:
        for pat in patterns:
            m = re.search(pat, target, re.I)
            if m:
                expr = m.group(1).strip()
                # 提取表达式中所有由单双引号包裹的字符串片段并拼接
                parts = re.findall(r"""(?:'([^']*)'|"([^"]*)")""", expr)
                if parts:
                    resolved = "".join(p[0] or p[1] for p in parts).strip()
                    if resolved and not re.search(r"\s", resolved):
                        return resolved
    meta_m = re.search(
        r"""<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*["'][^"']*?url\s*=\s*([^"'\s>]+)["']?""",
        clean_text,
        re.I,
    )
    if meta_m:
        resolved = meta_m.group(1).strip().strip("'\"")
        if resolved:
            return resolved
    return None


def _get_with_redirects(
    session: FastProtocolSession,
    url: str,
    max_hops: int = 5,
    referer: Optional[str] = None,
) -> Tuple[int, str, str]:
    """循环跟随页面中的 JS location.replace / location.href / window.top.location / goTo 重定向。"""
    from .login_evidence import CheckedLoginSession, LoginEvidenceError, business_page
    checked = isinstance(session, CheckedLoginSession)
    visited = set()
    cur_url = url
    headers = {"Referer": referer} if referer else {}
    for _ in range(max_hops):
        visited.add(cur_url)
        status, content, final_url = session.get(cur_url, headers=headers)
        html = content.decode("utf-8", errors="ignore")
        # 已到达真实业务页面时不再解析页面内的导航/登出 JS 跳转
        if business_page(html):
            return status, html, final_url
        # 已到达登录表单页时不再解析页面内的语言切换或按钮脚本
        if (
            re.search(r'(?:name|id)\s*=\s*["\']valid["\']', html, re.I)
            and re.search(r'type\s*=\s*["\']password["\']', html, re.I)
        ):
            return status, html, final_url
        rel = extract_js_redirect_url(html)
        if rel:
            next_url = urllib.parse.urljoin(final_url, rel)
            if checked:
                session.authorize_redirect(final_url, next_url)
                if next_url in visited:
                    raise LoginEvidenceError("site_shield")
            if next_url != cur_url:
                headers = {"Referer": final_url}
                cur_url = next_url
                continue
        return status, html, final_url
    if checked:
        raise LoginEvidenceError("site_shield")
    return status, html, cur_url


def _extract_frame_src(html: str) -> Optional[str]:
    """从 frameset/frame 或 iframe 外壳中提取首个有效目标 src（跳过 blank/js/WAF iframe）。"""
    if not html:
        return None
    clean = re.sub(r"<!--[\s\S]*?-->", "", html)
    patterns = [
        r"""<frame\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))""",
        r"""<iframe\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))""",
    ]
    for pat in patterns:
        for m in re.finditer(pat, clean, re.I):
            raw = unescape((m.group(1) or m.group(2) or m.group(3) or "").strip())
            low = raw.lower()
            if (
                not raw
                or low.startswith(("about:", "javascript:", "data:", "#"))
                or "_incapsula_resource" in low
                or "/tlbcp" in low
            ):
                continue
            return raw
    return None


def _parse_html_attrs(tag_attrs: str) -> Dict[str, str]:
    attrs: Dict[str, str] = {}
    for m in re.finditer(r"""([a-zA-Z_:][\w:.-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?""", tag_attrs):
        key = m.group(1).lower()
        val = m.group(2) if m.group(2) is not None else (
            m.group(3) if m.group(3) is not None else (m.group(4) if m.group(4) is not None else "")
        )
        attrs[key] = unescape(val)
    return attrs


def _extract_html_form_submission(
    html: str,
    current_url: str,
    *,
    prefer_keywords: Tuple[str, ...] = (),
    default_method: str = "POST",
) -> Optional[Tuple[str, str, Dict[str, str]]]:
    """提取页面中用于确认/自动提交的 <form>（保留所有隐藏字段与匹配的确认按钮）。"""
    if not html:
        return None
    clean = re.sub(r"<!--[\s\S]*?-->", "", html)
    forms = list(re.finditer(r"<form\b([^>]*)>([\s\S]*?)</form>", clean, re.I))
    if not forms:
        return None

    reject_words = ("disagree", "decline", "cancel", "logout", "exit", "不同意", "取消", "退出")
    best_form = None
    best_score = -10
    for f_match in forms:
        f_attrs = _parse_html_attrs(f_match.group(1))
        f_body = f_match.group(2)
        combined_low = (f_match.group(1) + " " + f_body).lower()
        score = 0
        if prefer_keywords:
            if any(k.lower() in combined_low for k in prefer_keywords):
                score += 5
        if any(w in combined_low for w in reject_words) and score == 0:
            score -= 2
        if score > best_score:
            best_score = score
            best_form = (f_attrs, f_body)

    if not best_form:
        return None
    f_attrs, f_body = best_form
    action_raw = (f_attrs.get("action") or "").strip()
    if action_raw.lower().startswith("javascript:"):
        return None
    action_url = urllib.parse.urljoin(current_url, action_raw) if action_raw else current_url
    method = (f_attrs.get("method") or default_method).strip().upper()
    if method not in ("GET", "POST"):
        method = default_method

    data: Dict[str, str] = {}
    submit_candidates: List[Tuple[int, str, str]] = []
    for inp in re.finditer(r"<input\b([^>]*)>", f_body, re.I):
        attrs = _parse_html_attrs(inp.group(1))
        itype = (attrs.get("type") or "text").lower()
        name = attrs.get("name", "").strip()
        value = attrs.get("value", "")
        if not name:
            continue
        if itype in ("submit", "button", "image"):
            label = f"{name} {value}".lower()
            if any(w in label for w in reject_words):
                continue
            prio = 2 if (prefer_keywords and any(k.lower() in label for k in prefer_keywords)) else 1
            submit_candidates.append((prio, name, value))
        elif itype in ("checkbox", "radio"):
            if "checked" in attrs or (prefer_keywords and any(k.lower() in f"{name} {value}".lower() for k in prefer_keywords)):
                data[name] = value or "on"
        elif itype != "reset":
            data[name] = value

    for btn in re.finditer(r"<button\b([^>]*)>([\s\S]*?)</button>", f_body, re.I):
        attrs = _parse_html_attrs(btn.group(1))
        btype = (attrs.get("type") or "submit").lower()
        name = attrs.get("name", "").strip()
        value = attrs.get("value", "")
        inner = re.sub(r"<[^>]+>", "", btn.group(2)).strip()
        if not name or btype == "reset":
            continue
        label = f"{name} {value} {inner}".lower()
        if any(w in label for w in reject_words):
            continue
        prio = 2 if (prefer_keywords and any(k.lower() in label for k in prefer_keywords)) else 1
        submit_candidates.append((prio, name, value or inner))

    if submit_candidates:
        submit_candidates.sort(key=lambda item: item[0], reverse=True)
        _, s_name, s_val = submit_candidates[0]
        data[s_name] = s_val

    return method, action_url, data


def _extract_confirm_link(html: str, current_url: str, keywords: Tuple[str, ...]) -> Optional[str]:
    """从条款/公告页提取“同意/继续”超链接或 onclick 跳转目标。"""
    if not html:
        return None
    clean = re.sub(r"<!--[\s\S]*?-->", "", html)
    reject_words = ("disagree", "decline", "cancel", "logout", "exit", "不同意", "取消", "退出")
    for m in re.finditer(r"""<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)</a>""", clean, re.I):
        href = unescape((m.group(1) or m.group(2) or "").strip())
        inner = re.sub(r"<[^>]+>", "", m.group(3)).strip()
        combined = f"{href} {inner}".lower()
        if not href or href.lower().startswith(("javascript:", "#")) or any(w in combined for w in reject_words):
            continue
        if any(k.lower() in combined for k in keywords):
            return urllib.parse.urljoin(current_url, href)

    for m in re.finditer(r"""<(?:a|button|input)\b([^>]*\bonclick\s*=\s*(?:"[^"]*"|'[^']*')[^>]*)>""", clean, re.I):
        attrs = _parse_html_attrs(m.group(1))
        onclick = attrs.get("onclick", "")
        label = f"{attrs.get('name', '')} {attrs.get('value', '')} {attrs.get('id', '')} {onclick}".lower()
        if any(w in label for w in reject_words):
            continue
        if any(k.lower() in label for k in keywords):
            target = extract_js_redirect_url(onclick)
            if target:
                return urllib.parse.urljoin(current_url, target)
    return None


def _submit_page_action(
    session: FastProtocolSession,
    method: str,
    target_url: str,
    data: Dict[str, str],
    referer: str,
) -> Tuple[str, str]:
    """执行表单提交或链接跳转，并在返回体存在 JS 重定向时继续跟随。"""
    from .login_evidence import CheckedLoginSession, business_page
    if isinstance(session, CheckedLoginSession):
        session.authorize_redirect(referer, target_url)
    if method == "GET":
        if data:
            parsed = urllib.parse.urlsplit(target_url)
            q = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
            q.extend((k, v) for k, v in data.items())
            target_url = urllib.parse.urlunsplit((
                parsed.scheme, parsed.netloc, parsed.path, urllib.parse.urlencode(q), parsed.fragment
            ))
        _, html, next_url = _get_with_redirects(session, target_url, referer=referer)
        return next_url, html
    _, resp_bytes, next_url = session.post(target_url, data, headers={"Referer": referer})
    html = resp_bytes.decode("utf-8", errors="ignore")
    if not business_page(html):
        redir = extract_js_redirect_url(html)
        if redir:
            redir_url = urllib.parse.urljoin(next_url, redir)
            _, html, next_url = _get_with_redirects(session, redir_url, referer=target_url)
    return next_url, html


def _advance_post_pin_session(
    session: FastProtocolSession,
    base_url: str,
    is_sub: bool,
    cur_url: str,
    cur_html: str,
    max_steps: int = 8,
) -> Tuple[str, str]:
    """PIN 校验后的多步状态机：自动处理 2FA、条款、公告、JS 重定向与 frameset 外壳穿透。"""
    from .login_evidence import CheckedLoginSession, authenticated, business_page
    checked = isinstance(session, CheckedLoginSession)
    target_home = urllib.parse.urljoin(base_url.rstrip("/") + "/", "subacc.jsp" if is_sub else "playerhk.jsp")
    visited_gets = set()
    submitted_forms = set()
    handled_2fa = False
    handled_terms = False
    handled_ann = False
    probed_terms = False
    probed_ann = False
    probed_home = False

    terms_keywords = ("agree", "accept", "continue", "confirm", "同意", "继续", "确定")
    ann_keywords = ("proceed", "continue", "enter", "ok", "继续", "进入", "确定")
    login_paths = ("/_index.jsp", "/_index_ctb.jsp", "/login.jsp")

    for _ in range(max_steps):
        last_resp = getattr(session, "last_login_response", None)
        if authenticated(last_resp, base_url, is_sub):
            return last_resp[2], last_resp[1].decode("utf-8", errors="ignore")

        parsed_cur = urllib.parse.urlsplit(cur_url)
        path_cur = parsed_cur.path.lower()
        query_cur = parsed_cur.query.lower()
        html_low = cur_html.lower()

        # 明确被踢回登录页或访问拒绝时不再空转
        if path_cur.endswith("/login.jsp") or "accessdenied" in query_cur or re.search(r"(?:^|&)e=\d+", query_cur):
            break

        # 1. 2FA 跳过
        if not handled_2fa and ("two_factor" in path_cur or "/2fa" in path_cur or "two_factor" in html_low):
            handled_2fa = True
            tfa_status_url = urllib.parse.urljoin(cur_url, "/2fa?mode=status")
            _, c_st, _ = session.get(tfa_status_url, headers={"Referer": cur_url, "X-Requested-With": "XMLHttpRequest"})
            csrf_tok = ""
            is_enabled = False
            lock_status = "normal"
            try:
                data_st = json.loads(c_st.decode("utf-8", errors="ignore"))
                csrf_tok = data_st.get("csrf_token", "")
                is_enabled = bool(data_st.get("enabled"))
                lock_status = data_st.get("lockStatus", "normal")
            except Exception:
                pass

            post_2fa_url = urllib.parse.urljoin(cur_url, "/2fa")
            tfa_mode = "bypass_2fa_login" if (not is_enabled or lock_status == "whitelist") else "choice_off"
            _, c_post, _ = session.post(
                post_2fa_url,
                {"mode": tfa_mode, "csrf_token": csrf_tok},
                headers={"Referer": cur_url, "X-Requested-With": "XMLHttpRequest"},
            )
            c_post_str = c_post.decode("utf-8", errors="ignore")
            if "Not eligible" in c_post_str or '"error"' in c_post_str:
                alt_mode = "choice_off" if tfa_mode == "bypass_2fa_login" else "bypass_2fa_login"
                _, c_post, _ = session.post(
                    post_2fa_url,
                    {"mode": alt_mode, "csrf_token": csrf_tok},
                    headers={"Referer": cur_url, "X-Requested-With": "XMLHttpRequest"},
                )
                c_post_str = c_post.decode("utf-8", errors="ignore")

            next_after_2fa = "/terms.jsp"
            try:
                post_json = json.loads(c_post_str)
                for key in ("redirect", "redirectUrl", "url", "next"):
                    if isinstance(post_json.get(key), str) and post_json[key].strip():
                        next_after_2fa = post_json[key].strip()
                        break
            except Exception:
                pass
            probed_home = False
            next_2fa_url = urllib.parse.urljoin(cur_url, next_after_2fa)
            visited_gets.add(next_2fa_url)
            _, cur_html, cur_url = _get_with_redirects(session, next_2fa_url, referer=post_2fa_url)
            continue

        # 2. 条款确认页（优先解析真实 form/link，保留隐藏字段；解析不到再回退经典 POST）
        if not handled_terms and ("terms.jsp" in path_cur or "terms.jsp" in html_low):
            if "terms.jsp" not in path_cur and "<form" not in html_low and not any(k in html_low for k in ("agree", "同意")):
                terms_url = urllib.parse.urljoin(cur_url, "/terms.jsp")
                if terms_url not in visited_gets:
                    visited_gets.add(terms_url)
                    _, cur_html, cur_url = _get_with_redirects(session, terms_url, referer=cur_url)
                    continue
            handled_terms = True
            probed_home = False
            form_info = _extract_html_form_submission(cur_html, cur_url, prefer_keywords=terms_keywords, default_method="POST")
            if form_info:
                method, action_url, form_data = form_info
                cur_url, cur_html = _submit_page_action(session, method, action_url, form_data, cur_url)
                continue
            link_url = _extract_confirm_link(cur_html, cur_url, terms_keywords)
            if link_url:
                if checked:
                    session.authorize_redirect(cur_url, link_url)
                visited_gets.add(link_url)
                _, cur_html, cur_url = _get_with_redirects(session, link_url, referer=cur_url)
                continue
            terms_post_url = cur_url if "terms.jsp" in path_cur else urllib.parse.urljoin(cur_url, "/terms.jsp")
            cur_url, cur_html = _submit_page_action(
                session, "POST", terms_post_url, {"agree": "Agree", "action": "agree"}, cur_url
            )
            continue

        # 3. 公告确认页
        if not handled_ann and (
            "announcement.jsp" in path_cur
            or (
                "announcement.jsp" in html_low
                and re.search(r'(?:name|value)\s*=\s*["\']proceed["\']|>\s*(?:Proceed|继续|进入|确定)\s*<', cur_html, re.I)
            )
        ):
            handled_ann = True
            probed_home = False
            form_info = _extract_html_form_submission(cur_html, cur_url, prefer_keywords=ann_keywords, default_method="POST")
            if form_info:
                method, action_url, form_data = form_info
                cur_url, cur_html = _submit_page_action(session, method, action_url, form_data, cur_url)
                continue
            link_url = _extract_confirm_link(cur_html, cur_url, ann_keywords)
            if link_url:
                if checked:
                    session.authorize_redirect(cur_url, link_url)
                visited_gets.add(link_url)
                _, cur_html, cur_url = _get_with_redirects(session, link_url, referer=cur_url)
                continue
            ann_post_url = cur_url if "announcement.jsp" in path_cur else urllib.parse.urljoin(cur_url, "/announcement.jsp")
            cur_url, cur_html = _submit_page_action(
                session, "POST", ann_post_url, {"proceed": "Proceed", "action": "proceed"}, cur_url
            )
            continue

        # 4. 非业务页的 JS / meta 跳转
        if not business_page(cur_html):
            redir = extract_js_redirect_url(cur_html)
            if redir:
                next_url = urllib.parse.urljoin(cur_url, redir)
                if next_url not in visited_gets:
                    if checked:
                        session.authorize_redirect(cur_url, next_url)
                    visited_gets.add(next_url)
                    _, cur_html, cur_url = _get_with_redirects(session, next_url, referer=cur_url)
                    continue

        # 5. frameset / frame 外壳穿透（绝不盲目回跳登录壳 _index.jsp）
        if re.search(r"<frameset|<frame\b", cur_html, re.I):
            frame_src = _extract_frame_src(cur_html)
            if frame_src:
                frame_url = urllib.parse.urljoin(cur_url, frame_src)
                frame_path = urllib.parse.urlsplit(frame_url).path.lower()
                if any(frame_path.endswith(p) for p in login_paths):
                    # 会员页返回指向 _index.jsp 的外壳时，优先探测是否卡在条款/公告页
                    if not is_sub and not handled_terms and not probed_terms:
                        probed_terms = True
                        terms_url = urllib.parse.urljoin(base_url.rstrip("/") + "/", "terms.jsp")
                        visited_gets.add(terms_url)
                        _, cur_html, cur_url = _get_with_redirects(session, terms_url, referer=cur_url)
                        continue
                    if not is_sub and not handled_ann and not probed_ann:
                        probed_ann = True
                        ann_url = urllib.parse.urljoin(base_url.rstrip("/") + "/", "announcement.jsp")
                        visited_gets.add(ann_url)
                        _, cur_html, cur_url = _get_with_redirects(session, ann_url, referer=cur_url)
                        continue
                elif frame_url not in visited_gets:
                    if checked:
                        session.authorize_redirect(cur_url, frame_url)
                    visited_gets.add(frame_url)
                    _, cur_html, cur_url = _get_with_redirects(session, frame_url, referer=cur_url)
                    continue

        # 6. 自动提交的中间表单（例如 verifypin 返回的 <form> + document.forms[0].submit()）
        if len(cur_html) < 4096 and "<form" in html_low and re.search(r"\.submit\s*\(\s*\)", cur_html, re.I):
            form_info = _extract_html_form_submission(cur_html, cur_url, default_method="POST")
            if form_info:
                method, action_url, form_data = form_info
                form_key = (method, action_url)
                if form_key not in submitted_forms:
                    submitted_forms.add(form_key)
                    cur_url, cur_html = _submit_page_action(session, method, action_url, form_data, cur_url)
                    continue

        # 7. 进入目标主页面（子账号 subacc.jsp / 会员 playerhk.jsp）
        if not probed_home:
            probed_home = True
            visited_gets.add(target_home)
            _, cur_html, cur_url = _get_with_redirects(session, target_home, referer=cur_url)
            continue

        break

    return cur_url, cur_html


def fetch_actual_login_page(session: FastProtocolSession, target_url: str) -> Tuple[int, str, str]:
    """穿透 JS location.replace 重定向与 frameset 嵌套框架，获取包含真实登录表单与 valid 的页面。"""
    status, html, current_url = _get_with_redirects(session, target_url)

    # 穿透 frameset 嵌套框架
    if "<frame" in html.lower():
        frame_srcs = re.findall(r"<frame[^>]*src=['\"]([^'\"]+)['\"]", html, re.I)
        for fsrc in frame_srcs:
            furl = urllib.parse.urljoin(current_url, fsrc)
            f_status, f_html, f_url = _get_with_redirects(session, furl, referer=current_url)
            # 判断是否找到了带有 valid 或 uid2/pass2/form1 的登录页面
            if (
                'name="valid"' in f_html
                or "name='valid'" in f_html
                or 'id="valid"' in f_html
                or "id='valid'" in f_html
                or 'uid2' in f_html
                or 'form1' in f_html
            ):
                return f_status, f_html, f_url

    return status, html, current_url


def _complete_current_pin_page(status, page_url, html, base_url, username):
    """Reuse only this attempt's complete, same-account PIN challenge response."""
    try:
        expected, actual = urllib.parse.urlsplit(base_url), urllib.parse.urlsplit(page_url)
        if (status != 200 or (actual.scheme, actual.netloc) != (expected.scheme, expected.netloc)
                or actual.username or actual.password or actual.path != "/validate_pin.jsp"
                or actual.fragment or re.search(r"(?:^|&)(?:e|accessdenied)=", actual.query, re.I)
                or not re.search(r"</html\s*>", html, re.I) or not re.search(r"</body\s*>", html, re.I)):
            return False
        # Comments are not live challenges; duplicate declarations are ambiguous.
        markup = re.sub(r"<!--[\s\S]*?-->", "", html)
        values = [re.findall(r"\bvar\s+" + field + r"\s*=\s*['\"]([^'\"]+)['\"]", markup)
                  for field in ("u", "r1", "r2")]
        return all(len(value) == 1 for value in values) and values[0][0] == username
    except (TypeError, ValueError):
        return False


def _decode_content(data: bytes, encoding) -> bytes:
    # 只处理 gzip；解压失败保留原始字节，由调用方按"读取失败"处理，绝不当成空数据。
    if data and encoding and "gzip" in str(encoding).lower():
        try:
            return gzip.decompress(data)
        except (OSError, EOFError):
            return data
    return data

_SECURE_LOGIN_HOSTS = {"ctb988.com", "www.ctb988.com", "ctbwp.com", "www.ctbwp.com", "ctb288.net", "www.ctb288.net"}


def normalize_login_url(base_url: Optional[str]) -> str:
    """统一登录地址：缺协议补 https；官方域名用 http 时一律升级为 https。

    本地回环地址（127.0.0.1 / localhost）保持原协议，便于自动化测试。
    """
    url = (base_url or "https://www.ctbwp.com").strip()
    if not re.match(r"^https?://", url, re.I):
        url = "https://" + url
    try:
        host = (urllib.parse.urlsplit(url).hostname or "").lower()
    except Exception:
        host = ""
    if url.lower().startswith("http://") and host in _SECURE_LOGIN_HOSTS:
        url = "https://" + url[len("http://"):]
    return url


def protocol_login(
    base_url: str,
    username: str,
    password: str,
    pin: str = "0000",
    timeout: float = 8.0,
    max_captcha_retries: int = 6,
    account_type: str = "auto",
    is_sub: Optional[bool] = None,
    reuse_connections: bool = True,
    guarded_reuse: bool = False,
    verify_final_page: bool = True,
) -> ProtocolLoginResult:
    """以纯底层 HTTP 协议极速发包登录，毫秒级流转全链路（登录->PIN->2FA->条款->主页），彻底消除浏览器等待。"""
    url = normalize_login_url(base_url)

    if is_sub is None:
        is_sub = (account_type == "subaccount") or (account_type == "auto" and (username.lower().startswith("sub") or "sub" in username.lower()))
    else:
        is_sub = bool(is_sub)
        if is_sub and account_type == "auto":
            account_type = "subaccount"

    logger.info("event=protocol_login_start target=%s is_subaccount=%s", safe_url(url), is_sub)
    start_time = time.monotonic()

    # 验证码模型在后台线程预热：等验证码下载回来时模型通常已就绪，省掉首次加载的停顿。
    try:
        from .captcha import warm_captcha_ocr
        threading.Thread(target=warm_captcha_ocr, name="ctb988-captcha-warm", daemon=True).start()
    except Exception:
        pass

    session = FastProtocolSession(timeout=timeout)

    with session.login_connections(reuse_connections=reuse_connections, guarded_reuse=guarded_reuse) as transport:
        from .login_evidence import CheckedLoginSession, LoginEvidenceError, authenticated
        checked = CheckedLoginSession(session)
        try:
            result = _protocol_login_steps(checked, url, username, password, pin, is_sub,
                                           max_captcha_retries, start_time, verify_final_page)
        except LoginEvidenceError as error:
            return ProtocolLoginResult(success=False, final_url="", error_message=str(error))
        if transport.failed:
            return ProtocolLoginResult(success=False, final_url="", error_message="login_connection_failed")
        if result.success:
            if not authenticated(checked.last_login_response, url, is_sub):
                return ProtocolLoginResult(success=False, final_url="", error_message="login_not_confirmed")
            result.session = session
        return result


def _protocol_login_steps(session, url, username, password, pin, is_sub, max_captcha_retries, start_time,
                          verify_final_page: bool = True):

    # 1. 穿透获取真实登录表单页面
    status, html, final_url = fetch_actual_login_page(session, url)
    from .login_evidence import check_challenge
    check_challenge(status, html)

    # 防火墙拦截盾检测：仅当被明确阻断且无任何表单内容时告警
    if (status == 403 or "blocked" in html.lower()) and "uid2" not in html and "valid" not in html:
        logger.warning("event=protocol_shield_detected")
        return ProtocolLoginResult(success=False, final_url=final_url, error_message="该线路开启了防火墙拦截盾，建议切换为备用线路")

    valid_match = re.search(r'name=["\']valid["\'][^>]*value=["\']([^"\']+)["\']', html, re.I)
    if not valid_match:
        valid_match = re.search(r'id=["\']valid["\'][^>]*value=["\']([^"\']+)["\']', html, re.I)
    valid_val = valid_match.group(1) if valid_match else ""

    # 若初始未提取到 valid，备用探测常见的登录路径
    if not valid_val:
        for fallback_sub in ["/_index_ctb.jsp", "/_index.jsp", "/login.jsp"]:
            fb_url = urllib.parse.urljoin(final_url, fallback_sub)
            fb_status, fb_html, fb_actual_url = _get_with_redirects(session, fb_url, referer=final_url)
            vm = re.search(r'name=["\']valid["\'][^>]*value=["\']([^"\']+)["\']', fb_html, re.I)
            if not vm:
                vm = re.search(r'id=["\']valid["\'][^>]*value=["\']([^"\']+)["\']', fb_html, re.I)
            if vm:
                valid_val = vm.group(1)
                final_url = fb_actual_url
                html = fb_html
                break

    if not valid_val:
        logger.warning("event=protocol_login_valid_missing fallback")
        return ProtocolLoginResult(success=False, final_url=final_url, error_message="未能提取有效登录令牌")

    def _refresh_valid_token():
        nonlocal valid_val, final_url, html
        try:
            st_r, html_r, url_r = fetch_actual_login_page(session, url)
            vm_r = re.search(r'name=["\']valid["\'][^>]*value=["\']([^"\']+)["\']', html_r, re.I)
            if not vm_r:
                vm_r = re.search(r'id=["\']valid["\'][^>]*value=["\']([^"\']+)["\']', html_r, re.I)
            if vm_r:
                valid_val = vm_r.group(1)
                final_url = url_r
                html = html_r
        except Exception:
            pass

    effective_retries = max(int(max_captcha_retries or 2), 3)
    for attempt in range(1, effective_retries + 1):
        # 2. 获取验证码图片并识别
        captcha_url = urllib.parse.urljoin(final_url, f"/img.jpg?t={int(time.time() * 1000)}")
        _, img_bytes, _ = session.get(captcha_url, headers={"Referer": final_url})
        if not img_bytes:
            if attempt < effective_retries:
                _refresh_valid_token()
            continue

        with diagnostic_stage(logger, "login_captcha"):
            captcha_code = recognize_captcha(img_bytes)
        if not captcha_code:
            logger.info("event=protocol_captcha_empty_retrying attempt=%d", attempt)
            continue

        # 3. 计算密码散列
        pass_hash = compute_login_hashes(username, password, valid_val, captcha_code)

        # 4. 提交登录表单 POST /login
        login_post_url = urllib.parse.urljoin(final_url, "/login")
        post_data = {
            "uid": username,
            "pass": pass_hash,
            "code": captcha_code,
            "valid": valid_val,
            "lang": "CH",
            "ssl": "https:",
        }
        status, post_content, after_login_url = session.post(
            login_post_url,
            post_data,
            headers={"Referer": final_url},
        )
        after_html = post_content.decode("utf-8", errors="ignore")

        # 5. 校验登录结果明确报错或重定向回 login.jsp
        parsed_after = urllib.parse.urlsplit(after_login_url)
        path_after = parsed_after.path.lower()
        if "login.jsp" in path_after or "e=" in parsed_after.query.lower():
            logger.warning("event=protocol_login_rejected_redirect attempt=%d url=%s", attempt, safe_url(after_login_url))
            err_q = urllib.parse.parse_qs(parsed_after.query).get("e", [""])[0]
            if err_q in ("1", "5"):
                return ProtocolLoginResult(success=False, final_url=after_login_url, error_message=f"账号或密码错误 (e={err_q})")
            if attempt < effective_retries:
                _refresh_valid_token()
            continue

        err_match = re.search(
            r"(帳號或密碼錯誤|密码不正确|验证码错误|帳號不存在|帳號已鎖定|Invalid account or password|Invalid captcha)",
            after_html,
            re.I,
        )
        if err_match:
            err_text = err_match.group(1)
            logger.warning("event=protocol_login_rejected attempt=%d", attempt)
            if "验证码" in err_text or "captcha" in err_text.lower():
                if attempt < effective_retries:
                    _refresh_valid_token()
                continue
            return ProtocolLoginResult(success=False, final_url=after_login_url, error_message=err_text)

        # 如果 POST 直接跳转到了目标主界面或子账号界面，直接返回成功！
        if is_sub:
            if (
                path_after.endswith(("/subacc.jsp", "/member_tree.jsp"))
                or "/member/" in path_after
                or "/select.jsp" in path_after
            ) and "accessdenied" not in parsed_after.query.lower():
                elapsed = time.monotonic() - start_time
                logger.info("event=protocol_subaccount_login_success elapsed=%.2fs url=%s", elapsed, safe_url(after_login_url))
                return ProtocolLoginResult(
                    success=True,
                    final_url=after_login_url,
                    session=session,
                    cookies=session.get_cookies_list(url),
                )
        else:
            if (
                path_after.endswith(("/playerhk.jsp", "/subacc.jsp", "/select.jsp", "/member_tree.jsp"))
            ) and "accessdenied" not in parsed_after.query.lower():
                elapsed = time.monotonic() - start_time
                logger.info("event=protocol_login_success elapsed=%.2fs url=%s", elapsed, safe_url(after_login_url))
                return ProtocolLoginResult(
                    success=True,
                    final_url=after_login_url,
                    session=session,
                    cookies=session.get_cookies_list(url),
                )

        # 6. 跟随 POST /login 后的流转重定向
        next_step_url = after_login_url
        step_html = after_html
        step_status = status

        redirect_target = extract_js_redirect_url(step_html)
        if redirect_target:
            next_step_url = urllib.parse.urljoin(after_login_url, redirect_target)
            step_status, step_html, next_step_url = _get_with_redirects(session, next_step_url, referer=after_login_url)

        parsed_next = urllib.parse.urlsplit(next_step_url)
        path_next = parsed_next.path.lower()
        if "login.jsp" in path_next or "e=" in parsed_next.query.lower():
            logger.warning("event=protocol_login_step_rejected attempt=%d url=%s", attempt, safe_url(next_step_url))
            err_code_m = re.search(r"[?&]e=(\d+)", parsed_next.query)
            err_code = err_code_m.group(1) if err_code_m else ""
            if err_code == "5":
                return ProtocolLoginResult(success=False, final_url=next_step_url, error_message="密码不正确或账号受限 (e=5)")
            elif err_code == "1":
                return ProtocolLoginResult(success=False, final_url=next_step_url, error_message="账号或密码错误 (e=1)")
            elif err_code == "2":
                return ProtocolLoginResult(success=False, final_url=next_step_url, error_message="访问被拒绝或账号受限 (e=2)")
            elif err_code in ("3", "4"):
                return ProtocolLoginResult(success=False, final_url=next_step_url, error_message=f"安全码或安全验证未通过 (e={err_code})")
            else:
                return ProtocolLoginResult(success=False, final_url=next_step_url, error_message="账号或密码错误，请核对")

        # 针对子账号：若流转重定向已到达子账号界面，直接极速返回
        if is_sub:
            if (
                path_next.endswith(("/subacc.jsp", "/member_tree.jsp"))
                or "/member/" in path_next
                or "member_tree" in step_html.lower()
            ) and "accessdenied" not in parsed_next.query.lower():
                elapsed = time.monotonic() - start_time
                logger.info("event=protocol_subaccount_login_success elapsed=%.2fs url=%s", elapsed, safe_url(next_step_url))
                return ProtocolLoginResult(
                    success=True,
                    final_url=next_step_url,
                    session=session,
                    cookies=session.get_cookies_list(url),
                )

        # 7. 若进入 validate_pin.jsp，执行 PIN 码验证（会员与子账号均需验证 PIN 码）
        if "validate_pin" in next_step_url.lower() or "validate_pin" in step_html.lower():
            if _complete_current_pin_page(step_status, next_step_url, step_html, url, username):
                pin_html, pin_actual_url = step_html, next_step_url
            else:
                pin_url = urllib.parse.urljoin(next_step_url, "/validate_pin.jsp")
                _, pin_html, pin_actual_url = _get_with_redirects(session, pin_url, referer=next_step_url)

            m_u = re.search(r"var\s+u\s*=\s*['\"]([^'\"]+)['\"]", pin_html)
            m_r1 = re.search(r"var\s+r1\s*=\s*['\"]([^'\"]+)['\"]", pin_html)
            m_r2 = re.search(r"var\s+r2\s*=\s*['\"]([^'\"]+)['\"]", pin_html)

            pin_u = m_u.group(1) if m_u else username
            pin_r1 = m_r1.group(1) if m_r1 else ""
            pin_r2 = m_r2.group(1) if m_r2 else ""
            clean_pin = pin if pin and pin.isdigit() else "0000"

            pin_hash = compute_pin_hash(pin_u, clean_pin, pin_r1, pin_r2)
            verifypin_url = urllib.parse.urljoin(pin_actual_url, "/verifypin")
            pin_post_data = {
                "code": pin_hash,
                "trafficStatistics": "",
                "trafficStatisticsCanvas": "",
                "trafficStatisticsActivex": "",
                "trafficStatisticsResolution": "",
                "trafficStatistics2": "",
                "fpVisitorId": "NO_VISITOR_ID",
                "fpError": "none",
            }
            st_v, cnt_v, u_v = session.post(verifypin_url, pin_post_data, headers={"Referer": pin_actual_url})
            resp_v = cnt_v.decode("utf-8", errors="ignore")

            pin_err = re.search(r"(PIN\s*碼錯誤|PIN\s*码错误|Invalid PIN)", resp_v, re.I)
            if pin_err:
                logger.warning("event=protocol_pin_rejected error=%s", pin_err.group(1))
                return ProtocolLoginResult(success=False, final_url=u_v, error_message=pin_err.group(1))

            redirect_pin = extract_js_redirect_url(resp_v)
            if redirect_pin:
                next_step_url = urllib.parse.urljoin(u_v, redirect_pin)
                st_next, step_html, next_step_url = _get_with_redirects(session, next_step_url, referer=u_v)
            else:
                next_step_url = u_v
                step_html = resp_v

        # 8-10. PIN 后多步状态机：统一处理 2FA、条款、公告、JS 重定向、frameset 外壳穿透与主页面落地
        next_step_url, step_html = _advance_post_pin_session(
            session, url, is_sub, next_step_url, step_html
        )

        # 11. 最终主界面/子账号界面校验
        # Fast mode still requires a real authenticated destination from this attempt.
        if not verify_final_page:
            from .login_evidence import authenticated
            response = getattr(session, "last_login_response", None)
            if authenticated(response, url, is_sub):
                elapsed = time.monotonic() - start_time
                logger.info("event=protocol_login_confirmed is_sub=%s elapsed=%.2fs url=%s", is_sub, elapsed, safe_url(response[2]))
                return ProtocolLoginResult(success=True, final_url=response[2], session=session,
                                           cookies=session.get_cookies_list(url))
            logger.warning(
                "event=protocol_login_not_confirmed is_sub=%s url=%s",
                is_sub,
                safe_url(response[2] if isinstance(response, tuple) and len(response) >= 3 else next_step_url),
            )
            return ProtocolLoginResult(success=False, final_url="", error_message="login_not_confirmed")

        if is_sub:
            # 【子账号专属极速通道】：绝不请求会员看盘页 playerhk.jsp，直达 subacc.jsp 并校验
            parsed_next = urllib.parse.urlsplit(next_step_url)
            path_next = parsed_next.path.lower()
            if path_next.endswith("/subacc.jsp") and "accessdenied" not in parsed_next.query.lower() and (len(step_html) > 1000 or "subacc" in step_html.lower() or "member_tree" in step_html.lower()):
                elapsed = time.monotonic() - start_time
                logger.info("event=protocol_subaccount_login_success elapsed=%.2fs url=%s", elapsed, safe_url(next_step_url))
                return ProtocolLoginResult(
                    success=True,
                    final_url=next_step_url,
                    session=session,
                    cookies=session.get_cookies_list(url),
                )
            subacc_check_url = urllib.parse.urljoin(next_step_url, "/subacc.jsp")
            s_s, c_s, final_sub_url = session.get(subacc_check_url, headers={"Referer": next_step_url})
            h_s = c_s.decode("utf-8", errors="ignore")
            parsed_sub = urllib.parse.urlsplit(final_sub_url)
            path_sub = parsed_sub.path.lower()
            if s_s == 200 and not path_sub.endswith("login.jsp") and "accessdenied" not in parsed_sub.query.lower() and (len(h_s) > 1000 or "subacc" in path_sub or "member_tree" in h_s.lower()):
                elapsed = time.monotonic() - start_time
                logger.info("event=protocol_subaccount_login_success elapsed=%.2fs url=%s", elapsed, safe_url(final_sub_url))
                return ProtocolLoginResult(
                    success=True,
                    final_url=final_sub_url,
                    session=session,
                    cookies=session.get_cookies_list(url),
                )
        else:
            # 【会员账号通道】：优先请求并校验会员看盘大厅 playerhk.jsp
            player_check_url = urllib.parse.urljoin(next_step_url, "/playerhk.jsp")
            s_p, c_p, final_player_url = session.get(player_check_url, headers={"Referer": next_step_url})
            h_p = c_p.decode("utf-8", errors="ignore")

            parsed_player = urllib.parse.urlsplit(final_player_url)
            path_player = parsed_player.path.lower()
            if s_p == 200 and not path_player.endswith("login.jsp") and "login.jsp" not in path_player and "accessdenied" not in parsed_player.query.lower() and (len(h_p) > 2000 or "playerhk" in path_player or "main" in path_player):
                elapsed = time.monotonic() - start_time
                logger.info("event=protocol_login_success elapsed=%.2fs url=%s", elapsed, safe_url(final_player_url))
                return ProtocolLoginResult(
                    success=True,
                    final_url=final_player_url,
                    session=session,
                    cookies=session.get_cookies_list(url),
                )

            # 备用判断子账号界面 subacc.jsp
            subacc_check_url = urllib.parse.urljoin(next_step_url, "/subacc.jsp")
            s_s, c_s, final_sub_url = session.get(subacc_check_url, headers={"Referer": next_step_url})
            h_s = c_s.decode("utf-8", errors="ignore")
            parsed_sub = urllib.parse.urlsplit(final_sub_url)
            path_sub = parsed_sub.path.lower()
            if s_s == 200 and not path_sub.endswith("login.jsp") and "login.jsp" not in path_sub and "accessdenied" not in parsed_sub.query.lower() and (len(h_s) > 2000 or "subacc" in path_sub or "main" in path_sub):
                elapsed = time.monotonic() - start_time
                logger.info("event=protocol_login_success_subacc elapsed=%.2fs url=%s", elapsed, safe_url(final_sub_url))
                return ProtocolLoginResult(
                    success=True,
                    final_url=final_sub_url,
                    session=session,
                    cookies=session.get_cookies_list(url),
                )

    elapsed = time.monotonic() - start_time
    logger.info("event=protocol_login_exhausted elapsed=%.2fs", elapsed)
    return ProtocolLoginResult(success=False, final_url="", error_message="快速登录重试次数耗尽")



def extract_member_history_url_via_protocol(
    session: FastProtocolSession,
    base_url: str,
    target_code: str,
    target_name: str = "",
) -> Optional[str]:
    """通过纯协议快速拉取子账号主页与树形下线，毫秒级提取目标会员专属交易记录直达 URL。"""
    if not target_code and not target_name:
        return None

    clean_code = target_code.replace("会员", "").replace("會員", "").replace("*", "").strip()
    clean_name = target_name.strip()

    # 1. 请求 subacc.jsp
    subacc_url = urllib.parse.urljoin(base_url, "/subacc.jsp")
    status, content, final_url = session.get(subacc_url)
    html = content.decode("utf-8", errors="ignore")

    # 2. 如果 subacc 中未包含下线树或会员信息，请求 member_tree.jsp
    if "database.user.insert" not in html.lower() and "tree_items" not in html.lower():
        tree_url = urllib.parse.urljoin(base_url, "/member/member_tree.jsp")
        _, tree_content, _ = session.get(tree_url)
        tree_html = tree_content.decode("utf-8", errors="ignore")
        if not tree_html or len(tree_html) < 200:
            alt_tree_url = urllib.parse.urljoin(base_url, "/member_tree.jsp")
            _, alt_tree_content, _ = session.get(alt_tree_url)
            tree_html = alt_tree_content.decode("utf-8", errors="ignore")
        html += "\n" + tree_html

    # 3. 内存直接提取 TREE_ITEMS 数组或特定链接
    pattern = r"['\"]([^'\"]*history[^'\"]*jsp[^'\"]*)['\"]"
    matches = re.findall(pattern, html, re.I)

    # 精确匹配包含目标会员标识的链接
    for m in matches:
        member_ids = urllib.parse.parse_qs(urllib.parse.urlsplit(m.replace("&amp;", "&")).query).get("uid", [])
        if clean_code and len(member_ids) == 1 and member_ids[0].lower() == clean_code.lower():
            resolved = urllib.parse.urldefrag(urllib.parse.urljoin(final_url, unescape(m)))[0]
            # 自动注入 lang=CH 保证中文首屏
            if "lang=" in resolved:
                resolved = re.sub(r"lang=[^&#]+", "lang=CH", resolved)
            else:
                sep = "&" if "?" in resolved else "?"
                resolved = f"{resolved}{sep}lang=CH"
            logger.info("event=protocol_resolved_direct_history_url url=%s", safe_url(resolved))
            return resolved

    # 4. 行级/表格级匹配：<tr ...>...会员code...<a href="xxx.jsp">...
    rows = re.findall(r"(<(?:tr|div)[^>]*>.*?</(?:tr|div)>)", html, re.I | re.S)
    for r_html in rows:
        match_code = bool(clean_code and re.search(r"(?<![\w-])" + re.escape(clean_code) + r"(?![\w-])", r_html, re.I))
        match_name = clean_name and clean_name in r_html
        if match_code or (not clean_code and match_name):
            link_match = re.search(r"href=['\"]([^'\"]+\.jsp[^'\"]*)['\"]", r_html, re.I)
            if link_match:
                rel_url = link_match.group(1)
                # 排除过渡页面
                if not re.search(r"member_tree|subacc|main|index|select", rel_url, re.I):
                    resolved = urllib.parse.urldefrag(urllib.parse.urljoin(final_url, unescape(rel_url)))[0]
                    if "lang=" in resolved:
                        resolved = re.sub(r"lang=[^&#]+", "lang=CH", resolved)
                    else:
                        sep = "&" if "?" in resolved else "?"
                        resolved = f"{resolved}{sep}lang=CH"
                    logger.info("event=protocol_resolved_row_history_url url=%s", safe_url(resolved))
                    return resolved

    # 5. 真实系统动态会员树解析：DataBase.user.insert({"citibet": [...]})
    db_insert_pattern = r'DataBase\.user\.insert\(\s*\{\s*["\']citibet["\']\s*:\s*(\[[^\]]+\])\s*\}\s*\)'
    for m in re.finditer(db_insert_pattern, html):
        try:
            arr = json.loads(m.group(1))
            if isinstance(arr, list) and len(arr) >= 2:
                c = str(arr[0]).strip()
                n = str(arr[1]).strip()
                match_code = bool(clean_code and clean_code.lower() == c.lower())
                match_name = clean_name and clean_name.lower() == n.lower()
                if match_code or (not clean_code and match_name):
                    resolved = urllib.parse.urljoin(final_url, f"/history.jsp?uid={c}&lang=CH")
                    logger.info("event=protocol_resolved_db_insert_history_url url=%s", safe_url(resolved))
                    return resolved
        except Exception:
            continue

    logger.warning("event=protocol_target_member_not_found")
    return None


class DownlineReadError(RuntimeError):
    """Fixed failure types only; no page text or credentials in diagnostics."""


def _downline_page(response, base_url: str, paths) -> str:
    status, content, final_url = response
    expected, actual = urllib.parse.urlsplit(base_url), urllib.parse.urlsplit(final_url)
    if ((actual.scheme, actual.netloc) != (expected.scheme, expected.netloc)
            or actual.username or actual.password):
        raise DownlineReadError("unexpected_members_origin")
    html = content.decode("utf-8", errors="replace")
    lower = html.lower()
    business_page = ("</html>" in lower and bool(re.search(
        r"(?:member_tree\.jsp|\btreeview\s*\(|database\.user\.insert|tree_items|userid\s*=)", lower)))
    if (actual.path.endswith(("/login.jsp", "/_index.jsp", "/_index_ctb.jsp", "/validate_pin.jsp"))
            or "accessdenied" in actual.query.lower()
            or re.search(r"(?:name|id)\s*=\s*['\"](?:uid2|pass2|valid)['\"]", lower)
            # Complete business pages include navigation/logout functions.
            # A location expression there is not evidence of an expired login.
            or (not business_page and extract_js_redirect_url(html))):
        raise DownlineReadError("members_session_expired")
    if status != 200:
        raise DownlineReadError("members_fetch_failed")
    if (actual.path not in paths or "</html>" not in lower
            or (not business_page and "_incapsula_resource" in lower)
            or not re.search(r"(?:member_tree\.jsp|\btreeview\s*\(|database\.user\.insert|tree_items|userid\s*=)", lower)):
        raise DownlineReadError("members_snapshot_incomplete")
    if (actual.path != "/subacc.jsp"
            and not re.search(r"(?:database\.user\.insert|tree_items|userid\s*=)", lower)):
        raise DownlineReadError("members_snapshot_incomplete")
    return html


def extract_downline_members_via_protocol(
    session: FastProtocolSession,
    base_url: str,
    *, initial_page=None,
) -> List[Dict[str, Any]]:
    """Read current authenticated pages, reusing only this login's final page."""
    paths = {"/subacc.jsp", "/member/member_tree.jsp", "/member_tree.jsp"}
    html, tree_html = "", ""
    if isinstance(initial_page, tuple) and len(initial_page) == 3:
        try:
            fresh = _downline_page(initial_page, base_url, paths)
        except DownlineReadError:
            fresh = ""
        if fresh:
            if urllib.parse.urlsplit(initial_page[2]).path == "/subacc.jsp":
                html = fresh
            else:
                tree_html = fresh
    if not html and not tree_html:
        with diagnostic_stage(logger, "members_home"):
            response = session.get(urllib.parse.urljoin(base_url, "/subacc.jsp"))
            page = _downline_page(response, base_url, paths)
            if urllib.parse.urlsplit(response[2]).path == "/subacc.jsp":
                html = page
            else:
                tree_html = page
    if not tree_html:
        tree_url = urllib.parse.urljoin(base_url, "/member/member_tree.jsp")
        with diagnostic_stage(logger, "members_tree"):
            response = session.get(tree_url)
            # Preserve the site's root-path fallback, but stop immediately on
            # an expired session or network failure instead of probing more pages.
            try:
                tree_html = _downline_page(response, base_url, {"/member/member_tree.jsp", "/member_tree.jsp"})
            except DownlineReadError as error:
                if (str(error) == "members_fetch_failed" and response[0] == 404
                        or str(error) == "members_snapshot_incomplete" and len(response[1]) < 200):
                    tree_html = _downline_page(session.get(urllib.parse.urljoin(base_url, "/member_tree.jsp")),
                                               base_url, {"/member_tree.jsp"})
                else:
                    raise

    combined_html = html + "\n" + tree_html

    members: List[Dict[str, Any]] = []
    seen = set()
    empty_tree_root = False
    tree_record_count = 0

    # 1. 优先精准解析真实系统中的 DataBase.user.insert({"citibet" : [...]})
    db_insert_pattern = r'DataBase\.user\.insert\(\s*\{\s*["\']citibet["\']\s*:\s*(\[[^\]]+\])\s*\}\s*\)'
    if (re.search(r"database\.user\.insert\s*\(", combined_html, re.I)
            and not re.search(db_insert_pattern, combined_html)):
        raise DownlineReadError("members_snapshot_incomplete")
    for m in re.finditer(db_insert_pattern, combined_html):
        try:
            in_tree = m.start() > len(html)
            if in_tree:
                tree_record_count += 1
            arr = json.loads(m.group(1))
            if not isinstance(arr, list) or len(arr) < 2:
                continue
            code = str(arr[0]).strip()
            if in_tree and code.lower() == "root":
                empty_tree_root = True
            if not code or code in seen or code.lower() in ("root", "tree", "member"):
                continue
            seen.add(code)
            name = str(arr[1]).strip() if len(arr) > 1 and str(arr[1]).strip() else code
            is_active = bool(arr[3]) if len(arr) > 3 else True
            status = "开启" if is_active else "锁定"
            status_class = "pill-green" if is_active else "pill-gray"

            pl_raw = str(arr[9]).strip() if len(arr) > 9 else "0.00"
            is_neg = "(" in pl_raw or "-" in pl_raw
            clean_amt_match = re.search(r'[\d,]+\.\d{2}', pl_raw)
            clean_amt = clean_amt_match.group(0).replace(",", "") if clean_amt_match else "0.00"
            pl = f"-{clean_amt}" if is_neg else clean_amt
            pl_class = "color:#d32f2f !important; font-weight:normal;" if is_neg else "color:#1c1c1e; font-weight:normal;"

            members.append({
                "id": f"m_{len(members) + 1}",
                "code": code,
                "name": name,
                "pl": pl,
                "plClass": pl_class,
                "status": status,
                "statusClass": status_class,
                "action": "设置",
                "profitLoss": pl,
            })
        except Exception as err:
            logger.debug("event=parse_db_insert_failed error=%s", type(err).__name__)
            raise DownlineReadError("members_snapshot_incomplete") from None

    # 2. 备用模式：解析 TREE_ITEMS 或下线表格行
    if not members:
        matches = re.findall(r"['\"]([a-zA-Z0-9_-]{2,15})['\"]\s*,\s*['\"]([^'\"]*history[^'\"]*jsp[^'\"]*)['\"]", combined_html, re.I)
        for code, _ in matches:
            if code in seen or code.lower() in ("root", "tree", "member"):
                continue
            seen.add(code)
            members.append({
                "id": f"m_{len(members) + 1}",
                "code": code,
                "name": code,
                "pl": "0.00",
                "plClass": "color:#1c1c1e; font-weight:normal;",
                "status": "开启",
                "statusClass": "pill-green",
                "action": "设置",
                "profitLoss": "0.00",
            })

    # 3. 备用模式：解析 HTML 中 div[userid]
    if not members:
        div_matches = re.findall(r'userid=["\']([a-zA-Z0-9_-]{2,15})["\']', combined_html, re.I)
        for code in div_matches:
            if code in seen or code.lower() in ("root", "tree", "member"):
                continue
            seen.add(code)
            members.append({
                "id": f"m_{len(members) + 1}",
                "code": code,
                "name": code,
                "pl": "0.00",
                "plClass": "color:#1c1c1e; font-weight:normal;",
                "status": "开启",
                "statusClass": "pill-green",
                "action": "设置",
                "profitLoss": "0.00",
            })

    # A page containing a tree script is not proof that it has zero members.
    # Keep the known root-only tree format; reject an unrecognized empty result.
    if not members and not (empty_tree_root and tree_record_count == 1):
        raise DownlineReadError("members_snapshot_incomplete")
    logger.info("event=protocol_downline_members_scraped count=%d", len(members))
    return members


fetch_downline_members_via_protocol = extract_downline_members_via_protocol


def reuse_subaccount_session(session: FastProtocolSession, storage_state: str, base_url: str):
    """A saved cookie is reusable only after a complete authenticated-page probe."""
    if not storage_state or not os.path.isfile(storage_state):
        return None
    if not session.load_from_storage_state(storage_state, base_url):
        return None
    probe_url = urllib.parse.urljoin(base_url, "/subacc.jsp")
    status, content, final_url = session.get(probe_url)
    expected, actual = urllib.parse.urlsplit(base_url), urllib.parse.urlsplit(final_url)
    html = content.decode("utf-8", errors="replace")
    lower = html.lower()
    if (status != 200 or (actual.scheme, actual.netloc) != (expected.scheme, expected.netloc)
            or actual.username or actual.password or actual.path != "/subacc.jsp" or actual.query
            or "</html>" not in lower or not ("</body>" in lower or "</frameset>" in lower)
            or re.search(r"(?:login\.jsp|validate_pin|accessdenied|_incapsula_resource)", lower)
            or re.search(r"(?:name|id)\s*=\s*['\"](?:uid2|pass2|valid)['\"]", lower)
            or extract_js_redirect_url(html)
            or not re.search(r"(?:member_tree\.jsp|\btreeview\s*\(|database\.user\.insert)", lower)):
        return None
    return ProtocolLoginResult(success=True, final_url=final_url, session=session,
                               cookies=session.get_cookies_list(base_url))


def reuse_member_session(session: FastProtocolSession, storage_state: str, base_url: str, username: str):
    """A scan may reuse a saved follow login only after a fresh identity GET."""
    try:
        expected = urllib.parse.urlsplit(base_url)
        if (not username or expected.scheme not in ("http", "https") or expected.username or expected.password
                or not storage_state or not os.path.isfile(storage_state)
                or not session.load_from_storage_state(storage_state, base_url)):
            return None
        status, content, final_url = session.get(urllib.parse.urljoin(base_url, "/playerhk.jsp"))
        actual = urllib.parse.urlsplit(final_url)
        if (status != 200 or (actual.scheme, actual.netloc) != (expected.scheme, expected.netloc)
                or actual.username or actual.password or actual.path != "/playerhk.jsp"
                or actual.fragment or re.search(r"(?:^|&)(?:e|accessdenied)=", actual.query, re.I)):
            return None
        html = content.decode("utf-8", errors="strict")
        markup = re.sub(r"<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?</\1\s*>", " ", html, flags=re.I)
        if not re.search(r"</html\s*>", markup, re.I) or not re.search(r"</body\s*>", markup, re.I):
            return None
        identities = []
        for tag in re.finditer(r"<([a-z][\w:-]*)\b[^>]*>", markup, re.I):
            attrs = {match[1].lower(): unescape(next(value for value in match.groups()[1:] if value is not None))
                     for match in re.finditer(r"\s([\w:-]+)\s*=\s*(?:\"([^\"]*)\"|'([^']*)'|([^\s>]+))", tag[0])}
            if any(attrs.get(field, "").lower() in ("uid2", "pass2", "valid") for field in ("id", "name")):
                return None
            if attrs.get("id", "").lower() != "username":
                continue
            if tag[1].lower() == "input":
                identities.append(attrs.get("value", ""))
            else:
                remaining = markup[tag.end():]
                end = re.search(r"</" + re.escape(tag[1]) + r"\s*>", remaining, re.I)
                identity = unescape(re.sub(r"<[^>]*>", " ", remaining[:end.start()])) if end else ""
                identities.append(identity)
        account_token = r"(?<![a-zA-Z0-9_.-])" + re.escape(username) + r"(?![a-zA-Z0-9_.-])"
        if len(identities) != 1 or len(re.findall(account_token, identities[0])) != 1:
            return None
        # Do not mistake a named error shell for a full member operation page.
        if not re.search(r"(?:\bMy\s*P\s*/?\s*L\b|我的(?:输赢|輸贏|盈亏|盈虧)|new_history_live\.jsp|\brace_type\b)", markup, re.I):
            return None
        return ProtocolLoginResult(success=True, final_url=final_url, session=session,
                                   cookies=session.get_cookies_list(base_url))
    except Exception:
        return None


def main() -> None:
    """快速 HTTP 登录入口；显式开启时可用可见浏览器接续网站安全校验。"""
    import argparse
    parser = argparse.ArgumentParser(description="纯网络协议极速登录与下线获取服务")
    parser.add_argument("--mode", default="member", choices=["member", "subhistory", "subaccount", "fetch_members"])
    parser.add_argument("--url", default="https://www.ctbwp.com")
    parser.add_argument("--username", default="")
    parser.add_argument("--password", default="")
    parser.add_argument("--pin", default="0000")
    parser.add_argument("--credentials-stdin", action="store_true")
    parser.add_argument("--storage-state", default="")
    parser.add_argument("--load-storage-state", action="store_true")
    parser.add_argument("--verify-credentials", action="store_true")
    login_engine = parser.add_mutually_exclusive_group()
    login_engine.add_argument("--browser-fallback", action="store_true")
    login_engine.add_argument("--background-browser-login", action="store_true")
    login_engine.add_argument("--hidden-browser-fallback", action="store_true")
    parser.add_argument("--plan-name", default="方案")
    parser.add_argument("--max-retries", type=int, default=2)
    parser.add_argument("--developer-mode", action="store_true")
    parser.add_argument("--log-file", default="")
    args = parser.parse_args()
    if args.developer_mode:
        configure_developer_logging(Path(args.log_file) if args.log_file else None)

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

    base_url = args.url.rstrip("/")
    is_sub = args.mode in ("subhistory", "subaccount", "fetch_members")
    session = FastProtocolSession(timeout=15.0)

    # 1. 如果是获取下线列表模式
    if args.mode == "fetch_members":
        members = None
        try:
            if not args.verify_credentials and args.storage_state and os.path.isfile(args.storage_state):
                if session.load_from_storage_state(args.storage_state, base_url):
                    try:
                        with diagnostic_stage(logger, "members_saved_session"):
                            members = extract_downline_members_via_protocol(session, base_url)
                    except DownlineReadError as error:
                        if str(error) != "members_session_expired":
                            raise
            if members is None:
                if not username or not password:
                    raise DownlineReadError("auth_failed")
                with diagnostic_stage(logger, "members_login"):
                    if args.background_browser_login:
                        from .member_browser_login import login_in_background_browser
                        login_res = login_in_background_browser(base_url, username, password, pin,
                            plan_name=args.plan_name, mode=args.mode)
                    else:
                        login_res = protocol_login(base_url, username, password, pin=pin, is_sub=True)
                        if (args.hidden_browser_fallback and not login_res.success):
                            from .member_browser_login import login_in_background_browser
                            login_res = login_in_background_browser(base_url, username, password, pin,
                                plan_name=args.plan_name, mode=args.mode)
                if (args.browser_fallback and not login_res.success
                        and login_res.error_message == "site_shield"):
                    from .member_browser_login import login_in_browser
                    login_res = login_in_browser(base_url, username, password, pin,
                                                 plan_name=args.plan_name, mode=args.mode)
                if not login_res.success or not login_res.session:
                    err = login_res.error_message or "auth_failed"
                    print(f"SESSION_EVENT:login_failed:{args.mode}:{args.plan_name}:{err}", flush=True)
                    sys.exit(1)
                session = login_res.session
                members = getattr(login_res, "browser_members", None)
                if not isinstance(members, list):
                    with diagnostic_stage(logger, "members_read"):
                        members = extract_downline_members_via_protocol(
                            session, base_url, initial_page=session.take_last_response())
            if args.storage_state:
                try:
                    if not session.export_to_storage_state(args.storage_state, base_url=base_url):
                        raise DownlineReadError("session_save_failed")
                except Exception:
                    raise DownlineReadError("session_save_failed") from None
        except Exception as error:
            reason = str(error) if isinstance(error, DownlineReadError) else "members_fetch_failed"
            print(f"SESSION_EVENT:login_failed:{args.mode}:{args.plan_name}:{reason}", flush=True)
            sys.exit(1)

        members_json = json.dumps(members, ensure_ascii=False)
        print(f"SESSION_EVENT:members_loaded:subaccount:{members_json}", flush=True)
        subacc_url = urllib.parse.urljoin(base_url, "/subacc.jsp")
        print(f"SESSION_EVENT:login_success:{args.mode}:{args.plan_name}:{subacc_url}", flush=True)
        sys.exit(0)

    # 2. 如果是账号登录模式 (member / subhistory / subaccount)
    login_res = None
    if args.load_storage_state and not args.verify_credentials:
        if is_sub:
            login_res = reuse_subaccount_session(session, args.storage_state, base_url)
        elif args.mode == "member":
            login_res = reuse_member_session(session, args.storage_state, base_url, username)
    if login_res is None:
        with diagnostic_stage(logger, "account_login"):
            # 不盲目额外读取无日期看盘页；protocol_login 仍验证本轮实际业务页面。
            if args.background_browser_login:
                from .member_browser_login import login_in_background_browser
                login_res = login_in_background_browser(base_url, username, password, pin,
                    plan_name=args.plan_name, mode=args.mode)
            else:
                login_res = protocol_login(base_url, username, password, pin=pin, is_sub=is_sub,
                                           verify_final_page=False)
                if (args.hidden_browser_fallback and not login_res.success and username and password):
                    from .member_browser_login import login_in_background_browser
                    login_res = login_in_background_browser(base_url, username, password, pin,
                        plan_name=args.plan_name, mode=args.mode)
    if (args.browser_fallback and not login_res.success
            and login_res.error_message == "site_shield" and username and password):
        from .member_browser_login import login_in_browser
        login_res = login_in_browser(base_url, username, password, pin, plan_name=args.plan_name, mode=args.mode)
    if login_res.success:
        if args.storage_state:
            try:
                saved = login_res.session and login_res.session.export_to_storage_state(args.storage_state, base_url=base_url)
            except Exception:
                saved = False
            if not saved:
                print(f"SESSION_EVENT:login_failed:{args.mode}:{args.plan_name}:session_save_failed", flush=True)
                sys.exit(1)
        final_url = login_res.final_url or urllib.parse.urljoin(base_url, "/subacc.jsp" if is_sub else "/playerhk.jsp")
        print(f"SESSION_EVENT:login_success:{args.mode}:{args.plan_name}:{final_url}", flush=True)
        sys.exit(0)
    else:
        err = login_res.error_message or "auth_failed"
        print(f"SESSION_EVENT:login_failed:{args.mode}:{args.plan_name}:{err}", flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()

