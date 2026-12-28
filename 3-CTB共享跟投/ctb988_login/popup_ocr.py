from __future__ import annotations

import re
import time
from dataclasses import dataclass
from enum import Enum
from io import BytesIO
from math import sqrt
from typing import Iterable, Optional, Sequence
from urllib.parse import urlsplit

import numpy as np
from PIL import Image, ImageOps
from playwright.sync_api import BrowserContext, Frame

from .developer_logging import get_logger


logger = get_logger("popup_ocr")


class PopupStage(str, Enum):
    PRECONDITION = "precondition"
    POPUP_WAIT = "popup_wait"
    SCREENSHOT = "screenshot"
    OCR = "ocr"
    RED_DETECTION = "red_detection"
    TARGET_SELECTION = "target_selection"
    SAFETY_CHECK = "safety_check"
    CLICK = "click"
    CLOSE_WAIT = "close_wait"


class PopupReasonCode(str, Enum):
    PLAYER_PAGE_NOT_READY = "player_page_not_ready"
    SCREENSHOT_FAILED = "screenshot_failed"
    SCREENSHOT_DECODE_FAILED = "screenshot_decode_failed"
    INVALID_POPUP_DIMENSIONS = "invalid_popup_dimensions"
    OCR_READER_FAILED = "ocr_reader_failed"
    CANDIDATE_READTEXT_FAILED = "candidate_readtext_failed"
    CONTRAST_READTEXT_FAILED = "contrast_readtext_failed"
    CANDIDATE_RECOGNIZE_FAILED = "candidate_recognize_failed"
    RED_REGION_DETECTION_FAILED = "red_region_detection_failed"
    RED_CANDIDATE_OCR_FAILED = "red_candidate_ocr_failed"
    NO_CONFIRMED_TARGET = "no_confirmed_target"
    SAFE_CONTROL_CHECK_FAILED = "safe_control_check_failed"
    SAFE_CONTROL_NOT_FOUND = "safe_control_not_found"
    CLICK_FAILED = "click_failed"
    POPUP_STILL_VISIBLE = "popup_still_visible"


def _log_failure(
    stage: PopupStage,
    reason_code: PopupReasonCode,
    *,
    attempt: Optional[int] = None,
) -> None:
    if attempt is None:
        logger.info(
            "event=popup_failure stage=%s reason_code=%s",
            stage.value,
            reason_code.value,
        )
        return
    logger.info(
        "event=popup_failure attempt=%d stage=%s reason_code=%s",
        attempt,
        stage.value,
        reason_code.value,
    )


class PopupOcrError(RuntimeError):
    pass


@dataclass(frozen=True)
class OcrCloseTarget:
    x: float
    y: float
    confidence: float
    area: float


@dataclass(frozen=True)
class RedCloseRegion:
    left: int
    top: int
    right: int
    bottom: int

    @property
    def width(self) -> int:
        return self.right - self.left

    @property
    def height(self) -> int:
        return self.bottom - self.top

    @property
    def center(self) -> tuple[float, float]:
        return ((self.left + self.right) / 2, (self.top + self.bottom) / 2)


def find_red_close_regions(image: Image.Image) -> list[RedCloseRegion]:
    """找出弹窗右上区域中近似圆形的红色候选，供 OCR 单独确认。"""

    import cv2
    rgb = np.asarray(image.convert("RGB"))
    red = rgb[:, :, 0]
    green = rgb[:, :, 1]
    blue = rgb[:, :, 2]
    mask = (
        (red >= 140)
        & (red.astype(np.float32) >= green.astype(np.float32) * 1.35)
        & (red.astype(np.float32) >= blue.astype(np.float32) * 1.2)
    ).astype(np.uint8) * 255

    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    minimum_side = max(12, int(min(image.size) * 0.025))
    candidates: list[tuple[float, RedCloseRegion]] = []
    for contour in contours:
        x, y, width, height = cv2.boundingRect(contour)
        if width < minimum_side or height < minimum_side:
            continue
        center_x = x + width / 2
        center_y = y + height / 2
        if center_x < image.width * 0.55 or center_y > image.height * 0.35:
            continue
        aspect_ratio = width / height
        if not 0.65 <= aspect_ratio <= 1.45:
            continue
        contour_area = float(cv2.contourArea(contour))
        if contour_area / (width * height) < 0.18:
            continue
        candidates.append(
            (
                contour_area,
                RedCloseRegion(x, y, x + width, y + height),
            )
        )

    candidates.sort(key=lambda item: item[0], reverse=True)
    return [region for _, region in candidates]


