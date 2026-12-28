"""Clean ctb988 browser login workflow."""

import os
from importlib import import_module
from pathlib import Path

_bundled_browsers = Path(__file__).resolve().parent.parent / "ms-playwright"
if not os.environ.get("PLAYWRIGHT_BROWSERS_PATH") and _bundled_browsers.is_dir():
    os.environ["PLAYWRIGHT_BROWSERS_PATH"] = str(_bundled_browsers)

if not os.environ.get("SSL_CERT_FILE"):
    _ca = ""
    try:
        import certifi as _certifi
        _ca = _certifi.where() or ""
    except Exception:
        _ca = ""
    if not _ca or not Path(_ca).is_file():
        _fallback_ca = Path(__file__).resolve().parent.parent / ".venv" / "Lib" / "site-packages" / "certifi" / "cacert.pem"
        if _fallback_ca.is_file():
            _ca = str(_fallback_ca)
    if _ca and Path(_ca).is_file():
        os.environ["SSL_CERT_FILE"] = _ca

# A protocol-only read must not pay for browser/OCR imports on every worker
# start. Public package imports still load their original implementation on use.
_exports = {
    "announcement_ocr": ("AnnouncementOcrError", "click_proceed_by_ocr"),
    "captcha": ("CaptchaRecognitionError",),
    "pin_ocr": ("PinOcrError", "submit_pin_sequence_by_ocr", "submit_repeated_digit_pin_by_ocr"),
    "player_markdown": ("PlayerMarkdownError", "collect_player_page_structure",
                        "export_player_page_to_markdown", "render_player_page_markdown"),
    "player_visible_ocr": ("VisiblePlayerMarkdown", "PlayerVisibleOcrError", "VisibleOcrReport",
                           "clean_player_markdown_with_ocr", "collect_visible_player_markdown",
                           "render_visible_player_markdown", "text_supported_by_ocr"),
    "popup_ocr": ("PopupOcrError", "close_player_popup_by_ocr"),
    "terms_ocr": ("TermsOcrError", "click_agree_by_ocr"),
    "workflow": ("LoginWorkflow",),
    "config": ("LoginConfig",),
    "result": ("LoginResult", "LoginStatus", "find_validate_pin_url"),
    "fast_protocol": ("protocol_login", "extract_member_history_url_via_protocol",
                      "extract_downline_members_via_protocol", "compute_login_hashes"),
}
_export_modules = {name: module for module, names in _exports.items() for name in names}


def __getattr__(name):
    module = _export_modules.get(name)
    if module is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    value = getattr(import_module(f".{module}", __name__), name)
    globals()[name] = value
    return value

__all__ = [
    "AnnouncementOcrError",
    "CaptchaRecognitionError",
    "LoginConfig",
    "LoginResult",
    "LoginStatus",
    "LoginWorkflow",
    "PinOcrError",
    "PlayerMarkdownError",
    "PlayerVisibleOcrError",
    "PopupOcrError",
    "TermsOcrError",
    "VisibleOcrReport",
    "VisiblePlayerMarkdown",
    "click_agree_by_ocr",
    "click_proceed_by_ocr",
    "clean_player_markdown_with_ocr",
    "collect_visible_player_markdown",
    "collect_player_page_structure",
    "close_player_popup_by_ocr",
    "export_player_page_to_markdown",
    "find_validate_pin_url",
    "render_player_page_markdown",
    "render_visible_player_markdown",
    "submit_pin_sequence_by_ocr",
    "submit_repeated_digit_pin_by_ocr",
    "text_supported_by_ocr",
]
