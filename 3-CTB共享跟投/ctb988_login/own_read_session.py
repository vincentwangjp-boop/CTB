"""Same-origin GET transport for persistent own-record and target readers."""
from __future__ import annotations

from urllib.parse import urlsplit

from .fast_protocol import FastProtocolSession


class OwnReadSession(FastProtocolSession):
    """Thin same-origin wrapper over FastProtocolSession (curl_cffi + urllib)."""

    def __init__(self, timeout=15.0):
        super().__init__(timeout=timeout)
        self.origin = None

    def load_from_storage_state(self, file_path, base_url):
        parts = urlsplit(base_url)
        if parts.scheme not in ("http", "https") or parts.username or parts.password:
            return False
        self.origin = (parts.scheme, parts.netloc)
        return super().load_from_storage_state(file_path, base_url)

    def get(self, url, headers=None):
        parts = urlsplit(url)
        if self.origin:
            from .login_evidence import same_site_origin
            origin_str = f"{self.origin[0]}://{self.origin[1]}"
            if not same_site_origin(url, origin_str) or parts.username or parts.password:
                return 0, b"", url
        return super().get(url, headers=headers)