def _candidate_crop(image: Image.Image, region: RedCloseRegion) -> Image.Image:
    margin = max(8, int(max(region.width, region.height) * 0.18))
    left = max(0, region.left - margin)
    top = max(0, region.top - margin)
    right = min(image.width, region.right + margin)
    bottom = min(image.height, region.bottom + margin)
    return image.crop((left, top, right, bottom)).convert("RGB")


def _prepare_original_candidate(
    image: Image.Image,
    region: RedCloseRegion,
) -> Image.Image:
    crop = _candidate_crop(image, region)
    scale = max(3, int(320 / max(crop.size)))
    crop = crop.resize((crop.width * scale, crop.height * scale))
    return ImageOps.expand(crop, border=120, fill="white")


def _prepare_high_contrast_candidate(
    image: Image.Image,
    region: RedCloseRegion,
) -> Image.Image:
    """Extract light strokes inside a confirmed red candidate onto white."""

    left = max(0, region.left)
    top = max(0, region.top)
    right = min(image.width, region.right)
    bottom = min(image.height, region.bottom)
    crop = np.asarray(image.convert("RGB").crop((left, top, right, bottom)))
    if crop.size == 0:
        return Image.new("L", (1, 1), "white")

    height, width = crop.shape[:2]
    yy, xx = np.ogrid[:height, :width]
    radius_x = max(width / 2, 1)
    radius_y = max(height / 2, 1)
    ellipse = (
        ((xx - (width - 1) / 2) / radius_x) ** 2
        + ((yy - (height - 1) / 2) / radius_y) ** 2
        <= 1.0
    )
    red = crop[:, :, 0]
    green = crop[:, :, 1]
    blue = crop[:, :, 2]
    light_strokes = (
        ellipse
        & (red >= 175)
        & (green >= 145)
        & (blue >= 145)
    )
    binary = np.full((height, width), 255, dtype=np.uint8)
    binary[light_strokes] = 0
    prepared = Image.fromarray(binary)
    scale = max(4, int(320 / max(prepared.size)))
    prepared = prepared.resize(
        (prepared.width * scale, prepared.height * scale),
        Image.Resampling.NEAREST,
    )
    return ImageOps.expand(prepared, border=120, fill="white")


def _results_confirm_x(results: Iterable[object]) -> bool:
    for item in results:
        if isinstance(item, str):
            text = item
        elif isinstance(item, Sequence) and not isinstance(item, (str, bytes)):
            if len(item) >= 2 and isinstance(item[1], str):
                text = item[1]
            elif len(item) == 1 and isinstance(item[0], str):
                text = item[0]
            else:
                continue
        else:
            continue
        normalized = re.sub(r"[^a-z]", "", text.lower())
        if re.fullmatch(r"x+", normalized) and len(normalized) <= 2:
            return True
    return False


def _ocr_confirms_x(
    reader: object,
    image: Image.Image,
    region: RedCloseRegion,
    *,
    attempt: Optional[int] = None,
) -> bool:
    """Use strict OCR routes only after red-region detection has succeeded."""

    original = _prepare_original_candidate(image, region)
    contrast = _prepare_high_contrast_candidate(image, region)

    try:
        if _results_confirm_x(
            reader.readtext(np.asarray(original), allowlist="Xx")
        ):
            return True
    except Exception:
        _log_failure(
            PopupStage.OCR,
            PopupReasonCode.CANDIDATE_READTEXT_FAILED,
            attempt=attempt,
        )

    try:
        if _results_confirm_x(
            reader.readtext(np.asarray(contrast), allowlist="Xx")
        ):
            return True
    except Exception:
        _log_failure(
            PopupStage.OCR,
            PopupReasonCode.CONTRAST_READTEXT_FAILED,
            attempt=attempt,
        )

    recognize = getattr(reader, "recognize", None)
    if not callable(recognize):
        return False
    try:
        return _results_confirm_x(
            recognize(
                np.asarray(contrast),
                allowlist="Xx",
                detail=1,
                paragraph=False,
            )
        )
    except Exception:
        _log_failure(
            PopupStage.OCR,
            PopupReasonCode.CANDIDATE_RECOGNIZE_FAILED,
            attempt=attempt,
        )
        return False


