"""Owned, invisible Electron host for the project's browser login workflow."""
from __future__ import annotations

import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time


class HiddenLoginEngine:
    def __init__(self, origin, lease, profile_dir=None):
        self.origin, self.lease = origin, str(Path(lease).resolve())
        self.process = self.temporary = None
        self.directory = self.endpoint = None
        self.profile_dir = Path(profile_dir).resolve() if profile_dir else None

    def start(self):
        root = Path(__file__).resolve().parent.parent
        package = root / 'node_modules' / 'electron'
        executable = (package / 'dist' / (package / 'path.txt').read_text(encoding='utf-8').strip()).resolve()
        if not executable.is_relative_to((package / 'dist').resolve()) or not executable.is_file():
            raise RuntimeError('background_engine_unavailable')
        private_root = root / 'logs' / 'sessions'
        private_root.mkdir(parents=True, exist_ok=True, mode=0o700)
        if self.profile_dir is not None:
            # 复用固定的浏览器配置目录：保留上一次的登录 Cookie，减少每次冷启动登录。
            self.profile_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            self.directory = self.profile_dir
            # 清掉上次遗留的就绪/停止标记，避免误判为已启动。
            for stale in ('ready.json', 'stop'):
                try: (self.directory / stale).unlink()
                except OSError: pass
        else:
            self.temporary = tempfile.TemporaryDirectory(prefix='.hidden-auth-', dir=private_root)
            self.directory = Path(self.temporary.name)
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        nonce = secrets.token_hex(24)
        bootstrap = self.directory / 'bootstrap.json'
        with os.fdopen(os.open(bootstrap, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w', encoding='utf-8') as stream:
            json.dump(dict(origin=self.origin, lease=self.lease, port=port, parentPid=os.getpid(), nonce=nonce), stream)
        environment = dict(os.environ)
        environment.pop('ELECTRON_RUN_AS_NODE', None)
        environment.pop('ELECTRON_ENABLE_LOGGING', None)
        environment.pop('ELECTRON_LOG_FILE', None)
        flags = {'creationflags': subprocess.CREATE_NO_WINDOW} if os.name == 'nt' else {}
        self.process = subprocess.Popen([str(executable), str(root / 'electron' / 'background_browser_host.js'),
            '--ctb988-auth-bootstrap=' + str(bootstrap)], cwd=str(root), env=environment,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **flags)
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise RuntimeError(f'background_engine_exited_rc_{self.process.returncode}')
            ready = self.directory / 'ready.json'
            if ready.is_file():
                try:
                    data = json.loads(ready.read_text(encoding='utf-8'))
                    if data == dict(port=port, pid=self.process.pid, nonce=nonce, hidden=True):
                        self.endpoint = f'http://127.0.0.1:{port}'
                        return self.endpoint
                except (ValueError, OSError):
                    pass
            time.sleep(0.05)
        raise RuntimeError('background_engine_start_timeout_25s')

    def close(self):
        if self.process is not None:
            if self.directory is not None:
                try: (self.directory / 'stop').touch()
                except OSError: pass
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                # Only the child created by this instance is stopped.
                self.process.terminate()
                try: self.process.wait(timeout=2)
                except subprocess.TimeoutExpired: pass
        if self.temporary is not None:
            try: self.temporary.cleanup()
            except OSError: pass
