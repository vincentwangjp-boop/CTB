"use strict";

const { spawn } = require("node:child_process");
const path = require("node:path");
const { StringDecoder } = require("node:string_decoder");

// Private backend pipe. Never start a browser or log the response/credentials.
function readOwnUnsettledSnapshot({ origin, account, cwd, pythonCommand, env = process.env,
  spawnProcess = spawn, timeoutMs = 26000, market, limitsOnly = false, sessionDirectory, now = () => performance.now() }) {
  return new Promise((resolve) => {
    let child, timer, deadline, finished = false, output = "", errOut = "", size = 0;
    const decoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");
    const fail = { ok: false, error: limitsOnly ? "account_limits_unavailable" : "own_scan_unavailable" };
    const done = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(result);
    };
    const stop = (tag) => {
      if (finished) return;
      const tail = (errOut + errDecoder.end()).replace(/\s+/g, " ").trim().slice(-140);
      done({ ok: false, error: tag ? `${fail.error}:${tag}:${tail}` : fail.error });
      try { child?.kill(); } catch (_) {}
    };
    try {
      const parsed = new URL(origin);
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.origin !== origin || parsed.username || parsed.password
        || parsed.port || !["ctb988.com", "www.ctb988.com", "ctbwp.com", "www.ctbwp.com", "ctb288.net", "www.ctb288.net"].includes(parsed.hostname)
        || typeof account !== "string" || !account.trim() || account !== account.trim()
        || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) { done(fail); return; }
      deadline = now() + timeoutMs;
      child = spawnProcess(pythonCommand, ["-m", limitsOnly ? "ctb988_login.account_limits_read" : "ctb988_login.own_account_read"], {
        cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      });
      child.on("error", (e) => stop(`spawn_${e?.code || e?.message || "err"}`));
      child.stdin.on("error", () => stop("stdin_err"));
      child.stdout.on("error", () => stop("stdout_err"));
      child.stderr.on("error", () => stop("stderr_err"));
      child.stdout.on("data", (chunk) => {
        if (finished) return;
        size += Buffer.byteLength(chunk);
        if (size > 2_000_000) { stop("too_large"); return; }
        output += decoder.write(chunk);
      });
      child.stderr.on("data", (chunk) => {
        if (errOut.length < 1024) errOut += errDecoder.write(chunk);
      });
      child.on("close", (code) => {
        if (finished) return;
        try {
          const result = JSON.parse(output + decoder.end());
          if (now() >= deadline || code !== 0 || result?.ok !== true || result.snapshot?.source !== (limitsOnly ? "own-account-limits" : "own-unsettled")
            || result.snapshot.origin !== origin || result.snapshot.account !== account) {
            done({ ok: false, error: String(result?.error || (now() >= deadline ? "own_read_timeout" : (code !== 0 ? `own_read_exit_${code}` : fail.error))) });
            return;
          }
          done(result);
        } catch (_) {
          const tail = (errOut + errDecoder.end()).replace(/\s+/g, " ").trim().slice(-140);
          done({ ok: false, error: `${fail.error}:json_err:code=${code}:out=${output.length}:${tail}` });
        }
      });
      const remaining = deadline - now();
      if (remaining <= 0) { stop("expired_before_start"); return; }
      timer = setTimeout(() => stop("timer_timeout"), remaining);
      child.stdin.end(JSON.stringify({ origin, account, sessionDirectory: sessionDirectory || path.join(cwd, "logs", "sessions"),
        ...(market ? { market: { raceDate: market.raceDate, raceType: market.raceType, venue: market.venue, play: market.play } } : {}) }) + "\n");
    } catch (_) { stop(); }
  });
}

const readAccountLimits = (options) => readOwnUnsettledSnapshot({ ...options, limitsOnly: true });
module.exports = { readOwnUnsettledSnapshot, readAccountLimits };
