"use strict";

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");

function reserveLocalPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port > 1024 ? resolve(port) : reject(new Error("port_unavailable"))));
    });
  });
}

// Persistent warm headless Electron browser host for fast member login (CC-style).
// Keeps one isolated, sandboxed, cookie-free window warm at about:blank so member
// login skips cold-starting Chromium. Falls back seamlessly if unavailable.
class WarmBrowserService {
  constructor({ register = child => child, idleTimeoutMs = 60000 } = {}) {
    this.register = register;
    this.idleTimeoutMs = Number.isSafeInteger(idleTimeoutMs) && idleTimeoutMs > 0 ? idleTimeoutMs : 60000;
    this.child = null;
    this.directory = null;
    this.endpoint = null;
    this.closed = false;
    this.starting = false;
    this._startPromise = null;
    this._activeLeases = 0;
    this._idleTimer = null;
    this._slotTail = Promise.resolve();
  }

  async start({ appRoot, electronExec }) {
    if (this.closed) return;
    if (this.endpoint && this.child && this.child.exitCode === null) return;
    if (this._startPromise) return this._startPromise;
    this.starting = true;
    this._startPromise = (async () => {
      try {
        const execPath = electronExec || process.execPath;
        const hostScript = path.join(appRoot, "electron", "background_browser_host.js");
        if (!fs.existsSync(hostScript)) return;
        const privateRoot = path.join(appRoot, "logs", "sessions");
        fs.mkdirSync(privateRoot, { recursive: true, mode: 0o700 });
        const dir = path.join(privateRoot, `.warm-auth-${randomBytes(8).toString("hex")}`);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        this.directory = dir;

        const port = await reserveLocalPort();
        const nonce = randomBytes(24).toString("hex");
        const bootstrap = path.join(dir, "bootstrap.json");
        fs.writeFileSync(
          bootstrap,
          JSON.stringify({
            warm: true,
            origin: "https://www.ctb288.net",
            port,
            parentPid: process.pid,
            nonce,
          }),
          { mode: 0o600 }
        );

        const env = { ...process.env };
        delete env.ELECTRON_RUN_AS_NODE;
        delete env.ELECTRON_ENABLE_LOGGING;
        delete env.ELECTRON_LOG_FILE;

        const child = spawn(execPath, [hostScript, `--ctb988-auth-bootstrap=${bootstrap}`], {
          cwd: appRoot,
          env,
          windowsHide: true,
          stdio: "ignore",
        });
        this.child = child;
        this.register(child);
        child.once("exit", () => {
          if (this.child === child) {
            this.child = null;
            this.endpoint = null;
          }
        });

        const readyFile = path.join(dir, "ready.json");
        const deadline = Date.now() + 25000;
        while (!this.closed && Date.now() < deadline) {
          if (child.exitCode !== null) break;
          if (fs.existsSync(readyFile)) {
            try {
              const data = JSON.parse(fs.readFileSync(readyFile, "utf8"));
              if (data && data.port === port && data.pid === child.pid && data.nonce === nonce && data.hidden === true) {
                this.endpoint = `http://127.0.0.1:${port}`;
                return;
              }
            } catch (_) {}
          }
          await new Promise(r => setTimeout(r, 80));
        }
        if (!this.endpoint) this._cleanupCurrent();
      } catch (_) {
        this._cleanupCurrent();
      } finally {
        this.starting = false;
        this._startPromise = null;
      }
    })();
    return this._startPromise;
  }

  /**
   * 按需获取独占热浏览器登录槽位：
   * 1. 多账号串行排队，避免同时冷启动多个隐藏浏览器抢占 2 核 CPU；
   * 2. 首次登录按需启动 1 个热浏览器，后续账号直接复用（跳过冷启动）；
   * 3. 全部登录完成后闲置 2 分钟自动关闭热浏览器并释放内存。
   */
  async acquireSlot({ appRoot, electronExec } = {}) {
    if (this.closed) return () => {};
    let releaseSlot;
    const myTurn = new Promise(resolve => { releaseSlot = resolve; });
    const prev = this._slotTail;
    this._slotTail = prev.then(() => myTurn, () => myTurn);
    await prev;

    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
    this._activeLeases += 1;

    if (!this.closed && appRoot) {
      try {
        await this.start({ appRoot, electronExec });
      } catch (_) {}
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this._activeLeases = Math.max(0, this._activeLeases - 1);
      if (this._activeLeases === 0 && !this.closed && this.child) {
        if (this._idleTimer) clearTimeout(this._idleTimer);
        this._idleTimer = setTimeout(() => {
          this._idleTimer = null;
          if (this._activeLeases === 0 && !this.closed) {
            this._cleanupCurrent();
          }
        }, this.idleTimeoutMs);
        this._idleTimer.unref?.();
      }
      releaseSlot();
    };
  }

  environment() {
    if (!this.endpoint || !this.child || this.child.exitCode !== null || !this.directory) return {};
    return {
      CTB988_WARM_CDP_ENDPOINT: this.endpoint,
      CTB988_WARM_DIR: this.directory,
    };
  }

  _cleanupCurrent() {
    const dir = this.directory;
    const child = this.child;
    this.endpoint = null;
    this.child = null;
    this.directory = null;
    if (dir) {
      try { fs.writeFileSync(path.join(dir, "stop"), ""); } catch (_) {}
    }
    if (child && child.exitCode === null) {
      try { child.kill(); } catch (_) {}
    }
    if (dir) {
      setTimeout(() => {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
      }, 1500).unref?.();
    }
  }

  close() {
    this.closed = true;
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
    this._cleanupCurrent();
  }
}

module.exports = { WarmBrowserService };
