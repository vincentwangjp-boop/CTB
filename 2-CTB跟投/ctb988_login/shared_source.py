"""Read-only sharing worker. Reuses an already authenticated local session.

Only validated business rows and text tables leave this process. Credentials,
cookies, active HTML and links never form part of the sharing payload.
"""
from __future__ import annotations

import html as html_lib
import json
import re
import sys
import time
import queue
import threading
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from html.parser import HTMLParser

from .direct_history import close_target_reader, fetch_target_member_history_direct

_STUFF_RE = re.compile(
    r"<script[^>]*>\s*stuff\(\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*(true|false)\s*\)\s*;?\s*</script>",
    re.I,
)
_SAFE_TOGGLE_RE = re.compile(r"^(showAll|hideAll|showAllQ|hideAllQ|showAllP|hideAllP|showAllFC|hideAllFC)\(\)\s*;?$")
_SAFE_DETAIL_RE = re.compile(r"^showSingleDetail\(\s*'([^']*)'\s*,\s*'([^']*)'\s*\)\s*;?$")
_SAFE_SUM_RE = re.compile(r"^showSingleSum\(\s*'([^']*)'\s*,\s*'([^']*)'\s*\)\s*;?$")
_FORBIDDEN_ATTR_RE = re.compile(r"url|http|https|javascript|uid|valid|cookie|secret|private|token|password", re.I)
_ALLOWED_TAGS = {
    "div", "table", "thead", "tbody", "tfoot", "tr", "th", "td",
    "p", "span", "h1", "h2", "h3", "h4", "ul", "ol", "li",
    "dl", "dt", "dd", "sup", "sub", "b", "strong", "a", "br",
}
_SKIP_TAGS = {
    "head", "title", "script", "style", "noscript", "form", "input",
    "select", "option", "textarea", "button", "iframe", "frame", "frameset", "object", "embed",
}


class _SanitizedRecordHtml(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.parts: list[str] = []
        self.skip_stack: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]):
        tag = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        if self.skip_stack:
            if tag in _SKIP_TAGS or tag == "div":
                self.skip_stack.append(tag)
            return
        if tag in _SKIP_TAGS or (tag == "div" and attr_map.get("id") == "print"):
            self.skip_stack.append(tag)
            return
        if tag not in _ALLOWED_TAGS:
            return
        safe_attrs: list[str] = []
        for k, raw_val in attrs:
            key = k.lower()
            val = raw_val or ""
            if key in ("id", "class", "name", "width", "rowspan", "colspan", "cellspacing", "cellpadding", "align", "valign"):
                if val and not _FORBIDDEN_ATTR_RE.search(val):
                    safe_attrs.append(f'{key}="{html_lib.escape(val, quote=True)}"')
            elif key in ("data-stuff-target", "data-stuff-wclass", "data-stuff-pclass", "data-stuff-w", "data-stuff-p"):
                if not _FORBIDDEN_ATTR_RE.search(val):
                    safe_attrs.append(f'{key}="{html_lib.escape(val, quote=True)}"')
            elif key == "style":
                style_parts = []
                for decl in val.split(";"):
                    d = decl.strip().lower().replace(" ", "")
                    if d == "display:none" or d == "cursor:pointer" or re.match(r"^color:#[0-9a-f]{3,6}$", d):
                        style_parts.append(d)
                if style_parts:
                    safe_attrs.append(f'style="{";".join(style_parts)}"')
            elif key == "href" and tag == "a":
                if "#" in val:
                    frag = val.split("#", 1)[1].strip()
                    if re.match(r"^[A-Za-z0-9_-]{1,64}$", frag) and not _FORBIDDEN_ATTR_RE.search(frag):
                        safe_attrs.append(f'href="#{frag}"')
            elif key == "onclick":
                raw = val.strip()
                m_toggle = _SAFE_TOGGLE_RE.match(raw)
                m_detail = _SAFE_DETAIL_RE.match(raw)
                m_sum = _SAFE_SUM_RE.match(raw)
                if m_toggle:
                    safe_attrs.append(f'data-ctb-toggle="{m_toggle.group(1)}"')
                elif m_detail:
                    safe_attrs.append(f'data-ctb-detail="{html_lib.escape(m_detail.group(1), quote=True)}|{html_lib.escape(m_detail.group(2), quote=True)}"')
                elif m_sum:
                    safe_attrs.append(f'data-ctb-sum="{html_lib.escape(m_sum.group(1), quote=True)}|{html_lib.escape(m_sum.group(2), quote=True)}"')
        attr_str = (" " + " ".join(safe_attrs)) if safe_attrs else ""
        self.parts.append(f"<{tag}{attr_str}>")

    def handle_endtag(self, tag: str):
        tag = tag.lower()
        if self.skip_stack:
            if self.skip_stack[-1] == tag:
                self.skip_stack.pop()
            return
        if tag in _ALLOWED_TAGS and tag != "br":
            self.parts.append(f"</{tag}>")

    def handle_data(self, data: str):
        if not self.skip_stack and data:
            self.parts.append(html_lib.escape(data, quote=False))

    def handle_entityref(self, name: str):
        if not self.skip_stack:
            self.parts.append(f"&{name};")

    def handle_charref(self, name: str):
        if not self.skip_stack:
            self.parts.append(f"&#{name};")


