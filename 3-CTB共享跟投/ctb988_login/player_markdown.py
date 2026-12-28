from __future__ import annotations

import re
from datetime import datetime
from pathlib import Path
from typing import Any, Mapping, Optional, Sequence
from urllib.parse import urlsplit, urlunsplit

from playwright.sync_api import BrowserContext, Frame, Page


class PlayerMarkdownError(RuntimeError):
    """Raised when a verified player page cannot be exported safely."""


_PLAYER_PATH = "/playerhk.jsp"
_EXCLUDED_PATHS = {
    "/_index_ctb.jsp",
    "/_login.jsp",
    "/login",
    "/login.jsp",
    "/validate_pin.jsp",
    "/terms.jsp",
    "/member/announcement.jsp",
    "/member/popup_announcement.jsp",
}
_EXTRACT_STRUCTURE_SCRIPT = r"""
() => {
    const normalize = (value) => String(value || '')
        .replace(/\u00a0/g, ' ')
        .replace(/[ \t\r\f\v]+/g, ' ')
        .replace(/\n\s*\n+/g, '\n')
        .trim();
    const isVisible = (element) => {
        if (!element || !element.isConnected) return false;
        const style = window.getComputedStyle(element);
        return style.display !== 'none' && style.visibility !== 'hidden' &&
            style.opacity !== '0' && element.getClientRects().length > 0;
    };
    const textOnly = (element) => {
        const clone = element.cloneNode(true);
        clone.querySelectorAll(
            'script,style,noscript,template,input,textarea,select,option,button,' +
            '[hidden],[aria-hidden="true"]'
        ).forEach((node) => node.remove());
        return normalize(clone.textContent);
    };
    const take = (values, _limit) => values;

    const headings = take(
        Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6'))
            .filter(isVisible)
            .map((element) => ({
                level: Number(element.tagName.slice(1)),
                text: textOnly(element),
            }))
            .filter((item) => item.text),
        200,
    );

    const paragraphs = take(
        Array.from(document.querySelectorAll('p'))
            .filter(isVisible)
            .filter((element) => !element.closest('table,ul,ol'))
            .map(textOnly)
            .filter(Boolean),
        400,
    );

    const lists = take(
        Array.from(document.querySelectorAll('ul,ol'))
            .filter(isVisible)
            .filter((element) => !element.parentElement?.closest('ul,ol'))
            .map((element) => ({
                ordered: element.tagName === 'OL',
                items: take(
                    Array.from(element.children)
                        .filter((child) => child.tagName === 'LI' && isVisible(child))
                        .map(textOnly)
                        .filter(Boolean),
                    200,
                ),
            }))
            .filter((item) => item.items.length),
        100,
    );

    const tables = take(
        Array.from(document.querySelectorAll('table'))
            .filter(isVisible)
            .map((table) => {
                const directRows = Array.from(table.rows).filter(
                    (row) => row.closest('table') === table && isVisible(row)
                );
                const rows = take(directRows.map((row) =>
                    take(Array.from(row.cells).map(textOnly), 40)
                ).filter((row) => row.some(Boolean)), 500);
                const caption = table.caption && isVisible(table.caption)
                    ? textOnly(table.caption)
                    : '';
                const hasHeader = Boolean(
                    directRows[0] && Array.from(directRows[0].cells)
                        .some((cell) => cell.tagName === 'TH')
                );
                return { caption, hasHeader, rows };
            })
            .filter((table) => table.rows.length),
        150,
    );

    const links = take(
        Array.from(document.querySelectorAll('a[href]'))
            .filter(isVisible)
            .map((element) => ({
                text: textOnly(element),
                href: element.href || '',
            }))
            .filter((item) => item.text && item.href),
        500,
    );

    const fieldData = (element) => {
        const id = element.id || '';
        const explicitLabel = id
            ? document.querySelector(`label[for="${CSS.escape(id)}"]`)
            : null;
        const wrappingLabel = element.closest('label');
        const label = explicitLabel || wrappingLabel;
        const tag = element.tagName.toLowerCase();
        const type = tag === 'input'
            ? String(element.type || 'text').toLowerCase()
            : tag;
        let value = '';
        if (tag === 'select' && element.multiple) {
            value = Array.from(element.selectedOptions).map((option) => option.value).join('; ');
        } else {
            value = element.value == null ? '' : String(element.value);
        }
        return {
            tag,
            type,
            name: element.name || id,
            label: label ? textOnly(label) : '',
            value,
            checked: 'checked' in element ? Boolean(element.checked) : null,
            disabled: Boolean(element.disabled),
        };
    };
    const serializeForm = (form, fields, index) => ({
        name: form ? (form.name || form.id || `form-${index + 1}`) : '未归属表单',
        method: form ? String(form.method || 'get').toUpperCase() : '',
        action: form ? (form.action || document.location.href) : '',
        fields: take(fields.map(fieldData), 1000),
    });
    const forms = take(
        Array.from(document.forms).map((form, index) =>
            serializeForm(form, Array.from(form.elements).filter((element) =>
                element.matches('input,textarea,select')
            ), index)
        ).filter((form) => form.fields.length),
        100,
    );
    const orphanFields = Array.from(document.querySelectorAll('input,textarea,select'))
        .filter((element) => !element.form);
    if (orphanFields.length) {
        forms.push(serializeForm(null, orphanFields, forms.length));
    }

    let fallbackLines = [];
    if (!headings.length && !paragraphs.length && !lists.length && !tables.length) {
        fallbackLines = take(
            normalize(document.body ? document.body.innerText : '')
                .split('\n')
                .map(normalize)
                .filter(Boolean),
            500,
        );
    }

    return {
        title: normalize(document.title),
        headings,
        paragraphs,
        lists,
        tables,
        links,
        forms,
        fallbackLines,
    };
}
"""


