from __future__ import annotations

import shutil
import unicodedata
from dataclasses import dataclass
from datetime import datetime
from difflib import SequenceMatcher
from io import BytesIO
from pathlib import Path
from typing import Any, Iterable, Mapping, Optional, Sequence
from urllib.parse import urlsplit

from PIL import Image
from playwright.sync_api import BrowserContext, Frame

from .player_markdown import (
    _EXCLUDED_PATHS,
    _clean_rows,
    _clean_text,
    _escape_markdown,
    _exact_path,
    _find_player_page,
    _safe_url,
)


class PlayerVisibleOcrError(RuntimeError):
    """Raised when OCR-backed visible-page cleaning cannot be completed."""


@dataclass(frozen=True)
class OcrLine:
    text: str
    confidence: float


@dataclass(frozen=True)
class VisibleOcrReport:
    output_path: Path
    backup_path: Path
    original_lines: int
    cleaned_lines: int
    frames: int
    ocr_lines: int
    ocr_confirmed_dom_items: int
    visible_dom_items: int
    visible_tables: int
    visible_form_fields: int
    ocr_supplement_lines: int
    scrolled_frames: int
    scroll_captures: int


@dataclass(frozen=True)
class VisiblePlayerMarkdown:
    """In-memory visible-page result for callers that must not create a file."""

    markdown: str
    frames: int
    ocr_lines: int
    visible_tables: int
    visible_form_fields: int
    scrolled_frames: int
    scroll_captures: int


_VISIBLE_STRUCTURE_SCRIPT = r"""
() => {
    const normalize = (value) => String(value || '')
        .replace(/\u00a0/g, ' ')
        .replace(/[ \t\r\f\v]+/g, ' ')
        .replace(/\n\s*\n+/g, '\n')
        .trim();
    const isVisible = (element) => {
        if (!element || !element.isConnected) return false;
        const style = window.getComputedStyle(element);
        if (style.display === 'none' || style.visibility === 'hidden' ||
            style.opacity === '0') return false;
        return Array.from(element.getClientRects()).some(
            (rect) => rect.width > 0 && rect.height > 0
        );
    };
    const textOnly = (element) => {
        const clone = element.cloneNode(true);
        clone.querySelectorAll(
            'script,style,noscript,template,input,textarea,select,option,button,' +
            '[hidden],[aria-hidden="true"]'
        ).forEach((node) => node.remove());
        return normalize(clone.textContent);
    };
    const headings = Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6'))
        .filter(isVisible)
        .map((element) => textOnly(element))
        .filter(Boolean);
    const paragraphs = Array.from(document.querySelectorAll('p'))
        .filter(isVisible)
        .filter((element) => !element.closest('table,ul,ol'))
        .map(textOnly)
        .filter(Boolean);
    const lists = Array.from(document.querySelectorAll('ul,ol'))
        .filter(isVisible)
        .filter((element) => !element.parentElement?.closest('ul,ol'))
        .map((element) => ({
            ordered: element.tagName === 'OL',
            items: Array.from(element.children)
                .filter((child) => child.tagName === 'LI' && isVisible(child))
                .map(textOnly)
                .filter(Boolean),
        }))
        .filter((item) => item.items.length);
    const tables = Array.from(document.querySelectorAll('table'))
        .filter(isVisible)
        .map((table) => {
            const directRows = Array.from(table.rows).filter(
                (row) => row.closest('table') === table && isVisible(row)
            );
            return {
                caption: table.caption && isVisible(table.caption)
                    ? textOnly(table.caption)
                    : '',
                hasHeader: Boolean(
                    directRows[0] && Array.from(directRows[0].cells)
                        .some((cell) => cell.tagName === 'TH')
                ),
                rows: directRows.map((row) =>
                    Array.from(row.cells).map((cell) =>
                        isVisible(cell) ? textOnly(cell) : ''
                    )
                ).filter((row) => row.some(Boolean)),
            };
        })
        .filter((table) => table.rows.length);
    const links = Array.from(document.querySelectorAll('a[href]'))
        .filter(isVisible)
        .map(textOnly)
        .filter(Boolean);
    const controls = Array.from(document.querySelectorAll('input,textarea,select'))
        .filter((element) => isVisible(element))
        .filter((element) => !(element.tagName === 'INPUT' &&
            String(element.type || '').toLowerCase() === 'hidden'))
        .map((element) => {
            const id = element.id || '';
            const explicitLabel = id
                ? document.querySelector(`label[for="${CSS.escape(id)}"]`)
                : null;
            const labelElement = explicitLabel || element.closest('label');
            const tag = element.tagName.toLowerCase();
            const type = tag === 'input'
                ? String(element.type || 'text').toLowerCase()
                : tag;
            let displayedValue = '';
            if (tag === 'select') {
                displayedValue = Array.from(element.selectedOptions)
                    .map((option) => normalize(option.textContent))
                    .filter(Boolean)
                    .join('; ');
            } else if (type === 'checkbox' || type === 'radio') {
                displayedValue = '';
            } else {
                displayedValue = element.value == null ? '' : String(element.value);
            }
            return {
                label: labelElement ? textOnly(labelElement) : '',
                type,
                displayedValue: normalize(displayedValue),
                checked: type === 'checkbox' || type === 'radio'
                    ? Boolean(element.checked)
                    : null,
                disabled: Boolean(element.disabled),
            };
        });
    return { headings, paragraphs, lists, tables, links, controls };
}
"""


