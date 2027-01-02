"use strict";

// 统一真 Chrome 网络出口（基于 Electron 内置 Chromium net.request）
// - 在 Electron 主进程就绪后，自动走 Chromium BoringSSL 真 Chrome TLS/HTTP2 网络栈；
// - 在非 Electron（单元测试 / CLI）环境下返回 unavailable，由调用方自动回退原生 Node http/https；
// - 同时提供仅限 127.0.0.1 + 随机一次性密钥的本机桥接服务，供 Python 子进程（读实投/限额/登录）借用同一套真 Chrome 网络引擎。

const http = require("node:http");
const { randomBytes } = require("node:crypto");

const ALLOWED_BRIDGE_HOSTS = new Set([
  "ctb988.com",
  "www.ctb988.com",
  "ctbwp.com",
  "www.ctbwp.com",
  "ctb288.net",
  "www.ctb288.net",
  "127.0.0.1",
  "localhost",
]);

const INTERNAL_REQ_ID_HEADER = "x-ctb-req-id";
let sharedMemorySession = null;
const webReqIdToReqId = new Map();
const recentRedirectSetCookies = new Map();
let nextReqSeq = 0;

function createRequestId() {
  nextReqSeq = (nextReqSeq + 1) % 1000000000;
  return `${process.pid}-${Date.now()}-${nextReqSeq}-${randomBytes(4).toString("hex")}`;
}

function getSharedChromeSession() {
  if (sharedMemorySession) return sharedMemorySession;
  try {
    const electron = require("electron");
    if (electron && electron.session && typeof electron.session.fromPartition === "function") {
      const ses = electron.session.fromPartition("memory:ctb988-chrome-http");
      if (ses && ses.webRequest && typeof ses.webRequest.onBeforeSendHeaders === "function") {
        ses.webRequest.onBeforeSendHeaders((details, callback) => {
          const reqHeaders = details?.requestHeaders ? { ...details.requestHeaders } : {};
          try {
            let foundReqId = "";
            for (const k of Object.keys(reqHeaders)) {
              if (String(k).toLowerCase() === INTERNAL_REQ_ID_HEADER) {
                foundReqId = Array.isArray(reqHeaders[k]) ? String(reqHeaders[k][0] || "") : String(reqHeaders[k] || "");
                delete reqHeaders[k];
              }
            }
            if (foundReqId && details?.id !== undefined) {
              webReqIdToReqId.set(details.id, { reqId: foundReqId, at: Date.now() });
              if (webReqIdToReqId.size > 256) {
                const cutoff = Date.now() - 30000;
                for (const [k, v] of webReqIdToReqId) {
                  if (v.at < cutoff) webReqIdToReqId.delete(k);
                }
              }
            }
          } catch (_) {}
          callback({ cancel: false, requestHeaders: reqHeaders });
        });
      }
      if (ses && ses.webRequest && typeof ses.webRequest.onHeadersReceived === "function") {
        ses.webRequest.onHeadersReceived((details, callback) => {
          try {
            const mapped = details?.id !== undefined ? webReqIdToReqId.get(details.id) : null;
            if (details?.id !== undefined) {
              webReqIdToReqId.delete(details.id);
            }
            const sc = Number(details?.statusCode || 0);
            if (mapped && mapped.reqId && [301, 302, 303, 307, 308].includes(sc) && details?.responseHeaders) {
              const raw = details.responseHeaders["Set-Cookie"] ?? details.responseHeaders["set-cookie"];
              const list = Array.isArray(raw) ? raw.map(String) : (raw ? [String(raw)] : []);
              if (list.length > 0) {
                recentRedirectSetCookies.set(mapped.reqId, { list, at: Date.now() });
                if (recentRedirectSetCookies.size > 128) {
                  const cutoff = Date.now() - 30000;
                  for (const [k, v] of recentRedirectSetCookies) {
                    if (v.at < cutoff) recentRedirectSetCookies.delete(k);
                  }
                }
              }
            }
          } catch (_) {}
          callback({ cancel: false });
        });
      }
      sharedMemorySession = ses;
      return sharedMemorySession;
    }
  } catch (_) {}
  return null;
}