def _exact_path(url: str) -> str:
    return urlsplit(url or "").path.rstrip("/").lower() or "/"


def _safe_url(url: str, *, expected_origin: Optional[tuple[str, str]] = None) -> str:
    parsed = urlsplit(url or "")
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.netloc:
        return ""
    origin = (parsed.scheme.lower(), parsed.netloc.lower())
    if expected_origin is not None and origin != expected_origin:
        return ""
    return urlunsplit(
        (origin[0], origin[1], parsed.path or "/", parsed.query, parsed.fragment)
    )


def _clean_text(value: Any) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def _escape_markdown(value: str) -> str:
    return value.replace("\\", "\\\\").replace("|", "\\|")


def _find_player_page(context: BrowserContext) -> tuple[Page, str]:
    for page in context.pages:
        for frame in page.frames:
            try:
                if _exact_path(frame.url) == _PLAYER_PATH:
                    safe_url = _safe_url(frame.url)
                    if safe_url:
                        return page, safe_url
            except Exception:
                continue
    raise PlayerMarkdownError("当前浏览器上下文中没有精确匹配的 playerhk.jsp 页面。")


def _clean_rows(rows: Any) -> list[list[str]]:
    cleaned_rows: list[list[str]] = []
    seen: set[tuple[str, ...]] = set()
    for raw_row in rows if isinstance(rows, Sequence) else []:
        if not isinstance(raw_row, Sequence) or isinstance(raw_row, (str, bytes)):
            continue
        raw_cells = [str(cell or "") for cell in raw_row]
        cells = [_clean_text(cell) for cell in raw_cells]
        while cells and not cells[-1]:
            cells.pop()
        if not any(cells):
            continue
        key = tuple(cells)
        if key in seen:
            continue
        seen.add(key)
        cleaned_rows.append(cells)
    return cleaned_rows


