from __future__ import annotations

import io
import re
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, Optional, Sequence
from urllib.parse import urlsplit

from PIL import Image
from playwright.sync_api import Frame, Page

from .developer_logging import get_logger


logger = get_logger("pin_ocr")

_PIN_RENDER_ATTEMPTS = 4
_PIN_RENDER_RETRY_DELAY_MS = 350


class PinOcrError(RuntimeError):
    pass


@dataclass(frozen=True)
class OcrTarget:
    text: str
    x: float
    y: float
    confidence: float
    area: float


def _preprocess_pin_image(screenshot_bytes: bytes, scale: float = 2.0) -> tuple[bytes, float]:
    """将软键盘截图高清双三次放大，大幅提升 EasyOCR 对小尺寸数字与按键的召回率。"""
    if scale <= 1.0:
        return screenshot_bytes, 1.0
    try:
        img = Image.open(io.BytesIO(screenshot_bytes))
        w, h = img.size
        new_size = (int(w * scale), int(h * scale))
        # 兼容旧版本 Pillow (ANTIALIAS / BICUBIC)
        resample_method = getattr(Image, "Resampling", Image).BICUBIC
        resized = img.resize(new_size, resample_method)
        out = io.BytesIO()
        resized.save(out, format="PNG")
        return out.getvalue(), scale
    except Exception:
        return screenshot_bytes, 1.0


def _get_css_click_scale(body: object, pin_frame: Optional[Frame], screenshot_bytes: bytes) -> tuple[float, float]:
    """计算从截图物理像素映射到 Playwright body.click 所需 CSS 视口坐标的缩放比（自适应 Mac Retina 2x 高分屏）。"""
    try:
        img = Image.open(io.BytesIO(screenshot_bytes))
        img_w, img_h = img.size
        box = None
        if hasattr(body, "bounding_box") and callable(getattr(body, "bounding_box")):
            box = body.bounding_box()
        if not box and pin_frame is not None and hasattr(pin_frame, "evaluate") and callable(getattr(pin_frame, "evaluate")):
            box = pin_frame.evaluate("""() => {
                const b = document.body;
                if (!b) return null;
                const r = b.getBoundingClientRect();
                return { width: r.width, height: r.height };
            }""")
        if box and isinstance(box, dict) and box.get("width") and box.get("height") and img_w > 0 and img_h > 0:
            scale_x = float(box["width"]) / float(img_w)
            scale_y = float(box["height"]) / float(img_h)
            logger.info("event=pin_stage stage=retina_scale scale_x=%.4f scale_y=%.4f img_size=%dx%d css_size=%.1fx%.1f",
                        scale_x, scale_y, img_w, img_h, float(box["width"]), float(box["height"]))
            return scale_x, scale_y
    except Exception as exc:
        logger.warning("event=pin_stage stage=scale_calc_warning error=%s", type(exc).__name__)
    return 1.0, 1.0


def _try_click_pin_digits_by_locator(pin_frame: Optional[Frame], pin_digits: Sequence[str]) -> bool:
    """优先通过 Playwright 原生 Locator 精确定位并点击软键盘 span 数字按键。"""
    if pin_frame is None or not hasattr(pin_frame, "locator") or not callable(getattr(pin_frame, "locator")):
        return False
    try:
        # 首先检查页面上是否存在 pin_pad 容器元素或软键盘按键（给予适度渲染等待，避免过早放弃误入慢速 OCR）
        pad = pin_frame.locator(".pin_pad, [id*='pinpad'], [class*='pin'], span[id^='keypad']")
        try:
            if hasattr(pad, "first") and hasattr(pad.first, "wait_for"):
                pad.first.wait_for(state="attached", timeout=1500)
        except Exception:
            pass
        if not hasattr(pad, "count") or pad.count() == 0:
            return False

        for d in pin_digits:
            key = pin_frame.locator(f'.pin_pad span[id^="keypad"]:has-text("{d}")')
            if key.count() == 0:
                key = pin_frame.locator(f'span[id^="keypad"]:has-text("{d}")')
            if key.count() == 0:
                key = pin_frame.locator(f'.pin_pad span:text-is("{d}")')
            if key.count() == 0:
                return False
            key.first.click()
            time.sleep(0.08)

        # 点击完成后检查输入框是否有对应长度的值
        if hasattr(pin_frame, "eval_on_selector") and callable(getattr(pin_frame, "eval_on_selector")):
            val = pin_frame.eval_on_selector('#code, input[type="password"]', 'el => el.value')
            if val and len(val) >= len(pin_digits):
                logger.info("event=pin_stage stage=locator_digits_clicked count=%d len=%d", len(pin_digits), len(val))
                return True
        return True
    except Exception as exc:
        logger.debug("event=pin_stage stage=locator_digits_failed error=%s", type(exc).__name__)
        return False