function takeRedirectSetCookies(reqId) {
  if (!reqId) return [];
  const rec = recentRedirectSetCookies.get(reqId);
  if (!rec) return [];
  recentRedirectSetCookies.delete(reqId);
  if (Date.now() - rec.at > 30000) return [];
  return rec.list;
}

function cleanupRequestTracking(reqId) {
  if (!reqId) return;
  recentRedirectSetCookies.delete(reqId);
  for (const [detailsId, entry] of webReqIdToReqId) {
    if (entry.reqId === reqId) {
      webReqIdToReqId.delete(detailsId);
    }
  }
}

function getElectronNet() {
  try {
    const electron = require("electron");
    if (electron && electron.net && typeof electron.net.request === "function") {
      if (!electron.app || typeof electron.app.isReady !== "function" || electron.app.isReady()) {
        return electron.net;
      }
    }
  } catch (_) {}
  return null;
}

function isChromeNetAvailable() {
  return Boolean(getElectronNet());
}

function normalizeHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== "object") return out;
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined || v === null) continue;
    const lk = String(k).toLowerCase();
    // Chromium net.request 自动管理 Host、Content-Length、Accept-Encoding、Connection
    if (lk === "host" || lk === "content-length" || lk === "connection" || lk === "accept-encoding" || lk === INTERNAL_REQ_ID_HEADER) continue;
    out[k] = Array.isArray(v) ? v.join(", ") : String(v);
  }
  return out;
}

function extractSetCookies(headers) {
  if (!headers || typeof headers !== "object") return [];
  const raw = headers["set-cookie"] ?? headers["Set-Cookie"];
  if (!raw) return [];
  return Array.isArray(raw) ? raw.map(String) : [String(raw)];
}

/**
 * 使用 Electron 内置真 Chrome 网络引擎发起单次 HTTP/HTTPS 请求（不自动跟随重定向，不混用持久化 Cookie）。
 * @returns {Promise<{ ok: boolean, statusCode: number, headers: object, setCookies: string[], location: string, body: Buffer, truncated?: boolean, error?: string, reason?: string }>}
 */
