"""Strict reader for the site's full, read-only TRANS_DATA transaction feed."""
from html.parser import HTMLParser
import re
import time

from .history_validation import _HistoryPageStructure
from .own_account_read import _date, _fail, _horses, _number, _source, _stake
from .race_identity import market_type, venue_key


class _Feed(HTMLParser):
    def __init__(self):
        super().__init__()
        self.values = []
        self.depth = 0
        self.active = None
        self.forbidden = False
        self.closed_values = 0

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'input' and attrs.get('type', '').lower() == 'password':
            self.forbidden = True
        if attrs.get('id') == 'TRANS_DATA':
            if tag != 'pre':
                self.forbidden = True
            if self.active is not None:
                self.forbidden = True
            self.values.append('')
            self.active = self.depth
        if tag not in ('input', 'br', 'img', 'meta', 'link', 'hr', 'source'):
            self.depth += 1

    def handle_endtag(self, tag):
        if tag not in ('input', 'br', 'img', 'meta', 'link', 'hr', 'source'):
            self.depth -= 1
            if self.active == self.depth:
                if tag != 'pre':
                    self.forbidden = True
                else:
                    self.closed_values += 1
                self.active = None

    def handle_data(self, text):
        if self.active is not None:
            self.values[-1] += text


def parse_own_transaction_feed(html, *, source_url, origin, account, race_date, race_type, venue, observed_at=None):
    """Read a full tnum=0 response; never treat an incremental packet as empty.

    Caller verifies the enclosing account/venue/date before making this GET.
    The display frame is populated by this feed, not by its initial frame HTML.
    """
    day = _date(race_date)
    query = _source(source_url, origin, account, '/datastore')
    if not market_type(race_type) or not venue_key(venue, race_type) or query.get('race_type') != [race_type] \
            or query.get('race_date') != ['-'.join(day.split('-')[::-1])] \
            or query.get('rc') != ['0'] or query.get('tnum') != ['0']:
        _fail('own_waiting_context_unavailable')
    # The observed HTTP feed is an HTML fragment ending in getTRANS(), while
    # saved DOM pages add html/body. Require the full payload and either ending.
    if not isinstance(html,str) or not html or len(html)>8_000_000:
        _fail('own_waiting_feed_unavailable')
    structure=_HistoryPageStructure();structure.feed(html);structure.close()
    callback_end = re.search(r'<script\b[^>]*>\s*(?:top|parent)\.getTRANS\s*\(\s*\)\s*;?\s*(?:top\.emc2\s*\(\s*\)\s*;?\s*)?</script>\s*$', html, re.I)
    if (not structure.closed_html and not callback_end) or structure.open_tables != 0:
        _fail('own_waiting_feed_unavailable')
    feed = _Feed()
    feed.feed(html)
    feed.close()
    if feed.forbidden or len(feed.values) != 1 or feed.closed_values != 1:
        _fail('own_waiting_feed_unavailable')
    text = feed.values[0].strip()
    if '\ufffd' in text:
        _fail('own_waiting_feed_unavailable')
    tokens = re.findall(r'\[([^\[\]]*)\]', text)
    if not tokens or re.sub(r'\[[^\[\]]*\]', '', text).strip() or not re.fullmatch(r'V#[1-9]\d*#0', tokens[0]):
        _fail('own_waiting_feed_unavailable')
    race = None
    ended = True
    waiting = False
    rows, pending_wp, pending_q, seen, races = [], [], [], set(), set()
    for token in tokens[1:]:
        f = token.split('#')
        kind = f[0]
        if kind == 'S' and len(f) == 2:
            if not ended or pending_wp or pending_q:
                _fail('own_waiting_feed_unavailable')
            race = _number(f[1])
            if race in races:
                _fail('own_waiting_feed_unavailable')
            races.add(race)
            ended, waiting = False, False
        elif kind == 'E' and len(f) == 2:
            if ended or pending_wp or pending_q or f[1] != race:
                _fail('own_waiting_section_unavailable')
            ended = True
        elif race is None or ended:
            _fail('own_waiting_feed_unavailable')
        elif kind == 'U' and len(f) == 2 and f[1] == race:
            if waiting:
                _fail('own_waiting_feed_unavailable')
            waiting = True
        elif kind == 'D':
            pair = re.fullmatch(r"mr\('(\d+),3,\d+,([\d-]+),(\d+[HS]),(\d+)'\)", f[2] if len(f) > 2 else '')
            if pair:
                # 连赢/位置Q 的等待行：D#E#mr('id,3,n,日期,类型,场')#场#Q|QP#马#票数#%#限额
                if not waiting or len(f) != 9 or f[1] != 'E' or _date(pair[2]) != day \
                        or pair[3] != race_type or pair[4] != race or f[3] != race \
                        or str(f[4]).upper() not in ('Q', 'QP', 'PQ', 'FC', 'PFT'):
                    _fail('own_waiting_context_unavailable')
                horse = list(_horses(f[5], True))
                if f[2] in seen or not re.fullmatch(r'\d+(?:\.\d+)?', f[7]) \
                        or not re.fullmatch(r'\d+(?:\.\d+)?', f[8]):
                    _fail('own_waiting_feed_unavailable')
                cents = _stake(f[6])
                seen.add(f[2])
                if cents:
                    raw_play = str(f[4]).upper()
                    play = 'Q' if raw_play in ('Q', 'FC') else 'QP'
                    pending_q.append(dict(raceDate=day, raceType=race_type, venue=venue, race=race,
                                          horses=horse, play=play, side='EAT',
                                          waitingStake=f'{cents // 100}.{cents % 100:02d}',
                                          ticketKey="DEmr('" + '_'.join((pair[1], '3', '', pair[2], race_type, race)) + "')"))
                continue
            m = re.fullmatch(r"mr\('(\d+),2,,([\d-]+),(\d+[HS]),(\d+)'\)", f[2] if len(f) > 2 else '')
            if not waiting or len(f) != 10 or f[1] != 'E' or not m \
                    or _date(m[2]) != day or m[3] != race_type or m[4] != race or f[3] != race or f[9] != '0':
                _fail('own_waiting_context_unavailable')
            horse = list(_horses(f[4], False))
            if f[2] in seen or not re.fullmatch(r'\d+(?:\.\d+)?/\d+(?:\.\d+)?', f[8]):
                _fail('own_waiting_feed_unavailable')
            _stake(f[7])
            seen.add(f[2])
            for play, amount in (('W', f[5]), ('P', f[6])):
                cents = _stake(amount)
                if cents:
                    pending_wp.append(dict(raceDate=day, raceType=race_type, venue=venue, race=race,
                                           horses=horse, play=play, side='EAT',
                                           waitingStake=f'{cents // 100}.{cents % 100:02d}',
                                           ticketKey="DEmr('" + '_'.join((m[1], '2', '', m[2], race_type, race)) + "')"))
        elif kind == 'DA':
            m_wp = re.fullmatch(r"mr\('(\d+),5,(\d+[HS]),([\d-]+),(\d+[HS]),(\d+)'\)", f[1] if len(f) > 1 else '')
            m_q = re.fullmatch(r"mr\('(\d+),6,(\d+[HS]),([\d-]+),(\d+[HS]),(\d+)'\)", f[1] if len(f) > 1 else '')
            m = m_wp or m_q
            if len(f) != 4 or not waiting or not m or m[1] != race or m[5] != race \
                    or m[2] != race_type or m[4] != race_type or _date(m[3]) != day \
                    or not re.fullmatch(r'(?:Rc|场|場)\s*' + race, f[2]):
                _fail('own_waiting_section_unavailable')
            if m_wp:
                if not pending_wp or not re.fullmatch(r'win/place EAT pending|头/脚吃票等待|頭/腳吃票等待', f[3]):
                    _fail('own_waiting_section_unavailable')
                rows.extend(pending_wp)
                pending_wp = []
            else:
                if not pending_q or not re.fullmatch(r'FC/P/Q EAT pending|(?:连赢|連贏)\s*/\s*位置Q吃票等待', f[3]):
                    _fail('own_waiting_section_unavailable')
                rows.extend(pending_q)
                pending_q = []
        else:
            # Recognized matched and net rows cannot be counted as working.
            if waiting:
                _fail('own_waiting_row_not_verified')
            if kind in ('W', 'P', 'WP') and len(f) == 9 and f[1] in ('B','E') and f[2] == race and f[8] in ('0','1'):
                _horses(f[3], False)
                _stake(f[4]); _stake(f[5]); _stake(f[6])
                if not re.fullmatch(r'\d+(?:\.\d+)?/\d+(?:\.\d+)?', f[7]):
                    _fail()
            elif kind in ('Q','QP','FC','PFT') and len(f) == 7 and f[1] in ('B','E') and f[2] == race:
                _horses(f[3], True)
                for amount in f[4:]: _stake(amount)
            elif kind == 'MW' and len(f) == 3 and f[1] in ('W','P','WP') and re.fullmatch(r'[BE]_' + race + r'_\d+_[01]', f[2]):
                pass
            elif kind == 'MF' and len(f) == 3 and f[1] in ('Q','QP','FC','PFT') and re.fullmatch(r'[BE]_' + race + r'_(?:\d+-\d+|\(\d+-\d+\))', f[2]):
                pass
            elif kind == 'C2' and len(f) == 4 and re.fullmatch(race + r'_\d+', f[3]):
                _stake(f[1],side='EAT'); _stake(f[2],side='EAT')
            elif kind == 'C1' and len(f) == 5 and f[1] == '.' and f[4] in ('0','1') and re.fullmatch(race + r'_\d+_\d+', f[3]):
                _stake(f[2],side='EAT')
            else:
                _fail('own_waiting_row_not_verified')
    if not ended or pending_wp or pending_q:
        _fail('own_waiting_section_unavailable')
    return dict(source='own-working-eat',origin=origin.rstrip('/'),account=account,
                observedAt=int(time.time()*1000) if observed_at is None else observed_at,
                readComplete=True,truncated=False,warnings=[],unrecognized=[],emptyConfirmed=not rows,rows=rows,
                coverage=dict(raceDate=day,raceType=race_type,venue=venue,plays=['W','P','Q','QP']))