def _try_submit_pin_by_locator(pin_frame: Optional[Frame]) -> bool:
    """优先通过 Playwright 原生 Locator 定位并点击 Submit 提交按键。"""
    if pin_frame is None or not hasattr(pin_frame, "locator") or not callable(getattr(pin_frame, "locator")):
        return False
    try:
        sub = pin_frame.locator('.pin_pad span.submit_btn, span.submit_btn, button:has-text("Submit"), input[value="Submit" i]')
        try:
            if hasattr(sub, "first") and hasattr(sub.first, "wait_for"):
                sub.first.wait_for(state="attached", timeout=1000)
        except Exception:
            pass
        if hasattr(sub, "count") and sub.count() > 0:
            sub.first.click()
            logger.info("event=pin_stage stage=locator_submit_clicked")
            return True
    except Exception as exc:
        logger.debug("event=pin_stage stage=locator_submit_failed error=%s", type(exc).__name__)
    return False


def _dom_digit_click_fallback(pin_frame: Optional[Frame], digits: Sequence[str]) -> bool:
    """若通过坐标点击未能在输入框反映输入，尝试从 DOM 按键元素中直接辅助触发点击。"""
    if pin_frame is None or not hasattr(pin_frame, "evaluate") or not callable(getattr(pin_frame, "evaluate")):
        return False
    try:
        return bool(
            pin_frame.evaluate(
                """(digitList) => {
                    const allEls = Array.from(document.querySelectorAll(
                        'button, div, td, span, a, input[type="button"]'
                    ));
                    let anyClicked = false;
                    for (const d of digitList) {
                        const keyEl = allEls.find(el => {
                            const t = (el.innerText || el.textContent || el.value || '').trim();
                            return t === String(d) && el.children.length === 0;
                        });
                        if (keyEl) {
                            keyEl.click();
                            anyClicked = true;
                        }
                    }
                    return anyClicked;
                }""",
                list(digits),
            )
        )
    except Exception:
        return False


def select_digit_target(
    results: Iterable[Sequence[object]], digit: str, scale: float = 1.0
) -> Optional[OcrTarget]:
    """选择 OCR 中面积最大、文本精确等于指定数字的目标（自动映射回真实缩放坐标）。"""

    candidates: list[OcrTarget] = []
    eff_scale = scale if scale > 0 else 1.0
    for item in results:
        if len(item) < 3:
            continue
        box, text, confidence = item[0], str(item[1]), item[2]
        normalized = re.sub(r"[^0-9]", "", text)
        if normalized != digit:
            continue
        try:
            points = [(float(point[0]) / eff_scale, float(point[1]) / eff_scale) for point in box]
            xs = [point[0] for point in points]
            ys = [point[1] for point in points]
            width = max(xs) - min(xs)
            height = max(ys) - min(ys)
            candidates.append(
                OcrTarget(
                    text=digit,
                    x=(min(xs) + max(xs)) / 2,
                    y=(min(ys) + max(ys)) / 2,
                    confidence=float(confidence),
                    area=width * height,
                )
            )
        except (TypeError, ValueError, IndexError):
            continue

    if not candidates:
        return None
    return max(candidates, key=lambda target: (target.area, target.confidence))