function chromeRequest({
  url,
  method = "GET",
  headers = {},
  body = null,
  timeoutMs = 15000,
  maxBytes = 2 * 1024 * 1024,
  onDispatched = null,
}) {
  const net = getElectronNet();
  if (!net) {
    return Promise.resolve({ ok: false, statusCode: 0, headers: {}, setCookies: [], location: "", body: Buffer.alloc(0), error: "chrome_net_unavailable", reason: "chrome_net_unavailable" });
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let req = null;
    const reqId = createRequestId();
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      cleanupRequestTracking(reqId);
      resolve(result);
    };
    try {
      const memSession = getSharedChromeSession();
      req = net.request({
        method: String(method || "GET").toUpperCase(),
        url: String(url),
        redirect: "manual",
        useSessionCookies: false,
        ...(memSession ? { session: memSession } : {}),
      });

      const safeHeaders = normalizeHeaders(headers);
      for (const [k, v] of Object.entries(safeHeaders)) {
        try { req.setHeader(k, v); } catch (_) {}
      }
      if (memSession) {
        try { req.setHeader(INTERNAL_REQ_ID_HEADER, reqId); } catch (_) {}
      }

      const limitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15000;
      timer = setTimeout(() => {
        try { req.abort(); } catch (_) {}
        finish({ ok: false, statusCode: 0, headers: {}, setCookies: [], location: "", body: Buffer.alloc(0), error: "timeout", reason: "timeout" });
      }, limitMs);
      if (typeof timer.unref === "function") timer.unref();

      let redirectedInfo = null;
      req.on("redirect", (statusCode, _method, redirectUrl, responseHeaders) => {
        const directSetCookies = extractSetCookies(responseHeaders);
        const mergedSetCookies = directSetCookies.length > 0
          ? directSetCookies
          : takeRedirectSetCookies(reqId);
        redirectedInfo = {
          statusCode: Number(statusCode || 302),
          headers: responseHeaders || {},
          location: String(redirectUrl || (responseHeaders && (responseHeaders.location || responseHeaders.Location)) || ""),
        };
        try { req.abort(); } catch (_) {}
        finish({
          ok: true,
          statusCode: redirectedInfo.statusCode,
          headers: redirectedInfo.headers,
          setCookies: mergedSetCookies,
          location: redirectedInfo.location,
          body: Buffer.alloc(0),
        });
      });

      req.on("response", (res) => {
        const statusCode = Number(res.statusCode || 0);
        const resHeaders = res.headers || {};
        const setCookies = extractSetCookies(resHeaders);
        const rawLoc = resHeaders.location || resHeaders.Location || "";
        const location = Array.isArray(rawLoc) ? String(rawLoc[0] || "") : String(rawLoc || "");

        // 某些 Electron 版本 3xx 会直接走 response 而不是 redirect
        if ([301, 302, 303, 307, 308].includes(statusCode)) {
          const merged3xxCookies = setCookies.length > 0
            ? setCookies
            : takeRedirectSetCookies(reqId);
          try { req.abort(); } catch (_) {}
          return finish({
            ok: true,
            statusCode,
            headers: resHeaders,
            setCookies: merged3xxCookies,
            location,
            body: Buffer.alloc(0),
          });
        }

        const chunks = [];
        let total = 0;
        let truncated = false;
        let completed = false;

        res.on("data", (chunk) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (maxBytes > 0 && total > maxBytes) {
            truncated = true;
            try { req.abort(); } catch (_) {}
            return finish({
              ok: true,
              statusCode,
              headers: resHeaders,
              setCookies,
              location,
              body: Buffer.concat(chunks),
              truncated: true,
            });
          }
          chunks.push(buf);
        });

        res.on("end", () => {
          completed = true;
          finish({
            ok: true,
            statusCode,
            headers: resHeaders,
            setCookies,
            location,
            body: Buffer.concat(chunks),
            truncated,
          });
        });

        res.on("aborted", () => {
          if (!completed && !settled) {
            finish({ ok: false, statusCode, headers: resHeaders, setCookies, location, body: Buffer.concat(chunks), error: "response_incomplete", reason: "response_incomplete" });
          }
        });

        res.on("error", (err) => {
          if (!completed && !settled) {
            finish({ ok: false, statusCode, headers: resHeaders, setCookies, location, body: Buffer.alloc(0), error: err?.message || "response_error", reason: "response_incomplete" });
          }
        });
      });

      req.on("error", (err) => {
        if (redirectedInfo) return;
        finish({ ok: false, statusCode: 0, headers: {}, setCookies: [], location: "", body: Buffer.alloc(0), error: err?.message || "network_error", reason: "network_error" });
      });

      if (body !== null && body !== undefined) {
        req.write(Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8"));
      }
      req.end();
      if (typeof onDispatched === "function") {
        try { onDispatched(); } catch (_) {}
      }
    } catch (err) {
      finish({ ok: false, statusCode: 0, headers: {}, setCookies: [], location: "", body: Buffer.alloc(0), error: err?.message || "request_error", reason: "network_error" });
    }
  });
}

// =========================================================================
// 本机私密桥接服务（127.0.0.1 随机端口 + 随机 32 字节一次性密钥 + 域名白名单）
// 供 Python 子进程（读实投 / 限额 / 登录）通过 Electron 真 Chrome 网络引擎发请求
// =========================================================================
let bridgeState = null;

function isAllowedBridgeUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ""));
    if (!["http:", "https:"].includes(parsed.protocol)) return false;
    if (parsed.username || parsed.password) return false;
    return ALLOWED_BRIDGE_HOSTS.has(parsed.hostname.toLowerCase());
  } catch (_) {
    return false;
  }
}

