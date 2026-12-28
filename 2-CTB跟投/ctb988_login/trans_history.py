"""交易记录（history.jsp）解析器。

本模块只做一件事：把目标会员交易记录页面的 HTML 变成结构化数据。
它是纯函数式的——不联网、不登录、不启动浏览器，因此可以完全离线单元测试。

设计原则（依据 FOLLOW_BET_REQUIREMENTS.md 第 14 节“不得凭猜测”）：

1. **表头驱动**：先读页面上的列名，再按列名定位每一列，绝不写死列序。
   真实页面的列顺序尚未逐列核对，写死列序会在页面微调后静默错位，
   而错位的数据一旦进入跟单链路就是资金事故。
2. **不猜测**：无法识别的玩法或方向，`play` / `direction` 置空，
   但原始文字保留在 `playRaw` / `directionRaw` 与 `cells` 里，
   并记录到 `unrecognized` 与 `warnings`，等待真实页面抓取后校正。
3. **不丢数据**：每一行的全部单元格原样保存在 `cells`，
   即使列映射失败也不丢，便于事后比对真实页面。

本模块不做任何跟单判断，也不产生任何外部状态。
"""

from __future__ import annotations

import re
from .race_identity import is_overseas, overseas_header_venue
from datetime import date
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from html.parser import HTMLParser
from typing import Any, Dict, List, Optional, Tuple

# ---------------------------------------------------------------------------
# 对外常量
# ---------------------------------------------------------------------------

PLAY_WP = "WP"   # 独赢 / 位置
PLAY_W = "W"     # 独赢
PLAY_P = "P"     # 位置
PLAY_Q = "Q"     # 连赢
PLAY_PQ = "PQ"   # 连赢位置
PLAY_TYPES: Tuple[str, ...] = (PLAY_WP, PLAY_W, PLAY_P, PLAY_Q, PLAY_PQ, "WP走地", "W走地", "P走地")

DIRECTION_BET = "bet"   # 赌
DIRECTION_EAT = "eat"   # 吃
DIRECTIONS: Tuple[str, ...] = (DIRECTION_BET, DIRECTION_EAT)
_TRADE_ROW_DIRECTIONS = {
    "row_bet": DIRECTION_BET, "row_eat": DIRECTION_EAT,
    "row_livebet": DIRECTION_BET, "row_liveeat": DIRECTION_EAT,
}

SECTION_SETTLED = "settled"       # 已结算交易
SECTION_UNSETTLED = "unsettled"   # 未结算交易
SECTION_UNKNOWN = "unknown"       # 页面未标明所属区域

_SECTION_VALUES = (SECTION_SETTLED, SECTION_UNSETTLED)

# 单次解析的有限安全上限，避免异常页面把内存吃满。
_MAX_DETAIL_ROWS = 20000
_MAX_UNRECOGNIZED_SAMPLES = 200

# ---------------------------------------------------------------------------
# 列名同义词表
#
# 词汇来源：ctb988_login/chrome_workflow.py 中已核对真实页面后写下的汉化词典
# （Transaction History / Settled / Unsettled / Expand All / WIN-PLC /
#  Forecast / Quinella / Stake / Win-Loss / Bet ID / Ref No 等），
# 以及对应的简体与繁体中文写法。
#
# 匹配顺序即优先级：从上到下第一个命中的角色获胜。
# 因此 "Bet ID" 必须排在 "Bet Type" 之前，否则注单号会被误判成玩法。
# ---------------------------------------------------------------------------

_HEADER_SYNONYMS: Tuple[Tuple[str, Tuple[str, ...]], ...] = (
    ("ref", (
        r"bet\s*id", r"ref\s*(?:no|number|nbr)\b", r"参考编号", r"參考編號",
        r"注单号", r"注單號", r"\bticket\b", r"order\s*no", r"序号", r"序號",
    )),
    ("date", (r"\bdate\b", r"日期", r"\bday\b")),
    ("time", (r"\btime\b", r"时间", r"時間")),
    ("race", (r"\brace\b", r"race\s*no", r"场次", r"場次", r"第几场", r"第幾場")),
    ("location", (
        r"location", r"racecourse", r"赛事地点", r"賽事地點",
        r"场地", r"場地", r"马场", r"馬場", r"地点", r"地點",
    )),
    ("venue", (r"\bvenue\b", r"\bcountry\b", r"地区", r"地區", r"国家", r"國家")),
    ("horse", (
        r"horse", r"runner", r"马匹", r"馬匹", r"马号", r"馬號",
        r"\bmount\b", r"选手", r"選手",
    )),
    # winLoss 必须排在 play 之前：play 需要包含裸 "WIN"（站点英文里的独赢），
    # 而 "Win / Loss" 同时含有 "win"。若 play 先判，"Win / Loss" 会被当成玩法列，
    # 盈亏整列读不出来——那是资金方向的错误，比少识别一个玩法严重得多。
    ("winLoss", (
        r"win\s*/\s*loss", r"\bwin/loss\b", r"winloss", r"输赢", r"輸贏",
        r"赢输", r"贏輸",
        r"盈亏", r"盈虧", r"\bprofit\b", r"\bp/l\b",
    )),
    ("stake", (
        r"stake", r"本金", r"注码", r"注碼", r"投注额", r"投注額",
        r"金额", r"金額", r"\bamount\b", r"bet\s*amt",
        r"总票\$?", r"總票\$?",
    )),
    ("play", (
        r"\bplay\b", r"bet\s*type", r"\btype\b", r"玩法", r"投注类型", r"投注類型",
        r"win\s*/\s*plc", r"win\s*/\s*pla", r"win\s*/\s*place",
        r"独赢\s*/\s*位置", r"獨贏\s*/\s*位置",
        r"独赢", r"獨贏", r"\bwin\b", r"\bpool\b", r"项目", r"項目",
    )),
    ("direction", (
        r"赌", r"賭", r"吃", r"direction", r"方向",
        r"bet\s*/\s*eat", r"\bmode\b", r"方式",
    )),
    ("odds", (r"odds", r"赔率", r"賠率")),
    ("payout", (r"payout", r"派彩", r"dividend")),
    ("status", (r"status", r"状态", r"狀態")),
    ("combination", (
        r"combination", r"组合", r"組合", r"搭配", r"\bcombo\b",
        r"\bselections?\b", r"投注选项", r"投注選項",
    )),
)

_MONEY_RE = re.compile(r"\d[\d,]*(?:\.\d+)?")
_CURRENCY_RE = re.compile(r"[$¥€£]|\bHKD\b|\bRMB\b|\bCNY\b|\bUSD\b|元|港币|港幣")
_DIGIT_RE = re.compile(r"\d")

# 「看起来像金额」的判定，用于列映射不可用时的兜底取数。
# 认三种写法：带币种符号/币种词、带小数点、带千分位。
_MONEY_HINT_RE = re.compile(
    _CURRENCY_RE.pattern + r"|\d[\d,]*\.\d+|\d{1,3}(?:,\d{3})+"
)
# 纯整数金额的兜底判定。需求给出的真实汇总行示例里，
# 「240000」就是不带任何符号的纯整数金额，漏掉它就会丢掉用户能看见的数字。
# 但同一张页面上还有两种纯整数不是金额：日期（带分隔符，另行排除）与
# 八位以上注单号。因此这里限定 7 位以内，且不含 - / : . 分隔符。
_PLAIN_AMOUNT_RE = re.compile(r"^\d{1,7}$")
# 用于把「数据行」排除出表头候选：日期与时间只会出现在数据行里。
_DATEISH_RE = re.compile(r"\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}:\d{2}")

# 表头行里「已识别列」占非空单元格的最低比例。
# 真实表头几乎每个单元格都是列名（接近 1.0），而数据行只有玩法列与方向列
# 能命中同义词（本例 2/11 ≈ 0.18）。取 0.6 既能挡住数据行，又容忍表头里的
# 空白列与 "No." 之类的无意义列名。本模块最危险的错误是把数据行当表头跳过
# ——那会安静地丢掉整行注单，因此这里宁可漏判表头，也不能误判数据行。
_HEADER_ROLE_RATIO = 0.6