def _normalize_for_match(value: object) -> str:
    text = unicodedata.normalize("NFKC", str(value or "")).casefold()
    return "".join(character for character in text if character.isalnum())


def text_supported_by_ocr(text: object, ocr_lines: Iterable[object]) -> bool:
    """Return whether OCR contains a credible rendering of the DOM text."""

    needle = _normalize_for_match(text)
    if not needle:
        return False
    candidates = [_normalize_for_match(line) for line in ocr_lines]
    candidates = [candidate for candidate in candidates if candidate]
    corpus = "".join(candidates)
    if needle in corpus:
        return True
    if len(needle) >= 4 and any(
        candidate in needle for candidate in candidates if len(candidate) >= 3
    ):
        return True
    threshold = 0.76 if len(needle) <= 5 else 0.62
    return any(
        SequenceMatcher(None, needle, candidate).ratio() >= threshold
        for candidate in candidates
    )


def _dedupe_text(values: Iterable[object]) -> list[str]:
    result: list[str] = []
    seen: set[str] = set()
    for value in values:
        text = _clean_text(value)
        key = _normalize_for_match(text)
        if text and key and key not in seen:
            seen.add(key)
            result.append(text)
    return result


def _read_ocr_lines(reader: object, screenshot: bytes) -> list[OcrLine]:
    import numpy as np

    image = Image.open(BytesIO(screenshot)).convert("RGB")
    if image.width < 2 or image.height < 2:
        return []
    scale = 1.5 if image.width <= 1800 else 1.0
    tile_height = 1600
    overlap = 80
    lines: list[OcrLine] = []
    seen: set[str] = set()
    top = 0
    while top < image.height:
        bottom = min(image.height, top + tile_height)
        tile = image.crop((0, top, image.width, bottom))
        if scale != 1.0:
            tile = tile.resize((int(tile.width * scale), int(tile.height * scale)))
        results = reader.readtext(np.asarray(tile), detail=1, paragraph=False)
        for item in results:
            if not isinstance(item, Sequence) or len(item) < 3:
                continue
            text = _clean_text(item[1])
            try:
                confidence = float(item[2])
            except (TypeError, ValueError):
                confidence = 0.0
            normalized = _normalize_for_match(text)
            minimum = 0.75 if len(normalized) <= 1 else 0.42
            if not normalized or confidence < minimum or normalized in seen:
                continue
            seen.add(normalized)
            lines.append(OcrLine(text=text, confidence=confidence))
        if bottom >= image.height:
            break
        top = max(top + 1, bottom - overlap)
    return lines


def _scroll_positions(total: int, viewport: int) -> list[int]:
    if total <= 0 or viewport <= 0 or total <= viewport:
        return [0]
    maximum = total - viewport
    step = max(1, int(viewport * 0.85))
    positions = list(range(0, maximum + 1, step))
    if positions[-1] != maximum:
        positions.append(maximum)
    return positions


