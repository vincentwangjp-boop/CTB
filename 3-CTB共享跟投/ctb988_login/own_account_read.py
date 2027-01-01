"""Read-only own-account summaries. No browser, login, submission or inferred zero.

Normalize website W/P and pair summaries once; ignore duplicate small details.
Working-ticket parsing is separate because it needs verified market context.
"""
from __future__ import annotations

import hashlib
import json
import re
import random
import time
from datetime import date
from decimal import Decimal
from pathlib import Path
from html.parser import HTMLParser
from urllib.parse import parse_qs, urlsplit, urljoin, urlencode

from .fast_protocol import FastProtocolSession
from .history_validation import _HistoryPageStructure
from .trans_history import _DocumentScanner, _expand_rows, _summary_views_by_section, normalize_history_header, normalize_history_date_text
from .race_identity import market_type, is_overseas, venue_key, overseas_header_venue


class OwnReadError(ValueError):
    pass


def _fail(reason="own_scan_incomplete"):
    raise OwnReadError(reason)


def _date(value):
    if not re.fullmatch(r"\d{2}-\d{2}-\d{4}|\d{4}-\d{2}-\d{2}", str(value)):
        _fail("own_race_date_unavailable")
    iso = value if value[4] == "-" else "-".join(value.split("-")[::-1])
    try:
        return date.fromisoformat(iso).isoformat()
    except ValueError:
        _fail("own_race_date_unavailable")


def _stake(value, *, side=None):
    value = str(value).strip()
    # The website renders cents in <sup>; the shared DOM scanner separates
    # those text nodes with a space (774. 72). Do not remove arbitrary spaces.
    value = re.sub(r"(?<=\.)\s+(?=\d)", "", value)
    if not re.fullmatch(r"-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?", value):
        _fail("own_stake_unavailable")
    number = Decimal(value.replace(",", ""))
    if number < 0 and side != "EAT":
        _fail("own_direction_mismatch")
    cents = int(abs(number) * 100)
    if cents > 9007199254740991:
        _fail("own_stake_unavailable")
    return cents


def _number(value):
    if not re.fullmatch(r"\d+", str(value)) or not 0 < int(value) <= 9007199254740991:
        _fail()
    return str(int(value))


def _horses(value, pair=False):
    if not pair:
        return (_number(str(value).strip()),)
    value = str(value).strip()
    if value.startswith("(") and value.endswith(")"):
        value = value[1:-1].strip()
    match = re.fullmatch(r"(\d+)\s*(?:&|-)\s*(\d+)", value)
    if not match:
        _fail("own_combination_unavailable")
    horses = tuple(sorted((_number(match[1]), _number(match[2])), key=int))
    if horses[0] == horses[1]:
        _fail("own_combination_unavailable")
    return horses


def _trade_table(table_id):
    match = re.fullmatch(r"(?:(q|fc)_)?tbl_(sum|detail)_(0*\d+[HS])_(\d+)(?:_(normal|live|total))?", table_id)
    if not match:
        return None
    code = match[3].lstrip('0')
    if not market_type(code):
        return None
    return match[1] or "wp", match[2], code, _number(match[4]), match[5] or ""


def _cookie_domain_matches(hostname, cookie_domain):
    if not hostname or not isinstance(cookie_domain, str) or not cookie_domain:
        return False
    h = hostname.lower().lstrip(".")
    dom = cookie_domain.lower()
    bare = dom.lstrip(".")
    if h == bare or (dom.startswith(".") and h.endswith(dom)):
        return True
    hb = h[4:] if h.startswith("www.") else h
    bb = bare[4:] if bare.startswith("www.") else bare
    return bool(hb and hb == bb and hb in {"ctbwp.com", "ctb988.com", "ctb288.net"})


def _source(source_url, origin, account, path):
    from .login_evidence import same_site_origin
    site, source = urlsplit(origin), urlsplit(source_url)
    if site.scheme not in ("http", "https") or site.username or site.password or site.path not in ("", "/") or site.query or site.fragment:
        _fail("own_scan_identity_mismatch")
    if not same_site_origin(source_url, origin) or source.path != path:
        _fail("own_scan_identity_mismatch")
    if not isinstance(account, str) or not account.strip() or account != account.strip():
        _fail("own_scan_identity_mismatch")
    return parse_qs(source.query, keep_blank_values=True)


