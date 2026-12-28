"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const https = require("node:https");
const { loadUpdateConfig, getOrCreateMachineId, resolveAutoClientLabel } = require("./auto_updater");

const recentErrorLines = [];
const MAX_RECENT_ERRORS = 120;
const lastUploadAtByType = new Map();
const AUTO_UPLOAD_COOLDOWN_MS = 3 * 60 * 1000;

function sanitizeLogText(text) {
  if (!text) return "";
  let out = String(text);
  const rules = [
    [/("?(?:password|pass2|passwd|pin|pinCode|cookie|JSESSIONID|authorization|secret|token)"?\s*[:=]\s*)"[^"]*"/gi, '$1"***"'],
    [/('?(?:password|pass2|passwd|pin|pinCode|cookie|JSESSIONID|authorization|secret|token)'?\s*[:=]\s*)'[^']*'/gi, "$1'***'"],
    [/\b(password|pass2|passwd|pin|cookie|JSESSIONID|token)\s*=\s*([^\s&;,\r\n]+)/gi, "$1=***"],
  ];
  for (const [re, rep] of rules) {
    out = out.replace(re, rep);
  }
  return out;
}

function recordRuntimeError(tag, detail) {
  const ts = new Date().toISOString();
  const line = `[${ts}] [${tag}] ${sanitizeLogText(detail)}`.slice(0, 1000);
  recentErrorLines.push(line);
  if (recentErrorLines.length > MAX_RECENT_ERRORS) {
    recentErrorLines.splice(0, recentErrorLines.length - MAX_RECENT_ERRORS);
  }
}

function readTail(filePath, maxBytes = 64 * 1024) {
  try {
    if (!fs.existsSync(filePath)) return "";
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return "";
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return sanitizeLogText(buf.toString("utf8"));
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    return "";
  }
}

function collectClientLogs(appRoot) {
  const logs = [];
  if (recentErrorLines.length > 0) {
    logs.push({
      name: "runtime_errors.log",
      content: recentErrorLines.join("\n"),
    });
  }
  const logDir = path.join(appRoot, "logs");
  if (fs.existsSync(logDir)) {
    try {
      const candidates = fs.readdirSync(logDir)
        .filter((f) => /\.(log|txt)$/i.test(f))
        .map((f) => {
          const full = path.join(logDir, f);
          let mtime = 0;
          try { mtime = fs.statSync(full).mtimeMs; } catch (_) {}
          return { name: f, full, mtime };
        })
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, 5);
      for (const item of candidates) {
        const content = readTail(item.full, 60 * 1024);
        if (content) {
          logs.push({ name: item.name, content });
        }
      }
    } catch (_) {}
  }
  return logs;
}

function postJson(urlStr, payload, headers = {}, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(urlStr); } catch (e) { reject(e); return; }
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const mod = parsed.protocol === "https:" ? https : http;
    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": String(body.length),
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          try {
            const parsedBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            resolve({ status: res.statusCode, body: parsedBody });
          } catch (_) {
            resolve({ status: res.statusCode, body: null });
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("upload_timeout")));
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

async function uploadFaultLogs(appRoot, { eventType = "manual", summary = "", force = false } = {}) {
  const cfg = loadUpdateConfig(appRoot);
  if (!cfg) return { ok: false, error: "update_config_missing" };
  if (!force && cfg.autoUploadLogs === false) {
    return { ok: false, skipped: true, error: "auto_upload_disabled" };
  }
  if (!force) {
    const now = Date.now();
    const prev = lastUploadAtByType.get(eventType) || 0;
    if (now - prev < AUTO_UPLOAD_COOLDOWN_MS) {
      return { ok: false, skipped: true, error: "rate_limited" };
    }
    lastUploadAtByType.set(eventType, now);
  }

  const baseUrl = cfg.serverUrl.replace(/\/+$/, "");
  const payload = {
    channel: cfg.channel,
    version: cfg.version || "0.0.0",
    machineId: getOrCreateMachineId(appRoot),
    hostname: os.hostname(),
    clientLabel: resolveAutoClientLabel(appRoot, cfg),
    eventType,
    summary: sanitizeLogText(summary || `${eventType} report`),
    logs: collectClientLogs(appRoot),
  };

  try {
    const res = await postJson(
      `${baseUrl}/api/logs/upload`,
      payload,
      cfg.clientToken ? { "X-Client-Token": cfg.clientToken } : {},
      10000
    );
    if (res.status === 200 && res.body && res.body.ok) {
      return { ok: true, logId: res.body.logId };
    }
    return { ok: false, error: (res.body && res.body.error) || `http_${res.status}` };
  } catch (err) {
    return { ok: false, error: err.message || "upload_failed" };
  }
}

let remotePullTimer = null;
let remotePullInFlight = false;