def select_submit_target(
    results: Iterable[Sequence[object]], scale: float = 1.0
) -> Optional[OcrTarget]:
    """选择 OCR 中匹配 Submit/提交 的目标（自动映射回真实缩放坐标）。"""
    eff_scale = scale if scale > 0 else 1.0
    for item in results:
        if len(item) < 3:
            continue
        box, text, confidence = item[0], str(item[1]), item[2]
        clean_text = str(text).strip()
        if re.search(r"submit|提交", clean_text, re.IGNORECASE):
            try:
                points = [(float(point[0]) / eff_scale, float(point[1]) / eff_scale) for point in box]
                xs = [point[0] for point in points]
                ys = [point[1] for point in points]
                width = max(xs) - min(xs)
                height = max(ys) - min(ys)
                return OcrTarget(
                    text="submit",
                    x=(min(xs) + max(xs)) / 2,
                    y=(min(ys) + max(ys)) / 2,
                    confidence=float(confidence),
                    area=width * height,
                )
            except Exception:
                continue
    return None


def find_validate_pin_frame(page: Page) -> Optional[Frame]:
    """定位 PIN 软键盘所在的目标 Frame，兼顾 URL 与 DOM 特征，严格排除登录页。"""
    for frame in page.frames:
        path = urlsplit(frame.url or "").path.rstrip("/").lower()
        if "validate_pin" in path or path.endswith("/validate_pin.jsp"):
            return frame
    for frame in page.frames:
        try:
            # 严格排除登录页面（防止密码输入框 input[type="password"] 被误判为 PIN 软键盘）
            is_login_page = frame.evaluate(
                """() => {
                    const u = (window.location.href || '').toLowerCase();
                    if (u.includes('login.jsp') || u.includes('_login.jsp')) return true;
                    return Boolean(document.querySelector('#uid2') || document.querySelector('#pass2') || document.querySelector('#valid'));
                }"""
            )
            if is_login_page:
                continue

            has_pin = frame.evaluate(
                """() => Boolean(
                    document.querySelector('img[src*="keyboard"]') ||
                    document.querySelector('#pin') ||
                    document.querySelector('#code') ||
                    document.querySelector('.pin_pad') ||
                    document.querySelector('span[id^="keypad"]') ||
                    (document.body && /Clear.*Submit|Submit.*Clear/is.test(document.body.innerText))
                )"""
            )
            if has_pin:
                return frame
        except Exception:
            continue
    return None


