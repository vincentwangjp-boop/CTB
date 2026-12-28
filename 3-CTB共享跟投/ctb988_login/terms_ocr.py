from __future__ import annotations

import re
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, Optional, Sequence
from urllib.parse import urlsplit

from playwright.sync_api import BrowserContext, Frame

from .developer_logging import diagnostic_stage, get_logger

logger = get_logger("terms_ocr")


class TermsOcrError(RuntimeError):
    pass


@dataclass(frozen=True)
class OcrTextTarget:
    text: str
    x: float
    y: float
    confidence: float
    area: float


def _normalize_letters(value: object) -> str:
    return re.sub(r"[^a-z]", "", str(value).lower())


def select_exact_text_targets(
    results: Iterable[Sequence[object]], expected_text: str
) -> tuple[OcrTextTarget, ...]:
    """返回与目标文本精确匹配的 OCR 区域，面积和置信度高者优先。"""

    expected = _normalize_letters(expected_text)
    if not expected:
        raise ValueError("expected_text 必须包含英文字母。")

    candidates: list[OcrTextTarget] = []
    for item in results:
        if len(item) < 3 or _normalize_letters(item[1]) != expected:
            continue
        box, confidence = item[0], item[2]
        try:
            points = [(float(point[0]), float(point[1])) for point in box]
            xs = [point[0] for point in points]
            ys = [point[1] for point in points]
            width = max(xs) - min(xs)
            height = max(ys) - min(ys)
            candidates.append(
                OcrTextTarget(
                    text=expected_text,
                    x=(min(xs) + max(xs)) / 2,
                    y=(min(ys) + max(ys)) / 2,
                    confidence=float(confidence),
                    area=width * height,
                )
            )
        except (TypeError, ValueError, IndexError):
            continue

    return tuple(
        sorted(
            candidates,
            key=lambda target: (target.area, target.confidence),
            reverse=True,
        )
    )


def _path_ends_with(url: str, expected_path: str) -> bool:
    return urlsplit(url or "").path.rstrip("/").lower().endswith(expected_path)


def find_terms_frame(context: BrowserContext) -> Optional[Frame]:
    """在全部页面和 Frame 中查找真实的 terms.jsp。"""

    for page in context.pages:
        for frame in page.frames:
            if _path_ends_with(frame.url, "/terms.jsp"):
                return frame
    return None


def find_announcement_url(context: BrowserContext) -> Optional[str]:
    for page in context.pages:
        for frame in page.frames:
            if _path_ends_with(frame.url, "/member/announcement.jsp"):
                return frame.url
    return None


def _is_safe_agree_link(frame: Frame, x: float, y: float) -> bool:
    """确认 OCR 坐标下是精确的 Agree 同源公告链接。"""

    return bool(
        frame.evaluate(
            r"""({x, y}) => {
                const body = document.body;
                if (!body) return false;
                const rect = body.getBoundingClientRect();
                const element = document.elementFromPoint(rect.left + x, rect.top + y);
                const control = element && element.closest('a, button, input');
                if (!control) return false;

                const label = `${control.innerText || ''} ${control.value || ''}`
                    .toLowerCase()
                    .replace(/[^a-z]/g, '');
                if (label !== 'agree') return false;

                if (control.tagName.toLowerCase() !== 'a') return false;
                const destination = new URL(control.href, location.href);
                return destination.origin === location.origin
                    && destination.pathname.replace(/\/$/, '').toLowerCase()
                        .endsWith('/member/announcement.jsp');
            }""",
            {"x": x, "y": y},
        )
    )


def _get_css_click_scale(body: object, frame: Optional[Frame], screenshot_bytes: bytes) -> tuple[float, float]:
    """计算从截图物理像素映射到 Playwright body.click 所需 CSS 视口坐标的缩放比（自适应 Mac Retina 2x 高分屏）。"""
    try:
        import io
        from PIL import Image
        img = Image.open(io.BytesIO(screenshot_bytes))
        img_w, img_h = img.size
        box = None
        if hasattr(body, "bounding_box") and callable(getattr(body, "bounding_box")):
            box = body.bounding_box()
        if not box and frame is not None and hasattr(frame, "evaluate") and callable(getattr(frame, "evaluate")):
            box = frame.evaluate("""() => {
                const b = document.body;
                if (!b) return null;
                const r = b.getBoundingClientRect();
                return { width: r.width, height: r.height };
            }""")
        if box and isinstance(box, dict) and box.get("width") and box.get("height") and img_w > 0 and img_h > 0:
            scale_x = float(box["width"]) / float(img_w)
            scale_y = float(box["height"]) / float(img_h)
            logger.info("event=terms_stage stage=retina_scale scale_x=%.4f scale_y=%.4f img_size=%dx%d css_size=%.1fx%.1f",
                        scale_x, scale_y, img_w, img_h, float(box["width"]), float(box["height"]))
            return scale_x, scale_y
    except Exception:
        pass
    return 1.0, 1.0