function startChromeBridge() {
  if (bridgeState) return Promise.resolve(bridgeState);
  if (!isChromeNetAvailable()) return Promise.resolve(null);
  return new Promise((resolve) => {
    const token = randomBytes(24).toString("hex");
    const server = http.createServer((req, res) => {
      const sendJson = (code, payload) => {
        const text = JSON.stringify(payload);
        res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text) });
        res.end(text);
      };
      if (req.method !== "POST" || req.url !== "/proxy") {
        return sendJson(404, { ok: false, error: "not_found" });
      }
      if (String(req.headers["x-bridge-token"] || "") !== token) {
        return sendJson(403, { ok: false, error: "forbidden" });
      }
      const chunks = [];
      let total = 0;
      req.on("data", (chunk) => {
        total += chunk.length;
        if (total > 2 * 1024 * 1024) {
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", async () => {
        let payload;
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch (_) {
          return sendJson(400, { ok: false, error: "invalid_json" });
        }
        const targetUrl = String(payload?.url || "").trim();
        if (!isAllowedBridgeUrl(targetUrl)) {
          return sendJson(403, { ok: false, error: "host_not_allowed" });
        }
        const method = String(payload?.method || "GET").toUpperCase();
        if (!["GET", "POST", "HEAD"].includes(method)) {
          return sendJson(400, { ok: false, error: "method_not_allowed" });
        }
        const headers = payload?.headers && typeof payload.headers === "object" ? payload.headers : {};
        const bodyBuf = payload?.bodyBase64 ? Buffer.from(String(payload.bodyBase64), "base64")
          : (typeof payload?.body === "string" ? Buffer.from(payload.body, "utf8") : null);
        const timeoutMs = Math.min(30000, Math.max(1000, Number(payload?.timeoutMs || 15000)));
        const maxBytes = Math.min(4 * 1024 * 1024, Math.max(1024, Number(payload?.maxBytes || 2 * 1024 * 1024)));

        const result = await chromeRequest({
          url: targetUrl,
          method,
          headers,
          body: bodyBuf,
          timeoutMs,
          maxBytes,
        });
        // Chromium 已自动解压响应体，剥掉 content-encoding 避免 Python 二次解压出错
        const cleanHeaders = {};
        for (const [k, v] of Object.entries(result.headers || {})) {
          const lk = String(k).toLowerCase();
          if (lk === "content-encoding" || lk === "transfer-encoding") continue;
          cleanHeaders[lk] = Array.isArray(v) ? (lk === "set-cookie" ? v : v.join(", ")) : String(v);
        }
        if (result.setCookies && result.setCookies.length > 0) {
          cleanHeaders["set-cookie"] = result.setCookies;
        }
        if (result.location && !cleanHeaders.location) {
          cleanHeaders.location = result.location;
        }
        sendJson(200, {
          ok: result.ok,
          statusCode: result.statusCode,
          headers: cleanHeaders,
          setCookies: result.setCookies || [],
          location: result.location || "",
          bodyBase64: result.body ? result.body.toString("base64") : "",
          error: result.error || "",
          reason: result.reason || "",
        });
      });
    });

    server.on("error", () => resolve(null));
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr !== "object" || !addr.port) {
        try { server.close(); } catch (_) {}
        return resolve(null);
      }
      bridgeState = {
        url: `http://127.0.0.1:${addr.port}/proxy`,
        token,
        port: addr.port,
        close: () => {
          try { server.close(); } catch (_) {}
          bridgeState = null;
        },
      };
      process.env.CTB988_CHROME_BRIDGE_URL = bridgeState.url;
      process.env.CTB988_CHROME_BRIDGE_TOKEN = bridgeState.token;
      resolve(bridgeState);
    });
  });
}

function stopChromeBridge() {
  if (bridgeState) {
    try { bridgeState.close(); } catch (_) {}
    bridgeState = null;
  }
  delete process.env.CTB988_CHROME_BRIDGE_URL;
  delete process.env.CTB988_CHROME_BRIDGE_TOKEN;
}

module.exports = {
  isChromeNetAvailable,
  chromeRequest,
  startChromeBridge,
  stopChromeBridge,
  ALLOWED_BRIDGE_HOSTS,
};