# 汇总行里未能归类的文字（如词典外的玩法名）最多上报多少条。
_MAX_UNMAPPED_TOKENS = 20

# 真实 history.jsp 的未结算区不是传统“注单号/玩法/金额”表，
# 而是按场次拆开的汇总明细表，例如 tbl_detail_03H_02、
# q_tbl_detail_3H_02、fc_tbl_detail_3S_02。它没有逐笔订单号，但每一行仍然包含马号、金额、
# 折扣/限额、税和赌/吃方向。这里单独识别这种页面结构，避免把它误当成
# 没有玩法的汇总行而丢掉。
_LIVE_DETAIL_ID_RE = re.compile(
    r"^(?:(?P<q>q_)|(?P<fc>fc_))?tbl_detail_(?P<code>\d+)?(?P<region>[HS])_(?P<race>\d+)(?:_(?P<view>normal|live|total))?$",
    re.IGNORECASE,
)


def _looks_like_amount(value: str) -> bool:
    """判断一个单元格的文字是否像金额（列映射不可用时的兜底取数用）。

    排除日期与时间，也排除八位以上纯数字——那是注单号，不是钱。
    """
    text = _norm(value)
    if not text:
        return False
    if _DATEISH_RE.search(text):
        return False
    if _MONEY_HINT_RE.search(text):
        return True
    return bool(_PLAIN_AMOUNT_RE.match(text))

# 玩法token。分两档：整值精确匹配（短 token 如 W/P/Q 必须精确），
# 以及子串匹配（长 token 如 FORECAST / QUINELLA）。
_PLAY_EXACT: Dict[str, str] = {
    "W": PLAY_W, "WIN": PLAY_W, "独赢": PLAY_W, "獨贏": PLAY_W, "WINONLY": PLAY_W,
    "P": PLAY_P, "PLC": PLAY_P, "PLA": PLAY_P, "PLACE": PLAY_P, "SHOW": PLAY_P,
    "位置": PLAY_P,
    "Q": PLAY_Q, "FC": PLAY_Q, "FORECAST": PLAY_Q, "连赢": PLAY_Q, "連贏": PLAY_Q,
    "PQ": PLAY_PQ, "QP": PLAY_PQ, "PFT": PLAY_PQ, "QUINELLA": PLAY_PQ, "QUINELLAPLACE": PLAY_PQ,
    "连赢位置": PLAY_PQ, "連贏位置": PLAY_PQ, "位置Q": PLAY_PQ,
    "WP": PLAY_WP, "W/P": PLAY_WP, "WIN/PLC": PLAY_WP, "WIN/PLA": PLAY_WP,
    "WIN/PLACE": PLAY_WP, "PLC/WIN": PLAY_WP, "独赢/位置": PLAY_WP,
    "獨贏/位置": PLAY_WP, "位置/独赢": PLAY_WP, "W+P": PLAY_WP, "W,P": PLAY_WP,
}

# 子串匹配顺序即优先级：WP 必须先于 PQ 与 Q，PQ 必须先于 Q 与 P。
# 否则 "QUINELLA PLACE" 会先被 Q 或 P 截走。
_PLAY_PATTERNS: Tuple[Tuple[str, str], ...] = (
    (PLAY_WP, r"win\s*/\s*(?:plc|pla|place)"),
    (PLAY_WP, r"(?:plc|pla|place)\s*/\s*win"),
    (PLAY_WP, r"独赢\s*/\s*位置"),
    (PLAY_WP, r"獨贏\s*/\s*位置"),
    (PLAY_PQ, r"fc\s*/\s*pft"),
    (PLAY_PQ, r"\bq\s*p\b"),
    (PLAY_PQ, r"quinella\s*place"),
    (PLAY_PQ, r"place\s*forecast"),
    (PLAY_PQ, r"连赢位置"),
    (PLAY_PQ, r"連贏位置"),
    (PLAY_PQ, r"位置\s*q"),
    (PLAY_Q, r"\bforecast\b"),
    (PLAY_Q, r"\bquinella\b"),
    (PLAY_Q, r"连赢"),
    (PLAY_Q, r"連贏"),
    (PLAY_W, r"\bwin\b"),
    (PLAY_W, r"独赢"),
    (PLAY_W, r"獨贏"),
    (PLAY_P, r"\bplc\b"),
    (PLAY_P, r"\bpla\b"),
    (PLAY_P, r"\bplace\b"),
    (PLAY_P, r"位置"),
)

# 方向 token。tolerant 档用于已按列名定位到方向列的值；
# strict 档用于在全行盲扫，避免把 "Bet ID" 之类的注单号误判成“赌”。
_DIRECTION_TOLERANT: Tuple[Tuple[str, Tuple[str, ...]], ...] = (
    (DIRECTION_BET, ("赌", "賭")),
    (DIRECTION_EAT, ("吃",)),
)
_DIRECTION_PATTERNS: Tuple[Tuple[str, Tuple[str, ...]], ...] = (
    (DIRECTION_BET, (r"\bbet\b", r"\bback\b", r"\bbacked\b", r"\bbuy\b")),
    (DIRECTION_EAT, (r"\beat\b", r"\blay\b", r"\blaid\b", r"\bsell\b", r"\btake\b")),
)
_DIRECTION_EXACT_STRICT: Dict[str, str] = {
    "赌": DIRECTION_BET, "賭": DIRECTION_BET, "BET": DIRECTION_BET,
    "BACK": DIRECTION_BET, "吃": DIRECTION_EAT, "EAT": DIRECTION_EAT,
    "LAY": DIRECTION_EAT,
}


# ---------------------------------------------------------------------------
# 基础工具
# ---------------------------------------------------------------------------


def _norm(value: Any) -> str:
    """折叠所有空白（含全角空格与 &nbsp; 产生的 \\xa0）并去首尾空格。"""
    if value is None:
        return ""
    return " ".join(str(value).split())


def normalize_history_header(value: Any) -> str:
    """Canonical labels for the observed Chinese/English summary schemas."""
    label = _norm(value).replace(" ", "").translate(str.maketrans({
        "馬": "马", "獨": "独", "贏": "赢", "稅": "税", "總": "总", "數": "数",
        "額": "额", "類": "类", "輸": "输",
    }))
    aliases = {"subtotal": "Subtotal", "hs": "马", "horses": "马", "win$": "独赢$",
               "place$": "位置$", "tickets$": "票数$", "type": "类式", "avg.%": "平均%",
               "tax": "税", "total": "总数"}
    return aliases.get(label.casefold(), label)


def normalize_history_date_text(text: str) -> str:
    """Normalize the site's day-month-name-year labels without using today."""
    months = {name: number for number, name in enumerate(
        ('JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'), 1)}
    def convert(match):
        try:
            return date(int(match[3]), months[match[2].upper()], int(match[1])).isoformat()
        except ValueError:
            # Existing strict date validation rejects this recognized but
            # impossible date, rather than inheriting another race's day.
            return '0000-00-00'
    return re.sub(r'\b(\d{1,2})\s+(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s+(\d{4})\b',
                  convert, text, flags=re.I)


def _account_overview_table(rows) -> bool:
    if not rows:
        return False
    header = [_norm(value).replace(' ', '').casefold() for value in rows[0]['cells']]
    if header != ['location', 'tote', 'totaltickets$', 'totaltax', 'profit/loss', '']:
        return False
    # These observed location-level totals contain no horse or combination.
    # Never ignore a table that marks any row as a real trade.
    return not any(set(row.get('attrs', {}).get('class', '').split()) & _TRADE_ROW_DIRECTIONS.keys()
                   for row in rows)


