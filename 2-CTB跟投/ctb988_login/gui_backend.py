"""Line-delimited JSON worker used by the local Electron GUI.

The worker deliberately exposes no browser controls.  It runs the existing
full flow in a headless Playwright context and returns only progress metadata
plus the final read-only Markdown text.
"""

from __future__ import annotations

import json
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Mapping

from .developer_logging import configure_developer_logging, get_logger, safe_url
from .full_flow import authenticate_fast, fast_login_to_player
from .player_markdown import export_player_page_to_markdown
from .player_visible_ocr import clean_player_markdown_with_ocr
from .workflow import LoginWorkflow

if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
if hasattr(sys.stderr, "reconfigure"):
    try:
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

logger = get_logger("gui_backend")


Emit = Callable[[Mapping[str, Any]], None]


def _text(request: Mapping[str, Any], name: str) -> str:
    value = request.get(name)
    return value if isinstance(value, str) else ""


def allocate_gui_markdown_path(
    output_directory: str | Path = ".",
    *,
    now: datetime | None = None,
) -> Path:
    """Return a timestamp-only GUI output path that does not already exist."""

    directory = Path(output_directory).expanduser().resolve()
    directory.mkdir(parents=True, exist_ok=True)
    stamp = (now or datetime.now()).strftime("%Y%m%d-%H%M%S-%f")
    for index in range(10000):
        suffix = "" if index == 0 else f"-{index}"
        candidate = directory / f"playerhk-data-gui-{stamp}{suffix}.md"
        if not candidate.exists():
            return candidate
    raise FileExistsError("GUI Markdown 输出文件名耗尽。")


def run_flow_request(
    request: Mapping[str, Any],
    *,
    emit: Emit,
    workflow_factory: Callable[[], LoginWorkflow] = lambda: LoginWorkflow(headless=True),
    output_directory: str | Path = ".",
) -> None:
    """Run one GUI request; never include secret input in emitted events."""

    username = _text(request, "username").strip()
    password = _text(request, "password")
    pin = _text(request, "pin").strip()
    if not username or not password or not pin:
        raise ValueError("用户名、密码和 PIN 均不能为空。")
    if not pin.isdigit():
        raise ValueError("PIN 必须是数字。")

    emit({"type": "status", "stage": "starting"})
    flow_started = time.monotonic()
    logger.info("event=phase_started phase=login_to_player state=started")

    def progress(stage: str, url: str) -> None:
        emit({"type": "status", "stage": stage, "page": safe_url(url)})

    try:
        workflow = workflow_factory()
        authenticated = authenticate_fast(
            base_url=workflow.config.base_url,
            username=username,
            password=password,
            pin=pin,
        )
        with workflow:
            result = fast_login_to_player(
                workflow,
                authenticated=authenticated,
                progress=progress,
            )
            logger.info(
                "event=phase_completed phase=login_to_player state=completed duration_ms=%d",
                int((time.monotonic() - flow_started) * 1000),
            )
            emit({"type": "status", "stage": "collecting_visible_data"})
            export_started = time.monotonic()
            logger.info("event=phase_started phase=markdown_export state=started")
            output_path = allocate_gui_markdown_path(output_directory)
            raw_path = export_player_page_to_markdown(
                workflow.context,
                output_path,
                overwrite=False,
            )
            logger.info(
                "event=phase_completed phase=markdown_export state=completed duration_ms=%d",
                int((time.monotonic() - export_started) * 1000),
            )
            emit({"type": "status", "stage": "cleaning_visible_data"})
            clean_started = time.monotonic()
            logger.info("event=phase_started phase=visible_data_cleaning state=started")
            report = clean_player_markdown_with_ocr(workflow.context, raw_path)
            markdown = report.output_path.read_text(encoding="utf-8")
            logger.info(
                "event=phase_completed phase=visible_data_cleaning state=completed "
                "duration_ms=%d frames=%d ocr_lines=%d visible_tables=%d "
                "visible_form_fields=%d scrolled_frames=%d scroll_captures=%d",
                int((time.monotonic() - clean_started) * 1000),
                report.frames,
                report.ocr_lines,
                report.visible_tables,
                report.visible_form_fields,
                report.scrolled_frames,
                report.scroll_captures,
            )
            emit(
                {
                    "type": "result",
                    "stage": "player_ready",
                    "page": safe_url(result.final_url),
                    "markdown": markdown,
                    "stats": {
                        "frames": report.frames,
                        "ocr_lines": report.ocr_lines,
                        "visible_tables": report.visible_tables,
                        "visible_form_fields": report.visible_form_fields,
                        "scrolled_frames": report.scrolled_frames,
                        "scroll_captures": report.scroll_captures,
                    },
                }
            )
    finally:
        username = ""
        password = ""
        pin = ""


def _emit_json(payload: Mapping[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=True, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def main() -> int:
    for line in sys.stdin:
        request_started = time.monotonic()
        try:
            request = json.loads(line)
            if not isinstance(request, Mapping):
                raise ValueError("请求格式无效。")
            if request.get("action") != "run":
                raise ValueError("不支持的请求。")
            if request.get("developer_mode") is True:
                log_file = request.get("log_file")
                configured_path = Path(log_file) if isinstance(log_file, str) and log_file else None
                configure_developer_logging(configured_path)
                logger.info("event=request_received phase=gui_worker state=started")
            run_flow_request(request, emit=_emit_json)
            logger.info(
                "event=request_completed phase=gui_worker state=completed duration_ms=%d",
                int((time.monotonic() - request_started) * 1000),
            )
        except Exception as exc:
            # The UI receives only an exception class.  Details stay out of the
            # protocol and developer logs to avoid leaking page data or input.
            logger.error(
                "event=worker_failed exception=%s duration_ms=%d",
                type(exc).__name__,
                int((time.monotonic() - request_started) * 1000),
            )
            _emit_json({"type": "error", "errorType": type(exc).__name__})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