class _OwnScanner(_DocumentScanner):
    def __init__(self):
        super().__init__()
        self.forbidden = False
        self._tbody = ""

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag == "tbody":
            self._tbody = attributes.get("id", "")
        if tag == "input" and str(attributes.get("type", "")).lower() == "password":
            self.forbidden = True
        super().handle_starttag(tag, attrs)
        if tag == "tr" and self._open_row is not None:
            self._open_row["attrs"] = attributes
            self._open_row["tbody"] = self._tbody

    def handle_endtag(self, tag):
        super().handle_endtag(tag)
        if tag == "tbody":
            self._tbody = ""


def _complete(html):
    if not isinstance(html, str) or not html or "\ufffd" in html or len(html) > 8_000_000:
        _fail()
    structure = _HistoryPageStructure()
    structure.feed(html)
    structure.close()
    if not structure.closed_html or not structure.closed_body or structure.open_tables != 0:
        _fail()
    return structure


def _context(text, race_type='3H'):
    text = normalize_history_date_text(text)
    if is_overseas(race_type):
        venue = overseas_header_venue(text.splitlines(), race_type)
        if not venue:
            _fail('own_race_context_unavailable')
    else:
        venue = ''
    text = re.sub(r"(\d{4})年(\d{1,2})月(\d{1,2})日",
                  lambda match: f"{match[1]}-{int(match[2]):02d}-{int(match[3]):02d}", text)
    dates = {_date(match) for match in re.findall(r"\b\d{2}-\d{2}-\d{4}\b|\b\d{4}-\d{2}-\d{2}\b", text)}
    venues = set()
    if venue:
        venues.add(venue)
    if not venue and re.search(r"沙田|Sha\s+Tin", text, re.I):
        venues.add("沙田")
    if not venue and re.search(r"跑马地|跑馬地|快活谷|Happy\s+Valley", text, re.I):
        venues.add("跑马地")
    if len(dates) != 1 or len(venues) != 1:
        _fail("own_race_context_unavailable")
    return next(iter(dates)), next(iter(venues))


