"""Read the own account's racing limits over HTTP; never submit a ticket."""
from __future__ import annotations

import hashlib
import json
import re
import sys
import time
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin, urlsplit

from .fast_protocol import FastProtocolSession
from .own_account_read import _complete, _fail, _source, _OwnScanner


class _ProfileContext(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.items, self.frames, self.scripts, self.item = [], [], [], None

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "li":
            self.item = ""
        if tag == "iframe" and attrs.get("id") == "racingIframe":
            self.frames.append(attrs.get("src", ""))
        if tag == "script" and attrs.get("src"):
            self.scripts.append(attrs["src"])

    def handle_data(self, text):
        if self.item is not None:
            self.item += text

    def handle_endtag(self, tag):
        if tag == "li" and self.item is not None:
            self.items.append(self.item.strip())
            self.item = None


def _racing_frame_url(context, html, session, origin, account, profile_url):
    frame = context.frames[0]
    if frame.strip():
        return urljoin(profile_url, frame)
    # The observed own profile loads this empty iframe on the racing tab.
    # Verify its actual loader and own-account null child; never execute site JS
    # or guess a different account's uid when the structure changes.
    if re.findall(r"^\s*child\s*=\s*([^;\n]+)\s*;", html, re.M) != ["null"]:
        _fail("account_limits_unavailable")
    scripts = [urljoin(profile_url, source) for source in context.scripts
               if urlsplit(urljoin(profile_url, source)).path == "/js/acc_profile_v2.js"]
    if len(scripts) != 1:
        _fail("account_limits_unavailable")
    script_url = scripts[0]
    if urlsplit(script_url).query or urlsplit(script_url).fragment:
        _fail("account_limits_unavailable")
    _source(script_url, origin, account, "/js/acc_profile_v2.js")
    status, content, final = session.get(script_url)
    _source(final, origin, account, "/js/acc_profile_v2.js")
    if status != 200 or len(content) > 300_000:
        _fail("account_limits_unavailable")
    script = content.decode("utf-8", errors="strict")
    loaders = re.findall(r"function\s+showRacing_tab\s*\(\s*show\s*,\s*id\s*\)\s*\{(.*?)(?=\nfunction\s|\Z)",
                         script, re.S)
    if len(loaders) != 1:
        _fail("account_limits_unavailable")
    paths = re.findall(r"\bvar\s+source\s*=\s*(['\"])(/acc_profile_racing\.jsp)\1\s*;", loaders[0])
    if len(paths) != 1 or not re.search(r"getElementById\(['\"]racingIframe['\"]\)\.src", loaders[0]):
        _fail("account_limits_unavailable")
    return urljoin(profile_url, paths[0][1])


def parse_racing_limits(html, *, source_url, origin, account, observed_at=None):
    _source(source_url, origin, account, "/acc_profile_racing.jsp")
    _complete(html)
    scanner = _OwnScanner()
    scanner.feed(html)
    scanner.close()
    tables = [e for e in scanner.events if e.get("kind") == "table"
              and "viewtable2" in e["attrs"].get("class", "").split()
              and any("我的主要" in c.get("text", "") for r in e["rows"] for c in r["cells"])]
    if scanner.forbidden or len(tables) != 1:
        _fail("account_limits_unavailable")
    result = {"major": {}, "minor": {}}
    group = None
    for row in tables[0]["rows"]:
        cells = row["cells"]
        text = [c.get("text", "").strip() for c in cells]
        if any("我的主要" in value for value in text):
            if not any("我的次要" in value for value in text):
                _fail("account_limits_unavailable")
            continue
        if cells and cells[0].get("header"):
            label = re.sub(r"\s+", "", text.pop(0))
            group = "wp" if label == "头脚" else "q" if label == "预测彩连赢/位置Q" else "wp-inrunning" if label == "头脚(走地)" else None
        if group is None:
            continue  # Other products have separate limits and are not supported here.
        if len(text) != 3 or text[0] not in ("赌", "吃"):
            _fail("account_limits_unavailable")
        side = "BET" if text[0] == "赌" else "EAT"
        for panel, raw in zip(("major", "minor"), text[1:]):
            if group == "wp-inrunning" and panel == "minor" and raw == "":
                continue  # Observed empty secondary product is unavailable, never unlimited.
            if not re.fullmatch(r"\$(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?", raw):
                _fail("account_limits_unavailable")
            from decimal import Decimal
            value = Decimal(raw[1:].replace(",", ""))
            if value * 100 > 9007199254740991 or side in result[panel].get(group, {}):
                _fail("account_limits_unavailable")
            result[panel].setdefault(group, {})[side] = float(value)
    if any(set(result[p].get(g, {})) != {"BET", "EAT"} for p in result for g in ("wp", "q")):
        _fail("account_limits_unavailable")
    if any("wp-inrunning" in result[p] and set(result[p]["wp-inrunning"]) != {"BET", "EAT"} for p in result):
        _fail("account_limits_unavailable")
    return {"source": "own-account-limits", "origin": origin, "account": account,
            "observedAt": int(time.time() * 1000) if observed_at is None else observed_at,
            "readComplete": True, "limits": result}


def fetch_account_limits(origin, account, session_directory, *, session_factory=FastProtocolSession):
    try:
        _source(origin + "/profile.jsp", origin, account, "/profile.jsp")
        digest = hashlib.sha256((origin + "\n" + account).encode()).hexdigest()
        path = Path(session_directory) / f"follow_{digest}.json"
        stored = json.loads(path.read_text(encoding="utf-8"))
        from .own_account_read import _cookie_domain_matches
        hostname = urlsplit(origin).hostname
        cookies = stored.get("cookies", [])
        if not cookies or any(not isinstance(c, dict) or not c.get("domain") or not
                              _cookie_domain_matches(hostname, c["domain"]) for c in cookies):
            _fail("account_limits_unavailable")
        session = session_factory(timeout=8.0)
        if not session.load_from_storage_state(str(path), origin):
            _fail("account_limits_unavailable")
        status, content, final = session.get(origin + "/profile.jsp")
        _source(final, origin, account, "/profile.jsp")
        if status != 200:
            _fail("account_limits_unavailable")
        html = content.decode("utf-8", errors="strict")
        _complete(html)
        context = _ProfileContext()
        context.feed(html)
        ids = [re.sub(r"^用户ID\s*", "", item) for item in context.items if item.startswith("用户ID")]
        if ids != [account] or len(context.frames) != 1:
            _fail("account_limits_unavailable")
        frame_url = _racing_frame_url(context, html, session, origin, account, final)
        _source(frame_url, origin, account, "/acc_profile_racing.jsp")
        status, content, final = session.get(frame_url)
        if status != 200:
            _fail("account_limits_unavailable")
        snapshot = parse_racing_limits(content.decode("utf-8", errors="strict"),
                                      source_url=final, origin=origin, account=account)
        return {"ok": True, "snapshot": snapshot}
    except Exception:
        return {"ok": False, "error": "account_limits_unavailable"}


def main():
    try:
        raw = sys.stdin.readline(65537)
        if len(raw) > 65536:
            _fail()
        req = json.loads(raw)
        result = fetch_account_limits(req["origin"], req["account"], req["sessionDirectory"])
    except Exception:
        result = {"ok": False, "error": "account_limits_unavailable"}
    print(json.dumps(result, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
