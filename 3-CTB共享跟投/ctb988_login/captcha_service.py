"""App-owned loopback OCR helper; no website access or account credentials."""
from __future__ import annotations

import base64
import contextlib
import hmac
import io
import json
import os
import re
import socket
import socketserver
import sys
import threading
import time

from .developer_logging import get_logger

MAX_IMAGE = 1_000_000
MAX_MESSAGE = 1_400_000
logger = get_logger("captcha_service")


def recognize_shared(image: bytes):
    """Return None on helper failure so the caller retains its local OCR path."""
    port = os.environ.get("CTB988_OCR_PORT", "")
    token = os.environ.get("CTB988_OCR_TOKEN", "")
    if not port.isdigit() or not 1 <= int(port) <= 65535 or not re.fullmatch(r"[0-9a-f]{64}", token):
        return None
    if not image or len(image) > MAX_IMAGE:
        return None
    try:
        payload = json.dumps({"token": token, "image": base64.b64encode(image).decode("ascii")}).encode() + b"\n"
        with socket.create_connection(("127.0.0.1", int(port)), timeout=1.0) as connection:
            connection.settimeout(45.0)
            connection.sendall(payload)
            with connection.makefile("rb") as stream:
                line = stream.readline(2049)
        if len(line) > 2048 or not line.endswith(b"\n"):
            return None
        result = json.loads(line)
        if result.get("ok") is not True or not re.fullmatch(r"[0-9]{3,32}", result.get("code", "")):
            return None
        for field in ("warmup_ms", "recognition_ms"):
            value = result.get(field)
            if isinstance(value, int) and 0 <= value < 3_600_000:
                logger.info("event=shared_ocr_timing stage=%s duration_ms=%d", field, value)
        return result["code"]
    except Exception as error:
        logger.info("event=shared_ocr_unavailable exception=%s", type(error).__name__)
        return None


class RecognitionServer(socketserver.TCPServer):
    allow_reuse_address = False
    request_queue_size = 16

    def __init__(self, token, recognize, warmup_ms=0):
        self.token = token
        self.recognize = recognize
        self.warmup_ms = warmup_ms
        super().__init__(("127.0.0.1", 0), RecognitionHandler)

    def handle_error(self, request, client_address):
        # Never dump an image, code, token or exception traceback.
        pass


class RecognitionHandler(socketserver.StreamRequestHandler):
    def handle(self):
        self.connection.settimeout(5.0)
        response = {"ok": False}
        try:
            line = self.rfile.readline(MAX_MESSAGE + 1)
            if len(line) > MAX_MESSAGE or not line.endswith(b"\n"):
                raise ValueError()
            request = json.loads(line)
            token = request.get("token")
            if not isinstance(token, str) or not hmac.compare_digest(token, self.server.token):
                raise ValueError()
            image = base64.b64decode(request["image"], validate=True)
            if not image or len(image) > MAX_IMAGE:
                raise ValueError()
            started = time.monotonic()
            # One request at a time: model instances are never used concurrently.
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                code = self.server.recognize(image)
            if not isinstance(code, str) or not re.fullmatch(r"[0-9]{3,32}", code):
                raise ValueError()
            response = {"ok": True, "code": code, "warmup_ms": self.server.warmup_ms,
                        "recognition_ms": int((time.monotonic() - started) * 1000)}
        except Exception:
            pass
        try:
            self.wfile.write(json.dumps(response).encode() + b"\n")
        except OSError:
            pass


def _watch_parent_pipe():
    """Detect pipe closure without a blocking CRT stdin read on Windows.

    A thread holding stdin's CRT lock can deadlock NumPy/native model imports
    when they inspect the standard streams. PeekNamedPipe never takes that lock.
    """
    try:
        if os.name == "nt":
            import ctypes
            import msvcrt
            from ctypes import wintypes
            kernel = ctypes.WinDLL("kernel32", use_last_error=True)
            peek = kernel.PeekNamedPipe
            peek.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD,
                             ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
            peek.restype = wintypes.BOOL
            handle = msvcrt.get_osfhandle(sys.stdin.fileno())
            while peek(handle, None, 0, None, None, None):
                time.sleep(0.2)
        else:
            import select
            descriptor = sys.stdin.fileno()
            while True:
                ready, _, _ = select.select([descriptor], [], [], 0.2)
                if ready and not os.read(descriptor, 4096):
                    break
    except Exception:
        pass
    os._exit(0)  # An owned helper must not survive a lost parent control pipe.


def main():
    # Parent supplies a fresh capability over the private pipe, never arguments.
    try:
        config = json.loads(sys.stdin.readline(1025))
        token = config.get("token", "")
        if not re.fullmatch(r"[0-9a-f]{64}", token):
            return
    except Exception:
        return
    # Advertise the bound socket before importing the heavy image/model modules.
    # A login arriving during warmup waits for this same instance, not a second load.
    with RecognitionServer(token, None) as server:
        print("OCR_SERVICE:" + json.dumps({"port": server.server_address[1]}), flush=True)
        threading.Thread(target=_watch_parent_pipe, daemon=True).start()
        started = time.monotonic()
        try:
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                from .captcha import _get_dddd_ocr, recognize_captcha_local
                _get_dddd_ocr()
        except Exception:
            return
        server.warmup_ms = int((time.monotonic() - started) * 1000)
        server.recognize = recognize_captcha_local
        print("OCR_READY", flush=True)
        server.serve_forever(poll_interval=0.2)


if __name__ == "__main__":
    main()