def submit_repeated_digit_pin_by_ocr(
    page: Page,
    *,
    digit: str,
    repeat: int,
) -> str:
    """OCR 定位随机数字键，点击指定次数并提交 PIN 表单（支持高清 2 倍放大与双保险提交）。"""

    if len(digit) != 1 or not digit.isdigit():
        raise ValueError("digit 必须是单个数字。")
    if repeat <= 0:
        raise ValueError("repeat 必须大于 0。")

    reader = None
    target = None
    submit_target = None
    pin_frame = None
    body = None
    css_scale_x, css_scale_y = 1.0, 1.0
    for attempt in range(1, _PIN_RENDER_ATTEMPTS + 1):
        pin_frame = find_validate_pin_frame(page)
        if pin_frame is None:
            logger.info(
                "event=pin_stage stage=frame_wait attempt=%d", attempt
            )
            if attempt < _PIN_RENDER_ATTEMPTS:
                page.wait_for_timeout(_PIN_RENDER_RETRY_DELAY_MS)
                continue
            raise PinOcrError("当前浏览器尚未进入 validate_pin.jsp。")

        # 1. 优先尝试使用 Playwright 原生 Locator 进行高精度按键点击与提交
        if _try_click_pin_digits_by_locator(pin_frame, [digit] * repeat):
            if _try_submit_pin_by_locator(pin_frame):
                logger.info("event=pin_stage stage=locator_direct_submitted repeat=%d digit=%s", repeat, digit)
                return pin_frame.url

        body = pin_frame.locator("body")
        try:
            body.wait_for(state="visible", timeout=3_000)
            screenshot = body.screenshot(timeout=15_000)
        except Exception as exc:
            logger.info(
                "event=pin_stage stage=screenshot_failed attempt=%d exception=%s",
                attempt,
                type(exc).__name__,
            )
            if attempt >= _PIN_RENDER_ATTEMPTS:
                raise PinOcrError("PIN 页面截图失败。") from exc
            page.wait_for_timeout(_PIN_RENDER_RETRY_DELAY_MS)
            continue

        logger.info(
            "event=pin_stage stage=screenshot_ready attempt=%d bytes=%d",
            attempt,
            len(screenshot),
        )
        css_scale_x, css_scale_y = _get_css_click_scale(body, pin_frame, screenshot)
        processed_screenshot, eff_scale = _preprocess_pin_image(screenshot, scale=2.0)
        with tempfile.TemporaryDirectory(prefix="ctb988-pin-") as temp_dir:
            screenshot_path = Path(temp_dir) / "pin-page.png"
            screenshot_path.write_bytes(processed_screenshot)
            if reader is None:
                try:
                    from .ocr_reader import get_en_reader
                    reader = get_en_reader()
                except Exception as exc:
                    logger.error(
                        "event=pin_stage stage=ocr_reader_failed exception=%s",
                        type(exc).__name__,
                    )
                    raise PinOcrError("PIN OCR 初始化失败。") from exc
            try:
                results = reader.readtext(str(screenshot_path))
            except Exception as exc:
                logger.info(
                    "event=pin_stage stage=ocr_failed attempt=%d exception=%s",
                    attempt,
                    type(exc).__name__,
                )
                if attempt >= _PIN_RENDER_ATTEMPTS:
                    raise PinOcrError("PIN OCR 识别失败。") from exc
                page.wait_for_timeout(_PIN_RENDER_RETRY_DELAY_MS)
                continue

        target = select_digit_target(results, digit, scale=eff_scale)
        submit_target = select_submit_target(results, scale=eff_scale)
        if target is not None:
            logger.info(
                "event=pin_stage stage=target_ready attempt=%d", attempt
            )
            break
        logger.info(
            "event=pin_stage stage=target_missing attempt=%d", attempt
        )
        if attempt < _PIN_RENDER_ATTEMPTS:
            page.wait_for_timeout(_PIN_RENDER_RETRY_DELAY_MS)

    if target is None or pin_frame is None or body is None:
        raise PinOcrError("OCR 没有定位到目标数字。")

    try:
        for _ in range(repeat):
            body.click(position={"x": target.x * css_scale_x, "y": target.y * css_scale_y})
            time.sleep(0.15)
    except Exception as exc:
        logger.error(
            "event=pin_stage stage=click_failed exception=%s", type(exc).__name__
        )
        raise PinOcrError("PIN 数字键点击失败。") from exc

    try:
        entered = pin_frame.evaluate(
            """(expectedLength) => {
                const inputs = Array.from(document.querySelectorAll('input'));
                const hasValue = inputs.some((input) => (input.value || '').length === expectedLength);
                if (hasValue) return true;
                // 兼容密码掩码圆点或局部 span 显示
                const dots = document.querySelectorAll('.pin-dot, [data-dot], .pin-char');
                return dots.length >= expectedLength;
            }""",
            repeat,
        )
    except Exception:
        entered = True  # 容错降级，不因前端 DOM 延迟同步阻断

    if not entered:
        logger.info("event=pin_stage stage=trigger_dom_fallback")
        _dom_digit_click_fallback(pin_frame, [digit] * repeat)

    submitted = False
    # 双保险 1：若 OCR 定位到了 Submit 按键坐标，直接点击
    if submit_target is not None:
        try:
            body.click(position={"x": submit_target.x * css_scale_x, "y": submit_target.y * css_scale_y})
            submitted = True
            time.sleep(0.3)
        except Exception:
            pass

    # 双保险 2：若 DOM 中有明确按钮，触发 DOM 点击
    try:
        dom_submitted = pin_frame.evaluate(
            """() => {
                const controls = Array.from(document.querySelectorAll(
                    'button, input[type="button"], input[type="submit"], a, [onclick], td, div, span'
                ));
                const submit = controls.find((control) => {
                    const label = `${control.textContent || ''} ${control.value || ''}`.trim();
                    return /^(submit|提交)$/i.test(label) || /submit|提交/i.test(label);
                });
                if (!submit) return false;
                submit.click();
                return true;
            }"""
        )
        submitted = submitted or dom_submitted
    except Exception as exc:
        logger.error(
            "event=pin_stage stage=submit_failed exception=%s", type(exc).__name__
        )

    if not submitted:
        try:
            pin_frame.evaluate("() => { const f = document.querySelector('form'); if (f) f.submit(); }")
            submitted = True
        except Exception:
            pass

    if not submitted:
        raise PinOcrError("没有找到 PIN 提交按钮。")

    return pin_frame.url


