"use strict";
const http = require("node:http");
const https = require("node:https");
const zlib = require("node:zlib");
const { EventEmitter } = require("node:events");
const { performance } = require("node:perf_hooks");
const { endpoint } = require("./protocol");
const httpKeepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
const httpsKeepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });
function request(base, route, { token, body, timeout = 22000, signal, localAddress, fresh = false } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(route, base);
    const rawPayload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const compressBody = Boolean(rawPayload && rawPayload.length >= 1024);
    const payload = compressBody ? zlib.gzipSync(rawPayload, { level: 4 }) : rawPayload;
    const isHttps = url.protocol === "https:";
    const req = (isHttps ? https : http).request(url, { method: payload ? "POST" : "GET", signal, localAddress,
      agent: fresh ? false : (isHttps ? httpsKeepAliveAgent : httpKeepAliveAgent),
      headers: { "Accept-Encoding": "gzip", ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(fresh ? { Connection: "close" } : {}),
        ...(compressBody ? { "Content-Encoding": "gzip" } : {}),
        ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}) } }, res => {
      const chunks = []; let size = 0;
      res.on("data", chunk => { size += chunk.length; if (size > 9 * 1024 * 1024) req.destroy(new Error("response_too_large")); else chunks.push(chunk); });
      res.on("error", err => reject(new Error(err?.code ? `connection_lost:${err.code}` : "connection_lost")));
      res.on("end", () => {
        try {
          const rawBuf = Buffer.concat(chunks);
          const isGz = String(res.headers["content-encoding"] || "").toLowerCase().includes("gzip");
          const value = JSON.parse((isGz ? zlib.gunzipSync(rawBuf) : rawBuf).toString("utf8"));
          if (res.statusCode !== 200 || !value.ok) reject(new Error(value.reason || "sharing_request_failed")); else resolve(value);
        } catch (_) { reject(new Error("invalid_response")); }
      });
    });
    req.setTimeout(timeout, () => req.destroy(new Error("sharing_timeout")));
    req.on("error", err => reject(new Error(signal?.aborted ? "cancelled" : (err?.message === "sharing_timeout" ? "sharing_timeout" : (err?.code ? `connection_lost:${err.code}` : "connection_lost")))));
    req.end(payload);
  });
}
class SharingClient extends EventEmitter {
  constructor({ now = () => performance.now(), maxAgeMs = 120000, startupGraceMs = 15000 } = {}) {
    super(); this.now = now; this.maxAgeMs = maxAgeMs; this.startupGraceMs = startupGraceMs; this.members = new Map(); this.snapshots = new Map();
    this.active = false; this.connected = false; this.revision = 0; this.epoch = 0;
    this.startupGraceUntil = 0; this._manualDisconnect = false; this._hadUnexpectedDrop = false;
  }
  async connect(input) {
    // Reserve this attempt before yielding: logout or a newer connect may run
    // while the previous connection is being released.
    const closing = this.disconnect(), epoch = this.epoch;
    await closing;
    if (this.epoch !== epoch) return { ok: false, reason: "cancelled" };
    this._manualDisconnect = false;
    this._hadUnexpectedDrop = false;
    this.startupGraceUntil = this.now() + this.startupGraceMs;
    this.base = endpoint(input.url, { allowPlaintext: input.allowPlaintext ?? true }); this.credentials = { id: input.id, password: input.password, role: input.role };
    const abort = this.abort = new AbortController();
    const started = this.now();
    let result;
    try { result = await request(this.base, "/v1/login", { body: this.credentials, timeout: 10000, signal: abort.signal }); }
    catch (error) { if (this.epoch !== epoch) return { ok: false, reason: "cancelled" }; throw error; }
    if (this.epoch !== epoch) return { ok: false, reason: "cancelled" };
    this.token = result.token; this.active = true;
    this.apply(result.state, this.now() - started); this.loop(epoch).catch(() => {});
    this.timer = setInterval(() => this.expire(), 1000); this.timer.unref?.();
    return { ok: true };
  }
  apply(state, transitMs) {
    const previous = this.members; this.members = new Map(state.members.map(m => [m.id, m]));
    this.connected = true; this.revision = state.revision;
    for (const [id, member] of previous) {
      if (this.members.get(id)?.epoch !== member.epoch) { this.snapshots.delete(id); this.emit("revoked", id); }
    }
    const fresh = new Set();
    const inStartupGrace = this.now() < (this.startupGraceUntil || 0);
    const effectiveMaxAgeMs = inStartupGrace ? (this.maxAgeMs + this.startupGraceMs) : this.maxAgeMs;
    for (const value of state.snapshots) {
      if (this.members.get(value.member)?.epoch !== value.epoch) continue;
      fresh.add(value.member);
      const age = Math.max(0, value.ageMs) + transitMs;
      const old = this.snapshots.get(value.member);
      if (!value.unchanged && value.snapshot && age < effectiveMaxAgeMs && (!old || old.version !== value.version)) {
        const remainMs = Math.max(inStartupGrace ? 8000 : 0, this.maxAgeMs - age);
        const entry = { ...value, expires: this.now() + remainMs };
        this.snapshots.set(value.member, entry); this.emit("snapshot", value.member, entry.snapshot);
      } else if (value.unchanged && old && age < effectiveMaxAgeMs) {
        const remainMs = Math.max(inStartupGrace ? 8000 : 0, this.maxAgeMs - age);
        old.expires = Math.max(old.expires, this.now() + remainMs);
      }
    }
    this.lastApplyInfo = {
      rev: state.revision,
      transitMs: Math.round(transitMs),
      snapCount: (state.snapshots || []).length,
      ages: (state.snapshots || []).map(v => `${this.members.get(v.member)?.code || v.member}:${Math.round(v.ageMs)}ms`).join(","),
    };
    for (const id of this.snapshots.keys()) if (!fresh.has(id)) this.invalidate(id);
    this.expire(); this.uploads = state.uploads || [];
    this.viewResults = (state.viewResults || []).filter(view => this.members.get(view.member)?.epoch === view.epoch);
    this.emit("state", this.status()); this.emit("uploads", this.uploads); this.emit("requests", state.requests || []);
  }
  status() { return { active: this.active, connected: this.connected, members: [...this.members.values()],
    uploads: this.uploads || [], customer: this.credentials?.id || "" }; }
  current(id) { const entry = this.snapshots.get(id); return this.connected && this.members.has(id) && entry && entry.expires > this.now() ? entry.snapshot : null; }
  invalidate(id) { if (this.snapshots.delete(id)) this.emit("unavailable", id); }
  expire() { for (const [id, value] of this.snapshots) if (value.expires <= this.now()) this.invalidate(id); }
  lose() { this.connected = false; for (const id of [...this.snapshots.keys()]) this.invalidate(id); this.emit("state", this.status()); }
  async loop(epoch) {
    let consecutiveErrors = 0;
    while (this.active && this.epoch === epoch) {
      try {
        const started = this.now();
        const verList = [];
        for (const [id, entry] of this.snapshots) {
          if (entry && entry.version && entry.expires > started) verList.push(`${id}:${entry.version}`);
        }
        const verParam = verList.length ? `&versions=${encodeURIComponent(verList.join(",").slice(0, 3800))}` : "";
        const result = await request(this.base, `/v1/poll?revision=${this.revision}${verParam}`, { token: this.token, timeout: 18000, signal: this.abort.signal });
        if (this.epoch !== epoch) break;
        consecutiveErrors = 0;
        // Long-poll wait is not network transit. Server sends age at reply time;
        // expire unchanged data separately while a poll is pending.
        this.apply(result.state, Math.max(0, this.now() - started - (result.waitMs || 0)));
      } catch (error) {
        if (!this.active || this.epoch !== epoch) break;
        this.emit("poll-error", error?.message || "poll_failed");
        // Authentication loss never silently signs in again (next-login rules).
        if (["unauthorized", "login_denied"].includes(error.message)) { this.lose(); this.active = false; this.emit("login-required", error.message); break; }
        consecutiveErrors += 1;
        // 临开跑流量高峰期允许短时网络抖动重试（保留手里未满 2 分钟的有效快照继续跟投），连续错满 10 次真断网才清空离线
        if (consecutiveErrors >= 10) this.lose();
        const delayMs = consecutiveErrors < 4 ? 500 : 1200;
        await new Promise(resolve => { this.retry = setTimeout(resolve, delayMs); this.wakeRetry = resolve; });
      }
    }
  }
  async post(route, body) {
    if (!this.active || !this.connected) throw new Error("sharing_offline");
    return request(this.base, route, { body, token: this.token, timeout: 10000, signal: this.abort.signal });
  }
  async changePassword(input) {
    return this.post("/v1/change-password", { newPassword: input?.newPassword || "" });
  }
  async disconnect() {
    const old = this.active ? { base: this.base, token: this.token } : null;
    this._manualDisconnect = true;
    this.active = false; this.epoch++; this.abort?.abort(); clearInterval(this.timer); clearTimeout(this.retry); this.wakeRetry?.();
    this.lose(); this.members.clear(); this.credentials = null; this.token = null;
    if (old) request(old.base, "/v1/logout", { token: old.token, body: {}, timeout: 2000 }).catch(() => {});
  }
}
module.exports = { SharingClient, request };
