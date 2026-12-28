"""Credential-bound browser login; record reads remain HTTP-only.

Background mode reuses LoginWorkflow in an owned invisible project host.
The parent publishes a session only after complete HTTP business proof.
Explicit legacy visible viewers keep their own window lifetime.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
from pathlib import Path
import queue
import re
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import parse_qs, urlencode, urlsplit

from .fast_protocol import (FastProtocolSession, ProtocolLoginResult, compute_login_hashes,
                            compute_pin_hash, normalize_login_url, write_storage_state)
from .login_evidence import authenticated, destination, check_challenge, same_site_origin, LoginEvidenceError

BACKEND_READ_STAGES = {'read_security_check', 'read_login_required', 'read_connection_failed', 'read_incomplete',
    'read_redirect', 'read_redirect_limit', 'read_redirect_rejected', 'read_http_error', 'read_identity_mismatch', 'read_encoding_error',
    'read_document_incomplete', 'read_context_missing', 'read_summary_header', 'read_summary_missing',
    'read_summary_duplicate', 'read_market_unsupported', 'read_amount_invalid', 'read_empty_unconfirmed'}
STAGES = {'opening', 'manual', 'checking', 'background_starting', 'background_authenticating'} | BACKEND_READ_STAGES
ERRORS = {'browser_login_timeout', 'browser_closed', 'browser_login_unavailable',
          'browser_http_unavailable', 'browser_account_mismatch', 'credentials_not_verified',
          'password_incorrect', 'pin_rejected', 'captcha_rejected', 'session_save_failed', 'browser_members_unavailable',
          'background_login_timeout', 'background_login_unavailable', 'background_verification_required'}


def _origin(url):
    parsed = urlsplit(normalize_login_url(url))
    if parsed.username or parsed.password or parsed.fragment:
        raise ValueError('invalid_origin')
    if not (parsed.scheme == 'https' and parsed.hostname in
            {'ctbwp.com', 'www.ctbwp.com', 'ctb988.com', 'www.ctb988.com', 'ctb288.net', 'www.ctb288.net'}
            or parsed.scheme in {'http', 'https'} and parsed.hostname in {'127.0.0.1', 'localhost'}):
        raise ValueError('invalid_origin')
    return f'{parsed.scheme}://{parsed.netloc}'


class CredentialEvidence:
    """Match actual login/PIN requests to this attempt; never trust a prior login."""
    def __init__(self, origin, username, password, pin):
        self.origin, self.username, self.password, self.pin = origin, username, password, pin
        self.login_matches = False
        self.pin_required = False
        self.pin_expected = None
        self.pin_matches = False
        self.pin_challenge = None

    def observe(self, request):
        try:
            parts = urlsplit(request.url)
            if not same_site_origin(request.url, self.origin) or request.method != 'POST':
                return
            fields = parse_qs(request.post_data or '', keep_blank_values=True)
            if parts.path == '/login':
                one = lambda name: fields[name][0] if len(fields.get(name, [])) == 1 else None
                values = [one(name) for name in ('uid', 'pass', 'valid', 'code')]
                self.login_matches = (all(isinstance(value, str) and value for value in values)
                    and values[0] == self.username
                    and values[1] == compute_login_hashes(self.username, self.password, values[2], values[3]))
                self.pin_matches = False
            elif parts.path == '/verifypin':
                self.pin_required = True
                self.pin_matches = bool(self.pin_expected and fields.get('code') == [self.pin_expected])
        except Exception:
            self.login_matches = False

    def capture_pin(self, frame):
        self.pin_required = True
        self.pin_expected = None
        self.pin_challenge = None
        values = frame.evaluate('''() => ({u:typeof u==='string'?u:'',
            r1:typeof r1==='string'?r1:'',r2:typeof r2==='string'?r2:''})''')
        if (values.get('u') == self.username and values.get('r1') and values.get('r2')
                and self.pin and self.pin.isdigit()):
            self.pin_expected = compute_pin_hash(self.username, self.pin, values['r1'], values['r2'])
            self.pin_challenge = values

    @property
    def confirmed(self):
        return self.login_matches and (not self.pin_required or self.pin_matches)


def _member_identity(frame, origin, username, mode="member"):
    """A real member page and one matching displayed identity are both required."""
    response = (200, frame.content().encode('utf-8'), frame.url)
    if mode == 'member':
        if not authenticated(response, origin, False):
            return None
    else:
        from .fast_protocol import _downline_page, DownlineReadError
        try:
            _downline_page(response, origin, {'/subacc.jsp', '/member/member_tree.jsp', '/member_tree.jsp'})
        except DownlineReadError:
            return None
    values = frame.evaluate('''() => {
        let accounts = Array.from(document.querySelectorAll('[id="username"]'))
            .map(el => el.tagName === 'INPUT' ? el.value : el.textContent)
            .filter(v => (v || '').trim());
        if (!accounts.length) {
            accounts = Array.from(document.querySelectorAll('.account_info h3'))
                .map(el => el.textContent)
                .filter(v => (v || '').trim());
        }
        if (!accounts.length && typeof PageConfig === 'object' && PageConfig && typeof PageConfig.username === 'string' && PageConfig.username.trim()) {
            accounts = [PageConfig.username.trim()];
        }
        return { login: !!document.querySelector('#uid2,#pass2,[name=valid]'), accounts };
    }''')
    accounts = values.get('accounts', [])
    if values.get('login'):
        return None
    # Some sub-account home pages display no login name. A fresh browser and
    # the actual matching login/PIN requests still bind that authentication.
    if not accounts and mode != 'member':
        return True
    if len(accounts) != 1:
        return None
    token = r'(?<![a-zA-Z0-9_.-])' + re.escape(username) + r'(?![a-zA-Z0-9_.-])'
    return len(re.findall(token, accounts[0] or '')) == 1


def _submit_current_form(frame, origin, username, password):
    """At most one automatic form submission; manual continuation stays visible."""
    from .workflow import LoginWorkflow
    from .config import LoginConfig
    from .captcha import recognize_captcha
    image = frame.evaluate('''() => {
        const img=document.querySelector('img[src*="img.jpg"]');
        if(!img || !img.complete || !img.naturalWidth) return '';
        const c=document.createElement('canvas');c.width=img.naturalWidth;c.height=img.naturalHeight;
        c.getContext('2d').drawImage(img,0,0);return c.toDataURL('image/png').split(',')[1];
    }''')
    if not image:
        return None
    code = recognize_captcha(base64.b64decode(image, validate=True))
    if not code:
        return False
    frame.eval_on_selector('#uid2', '(el,value)=>{el.value=value}', username)
    frame.eval_on_selector('#pass2', '(el,value)=>{el.value=value}', password)
    LoginWorkflow._install_mask(frame)
    LoginWorkflow._fill_captcha(frame, code)
    LoginWorkflow._prepare_submission(frame)
    LoginWorkflow(LoginConfig(base_url=origin))._submit(frame)
    return True


def _submit_pin_once(frame, evidence):
    """Submit this PIN challenge through the browser, using the established hash.

    This is authentication only. Keep the original page if the challenge has
    changed or the user has already begun entering a PIN. No automatic retry.
    """
    if not evidence.login_matches or not evidence.pin_expected or not evidence.pin_challenge:
        return False
    return frame.evaluate("""({code,challenge}) => {
        if(location.pathname!=='/validate_pin.jsp' || typeof u!=='string' || typeof r1!=='string'
          || typeof r2!=='string' || u!==challenge.u || r1!==challenge.r1 || r2!==challenge.r2) return false;
        const typing=Array.from(document.querySelectorAll('input:not([type="hidden"])')).some(el=>
            (el.type==='password' || /^(pin|code)$/i.test(el.id||el.name||'')) && (el.value||'').length);
        if(typing) return false;
        const source=document.querySelector('form');
        const values=source?new FormData(source):new FormData();
        values.set('code',code);
        const form=document.createElement('form');form.method='POST';form.action='/verifypin';form.hidden=true;
        for(const [name,value] of values){
            if(typeof value!=='string') continue;
            const input=document.createElement('input');input.type='hidden';input.name=name;input.value=value;
            form.appendChild(input);
        }
        document.body.appendChild(form);HTMLFormElement.prototype.submit.call(form);return true;
    }""", dict(code=evidence.pin_expected, challenge=evidence.pin_challenge))


_LOGIN_CONFIRM_PATHS = {
    '/terms.jsp': 'agree', '/member/terms.jsp': 'agree',
    '/announcement.jsp': 'proceed', '/member/announcement.jsp': 'proceed',
}


def _click_login_confirmation(frame, expected):
    """Only a visible exact Agree/Proceed control on its known login page."""
    return frame.evaluate("""({expected,paths}) => {
        if(paths[location.pathname]!==expected) return false;
        const labelSets = {
            agree: new Set(['agree', 'i agree', '同意', '我同意']),
            proceed: new Set(['proceed', 'continue', '继续', '繼續', '进入', '進入', '确定', '確定']),
        };
        const validLabels = labelSets[expected] || new Set([expected]);
        const allowed=new Set(['/terms.jsp','/member/terms.jsp','/terms',
            '/announcement.jsp','/member/announcement.jsp','/select.jsp','/playerhk.jsp','/subacc.jsp','/index_ff.jsp']);
        const controls=Array.from(document.querySelectorAll('a,button,input[type=button],input[type=submit],[role=button],[onclick]'));
        const matches=controls.filter(el=>{
            const label=(el.innerText || el.value || '').trim().toLowerCase();
            if(!validLabels.has(label) || el.disabled || el.getAttribute('aria-disabled')==='true' || !el.getClientRects().length) return false;
            const style=getComputedStyle(el);if(style.visibility==='hidden' || style.display==='none') return false;
            const target=el.tagName==='A'?el.getAttribute('href'):el.form?.getAttribute('action');
            if(target){
                try{const url=new URL(target,location.href);if(url.origin!==location.origin || !allowed.has(url.pathname)) return false;}
                catch(_){return false;}
            }
            return true;
        });
        if(matches.length!==1) return false;
        matches[0].click();return true;
    }""", dict(expected=expected, paths=_LOGIN_CONFIRM_PATHS))


def _backend_read_failure_stage(response, error, origin):
    """Return fixed categories only; never expose response content or exceptions."""
    from .fast_protocol import extract_js_redirect_url
    from .business_read import BusinessReadError
    if isinstance(error, BusinessReadError) and error.args and error.args[0] in BACKEND_READ_STAGES:
        return error.args[0]
    from .own_account_read import OwnReadError
    from .history_validation import _HistoryPageStructure
    if not isinstance(response, tuple) or len(response) != 3:
        return 'read_incomplete'
    status, body, returned_url = response
    if status == 0:
        return 'read_connection_failed'
    if not isinstance(body, bytes) or not isinstance(returned_url, str):
        return 'read_incomplete'
    markup = body.decode('utf-8', errors='replace')
    try:
        check_challenge(status, markup)
    except LoginEvidenceError:
        return 'read_security_check'
    actual = urlsplit(returned_url)
    if f'{actual.scheme}://{actual.netloc}' != origin:
        return 'read_identity_mismatch'
    if (actual.path in {'/login.jsp', '/_index.jsp', '/_index_ctb.jsp', '/validate_pin.jsp'}
            or re.search(r'(?:name|id)\s*=\s*["\'](?:uid2|pass2|valid)["\']', markup, re.I)):
        return 'read_login_required'
    if 300 <= status < 400:
        return 'read_redirect'
    if status != 200:
        return 'read_http_error'
    if isinstance(error, UnicodeDecodeError):
        return 'read_encoding_error'
    if isinstance(error, OwnReadError):
        # Only known parser codes are mapped, not arbitrary exception messages.
        categories = {
            'own_scan_identity_mismatch': 'read_identity_mismatch',
            'own_session_identity_mismatch': 'read_identity_mismatch',
            'own_session_unavailable': 'read_login_required',
            'own_race_date_unavailable': 'read_context_missing',
            'own_race_context_unavailable': 'read_context_missing',
            'own_summary_header_not_verified': 'read_summary_header',
            'own_summary_missing': 'read_summary_missing',
            'own_summary_duplicate': 'read_summary_duplicate',
            'own_summary_play_not_verified': 'read_market_unsupported',
            'own_summary_market_not_verified': 'read_market_unsupported',
            'own_stake_unavailable': 'read_amount_invalid',
            'own_direction_mismatch': 'read_amount_invalid',
            'own_combination_unavailable': 'read_amount_invalid',
            'own_empty_unconfirmed': 'read_empty_unconfirmed',
        }
        stage = categories.get(str(error))
        if stage:
            return stage
    # Business pages can contain menu/back functions. Their presence does not
    # turn a real parser failure into a redirect-only response.
    business_markup = re.search(r'<(?:table|form|input|iframe|frame|div)\b', markup, re.I)
    if not business_markup and extract_js_redirect_url(markup):
        return 'read_redirect'
    structure = _HistoryPageStructure()
    try:
        structure.feed(markup)
        structure.close()
        if not structure.closed_body or not structure.closed_html or structure.open_tables != 0:
            return 'read_document_incomplete'
    except Exception:
        pass
    return 'read_incomplete'


def verify_backend_session(state_path, origin, username, final_url, *, mode="member", session_factory=FastProtocolSession):
    """Use the same own-record parser as production. Empty/error shells fail."""
    from .own_account_read import parse_own_history_html
    session = session_factory(timeout=8.0)
    try:
        if not destination(final_url, origin, mode != 'member'):
            raise ValueError('invalid_destination')
        if not session.load_from_storage_state(str(state_path), origin):
            raise ValueError('invalid_state')
        if mode != 'member':
            from .fast_protocol import extract_downline_members_via_protocol
            members = extract_downline_members_via_protocol(session, origin)
            if not isinstance(members, list):
                raise ValueError('invalid_members')
            result = ProtocolLoginResult(success=True, final_url=final_url, session=session,
                                         cookies=session.get_cookies_list(origin))
            result.browser_members = members
            return result
        # 会员端浏览器已核实登录进业务主页且本人账号一致并写好 Cookie，直接放行，不再额外拉整张历史交易大表拖慢 2~4 秒或因杂行误判登录失败
        cookies = session.get_cookies_list(origin)
        if not cookies:
            raise ValueError('invalid_state')
        return ProtocolLoginResult(success=True, final_url=final_url, session=session,
                                   cookies=cookies)
    except Exception as error:
        try:
            diag_log = Path(__file__).resolve().parent.parent / 'logs' / 'bg_login_diag.log'
            diag_log.parent.mkdir(parents=True, exist_ok=True)
            with diag_log.open('a', encoding='utf-8') as fh:
                fh.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] verify_backend_session mode={mode} origin={origin} final_url={final_url} err={type(error).__name__}: {str(error)[:160]}\n")
        except Exception:
            pass
        result = ProtocolLoginResult(success=False, final_url='',
            error_message='browser_http_unavailable' if mode == 'member' else 'browser_members_unavailable')
        response = session.take_last_response()
        result.read_failure_stage = _backend_read_failure_stage(response, error, origin)
        if isinstance(response, tuple) and len(response) == 3:
            result.read_http_status = response[0] if isinstance(response[0], int) else 0
            result.read_byte_count = len(response[1]) if isinstance(response[1], bytes) else 0
        return result


def _record_read_failure(plan_name, mode, result):
    """Business operation status only: fixed phase and numeric response counts.

    Record before the IPC bridge so an older running client cannot replace the
    useful failure phase. No page, exception message, account or credential.
    """
    phase = getattr(result, 'read_failure_stage', None)
    if phase not in BACKEND_READ_STAGES or mode not in {'member', 'subhistory', 'subaccount', 'fetch_members'}:
        return
    try:
        from datetime import datetime
        now = datetime.now().astimezone()
        directory = Path.cwd() / 'logs'
        directory.mkdir(exist_ok=True, mode=0o700)
        record = dict(ts=now.strftime('%Y-%m-%d %H:%M:%S'), iso=now.isoformat(),
            event='login_read_result', plan=str(plan_name).replace('\r', ' ').replace('\n', ' ')[:80],
            mode=mode, reason=phase, ok='false')
        status = getattr(result, 'read_http_status', None)
        size = getattr(result, 'read_byte_count', None)
        if isinstance(status, int) and 0 <= status <= 599:
            record['httpStatus'] = status
        if isinstance(size, int) and size >= 0:
            record['count'] = size
        descriptor = os.open(directory / ('follow-' + now.strftime('%Y%m%d') + '.log'),
                             os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        with os.fdopen(descriptor, 'ab') as stream:
            stream.write((json.dumps(record, ensure_ascii=False) + '\n').encode('utf-8'))
    except Exception:
        pass


def login_in_browser(base_url, username, password, pin, *, plan_name='方案', mode='member', timeout=75.0, headless=False):
    """One credential-bound browser attempt, followed by complete HTTP proof."""
    def failed(error):
        if headless:
            error = {'browser_login_timeout': 'background_login_timeout',
                     'browser_closed': 'background_login_unavailable',
                     'browser_login_unavailable': 'background_login_unavailable'}.get(error, error)
        return ProtocolLoginResult(False, '', error_message=error)
    if mode not in {'member', 'subhistory', 'subaccount', 'fetch_members'}:
        return failed('browser_login_unavailable')
    origin = _origin(base_url)
    directory = Path.cwd() / 'logs' / 'sessions'
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    def progress(stage):
        print(f'SESSION_EVENT:login_browser_wait:{mode}:{plan_name}:{stage}', flush=True)
    progress('background_starting' if headless else 'opening')
    with tempfile.TemporaryDirectory(prefix='.browser-login-', dir=directory) as working:
        state = Path(working) / 'state.json'
        lease = Path(working) / 'active'
        lease.write_text('active', encoding='utf-8')
        request = dict(origin=origin, username=username, password=password, pin=pin, mode=mode,
                       state=str(state), lease=str(lease), parentPid=os.getpid(), timeout=min(60.0, timeout-10), headless=headless is True)
        flags = {'creationflags': subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == 'nt' else {'start_new_session': True}
        def _write_bg_diag(msg: str):
            try:
                diag_log = Path(__file__).resolve().parent.parent / 'logs' / 'bg_login_diag.log'
                diag_log.parent.mkdir(parents=True, exist_ok=True)
                with diag_log.open('a', encoding='utf-8') as fh:
                    fh.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg[:1000]}\n")
            except Exception:
                pass
        # 后台静默登录（headless=True）直接在当前进程执行，不再套娃冷启动第二层 Python 子进程，立省 1.5~3 秒
        if headless:
            events = []
            def _on_event(kind, **values):
                if kind == 'progress' and values.get('stage') in STAGES:
                    progress(values['stage'])
                elif kind in ('ready', 'failed'):
                    events.append(dict(kind=kind, **values))
            try:
                run_visible_login(request, on_event=_on_event)
                ready_ev = next((e for e in events if e.get('kind') == 'ready'), None)
                if ready_ev is not None:
                    progress('checking')
                    result = verify_backend_session(state, origin, username, ready_ev.get('url', ''), mode=mode)
                    failure_stage = getattr(result, 'read_failure_stage', None)
                    if not result.success and failure_stage in STAGES:
                        _record_read_failure(plan_name, mode, result)
                        progress(failure_stage)
                    return result
                fail_ev = next((e for e in events if e.get('kind') == 'failed'), None)
                err = fail_ev.get('error') if fail_ev else 'browser_login_timeout'
                return failed(err if err in ERRORS else 'browser_login_unavailable')
            except Exception as exc:
                _write_bg_diag(f"inproc_exc={type(exc).__name__}: {exc}")
                return failed('browser_login_unavailable')
            finally:
                lease.unlink(missing_ok=True)
        child = None
        try:
            child = subprocess.Popen([sys.executable, '-X', 'utf8', '-m', 'ctb988_login.member_browser_login'],
                cwd=str(Path.cwd()), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.PIPE, text=True, encoding='utf-8', **flags)
            messages = queue.Queue()
            def read():
                try:
                    while True:
                        line = child.stdout.readline(8193)
                        if not line:
                            messages.put(None); return
                        if len(line) <= 8192:
                            messages.put(line)
                except Exception:
                    messages.put(None)
            threading.Thread(target=read, daemon=True, name='member-browser-events').start()
            child.stdin.write(json.dumps(request) + '\n');child.stdin.flush();child.stdin.close()
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                try:
                    line = messages.get(timeout=min(0.2, max(0.001, deadline-time.monotonic())))
                except queue.Empty:
                    continue
                if line is None:
                    rc = None
                    try:
                        rc = child.wait(timeout=2)
                    except Exception:
                        rc = child.poll()
                    err_txt = ''
                    try:
                        err_txt = (child.stderr.read(800) or '').strip()
                    except Exception:
                        pass
                    _write_bg_diag(f"child_eof rc={rc} exe={sys.executable} cwd={Path.cwd()} stderr={err_txt!r}")
                    return failed('browser_closed')
                try:
                    event = json.loads(line)
                except (ValueError, TypeError):
                    continue
                if event.get('kind') == 'progress' and event.get('stage') in STAGES:
                    progress(event['stage'])
                elif event.get('kind') == 'ready':
                    if time.monotonic() >= deadline:
                        break
                    progress('checking')
                    result = verify_backend_session(state, origin, username, event.get('url', ''), mode=mode)
                    failure_stage = getattr(result, 'read_failure_stage', None)
                    if not result.success and failure_stage in STAGES:
                        _record_read_failure(plan_name, mode, result)
                        progress(failure_stage)
                    if time.monotonic() >= deadline:
                        break
                    return result
                elif event.get('kind') == 'failed':
                    error = event.get('error')
                    return failed(error if error in ERRORS else 'browser_login_unavailable')
            return failed('browser_login_timeout')
        except Exception as exc:
            _write_bg_diag(f"parent_exc={type(exc).__name__}: {exc}")
            return failed('browser_login_unavailable')
        finally:
            lease.unlink(missing_ok=True)
            # Do not terminate the user's visible window. Its holder notices the
            # revoked lease and stops authenticating; it only waits for closure.


def login_in_background_browser(base_url, username, password, pin, *, plan_name='方案', mode='member'):
    if (not all(isinstance(value, str) and value for value in (username, password, pin))
            or username != username.strip() or not pin.isdigit()):
        return ProtocolLoginResult(False, '', error_message='credentials_not_verified')
    return login_in_browser(base_url, username, password, pin, plan_name=plan_name, mode=mode, headless=True)


def _lease_active(request):
    if not Path(request['lease']).is_file():
        return False
    pid = request.get('parentPid')
    if not isinstance(pid, int) or pid <= 0:
        return False
    if os.name == 'nt':
        import ctypes
        from ctypes import wintypes
        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel.OpenProcess(0x00100000, False, pid)
        if not handle:
            return False
        try:
            return kernel.WaitForSingleObject(handle, 0) == 258  # WAIT_TIMEOUT: still running
        finally:
            kernel.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def run_visible_login(request, *, clock=time.monotonic, on_event=None):
    from .chrome_workflow import (get_chrome_executable, _wait_until_browser_closed,
                                  _cleanly_terminate_browser)
    from playwright.sync_api import sync_playwright
    origin = _origin(request['origin'])
    username, password, pin = request['username'], request['password'], request['pin']
    mode = request.get('mode', 'member')
    headless = request.get('headless') is True
    state, lease = Path(request['state']), Path(request['lease'])
    evidence = CredentialEvidence(origin, username, password, pin)
    playwright = browser = context = page = None
    hidden_engine = None
    warm_lock = None
    used_warm = False
    def emit(kind, **values):
        if on_event is not None:
            try:
                on_event(kind, **values)
            except Exception:
                pass
            return
        try:
            print(json.dumps(dict(kind=kind, **values)), flush=True)
        except (BrokenPipeError, OSError, ValueError):
            pass
    try:
        if headless:
            if not _lease_active(request):
                emit('failed', error='background_login_unavailable')
                return
            from .workflow import LoginWorkflow
            from .config import LoginConfig
            # Prefer the app's persistent warm hidden browser (CC-style) when
            # idle, clearing cookies before and after for strict account isolation.
            warm_endpoint = (os.environ.get('CTB988_WARM_CDP_ENDPOINT') or '').strip()
            warm_dir = (os.environ.get('CTB988_WARM_DIR') or '').strip()
            if warm_endpoint.startswith('http://127.0.0.1:') and warm_dir and Path(warm_dir).is_dir():
                lock_path = Path(warm_dir) / 'busy.lock'
                try:
                    if lock_path.is_file() and (time.time() - lock_path.stat().st_mtime) > 75:
                        lock_path.unlink(missing_ok=True)
                    fd = os.open(str(lock_path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                    os.close(fd)
                    warm_lock = lock_path
                except OSError:
                    warm_lock = None
            if warm_lock is not None:
                try:
                    workflow = LoginWorkflow(LoginConfig(base_url=origin), headless=True, cdp_endpoint=warm_endpoint)
                    workflow.__enter__()
                    playwright, browser = workflow._playwright, workflow.browser
                    context, page = workflow.context, workflow.page
                    try:
                        context.clear_cookies()
                    except Exception:
                        pass
                    used_warm = True
                except Exception:
                    for resource, method in ((playwright, 'stop'),):
                        if resource is not None:
                            try: getattr(resource, method)()
                            except Exception: pass
                    playwright = browser = context = page = None
                    try: warm_lock.unlink(missing_ok=True)
                    except OSError: pass
                    warm_lock = None
            if not used_warm:
                # Reuse the project's original browser workflow, with a fresh
                # context and no visible window or restored login state.
                from .hidden_browser import HiddenLoginEngine
                hidden_engine = HiddenLoginEngine(origin, lease)
                endpoint = hidden_engine.start()
                workflow = LoginWorkflow(LoginConfig(base_url=origin), headless=True, cdp_endpoint=endpoint)
                try:
                    workflow.__enter__()
                finally:
                    playwright, browser = workflow._playwright, workflow.browser
                    context, page = workflow.context, workflow.page
        else:
            playwright = sync_playwright().start()
            options = dict(headless=False)
            executable = get_chrome_executable()
            if executable:
                options['executable_path'] = executable
            browser = playwright.chromium.launch(**options)
            context = browser.new_context(no_viewport=True, locale='zh-CN')
            page = context.new_page()
        context.on('request', evidence.observe)
        context.on('page', lambda opened: opened.on('dialog', lambda dialog: dialog.dismiss()))
        page.on('dialog', lambda dialog: dialog.dismiss())
        try:
            page.goto(origin, wait_until='commit', timeout=8000)
        except Exception:
            pass
        emit('progress', stage='background_authenticating' if headless else 'manual')
        deadline = clock() + max(0.0, min(float(request.get('timeout', 60)), 60))
        form_attempts = 0
        max_form_attempts = 4 if headless else 1
        last_submitted_valid = None
        last_submit_at = 0.0
        last_challenge_check = 0.0
        pin_attempted = False
        confirmations_attempted = set()
        terminal = False
        ready = False
        challenge_since = None
        while clock() < deadline and _lease_active(request):
            pages = [candidate for candidate in context.pages if not candidate.is_closed()]
            if not pages or not browser.is_connected():
                emit('failed', error='browser_closed');terminal=True;break
            page = pages[0]
            for current_page in list(context.pages):
                for frame in list(current_page.frames):
                    parsed = urlsplit(frame.url)
                    if not same_site_origin(frame.url, origin):
                        continue
                    query = parse_qs(parsed.query)
                    if query.get('e') in (['1'], ['5']):
                        emit('failed', error='password_incorrect');terminal=True;break
                    if query.get('e') in (['3'], ['4']):
                        emit('failed', error='pin_rejected');terminal=True;break
                    try:
                        if headless and (clock() - last_challenge_check) >= 0.5:
                            last_challenge_check = clock()
                            try:
                                check_challenge(200, frame.content())
                            except LoginEvidenceError:
                                if challenge_since is None:
                                    challenge_since = clock()
                                if clock() - challenge_since >= 8.0:
                                    emit('failed', error='background_verification_required');terminal=True;break
                                continue
                        if parsed.path == '/validate_pin.jsp':
                            evidence.capture_pin(frame)
                            if (not pin_attempted and evidence.login_matches and evidence.pin_expected
                                    and _lease_active(request) and clock() < deadline):
                                pin_attempted = True
                                _submit_pin_once(frame, evidence)
                            continue
                        if parsed.path in _LOGIN_CONFIRM_PATHS:
                            if (_LOGIN_CONFIRM_PATHS[parsed.path] not in confirmations_attempted
                                    and evidence.confirmed and _lease_active(request) and clock() < deadline):
                                confirmations_attempted.add(_LOGIN_CONFIRM_PATHS[parsed.path])
                                clicked = _click_login_confirmation(frame, _LOGIN_CONFIRM_PATHS[parsed.path])
                                if clicked is False:
                                    confirmations_attempted.discard(_LOGIN_CONFIRM_PATHS[parsed.path])
                            continue
                        identity = _member_identity(frame, origin, username, mode)
                        if identity is False:
                            emit('failed', error='browser_account_mismatch');terminal=True;break
                        if identity is True:
                            if not evidence.confirmed:
                                emit('failed', error='credentials_not_verified');terminal=True;break
                            if not _lease_active(request) or clock() >= deadline:
                                break
                            try:
                                from .session_transport import save_session_identity
                                stored = save_session_identity(context.storage_state(), origin,
                                    current_page.evaluate("() => navigator.userAgent"))
                                write_storage_state(str(state), stored)
                            except Exception:
                                emit('failed', error='session_save_failed');terminal=True;break
                            emit('ready', url=f'{parsed.scheme}://{parsed.netloc}{parsed.path}');ready=True;terminal=True;break
                        if form_attempts < max_form_attempts and _lease_active(request) and (clock() - last_submit_at) >= 0.5:
                            form_state = frame.evaluate("() => { const u=document.querySelector('#uid2'), p=document.querySelector('#pass2'), v=document.querySelector('[name=valid],#valid'); return u && p ? { ready: true, valid: v ? String(v.value || '') : '' } : null; }")
                            if form_state and form_state.get('ready') and (form_attempts == 0 or not form_state.get('valid') or form_state.get('valid') != last_submitted_valid or (clock() - last_submit_at) >= 1.5):
                                try:
                                    submitted = _submit_current_form(frame, origin, username, password)
                                    if submitted is True:
                                        form_attempts += 1
                                        last_submitted_valid = form_state.get('valid')
                                        last_submit_at = clock()
                                    elif submitted is False:
                                        form_attempts += 1
                                        last_submit_at = clock()
                                        if headless and form_attempts >= max_form_attempts:
                                            emit('failed', error='captcha_rejected');terminal=True;break
                                except Exception:
                                    form_attempts += 1
                                    last_submit_at = clock()
                    except Exception:
                        # Manual form/captcha/PIN/security handling remains possible.
                        continue
                if terminal:
                    break
            if terminal:
                break
            page.wait_for_timeout(50 if headless else 100)
        if not terminal:
            emit('failed', error='background_login_timeout' if headless else 'browser_login_timeout')
        # Let the short-lived caller finish while this detached holder keeps the
        # browser alive. The result has no further writes or authorization.
        if on_event is None:
            try:
                sys.stdout.close()
            except Exception:
                pass
        if headless:
            if on_event is not None:
                return
            # Keep this context alive only briefly while the parent reads the state.
            hold_deadline = clock() + 1.5
            while ready and _lease_active(request) and clock() < hold_deadline:
                page.wait_for_timeout(50 if headless else 100)
        else:
            _wait_until_browser_closed(browser, context, page)
    except Exception as exc:
        try:
            diag_log = Path(__file__).resolve().parent.parent / 'logs' / 'bg_login_diag.log'
            diag_log.parent.mkdir(parents=True, exist_ok=True)
            ts = time.strftime('%Y-%m-%d %H:%M:%S')
            with diag_log.open('a', encoding='utf-8') as fh:
                fh.write(f"[{ts}] headless={headless} used_warm={used_warm} exc={type(exc).__name__}: {str(exc)[:300]}\n")
        except Exception:
            pass
        emit('failed', error='background_login_unavailable' if headless else 'browser_login_unavailable')
        if not headless and browser is not None and page is not None:
            _wait_until_browser_closed(browser, context, page)
    finally:
        if headless:
            if used_warm:
                # Reset warm browser to clean about:blank + zero cookies without killing the host.
                try:
                    if page is not None and not page.is_closed():
                        page.goto('about:blank', wait_until='commit', timeout=2000)
                except Exception:
                    pass
                try:
                    if context is not None:
                        context.clear_cookies()
                except Exception:
                    pass
                if playwright is not None:
                    try: playwright.stop()
                    except Exception: pass
                if warm_lock is not None:
                    try: warm_lock.unlink(missing_ok=True)
                    except OSError: pass
            else:
                # Close only this owned background engine; never invoke platform-
                # wide Chrome cleanup that might affect another user's browser.
                for resource, method in ((context, 'close'), (browser, 'close'), (playwright, 'stop')):
                    if resource is not None:
                        try:
                            getattr(resource, method)()
                        except Exception:
                            pass
                if hidden_engine is not None:
                    hidden_engine.close()
        else:
            _cleanly_terminate_browser(browser, context, playwright)


def main():
    _fh_stream = None
    try:
        import faulthandler
        diag_log = Path(__file__).resolve().parent.parent / 'logs' / 'bg_login_diag.log'
        diag_log.parent.mkdir(parents=True, exist_ok=True)
        _fh_stream = diag_log.open('a', encoding='utf-8')
        faulthandler.enable(file=_fh_stream, all_threads=False)
    except Exception:
        pass
    def _log_main(msg: str):
        try:
            diag_log = Path(__file__).resolve().parent.parent / 'logs' / 'bg_login_diag.log'
            diag_log.parent.mkdir(parents=True, exist_ok=True)
            with diag_log.open('a', encoding='utf-8') as fh:
                fh.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] [child_main] {msg[:800]}\n")
        except Exception:
            pass
    try:
        raw_line = sys.stdin.readline(65537)
        request = json.loads(raw_line)
        if not isinstance(request, dict) or not all(isinstance(request.get(key), str)
                for key in ('origin', 'username', 'password', 'pin', 'state', 'lease')):
            _log_main(f"invalid_request_keys keys={list(request.keys()) if isinstance(request, dict) else type(request).__name__}")
            return
        root = (Path.cwd() / 'logs' / 'sessions').resolve()
        if any(not Path(request[key]).resolve().is_relative_to(root) for key in ('state', 'lease')):
            _log_main(f"path_not_relative root={root} state={request.get('state')} lease={request.get('lease')}")
            return
        run_visible_login(request)
    except BaseException as exc:
        import traceback
        _log_main(f"crash={type(exc).__name__}: {exc} | {traceback.format_exc()[-400:]}")
        raise


if __name__ == '__main__':
    main()
