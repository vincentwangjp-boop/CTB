"""Fixed login outcomes; never treat a visitor cookie as authentication."""
import re
import time
from urllib.parse import urlsplit, parse_qs


MANUAL_LOGIN_REASONS = frozenset({"site_shield", "login_failed", "login_not_confirmed",
    "auth_failed", "auth_rejected", "password_incorrect", "pin_rejected", "captcha_rejected",
    "credentials_not_verified", "browser_http_unavailable", "browser_members_unavailable",
    "background_login_timeout", "background_login_unavailable", "background_verification_required"})


class LoginEvidenceError(Exception):
    pass


def business_page(html):
    markup = re.sub(r"<!--[\s\S]*?-->", "", html)
    return bool(re.search(
        r"\bnewBET\b|\bnewEAT\b|\bmember_tree\b|\btree_items\b|database\.user\.insert"
        r"|\bMy\s*P\s*/?\s*L\b|id\s*=\s*['\"]?(?:username|AC_PL)\b"
        r"|class\s*=\s*['\"][^'\"]*\baccount_info\b|PageConfig\.username\s*=",
        markup,
        re.I,
    ))


def check_challenge(status, html):
    if status in (403, 429):
        raise LoginEvidenceError("site_shield")
    clean = re.sub(r"<!--[\s\S]*?-->", "", html)
    # 站点的外层 frameset 外壳本身不含表单，真正的登录页在 frame 子页里单独校验。
    if re.search(r"<frameset|<frame\b", clean, re.I):
        return
    # 官方 PIN 挑战页（var u/r1/r2）属于登录流程，不是安全拦截。
    if re.search(r"\bvar\s+r1\s*=", clean) and re.search(r"\bvar\s+r2\s*=", clean):
        return
    form = bool(re.search(r"(?:name|id)\s*=\s*['\"](?:valid|uid2|pass2)['\"]", clean, re.I))
    if business_page(clean) or form:
        return
    # Incapsula 会给每个正常页面注入 _Incapsula_Resource / tlbcp，只有体积极小的纯拦截页才算校验。
    if len(clean) < 2048 and re.search(
            r"try\s+again\s+later|_incapsula_resource|/tlbcp|access\s+denied", clean, re.I):
        raise LoginEvidenceError("site_shield")


def _base_host(hostname):
    h = (hostname or "").lower().strip(".")
    return h[4:] if h.startswith("www.") else h


def same_site_origin(actual_url, expected_origin):
    actual, expected = urlsplit(actual_url), urlsplit(expected_origin)
    if actual.scheme != expected.scheme or actual.username or actual.password:
        return False
    if actual.netloc == expected.netloc:
        return True
    if (actual.port or None) != (expected.port or None):
        return False
    ah, eh = _base_host(actual.hostname), _base_host(expected.hostname)
    return bool(ah and ah == eh and ah in {"ctbwp.com", "ctb988.com", "ctb288.net"})


def destination(url, origin, is_sub):
    actual = urlsplit(url)
    paths = {"/subacc.jsp", "/member_tree.jsp", "/member/member_tree.jsp"} if is_sub else {"/playerhk.jsp", "/select.jsp", "/index_ff.jsp"}
    return (same_site_origin(url, origin)
            and actual.path in paths
            and not set(parse_qs(actual.query)).intersection({"e", "accessdenied"}))


def authenticated(response, origin, is_sub):
    if not isinstance(response, tuple) or len(response) != 3:
        return False
    status, body, url = response
    return status == 200 and destination(url, origin, is_sub) and business_page(body.decode("utf-8", errors="replace"))


def _trace(method, target, response, verdict):
    """Diagnostic hook: one line per login hop, no credentials or cookies."""
    try:
        from pathlib import Path
        body = response[1] or b""
        text = body.decode("utf-8", errors="replace")
        shell = bool(re.search(r"<frameset|<frame\b", text, re.I))
        log_dir = Path(__file__).resolve().parent.parent / "logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        extra = ""
        if "/verifypin" in str(target) and len(body) < 512:
            paths = re.findall(r"""['"]([/?a-zA-Z0-9_.\-=&]+(?:\.jsp|terms|announce|2fa|select|player|subacc)[^'"]*)['"]""", text, re.I)
            if paths:
                extra = f" hints={paths[:4]}"
        with open(log_dir / "login_evidence.log", "a", encoding="utf-8") as handle:
            handle.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {method} {str(target)[:120]} "
                         f"status={response[0]} bytes={len(body)} shell={shell} "
                         f"business={business_page(text)} {verdict}{extra}\n")
    except Exception:
        pass


class CheckedLoginSession:
    def __init__(self, session):
        self.session = session
        self.last_login_response = None
        self.redirect_count = 0

    def __getattr__(self, name):
        return getattr(self.session, name)

    def authorize_redirect(self, source, target):
        before, after = urlsplit(source), urlsplit(target)
        if (not same_site_origin(target, f"{before.scheme}://{before.netloc}")
                or after.scheme not in ("http", "https") or after.username or after.password):
            raise LoginEvidenceError("login_not_confirmed")
        self.redirect_count += 1
        if self.redirect_count > 25:
            raise LoginEvidenceError("site_shield")

    def _read(self, method, *args, **kwargs):
        response = getattr(self.session, method)(*args, **kwargs)
        self.last_login_response = response
        target = args[0] if args else ""
        try:
            check_challenge(response[0], response[1].decode("utf-8", errors="replace"))
        except LoginEvidenceError as error:
            _trace(method, target, response, f"raise:{error}")
            raise
        _trace(method, target, response, "pass")
        return response

    def get(self, *args, **kwargs):
        return self._read("get", *args, **kwargs)

    def post(self, *args, **kwargs):
        return self._read("post", *args, **kwargs)
