"use strict";

const { spawn } = require("node:child_process");
const path = require("node:path");
const { StringDecoder } = require("node:string_decoder");
const failed = (reason) => ({ ok: false, error: reason ? String(reason) : "own_scan_unavailable" });

// Long-lived, read-only HTTP workers. Each account/site and each lane owns its
// process: a slow display read cannot queue ahead of a pre-submit baseline.
class OwnAccountReaderPool {
  constructor({ spawnProcess = spawn, idleMs = 30 * 60 * 1000, now = () => performance.now() } = {}) {
    this.spawnProcess = spawnProcess;
    this.idleMs = idleMs;
    this.now = now;
    this.workers = new Map();
    this.closed = false;
  }

  read({ origin, account, cwd, pythonCommand, env = process.env, timeoutMs = 26000, market, purpose = "baseline", sessionDirectory, signal }) {
    let request, key, deadline;
    try {
      const url = new URL(origin);
      if (this.closed || signal?.aborted || !["http:", "https:"].includes(url.protocol) || url.origin !== origin
        || url.username || url.password || url.port
        || !["ctb988.com", "www.ctb988.com", "ctbwp.com", "www.ctbwp.com", "ctb288.net", "www.ctb288.net"].includes(url.hostname)
        || typeof account !== "string" || !account.trim() || account !== account.trim()
        || typeof cwd !== "string" || typeof pythonCommand !== "string"
        || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !["baseline", "display", "review", "recovery"].includes(purpose)) {
        return Promise.resolve(failed());
      }
      // 同账号/同站点合并为单一有序队列（不再按 purpose 拆成多个并发 Python 进程轰炸同一张通行证），
      // 且 baseline/review/recovery 高优插队在 display 之前，确保绝不拖慢下单基线与复核。
      key = JSON.stringify([path.resolve(cwd), pythonCommand, origin, account, sessionDirectory || ""]);
      request = { origin, account, sessionDirectory: sessionDirectory || path.join(cwd, "logs", "sessions"),
        ...(market ? { market: { raceDate: market.raceDate, raceType: market.raceType, venue: market.venue, play: market.play } } : {}) };
      deadline = this.now() + timeoutMs;
    } catch (_) { return Promise.resolve(failed()); }
    return new Promise(resolve => {
      let worker = this.workers.get(key);
      if (!worker) {
        worker = { key, origin, account, queue: [], active: null, buffer: "", decoder: new StringDecoder("utf8"), ended: false };
        this.workers.set(key, worker);
        try {
          const child = worker.child = this.spawnProcess(pythonCommand, ["-m", "ctb988_login.own_account_read", "--persistent"], {
            cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
          });
          child.on("error", (e) => this._retire(worker, "child error: " + e.message));
          child.on("close", (c) => this._retire(worker, "child close code: " + c));
          child.stdin.on("error", (e) => this._retire(worker, "stdin error: " + e.message));
          child.stdout.on("error", (e) => this._retire(worker, "stdout error: " + e.message));
          child.stderr.on("error", (e) => this._retire(worker, "stderr error: " + e.message));
          child.stderr.on("data", () => {}); // Never expose response/secrets/tracebacks.
          child.stdout.on("data", chunk => this._output(worker, chunk));
        } catch (e) { this._retire(worker, "spawn catch: " + e.message); }
      }
      if (worker.ended) { resolve(failed()); return; }
      clearTimeout(worker.idleTimer);
      const priority = purpose === "display" ? 1 : 0;
      const task = { request, deadline, priority };
      task.resolve = result => {
        clearTimeout(task.timer);
        signal?.removeEventListener("abort", cancel);
        resolve(result);
      };
      const cancel = () => {
        // An active pipe has no response IDs: discard it so its late response
        // cannot satisfy a later read. A queued cancellation leaves it intact.
        if (worker.active === task) this._retire(worker);
        else {
          const index = worker.queue.indexOf(task);
          if (index >= 0) { worker.queue.splice(index, 1); task.resolve(failed()); }
        }
      };
      // The caller's budget includes waiting in this account's lane. Expiring
      // a queued read must not kill an unrelated read that is still active.
      task.timer = setTimeout(cancel, Math.max(0, deadline - this.now()));
      if (task.priority === 0) {
        const firstLow = worker.queue.findIndex(item => item.priority > 0);
        if (firstLow >= 0) worker.queue.splice(firstLow, 0, task);
        else worker.queue.push(task);
      } else {
        worker.queue.push(task);
      }
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      this._next(worker);
    });
  }

  _next(worker) {
    if (worker.ended || worker.active) return;
    const task = worker.queue.shift();
    if (!task) {
      worker.idleTimer = setTimeout(() => this._retire(worker), this.idleMs);
      worker.idleTimer.unref?.();
      return;
    }
    if (this.now() >= task.deadline) {
      clearTimeout(task.timer); task.resolve(failed()); this._next(worker); return;
    }
    worker.active = task;
    worker.timer = task.timer;
    try { worker.child.stdin.write(JSON.stringify(task.request) + "\n"); }
    catch (e) { this._retire(worker, "stdin write catch: " + e.message); }
  }

  _output(worker, chunk) {
    if (worker.ended) return;
    worker.buffer += worker.decoder.write(chunk);
    if (Buffer.byteLength(worker.buffer) > 2_000_000) { this._retire(worker, "buffer exceeded"); return; }
    const newline = worker.buffer.indexOf("\n");
    if (newline < 0) return;
    try {
      const result = JSON.parse(worker.buffer.slice(0, newline));
      worker.buffer = worker.buffer.slice(newline + 1);
      if (!worker.active) { this._retire(worker, "no active task"); return; }
      if (this.now() >= worker.active.deadline) { this._retire(worker, "active deadline passed"); return; }
      if (worker.buffer.trim()) { this._retire(worker, "buffer has extra data: " + worker.buffer); return; }
      if (result?.ok !== true) { this._retire(worker, "result not ok: " + result?.error); return; }
      if (result.snapshot?.source !== "own-unsettled") { this._retire(worker, "source mismatch: " + result.snapshot?.source); return; }
      if (result.snapshot.origin !== worker.origin) { this._retire(worker, "origin mismatch: " + result.snapshot.origin + " vs " + worker.origin); return; }
      if (result.snapshot.account !== worker.account) { this._retire(worker, "account mismatch: " + result.snapshot.account + " vs " + worker.account); return; }
      clearTimeout(worker.timer);
      const task = worker.active;
      worker.active = null;
      task.resolve(result);
      this._next(worker);
    } catch (e) { this._retire(worker, "parse output catch: " + e.message); }
  }

  _retire(worker, reason = "unknown") {
    if (worker.ended) return;
    if (process.env.DEBUG_READER_POOL) console.log("[ReaderPool Retire]", reason);
    worker.ended = true;
    clearTimeout(worker.timer);
    clearTimeout(worker.idleTimer);
    if (this.workers.get(worker.key) === worker) this.workers.delete(worker.key);
    if (worker.active) worker.active.resolve(failed(reason));
    worker.active = null;
    for (const task of worker.queue.splice(0)) { clearTimeout(task.timer); task.resolve(failed()); }
    try { worker.child?.kill(); } catch (_) {}
  }

  close() {
    this.closed = true;
    for (const worker of [...this.workers.values()]) this._retire(worker);
  }
}

module.exports = { OwnAccountReaderPool };