def _dom_agree_click_fallback(terms_frame: Optional[Frame]) -> bool:
    """若 OCR 点击未触发跳转，从 DOM 中安全查找并点击指向 announcement.jsp 的 Agree 链接。"""
    if terms_frame is None or not hasattr(terms_frame, "evaluate") or not callable(getattr(terms_frame, "evaluate")):
        return False
    try:
        return bool(
            terms_frame.evaluate(r"""() => {
                const links = Array.from(document.querySelectorAll('a, button, input'));
                const agreeLink = links.find(el => {
                    const t = `${el.innerText || ''} ${el.value || ''}`.toLowerCase().replace(/[^a-z]/g, '');
                    if (t !== 'agree') return false;
                    if (el.tagName.toLowerCase() === 'a' && el.href) {
                        try {
                            const destination = new URL(el.href, location.href);
                            return destination.origin === location.origin
                                && destination.pathname.replace(/\/$/, '').toLowerCase().endsWith('/member/announcement.jsp');
                        } catch (_) {
                            return false;
                        }
                    }
                    return true;
                });
                if (agreeLink) {
                    agreeLink.click();
                    return true;
                }
                return false;
            }""")
        )
    except Exception:
        return False


def click_agree_by_ocr(
    context: BrowserContext,
    *,
    timeout_seconds: float = 20.0,
) -> str:
    """OCR 定位并点击 terms.jsp 的 Agree，成功后返回公告页 URL（自适应高分屏缩放与 DOM 兜底）。"""

    with diagnostic_stage(logger, "terms_frame_lookup"):
        terms_frame = find_terms_frame(context)
        if terms_frame is None:
            raise TermsOcrError("当前浏览器尚未进入 terms.jsp。")

    # 优先尝试 Locator 原生精确点击与 DOM 秒级快速点击
    try:
        agree_loc = terms_frame.locator('a:has-text("Agree"), button:has-text("Agree"), input[value="Agree"], [onclick*="agree" i]')
        try:
            if hasattr(agree_loc, "first") and hasattr(agree_loc.first, "wait_for"):
                agree_loc.first.wait_for(state="visible", timeout=2000)
        except Exception:
            pass
        if hasattr(agree_loc, "count") and agree_loc.count() > 0:
            agree_loc.first.click()
            logger.info("event=terms_stage stage=locator_agree_clicked")
        else:
            _dom_agree_click_fallback(terms_frame)
        for _ in range(25):
            time.sleep(0.1)
            quick_dest = find_announcement_url(context)
            if quick_dest:
                return quick_dest
    except Exception:
        pass

    with diagnostic_stage(logger, "terms_screenshot"):
        body = terms_frame.locator("body")
        screenshot = body.screenshot(timeout=15_000)
        css_scale_x, css_scale_y = _get_css_click_scale(body, terms_frame, screenshot)

    with tempfile.TemporaryDirectory(prefix="ctb988-terms-") as temp_dir:
        screenshot_path = Path(temp_dir) / "terms-page.png"
        screenshot_path.write_bytes(screenshot)
        with diagnostic_stage(logger, "terms_ocr_model"):
            from .ocr_reader import get_en_reader
            reader = get_en_reader()
        with diagnostic_stage(logger, "terms_ocr_recognition"):
            results = reader.readtext(str(screenshot_path))

    clicked = False
    with diagnostic_stage(logger, "terms_agree_validation"):
        candidates = select_exact_text_targets(results, "Agree")
        if candidates:
            target = next(
                (
                    candidate
                    for candidate in candidates
                    if _is_safe_agree_link(terms_frame, candidate.x * css_scale_x, candidate.y * css_scale_y)
                ),
                None,
            )
            if target is not None:
                with diagnostic_stage(logger, "terms_agree_click"):
                    try:
                        body.click(position={"x": target.x * css_scale_x, "y": target.y * css_scale_y})
                        clicked = True
                    except Exception as exc:
                        logger.warning("event=terms_stage stage=ocr_click_warning error=%s", type(exc).__name__)

        if not clicked:
            # 兜底保障：若 OCR 点击失败或目标未对齐，执行 DOM 安全点击
            logger.info("event=terms_stage stage=trigger_dom_agree_fallback")
            clicked = _dom_agree_click_fallback(terms_frame)

    with diagnostic_stage(logger, "terms_announcement_wait"):
        deadline = time.monotonic() + timeout_seconds
        while time.monotonic() < deadline:
            destination = find_announcement_url(context)
            if destination:
                return destination
            pages = context.pages
            if pages:
                try:
                    pages[0].wait_for_timeout(250)
                    continue
                except Exception:
                    pass
            time.sleep(0.25)

        # 超时前做最后一次 DOM 兜底重试
        if _dom_agree_click_fallback(terms_frame):
            time.sleep(1.0)
            destination = find_announcement_url(context)
            if destination:
                return destination

        raise TermsOcrError("点击 Agree 后未进入 member/announcement.jsp。")