def parse_own_history_html(html, *, source_url, origin, account, observed_at=None):
    """Read shared W/P and two-horse summaries, preserving market and gross side.

    source_url must be the authenticated response URL, never the requested URL
    after a redirect. The caller owns the account-bound session.
    """
    query = _source(source_url, origin, account, "/new_history_live.jsp")
    if query.get("uid") != [account]:
        _fail("own_scan_identity_mismatch")
    structure = _complete(html)
    scanner = _OwnScanner()
    scanner.feed(html)
    scanner.close()
    if scanner.forbidden:
        _fail("own_session_unavailable")
    section = None
    structural_section = False
    text = []
    context = None
    context_market = None
    totals = {}
    found_table = False
    summary_ids = {event["attrs"].get("id") for event in scanner.events
                   if event.get("kind") == "table" and _trade_table(event["attrs"].get("id", ""))
                   and _trade_table(event["attrs"].get("id", ""))[1] == "sum"}
    summary_views = _summary_views_by_section(scanner.events, structural_only=True)
    visited = set()
    for event in scanner.events:
        kind = event.get("kind")
        if kind == "section":
            section = event["section"]
            structural_section = True
            context = None
            continue
        if kind == "text":
            text.append(event["text"])
            continue
        if kind != "table":
            continue
        preceding = "\n".join(text)
        text = []
        if not structural_section and re.search(r"未结算|未結算|\bUnsettled\b", preceding, re.I):
            section = "unsettled"
        elif not structural_section and re.search(r"已结算|已結算|\bSettled\b", preceding, re.I):
            section = "settled"
        # Settled history is not submission evidence. Its archived headings
        # need not contain the venue/date required for current unsettled sums.
        if section == "settled":
            continue
        table_id = event["attrs"].get("id", "")
        table_match = _trade_table(table_id)
        if not table_match:
            # Summary-only tables for unverified markets must not disappear
            # from a snapshot marked complete, or turn into a confirmed zero.
            if ("tbl_detail_" in table_id or "tbl_sum_" in table_id) and section != "settled":
                _fail("own_summary_play_not_verified")
            continue
        if table_match[4] in ("normal", "live") and re.sub(r"_(?:normal|live)$", "_total", table_id) in summary_views.get(section, set()):
            continue
        if re.search(r"沙田|跑马地|跑馬地|快活谷|Sha\s+Tin|Happy\s+Valley|\d{4}年|\d{4}-\d{2}-\d{2}|\d{2}-\d{2}-\d{4}", preceding, re.I):
            context = _context(preceding, table_match[2])
            context_market = table_match[2]
        elif context_market != table_match[2]:
            if is_overseas(table_match[2]):
                _fail('own_summary_market_not_verified')
            context = None
        if section == "settled":
            continue
        if section != "unsettled" or context is None:
            _fail("own_race_context_unavailable")
        family, table_kind, race_type, race, view = table_match
        pair = family != "wp"
        summary = table_kind == "sum"
        if not summary:
            if table_id.replace("tbl_detail_", "tbl_sum_", 1) not in summary_ids:
                _fail("own_summary_missing")
            continue
        found_table = True
        table_scope = (*context, race_type, family, race, view)
        if table_scope in visited:
            _fail("own_summary_duplicate")
        visited.add(table_scope)
        originals = event["rows"]
        expanded = _expand_rows(originals)
        width = (7 if summary else 8) if pair else (8 if summary else 9)
        headers = [normalize_history_header(cell) for cell in expanded[0]["cells"]] if expanded else []
        required = ["Subtotal", "马", "独赢$", "位置$", "平均%", "税", "总数", ""] if summary else [
            "Subtotal", "马", "独赢$", "位置$", "%", "限额", "税", "总数", ""]
        if pair:
            required = ["马", "票数$", "类式", "平均%", "税", "总数", ""] if summary else [
                "马", "票数$", "类式", "%", "限额", "税", "总数", ""]
        horse_column = 0 if pair else 1
        if not pair and (race_type == "3S" or view) and headers == required[1:]:
            required = required[1:]
            width -= 1
            horse_column = 0
        if headers != required:
            _fail("own_summary_header_not_verified")
        seen_summary_rows = set()
        for index, expanded_row in enumerate(expanded):
            attrs = expanded_row["attrs"]
            classes = set(attrs.get("class", "").split())
            cells = expanded_row["cells"]
            trade_classes = classes & {"row_bet", "row_eat", "row_livebet", "row_liveeat"}
            if trade_classes:
                if len(cells) != width or len(trade_classes) != 1:
                    _fail()
                in_running = bool(classes & {"row_livebet", "row_liveeat"})
                if in_running and pair or view == "live" and not in_running or view == "normal" and in_running:
                    _fail("own_summary_play_not_verified")
                side = "EAT" if classes & {"row_eat", "row_liveeat"} else "BET"
                direction = re.sub(r"\s+", " ", cells[-1].strip())
                if in_running:
                    # 未结算页 new_history_live.jsp 的走地行（row_livebet/row_liveeat）方向列直接写「赌/吃」，
                    # 结算页则可能带「L 赌/L 吃」前缀；两种合法写法均放行，同时仍严格校验赌/吃方向一致。
                    if re.fullmatch(r"L\s*(?:赌|賭|吃|BET|EAT)", direction, re.I):
                        direction = re.sub(r"^L\s*", "", direction, flags=re.I).strip()
                if direction not in ({"吃", "EAT", "Eat"} if side == "EAT" else {"赌", "賭", "BET", "Bet"}):
                    _fail("own_direction_mismatch")
                horses = _horses(cells[horse_column], pair)
                if pair:
                    raw_play = cells[2].strip().upper()
                    aliases = {"Q": "Q", "QP": "QP", "PQ": "QP"} if family == "q" else {"FC": "Q", "PFT": "QP"}
                    if raw_play not in aliases:
                        _fail("own_summary_play_not_verified")
                    amounts = ((aliases[raw_play], cells[1]),)
                else:
                    suffix = "走地" if in_running else ""
                    amounts = (("W" + suffix, cells[horse_column + 1]), ("P" + suffix, cells[horse_column + 2]))
                row_identity = (horses, side, amounts[0][0]) if summary else (horses, side, amounts[0][0], cells[3 if pair else 4], cells[4 if pair else 5])
                if row_identity in seen_summary_rows:
                    _fail("own_summary_duplicate")
                seen_summary_rows.add(row_identity)
                for play, raw in amounts:
                    cents = _stake(raw, side=side)
                    key = (*context, race_type, race, horses, play, side)
                    totals[key] = totals.get(key, 0) + cents
                    if totals[key] > 9007199254740991:
                        _fail("own_stake_unavailable")
            elif "total_wp" in classes:
                # Live evidence: this is BET minus EAT, e.g. 10 - 10 = +0.
                # It is not a same-side matched-stake total, even per horse.
                continue
            elif summary and not pair and race_type == "3S" and horse_column == 0 and not classes \
                    and len(cells) == 7 \
                    and re.fullmatch(rf"0?3S_{int(race):02d}_\d+", attrs.get("id", "")) \
                    and all(not cells[column].strip() for column in (0, 3, 5, 6)) \
                    and all(re.fullmatch(r"[+-]\d+(?:\.\d{1,2})?", re.sub(r"(?<=\.)\s+(?=\d)", "", cells[column].strip().replace(",", ""))) for column in (1, 2)) \
                    and re.fullmatch(r"\d+(?:\.\d{1,2})?", cells[4].strip().replace(",", "")):
                # Observed 3S seven-column net rows have an ID but no total_wp
                # class. They are BET minus EAT, not additional matched fills.
                continue
            elif pair and not classes and len(cells) == width and not cells[0].strip() \
                    and re.fullmatch(r"[+-]\d+(?:\.\d{1,2})?", re.sub(r"(?<=\.)\s+(?=\d)", "", cells[1].strip().replace(",", ""))) \
                    and all(not cells[column].strip() for column in (2, 3, width - 2, width - 1)):
                # Pair net rows are a separate display, not another gross fill.
                continue
            elif index == 0 or not any(cell.strip() for cell in cells):
                continue
            elif re.fullmatch(rf"0*{re.escape(race_type)}_0*{int(race)}_\d+(?:_detail)?", attrs.get("id", "")) \
                    and "display:none" in attrs.get("style", "").replace(" ", ""):
                continue
            else:
                # Hidden individual fill rows are intentionally excluded. Any new
                # summary trade row shape must be verified before accepting it.
                _fail()
    empty_shell = not found_table and {"alltxn_listbox", "Unsettled", "settled_txn"}.issubset(structure.ids)
    if not found_table and not empty_shell:
        _fail()
    rows = [{"section": "unsettled", "raceDate": day, "raceType": race_type, "venue": venue,
             "race": race, "horses": list(horses), "play": play, "side": side,
             "matchedStake": f"{cents // 100}.{cents % 100:02d}"}
            for (day, venue, race_type, race, horses, play, side), cents in sorted(totals.items()) if cents]
    # An empty recognized table without an explicit empty shell is incomplete.
    if not rows and not empty_shell:
        _fail("own_empty_unconfirmed")
    return {"source": "own-unsettled", "origin": origin.rstrip("/"), "account": account,
            "observedAt": int(time.time() * 1000) if observed_at is None else observed_at,
            "readComplete": True, "truncated": False, "warnings": [], "unrecognized": [],
            "emptyConfirmed": empty_shell, "rows": rows, "readMode": "website-summary"}


