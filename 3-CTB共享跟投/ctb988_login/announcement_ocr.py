from __future__ import annotations

import logging
import tempfile
import time
from pathlib import Path
from typing import Any, Optional
from urllib.parse import urlsplit

from playwright.sync_api import BrowserContext, Frame

from .terms_ocr import OcrTextTarget, select_exact_text_targets, _get_css_click_scale

logger = logging.getLogger(__name__)


class AnnouncementOcrError(RuntimeError):
    pass


def _path_ends_with(url: str, expected_path: str) -> bool:
    return urlsplit(url or "").path.rstrip("/").lower().endswith(expected_path)


def _extract_pages(target: Any) -> list:
    """提取页面列表，兼容 BrowserContext、Page 或包含 pages 的对象。"""
    if target is None:
        return []
    if hasattr(target, "pages"):
        return list(target.pages)
    if hasattr(target, "context") and hasattr(target.context, "pages"):
        return list(target.context.pages)
    if hasattr(target, "page"):
        p = getattr(target, "page")
        if hasattr(p, "context") and hasattr(p.context, "pages"):
            return list(p.context.pages)
        return [p]
    if hasattr(target, "frames"):
        return [target]
    return []


def find_announcement_frame(context: Any) -> Optional[Frame]:
    """在全部页面和 Frame 中查找真实的公告页（兼顾 URL 与 DOM 特征，兼容 context 或 page）。"""
    pages = _extract_pages(context)
    for page in pages:
        for frame in getattr(page, "frames", []):
            u = (frame.url or "").lower()
            if (
                _path_ends_with(frame.url, "/member/announcement.jsp")
                or _path_ends_with(frame.url, "/announcement.jsp")
                or "announcement" in u
            ):
                return frame

    # 内容兜底：检查是否存在渲染了 Proceed 按钮的 Frame
    for page in pages:
        for frame in getattr(page, "frames", []):
            try:
                has_proceed = frame.evaluate(
                    r"""() => {
                        const els = Array.from(document.querySelectorAll('a, button, input, span, div, td'));
                        return els.some(el => {
                            const t = `${el.innerText || ''} ${el.value || ''}`.trim().toLowerCase().replace(/[^a-z]/g, '');
                            return t === 'proceed';
                        });
                    }"""
                )
                if has_proceed:
                    return frame
            except Exception:
                continue
    return None


def find_proceed_destination_url(context: Any) -> Optional[str]:
    """查找点击 Proceed 后的有效目标页面 URL。"""
    pages = _extract_pages(context)
    for page in pages:
        for frame in getattr(page, "frames", []):
            u = (frame.url or "").lower()
            if (
                _path_ends_with(frame.url, "/select.jsp")
                or _path_ends_with(frame.url, "/playerhk.jsp")
                or _path_ends_with(frame.url, "/subacc.jsp")
                or "/main.jsp" in u
                or "/index.jsp" in u
                or "playerhk" in u
                or "select" in u
                or "subacc" in u
            ):
                return frame.url
    return None


def is_proceed_completed(context: Any) -> bool:
    """智能判定公告页是否已经通过（后续目标出现或 Proceed 按钮已消失）。"""
    if find_proceed_destination_url(context) is not None:
        return True

    # 检查是否所有页面和 Frame 中均已无 Proceed 按钮
    pages = _extract_pages(context)
    has_proceed = False
    for page in pages:
        for frame in getattr(page, "frames", []):
            try:
                found = frame.evaluate(
                    r"""() => {
                        const els = Array.from(document.querySelectorAll('a, button, input, span, div, td'));
                        return els.some(el => {
                            const t = `${el.innerText || ''} ${el.value || ''}`.trim().toLowerCase().replace(/[^a-z]/g, '');
                            return t === 'proceed';
                        });
                    }"""
                )
                if found:
                    has_proceed = True
                    break
            except Exception:
                pass
        if has_proceed:
            break
    return not has_proceed


def _is_safe_proceed_link(frame: Frame, target: OcrTextTarget, scale_x: float = 1.0, scale_y: float = 1.0) -> bool:
    """确认 OCR 坐标下是精确的 Proceed 交互控件（自适应 Retina 2x 高分屏）。"""

    return bool(
        frame.evaluate(
            r"""({x, y}) => {
                const body = document.body;
                if (!body) return false;
                const rect = body.getBoundingClientRect();
                const element = document.elementFromPoint(rect.left + x, rect.top + y);
                const control = element && element.closest('a, button, input, span, div, td');
                if (!control) return false;

                const label = `${control.innerText || ''} ${control.value || ''}`
                    .toLowerCase()
                    .replace(/[^a-z]/g, '');
                return label === 'proceed';
            }""",
            {"x": target.x * scale_x, "y": target.y * scale_y},
        )
    )


