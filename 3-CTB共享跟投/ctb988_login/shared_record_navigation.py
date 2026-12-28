"""Mirror same-member GET history navigation without exposing private site URLs."""
from __future__ import annotations

import secrets
import hashlib
import hmac
import urllib.parse
from html.parser import HTMLParser

from .direct_history import _matches_target_history_url, _read_history_page

_PRIVATE = ("password", "passwd", "pwd", "pin", "captcha", "cookie", "token", "valid", "session", "username", "uid")
_MUTATION = ("delete", "cancel", "remove", "submitbet", "brequest", "erequest", "forecast")


class HistoryControls(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.links, self.forms = [], []
        self.link, self.form, self.select, self.option, self.textarea = None, None, None, None, None
        self.skip = 0

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag in ("script", "style"):
            self.skip += 1
        if self.skip:
            return
        hidden = "hidden" in attrs or "display:none" in attrs.get("style", "").replace(" ", "").lower()
        if tag == "a" and attrs.get("href") and not hidden:
            self.link = {"url": attrs["href"], "text": []}
        elif tag == "form":
            self.form = {"action": attrs.get("action", ""), "method": attrs.get("method", "get").lower(), "fixed": [], "fields": []}
        elif tag == "input" and self.form is not None:
            kind, name = attrs.get("type", "text").lower(), attrs.get("name", "")
            if name and kind == "hidden":
                self.form["fixed"].append((name, attrs.get("value", "")))
            elif name and kind in ("text", "date", "number") and not hidden and not any(key in name.lower() for key in _PRIVATE):
                self.form["fields"].append({"name": name, "label": attrs.get("placeholder") or name, "type": kind, "value": attrs.get("value", "")})
        elif tag == "select" and self.form is not None and not hidden:
            name = attrs.get("name", "")
            if name and not any(key in name.lower() for key in _PRIVATE):
                self.select = {"name": name, "label": name, "type": "select", "options": [], "value": ""}
        elif tag == "option" and self.select is not None:
            self.option = {"value": attrs.get("value"), "label": [], "selected": "selected" in attrs}

    def handle_data(self, data):
        if self.skip:
            return
        if self.link is not None:
            self.link["text"].append(data)
        if self.option is not None:
            self.option["label"].append(data)

    def handle_endtag(self, tag):
        if tag in ("script", "style"):
            self.skip = max(0, self.skip - 1)
        if self.skip:
            return
        if tag == "a" and self.link is not None:
            self.link["label"] = " ".join("".join(self.link.pop("text")).split())
            self.links.append(self.link)
            self.link = None
        elif tag == "option" and self.option is not None and self.select is not None:
            label = " ".join("".join(self.option["label"]).split())
            value = self.option["value"] if self.option["value"] is not None else label
            self.select["options"].append({"value": value, "label": label})
            if self.option["selected"] or len(self.select["options"]) == 1:
                self.select["value"] = value
            self.option = None
        elif tag == "select" and self.select is not None and self.form is not None:
            self.form["fields"].append(self.select)
            self.select = None
        elif tag == "form" and self.form is not None:
            self.forms.append(self.form)
            self.form = None


class RecordNavigation:
    def __init__(self):
        self.routes = {}
        self.key = secrets.token_bytes(32)

    def controls(self, content, page_url, base_url, member):
        parser = HistoryControls()
        parser.feed(content)
        controls = []
        candidates = [(link["url"], link["label"] or "翻页", [], []) for link in parser.links]
        candidates += [(form["action"] or page_url, "查询交易记录", form["fields"], form["fixed"])
                       for form in parser.forms if form["method"] == "get" and form["fields"]]
        seen = set()
        for route, label, fields, fixed in candidates:
            if any("://" in str(option.get("value", "")) or "valid=" in str(option.get("value", "")).lower()
                   for field in fields for option in field.get("options", [])):
                continue
            url = urllib.parse.urljoin(page_url, route)
            parsed = urllib.parse.urlsplit(url)
            query = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
            overrides = {name for name, _ in fixed} | {field["name"] for field in fields}
            query = [(name, value) for name, value in query if name not in overrides]
            query += fixed + [(field["name"], field["value"]) for field in fields]
            candidate = urllib.parse.urlunsplit(parsed._replace(query=urllib.parse.urlencode(query), fragment=""))
            if (not _matches_target_history_url(candidate, base_url, member)
                    or any(any(word in name.lower() or word in value.lower() for word in _MUTATION) for name, value in query)):
                continue
            signature = (candidate, repr(fields))
            if signature in seen or len(controls) >= 100:
                continue
            seen.add(signature)
            action = hmac.new(self.key, repr(signature).encode("utf-8"), hashlib.sha256).hexdigest()
            self.routes.pop(action, None)
            self.routes[action] = {"url": candidate, "fields": fields, "member": member}
            controls.append({"id": action, "label": label[:160], "fields": fields})
        # Preserve routes of recent historical pages while regular source scans continue.
        while len(self.routes) > 2000:
            self.routes.pop(next(iter(self.routes)))
        return controls

    def query(self, session, action, values, base_url, member, name=""):
        route = self.routes.get(action)
        if not route or route["member"] != member or not isinstance(values, dict):
            return {"ok": False}
        definitions = {field["name"]: field for field in route["fields"]}
        if any(key not in definitions for key in values):
            return {"ok": False}
        actual = {}
        for key, field in definitions.items():
            value = values.get(key, field["value"])
            if not isinstance(value, str) or len(value) > 256:
                return {"ok": False}
            if field["type"] == "select" and value not in [option["value"] for option in field["options"]]:
                return {"ok": False}
            actual[key] = value
        parsed = urllib.parse.urlsplit(route["url"])
        query = [(key, value) for key, value in urllib.parse.parse_qsl(parsed.query, keep_blank_values=True) if key not in actual] + list(actual.items())
        url = urllib.parse.urlunsplit(parsed._replace(query=urllib.parse.urlencode(query)))
        result = _read_history_page(session, url, base_url, member, name)
        if result.get("ok"):
            from .shared_source import record_tables, sanitize_record_html
            content = result["content"].decode("utf-8", errors="ignore")
            result["snapshot"]["recordTables"] = record_tables(content)
            record_html = sanitize_record_html(content)
            if record_html:
                result["snapshot"]["recordHtml"] = record_html
            result["snapshot"]["recordControls"] = self.controls(content, url, base_url, member)
        return result
