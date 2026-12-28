"""Bounded, read-only navigation of a single account's business endpoint."""
from __future__ import annotations

import re
import time
from urllib.parse import parse_qs, urljoin, urlsplit
from urllib.request import BaseHandler


class BusinessReadError(ValueError):
    pass


def _literal_redirect_shell(body):
    """Recognize a redirect-only shell, without evaluating JavaScript."""
    text = body.decode('utf-8', errors='strict')
    text = re.sub(r'<!--[\s\S]*?-->', '', text).strip()
    scripts = re.findall(r'<script(?:\s[^>]*)?>([\s\S]*?)</script\s*>', text, re.I)
    if scripts:
        if len(scripts) != 1:
            return None
        remainder = re.sub(r'<script(?:\s[^>]*)?>[\s\S]*?</script\s*>', '', text, flags=re.I)
        remainder = re.sub(r'<!doctype\s+html\s*>|</?(?:html|head|body)\b[^>]*>', '', remainder, flags=re.I)
        if remainder.strip():
            return None
        text = scripts[0].strip()
    literal = r'''(?:"[^"\\\r\n]*"|'[^'\\\r\n]*')'''
    expression = rf'({literal}(?:\s*\+\s*{literal})*)'
    location = r'(?:(?:window\.)?top\.|window\.)?location'
    match = (re.fullmatch(rf'{location}\.(?:replace|assign)\s*\(\s*{expression}\s*\)\s*;?', text)
             or re.fullmatch(rf'{location}(?:\.href)?\s*=\s*{expression}\s*;?', text))
    if not match:
        return None
    return ''.join(part[1:-1] for part in re.findall(literal, match[1])) or None


class _Navigation:
    def __init__(self, url, origin, max_requests, deadline, clock):
        self.initial = url
        self.origin = urlsplit(origin)
        self.path = urlsplit(url).path
        if self.path != '/new_history_live.jsp':
            raise BusinessReadError('read_redirect_rejected')
        self.uid = parse_qs(urlsplit(url).query, keep_blank_values=True).get('uid')
        self.max_requests, self.deadline, self.clock = max_requests, deadline, clock
        self.visited = set()
        self.requests = 0
        self.rebind_once = False
        self.allow_initial_once = False
        self.failure = None

    def fail(self, reason):
        self.failure = reason
        raise BusinessReadError(reason)

    def validate(self, url):
        try:
            from .login_evidence import same_site_origin
            target = urlsplit(url)
            origin_str = f"{self.origin.scheme}://{self.origin.netloc}"
            if (not same_site_origin(url, origin_str)
                    or target.username or target.password or target.fragment):
                self.fail('read_redirect_rejected')
            if target.path in {'/login.jsp', '/_index.jsp', '/_index_ctb.jsp', '/validate_pin.jsp'}:
                self.fail('read_login_required')
            if target.path != self.path:
                self.fail('read_redirect_rejected')
            uid = parse_qs(target.query, keep_blank_values=True).get('uid')
            if uid is not None and uid != self.uid:
                self.fail('read_redirect_rejected')
        except (TypeError, ValueError) as error:
            if isinstance(error, BusinessReadError):
                raise
            self.fail('read_redirect_rejected')

    def reserve(self, url):
        self.validate(url)
        if self.clock() >= self.deadline:
            self.fail('read_redirect_limit')
        if self.requests >= self.max_requests:
            self.fail('read_redirect_limit')
        if url in self.visited:
            if not (url == self.initial and self.allow_initial_once):
                self.fail('read_redirect_limit')
            self.allow_initial_once = False
        self.visited.add(url)
        self.requests += 1


class BusinessReadRedirectGuard(BaseHandler):
    """Check urllib HTTP redirects before its normal handler sends a GET."""
    handler_order = 400

    def __init__(self, session):
        self.session = session

    def http_error_302(self, request, response, code, message, headers):
        scope = self.session.__dict__.get('_business_navigation')
        if scope is not None:
            target = headers.get('Location') or headers.get('URI')
            if target:
                try:
                    scope.reserve(urljoin(request.full_url, target))
                except BusinessReadError:
                    response.close()
                    raise
                if isinstance(request.timeout, (int, float)):
                    request.timeout = min(request.timeout, max(0.001, scope.deadline - scope.clock()))
        return None

    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302


def read_business_page(session, url, origin, *, max_requests=5, timeout=15.0, clock=time.monotonic):
    """Follow literal, same-endpoint GET redirects; keep the actual response URL.

    A redirect may drop uid. Its body is discarded and the original account URL
    is re-read once, so the unchanged parser still verifies the real final uid.
    No login, JavaScript execution, submission, or retry of a failed GET occurs.
    """
    from .login_evidence import check_challenge, LoginEvidenceError
    if not isinstance(max_requests, int) or not 1 <= max_requests <= 5 or not 0 < timeout <= 20:
        raise BusinessReadError('read_redirect_limit')
    scope = _Navigation(url, origin, max_requests, clock() + timeout, clock)
    state = session.__dict__
    previous = state.get('_business_navigation')
    old_timeout = state.get('timeout')
    state['_business_navigation'] = scope
    current, referer = url, origin.rstrip('/') + '/playerhk.jsp'
    try:
        while True:
            scope.reserve(current)
            if isinstance(old_timeout, (int, float)) and old_timeout > 0:
                session.timeout = min(old_timeout, max(0.001, scope.deadline - clock()))
                connection = state.get('connection')
                if connection is not None and getattr(connection, 'sock', None) is not None:
                    connection.sock.settimeout(session.timeout)
            response = session.get(current, headers={'Referer': referer}) if referer else session.get(current)
            if scope.failure:
                raise BusinessReadError(scope.failure)
            status, body, final_url = response
            scope.validate(final_url)
            if status == 0 and getattr(session, "_blocked_redirect", False):
                # curl 传输层把跨站跳转挡下时返回 0：按“跳转被拒”处理，绝不请求外站。
                raise BusinessReadError('read_redirect_rejected')
            if status != 200 or not isinstance(body, bytes):
                return response
            if clock() >= scope.deadline:
                scope.fail('read_redirect_limit')
            try:
                check_challenge(status, body.decode('utf-8', errors='replace'))
            except LoginEvidenceError:
                scope.fail('read_security_check')
            target = _literal_redirect_shell(body)
            if target is not None:
                referer, current = final_url, urljoin(final_url, target)
                continue
            final_uid = parse_qs(urlsplit(final_url).query, keep_blank_values=True).get('uid')
            if scope.uid is not None and final_uid is None:
                if scope.rebind_once:
                    scope.fail('read_redirect_rejected')
                scope.rebind_once = scope.allow_initial_once = True
                referer, current = final_url, scope.initial
                continue
            return response
    finally:
        if previous is None:
            state.pop('_business_navigation', None)
        else:
            state['_business_navigation'] = previous
        if isinstance(old_timeout, (int, float)) and old_timeout > 0:
            session.timeout = old_timeout
            connection = state.get('connection')
            if connection is not None and getattr(connection, 'sock', None) is not None:
                connection.sock.settimeout(old_timeout)
