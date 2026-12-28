from __future__ import annotations

import re
import tempfile
from io import BytesIO
from pathlib import Path
from typing import Iterable, Optional, Sequence

from PIL import Image, ImageFilter


class CaptchaRecognitionError(RuntimeError):
    pass


def select_numeric_code(results: Iterable[Sequence[object]]) -> Optional[str]:
    """保留原流程的选择规则：优先高置信度的 4+ 位数字，再接受 3+ 位。"""

    parsed: list[tuple[str, float]] = []
    for item in results:
        if len(item) < 3:
            continue
        digits = re.sub(r"[^0-9]", "", str(item[1]))
        try:
            confidence = float(item[2])
        except (TypeError, ValueError):
            confidence = 0.0
        parsed.append((digits, confidence))

    preferred = [(digits, confidence) for digits, confidence in parsed if len(digits) >= 4]
    if preferred:
        return max(preferred, key=lambda candidate: candidate[1])[0]

    for digits, _ in parsed:
        if len(digits) >= 3:
            return digits
    return None


_dddd_ocr_instance = None


def _get_dddd_ocr():
    global _dddd_ocr_instance
    if _dddd_ocr_instance is None:
        try:
            import ddddocr
            _dddd_ocr_instance = ddddocr.DdddOcr(show_ad=False)
        except Exception:
            _dddd_ocr_instance = False
    return _dddd_ocr_instance if _dddd_ocr_instance is not False else None


def warm_captcha_ocr() -> bool:
    """预热验证码识别模型（可在后台线程调用）；失败不影响登录。"""
    try:
        return _get_dddd_ocr() is not None
    except Exception:
        return False


def recognize_captcha(image_bytes: bytes) -> str:
    """Use the app-owned warm helper when available; retain standalone OCR."""
    from .captcha_service import recognize_shared
    code = recognize_shared(image_bytes)
    if code is not None:
        return code
    return recognize_captcha_local(image_bytes)


def recognize_captcha_local(image_bytes: bytes) -> str:
    """Retain the existing recognition rules, including the EasyOCR fallback."""

    # 1. 尝试毫秒级高速识别通道
    ocr = _get_dddd_ocr()
    if ocr is not None:
        try:
            raw_res = ocr.classification(image_bytes)
            digits = re.sub(r"[^0-9]", "", str(raw_res or ""))
            if len(digits) >= 4:
                return digits
            # 常见字符微调映射 (如字母误识为数字)
            fixed_res = (
                str(raw_res or "")
                .replace("O", "0").replace("o", "0")
                .replace("I", "1").replace("l", "1").replace("i", "1")
                .replace("Z", "2").replace("z", "2")
                .replace("S", "5").replace("s", "5")
                .replace("b", "6")
            )
            fixed_digits = re.sub(r"[^0-9]", "", fixed_res)
            if len(fixed_digits) >= 4:
                return fixed_digits
        except Exception:
            pass

    # 2. 灰度、放大、模糊、锐化后先用 ddddocr 二次识别，若安装了 EasyOCR 再作为最终回退
    image = Image.open(BytesIO(image_bytes)).convert("L")
    width, height = image.size
    image = image.resize((width * 3, height * 3), Image.LANCZOS)
    image = image.filter(ImageFilter.GaussianBlur(0.8))
    image = image.filter(
        ImageFilter.UnsharpMask(radius=1.2, percent=150, threshold=2)
    )

    if ocr is not None:
        try:
            enh_buf = BytesIO()
            image.save(enh_buf, format="PNG")
            raw_enh = ocr.classification(enh_buf.getvalue())
            fixed_enh = (
                str(raw_enh or "")
                .replace("O", "0").replace("o", "0")
                .replace("I", "1").replace("l", "1").replace("i", "1")
                .replace("Z", "2").replace("z", "2")
                .replace("S", "5").replace("s", "5")
                .replace("b", "6")
            )
            enh_digits = re.sub(r"[^0-9]", "", fixed_enh)
            if len(enh_digits) >= 4:
                return enh_digits
        except Exception:
            pass

    try:
        from .ocr_reader import get_en_reader
        with tempfile.TemporaryDirectory(prefix="ctb988-captcha-") as temp_dir:
            enhanced_path = Path(temp_dir) / "captcha-enhanced.png"
            image.save(enhanced_path)
            reader = get_en_reader()
            results = reader.readtext(str(enhanced_path))
        code = select_numeric_code(results)
    except ImportError:
        code = ""
    if not code:
        raise CaptchaRecognitionError("未能识别出有效验证码，本次不会提交表单。")
    return code