def parse_money(value: Any, *, strict: bool = False) -> Tuple[Optional[str], Optional[str]]:
    """把 "$2,640.00" / "($43,013.88)" / "-$1,234.5" 解析为规范十进制字符串。

    必须支持的负号写法（博彩结算页三种都会出现，漏掉一种就会把亏损读成盈利）：
    ``($43,013.88)`` 会计括号式、``-$1,234.50`` 前置负号式、``2,640.00-`` 尾随负号式。

    返回 ``(规范金额字符串, 币种符号)``；无法解析时金额为 ``None``。
    零值统一输出 ``"0.00"``：``-0.00`` 没有金额含义，不应出现在结果里。
    """
    text = _norm(value)
    if not text:
        return None, None

    currency_match = _CURRENCY_RE.search(text)
    currency = currency_match.group(0) if currency_match else None

    if strict:
        # A source stake must be one complete amount. Only the observed space
        # between a decimal point and superscript cents may join digits.
        candidate = re.sub(r"(?<=\.)\s+(?=\d)", "", text)
        accounting = candidate.startswith("(") and candidate.endswith(")")
        if accounting:
            candidate = candidate[1:-1].strip()
        unit = r"(?:HK\$|[$¥€£]|HKD|RMB|CNY|USD|元|港币|港幣)"
        number = r"(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?"
        single = re.fullmatch(
            rf"(?P<before>[+-]?)\s*(?P<unit_before>{unit})?\s*(?P<inner>[+-]?)\s*"
            rf"{number}\s*(?P<unit_after>{unit})?\s*(?P<after>[+-]?)", candidate, re.I)
        if single is None:
            return None, currency
        signs = sum(bool(single[key]) for key in ("before", "inner", "after"))
        if signs > 1 or accounting and signs or single["unit_before"] and single["unit_after"]:
            return None, currency

    compact = text.replace(" ", "")
    match = _MONEY_RE.search(compact)
    if not match:
        return None, currency

    raw = match.group(0)
    prefix = compact[: match.start()]
    suffix = compact[match.end():]

    negative = False
    if "(" in compact and ")" in compact:
        negative = True
    if "-" in prefix:
        negative = True
    # 尾随负号仅在负号后不再出现数字时才算负号，否则
    # "1,000.00 - 2,000.00" 这类区间会被误读成负数。
    if "-" in suffix and not _DIGIT_RE.search(suffix):
        negative = True

    cleaned = raw.replace(",", "")
    try:
        amount = Decimal(cleaned)
    except (InvalidOperation, ValueError):
        return None, currency

    try:
        amount = amount.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    except InvalidOperation:
        return None, currency

    if negative and amount != 0:
        amount = -amount
    return format(amount, "f"), currency


def classify_play(value: Any) -> Optional[str]:
    """识别玩法：WP / W / P / Q / PQ。无法识别时返回 ``None``（绝不猜测）。"""
    text = _norm(value)
    if not text:
        return None
    upper = text.upper()
    compact = re.sub(r"[\s]+", "", upper)
    if re.fullmatch(r"(?:WP|W|P)走地", compact):
        return compact
    if "走地" in compact:
        # A phase label without a verified W/P leg is not a normal play.
        return None
    if compact in _PLAY_EXACT:
        return _PLAY_EXACT[compact]
    if upper in _PLAY_EXACT:
        return _PLAY_EXACT[upper]
    for play, pattern in _PLAY_PATTERNS:
        if re.search(pattern, text, re.IGNORECASE):
            return play
    return None


def classify_direction(value: Any) -> Optional[str]:
    """识别方向：赌(bet) / 吃(eat)。无法识别时返回 ``None``。"""
    text = _norm(value)
    if not text:
        return None
    for direction, tokens in _DIRECTION_TOLERANT:
        if any(token in text for token in tokens):
            return direction
    upper = text.upper()
    compact = re.sub(r"[^A-Z]", "", upper)
    if compact in _DIRECTION_EXACT_STRICT:
        return _DIRECTION_EXACT_STRICT[compact]
    for direction, patterns in _DIRECTION_PATTERNS:
        for pattern in patterns:
            if re.search(pattern, text, re.IGNORECASE):
                return direction
    return None


def _classify_direction_strict(value: Any) -> Optional[str]:
    """盲扫全行时使用的保守版本：只接受中文赌/吃或明确的英文单词。"""
    text = _norm(value)
    if not text:
        return None
    text = re.sub(r"^L\s+(?=赌$|賭$|吃$|BET$|EAT$)", "", text, flags=re.I)
    for direction, tokens in _DIRECTION_TOLERANT:
        if any(token in text for token in tokens):
            return direction
    compact = re.sub(r"[^A-Z]", "", text.upper())
    return _DIRECTION_EXACT_STRICT.get(compact)


def _section_from_text(text: str) -> Optional[str]:
    """从一段文字里找“已结算 / 未结算”区域标记。

    必须先判 unsettled：英文里 "unsettled" 包含 "settled" 子串，
    顺序反了会把未结算区域全部误标成已结算。
    """
    if not text:
        return None
    lowered = text.lower()
    if "unsettled" in lowered or "未结算" in text or "未結算" in text:
        return SECTION_UNSETTLED
    if "settled" in lowered or "已结算" in text or "已結算" in text:
        return SECTION_SETTLED
    return None


def _section_from_attrs(attrs: Dict[str, str]) -> Optional[str]:
    """从表格的 id / class / name 属性推断区域。"""
    blob = " ".join(
        str(attrs.get(key, "") or "") for key in ("id", "class", "name")
    ).lower()
    if "unsettled" in blob:
        return SECTION_UNSETTLED
    if "settled" in blob:
        return SECTION_SETTLED
    return None


def _role_for_header(text: Any) -> Optional[str]:
    """把一行表头单元格的文字映射到列角色。"""
    normalized = _norm(text).lower()
    if not normalized:
        return None
    for role, patterns in _HEADER_SYNONYMS:
        for pattern in patterns:
            if re.search(pattern, normalized):
                return role
    return None


# ---------------------------------------------------------------------------
# HTML → 文档事件流
# ---------------------------------------------------------------------------