def _try_click_proceed_by_locator(announcement_frame: Frame) -> bool:
    """优先通过 Playwright 原生 Locator 及真实鼠标事件瞬间点击 Proceed。"""
    try:
        if hasattr(announcement_frame, "locator") and callable(getattr(announcement_frame, "locator")):
            loc = announcement_frame.locator(
                'button:has-text("Proceed"), a:has-text("Proceed"), input[value="Proceed" i], [onclick*="proceed" i], [class*="btn"]:has-text("Proceed"), :is(button, a, input, div, span):has-text("Proceed")'
            )
            try:
                if hasattr(loc, "first") and hasattr(loc.first, "wait_for"):
                    loc.first.wait_for(state="visible", timeout=1200)
            except Exception:
                pass
            if hasattr(loc, "count") and loc.count() > 0:
                try:
                    loc.first.click(timeout=1500)
                except TypeError:
                    loc.first.click()
                logger.info("event=announcement_stage stage=locator_proceed_clicked")
                return True
    except Exception:
        pass
    try:
        if hasattr(announcement_frame, "evaluate") and callable(getattr(announcement_frame, "evaluate")):
            clicked = announcement_frame.evaluate(r"""() => {
                const els = Array.from(document.querySelectorAll('a, button, input, span, div, td'));
                const target = els.find(el => {
                    const t = `${el.innerText || ''} ${el.value || ''}`.trim().toLowerCase().replace(/[^a-z]/g, '');
                    return t === 'proceed';
                });
                if (target) {
                    try { target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); } catch (_) {}
                    try { target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true })); } catch (_) {}
                    if (typeof target.click === 'function') {
                        try { target.click(); } catch (_) {}
                    }
                    const form = target.closest('form');
                    if (form && typeof form.submit === 'function') {
                        try { form.submit(); } catch (_) {}
                    }
                    return true;
                }
                return false;
            }""")
            if clicked:
                logger.info("event=announcement_stage stage=dom_evaluate_clicked")
                return True
    except Exception:
        pass
    return False


def click_proceed_by_ocr(
    context: Any,
    *,
    timeout_seconds: float = 20.0,
) -> str:
    """定位公告页 Proceed，秒级点击并确认通过，返回后续页面 URL。"""

    announcement_frame = find_announcement_frame(context)
    if announcement_frame is None:
        # 若已无公告 Frame 且后续页面已存在，直接返回
        dest = find_proceed_destination_url(context)
        if dest:
            return dest
        raise AnnouncementOcrError("当前浏览器尚未进入公告页或未找到 Proceed 按钮。")

    # 1. 优先尝试原生 Locator / DOM 毫秒级秒点
    if _try_click_proceed_by_locator(announcement_frame):
        for _ in range(70):
            destination = find_proceed_destination_url(context)
            if destination:
                return destination
            if is_proceed_completed(context):
                for p in _extract_pages(context):
                    if p.url and "about:blank" not in p.url:
                        return p.url
                return announcement_frame.url
            time.sleep(0.05)

    # 2. 毫秒级 DOM 物理坐标直点（避免截图和 CPU 大图 OCR）
    try:
        if hasattr(announcement_frame, "evaluate") and callable(getattr(announcement_frame, "evaluate")):
            box = announcement_frame.evaluate(r"""() => {
                const els = Array.from(document.querySelectorAll('a, button, input, span, div, td'));
                const target = els.find(el => {
                    const t = `${el.innerText || ''} ${el.value || ''}`.trim().toLowerCase().replace(/[^a-z]/g, '');
                    return t === 'proceed';
                });
                if (target) {
                    const rect = target.getBoundingClientRect();
                    if (rect.width > 0 && rect.height > 0) {
                        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
                    }
                }
                return null;
            }""")
            if box and isinstance(box, dict) and "x" in box and "y" in box:
                body = announcement_frame.locator("body")
                body.click(position={"x": float(box["x"]), "y": float(box["y"])})
                logger.info("event=announcement_stage stage=dom_box_proceed_clicked x=%.1f y=%.1f", box["x"], box["y"])
                for _ in range(70):
                    destination = find_proceed_destination_url(context)
                    if destination:
                        return destination
                    if is_proceed_completed(context):
                        for p in _extract_pages(context):
                            if p.url and "about:blank" not in p.url:
                                return p.url
                        return announcement_frame.url
                    time.sleep(0.05)
    except Exception:
        pass

    # 3. 降级走 OCR 识别与高分屏坐标换算
    logger.info("event=announcement_stage stage=fallback_ocr_started")
    body = announcement_frame.locator("body")
    screenshot = body.screenshot(timeout=15_000)
    css_scale_x, css_scale_y = _get_css_click_scale(body, announcement_frame, screenshot)

    with tempfile.TemporaryDirectory(prefix="ctb988-announcement-") as temp_dir:
        screenshot_path = Path(temp_dir) / "announcement-page.png"
        screenshot_path.write_bytes(screenshot)
        from .ocr_reader import get_en_reader
        reader = get_en_reader()
        results = reader.readtext(str(screenshot_path))

    candidates = select_exact_text_targets(results, "Proceed")
    if not candidates:
        raise AnnouncementOcrError("OCR 没有识别到精确的 Proceed 文本。")

    target = next(
        (
            candidate
            for candidate in candidates
            if _is_safe_proceed_link(announcement_frame, candidate, css_scale_x, css_scale_y)
        ),
        None,
    )
    if target is None:
        target = candidates[0]

    body.click(position={"x": target.x * css_scale_x, "y": target.y * css_scale_y})

    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        destination = find_proceed_destination_url(context)
        if destination:
            return destination
        if is_proceed_completed(context):
            for p in _extract_pages(context):
                if p.url and "about:blank" not in p.url:
                    return p.url
            return announcement_frame.url
        time.sleep(0.1)

    raise AnnouncementOcrError("点击 Proceed 后未进入后续页面。")
