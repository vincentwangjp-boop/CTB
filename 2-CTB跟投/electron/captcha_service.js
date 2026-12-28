"use strict";

const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { StringDecoder } = require("node:string_decoder");

// Only OCR lives here; account sessions and all login/submit checks stay in callers.
class CaptchaService {
  constructor({ spawnProcess = spawn, register = child => child, startupMs = 30000 } = {}) {
    this.spawnProcess = spawnProcess;
    this.register = register;
    this.startupMs = startupMs;
    this.worker = null;
    this.closed = false;
  }

  start({ pythonCommand, cwd, env }) {
    if (this.closed || this.worker) return;
    const worker = { token: randomBytes(32).toString("hex"), port: null, buffer: "", decoder: new StringDecoder("utf8") };
    this.worker = worker;
    const fail = () => {
      clearTimeout(worker.timer);
      if (this.worker === worker) this.worker = null;
      try { worker.child?.stdin.end(); } catch (_) {}
      try { worker.child?.kill(); } catch (_) {}
    };
    try {
      const child = worker.child = this.spawnProcess(pythonCommand, ["-m", "ctb988_login.captcha_service"], {
        cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      });
      this.register(child);
      child.once("error", fail);
      child.once("close", () => { clearTimeout(worker.timer); if (this.worker === worker) this.worker = null; });
      child.stdin.on("error", fail);
      child.stderr.on("data", () => {});
      child.stdout.on("data", chunk => {
        if (this.worker !== worker) return;
        worker.buffer += worker.decoder.write(chunk);
        if (worker.buffer.length > 4096) return fail();
        let newline;
        while ((newline = worker.buffer.indexOf("\n")) >= 0) {
          const line = worker.buffer.slice(0, newline).trim();
          worker.buffer = worker.buffer.slice(newline + 1);
          if (line === "OCR_READY") {
            if (!worker.port) return fail();
            clearTimeout(worker.timer);
            continue;
          }
          if (!line.startsWith("OCR_SERVICE:")) continue;
          try {
            const result = JSON.parse(line.slice("OCR_SERVICE:".length));
            if (worker.port || !Number.isInteger(result.port) || result.port < 1 || result.port > 65535) return fail();
            worker.port = result.port;
          } catch (_) { fail(); }
        }
      });
      worker.timer = setTimeout(fail, this.startupMs);
      worker.timer.unref?.();
      child.stdin.write(JSON.stringify({ token: worker.token }) + "\n");
    } catch (_) { fail(); }
  }

  environment() {
    return this.worker?.port ? { CTB988_OCR_PORT: String(this.worker.port), CTB988_OCR_TOKEN: this.worker.token } : {};
  }

  close() {
    this.closed = true;
    const worker = this.worker;
    this.worker = null;
    if (!worker) return;
    clearTimeout(worker.timer);
    try { worker.child.stdin.end(); } catch (_) {}
    try { worker.child.kill(); } catch (_) {}
  }
}

module.exports = { CaptchaService };