def _capture_frame_viewport(frame: Frame) -> bytes:
    page = frame.page
    if frame == page.main_frame:
        return page.screenshot(type="png", timeout=20_000)
    element = frame.frame_element()
    box = element.bounding_box()
    if not box or box["width"] < 1 or box["height"] < 1:
        return b""
    viewport = page.viewport_size or {
        "width": int(frame.evaluate("() => window.top.innerWidth")),
        "height": int(frame.evaluate("() => window.top.innerHeight")),
    }
    left = max(0.0, box["x"])
    top = max(0.0, box["y"])
    right = min(float(viewport["width"]), box["x"] + box["width"])
    bottom = min(float(viewport["height"]), box["y"] + box["height"])
    if right - left < 1 or bottom - top < 1:
        return b""
    return page.screenshot(
        type="png",
        clip={"x": left, "y": top, "width": right - left, "height": bottom - top},
        timeout=20_000,
    )


def _read_scrolled_frame_ocr(
    reader: object,
    frame: Frame,
) -> tuple[list[OcrLine], int, bool]:
    metrics = frame.evaluate(
        """() => {
            const root = document.scrollingElement || document.documentElement;
            const body = document.body;
            return {
                originalX: root ? root.scrollLeft : window.scrollX,
                originalY: root ? root.scrollTop : window.scrollY,
                totalWidth: Math.max(
                    root ? root.scrollWidth : 0,
                    body ? body.scrollWidth : 0,
                    window.innerWidth
                ),
                totalHeight: Math.max(
                    root ? root.scrollHeight : 0,
                    body ? body.scrollHeight : 0,
                    window.innerHeight
                ),
                viewportWidth: window.innerWidth,
                viewportHeight: window.innerHeight,
            };
        }"""
    )
    x_positions = _scroll_positions(
        int(metrics.get("totalWidth", 0)), int(metrics.get("viewportWidth", 0))
    )
    y_positions = _scroll_positions(
        int(metrics.get("totalHeight", 0)), int(metrics.get("viewportHeight", 0))
    )
    capture_count = len(x_positions) * len(y_positions)
    if capture_count > 200:
        raise PlayerVisibleOcrError(
            f"Frame 需要 {capture_count} 次滚动截图，超过安全上限 200。"
        )

    merged: list[OcrLine] = []
    seen: set[str] = set()
    try:
        for y in y_positions:
            for x in x_positions:
                frame.evaluate("([left, top]) => window.scrollTo(left, top)", [x, y])
                frame.wait_for_timeout(180)
                screenshot = _capture_frame_viewport(frame)
                if not screenshot:
                    continue
                for item in _read_ocr_lines(reader, screenshot):
                    key = _normalize_for_match(item.text)
                    if key and key not in seen:
                        seen.add(key)
                        merged.append(item)
    finally:
        try:
            frame.evaluate(
                "([left, top]) => window.scrollTo(left, top)",
                [int(metrics.get("originalX", 0)), int(metrics.get("originalY", 0))],
            )
        except Exception:
            pass
    return merged, capture_count, capture_count > 1


def _extract_visible_frame(frame: Frame) -> Mapping[str, Any]:
    payload = frame.evaluate(_VISIBLE_STRUCTURE_SCRIPT)
    return payload if isinstance(payload, Mapping) else {}


def _payload_dom_texts(payload: Mapping[str, Any]) -> list[str]:
    values: list[object] = []
    values.extend(payload.get("headings", []))
    values.extend(payload.get("paragraphs", []))
    values.extend(payload.get("links", []))
    for item in payload.get("lists", []):
        if isinstance(item, Mapping):
            values.extend(item.get("items", []))
    for table in payload.get("tables", []):
        if not isinstance(table, Mapping):
            continue
        values.append(table.get("caption", ""))
        for row in table.get("rows", []):
            if isinstance(row, Sequence) and not isinstance(row, (str, bytes)):
                values.extend(row)
    for control in payload.get("controls", []):
        if isinstance(control, Mapping):
            values.append(control.get("label", ""))
            values.append(control.get("displayedValue", ""))
    return _dedupe_text(values)


