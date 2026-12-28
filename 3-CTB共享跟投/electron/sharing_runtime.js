"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { SharingClient } = require("../sharing/client");
const { SharedReceiver } = require("../sharing/receiver");
const { SharedProvider, readLines } = require("../sharing/provider");
const { endpoint } = require("../sharing/protocol");
const SHARING_ENDPOINT_MIGRATIONS = {
  "http://47.76.117.80:9050": "http://149.104.0.175:9050",
};

function migrateLegacySharingEndpoints(root) {
  if (!root) return;
  const targets = [
    path.join(root, "data", "shared-client", "connection.json"),
    path.join(root, "data", "shared-client", "server_endpoint.json"),
    path.join(root, "data", "full-client", "connection.json"),
    path.join(root, "data", "full-client", "server_endpoint.json"),
  ];
  for (const fp of targets) {
    try {
      if (!fs.existsSync(fp)) continue;
      const obj = JSON.parse(fs.readFileSync(fp, "utf8").replace(/^\uFEFF/, ""));
      if (!obj || typeof obj.url !== "string") continue;
      const norm = obj.url.trim().replace(/\/+$/, "");
      if (SHARING_ENDPOINT_MIGRATIONS[norm]) {
        obj.url = SHARING_ENDPOINT_MIGRATIONS[norm];
        const tmp = `${fp}.mig.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
        fs.renameSync(tmp, fp);
      }
    } catch (_) {}
  }
}

class SharingRuntime {
  constructor({ root, role, managed = false, connectionDir, testMode = false, guard, loadPlan, emit, notify, hold, pause, spawnReader, log = () => {} }) {
    Object.assign(this, { root, role, managed, testMode, loadPlan, notify, emit, log });
    if (!testMode) migrateLegacySharingEndpoints(root);
    const dirName = connectionDir || (role === "shared" ? "shared-client" : "full-client");
    this.file = path.join(root, "data", dirName, "connection.json");
    this.client = new SharingClient();
    this.receiver = new SharedReceiver({ client: this.client, guard, loadPlan, emit, hold, pause });
    this.provider = role === "full" ? new SharedProvider({ client: this.client, startReader: spawnReader }) : null;
    this._prevConnected = false;
    this.client.on("state", () => {
      const nowConnected = Boolean(this.client.connected);
      const base = this.status();
      if (this._prevConnected && !nowConnected && !this.client._manualDisconnect) {
        this.client._hadUnexpectedDrop = true;
        try { this.log("sharing_unexpected_disconnect", { role: this.role }); } catch (_) {}
        notify({ ...base, alert: "disconnected" });
        this._prevConnected = false;
        return;
      }
      if (!this._prevConnected && nowConnected && this.client._hadUnexpectedDrop) {
        this.client._hadUnexpectedDrop = false;
        try { this.log("sharing_reconnected", { role: this.role }); } catch (_) {}
        notify({ ...base, alert: "reconnected" });
        this._prevConnected = true;
        return;
      }
      this._prevConnected = nowConnected;
      notify(base);
    });
    this.client.on("snapshot", () => notify(this.status()));
    this.client.on("poll-error", reason => { try { this.log("sharing_poll_error", { role: this.role, reason }); } catch (_) {} });
    this.client.on("login-required", reason => {
      this._prevConnected = false;
      this.receiver.disconnect();
      try { this.log("sharing_login_required", { role: this.role, reason: reason || "unauthorized" }); } catch (_) {}
      notify({ ...this.status(), alert: "login_required", alertReason: reason || "unauthorized" });
    });
    this.client.on("revoked", id => notify({ ...this.status(), revoked: id }));
  }
  defaultEndpoint() {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(this.root, "data", "shared-client", "server_endpoint.json"), "utf8"));
      if (cfg && cfg.url) return endpoint(cfg.url, { allowPlaintext: true });
    } catch (_) {}
    return "http://149.104.0.175:9050";
  }
  settings() { if (this.testMode) return { url: "", id: "" }; try { const config = JSON.parse(fs.readFileSync(this.file, "utf8")); return { url: endpoint(config.url, { allowPlaintext: true }), id: String(config.id || "") }; } catch (_) { return { url: "", id: "" }; } }
  requireLogin() {
    if (!this.testMode) {
      try {
        const cfg = JSON.parse(fs.readFileSync(path.join(this.root, "data", "shared-client", "server_endpoint.json"), "utf8"));
        if (cfg && cfg.loginRequired === false) return false;
      } catch (_) {}
    }
    return this.managed || this.role === "shared" || Boolean(this.settings().url);
  }
  status() { return { role: this.role, ...this.client.status(), settings: this.settings(),
    required: this.requireLogin() }; }
  async connect(input) {
    const generation = this.connectionGeneration = (this.connectionGeneration || 0) + 1;
    this.receiver.disconnect(); this.provider?.stopReaders();
    try {
      const rawUrl = (input && typeof input.url === "string" && input.url.trim()) ? input.url.trim() : this.defaultEndpoint();
      const url = endpoint(rawUrl, { allowPlaintext: true });
      const result = await this.client.connect({ ...input, url, role: this.role });
      if (generation !== this.connectionGeneration) return { ok: false, reason: "cancelled" };
      if (!result.ok) {
        try { this.log("sharing_connect_failed", { role: this.role, reason: result.reason || "rejected" }); } catch (_) {}
        return result;
      }
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.file, JSON.stringify({ url, id: input.id }), { mode: 0o600 });
      await this.provider?.publishCatalog();
      if (generation !== this.connectionGeneration) return { ok: false, reason: "cancelled" };
      try { this.log("sharing_connect_ok", { role: this.role, id: String(input.id || "") }); } catch (_) {}
      this.notify(this.status()); return { ok: true };
    } catch (error) {
      if (generation !== this.connectionGeneration) return { ok: false, reason: "cancelled" };
      try { this.log("sharing_connect_error", { role: this.role, reason: error?.message || "unknown" }); } catch (_) {}
      await this.client.disconnect(); return { ok: false, reason: error.message === "authorization_expired"
      ? "软件授权已到期，请联系管理员续期后再登录" : "连接失败，请核对登录帐号、密码和绑定IP" }; }
  }
  async disconnect() {
    const generation = this.connectionGeneration = (this.connectionGeneration || 0) + 1;
    this.receiver.disconnect(); this.provider?.stopReaders(); await this.client.disconnect();
    if (generation === this.connectionGeneration) this.notify(this.status());
    return { ok: true };
  }
  async changePassword(input) {
    try {
      await this.client.changePassword({ newPassword: String(input?.newPassword || "") });
      try { this.log("sharing_change_password_ok", { id: this.client.credentials?.id || "" }); } catch (_) {}
      return { ok: true, id: this.client.credentials?.id || "", url: this.client.base || "" };
    } catch (error) {
      const code = String(error?.message || "");
      try { this.log("sharing_change_password_failed", { reason: code || "unknown" }); } catch (_) {}
      const map = {
        password_too_short: "新密码至少需要 8 位字符",
        sharing_offline: "当前未连接服务器，请先连接后再修改密码",
        unauthorized: "登录状态已失效，请重新登录后再修改",
      };
      return { ok: false, reason: map[code] || `修改失败（${code || "网络异常"}），请稍后重试` };
    }
  }
  canUse() { return !this.status().required || this.client.active; }
  async remember(params, result) {
    if (this.provider && result?.ok && Array.isArray(result.members) && !result.testMode && !result.dryRun) {
      try {
        await this.provider.remember(params, result.members);
        const activeCount = [...this.provider.sources.values()].filter(s => !s.synthetic && Array.isArray(s.members) && s.members.length > 0).length;
        try {
          this.log("sharing_remember_ok", {
            ok: Boolean(this.client.connected && activeCount > 0),
            count: result.members.length,
            status: this.client.connected ? "connected" : "disconnected",
            reason: `sources=${activeCount}`,
          });
        } catch (_) {}
      } catch (err) {
        try {
          this.log("sharing_remember_error", {
            ok: false,
            reason: err?.message || "unknown",
            status: this.client.connected ? "connected" : "disconnected",
          });
        } catch (_) {}
      }
    }
    return result;
  }
  validatePlans(plans) {
    if (this.role !== "shared") return true;
    if (!plans || typeof plans !== "object" || Array.isArray(plans)) return false;
    return Object.entries(plans).every(([name, cfg]) => {
      const prior = this.loadPlan(name);
      // An unchanged stopped plan can be retained even after its grant is removed.
      if (prior && JSON.stringify(prior) === JSON.stringify(cfg)) return true;
      const member = cfg && this.client.members.get(cfg.sharedMemberId);
      return this.client.connected && member && cfg.memberCode === member.code
        && cfg.subAccount === `共享·${member.provider}` && cfg.subUrl === "https://sharing.invalid"
        && !cfg.subPwd && !cfg.subPin;
    });
  }
}
module.exports = { SharingRuntime, readLines };
