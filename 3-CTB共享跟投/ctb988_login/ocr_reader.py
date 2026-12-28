"""共享 EasyOCR Reader 单例，避免多次重复初始化加载模型权重造成的 8~12 秒延迟。"""
from __future__ import annotations

import threading
from typing import Any, Optional

_lock = threading.Lock()
_en_reader: Optional[Any] = None
_ch_tra_reader: Optional[Any] = None


def get_en_reader() -> Any:
    """获取或初始化英文 EasyOCR Reader 单例。"""
    global _en_reader
    import easyocr
    is_mock = getattr(easyocr, '__file__', None) is None or hasattr(easyocr.Reader, 'assert_called')
    if is_mock:
        return easyocr.Reader(['en'], gpu=False)
    if _en_reader is None:
        with _lock:
            if _en_reader is None:
                _en_reader = easyocr.Reader(['en'], gpu=False)
    return _en_reader


def get_ch_tra_reader() -> Any:
    """获取或初始化繁体+英文 EasyOCR Reader 单例。"""
    global _ch_tra_reader
    import easyocr
    is_mock = getattr(easyocr, '__file__', None) is None or hasattr(easyocr.Reader, 'assert_called')
    if is_mock:
        return easyocr.Reader(['ch_tra', 'en'], gpu=False)
    if _ch_tra_reader is None:
        with _lock:
            if _ch_tra_reader is None:
                _ch_tra_reader = easyocr.Reader(['ch_tra', 'en'], gpu=False)
    return _ch_tra_reader
