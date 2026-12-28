"""Connection reuse scoped to one authentication attempt, with no IO retries."""
from __future__ import annotations

import http.client
import io
import urllib.error
import urllib.parse
import urllib.request
import urllib.response


class LoginConnectionPool:
    def __init__(self, ssl_context, reuse_connections=True, guarded_reuse=False, auto_recover=False):
        self.ssl_context = ssl_context
        self.reuse_connections = reuse_connections
        self.guarded_reuse = guarded_reuse
        self.auto_recover = auto_recover
        self.connection = None
        self.origin = None
        self.failed = False

    def close(self):
        if self.connection is not None:
            self.connection.close()
            self.connection = None
        self.origin = None

    def fail(self):
        self.failed = True
        self.close()

    def buffered_response(self, response, url):
        # Drain before urllib's cookie/redirect processing can issue another
        # request. Login callers already consume the entire response body.
        try:
            with response:
                content = response.read()
                result = urllib.response.addinfourl(io.BytesIO(content), response.headers, url, response.status)
                result.msg = response.reason
                return result
        except Exception:
            self.fail()
            raise

    def open(self, request):
        if not self.guarded_reuse:
            return self._open_once(request)
        # In guarded mode only reads reuse a previous connection. A new socket
        # is selected before every state-changing request, never after sending it.
        if self.failed:
            if self.auto_recover:
                self.failed = False
            else:
                raise urllib.error.URLError("login_connection_failed")
        if self.guarded_reuse and request.get_method() not in ("GET", "HEAD"):
            self.close()
        parsed = urllib.parse.urlsplit(request.full_url)
        origin = (parsed.scheme, parsed.hostname, parsed.port or (443 if parsed.scheme == "https" else 80))
        reused_read = bool(self.guarded_reuse and self.reuse_connections and self.connection is not None
                           and self.origin == origin and request.get_method() == "GET")
        try:
            return self._open_once(request)
        except (http.client.RemoteDisconnected, http.client.IncompleteRead, BrokenPipeError,
                ConnectionResetError, ConnectionAbortedError):
            if not reused_read:
                raise
            # A stale keep-alive read may be retried once on a fresh socket.
            # Never retry a POST, timeout, TLS error or a fresh connection failure.
            self.failed = False
            return self._open_once(request)

    def _open_once(self, request):
        if self.failed:
            if self.auto_recover:
                self.failed = False
            else:
                raise urllib.error.URLError("login_connection_failed")
        try:
            parsed = urllib.parse.urlsplit(request.full_url)
            origin = (parsed.scheme, parsed.hostname, parsed.port or (443 if parsed.scheme == "https" else 80))
            if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password:
                raise ValueError("invalid_login_origin")
            if origin != self.origin or not self.reuse_connections:
                self.close()
                self.origin = origin
            if self.connection is None:
                factory = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
                kwargs = {"timeout": request.timeout}
                if parsed.scheme == "https":
                    kwargs["context"] = self.ssl_context
                self.connection = factory(parsed.hostname, parsed.port, **kwargs)
            self.connection.timeout = request.timeout
            if self.connection.sock is not None:
                self.connection.sock.settimeout(request.timeout)
            headers = dict(request.unredirected_hdrs)
            headers.update({key: value for key, value in request.headers.items() if key not in headers})
            headers = {key.title(): value for key, value in headers.items()}
            headers.setdefault("Connection", "keep-alive")
            headers.setdefault("Accept-Encoding", "gzip, deflate")
            self.connection.request(request.get_method(), request.selector, request.data, headers,
                                    encode_chunked=request.has_header("Transfer-encoding"))
            response = self.connection.getresponse()
            close_after = response.will_close or headers["Connection"].lower() == "close"
            result = self.buffered_response(response, request.full_url)
            if close_after or not self.reuse_connections:
                self.close()
            return result
        except Exception:
            # A sent POST may have reached the server. Never resend it through
            # a new connection or silently fall back to another transport.
            self.fail()
            raise


class LoginHTTPHandler(urllib.request.HTTPHandler):
    def __init__(self, pool):
        super().__init__()
        self.pool = pool

    def http_open(self, request):
        if request.has_proxy() or getattr(request, "_tunnel_host", None):
            # Retain the existing system proxy path, without pooling it.
            if self.pool.failed:
                raise urllib.error.URLError("login_connection_failed")
            self.pool.close()
            try:
                return self.pool.buffered_response(super().http_open(request), request.full_url)
            except Exception:
                self.pool.fail()
                raise
        return self.pool.open(request)


class LoginHTTPSHandler(urllib.request.HTTPSHandler):
    def __init__(self, pool):
        super().__init__(context=pool.ssl_context)
        self.pool = pool

    def https_open(self, request):
        if request.has_proxy() or getattr(request, "_tunnel_host", None):
            if self.pool.failed:
                raise urllib.error.URLError("login_connection_failed")
            self.pool.close()
            try:
                return self.pool.buffered_response(super().https_open(request), request.full_url)
            except Exception:
                self.pool.fail()
                raise
        return self.pool.open(request)
