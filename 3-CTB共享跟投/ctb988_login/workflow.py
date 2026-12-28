from __future__ import annotations

import base64
import time
from pathlib import Path
from typing import Optional

from playwright.sync_api import Browser, BrowserContext, Frame, Page, Playwright, sync_playwright

from .captcha import recognize_captcha
from .config import LoginConfig
from .developer_logging import diagnostic_stage, get_logger, safe_url
from .result import LoginResult, LoginStatus, classify_state


logger = get_logger("workflow")


class LoginWorkflow:
    """Own one live Chromium context from initial challenge through login result."""

    def __init__(
        self,
        config: Optional[LoginConfig] = None,
        *,
        headless: bool = False,
        executable_path: Optional[str] = None,
        cdp_endpoint: Optional[str] = None,
    ) -> None:
        self.config = config or LoginConfig()
        self.headless = headless
        self.executable_path = executable_path
        self.cdp_endpoint = cdp_endpoint
        self._playwright: Optional[Playwright] = None
        self.browser: Optional[Browser] = None
        self.context: Optional[BrowserContext] = None
        self.page: Optional[Page] = None

    def __enter__(self) -> "LoginWorkflow":
        logger.debug("event=browser_start")
        self._playwright = sync_playwright().start()
        if self.cdp_endpoint:
            # Connect only to the owned, fresh hidden host. Never create a
            # second window or reuse a user's ordinary browser context.
            self.browser = self._playwright.chromium.connect_over_cdp(self.cdp_endpoint, timeout=10000)
            if len(self.browser.contexts) != 1 or len(self.browser.contexts[0].pages) != 1:
                raise RuntimeError("unexpected_background_context")
            self.context = self.browser.contexts[0]
            self.page = self.context.pages[0]
        else:
            options = {"headless": self.headless}
            if self.executable_path:
                options["executable_path"] = self.executable_path
            self.browser = self._playwright.chromium.launch(**options)
            self.context = self.browser.new_context()
            self.page = self.context.new_page()
        logger.debug("event=browser_ready")
        return self

    def __exit__(self, exc_type, exc, traceback) -> None:
        self.close()

    def close(self) -> None:
        logger.debug("event=browser_close")
        if self.browser is not None:
            self.browser.close()
            self.browser = None
        if self._playwright is not None:
            self._playwright.stop()
            self._playwright = None

    def login(
        self,
        username: str,
        password: str,
    ) -> LoginResult:
        page = self._require_page()
        logger.info("event=login_start target=%s", safe_url(self.config.base_url))
        with diagnostic_stage(logger, "login_navigation"):
            page.goto(
                self.config.base_url,
                wait_until="domcontentloaded",
                timeout=self.config.navigation_timeout_ms,
            )

        with diagnostic_stage(logger, "login_frame_lookup"):
            frame = self._wait_for_login_frame()
        logger.debug("event=login_frame_found page=%s", safe_url(frame.url))
        frame.eval_on_selector("#uid2", "(element, value) => element.value = value", username)
        frame.eval_on_selector("#pass2", "(element, value) => element.value = value", password)

        self._install_mask(frame)

        captcha_image = self._download_captcha(frame)
        logger.debug("event=captcha_image_ready bytes=%d", len(captcha_image))
        code = recognize_captcha(captcha_image)
        logger.debug("event=captcha_recognized length=%d", len(code))
        self._fill_captcha(frame, code)
        self._prepare_submission(frame)

        # Avoid retaining secrets longer than needed in this stack frame.
        password = ""
        code = ""
        captcha_image = b""

        self._submit(frame)
        logger.info("event=login_form_submitted")
        result = self._wait_for_result()
        logger.info(
            "event=login_result status=%s page=%s",
            result.status.value,
            safe_url(result.page_url),
        )
        return result

    def _require_page(self) -> Page:
        if self.page is None or self.context is None:
            raise RuntimeError("LoginWorkflow 必须在 with 语句中使用。")
        return self.page

    def _wait_for_login_frame(self) -> Frame:
        page = self._require_page()
        deadline = time.monotonic() + self.config.form_timeout_seconds

        while time.monotonic() < deadline:
            for frame in page.frames:
                try:
                    fields = frame.evaluate(
                        """() => ({
                            uid2: Boolean(document.querySelector('#uid2')),
                            pass2: Boolean(document.querySelector('#pass2')),
                            valid: Boolean(document.querySelector('#valid')),
                            form1: Boolean(document.querySelector('#form1'))
                        })"""
                    )
                except Exception:
                    continue
                if all(fields.values()):
                    return frame
            time.sleep(self.config.poll_interval_seconds)

        raise TimeoutError("在限定时间内没有找到完整登录表单。")

    @staticmethod
    def _install_mask(frame: Frame) -> None:
        if frame.evaluate("() => typeof window.mask === 'function'"):
            return
        source_path = Path(__file__).with_name("vendor") / "mask.js"
        source = source_path.read_text(encoding="utf-8")
        frame.add_script_tag(content=source)
        available = frame.evaluate("() => typeof window.mask === 'function'")
        if not available:
            raise RuntimeError("站点密码摘要脚本注入失败。")

    @staticmethod
    def _fill_captcha(frame: Frame, code: str) -> None:
        updated = frame.evaluate(
            """(value) => {
                const code2 = document.getElementById('code2');
                const code = document.getElementById('code');
                if (!code2 || !code) return false;
                code2.value = value;
                code.value = value;
                return true;
            }""",
            code,
        )
        if not updated:
            raise RuntimeError("验证码字段在提交前发生变化。")

    def _download_captcha(self, frame: Frame) -> bytes:
        source = frame.evaluate(
            """() => {
                const image = document.querySelector('img[src*="img.jpg"]');
                return image ? image.src : '';
            }"""
        )
        if not source:
            source = self.config.base_url.rstrip("/") + "/img.jpg?t=" + str(
                int(time.time() * 1000)
            )

        try:
            values = frame.evaluate(
                """async (url) => {
                    const controller = new AbortController();
                    const timer = setTimeout(() => controller.abort(), 10000);
                    try {
                        const response = await fetch(url, {
                            cache: 'no-store',
                            signal: controller.signal
                        });
                        if (!response.ok) {
                            throw new Error(`captcha HTTP ${response.status}`);
                        }
                        return Array.from(new Uint8Array(await response.arrayBuffer()));
                    } finally {
                        clearTimeout(timer);
                    }
                }""",
                source,
            )
            image = bytes(values)
        except Exception:
            image = b""

        if not image:
            logger.debug("event=captcha_fetch_unavailable fallback=canvas")
            rendered = frame.evaluate(
                """() => {
                    const source = document.querySelector('img[src*="img.jpg"]');
                    if (!source || !source.complete || !source.naturalWidth || !source.naturalHeight) {
                        return '';
                    }
                    const canvas = document.createElement('canvas');
                    canvas.width = source.naturalWidth;
                    canvas.height = source.naturalHeight;
                    const context = canvas.getContext('2d');
                    if (!context) return '';
                    context.drawImage(source, 0, 0);
                    return canvas.toDataURL('image/png').split(',', 2)[1] || '';
                }"""
            )
            try:
                image = base64.b64decode(rendered, validate=True) if rendered else b""
            except (ValueError, TypeError):
                image = b""
        if not image:
            raise RuntimeError("验证码图片为空。")
        return image

    @staticmethod
    def _prepare_submission(frame: Frame) -> None:
        prepared = frame.evaluate(
            """() => {
                const byId = (id) => document.getElementById(id);
                const uid2 = byId('uid2');
                const pass2 = byId('pass2');
                const code2 = byId('code2');
                const valid = byId('valid');
                const uid = byId('uid');
                const pass = byId('pass');
                const code = byId('code');
                const form = byId('form1');
                if (!uid2 || !pass2 || !code2 || !valid || !uid || !pass || !code || !form) {
                    return false;
                }
                const inner = mask('voodoo_people_' + uid2.value + mask(pass2.value));
                uid.value = uid2.value;
                pass.value = mask(valid.value + code2.value + inner);
                code.value = code2.value;
                form.removeAttribute('target');
                form.action = '/login';
                return true;
            }"""
        )
        if not prepared:
            raise RuntimeError("登录表单字段在提交前发生变化。")

    @staticmethod
    def _submit(frame: Frame) -> None:
        frame.evaluate(
            """() => {
                const form = document.getElementById('form1');
                if (!form) throw new Error('form1 missing');
                form.submit();
            }"""
        )

    def _wait_for_result(self) -> LoginResult:
        page = self._require_page()
        assert self.context is not None
        deadline = time.monotonic() + self.config.result_timeout_seconds

        while time.monotonic() < deadline:
            frame_urls: list[str] = [page.url]
            pin_visible = False
            for frame in page.frames:
                try:
                    frame_urls.append(frame.url)
                    pin_visible = pin_visible or bool(
                        frame.evaluate(
                            """() => Boolean(document.querySelector(
                                'input[name*=pin i], input[id*=pin i]'
                            ))"""
                        )
                    )
                except Exception:
                    # Submitting replaces the login frame; detached frames are expected.
                    continue

            cookies = self.context.cookies([self.config.base_url])
            result = classify_state(
                frame_urls,
                (cookie["name"] for cookie in cookies),
                main_url=page.url,
                pin_control_visible=pin_visible,
            )
            if result is not None:
                return result
            time.sleep(self.config.poll_interval_seconds)

        names = tuple(
            sorted(cookie["name"] for cookie in self.context.cookies([self.config.base_url]))
        )
        logger.warning("event=login_result_timeout page=%s", safe_url(page.url))
        return LoginResult(
            LoginStatus.TIMEOUT,
            page.url,
            "未在限定时间内检测到 validate_pin.jsp 或明确登录错误页面。",
            names,
        )