def parse_own_waiting_html(html, *, source_url, origin, account, race_date, race_type, venue, play="WP", observed_at=None):
    """Read the shared seven-column queue with one horse or a two-horse pair.

    The iframe alone has no account/selected date. Its caller must verify those
    from the enclosing market response before supplying this context. This pure
    parser is deliberately not wired to a guessed iframe HTTP polling URL.
    """
    pair = str(play).upper() in ("Q", "QP", "PQ", "FC", "PFT")
    if str(play).upper() not in ("WP", "W", "P", "Q", "QP", "PQ", "FC", "PFT"):
        _fail("own_waiting_context_unavailable")
    frame_path = "/jsp/trans_q_mt.jsp" if pair else "/jsp/trans_mt.jsp"
    query = _source(source_url, origin, account, frame_path)
    if query.get("s") != ["S"] or not market_type(race_type) or not venue_key(venue, race_type):
        _fail("own_waiting_context_unavailable")
    day = _date(race_date)
    _complete(html)
    scanner = _OwnScanner()
    scanner.feed(html)
    scanner.close()
    tables = [event for event in scanner.events if event.get("kind") == "table" and event["attrs"].get("id") == "table1"]
    if scanner.forbidden or len(tables) != 1:
        _fail()
    table = tables[0]
    rows = []
    current_race = None
    pending = []
    waiting_section = False
    seen_keys = set()
    ended = False
    for row in table["rows"]:
        key = row.get("tbody", "")
        cells = [cell.get("text", "").strip() for cell in row["cells"]]
        if re.fullmatch(r"S#\d+", key):
            if pending or current_race is not None and not ended:
                _fail()
            current_race, ended, waiting_section = _number(key[2:]), False, False
        elif re.fullmatch(r"U#\d+", key):
            if key[2:] != current_race or not re.search(r"未证实交易|未證實交易", " ".join(cells)):
                _fail()
            waiting_section = True
        elif key.startswith("DEmr("):
            match = re.fullmatch(r"DEmr\('\d+_2__([\d-]+)_(\d+[HS])_(\d+)'\)", key)
            if not waiting_section or not match or _date(match[1]) != day or match[2] != race_type or match[3] != current_race or len(cells) != 7:
                _fail("own_waiting_context_unavailable")
            if key in seen_keys or _number(cells[0]) != current_race or "删" not in cells[-1] and "刪" not in cells[-1]:
                _fail()
            seen_keys.add(key)
            horses = _horses(cells[1], pair)
            for row_play, raw in (("Q", cells[2]), ("QP", cells[3])) if pair else (("W", cells[2]), ("P", cells[3])):
                cents = _stake(raw)
                if cents:
                    pending.append({"raceDate": day, "raceType": race_type, "venue": venue,
                                    "race": current_race, "horses": list(horses), "play": row_play, "side": "EAT",
                                    "waitingStake": f"{cents // 100}.{cents % 100:02d}", "ticketKey": key})
        elif key.startswith("DAmr("):
            match = re.fullmatch(r"DAmr\('(\d+)_5_(\d+[HS])_([\d-]+)_(\d+[HS])_(\d+)'\)", key)
            if not match or _date(match[3]) != day or match[1] != current_race or match[5] != current_race \
                    or match[2] != race_type or match[4] != race_type:
                _fail("own_waiting_context_unavailable")
            label = r"(?:(?:连赢|連贏)\s*/\s*位置Q|Q\s*/\s*(?:PQ|QP))吃票等待" if pair else r"头/脚吃票等待|頭/腳吃票等待"
            if not re.search(label, " ".join(cells), re.I) or not pending:
                _fail("own_waiting_section_unavailable")
            rows.extend(pending)
            pending = []
        elif re.fullmatch(r"E#\d+", key):
            if key[2:] != current_race or pending:
                _fail("own_waiting_section_unavailable")
            ended = True
        elif re.fullmatch(r"(?:MW_[BE]_\d+_\d+_0|WP[BE]_\d+_\d+_[\d.]+_[\d.]+/[\d.]+_0|C2_\d+_\d+)", key):
            continue  # Matched or net-exposure rows, never working tickets.
        else:
            _fail("own_waiting_row_not_verified")
    if pending or current_race is None or not ended:
        _fail("own_waiting_section_unavailable")
    return {"source": "own-working-eat", "origin": origin.rstrip("/"), "account": account,
            "observedAt": int(time.time() * 1000) if observed_at is None else observed_at,
            "readComplete": True, "truncated": False, "warnings": [], "unrecognized": [],
            "emptyConfirmed": not rows, "rows": rows}