class _DocumentScanner(HTMLParser):
    """把 HTML 拆成按文档顺序排列的「文本片段」与「表格」两类事件。

    只还原结构，不做任何业务判断，业务判断全部交给上层函数。
    script / style 的内容会被整体忽略，避免页面里的 JS 干扰识别。
    """

    _SUPPRESSED = ("script", "style")
    _FLUSH_TAGS = (
        "div", "p", "br", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6",
        "table", "tbody", "thead", "tfoot", "tr", "td", "th", "span", "font",
        "b", "strong", "i", "em", "a", "label", "center",
    )

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.events: List[Dict[str, Any]] = []
        self._suppress_depth = 0
        self._text_parts: List[str] = []
        self._table_stack: List[Dict[str, Any]] = []
        self._open_row: Optional[Dict[str, Any]] = None
        self._open_cell: Optional[Dict[str, Any]] = None
        # 嵌套表格时保存外层正在打开的行/单元格，避免内层闭合后外层丢失。
        self._row_stack: List[Optional[Dict[str, Any]]] = []
        self._cell_stack: List[Optional[Dict[str, Any]]] = []

    # -- 文本缓冲 ---------------------------------------------------------

    def _flush_text(self) -> None:
        if self._open_cell is not None:
            return
        text = _norm(" ".join(self._text_parts))
        self._text_parts = []
        if text:
            self.events.append({"kind": "text", "text": text})

    def _append_text(self, data: str) -> None:
        if self._suppress_depth:
            return
        if self._open_cell is not None:
            self._open_cell["text_parts"].append(data)
        else:
            self._text_parts.append(data)

    # -- 标签处理 ---------------------------------------------------------

    def handle_starttag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        tag = tag.lower()
        if tag in self._SUPPRESSED:
            self._suppress_depth += 1
            return
        if self._suppress_depth:
            return

        if tag not in ("td", "th"):
            self._flush_text()

        if tag in ("div", "section"):
            attrs_dict = {k: (v or "") for k, v in attrs}
            sec = _section_from_attrs(attrs_dict)
            if sec:
                self.events.append({"kind": "section", "section": sec})

        if tag == "table":
            self._flush_text()
            # 嵌套表格：保存外层正在打开的行与单元格，内层结束后再恢复，
            # 否则内层的 tr/td 会覆盖外层的引用，导致外层整行丢失。
            nested = bool(self._table_stack)
            self._row_stack.append(self._open_row)
            self._cell_stack.append(self._open_cell)
            self._open_row = None
            self._open_cell = None
            table: Dict[str, Any] = {
                "kind": "table",
                "attrs": {k: (v or "") for k, v in attrs},
                "rows": [],
            }
            self._table_stack.append(table)
            # 只有顶层表格才算一张数据表。内层表格只是某个单元格的渲染方式，
            # 若也当成独立表格上报，它的内容会被重复计成额外的行，
            # 让汇总与明细里出现来路不明的记录。
            if not nested:
                self.events.append(table)
            return

        if not self._table_stack:
            return

        if tag == "tr":
            row: Dict[str, Any] = {"cells": [], "attrs": {k: (v or "") for k, v in attrs}}
            self._open_row = row
            self._table_stack[-1]["rows"].append(row)
            return

        if tag in ("td", "th"):
            if self._open_row is None:
                row = {"cells": []}
                self._open_row = row
                self._table_stack[-1]["rows"].append(row)
            attribute_map = {k: (v or "") for k, v in attrs}
            cell: Dict[str, Any] = {
                "text_parts": [],
                "header": tag == "th",
                "colspan": _positive_int(attribute_map.get("colspan")),
                "rowspan": _positive_int(attribute_map.get("rowspan")),
            }
            self._open_cell = cell
            self._open_row["cells"].append(cell)
            return

    def handle_startendtag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        self.handle_starttag(tag, attrs)
        if tag.lower() in ("td", "th", "tr", "table"):
            self.handle_endtag(tag)

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        if tag in self._SUPPRESSED:
            self._suppress_depth = max(0, self._suppress_depth - 1)
            return
        if self._suppress_depth:
            return

        if tag in ("td", "th"):
            if self._open_cell is not None:
                self._open_cell["text"] = _norm(" ".join(self._open_cell.pop("text_parts")))
                self._open_cell = None
            return

        if tag == "tr":
            if self._open_row is not None:
                for cell in self._open_row["cells"]:
                    if "text" not in cell:
                        cell["text"] = _norm(" ".join(cell.pop("text_parts", [])))
                self._open_row = None
            return

        if tag == "table":
            if self._open_row is not None:
                for cell in self._open_row["cells"]:
                    if "text" not in cell:
                        cell["text"] = _norm(" ".join(cell.pop("text_parts", [])))
                self._open_row = None
            if self._open_cell is not None:
                self._open_cell["text"] = _norm(" ".join(self._open_cell.pop("text_parts")))
                self._open_cell = None

            closed_text = ""
            if self._table_stack:
                table = self._table_stack.pop()
                for row in table["rows"]:
                    for cell in row["cells"]:
                        if "text" not in cell:
                            cell["text"] = _norm(" ".join(cell.pop("text_parts", [])))
                closed_text = _norm(
                    " ".join(
                        cell["text"]
                        for row in table["rows"]
                        for cell in row["cells"]
                        if cell.get("text")
                    )
                )

            if self._row_stack:
                self._open_row = self._row_stack.pop()
            if self._cell_stack:
                self._open_cell = self._cell_stack.pop()

            # 内层表格的文字必须回填给外层单元格。
            # 真实页面常把一个单元格的内容渲染成嵌套表格；浏览时用户能看见
            # 那段文字，但 DOM 上它属于内层表格。若不回填，外层这一列就是空的，
            # 整行会因为读不到玩法而被丢弃——注单最贵的就是这种静默丢失。
            if closed_text and self._open_cell is not None:
                self._open_cell["text_parts"].append(closed_text)
            return

        if tag in self._FLUSH_TAGS:
            self._flush_text()

    def handle_data(self, data: str) -> None:
        self._append_text(data)

    def close(self) -> None:  # noqa: D102 - 继承父类语义
        super().close()
        self._flush_text()


def _positive_int(value: Optional[str]) -> int:
    try:
        parsed = int(str(value).strip())
    except (TypeError, ValueError):
        return 1
    return parsed if parsed > 0 else 1


# ---------------------------------------------------------------------------
# 表格 → 规则网格（展开 colspan / rowspan）
# ---------------------------------------------------------------------------


def _drain_spill(out: List[str], col: int, spill: Dict[int, Tuple[str, int]]) -> int:
    """把上一行 rowspan 延续下来的单元格补进当前行。"""
    while col in spill:
        text, remaining = spill[col]
        out.append(text)
        if remaining <= 1:
            del spill[col]
        else:
            spill[col] = (text, remaining - 1)
        col += 1
    return col