def select_popup_close_target(
    results: Iterable[Sequence[object]],
    *,
    image_width: float,
    image_height: float,
) -> Optional[OcrCloseTarget]:
    """选择弹窗右上区域中 OCR 文本精确为 X 的最大候选。"""

    if image_width <= 0 or image_height <= 0:
        raise ValueError("截图尺寸必须大于 0。")

    candidates: list[OcrCloseTarget] = []
    for item in results:
        if len(item) < 3:
            continue
        normalized = re.sub(r"[^a-z]", "", str(item[1]).lower())
        if normalized != "x":
            continue
        try:
            points = [(float(point[0]), float(point[1])) for point in item[0]]
            xs = [point[0] for point in points]
            ys = [point[1] for point in points]
            x = (min(xs) + max(xs)) / 2
            y = (min(ys) + max(ys)) / 2
            area = (max(xs) - min(xs)) * (max(ys) - min(ys))
            if x < image_width * 0.55 or y > image_height * 0.35:
                continue
            candidates.append(
                OcrCloseTarget(
                    x=x,
                    y=y,
                    confidence=float(item[2]),
                    area=area,
                )
            )
        except (TypeError, ValueError, IndexError):
            continue

    if not candidates:
        return None
    return max(candidates, key=lambda target: (target.area, target.confidence))


def looks_like_red_close_button(image: Image.Image, target: OcrCloseTarget) -> bool:
    """检查 X 周围是否具有红色关闭按钮的明显色彩特征。"""

    rgb = image.convert("RGB")
    radius = max(12, int(sqrt(max(target.area, 1)) * 0.9))
    left = max(0, int(target.x) - radius)
    top = max(0, int(target.y) - radius)
    right = min(rgb.width, int(target.x) + radius)
    bottom = min(rgb.height, int(target.y) + radius)
    crop = rgb.crop((left, top, right, bottom))
    pixels = list(crop.getdata())
    if not pixels:
        return False
    red_pixels = sum(
        1
        for red, green, blue in pixels
        if red >= 140 and red >= green * 1.35 and red >= blue * 1.2
    )
    return red_pixels / len(pixels) >= 0.12


def _path_ends_with(url: str, expected_path: str) -> bool:
    return urlsplit(url or "").path.rstrip("/").lower().endswith(expected_path)


def find_popup_frame(context: BrowserContext) -> Optional[Frame]:
    for page in context.pages:
        for frame in page.frames:
            if _path_ends_with(frame.url, "/member/popup_announcement.jsp"):
                return frame
    return None


def _frame_is_visible(frame: Frame) -> bool:
    try:
        return frame.frame_element().is_visible()
    except Exception:
        return False


def _yield_to_playwright(context: BrowserContext, milliseconds: int = 250) -> None:
    pages = context.pages
    if pages:
        try:
            pages[0].wait_for_timeout(milliseconds)
            return
        except Exception:
            pass
    time.sleep(milliseconds / 1000)


def wait_for_visible_popup_frame(
    context: BrowserContext,
    *,
    timeout_seconds: float = 10.0,
) -> Optional[Frame]:
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        frame = find_popup_frame(context)
        if frame is not None and _frame_is_visible(frame):
            return frame
        _yield_to_playwright(context)
    return None


