"use strict";
const { createHash } = require("node:crypto");
const { StringDecoder } = require("node:string_decoder");
function makeSourceKey(username) {
  const user = String(username || "").trim().toLowerCase();
  return createHash("sha256").update(JSON.stringify(["ctb-subaccount", user])).digest("hex");
}
class SharedProvider {
  constructor({ client, startReader, now = () => performance.now(), log = () => {}, readerStaleMs = 45000 } = {}) {
    this.client = client; this.startReader = startReader; this.log = log; this.sources = new Map(); this.readers = new Map(); this.sequences = new Map();
    this.queues = new Map();
    this.lastOkLogAt = new Map();
    this.offlineSources = new Set();
    this.forgottenSources = new Set();
    this.readerStaleMs = Math.max(15000, Number(readerStaleMs) || 45000);
    this._watchdogTimer = null;
    this.consecutivePostErrors = 0;
    this.lastUploadsCount = -1;
    this.now = now; this.restartAfter = new Map();
    client.on("uploads", uploads => this.sync(uploads));
    client.on("requests", requests => this.query(requests));
    let wasConnected = false;
    client.on("state", state => {
      if (!state.connected) {
        wasConnected = false;
        this.stopReaders();
      } else if (!wasConnected) {
        wasConnected = true;
        this.publishCatalog().catch(() => {});
      }
    });
  }
  async remember(params, members) {
    const origin = new URL(params.url).origin;
    const username = params.username.trim();
    const key = makeSourceKey(username);
    const prev = this.sources.get(key);
    const urlChanged = Boolean(prev && prev.url && prev.url !== origin);
    this.offlineSources.delete(key);
    this.forgottenSources.delete(key);
    this.sources.set(key, { key, label: `${username} (${origin})`, url: origin, username,
      members: members.map(m => ({ code: String(m.code || m.account || m.memberCode || m.username || ""), name: String(m.name || m.memberName || "") })).filter(m => m.code) });
    if (urlChanged) {
      for (const [id, reader] of [...this.readers]) {
        if (reader.sourceKey === key) {
          this.readers.delete(id);
          this.queues.delete(id);
          this.lastOkLogAt.delete(id);
          this.restartAfter.delete(id);
          try { reader.stop(); } catch (_) {}
        }
      }
    }
    await this.publishCatalog();
    if (this.assignments && this.assignments.size > 0) this.sync([...this.assignments.values()]);
  }
  setSourceOnline(url, username, online) {
    const user = String(username || "").trim();
    if (!user) return;
    const key = makeSourceKey(user);
    if (!online) {
      const wasOffline = this.offlineSources.has(key);
      this.offlineSources.add(key);
      if (!wasOffline) {
        try { this.log("sharing_source_offline", { account: user, reason: "subaccount_offline_clear_snapshots" }); } catch (_) {}
      }
      for (const [id, reader] of [...this.readers]) {
        if (reader.sourceKey === key) {
          this._failReader(id, reader);
        }
      }
      return;
    }
    const wasOffline = this.offlineSources.delete(key);
    if (wasOffline) {
      try { this.log("sharing_source_online", { account: user, reason: "subaccount_online_resume_upload" }); } catch (_) {}
      for (const [id, member] of this.assignments || []) {
        if (member.source === key) this.restartAfter.delete(id);
      }
      if (this.assignments && this.assignments.size > 0) this.sync([...this.assignments.values()]);
    }
  }
  _ensureWatchdog() {
    if (this._watchdogTimer) return;
    this._watchdogTimer = setInterval(() => {
      if (this.readers.size === 0) {
        clearInterval(this._watchdogTimer);
        this._watchdogTimer = null;
        return;
      }
      const now = this.now();
      for (const [id, reader] of [...this.readers]) {
        if (!reader.ended && now - (reader.lastActivityAt || now) > this.readerStaleMs) {
          const memberCode = reader.memberCode || id;
          try { this.log("sharing_reader_watchdog_restart", { reason: `${memberCode}:stale_${Math.round((now - reader.lastActivityAt) / 1000)}s` }); } catch (_) {}
          this._failReader(id, reader);
        }
      }
    }, 10000);
    if (typeof this._watchdogTimer.unref === "function") this._watchdogTimer.unref();
  }
  async forgetSource(url, username) {
    const user = String(username || "").trim();
    if (!user) return;
    const key = makeSourceKey(user);
    this.forgottenSources.add(key);
    this.offlineSources.delete(key);
    this.sources.delete(key);
    for (const [id, reader] of [...this.readers]) {
      if (reader.sourceKey === key) {
        this.readers.delete(id);
        this.queues.delete(id);
        this.lastOkLogAt.delete(id);
        try { reader.stop(); } catch (_) {}
      }
    }
    try { this.log("sharing_source_forgotten", { account: user, reason: "plan_deleted" }); } catch (_) {}
    if (this.client.connected) {
      await this.client.post("/v1/catalog/remove", { source: key }).catch(() => {});
    }
    await this.publishCatalog({ force: true }).catch(() => {});
  }
  async publishCatalog({ force = false } = {}) {
    if (!this.client.connected) return;
    // 只有当本进程已经真正 remember 过至少一个非 synthetic 来源时才同步目录（或删除来源后强制同步）；
    // 子账号临时掉线只停采并清空实时快照，绝不把它从 /v1/catalog 剔除（否则 9050 标 available=0 会导致客户端误报「共享已取消」）。
    const realSources = [...this.sources.values()].filter(s => !s.synthetic && Array.isArray(s.members));
    if (!realSources.length && !force) return;
    await this.client.post("/v1/catalog", { sources: realSources.map(({ key, label, members }) => ({ key, label, members })) });
  }
  sync(uploads) {
    if (uploads.length !== this.lastUploadsCount) {
      this.lastUploadsCount = uploads.length;
      try { this.log("sharing_uploads_sync", { count: uploads.length, reason: uploads.map(m => m.code || m.id).slice(0, 10).join(",") }); } catch (_) {}
    }
    this.assignments = new Map(uploads.map(m => [m.id, m]));
    const ids = new Set(uploads.map(m => m.id));
    for (const [id, reader] of [...this.readers]) if (!ids.has(id)) {
      this.readers.delete(id);
      this.queues.delete(id);
      this.lastOkLogAt.delete(id);
      try { reader.stop(); } catch (_) {}
    }
    for (const id of this.restartAfter.keys()) if (!ids.has(id)) this.restartAfter.delete(id);
    for (const member of uploads) {
      if (this.forgottenSources.has(member.source)) continue;
      if (this.offlineSources.has(member.source)) {
        const existingReader = this.readers.get(member.id);
        if (existingReader) this._failReader(member.id, existingReader);
        continue;
      }
      const reader = this.readers.get(member.id);
      if (reader) {
        if (!reader.ended && member.lease !== reader.lastLease && typeof reader.stop.send === "function") {
          try {
            if (reader.stop.send({ lease: member.lease }) === false) this._failReader(member.id, reader);
            else reader.lastLease = member.lease;
          } catch (_) { this._failReader(member.id, reader); }
        }
        continue;
      }
      let source = this.sources.get(member.source);
      if (!source && typeof member.label === "string") {
        const m = /^(.+?)\s*\((https?:\/\/[^)]+)\)$/.exec(member.label.trim());
        if (m) {
          source = { key: member.source, label: member.label, username: m[1].trim(), url: m[2].trim(), members: [], synthetic: true };
          this.sources.set(member.source, source);
        }
      }
      if (!source) continue;
      if ((this.restartAfter.get(member.id) || 0) > this.now()) continue;
      this.restartAfter.delete(member.id);
      const marker = { epoch: this.client.epoch, initialLease: member.lease, lastLease: member.lease, sourceKey: member.source, memberCode: member.code || member.id, lastActivityAt: this.now(), ended: false, stop() {} }; this.readers.set(member.id, marker);
      this._ensureWatchdog();
      marker.requests = new Set();
      const publish = data => {
        // Do not queue business snapshots across a network failure.
        if (this.readers.get(member.id) !== marker || marker.ended || !this.client.connected || this.client.epoch !== marker.epoch) return;
        if (!data.failed) marker.lastActivityAt = this.now();
        if (data.viewResult) { this.client.post("/v1/view-result", data.viewResult).catch(() => {}); return; }
        const sequence = (this.sequences.get(member.id) || 0) + 1; this.sequences.set(member.id, sequence);
        const observed = performance.now();
        // A later poll must never lend its freshness to an older in-flight read.
        const readLease = data.lease || marker.initialLease;
        const memberTag = member.code || member.id;
        const prev = this.queues.get(member.id) || Promise.resolve();
        const next = prev.catch(() => {}).then(async () => {
          if (this.readers.get(member.id) !== marker || !this.client.connected || this.client.epoch !== marker.epoch) return;
          if (!data.failed && (marker.ended || performance.now() - observed > 5000)) {
            try { this.log("sharing_snapshot_error", { reason: `${memberTag}:${marker.ended ? "marker_ended" : "queue_stale_drop"}` }); } catch (_) {}
            return;
          }
          if (data.failed) {
            try { this.log("sharing_snapshot_error", { reason: `${memberTag}:reader_failed` }); } catch (_) {}
          }
          const lease = data.failed ? this.assignments.get(member.id)?.lease : readLease;
          const postStarted = performance.now();
          const payload = { ...data, member: member.id, sequence, lease };
          await this.client.post("/v1/snapshot", payload);
          const ms = Math.round(performance.now() - postStarted);
          this.consecutivePostErrors = 0;
          const lastLog = this.lastOkLogAt.get(member.id) || 0;
          if (ms > 1000 || postStarted - lastLog > 30000) {
            this.lastOkLogAt.set(member.id, postStarted);
            const kb = Math.round(Buffer.byteLength(JSON.stringify(payload), "utf8") / 1024);
            try { this.log("sharing_snapshot_ok", { ok: true, reason: `${memberTag} ${ms}ms ${kb}KB` }); } catch (_) {}
          }
        }).catch(err => {
          const msg = String(err?.message || "post_failed");
          const isTransportErr = msg.startsWith("connection_lost") || msg === "sharing_timeout" || msg === "sharing_offline" || msg === "unauthorized";
          try { this.log("sharing_snapshot_error", { reason: `${memberTag}:${msg}`, count: isTransportErr ? this.consecutivePostErrors + 1 : 0 }); } catch (_) {}
          if (isTransportErr) {
            this.consecutivePostErrors = (this.consecutivePostErrors || 0) + 1;
            if (this.consecutivePostErrors >= 3 && this.readers.get(member.id) === marker && this.client.epoch === marker.epoch && this.client.connected) {
              this.consecutivePostErrors = 0;
              this.client.lose();
            }
          }
        });
        this.queues.set(member.id, next);
        return next;
      };
      marker.finish = () => {
        if (this.readers.get(member.id) !== marker || marker.ended) return;
        try { this.log("sharing_snapshot_error", { reason: `${member.code || member.id}:reader_exited` }); } catch (_) {}
        // Keep this marker until the failure reaches the queue; removing it
        // now would cause the queue's identity check to drop the failure.
        const completion = publish({ failed: true }); marker.ended = true;
        this.restartAfter.set(member.id, this.now() + 3000);
        Promise.resolve(completion).finally(() => {
          if (this.readers.get(member.id) === marker) this.readers.delete(member.id);
          // 3 秒冷却结束后主动触发一次 sync，避免苦等 15 秒长轮询超时才重拉采集器
          const t = setTimeout(() => {
            if (this.client.connected && this.assignments && this.assignments.has(member.id) && !this.offlineSources.has(member.source)) {
              this.sync([...this.assignments.values()]);
            }
          }, 3100);
          if (typeof t.unref === "function") t.unref();
        });
      };
      try {
        const stop = this.startReader(source, member, publish, marker.finish);
        if (typeof stop !== "function") throw new Error("reader_start_failed");
        marker.stop = stop;
      } catch (_) { marker.finish(); }
    }
  }
  query(requests) {
    for (const request of requests) {
      const reader = this.readers.get(request.member);
      if (!reader || reader.ended || reader.requests.has(request.id) || typeof reader.stop.send !== "function") continue;
      reader.requests.add(request.id);
      while (reader.requests.size > 2000) reader.requests.delete(reader.requests.values().next().value);
      let sent = false;
      try { sent = reader.stop.send({ request: request.id, action: request.action, values: request.values }) !== false; } catch (_) {}
      if (!sent) {
        this._failReader(request.member, reader);
        Promise.resolve().then(() => this.client.post("/v1/view-result", { request: request.id, failed: true })).catch(() => {});
      }
    }
  }
  _failReader(id, reader) {
    if (this.readers.get(id) !== reader) return;
    reader.finish();
    try { reader.stop(); } catch (_) {}
  }
  stopReaders() {
    if (this._watchdogTimer) { clearInterval(this._watchdogTimer); this._watchdogTimer = null; }
    const readers = [...this.readers.values()]; this.readers.clear(); this.restartAfter.clear(); this.queues.clear(); this.lastOkLogAt.clear();
    for (const reader of readers) { try { reader.stop(); } catch (_) {} }
  }
}
function readLines(child, callback) {
  let buffer = ""; const decoder = new StringDecoder("utf8");
  child.stdout.on("data", chunk => {
    buffer += decoder.write(chunk);
    if (buffer.length > 12 * 1024 * 1024) { buffer = ""; callback({ failed: true }); return; }
    const lines = buffer.split(/\r?\n/); buffer = lines.pop();
    for (const line of lines) { try { callback(JSON.parse(line)); } catch (_) { callback({ failed: true }); } }
  });
}
module.exports = { SharedProvider, readLines };
