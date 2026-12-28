from __future__ import annotations

import logging
import time
from contextlib import contextmanager
import os
from datetime import datetime
from pathlib import Path
from typing import Optional
from urllib.parse import urlsplit


LOGGER_NAME = "ctb988_login"
_base_logger = logging.getLogger(LOGGER_NAME)
_base_logger.addHandler(logging.NullHandler())
_base_logger.propagate = False


def safe_url(url: str) -> str:
    """Return only origin and path so query values never enter debug logs."""

    parts = urlsplit(url or "")
    if not parts.scheme or not parts.netloc:
        return parts.path or "about:blank"
    authority = parts.netloc.rsplit("@", 1)[-1]
    return f"{parts.scheme}://{authority}{parts.path or '/'}"


def configure_developer_logging(log_file: Optional[Path] = None) -> Path:
    """Enable a private local debug log and return its resolved path."""

    output = log_file or Path("logs") / (
        "developer-" + datetime.now().strftime("%Y%m%d-%H%M%S") + ".log"
    )
    output = output.expanduser().resolve()
    output.parent.mkdir(parents=True, exist_ok=True)

    handler = logging.FileHandler(output, encoding="utf-8")
    handler.setFormatter(
        logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s")
    )

    logger = logging.getLogger(LOGGER_NAME)
    for existing_handler in logger.handlers[:]:
        existing_handler.close()
        logger.removeHandler(existing_handler)
    logger.addHandler(handler)
    logger.setLevel(logging.DEBUG)
    logger.propagate = False

    try:
        os.chmod(output, 0o600)
    except OSError:
        logger.warning("event=log_permission_update_failed")

    logger.info("event=developer_mode_enabled pid=%s", os.getpid())
    return output


def get_logger(component: str) -> logging.Logger:
    root = logging.getLogger(LOGGER_NAME)
    if not root.handlers:
        root.addHandler(logging.NullHandler())
    root.propagate = False
    return logging.getLogger(f"{LOGGER_NAME}.{component}")


@contextmanager
def diagnostic_stage(logger: logging.Logger, stage: str):
    """Use fixed internal stage names only; never log exception text or payloads."""
    started = time.monotonic()
    logger.info("event=diagnostic_stage stage=%s state=started", stage)
    try:
        yield
    except Exception as exc:
        logger.info(
            "event=diagnostic_stage stage=%s state=failed exception=%s duration_ms=%d",
            stage, type(exc).__name__, int((time.monotonic() - started) * 1000),
        )
        raise
    else:
        logger.info(
            "event=diagnostic_stage stage=%s state=success duration_ms=%d",
            stage, int((time.monotonic() - started) * 1000),
        )