def _expand_rows(rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """把带 colspan / rowspan 的表格展开成等宽网格。

    不展开而直接按 DOM 顺序取列，会在任何合并单元格出现时整体错位，
    因此这一步是正确解析的前提。
    """
    expanded: List[Dict[str, Any]] = []
    spill: Dict[int, Tuple[str, int]] = {}

    for row in rows:
        cells = row.get("cells", [])
        attrs = dict(row.get("attrs") or {})
        is_trade = bool(set(attrs.get("class", "").split()) & _TRADE_ROW_DIRECTIONS.keys())
        if not cells and not spill and not is_trade:
            continue
        out: List[str] = []
        header_flags: List[bool] = []
        col = 0
        for cell in cells:
            col = _drain_spill(out, col, spill)
            header_flags.extend([True] * (len(out) - len(header_flags)))
            text = cell.get("text", "")
            span = max(1, int(cell.get("colspan", 1) or 1))
            rowspan = max(1, int(cell.get("rowspan", 1) or 1))
            for offset in range(span):
                out.append(text)
                header_flags.append(bool(cell.get("header")))
                if rowspan > 1:
                    spill[col + offset] = (text, rowspan - 1)
            col += span
        col = _drain_spill(out, col, spill)
        while len(header_flags) < len(out):
            header_flags.append(False)
        if not any(_norm(value) for value in out) and not is_trade:
            continue
        # Preserve an explicitly marked but empty trade for validation. It is
        # incomplete business data, unlike an ordinary blank separator.
        expanded.append({"cells": out, "headerFlags": header_flags, "attrs": attrs})

    return expanded


def _header_roles(
    rows: List[Dict[str, Any]],
) -> Tuple[Dict[int, Dict[str, int]], Dict[str, int], int]:
    """定位表头行。

    返回 ``(每行各自的列映射, 全表最佳列映射, 最佳行号)``。

    判定条件有三条，缺一不可：

    1. 至少命中两个列角色（单个命中多半是数据行里的玩法或方向列）；
    2. 已识别角色占非空单元格的比例不低于 ``_HEADER_ROLE_RATIO``；
    3. 行内不含日期/时间字样。

    第 2、3 条是必须的。数据行里的玩法列（如 ``WIN / PLC``）与方向列（如 ``赌``）
    同样能命中同义词，只按第 1 条判断就会把数据行当成表头，随后被
    ``parse_history_html`` 跳过——整行注单会安静消失。这是本模块最危险的
    失败模式：页面看起来解析成功，金额却少了。
    """
    per_row: Dict[int, Dict[str, int]] = {}
    best: Dict[str, int] = {}
    best_index = -1

    for index, row in enumerate(rows):
        mapping: Dict[str, int] = {}
        for column, text in enumerate(row["cells"]):
            role = _role_for_header(text)
            if role and role not in mapping:
                mapping[role] = column
        if len(mapping) < 2:
            continue

        filled = [text for text in row["cells"] if _norm(text)]
        if not filled:
            continue
        if len(mapping) < len(filled) * _HEADER_ROLE_RATIO:
            continue
        if _DATEISH_RE.search(" ".join(filled)):
            continue

        per_row[index] = mapping
        if len(mapping) > len(best):
            best = mapping
            best_index = index

    return per_row, best, best_index


# ---------------------------------------------------------------------------
# 行解析
# ---------------------------------------------------------------------------


def _cell_at(cells: List[str], index: Optional[int]) -> str:
    if index is None or index < 0 or index >= len(cells):
        return ""
    return _norm(cells[index])


def _scan_cells_for_play(cells: List[str]) -> Optional[str]:
    for value in cells:
        play = classify_play(value)
        if play:
            return play
    return None


def _scan_cells_for_direction(cells: List[str]) -> Optional[str]:
    for value in cells:
        direction = _classify_direction_strict(value)
        if direction:
            return direction
    return None


def _build_row(
    cells: List[str],
    mapping: Dict[str, int],
    section: str,
    table_id: str,
    row_index: int,
    venue: str = "",
) -> Dict[str, Any]:
    """按列映射把一行单元格整理成结构化记录。"""
    play_raw = _cell_at(cells, mapping.get("play"))
    play = classify_play(play_raw)

    direction_raw = _cell_at(cells, mapping.get("direction"))
    direction = classify_direction(direction_raw) if direction_raw else None

    if play is None:
        play = _scan_cells_for_play(cells)
        if play and not play_raw:
            play_raw = next(
                (value for value in cells if classify_play(value) == play), ""
            )

    if direction is None:
        scanned = _scan_cells_for_direction(cells)
        if scanned:
            direction = scanned
            if not direction_raw:
                direction_raw = next(
                    (value for value in cells if _classify_direction_strict(value) == scanned),
                    "",
                )

    def money(role: str) -> Optional[str]:
        amount, _ = parse_money(_cell_at(cells, mapping.get(role)))
        return amount

    # 无论列映射是否可用，都按出现顺序记录本行所有可解析的金额。
    # 真实页面的汇总行所在表格常常没有表头（本项目已确认的一张真实页面里，
    # 汇总行正是独立表格且无表头），此时列语义无法确认，但金额本身是事实，
    # 丢掉就再也拿不回来了——尤其是结算后记录会被清空。因此这里保留金额，
    # 只在 warnings 里标明列语义未确认，而不是丢弃或按位置硬猜。
    money_cells: List[str] = []
    currency_cells: List[Optional[str]] = []
    for value in cells:
        if not _looks_like_amount(value):
            continue
        amount, currency = parse_money(value)
        if amount is not None:
            money_cells.append(amount)
            currency_cells.append(currency)

    # 本行里既没被列映射取走、也解析不出金额的文字。
    # 用途是真实页面校正：词典外的玩法名或方向值会出现在这里，
    # 原样上报总比当作空白丢掉好。
    used_columns = set(mapping.values())
    unmapped: List[str] = []
    for column, value in enumerate(cells):
        if column in used_columns:
            continue
        text = _norm(value)
        if not text:
            continue
        if _looks_like_amount(text) and parse_money(text)[0] is not None:
            continue
        if len(unmapped) < _MAX_UNMAPPED_TOKENS:
            unmapped.append(text)

    return {
        "section": section,
        "play": play,
        "playRaw": play_raw,
        "direction": direction,
        "directionRaw": direction_raw,
        "ref": _cell_at(cells, mapping.get("ref")),
        "date": _cell_at(cells, mapping.get("date")),
        "time": _cell_at(cells, mapping.get("time")),
        "race": _cell_at(cells, mapping.get("race")),
        "venue": _cell_at(cells, mapping.get("venue")) or venue,
        "location": _cell_at(cells, mapping.get("location")) or _cell_at(cells, mapping.get("venue")) or venue,
        "horse": _cell_at(cells, mapping.get("horse")),
        "combination": _cell_at(cells, mapping.get("combination")),
        "stake": money("stake"),
        "odds": _cell_at(cells, mapping.get("odds")),
        "winLoss": money("winLoss"),
        "payout": money("payout"),
        "status": _cell_at(cells, mapping.get("status")),
        "moneyCells": money_cells,
        "moneyCurrencies": currency_cells,
        "unmapped": unmapped,
        "tableId": table_id,
        "rowIndex": row_index,
        "cells": list(cells),
    }


def _has_money(row: Dict[str, Any]) -> bool:
    """本行是否含金额。

    优先看列映射命中的金额；映射不可用时退回 ``moneyCells``，
    否则无表头的汇总行会既进不了 summaryRows，也拿不到金额。
    """
    if any(row.get(key) for key in ("stake", "winLoss", "payout")):
        return True
    return len(row.get("moneyCells") or []) > 0


def _filled_count(cells: List[str]) -> int:
    return sum(1 for value in cells if _norm(value))


def _live_detail_metadata(table_id: str) -> Optional[Dict[str, str]]:
    """从真实 history.jsp 明细表 ID 提取市场、赔率区域和场次。"""
    match = _LIVE_DETAIL_ID_RE.fullmatch(_norm(table_id).replace("tbl_sum_", "tbl_detail_", 1))
    if not match:
        return None
    try:
        race = str(int(match.group("race")))
    except (TypeError, ValueError):
        return None
    region = match.group("region").upper()
    is_q = bool(match.group("q") or match.group("fc"))
    return {
        "market": "Q" if is_q else "WP",
        "oddsRegion": "HK" if region == "H" else "SG",
        "raceType": f"{int(match.group('code'))}{region}" if match.group("code") else "",
        "race": race,
        "view": (match.group("view") or "").lower(),
    }


def _summary_views_by_section(events, default_section=None, *, structural_only=False):
    """Deduplicate views only within their own settled/unsettled section."""
    result = {}
    section, structural, pending = default_section, False, []
    for event in events:
        if event.get("kind") == "section":
            section, structural = event["section"], True
        elif event.get("kind") == "text":
            pending.append(event.get("text", ""))
        elif event.get("kind") == "table":
            if not structural_only or not structural:
                section = _section_from_text(" ".join(pending)[-4000:]) or section
            pending = []
            attrs = event["attrs"]
            table_section = _section_from_attrs(attrs) or section or SECTION_UNKNOWN
            table_id = attrs.get("id", "")
            if "tbl_sum_" in table_id and _live_detail_metadata(table_id):
                result.setdefault(table_section, set()).add(table_id)
    return result


def _is_live_detail_header(cells: List[str]) -> bool:
    """识别真实场次明细表的表头，避免把“独赢 $”误判成 W 玩法。"""
    values = [_norm(value) for value in cells]
    while values and not values[0]:
        values = values[1:]
    first = values[0].lower() if values else ""
    joined = " ".join(values).lower()
    if first in {"subtotal", "马", "馬", "horse"}:
        return any(token in joined for token in ("独赢", "獨贏", "票数", "票數", "win", "place"))
    return False


def _money_sum(*values: Optional[str]) -> Optional[str]:
    """把若干已经规范化的金额相加；没有任何金额时返回 None。"""
    numbers = []
    for value in values:
        if value is None or value == "":
            continue
        try:
            numbers.append(Decimal(str(value)))
        except (InvalidOperation, ValueError):
            continue
    if not numbers:
        return None
    total = sum(numbers, Decimal("0")).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    return format(total, "f")


def _build_live_detail_row(
    cells: List[str],
    section: str,
    table_id: str,
    row_index: int,
    venue: str = "跑马地",
    race_date: str = "",
    summary_has_subtotal: bool = True,
    summary_play_first: bool = False,
    row_classes: str = "",
) -> Optional[Dict[str, Any]]:
    """解析真实 history.jsp 的场次明细行。

    该页面没有逐笔稳定订单号，因此这里明确使用 ``sourceKey`` 作为
    “来源行标识”，并保留全部原始单元格。它适合做三秒快照比较，不能被
    误称为网站原始注单号。
    """
    metadata = _live_detail_metadata(table_id)
    if metadata is None:
        return None

    summary = "tbl_sum_" in table_id
    normalized = [_norm(value) for value in cells]
    if summary_play_first and len(normalized) >= 3:
        normalized = [normalized[1], normalized[2], normalized[0], *normalized[3:]]
    if summary and metadata["market"] == "WP" and summary_has_subtotal:
        # The first W/P summary column is the website's net subtotal widget,
        # including rowspans. Gross stakes start at the following horse column.
        normalized = normalized[1:]
    while normalized and not normalized[0]:
        normalized = normalized[1:]
    if not normalized:
        return None

    first = normalized[0]
    if first in ("总数", "Subtotal") or first.startswith(("W:", "P:", "+", "stuff(", "&nbsp;")):
        return None

    direction_index = next(
        (index for index in range(len(normalized) - 1, -1, -1)
         if _classify_direction_strict(normalized[index])),
        None,
    )
    if direction_index is None:
        return None
    direction_raw = normalized[direction_index]
    direction = _classify_direction_strict(direction_raw)
    if direction is None:
        return None
    classes = set(row_classes.split())
    trade_classes = classes & _TRADE_ROW_DIRECTIONS.keys()
    if len(trade_classes) > 1 or trade_classes and _TRADE_ROW_DIRECTIONS[next(iter(trade_classes))] != direction:
        return None
    has_live_class = bool(classes & {"row_livebet", "row_liveeat"})
    has_normal_class = bool(classes & {"row_bet", "row_eat"})
    has_live_prefix = bool(re.fullmatch(r"L\s+(?:赌|賭|吃|BET|EAT)", direction_raw, re.I))
    # Unsettled history.jsp marks in-running rows via CSS class row_livebet/row_liveeat
    # (direction text is "赌"/"吃"), whereas settled pages use "L 赌"/"L 吃".
    if has_normal_class and has_live_prefix:
        return None
    in_running = has_live_prefix or has_live_class
    if metadata["view"] == "live" and not in_running or metadata["view"] == "normal" and in_running:
        return None
    if in_running and metadata["market"] != "WP":
        return None

    body = normalized[:direction_index]
    if summary:
        # The entire selection must be meaningful; extracting digits from an
        # error label or an incomplete combination could select another horse.
        selection = first
        if metadata["market"] == "Q":
            if selection.startswith("(") and selection.endswith(")"):
                selection = selection[1:-1].strip()
            horse_match = re.fullmatch(r"(\d+)\s*[-&/]\s*(\d+)", selection)
        else:
            horse_match = re.fullmatch(r"(\d+)(?:号马?|號馬?)?", selection)
        if horse_match is None:
            return None
        horses = [int(value) for value in horse_match.groups()]
        if len(set(horses)) != len(horses) or any(not 0 < horse <= 9007199254740991 for horse in horses):
            return None
    is_sg = metadata["oddsRegion"] == "SG"
    
    # 动态赛场判定：优先行自身内容，再结合表格上下文（兼顾繁体跑馬地，且 HV/ST 必须词边界防误匹配 STATUS/AUSTRALIA）
    row_text = " ".join(normalized)
    actual_venue = venue
    if not is_overseas(metadata['raceType']) and (any(w in row_text for w in ("跑马地", "跑馬地", "快活谷", "Happy Valley")) or re.search(r"\bHV\b", row_text)):
        actual_venue = "跑马地"
    elif not is_overseas(metadata['raceType']) and (any(w in row_text for w in ("沙田", "Sha Tin")) or re.search(r"\bST\b", row_text)):
        actual_venue = "沙田"

    record: Dict[str, Any] = {
        "section": section,
        "play": None,
        "playRaw": "",
        "direction": direction,
        "directionRaw": direction_raw,
        "ref": "",
        "date": race_date,
        "time": "",
        "race": metadata["race"],
        "venue": actual_venue,
        "location": actual_venue,
        "horse": "",
        "combination": "",
        "stake": None,
        "winAmount": None,
        "placeAmount": None,
        "ticketAmount": None,
        "odds": "",
        "limit": "",
        "tax": None,
        "total": None,
        "winLoss": None,
        "payout": None,
        "status": "已结算" if section == SECTION_SETTLED else "未结算",
        "market": metadata["market"],
        "oddsRegion": metadata["oddsRegion"],
        "raceType": metadata["raceType"],
        "tableId": table_id,
        "rowIndex": row_index,
        "cells": list(cells),
    }

    if metadata["market"] == "Q":
        # 马组合、票数、Q/QP、折扣、限额、税、总数、方向。
        if len(body) < 6:
            return None
        play_raw = body[2]
        play = classify_play(play_raw)
        if play not in (PLAY_Q, PLAY_PQ):
            return None
        ticket_amount = parse_money(body[1], strict=summary)[0]
        if summary and (ticket_amount is None or direction == DIRECTION_BET and Decimal(ticket_amount) < 0):
            return None
        record.update({
            "play": play,
            "playRaw": play_raw,
            "combination": body[0],
            "ticketAmount": ticket_amount,
            "stake": ticket_amount,
            "odds": body[3],
            "limit": "" if summary else body[4],
            "tax": parse_money(body[4 if summary else 5])[0],
            "total": parse_money(body[5 if summary else 6])[0] if len(body) > (5 if summary else 6) else None,
        })
    else:
        # 马号、独赢、位置、折扣、限额、税、总数、方向。
        if len(body) < (6 if summary else 7):
            return None
        win_amount = parse_money(body[1], strict=summary)[0]
        place_amount = parse_money(body[2], strict=summary)[0]
        if summary and (win_amount is None or place_amount is None):
            return None
        try:
            w_val = Decimal(win_amount or "0")
        except Exception:
            w_val = Decimal("0")
        try:
            p_val = Decimal(place_amount or "0")
        except Exception:
            p_val = Decimal("0")

        if summary:
            if direction == DIRECTION_BET and (w_val < 0 or p_val < 0):
                return None
            # EAT may display negative gross stakes. Their magnitudes decide
            # which legs exist; the explicit direction still decides the side.
            w_val, p_val = abs(w_val), abs(p_val)

        if w_val > 0 and p_val > 0:
            play = PLAY_WP
            play_raw = "独赢/位置"
            # 选项 1：按 WP 票数面值计算（如 10,000）
            stake = win_amount
        elif w_val > 0:
            play = PLAY_W
            play_raw = "独赢"
            stake = win_amount
        elif p_val > 0:
            play = PLAY_P
            play_raw = "位置"
            stake = place_amount
        else:
            return None

        record.update({
            "play": play,
            "playRaw": play_raw,
            "horse": body[0],
            "winAmount": win_amount,
            "placeAmount": place_amount,
            "stake": stake,
            "odds": body[3],
            "limit": "" if summary else body[4],
            "tax": parse_money(body[4 if summary else 5])[0],
            "total": parse_money(body[5 if summary else 6])[0],
        })

    if in_running:
        record["play"] += "走地"
        record["playRaw"] += "走地"
    if section == SECTION_SETTLED and metadata["view"]:
        record["winLoss"] = record["total"]
        record["total"] = None
    source_parts = [
        table_id,
        str(row_index),
        record.get("horse") or record.get("combination") or "",
        record.get("play") or "",
        record.get("direction") or "",
        record.get("winAmount") or "",
        record.get("placeAmount") or "",
        record.get("ticketAmount") or "",
        record.get("odds") or "",
        record.get("limit") or "",
    ]
    record["sourceKey"] = "history:" + ":".join(source_parts)
    record["moneyCells"] = [
        value for value in (
            record.get("winAmount"), record.get("placeAmount"),
            record.get("ticketAmount"), record.get("tax"), record.get("total"),
        ) if value is not None
    ]
    record["moneyCurrencies"] = [None] * len(record["moneyCells"])
    record["unmapped"] = []
    return record


# ---------------------------------------------------------------------------
# 主入口
# ---------------------------------------------------------------------------


def parse_history_html(
    html: str,
    *,
    member_code: str = "",
    member_name: str = "",
    default_section: Optional[str] = None,
    max_detail_rows: int = _MAX_DETAIL_ROWS,
) -> Dict[str, Any]:
    """解析目标会员交易记录页面的 HTML。

    ``default_section`` 用于页面没有任何“已结算 / 未结算”标记时的兜底归属。
    默认 ``None`` 表示归入 ``unknown``——本项目禁止在缺乏证据时猜测区域。
    真实页面核对完成后，调用方可以显式传入 ``"settled"`` 或 ``"unsettled"``。

    返回值结构::

        {
          "memberCode": str, "memberName": str,
          "tablesScanned": int,
          "sections": {"settled": int, "unsettled": int, "unknown": int},
          "detailRows": [...],  # 带玩法/方向的明细行
          "summaryRows": [...], # 只有地点与金额的汇总行
          "unrecognized": [...],# 有内容但未能归类，供真实页面校正
          "warnings": [str],
          "truncated": bool,
        }
    """
    if default_section is not None and default_section not in _SECTION_VALUES:
        raise ValueError("default_section must be 'settled', 'unsettled', or None")

    html_text = html or ""
    scanner = _DocumentScanner()
    scanner.feed(html_text)
    scanner.close()
    live_summary_ids = {event["attrs"].get("id", "") for event in scanner.events
                        if event.get("kind") == "table" and "tbl_sum_" in event["attrs"].get("id", "")
                        and _live_detail_metadata(event["attrs"].get("id", "")) is not None}
    summary_views = _summary_views_by_section(scanner.events, default_section)

    detail_rows: List[Dict[str, Any]] = []
    summary_rows: List[Dict[str, Any]] = []
    unrecognized: List[Dict[str, Any]] = []
    warnings: List[str] = []
    section_counts: Dict[str, int] = {
        SECTION_SETTLED: 0,
        SECTION_UNSETTLED: 0,
        SECTION_UNKNOWN: 0,
    }

    tables_scanned = 0
    truncated = False
    saw_section_marker = False

    current_section: Optional[str] = default_section
    current_venue: str = "跑马地"
    current_race_date = ""
    current_market = ''
    current_overseas_venue = ''
    if html and any(w in html for w in ("跑马地", "快活谷", "Happy Valley", "HV")):
        current_venue = "跑马地"
    pending_text: List[str] = []
    inherited_map: Dict[str, int] = {}
    inherited_from = ""
    seen_summary_tables = set()

    for event in scanner.events:
        if event.get("kind") == "text":
            pending_text.append(event.get("text", ""))
            continue
        if event.get("kind") == "section":
            current_section = event.get("section")
            current_race_date = ""
            saw_section_marker = True
            continue

        # 表格：先用它之前累积的文字判断所属区域。
        header_parts = pending_text
        window = " ".join(header_parts)[-4000:]
        pending_text = []
        # A live race date is printed outside the table. Carry it from the
        # enclosing header into its sum/detail pair, never from the clock.
        dated_window = re.sub(r"(\d{4})年\s*(\d{1,2})月\s*(\d{1,2})日",
                              lambda m: f"{m[1]}-{int(m[2]):02d}-{int(m[3]):02d}", normalize_history_date_text(window))
        date_texts = re.findall(r"\b\d{4}-\d{1,2}-\d{1,2}\b|\b\d{1,2}-\d{1,2}-\d{4}\b", dated_window)
        if date_texts:
            dates = set()
            try:
                for value in date_texts:
                    parts = value.split("-")
                    year, month, day = parts if len(parts[0]) == 4 else parts[::-1]
                    dates.add(date(int(year), int(month), int(day)).isoformat())
                if len(dates) != 1:
                    raise ValueError("ambiguous_live_date")
                current_race_date = next(iter(dates))
            except ValueError:
                current_race_date = ""
                warnings.append("live_race_date_unavailable")
        elif re.search(r"沙田|跑马地|跑馬地|快活谷|Sha\s+Tin|Happy\s+Valley|[场場]\s*\d", window, re.I):
            # A new explicit race/venue header without a date cannot borrow
            # the previous market's day. The final scan guard rejects it.
            current_race_date = ""
        if any(w in window for w in ("跑马地", "跑馬地", "快活谷", "Happy Valley")) or re.search(r"\bHV\b", window):
            current_venue = "跑马地"
        elif any(w in window for w in ("沙田", "Sha Tin")) or re.search(r"\bST\b", window):
            current_venue = "沙田"
        marker = _section_from_text(window)
        if marker:
            current_section = marker
            saw_section_marker = True

        attrs = event.get("attrs") or {}
        attr_section = _section_from_attrs(attrs)
        table_section = attr_section or current_section or SECTION_UNKNOWN
        table_id = str(attrs.get("id", "") or attrs.get("name", "") or "")
        if re.fullmatch(r"summary_table_(?:total|normal|live)", table_id):
            pending_text = header_parts
            continue  # Per-race account overview, not additional trade stakes.
        metadata = _live_detail_metadata(table_id)
        # The saved page contains three views of the same stakes. The total
        # view retains each row's L marker, so read it once when present.
        if metadata and metadata["view"] in ("normal", "live") \
                and re.sub(r"_(?:normal|live)$", "_total", table_id) in summary_views.get(table_section, set()):
            pending_text = header_parts
            continue
        if metadata:
            market = metadata['raceType']
            if current_market and market != current_market and not date_texts:
                current_race_date = ''
            if is_overseas(market):
                if date_texts:
                    current_overseas_venue = overseas_header_venue([normalize_history_date_text(p) for p in header_parts], market)
                elif market != current_market:
                    current_overseas_venue = ''
                    current_race_date = ''
                if not current_overseas_venue:
                    warnings.append('live_overseas_venue_unavailable')
            current_market = market
        # Website sums contain gross horse/play/side amounts. Read them once,
        # without adding the small detail rows a second time.
        if "tbl_detail_" in table_id and table_id.replace("tbl_detail_", "tbl_sum_", 1) in live_summary_ids:
            continue
        if re.search(r"^(?:q_|fc_)?tbl_sum_", table_id, re.IGNORECASE) and _live_detail_metadata(table_id) is None:
            warnings.append("live_summary_table_unavailable")
            continue

        rows = _expand_rows(event.get("rows", []))
        if not rows:
            if metadata and "tbl_sum_" in table_id:
                warnings.append("live_summary_table_unavailable")
            continue

        tables_scanned += 1
        if metadata is None and _account_overview_table(rows):
            continue
        header_rows, best_map, _ = _header_roles(rows)
        is_live_detail = _live_detail_metadata(table_id) is not None
        summary_has_subtotal = True
        summary_play_first = False
        if is_live_detail and "tbl_detail_" in table_id and table_section == SECTION_UNSETTLED:
            # Keep the legacy offline export readable, but reject a live scan
            # without its website summary. It cannot drive follow calculation.
            warnings.append("live_summary_missing")
        if is_live_detail and "tbl_sum_" in table_id:
            actual_header = [normalize_history_header(cell) for cell in rows[0]["cells"]]
            pair = _live_detail_metadata(table_id)["market"] == "Q"
            required_header = ["马", "票数$", "类式", "平均%", "税", "总数", ""] if pair else [
                "Subtotal", "马", "独赢$", "位置$", "平均%", "税", "总数", ""]
            if metadata["view"] and pair and table_section == SECTION_SETTLED \
                    and actual_header == ["马", "票数$", "类式", "平均%", "税", "赢输", "展开"]:
                required_header = actual_header
            elif metadata["view"] and pair and table_section == SECTION_SETTLED \
                    and actual_header == ["类式", "马", "票数$", "平均%", "税", "赢输", "展开"]:
                required_header = actual_header
                summary_play_first = True
            if metadata["view"] and actual_header == ["马", "独赢$", "位置$", "平均%", "税", "赢输", "展开"] \
                    and not pair and table_section == SECTION_SETTLED:
                required_header = actual_header
                summary_has_subtotal = False
            elif metadata["view"] and not pair and actual_header == required_header[1:]:
                required_header = required_header[1:]
                summary_has_subtotal = False
            if not pair and actual_header == required_header[1:]:
                required_header = required_header[1:]
                summary_has_subtotal = False
            if actual_header != required_header:
                warnings.append("live_summary_header_unavailable")
                continue
            summary_identity = (table_section, current_race_date,
                                current_overseas_venue if is_overseas(metadata['raceType']) else current_venue,
                                metadata['raceType'], metadata['race'], table_id.split('tbl_sum_', 1)[0], metadata['view'])
            if summary_identity in seen_summary_tables:
                warnings.append("live_summary_duplicate")
                continue
            seen_summary_tables.add(summary_identity)

        if best_map:
            # 记录最近一次成功识别的列映射，供后续无表头表格继承。
            # 真实页面常把汇总行与明细行拆进不同表格，其中一张可能没有表头，
            # 不继承就会把整张表的数据丢成空值。
            inherited_map = best_map
            inherited_from = table_id or f"table#{tables_scanned}"
            effective_map = best_map
        elif inherited_map:
            effective_map = inherited_map
            if not is_live_detail:
                warnings.append(
                    "table_header_inherited id=%s rows=%d from=%s"
                    % (table_id or "<none>", len(rows), inherited_from)
                )
        else:
            effective_map = {}
            if not is_live_detail:
                warnings.append(
                    f"table_without_recognizable_header id={table_id or '<none>'} rows={len(rows)}"
                )

        row_section = table_section
        seen_summary_rows = set()
        for index, row in enumerate(rows):
            cells = list(row["cells"])
            filled = _filled_count(cells)
            if filled == 0:
                if set(row["attrs"].get("class", "").split()) & _TRADE_ROW_DIRECTIONS.keys():
                    warnings.append("live_summary_row_unavailable")
                continue

            # 表头行本身不产出数据。
            if index in header_rows:
                continue

            # 区域标题可能出现在表格内部的独立行里。
            # 标题行常写成一个大 colspan 单元格（如 <td colspan="8">已结算</td>），
            # 展开 colspan 后会变成 8 个相同文字，filled 计数因此不是 1。
            # 所以除了 filled<=2，还要看「去重后的取值只有一个」这一情况。
            # 这里刻意只认去重后恰好一个取值，而不是「两个以内」：
            # 数据行的状态列也会写 "Settled"，若放成两个以内，
            # ['Settled', '$100.00'] 这种行会被当成标题整行跳过。
            distinct: List[str] = []
            for value in cells:
                text = _norm(value)
                if text and text not in distinct:
                    distinct.append(text)

            if filled <= 2 or len(distinct) == 1:
                inline_marker = _section_from_text(" ".join(distinct))
                if inline_marker:
                    row_section = inline_marker
                    saw_section_marker = True
                    continue

            if is_live_detail and _is_live_detail_header(cells):
                continue

            row_classes = row["attrs"].get("class", "")
            live_record = _build_live_detail_row(
                cells,
                row_section,
                table_id,
                index,
                venue=current_overseas_venue if metadata and is_overseas(metadata['raceType']) else current_venue,
                race_date=current_race_date,
                summary_has_subtotal=summary_has_subtotal,
                summary_play_first=summary_play_first,
                row_classes=row_classes,
            )
            if live_record is not None:
                if "tbl_sum_" in table_id:
                    # These are already gross summaries, not individual fills.
                    # A second horse/play/side row cannot be added or selected
                    # arbitrarily, even if it reports a different amount.
                    horses = tuple(sorted(int(value) for value in re.findall(
                        r"\d+", live_record['horse'] or live_record['combination'])))
                    row_play = live_record['play'] if metadata['market'] == 'Q' else (
                        'WP走地' if live_record['play'].endswith('走地') else 'WP')
                    row_identity = (horses, row_play, live_record['direction'])
                    if row_identity in seen_summary_rows:
                        warnings.append("live_summary_duplicate")
                        continue
                    seen_summary_rows.add(row_identity)
                live_record["kind"] = "detail"
                live_record["readMode"] = "website-summary" if "tbl_sum_" in table_id else "website-detail"
                if len(detail_rows) >= max_detail_rows:
                    truncated = True
                    continue
                detail_rows.append(live_record)
                section_counts[row_section] = section_counts.get(row_section, 0) + 1
                continue

            if is_live_detail and "tbl_sum_" in table_id:
                # Net and subtotal rows contain no same-side stake; unknown
                # trade rows must not fall through to a guessed column map.
                horse_column = 1 if summary_play_first or metadata["market"] == "WP" and summary_has_subtotal else 0
                horse_text = _norm(cells[horse_column]) if len(cells) > horse_column else ""
                horse_pattern = r"[1-9]\d*" if metadata["market"] == "WP" else r"\(?\s*[1-9]\d*\s*(?:&|-)\s*[1-9]\d*\s*\)?"
                if re.fullmatch(horse_pattern, horse_text) \
                        or set(row_classes.split()) & _TRADE_ROW_DIRECTIONS.keys() \
                        or any(_classify_direction_strict(value) for value in cells):
                    warnings.append("live_summary_row_unavailable")
                continue

            record = _build_row(cells, effective_map, row_section, table_id, index, venue=current_venue)

            if record["play"]:
                record["kind"] = "detail"
                if len(detail_rows) >= max_detail_rows:
                    truncated = True
                    continue
                detail_rows.append(record)
                section_counts[row_section] = section_counts.get(row_section, 0) + 1
                if not record["direction"]:
                    warnings.append(
                        "detail_row_without_direction play=%s rowIndex=%d"
                        % (record["play"], index)
                    )
                continue

            # 页面把某一列标成了玩法列，值却不在词典里。
            # 这类行必须原样上报，供真实页面校正时补词；混进 summaryRows 会让
            # 汇总金额被注单金额污染，直接丢掉又会让用户完全看不到漏了什么。
            if "play" in effective_map and record["playRaw"]:
                record["kind"] = "unclassified"
                record["reason"] = "unknown_play_value"
                if len(unrecognized) < _MAX_UNRECOGNIZED_SAMPLES:
                    unrecognized.append(record)
                warnings.append(
                    "unknown_play_value raw=%s rowIndex=%d" % (record["playRaw"], index)
                )
                continue

            if _has_money(record) and filled >= 2:
                record["kind"] = "summary"
                summary_rows.append(record)
                continue

            if filled >= 3 and len(unrecognized) < _MAX_UNRECOGNIZED_SAMPLES:
                record["kind"] = "unclassified"
                record["reason"] = "no_play_and_no_money"
                unrecognized.append(record)

    if tables_scanned == 0:
        warnings.append("no_table_found_in_page")
    if not saw_section_marker:
        warnings.append("no_settled_or_unsettled_marker_found")

    return {
        "memberCode": member_code,
        "memberName": member_name,
        "tablesScanned": tables_scanned,
        "sections": section_counts,
        "detailRows": detail_rows,
        "summaryRows": summary_rows,
        "unrecognized": unrecognized,
        "warnings": warnings,
        "truncated": truncated,
    }


def settled_rows(parsed: Dict[str, Any]) -> List[Dict[str, Any]]:
    """取出已结算区域的明细行。"""
    return [
        row for row in parsed.get("detailRows", [])
        if row.get("section") == SECTION_SETTLED
    ]


def unsettled_rows(parsed: Dict[str, Any]) -> List[Dict[str, Any]]:
    """取出赛事日需要持续追踪的未结算明细行。"""
    return [
        row for row in parsed.get("detailRows", [])
        if row.get("section") == SECTION_UNSETTLED
    ]


__all__ = [
    "DIRECTIONS",
    "DIRECTION_BET",
    "DIRECTION_EAT",
    "PLAY_P",
    "PLAY_PQ",
    "PLAY_Q",
    "PLAY_TYPES",
    "PLAY_W",
    "PLAY_WP",
    "SECTION_SETTLED",
    "SECTION_UNKNOWN",
    "SECTION_UNSETTLED",
    "classify_direction",
    "classify_play",
    "parse_history_html",
    "parse_money",
    "settled_rows",
    "unsettled_rows",
]