def _is_safe_close_control(
    frame: Frame,
    *,
    x: float,
    y: float,
    body_width: float,
    body_height: float,
) -> bool:
    """确认 OCR 坐标位于弹窗右上角的可点击关闭控件。"""

    return bool(
        frame.evaluate(
            r"""({x, y, bodyWidth, bodyHeight}) => {
                if (x < bodyWidth * 0.55 || y > bodyHeight * 0.35) return false;
                const body = document.body;
                if (!body) return false;
                const rect = body.getBoundingClientRect();
                const element = document.elementFromPoint(rect.left + x, rect.top + y);
                const control = element && element.closest(
                    'a, button, input, [role="button"], [onclick]'
                );
                if (!control) return false;

                const image = control.querySelector('img');
                const evidence = [
                    control.innerText,
                    control.value,
                    control.getAttribute('aria-label'),
                    control.getAttribute('title'),
                    control.id,
                    control.className,
                    image && image.getAttribute('alt'),
                    image && image.getAttribute('title'),
                    image && image.getAttribute('src')
                ].filter(Boolean).join(' ').toLowerCase();
                if (/close|关闭/.test(evidence)) return true;

                if (control.tagName.toLowerCase() !== 'a') return false;
                const destination = new URL(control.href, location.href);
                return destination.origin === location.origin
                    && destination.pathname === location.pathname
                    && destination.hash === '#';
            }""",
            {
                "x": x,
                "y": y,
                "bodyWidth": body_width,
                "bodyHeight": body_height,
            },
        )
    )