class _OwnMarketContext(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.values = {}
        self.selected_market = {'race_type': set(), 'race_date': set()}
        self.frames = []
        self.has_transaction_feed = False
        self.stack = []
        self.captures = []
        self.forbidden = False

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'input' and attrs.get('name') in self.selected_market:
            self.selected_market[attrs['name']].add(attrs.get('value', '').strip())
        if tag == "input" and attrs.get("type", "").lower() == "password":
            self.forbidden = True
        if tag == "iframe" and attrs.get("id") == "vrtTRANS":
            self.has_transaction_feed = True
        if tag == "iframe" and attrs.get("id") == "frmTRANS":
            self.frames.append(attrs.get("src", ""))
        if tag in ("input", "br", "img", "meta", "link", "hr", "source"):
            return
        self.stack.append(tag)
        if attrs.get("id") in ("username", "location_name", "vnuDT2"):
            key = attrs["id"]
            if key in self.values:
                self.forbidden = True
            self.values[key] = ""
            self.captures.append((len(self.stack), key))

    def handle_data(self, data):
        if "script" not in self.stack and "style" not in self.stack:
            for _, key in self.captures:
                self.values[key] += data

    def handle_endtag(self, tag):
        if tag in self.stack:
            depth = len(self.stack) - self.stack[::-1].index(tag)
            self.captures = [(level, key) for level, key in self.captures if level < depth]
            self.stack = self.stack[:depth - 1]


_VERIFIED_FEED_MARKETS = {}


def _read_own_waiting(session, origin, account, market):
    day = _date(market["raceDate"])
    race_type = market.get("raceType")
    play = str(market.get("play", "WP")).upper()
    if not market_type(race_type) or not venue_key(market.get('venue'), race_type) \
            or play not in ("WP", "W", "P", "Q", "QP", "PQ"):
        _fail("own_waiting_context_unavailable")
    pair = play in ("Q", "QP", "PQ")
    cache_key = (origin.rstrip("/"), str(account or ""), day, race_type, pair)
    cached_at = _VERIFIED_FEED_MARKETS.get(cache_key, 0.0)
    if cached_at and (time.monotonic() - cached_at) < 21600.0:
        from .own_transaction_feed import parse_own_transaction_feed
        feed_url = origin.rstrip('/') + '/datastore?' + urlencode({
            'race_date': '-'.join(day.split('-')[::-1]), 'race_type': race_type,
            'rc': '0', 'tnum': '0', 'txnrnd': str(random.random())})
        status, content, final_url = session.get(feed_url)
        if status == 200:
            try:
                feed_effective_url = final_url if "?" in final_url else feed_url
                return parse_own_transaction_feed(content.decode('utf-8', errors='replace'), source_url=feed_effective_url,
                    origin=origin, account=account, race_date=day, race_type=race_type, venue=market['venue'])
            except Exception:
                _VERIFIED_FEED_MARKETS.pop(cache_key, None)
        else:
            _VERIFIED_FEED_MARKETS.pop(cache_key, None)
    market_path = "/Q.jsp" if pair else "/playerhk.jsp"
    frame_path = "/jsp/trans_q_mt.jsp" if pair else "/jsp/trans_mt.jsp"
    market_url = origin.rstrip("/") + market_path + "?" + urlencode({"race_type": race_type, "race_date": "-".join(day.split("-")[::-1])})
    status, content, final_url = session.get(market_url)
    html = content.decode("utf-8", errors="replace") if isinstance(content, (bytes, bytearray)) else str(content or "")
    if any(m in html for m in ("此赛事已结束", "此賽事已結束", "All the races were closed", "races were closed")):
        return {
            "source": "own-working-eat",
            "raceClosed": True,
            "marketClosed": True,
            "observedAt": int(time.time() * 1000),
            "coverage": {
                "raceDate": day,
                "raceType": race_type,
                "venue": venue_key(market.get("venue"), race_type) or market.get("venue"),
                "plays": ["Q", "QP"] if pair else ["W", "P"],
            },
            "rows": [],
            "emptyConfirmed": True,
        }
    effective_url = final_url if "?" in final_url else market_url
    query = _source(effective_url, origin, account, market_path)
    if status != 200 or query.get("race_type") != [race_type] or query.get("race_date") != ["-".join(day.split("-")[::-1])]:
        _fail("own_waiting_context_unavailable")
    _complete(html)
    context = _OwnMarketContext()
    context.feed(html)
    if is_overseas(race_type):
        if context.selected_market['race_type'] != {race_type} or not context.selected_market['race_date'] \
                or {_date(value) for value in context.selected_market['race_date']} != {day}:
            _fail('own_waiting_context_unavailable')
    selected_day = re.findall(r"(\d{1,2})[^\d]+(\d{1,2})", context.values.get("vnuDT2", ""))
    if context.forbidden or context.values.get("username", "").strip() != account \
            or venue_key(context.values.get("location_name"), race_type) != venue_key(market["venue"], race_type) \
            or (selected_day and selected_day != [(str(int(day[5:7])), str(int(day[8:10])))]) \
            or len(context.frames) != 1:
        _fail("own_waiting_context_unavailable")
    frame_url = urljoin(final_url, context.frames[0])
    if _source(frame_url, origin, account, frame_path).get("s") != ["S"]:
        _fail("own_waiting_context_unavailable")
    if context.has_transaction_feed:
        from .own_transaction_feed import parse_own_transaction_feed
        # Observed getTRANS full snapshot: no betting/deletion command, no delta reuse.
        feed_url = origin.rstrip('/') + '/datastore?' + urlencode({
            'race_date': '-'.join(day.split('-')[::-1]), 'race_type': race_type,
            'rc': '0', 'tnum': '0', 'txnrnd': str(random.random())})
        status, content, final_url = session.get(feed_url)
        if status != 200:
            _fail('own_http_read_failed')
        feed_effective_url = final_url if "?" in final_url else feed_url
        parsed_feed = parse_own_transaction_feed(content.decode('utf-8', errors='replace'), source_url=feed_effective_url,
            origin=origin, account=account, race_date=day, race_type=race_type, venue=market['venue'])
        _VERIFIED_FEED_MARKETS[cache_key] = time.monotonic()
        return parsed_feed
    status, content, final_url = session.get(frame_url)
    if status != 200:
        _fail("own_http_read_failed")
    frame_html = content.decode("utf-8", errors="replace") if isinstance(content, (bytes, bytearray)) else str(content or "")
    if any(m in frame_html for m in ("此赛事已结束", "此賽事已結束", "All the races were closed", "races were closed")):
        return {
            "source": "own-working-eat",
            "raceClosed": True,
            "marketClosed": True,
            "observedAt": int(time.time() * 1000),
            "coverage": {
                "raceDate": day,
                "raceType": race_type,
                "venue": venue_key(market.get("venue"), race_type) or market.get("venue"),
                "plays": ["Q", "QP"] if pair else ["W", "P"],
            },
            "rows": [],
            "emptyConfirmed": True,
        }
    result = parse_own_waiting_html(content.decode("utf-8", errors="strict"), source_url=final_url,
                                  origin=origin, account=account, race_date=day, race_type=race_type, venue=market["venue"], play=play)
    result['coverage'] = dict(raceDate=day, raceType=race_type, venue=market['venue'],
                              plays=['Q','QP'] if pair else ['W','P'])
    return result


def fetch_own_unsettled_direct(origin, account, session_directory, *, session_factory=FastProtocolSession, market=None,
                               reader_state=None):
    """Use exactly the app's origin/account session. No old aliases or auto-login.

    This is a backend read entry point, not an authorization to start following.
    It intentionally does not change the selected market or read other offers.
    """
    cached = reader_state.pop("current", None) if reader_state is not None else None
    session = cached["session"] if cached is not None else None
    success = False
    try:
        _source(origin.rstrip("/") + "/new_history_live.jsp", origin, account, "/new_history_live.jsp")
        digest = hashlib.sha256((origin.rstrip("/") + "\n" + account).encode()).hexdigest()
        state_path = Path(session_directory) / f"follow_{digest}.json"
        if not state_path.is_file():
            _fail("own_session_unavailable")
        # Reject mismatched saved cookie domains before any request.
        state_bytes = state_path.read_bytes()
        stored = json.loads(state_bytes.decode("utf-8"))
        hostname = urlsplit(origin).hostname
        cookies = stored.get("cookies", [])
        if not cookies or any(not isinstance(cookie, dict) or not cookie.get("domain")
                              or not _cookie_domain_matches(hostname, cookie["domain"])
                              for cookie in cookies):
            _fail("own_session_identity_mismatch")
        # lang=CH：强制网站返回中文版交易记录，避免日期/表头显示英文。
        history_url = origin.rstrip("/") + "/new_history_live.jsp?" + urlencode({"uid": account, "lang": "CH"})
        canonical_cookies = sorted(
            (
                str(c.get("name") or ""),
                str(c.get("value") or ""),
                str(c.get("domain") or "").lower(),
                str(c.get("path") or "/"),
            )
            for c in cookies
            if isinstance(c, dict) and c.get("name")
        )
        cookie_digest = hashlib.sha256(
            json.dumps(canonical_cookies, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        ).digest()
        identity = (origin, account, str(state_path.resolve()), cookie_digest)
        if cached is None or cached["identity"] != identity:
            if session is not None and callable(getattr(session, "close", None)):
                session.close()
            session = session_factory(timeout=15.0)
            if not session.load_from_storage_state(str(state_path), origin):
                _fail("own_session_unavailable")
        if hasattr(session, "pop_set_cookies"):
            session.pop_set_cookies()
        waiting = None
        if market is not None:
            try:
                # Read the queue first so the later gross history baseline
                # already includes any fill that removed an old waiting row.
                waiting = _read_own_waiting(session, origin, account, market)
            except Exception:
                pass
        from .business_read import read_business_page
        status, content, final_url = read_business_page(session, history_url, origin)
        rotated_cookies = session.pop_set_cookies() if hasattr(session, "pop_set_cookies") else []
        if status != 200 or not isinstance(content, bytes):
            _fail(f"own_http_read_failed:{status}:{urlsplit(str(final_url or '')).path}:{getattr(session, '_last_http_error', '')}")
        snapshot = parse_own_history_html(content.decode("utf-8", errors="strict"),
                                         source_url=final_url, origin=origin, account=account)
        if market is not None:
            if waiting is not None:
                snapshot["waitingSnapshot"] = waiting
            else:
                # An unavailable queue does not erase independently read fills.
                # It is never presented as an empty queue or submission evidence.
                snapshot["waitingReadAvailable"] = False
                try:
                    snapshot['waitingCoverage'] = dict(raceDate=_date(market['raceDate']),
                        raceType=market['raceType'],venue=market['venue'],
                        plays=['Q','QP'] if str(market.get('play','WP')).upper() in ('Q','QP','PQ') else ['W','P','Q','QP'])
                except (KeyError, OwnReadError):
                    pass
        if reader_state is not None and (market is None or waiting is not None):
            reader_state["current"] = {"identity": identity, "session": session}
            success = True
        out = {"ok": True, "snapshot": snapshot}
        if rotated_cookies:
            out["setCookies"] = rotated_cookies
        return out
    except OwnReadError as error:
        return {"ok": False, "error": str(error)}
    except Exception as exc:
        tb = exc.__traceback__
        while tb and tb.tb_next:
            tb = tb.tb_next
        return {"ok": False, "error": f"own_scan_unavailable:{type(exc).__name__}:{tb.tb_lineno if tb else 0}"}
    finally:
        if not success and session is not None and callable(getattr(session, "close", None)):
            session.close()


def main(input_stream=None, output_stream=None, *, persistent=None, session_factory=None):
    """Private main-process pipe. Business JSON only; no diagnostic HTML/secrets."""
    import sys
    input_stream, output_stream = input_stream or sys.stdin, output_stream or sys.stdout
    persistent = ('--persistent' in sys.argv) if persistent is None else persistent
    if session_factory is None:
        if persistent:
            from .own_read_session import OwnReadSession
            session_factory = OwnReadSession
        else:
            session_factory = FastProtocolSession
    reader_state, bound = {}, None
    try:
        while True:
            raw = input_stream.readline(65537)
            if not raw:
                break
            try:
                if len(raw) > 65536 or not raw.endswith('\n'):
                    _fail()
                request = json.loads(raw)
                identity = (request["origin"], request["account"], request["sessionDirectory"])
                if bound is not None and bound != identity:
                    _fail("own_session_identity_mismatch")
                bound = identity
                result = fetch_own_unsettled_direct(*identity, market=request.get("market"),
                    session_factory=session_factory, reader_state=reader_state if persistent else None)
            except Exception as exc:
                tb = exc.__traceback__
                while tb and tb.tb_next:
                    tb = tb.tb_next
                result = {"ok": False, "error": f"own_scan_unavailable:main:{type(exc).__name__}:{tb.tb_lineno if tb else 0}"}
            print(json.dumps(result, ensure_ascii=False), file=output_stream, flush=True)
            if not persistent or result.get("ok") is not True:
                break
    finally:
        cached = reader_state.pop("current", None)
        if cached is not None and callable(getattr(cached["session"], "close", None)):
            cached["session"].close()


if __name__ == "__main__":
    main()