def _collect_visible_snapshot(
    context: BrowserContext,
    *,
    reader: Optional[object] = None,
) -> tuple[dict[str, Any], dict[str, int]]:
    page, player_url = _find_player_page(context)
    parsed = urlsplit(player_url)
    expected_origin = (parsed.scheme.lower(), parsed.netloc.lower())
    if reader is None:
        from .ocr_reader import get_ch_tra_reader

        reader = get_ch_tra_reader()

    frames: list[dict[str, Any]] = []
    total_ocr_lines = 0
    total_dom_items = 0
    confirmed_dom_items = 0
    total_tables = 0
    total_controls = 0
    total_supplements = 0
    total_scroll_captures = 0
    scrolled_frames = 0
    for frame in page.frames:
        try:
            safe_url = _safe_url(frame.url, expected_origin=expected_origin)
            if not safe_url or _exact_path(safe_url) in _EXCLUDED_PATHS:
                continue
            body = frame.locator("body")
            if body.count() == 0 or not body.is_visible():
                continue
            payload = _extract_visible_frame(frame)
            ocr_items, capture_count, was_scrolled = _read_scrolled_frame_ocr(
                reader, frame
            )
        except Exception:
            continue

        ocr_texts = [item.text for item in ocr_items]
        dom_texts = _payload_dom_texts(payload)
        confirmed = sum(text_supported_by_ocr(text, ocr_texts) for text in dom_texts)
        supplements = [
            item.text
            for item in ocr_items
            if not any(
                text_supported_by_ocr(item.text, [dom_text]) for dom_text in dom_texts
            )
        ]
        supplements = _dedupe_text(supplements)
        if not dom_texts and not supplements:
            continue
        total_ocr_lines += len(ocr_items)
        total_dom_items += len(dom_texts)
        confirmed_dom_items += confirmed
        total_tables += len(payload.get("tables", []))
        total_controls += len(payload.get("controls", []))
        total_supplements += len(supplements)
        total_scroll_captures += capture_count
        scrolled_frames += int(was_scrolled)
        frames.append(
            {
                "path": urlsplit(safe_url).path or "/",
                "payload": dict(payload),
                "ocr_supplements": supplements,
            }
        )

    if not frames:
        raise PlayerVisibleOcrError("没有取得可见 Frame 的 OCR 或 DOM 数据。")
    snapshot = {
        "captured_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "source_url": player_url,
        "frames": frames,
    }
    stats = {
        "frames": len(frames),
        "ocr_lines": total_ocr_lines,
        "visible_dom_items": total_dom_items,
        "ocr_confirmed_dom_items": confirmed_dom_items,
        "visible_tables": total_tables,
        "visible_form_fields": total_controls,
        "ocr_supplement_lines": total_supplements,
        "scrolled_frames": scrolled_frames,
        "scroll_captures": total_scroll_captures,
    }
    return snapshot, stats


def _render_table(rows: Any, has_header: bool) -> list[str]:
    cleaned = _clean_rows(rows)
    if not cleaned:
        return []
    width = max(len(row) for row in cleaned)
    normalized = [row + [""] * (width - len(row)) for row in cleaned]
    if has_header:
        header, body = normalized[0], normalized[1:]
    else:
        header = [f"列 {index}" for index in range(1, width + 1)]
        body = normalized
    lines = [
        "| " + " | ".join(_escape_markdown(cell) for cell in header) + " |",
        "| " + " | ".join("---" for _ in header) + " |",
    ]
    lines.extend(
        "| " + " | ".join(_escape_markdown(cell) for cell in row) + " |"
        for row in body
    )
    return lines