def close_player_popup_by_ocr(
    context: BrowserContext,
    *,
    popup_wait_seconds: float = 10.0,
    detection_timeout_seconds: float = 8.0,
    retry_interval_seconds: float = 0.5,
    close_timeout_seconds: float = 10.0,
) -> bool:
    """在 playerhk.jsp 中 OCR 定位广告 X，并用鼠标左键关闭。"""

    if not any(
        _path_ends_with(frame.url, "/playerhk.jsp")
        for page in context.pages
        for frame in page.frames
    ):
        _log_failure(PopupStage.PRECONDITION, PopupReasonCode.PLAYER_PAGE_NOT_READY)
        raise PopupOcrError("当前浏览器尚未进入 playerhk.jsp。")

    popup_frame = wait_for_visible_popup_frame(
        context,
        timeout_seconds=popup_wait_seconds,
    )
    if popup_frame is None:
        logger.info("event=popup_absent")
        return False
    logger.info("event=popup_visible")

    body = popup_frame.locator("body")
    try:
        from .ocr_reader import get_en_reader

        reader = get_en_reader()
    except Exception:
        _log_failure(PopupStage.OCR, PopupReasonCode.OCR_READER_FAILED)
        raise

    detection_deadline = time.monotonic() + max(0.0, detection_timeout_seconds)
    attempt = 0
    safe_target: Optional[tuple[float, float]] = None
    bounding_box: dict[str, float]
    while True:
        attempt += 1
        try:
            bounding_box = body.bounding_box()
            screenshot = body.screenshot(timeout=15_000)
        except Exception:
            _log_failure(
                PopupStage.SCREENSHOT,
                PopupReasonCode.SCREENSHOT_FAILED,
                attempt=attempt,
            )
            raise
        if not bounding_box or bounding_box["width"] <= 0 or bounding_box["height"] <= 0:
            _log_failure(
                PopupStage.SCREENSHOT,
                PopupReasonCode.INVALID_POPUP_DIMENSIONS,
                attempt=attempt,
            )
            raise PopupOcrError("无法取得广告弹窗的可见尺寸。")

        try:
            with Image.open(BytesIO(screenshot)) as image:
                screenshot_image = image.convert("RGB")
                image_width, image_height = screenshot_image.size
        except Exception:
            _log_failure(
                PopupStage.SCREENSHOT,
                PopupReasonCode.SCREENSHOT_DECODE_FAILED,
                attempt=attempt,
            )
            raise
        logger.info(
            "event=screenshot_ready attempt=%d bytes=%d width=%d height=%d",
            attempt,
            len(screenshot),
            image_width,
            image_height,
        )

        try:
            results = reader.readtext(np.asarray(screenshot_image), allowlist="Xx")
        except Exception:
            _log_failure(
                PopupStage.OCR,
                PopupReasonCode.OCR_READER_FAILED,
                attempt=attempt,
            )
            raise

        targets = []
        direct_targets = 0
        direct_target = select_popup_close_target(
            results,
            image_width=image_width,
            image_height=image_height,
        )
        if direct_target is not None and looks_like_red_close_button(
            screenshot_image, direct_target
        ):
            targets.append(direct_target)
            direct_targets = 1

        try:
            red_regions = find_red_close_regions(screenshot_image)
        except Exception:
            _log_failure(
                PopupStage.RED_DETECTION,
                PopupReasonCode.RED_REGION_DETECTION_FAILED,
                attempt=attempt,
            )
            raise

        for region in red_regions:
            try:
                confirmed = _ocr_confirms_x(
                    reader,
                    screenshot_image,
                    region,
                    attempt=attempt,
                )
            except Exception:
                _log_failure(
                    PopupStage.OCR,
                    PopupReasonCode.RED_CANDIDATE_OCR_FAILED,
                    attempt=attempt,
                )
                raise
            if confirmed:
                center_x, center_y = region.center
                targets.append(
                    OcrCloseTarget(
                        x=center_x,
                        y=center_y,
                        confidence=1.0,
                        area=region.width * region.height,
                    )
                )

        logger.info(
            "event=target_counts attempt=%d direct_targets=%d red_regions=%d confirmed_targets=%d",
            attempt,
            direct_targets,
            len(red_regions),
            len(targets),
        )

        retry_stage = PopupStage.TARGET_SELECTION
        retry_reason = PopupReasonCode.NO_CONFIRMED_TARGET
        safe_target = None
        if targets:
            retry_stage = PopupStage.SAFETY_CHECK
            retry_reason = PopupReasonCode.SAFE_CONTROL_NOT_FOUND
            for target in targets:
                x = target.x * bounding_box["width"] / image_width
                y = target.y * bounding_box["height"] / image_height
                try:
                    safe = _is_safe_close_control(
                        popup_frame,
                        x=x,
                        y=y,
                        body_width=bounding_box["width"],
                        body_height=bounding_box["height"],
                    )
                except Exception:
                    _log_failure(
                        PopupStage.SAFETY_CHECK,
                        PopupReasonCode.SAFE_CONTROL_CHECK_FAILED,
                        attempt=attempt,
                    )
                    raise
                if safe:
                    safe_target = (x, y)
                    break

        logger.info(
            "event=safe_target_found attempt=%d value=%s",
            attempt,
            safe_target is not None,
        )
        if safe_target is not None:
            break

        if time.monotonic() >= detection_deadline:
            _log_failure(
                retry_stage,
                retry_reason,
                attempt=attempt,
            )
            if retry_reason is PopupReasonCode.NO_CONFIRMED_TARGET:
                raise PopupOcrError(
                    "广告弹窗右上区域没有找到经 OCR 确认的红色 X，本次没有点击。"
                )
            raise PopupOcrError(
                "OCR 的红色 X 未落在安全的广告关闭控件上，本次没有点击。"
            )

        logger.info(
            "event=popup_retry attempt=%d stage=%s reason_code=%s",
            attempt,
            retry_stage.value,
            retry_reason.value,
        )
        _yield_to_playwright(
            context,
            milliseconds=max(0, int(retry_interval_seconds * 1000)),
        )

    x, y = safe_target

    try:
        logger.info("event=click_sent attempt=%d", attempt)
        body.click(position={"x": x, "y": y}, button="left")
    except Exception:
        _log_failure(PopupStage.CLICK, PopupReasonCode.CLICK_FAILED)
        raise

    deadline = time.monotonic() + close_timeout_seconds
    while time.monotonic() < deadline:
        current = find_popup_frame(context)
        if current is None or not _frame_is_visible(current):
            logger.info("event=popup_closed attempt=%d", attempt)
            return True
        _yield_to_playwright(context)

    _log_failure(PopupStage.CLOSE_WAIT, PopupReasonCode.POPUP_STILL_VISIBLE)
    raise PopupOcrError("点击 X 后广告弹窗仍然可见。")