def _extract_frame(frame: Frame, expected_origin: tuple[str, str]) -> Optional[dict[str, Any]]:
    safe_url = _safe_url(frame.url, expected_origin=expected_origin)
    if not safe_url or _exact_path(safe_url) in _EXCLUDED_PATHS:
        return None
    payload = frame.evaluate(_EXTRACT_STRUCTURE_SCRIPT)
    if not isinstance(payload, Mapping):
        return None

    headings: list[dict[str, Any]] = []
    for item in payload.get("headings", []):
        if not isinstance(item, Mapping):
            continue
        text = _clean_text(item.get("text"))
        if text:
            headings.append({"level": max(1, min(6, int(item.get("level", 2)))), "text": text})

    paragraphs = [
        text
        for text in (_clean_text(item) for item in payload.get("paragraphs", []))
        if text
    ]

    lists: list[dict[str, Any]] = []
    for item in payload.get("lists", []):
        if not isinstance(item, Mapping):
            continue
        values = [
            text
            for text in (_clean_text(value) for value in item.get("items", []))
            if text
        ]
        if values:
            lists.append({"ordered": bool(item.get("ordered")), "items": values})

    tables: list[dict[str, Any]] = []
    table_keys: set[tuple[tuple[str, ...], ...]] = set()
    for item in payload.get("tables", []):
        if not isinstance(item, Mapping):
            continue
        rows = _clean_rows(item.get("rows", []))
        if not rows:
            continue
        key = tuple(tuple(row) for row in rows)
        if key in table_keys:
            continue
        table_keys.add(key)
        tables.append(
            {
                "caption": _clean_text(item.get("caption")),
                "has_header": bool(item.get("hasHeader")),
                "rows": rows,
            }
        )

    links: list[dict[str, str]] = []
    link_keys: set[tuple[str, str]] = set()
    for item in payload.get("links", []):
        if not isinstance(item, Mapping):
            continue
        text = _clean_text(item.get("text"))
        href = _safe_url(str(item.get("href", "")), expected_origin=expected_origin)
        if not text or not href or _exact_path(href) in _EXCLUDED_PATHS:
            continue
        key = (text, href)
        if key not in link_keys:
            link_keys.add(key)
            links.append({"text": text, "href": href})

    forms: list[dict[str, Any]] = []
    for item in payload.get("forms", []):
        if not isinstance(item, Mapping):
            continue
        fields: list[dict[str, Any]] = []
        for field in item.get("fields", []):
            if not isinstance(field, Mapping):
                continue
            fields.append(
                {
                    "tag": _clean_text(field.get("tag")),
                    "type": _clean_text(field.get("type")),
                    "name": _clean_text(field.get("name")),
                    "label": _clean_text(field.get("label")),
                    "value": _clean_text(field.get("value")),
                    "checked": field.get("checked"),
                    "disabled": bool(field.get("disabled")),
                }
            )
        if fields:
            action = _safe_url(
                str(item.get("action", "")), expected_origin=expected_origin
            )
            forms.append(
                {
                    "name": _clean_text(item.get("name")),
                    "method": _clean_text(item.get("method")),
                    "action": action,
                    "fields": fields,
                }
            )

    fallback_lines = [
        text
        for text in (_clean_text(item) for item in payload.get("fallbackLines", []))
        if text
    ]
    title = _clean_text(payload.get("title"))
    if not any((title, headings, paragraphs, lists, tables, links, forms, fallback_lines)):
        return None
    return {
        "url": safe_url,
        "title": title,
        "headings": headings,
        "paragraphs": paragraphs,
        "lists": lists,
        "tables": tables,
        "links": links,
        "forms": forms,
        "fallback_lines": fallback_lines,
    }


def collect_player_page_structure(context: BrowserContext) -> dict[str, Any]:
    """Read a verified player page and return a serializable structure."""

    page, player_url = _find_player_page(context)
    parsed = urlsplit(player_url)
    expected_origin = (parsed.scheme.lower(), parsed.netloc.lower())
    frames: list[dict[str, Any]] = []
    for frame in page.frames:
        try:
            extracted = _extract_frame(frame, expected_origin)
        except Exception:
            # Dynamic frames may be replaced while the read-only snapshot is collected.
            continue
        if extracted is not None:
            frames.append(extracted)
    if not frames:
        raise PlayerMarkdownError("playerhk.jsp 已找到，但没有可安全导出的同源结构化内容。")
    return {
        "captured_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "source_url": player_url,
        "frames": frames,
    }


