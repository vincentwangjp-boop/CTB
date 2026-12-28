"use strict";

// One background login result can serve several readers without polling files
// or starting another login. Stopping one reader does not stop other waiters.
function createSharedLoginCompletion(child) {
  let result = null;
  let resolveResult;
  const promise = new Promise(resolve => { resolveResult = resolve; });
  const onError = () => finish({ ok: false, error: "spawn_error" });
  const onClose = code => finish({ ok: false, error: code === 0 ? "login_not_confirmed" : "process_exit" });
  function finish(value) {
    if (result) return;
    const allowed = ["spawn_error", "process_exit", "login_not_confirmed", "login_failed",
      "session_save_failed", "unexpected_login_url", "session_stopping",
      // 具体登录原因必须原样传给界面，否则会被误显示成"账号或密码错误"。
      "site_shield", "auth_failed", "auth_rejected", "password_incorrect",
      "pin_rejected", "captcha_rejected", "credentials_not_verified", "login_connection_failed",
      "background_login_timeout", "background_login_unavailable", "background_verification_required",
      "browser_http_unavailable", "browser_members_unavailable", "browser_account_mismatch"];
    result = Object.freeze(value?.ok === true ? { ok: true }
      : { ok: false, error: allowed.includes(value?.error) ? value.error : "login_failed" });
    child.removeListener("error", onError);
    child.removeListener("close", onClose);
    resolveResult(result);
  }
  child.once("error", onError);
  child.once("close", onClose);
  return {
    finish,
    wait({ signal, timeoutMs = 120000 } = {}) {
      if (signal?.aborted) return Promise.resolve({ ok: false, error: "scan_cancelled" });
      if (result) return Promise.resolve(result);
      return new Promise(resolve => {
        let settled = false;
        let timer;
        const done = value => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        };
        const onAbort = () => done({ ok: false, error: "scan_cancelled" });
        signal?.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => done({ ok: false, error: "login_timeout" }), timeoutMs);
        timer.unref?.();
        promise.then(done);
      });
    },
  };
}

module.exports = { createSharedLoginCompletion };