function getJson(urlStr, headers = {}, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(urlStr); } catch (e) { reject(e); return; }
    const mod = parsed.protocol === "https:" ? https : http;
    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: "GET",
        agent: false,
        headers: { Connection: "close", ...headers },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
          } catch (_) {
            resolve({ status: res.statusCode, body: null });
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("pull_check_timeout")));
    req.on("error", reject);
    req.end();
  });
}

function startRemoteLogPullWatcher(appRoot) {
  if (remotePullTimer || !appRoot) return;
  const pollOnce = async () => {
    if (remotePullInFlight) return;
    const cfg = loadUpdateConfig(appRoot);
    if (!cfg || !cfg.serverUrl || !cfg.channel) return;
    remotePullInFlight = true;
    try {
      const baseUrl = cfg.serverUrl.replace(/\/+$/, "");
      const machineId = getOrCreateMachineId(appRoot);
      const url = `${baseUrl}/api/logs/pull-check?channel=${encodeURIComponent(cfg.channel)}&machine=${encodeURIComponent(machineId)}`;
      const res = await getJson(url, cfg.clientToken ? { "X-Client-Token": cfg.clientToken } : {}, 6000);
      if (res.status === 200 && res.body && res.body.ok && res.body.pull === true) {
        await uploadFaultLogs(appRoot, {
          eventType: "remote_pull",
          summary: "管理员远程拉取最新日志",
          force: true,
        });
      }
    } catch (_) {
      // 静默忽略网络波动，绝不影响主业务
    } finally {
      remotePullInFlight = false;
    }
  };
  remotePullTimer = setInterval(pollOnce, 60000);
  if (typeof remotePullTimer.unref === "function") remotePullTimer.unref();
}

function installGlobalFaultHooks(appRoot) {
  process.on("uncaughtException", (err) => {
    const msg = err && (err.stack || err.message) ? String(err.stack || err.message) : String(err);
    recordRuntimeError("uncaughtException", msg);
    uploadFaultLogs(appRoot, { eventType: "uncaughtException", summary: msg.slice(0, 240) }).catch(() => {});
  });
  process.on("unhandledRejection", (reason) => {
    const msg = reason && (reason.stack || reason.message) ? String(reason.stack || reason.message) : String(reason);
    recordRuntimeError("unhandledRejection", msg);
    uploadFaultLogs(appRoot, { eventType: "unhandledRejection", summary: msg.slice(0, 240) }).catch(() => {});
  });
  startRemoteLogPullWatcher(appRoot);
  setTimeout(() => {
    try {
      const logDir = path.join(appRoot, "logs");
      if (!fs.existsSync(logDir)) return;
      const cutoff = Date.now() - 3 * 24 * 60 * 60 * 1000;
      const files = fs.readdirSync(logDir)
        .map((n) => {
          const fp = path.join(logDir, n);
          try { const st = fs.statSync(fp); return st.isFile() ? { fp, mtime: st.mtimeMs } : null; } catch (_) { return null; }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtime - a.mtime);
      for (let i = 0; i < files.length; i++) {
        if (i >= 30 || files[i].mtime < cutoff) {
          try { fs.unlinkSync(files[i].fp); } catch (_) {}
        }
      }
    } catch (_) {}
  }, 5000).unref?.();
}

function reportAutoFault(appRoot, eventType, summary) {
  if (!appRoot || !eventType) return;
  try {
    recordRuntimeError(eventType, summary || eventType);
    uploadFaultLogs(appRoot, { eventType, summary: summary || eventType, force: false }).catch(() => {});
  } catch (_) {}
}

function maybeAutoUploadFollowEvent(appRoot, event, fields) {
  if (!appRoot || !event || !fields || typeof fields !== "object") return;
  if (event === "submit_order" && fields.ok === false) {
    reportAutoFault(appRoot, "order_submit_failed", `plan=${fields.plan || ""} race=${fields.race || ""} play=${fields.play || ""} reason=${fields.reason || fields.status || "failed"}`);
    return;
  }
  if (event === "keepalive_check" && fields.status === "expired") {
    const accTag = fields.account ? ` account=${fields.account}` : "";
    reportAutoFault(appRoot, "session_expired", `mode=${fields.mode || ""}${accTag} reason=${fields.reason || "expired"} source=${fields.source || ""}`);
    return;
  }
  if (event === "start_plan" && fields.ok === false && fields.reason !== "follow_login_unconfirmed") {
    reportAutoFault(appRoot, "start_plan_failed", `plan=${fields.plan || ""} reason=${fields.reason || fields.status || "failed"}`);
  }
}

module.exports = {
  sanitizeLogText,
  recordRuntimeError,
  collectClientLogs,
  uploadFaultLogs,
  installGlobalFaultHooks,
  reportAutoFault,
  maybeAutoUploadFollowEvent,
};