def render_visible_player_markdown(snapshot: Mapping[str, Any]) -> str:
    lines = [
        "# playerhk.jsp 页面可见数据",
        "",
        f"- 采集时间：{_clean_text(snapshot.get('captured_at'))}",
        f"- 来源：`{_safe_url(str(snapshot.get('source_url', '')))}`",
        "- 清洗依据：实际渲染的 DOM 元素与逐 Frame 截图 OCR 对照。",
    ]
    for frame_index, item in enumerate(snapshot.get("frames", []), start=1):
        if not isinstance(item, Mapping):
            continue
        payload = item.get("payload", {})
        if not isinstance(payload, Mapping):
            continue
        lines.extend(["", f"## 可见区域 {frame_index}", ""])
        path = _clean_text(item.get("path"))
        if path:
            lines.extend([f"- 页面路径：`{path}`", ""])

        headings = _dedupe_text(payload.get("headings", []))
        if headings:
            lines.extend(["### 标题", ""])
            lines.extend(f"- {text}" for text in headings)
            lines.append("")

        paragraphs = _dedupe_text(payload.get("paragraphs", []))
        if paragraphs:
            lines.extend(["### 正文", ""])
            for text in paragraphs:
                lines.extend([text, ""])

        for list_index, list_item in enumerate(payload.get("lists", []), start=1):
            if not isinstance(list_item, Mapping):
                continue
            values = _dedupe_text(list_item.get("items", []))
            if not values:
                continue
            lines.extend([f"### 列表 {list_index}", ""])
            for number, text in enumerate(values, start=1):
                prefix = f"{number}." if list_item.get("ordered") else "-"
                lines.append(f"{prefix} {text}")
            lines.append("")

        for table_index, table in enumerate(payload.get("tables", []), start=1):
            if not isinstance(table, Mapping):
                continue
            rendered = _render_table(
                table.get("rows", []), bool(table.get("hasHeader"))
            )
            if not rendered:
                continue
            caption = _clean_text(table.get("caption"))
            heading = f"### 可见表格 {table_index}" + (
                f"：{caption}" if caption else ""
            )
            lines.extend([heading, "", *rendered, ""])

        links = _dedupe_text(payload.get("links", []))
        if links:
            lines.extend(["### 可见链接文字", ""])
            lines.extend(f"- {text}" for text in links)
            lines.append("")

        controls = payload.get("controls", [])
        if controls:
            lines.extend(
                [
                    "### 可见表单控件",
                    "",
                    "| 标签 | 类型 | 页面显示值 | 选中 | 禁用 |",
                    "| --- | --- | --- | --- | --- |",
                ]
            )
            for control in controls:
                if not isinstance(control, Mapping):
                    continue
                cells = [
                    _clean_text(control.get("label")),
                    _clean_text(control.get("type")),
                    _clean_text(control.get("displayedValue")),
                    "是"
                    if control.get("checked") is True
                    else ("否" if control.get("checked") is False else ""),
                    "是" if control.get("disabled") else "否",
                ]
                lines.append(
                    "| " + " | ".join(_escape_markdown(cell) for cell in cells) + " |"
                )
            lines.append("")

        supplements = _dedupe_text(item.get("ocr_supplements", []))
        if supplements:
            lines.extend(["### OCR 补充可见文字", ""])
            lines.extend(f"- {text}" for text in supplements)
            lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def clean_player_markdown_with_ocr(
    context: BrowserContext,
    markdown_path: str | Path,
) -> VisibleOcrReport:
    """Back up and replace an existing raw export with OCR-backed visible data."""

    destination = Path(markdown_path).expanduser().resolve()
    if destination.suffix.lower() != ".md" or not destination.is_file():
        raise FileNotFoundError(f"待清洗 Markdown 不存在：{destination}")
    original_text = destination.read_text(encoding="utf-8")
    snapshot, stats = _collect_visible_snapshot(context)
    cleaned_text = render_visible_player_markdown(snapshot)

    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    backup = destination.with_name(f"{destination.stem}.pre-ocr-{stamp}.md")
    if backup.exists():
        raise FileExistsError(f"备份文件已存在：{backup}")
    shutil.copy2(destination, backup)
    temporary = destination.with_name(f".{destination.name}.ocr.tmp")
    try:
        temporary.write_text(cleaned_text, encoding="utf-8")
        temporary.replace(destination)
    finally:
        if temporary.exists():
            temporary.unlink()

    return VisibleOcrReport(
        output_path=destination,
        backup_path=backup,
        original_lines=len(original_text.splitlines()),
        cleaned_lines=len(cleaned_text.splitlines()),
        **stats,
    )


def collect_visible_player_markdown(context: BrowserContext) -> VisiblePlayerMarkdown:
    """Collect and render visible player data without writing a sensitive file."""

    snapshot, stats = _collect_visible_snapshot(context)
    return VisiblePlayerMarkdown(
        markdown=render_visible_player_markdown(snapshot),
        frames=stats["frames"],
        ocr_lines=stats["ocr_lines"],
        visible_tables=stats["visible_tables"],
        visible_form_fields=stats["visible_form_fields"],
        scrolled_frames=stats["scrolled_frames"],
        scroll_captures=stats["scroll_captures"],
    )
