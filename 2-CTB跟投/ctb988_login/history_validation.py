"""Shared offline validation: an incomplete response is never a zero portfolio."""
from html.parser import HTMLParser
from .trans_history import parse_history_html


class _HistoryPageStructure(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ids = set()
        self.closed_body = False
        self.closed_html = False
        self.open_tables = 0

    def handle_starttag(self, tag, attrs):
        self.ids.update(value for key, value in attrs if key == "id" and value)
        if tag == "table":
            self.open_tables += 1

    def handle_endtag(self, tag):
        if tag == "body":
            self.closed_body = True
        elif tag == "html":
            self.closed_html = True
        elif tag == "table":
            self.open_tables -= 1


def validated_history_snapshot(content, member_code, member_name, *, parser=parse_history_html):
    html = content.decode("utf-8", errors="replace")
    structure = _HistoryPageStructure()
    structure.feed(html)
    structure.close()
    if not structure.closed_body or not structure.closed_html or structure.open_tables != 0:
        return None
    snapshot = parser(html, member_code=member_code, member_name=member_name)
    empty_shell = not snapshot["detailRows"] and {
        "alltxn_listbox", "Unsettled", "settled_txn",
    }.issubset(structure.ids)
    allowed_empty_warnings = {"no_table_found_in_page", "no_settled_or_unsettled_marker_found"}
    real_unrecognized = [u for u in snapshot.get("unrecognized", [])
                         if not isinstance(u, dict) or u.get("reason") != "no_play_and_no_money"]
    if snapshot["truncated"] or real_unrecognized or snapshot["sections"]["unknown"]:
        return None
    if not snapshot["detailRows"] and not empty_shell:
        return None
    snapshot["unrecognized"] = real_unrecognized
    if any(not warning.startswith("table_header_inherited ")
           and not (empty_shell and warning in allowed_empty_warnings)
           for warning in snapshot["warnings"]):
        return None
    snapshot["readComplete"] = True
    snapshot["emptyConfirmed"] = empty_shell
    return snapshot