def render_player_page_markdown(snapshot: Mapping[str, Any]) -> str:
    """Render a player-page snapshot as deterministic Markdown without redaction."""

    lines = [
        "# playerhk.jsp 结构化页面数据",
        "",
        f"- 采集时间：{_clean_text(snapshot.get('captured_at'))}",
        f"- 来源：`{_safe_url(str(snapshot.get('source_url', '')))}`",
        "- 采集方式：只读 DOM 结构化；包含当前表单值，不读取 Cookie 或执行脚本动作。",
    ]
    for frame_index, frame in enumerate(snapshot.get("frames", []), start=1):
        if not isinstance(frame, Mapping):
            continue
        title = _clean_text(frame.get("title"))
        label = f"Frame {frame_index}" + (f"：{title}" if title else "")
        lines.extend(["", f"## {label}", ""])
        safe_frame_url = _safe_url(str(frame.get("url", "")))
        if safe_frame_url:
            lines.extend([f"- 路径：`{urlsplit(safe_frame_url).path}`", ""])

        headings = frame.get("headings", [])
        if headings:
            lines.extend(["### 页面标题", ""])
            for item in headings:
                if isinstance(item, Mapping):
                    text = _clean_text(item.get("text"))
                    if text:
                        lines.append(f"- {text}")
            lines.append("")

        paragraphs = frame.get("paragraphs", [])
        if paragraphs:
            lines.extend(["### 文本", ""])
            for value in paragraphs:
                text = _clean_text(value)
                if text:
                    lines.extend([text, ""])

        for list_index, item in enumerate(frame.get("lists", []), start=1):
            if not isinstance(item, Mapping):
                continue
            lines.extend([f"### 列表 {list_index}", ""])
            for number, value in enumerate(item.get("items", []), start=1):
                text = _clean_text(value)
                if text:
                    prefix = f"{number}." if item.get("ordered") else "-"
                    lines.append(f"{prefix} {text}")
            lines.append("")

        for table_index, table in enumerate(frame.get("tables", []), start=1):
            if not isinstance(table, Mapping):
                continue
            rows = _clean_rows(table.get("rows", []))
            if not rows:
                continue
            caption = _clean_text(table.get("caption"))
            heading = f"### 表格 {table_index}" + (f"：{caption}" if caption else "")
            lines.extend([heading, ""])
            width = max(len(row) for row in rows)
            normalized = [row + [""] * (width - len(row)) for row in rows]
            if table.get("has_header"):
                header, body = normalized[0], normalized[1:]
            else:
                header = [f"列 {index}" for index in range(1, width + 1)]
                body = normalized
            lines.append("| " + " | ".join(_escape_markdown(cell) for cell in header) + " |")
            lines.append("| " + " | ".join("---" for _ in header) + " |")
            for row in body:
                lines.append("| " + " | ".join(_escape_markdown(cell) for cell in row) + " |")
            lines.append("")

        links = frame.get("links", [])
        if links:
            lines.extend(["### 同源链接", ""])
            for item in links:
                if not isinstance(item, Mapping):
                    continue
                text = _clean_text(item.get("text"))
                href = _safe_url(str(item.get("href", "")))
                if text and href:
                    lines.append(f"- [{text}]({href})")
            lines.append("")

        for form_index, form in enumerate(frame.get("forms", []), start=1):
            if not isinstance(form, Mapping):
                continue
            fields = form.get("fields", [])
            if not fields:
                continue
            name = _clean_text(form.get("name"))
            heading = f"### 表单 {form_index}" + (f"：{name}" if name else "")
            lines.extend([heading, ""])
            method = _clean_text(form.get("method"))
            action = _safe_url(str(form.get("action", "")))
            if method:
                lines.append(f"- 方法：`{method}`")
            if action:
                lines.append(f"- 地址：`{action}`")
            if method or action:
                lines.append("")
            lines.extend(
                [
                    "| 标签 | 名称 | 类型 | 当前值 | 选中 | 禁用 |",
                    "| --- | --- | --- | --- | --- | --- |",
                ]
            )
            for field in fields:
                if not isinstance(field, Mapping):
                    continue
                cells = [
                    _clean_text(field.get("label")),
                    _clean_text(field.get("name")),
                    _clean_text(field.get("type")),
                    _clean_text(field.get("value")),
                    "是" if field.get("checked") is True else ("否" if field.get("checked") is False else ""),
                    "是" if field.get("disabled") else "否",
                ]
                lines.append("| " + " | ".join(_escape_markdown(cell) for cell in cells) + " |")
            lines.append("")

        fallback_lines = frame.get("fallback_lines", [])
        if fallback_lines:
            lines.extend(["### 页面文本", ""])
            for value in fallback_lines:
                text = _clean_text(value)
                if text:
                    lines.append(f"- {text}")
            lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def export_player_page_to_markdown(
    context: BrowserContext,
    output_path: str | Path,
    *,
    overwrite: bool = False,
) -> Path:
    """Collect and atomically save a player page snapshot as Markdown."""

    destination = Path(output_path).expanduser().resolve()
    if destination.suffix.lower() != ".md":
        raise ValueError("输出文件必须使用 .md 扩展名。")
    if destination.exists() and not overwrite:
        raise FileExistsError(f"输出文件已存在：{destination}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    markdown = render_player_page_markdown(collect_player_page_structure(context))
    temporary = destination.with_name(f".{destination.name}.tmp")
    try:
        temporary.write_text(markdown, encoding="utf-8")
        temporary.replace(destination)
    finally:
        if temporary.exists():
            temporary.unlink()
    return destination