def sanitize_record_html(content: str) -> str:
    if not isinstance(content, str) or not any(marker in content for marker in ("wrapper_HKmode", "txn_wrapper", "max_report")):
        return ""
    def _replace_stuff(match: re.Match) -> str:
        target, w_cls, p_cls, w_val, p_val, live = match.groups()
        if live.lower() != "true":
            return ""
        w_clean = re.sub(r"</?sup>", "", w_val)
        p_clean = re.sub(r"</?sup>", "", p_val)
        return (
            f'<span class="ctb-stuff-marker" '
            f'data-stuff-target="{html_lib.escape(target, quote=True)}" '
            f'data-stuff-wclass="{html_lib.escape(w_cls, quote=True)}" '
            f'data-stuff-pclass="{html_lib.escape(p_cls, quote=True)}" '
            f'data-stuff-w="{html_lib.escape(w_clean, quote=True)}" '
            f'data-stuff-p="{html_lib.escape(p_clean, quote=True)}"></span>'
        )
    prepared = _STUFF_RE.sub(_replace_stuff, content)
    parser = _SanitizedRecordHtml()
    parser.feed(prepared)
    return "".join(parser.parts)


class RecordTables(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tables = []
        self.stack = []
        self.skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style", "noscript"):
            self.skip += 1
        if self.skip:
            return
        if tag == "table":
            self.stack.append({"rows": [], "row": None, "cell": None})
        if not self.stack:
            return
        table = self.stack[-1]
        if tag == "tr":
            table["row"] = []
        elif tag in ("td", "th"):
            table["cell"] = []
        elif tag == "br" and table["cell"] is not None:
            table["cell"].append(" ")

    def handle_data(self, data):
        if not self.skip and self.stack and self.stack[-1]["cell"] is not None:
            self.stack[-1]["cell"].append(data)

    def handle_endtag(self, tag):
        if tag in ("script", "style", "noscript"):
            self.skip = max(0, self.skip - 1)
        if self.skip or not self.stack:
            return
        table = self.stack[-1]
        if tag in ("td", "th") and table["cell"] is not None:
            if table["row"] is not None:
                table["row"].append(" ".join("".join(table["cell"]).split()))
            table["cell"] = None
        elif tag == "tr" and table["row"] is not None:
            if any(table["row"]):
                table["rows"].append(table["row"])
            table["row"] = None
        elif tag == "table":
            self.stack.pop()
            if table["rows"]:
                self.tables.append(table["rows"])


def record_tables(content):
    parser = RecordTables()
    parser.feed(content)
    return parser.tables


def read_shared_source(input_data, state):
    # Empty password deliberately prevents this reader from initiating a login.
    # The source owner logs in through the existing full client.
    return fetch_target_member_history_direct(
        url=input_data["url"], username=input_data["username"], password="", pin="",
        target_code=input_data["code"], target_name=input_data.get("name", ""),
        storage_state_path=input_data["storageState"], reader_state=state,
        include_record_tables=False,
    )


def read_shared_update(input_data, state, lease=None):
    # The lease is captured before starting the read. Updating the next read's
    # lease must not renew evidence from this slower request.
    try:
        result = read_shared_source(input_data, state)
        if result.get("ok") and isinstance(result.get("snapshot"), dict) and result.get("url"):
            result["snapshot"]["historyUrl"] = result["url"]
        output = {"snapshot": result["snapshot"]} if result.get("ok") else {"failed": True}
    except Exception:
        close_target_reader(state)
        output = {"failed": True}
    if lease:
        output["lease"] = lease
    return output


def main():
    input_data = json.loads(sys.stdin.readline())
    state = {}
    commands = queue.Queue(maxsize=30)
    stopped = threading.Event()
    output_lock = threading.Lock()
    lease_lock = threading.Lock()
    current_lease = input_data.get("lease")
    query_slots = threading.BoundedSemaphore(5)
    executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="shared-history")
    def send(output):
        with output_lock:
            print(json.dumps(output, ensure_ascii=False), flush=True)
    def query(command):
        output = {"viewResult": {"request": command.get("request"), "failed": True}}
        session = None
        try:
            from .own_read_session import OwnReadSession
            navigation = state.get("record_navigation")
            session = OwnReadSession(timeout=10.0)
            origin = urllib.parse.urlsplit(input_data["url"])
            session.origin = (origin.scheme, origin.netloc)
            # A separate read-only session keeps browsing old pages off the
            # three-second source scan. Never share mutable transport state.
            if navigation and session.load_from_storage_state(input_data["storageState"], input_data["url"]):
                result = navigation.query(session, command.get("action"), command.get("values", {}),
                                          input_data["url"], input_data["code"], input_data.get("name", ""))
                if result.get("ok"):
                    output["viewResult"] = {"request": command.get("request"), "snapshot": result["snapshot"]}
        except Exception:
            pass
        finally:
            if session is not None:
                session.close()
            query_slots.release()
        if not stopped.is_set():
            send(output)
    def receive():
        nonlocal current_lease
        for line in sys.stdin:
            try:
                command = json.loads(line)
                if isinstance(command, dict) and isinstance(command.get("lease"), str) and 0 < len(command["lease"]) <= 128:
                    with lease_lock:
                        current_lease = command["lease"]
                    continue
                commands.put_nowait(command)
            except (ValueError, queue.Full):
                continue
        stopped.set()
    threading.Thread(target=receive, daemon=True).start()
    next_read = 0.0
    consecutive_failures = 0
    try:
        while not stopped.is_set():
            if time.monotonic() < next_read:
                try:
                    command = commands.get(timeout=max(0.001, min(0.25, next_read - time.monotonic())))
                except queue.Empty:
                    continue
                if query_slots.acquire(blocking=False):
                    executor.submit(query, command)
                else:
                    send({"viewResult": {"request": command.get("request"), "failed": True}})
                continue
            with lease_lock:
                read_lease = current_lease
            output = read_shared_update(input_data, state, read_lease)
            if output.get("failed"):
                consecutive_failures += 1
                if consecutive_failures >= 3:
                    send(output)
                    next_read = time.monotonic() + 3
                else:
                    next_read = time.monotonic() + 1
            else:
                consecutive_failures = 0
                send(output)
                next_read = time.monotonic() + 3
    finally:
        stopped.set()
        executor.shutdown(wait=False, cancel_futures=True)
        close_target_reader(state)


if __name__ == "__main__":
    main()
