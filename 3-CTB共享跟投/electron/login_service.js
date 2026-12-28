"use strict";

const net = require("node:net");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { StringDecoder } = require("node:string_decoder");

class LoginService {
  constructor({ spawnProcess = spawn, register = child => child, startupMs = 30000 } = {}) {
    this.spawnProcess = spawnProcess;
    this.register = register;
    this.startupMs = startupMs;
    this.worker = null;
    this.closed = false;
  }

  start({ pythonCommand, cwd, env }) {
    if (this.closed || this.worker) return;
    const worker = {
      token: randomBytes(32).toString("hex"),
      port: null,
      ready: false,
      buffer: "",
      decoder: new StringDecoder("utf8"),
    };
    this.worker = worker;
    const fail = () => {
      clearTimeout(worker.timer);
      if (this.worker === worker) this.worker = null;
      try { worker.child?.stdin.end(); } catch (_) {}
      try { worker.child?.kill(); } catch (_) {}
    };
    try {
      const child = worker.child = this.spawnProcess(pythonCommand, ["-m", "ctb988_login.login_service"], {
        cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      });
      this.register(child);
      child.once("error", fail);
      child.once("close", () => {
        clearTimeout(worker.timer);
        if (this.worker === worker) this.worker = null;
      });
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
          if (line === "LOGIN_READY") {
            if (!worker.port) return fail();
            worker.ready = true;
            clearTimeout(worker.timer);
            continue;
          }
          if (!line.startsWith("LOGIN_SERVICE:")) continue;
          try {
            const result = JSON.parse(line.slice("LOGIN_SERVICE:".length));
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

  isAvailable() {
    return Boolean(this.worker && this.worker.port && !this.closed);
  }

  request(payload, { timeoutMs = 25000 } = {}) {
    const worker = this.worker;
    if (!worker || !worker.port || this.closed) {
      return Promise.resolve({ ok: false, fallback: true, error: "login_service_unavailable" });
    }
    return new Promise((resolve) => {
      let done = false;
      let buf = "";
      const finish = (res) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { sock.destroy(); } catch (_) {}
        resolve(res);
      };
      const sock = net.createConnection({ host: "127.0.0.1", port: worker.port });
      const timer = setTimeout(() => finish({ ok: false, fallback: true, error: "login_service_timeout" }), timeoutMs);
      timer.unref?.();
      sock.once("error", () => finish({ ok: false, fallback: true, error: "login_service_error" }));
      sock.once("connect", () => {
        try {
          sock.write(JSON.stringify({ ...payload, token: worker.token }) + "\n");
        } catch (_) {
          finish({ ok: false, fallback: true, error: "login_service_write_error" });
        }
      });
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          try {
            finish(JSON.parse(buf.slice(0, nl)));
          } catch (_) {
            finish({ ok: false, fallback: true, error: "login_service_parse_error" });
          }
        }
      });
      sock.once("end", () => {
        if (!done) {
          try { finish(JSON.parse(buf.trim())); }
          catch (_) { finish({ ok: false, fallback: true, error: "login_service_eof" }); }
        }
      });
    });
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

module.exports = { LoginService };