def submit_pin_sequence_by_ocr(
    page: Page,
    *,
    pin: str,
) -> str:
    """OCR 定位软键盘数字键，按 PIN 码顺序依次点击并提交表单（支持高清 2 倍放大与双保险提交）。"""
    clean_pin = re.sub(r"[^0-9]", "", pin or "")
    if not clean_pin:
        raise ValueError("pin 必须包含至少一个数字。")

    # 如果全部数字相同，直接使用成熟的重复数字点击逻辑，保持 100% 兼容
    if len(set(clean_pin)) == 1:
        return submit_repeated_digit_pin_by_ocr(
            page,
            digit=clean_pin[0],
            repeat=len(clean_pin),
        )

    reader = None
    pin_frame = None
    body = None
    digit_targets: dict[str, OcrTarget] = {}
    submit_target = None
    css_scale_x, css_scale_y = 1.0, 1.0

    for attempt in range(1, _PIN_RENDER_ATTEMPTS + 1):
        pin_frame = find_validate_pin_frame(page)
        if pin_frame is None:
            logger.info("event=pin_stage stage=frame_wait attempt=%d", attempt)
            if attempt < _PIN_RENDER_ATTEMPTS:
                page.wait_for_timeout(_PIN_RENDER_RETRY_DELAY_MS)
                continue
            raise PinOcrError("当前浏览器尚未进入 validate_pin.jsp。")

        # 1. 优先尝试使用 Playwright 原生 Locator 进行高精度按键点击与提交
        if _try_click_pin_digits_by_locator(pin_frame, list(clean_pin)):
            if _try_submit_pin_by_locator(pin_frame):
                logger.info("event=pin_stage stage=locator_direct_submitted sequence=%d", len(clean_pin))
                return pin_frame.url

        body = pin_frame.locator("body")
        try:
            body.wait_for(state="visible", timeout=3_000)
            screenshot = body.screenshot(timeout=15_000)
        except Exception as exc:
            logger.info(
                "event=pin_stage stage=screenshot_failed attempt=%d exception=%s",
                attempt,
                type(exc).__name__,
            )
            if attempt >= _PIN_RENDER_ATTEMPTS:
                raise PinOcrError("PIN 页面截图失败。") from exc
            page.wait_for_timeout(_PIN_RENDER_RETRY_DELAY_MS)
            continue

        css_scale_x, css_scale_y = _get_css_click_scale(body, pin_frame, screenshot)
        processed_screenshot, eff_scale = _preprocess_pin_image(screenshot, scale=2.0)
        with tempfile.TemporaryDirectory(prefix="ctb988-pin-") as temp_dir:
            screenshot_path = Path(temp_dir) / "pin-page.png"
            screenshot_path.write_bytes(processed_screenshot)
            if reader is None:
                try:
                    from .ocr_reader import get_en_reader
                    reader = get_en_reader()
                except Exception as exc:
                    logger.error(
                        "event=pin_stage stage=ocr_reader_failed exception=%s",
                        type(exc).__name__,
                    )
                    raise PinOcrError("PIN OCR 初始化失败。") from exc
            try:
                results = reader.readtext(str(screenshot_path))
            except Exception as exc:
                logger.info(
                    "event=pin_stage stage=ocr_failed attempt=%d exception=%s",
                    attempt,
                    type(exc).__name__,
                )
                if attempt >= _PIN_RENDER_ATTEMPTS:
                    raise PinOcrError("PIN OCR 识别失败。") from exc
                page.wait_for_timeout(_PIN_RENDER_RETRY_DELAY_MS)
                continue

        digit_targets = {}
        for d in set(clean_pin):
            target = select_digit_target(results, d, scale=eff_scale)
            if target is not None:
                digit_targets[d] = target

        submit_target = select_submit_target(results, scale=eff_scale)

        if all(d in digit_targets for d in set(clean_pin)):
            logger.info("event=pin_stage stage=targets_ready attempt=%d", attempt)
            break

        logger.info("event=pin_stage stage=targets_incomplete attempt=%d", attempt)
        if attempt < _PIN_RENDER_ATTEMPTS:
            page.wait_for_timeout(_PIN_RENDER_RETRY_DELAY_MS)

    if not all(d in digit_targets for d in set(clean_pin)) or pin_frame is None or body is None:
        raise PinOcrError("OCR 没有定位到 PIN 码中的全部数字。")

    try:
        for d in clean_pin:
            target = digit_targets[d]
            body.click(position={"x": target.x * css_scale_x, "y": target.y * css_scale_y})
            time.sleep(0.15)
    except Exception as exc:
        logger.error(
            "event=pin_stage stage=sequence_click_failed exception=%s",
            type(exc).__name__,
        )
        raise PinOcrError("PIN 数字键点击失败。") from exc

    try:
        entered = pin_frame.evaluate(
            """(expectedLength) => {
                const inputs = Array.from(document.querySelectorAll('input'));
                const hasValue = inputs.some((input) => (input.value || '').length === expectedLength);
                if (hasValue) return true;
                const dots = document.querySelectorAll('.pin-dot, [data-dot], .pin-char');
                return dots.length >= expectedLength;
            }""",
            len(clean_pin),
        )
    except Exception:
        entered = True

    if not entered:
        logger.info("event=pin_stage stage=trigger_dom_fallback_sequence")
        _dom_digit_click_fallback(pin_frame, list(clean_pin))

    submitted = False
    # 双保险 1：若 OCR 定位到了 Submit 按键坐标，直接点击
    if submit_target is not None:
        try:
            body.click(position={"x": submit_target.x * css_scale_x, "y": submit_target.y * css_scale_y})
            submitted = True
            time.sleep(0.3)
        except Exception:
            pass

    # 双保险 2：若 DOM 中有明确按钮，触发 DOM 点击
    try:
        dom_submitted = pin_frame.evaluate(
            """() => {
                const controls = Array.from(document.querySelectorAll(
                    'button, input[type="button"], input[type="submit"], a, [onclick], td, div, span'
                ));
                const submit = controls.find((control) => {
                    const label = `${control.textContent || ''} ${control.value || ''}`.trim();
                    return /^(submit|提交)$/i.test(label) || /submit|提交/i.test(label);
                });
                if (!submit) return false;
                submit.click();
                return true;
            }"""
        )
        submitted = submitted or dom_submitted
    except Exception as exc:
        logger.error(
            "event=pin_stage stage=submit_failed exception=%s", type(exc).__name__
        )

    if not submitted:
        try:
            pin_frame.evaluate("() => { const f = document.querySelector('form'); if (f) f.submit(); }")
            submitted = True
        except Exception:
            pass

    if not submitted:
        raise PinOcrError("没有找到 PIN 提交按钮。")

    return pin_frame.url
