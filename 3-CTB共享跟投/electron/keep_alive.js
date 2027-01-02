// @ts-check
const fs = require("node:fs");
const { readSessionUserAgent, validUserAgent, DEFAULT_USER_AGENT } = require("./session_identity");
const path = require("node:path");
const http = require("node:http");
const https = require("node:https");
const { URL } = require("node:url");
const { createHash, randomBytes } = require("node:crypto");
const { fetchFollowAccountPnl, parseDatastorePnl } = require("./follow_pnl");
const { isChromeNetAvailable, chromeRequest } = require("./chrome_http");

const PROBE_REASONS = new Set([
  "session_active", "redirect", "redirect_to_login", "shield_detected", "kicked_out_detected",
  "login_form_detected", "response_closed", "response_error", "network_error", "timeout",
  "session_file_removed", "no_cookies_found",
]);
const PROBE_EVIDENCE = new Set([
  "business_page", "login_field", "login_link", "shield_marker", "logout_reference",
  "kick_notice", "truncated", "redirect",
]);

function sessionFileVersion(file) {
  try { return createHash("sha256").update(fs.readFileSync(file)).digest("hex"); }
  catch (_) { return ""; }
}

function normalizeSessionVersion(version) {
  if (!version) return "";
  const raw = String(version);
  if (raw.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && typeof parsed[1] === "string" && parsed[1]) {
        return parsed[1];
      }
    } catch (_) {}
  }
  return raw;
}

/**
 * 将服务端返回的 Set-Cookie 合并进 Playwright storageState 对象（含同步更新 Max-Age / Expires 有效期）。
 * @param {object} state
 * @param {string[]} setCookies
 * @param {string} targetUrl
 * @param {number} [nowMs]
 * @returns {boolean} 是否发生变更
 */
function mergeSetCookiesIntoState(state, setCookies, targetUrl, nowMs = Date.now()) {
  if (!state || !Array.isArray(state.cookies) || !Array.isArray(setCookies) || setCookies.length === 0) {
    return false;
  }
  const parsedTarget = new URL(targetUrl);
  let changed = false;
  for (const rawSetCookie of setCookies) {
    const parts = String(rawSetCookie || "").split(";").map((s) => s.trim()).filter(Boolean);
    if (!parts.length) continue;
    const eqIdx = parts[0].indexOf("=");
    if (eqIdx <= 0) continue;
    const cName = parts[0].slice(0, eqIdx).trim();
    const cVal = parts[0].slice(eqIdx + 1).trim();
    if (!cName) continue;
    let cDomain = parsedTarget.hostname;
    let cPath = "/";
    let hasMaxAge = false;
    let maxAgeSeconds = 0;
    let hasExpires = false;
    let expiresEpoch = -1;
    let hasSecure = false;
    let hasHttpOnly = false;
    let sameSiteVal = "";
    for (const attr of parts.slice(1)) {
      const lower = attr.toLowerCase();
      if (lower.startsWith("domain=")) cDomain = attr.slice(7).trim() || cDomain;
      else if (lower.startsWith("path=")) cPath = attr.slice(5).trim() || cPath;
      else if (lower.startsWith("max-age=")) {
        const n = Number(attr.slice(8).trim());
        if (Number.isFinite(n)) {
          hasMaxAge = true;
          maxAgeSeconds = Math.floor(n);
        }
      } else if (lower.startsWith("expires=")) {
        const ms = Date.parse(attr.slice(8).trim());
        if (Number.isFinite(ms)) {
          hasExpires = true;
          expiresEpoch = Math.floor(ms / 1000);
        }
      } else if (lower === "secure") hasSecure = true;
      else if (lower === "httponly") hasHttpOnly = true;
      else if (lower.startsWith("samesite=")) {
        const rawSs = attr.slice(9).trim().toLowerCase();
        if (rawSs === "strict") sameSiteVal = "Strict";
        else if (rawSs === "none") sameSiteVal = "None";
        else if (rawSs === "lax") sameSiteVal = "Lax";
      }
    }
    const nowSec = Math.floor(nowMs / 1000);
    const hasExplicitExpiry = hasMaxAge || hasExpires;
    const nextExpires = hasMaxAge
      ? (maxAgeSeconds <= 0 ? nowSec - 1 : nowSec + maxAgeSeconds)
      : (hasExpires ? expiresEpoch : -1);
    const targetHostLower = parsedTarget.hostname.toLowerCase();
    const targetApex = targetHostLower.startsWith("www.") ? targetHostLower.slice(4) : targetHostLower;
    const isKnownApex = targetApex === "ctbwp.com" || targetApex === "ctb988.com" || targetApex === "ctb288.net";
    const cDomainLower = String(cDomain || "").toLowerCase();
    const cDomainBare = cDomainLower.replace(/^\.+/, "");
    const cNameIsJsession = cName.toUpperCase() === "JSESSIONID";
    const matches = [];
    for (let i = 0; i < state.cookies.length; i++) {
      const c = state.cookies[i];
      if (!c) continue;
      if (cNameIsJsession) {
        if (String(c.name || "").toUpperCase() !== "JSESSIONID") continue;
      } else {
        if (c.name !== cName) continue;
        const ePath = typeof c.path === "string" && c.path ? c.path : "/";
        if (ePath !== cPath) continue;
      }
      const eDom = String(c.domain || "").toLowerCase();
      const eBare = eDom.replace(/^\.+/, "");
      if (eDom === cDomainLower || eBare === cDomainBare
        || (isKnownApex && (eBare === targetApex || eBare === `www.${targetApex}`) && (cDomainBare === targetApex || cDomainBare === `www.${targetApex}`))) {
        matches.push(i);
      }
    }
    if (matches.length > 0) {
      const existing = state.cookies[matches[0]];
      if (cNameIsJsession) {
        if (existing.name !== cName) { existing.name = cName; changed = true; }
        if (existing.path !== cPath) { existing.path = cPath; changed = true; }
      }
      if (existing.value !== cVal) {
        existing.value = cVal;
        changed = true;
      }
      if (hasExplicitExpiry && existing.expires !== nextExpires) {
        existing.expires = nextExpires;
        changed = true;
      }
      if (hasSecure && !existing.secure) { existing.secure = true; changed = true; }
      if (hasHttpOnly && !existing.httpOnly) { existing.httpOnly = true; changed = true; }
      if (sameSiteVal && existing.sameSite !== sameSiteVal) { existing.sameSite = sameSiteVal; changed = true; }
      if (matches.length > 1) {
        for (let k = matches.length - 1; k >= 1; k--) {
          state.cookies.splice(matches[k], 1);
        }
        changed = true;
      }
    } else {
      state.cookies.push({
        name: cName,
        value: cVal,
        domain: cDomain,
        path: cPath,
        expires: nextExpires,
        secure: hasSecure || parsedTarget.protocol === "https:",
        httpOnly: hasHttpOnly,
        sameSite: sameSiteVal || "Lax",
      });
      changed = true;
    }
  }
  return changed;
}

/**
 * 从 Playwright storageState JSON 文件中提取 Cookie 请求头字符串
 * @param {string} sessionFilePath
 * @returns {string}
 */
function extractCookieHeaderFromStorageState(sessionFilePath, targetUrl) {
  if (!fs.existsSync(sessionFilePath)) return "";
  try {
    const raw = fs.readFileSync(sessionFilePath, "utf8");
    const data = JSON.parse(raw);
    if (!data || !Array.isArray(data.cookies)) return "";
    const target = targetUrl ? new URL(targetUrl) : null;
    const targetHost = target ? target.hostname.toLowerCase() : "";
    const targetBase = targetHost.startsWith("www.") ? targetHost.slice(4) : targetHost;
    const isKnownApex = targetBase === "ctbwp.com" || targetBase === "ctb988.com" || targetBase === "ctb288.net";
    const matched = data.cookies.filter(c => {
      if (!c || !c.name) return false;
      if (c.expires && c.expires >= 0 && c.expires <= Date.now() / 1000) return false;
      if (!target) return true;
      if (c.secure && target.protocol !== "https:") return false;
      if (typeof c.domain !== "string") return false;
      const dom = c.domain.toLowerCase();
      const bare = dom.replace(/^\./, "");
      if (targetHost === bare) return true;
      if (dom.startsWith(".") && targetHost.endsWith(dom)) return true;
      if (isKnownApex && (bare === targetBase || bare === `www.${targetBase}`)) return true;
      return false;
    });
    const byName = new Map();
    let bestJsession = null;
    for (const c of matched) {
      if (String(c.name || "").toUpperCase() === "JSESSIONID") {
        const dom = typeof c.domain === "string" ? c.domain.trim().toLowerCase() : "";
        const bare = dom.replace(/^\.+/, "");
        const isExactHost = !target || (!dom || (bare === targetHost && !dom.startsWith(".")));
        const priority = isExactHost ? 2 : 1;
        if (!bestJsession || priority >= bestJsession.priority) {
          bestJsession = { priority, name: c.name, value: c.value };
        }
        continue;
      }
      byName.set(c.name, c.value);
    }
    if (bestJsession) {
      byName.set(bestJsession.name, bestJsession.value);
    }
    return Array.from(byName.entries()).map(([k, v]) => `${k}=${v}`).join("; ");
  } catch (_) {
    return "";
  }
}

/**
 * 发送单次轻量心跳探测请求（无头无浏览器，0.1秒级）
 * @param {string} targetUrl
 * @param {string} cookieHeader
 * @returns {Promise<{ ok: boolean, status: number, isExpired: boolean, detail?: string }>}
 */
function isRedirectToLogin(location, targetUrl) {
  if (!location) return true;
  const lower = location.toLowerCase().trim();
  if (lower.includes("login.jsp") || lower.includes("validate_pin") || lower.includes("default.jsp") || lower.includes("signin")) {
    return true;
  }
  if (lower === "/" || lower === "./" || lower === "") return true;
  try {
    const locUrl = new URL(location, targetUrl);
    const target = new URL(targetUrl);
    if ((locUrl.pathname === "/" || locUrl.pathname === "") && target.pathname !== "/") {
      return true;
    }
    if (locUrl.pathname.includes("login") || locUrl.pathname.includes("validate_pin")) {
      return true;
    }
  } catch (_) {
    return true;
  }
  return false;
}

function sendKeepAliveProbe(targetUrl, cookieHeader, { userAgent, touchActivity = false, activityPath = "" } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      const parsed = new URL(targetUrl);
      const isHttps = parsed.protocol === "https:";
      const client = isHttps ? https : http;

      // 如果未指定具体路径，子账号探测 subacc.jsp；
      // 会员端平时探测 /datastore，每分钟交替完整请求 /playerhk.jsp 与 /select.jsp 重置服务端约 15 分钟的空闲会话超时
      const isMemberPlayer = parsed.pathname && parsed.pathname.toLowerCase() === "/playerhk.jsp";
      const memberActivityPath = activityPath === "/select.jsp"
        ? `/select.jsp?x=${Math.random()}`
        : `/playerhk.jsp?x=${Math.random()}`;
      const pathname = isMemberPlayer
        ? (touchActivity ? memberActivityPath : "/datastore")
        : (parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "/subacc.jsp");

      const probeHeaders = {
        "User-Agent": validUserAgent(userAgent) ? userAgent : DEFAULT_USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        "Cache-Control": "no-cache",
        "Referer": isMemberPlayer ? `${parsed.origin}/playerhk.jsp` : `${parsed.origin}/`,
        "Cookie": cookieHeader,
      };

      const evaluateBodyResult = (statusCode, body, truncated, setCookies) => {
        const lowerBody = body.toLowerCase();
        const isBusinessPage = lowerBody.includes("subaccount") || lowerBody.includes("tree_pt.js") || lowerBody.includes("member_tree") || lowerBody.includes("playerhk") || lowerBody.includes("vrttrans") || lowerBody.includes("select.jsp") || lowerBody.includes("main_txn");
        const hasLoginField = lowerBody.includes('id="uid2"') || lowerBody.includes('name="uid2"');
        const hasLoginLink = !isBusinessPage && lowerBody.includes("login.jsp");
        const hasLoginBox = hasLoginField || hasLoginLink;
        const hasShield = !isBusinessPage && (lowerBody.includes("_incapsula_resource") || lowerBody.includes("incident id") || lowerBody.includes("pardon our interruption"));
        const hasLogoutReference = !isBusinessPage && lowerBody.includes("top.logout");
        const hasKickNotice = lowerBody.includes("别处登录") || lowerBody.includes("请重新登录") || lowerBody.includes("kick_out");
        const hasKickedOut = hasLogoutReference || hasKickNotice;
        const isExpired = hasLoginBox || hasKickedOut;
        const evidence = [];
        if (isBusinessPage) evidence.push("business_page");
        if (hasLoginField) evidence.push("login_field");
        if (hasLoginLink) evidence.push("login_link");
        if (hasShield) evidence.push("shield_marker");
        if (hasLogoutReference) evidence.push("logout_reference");
        if (hasKickNotice) evidence.push("kick_notice");
        if (truncated) evidence.push("truncated");

        const parsedPnl = (isMemberPlayer && !touchActivity && statusCode === 200 && !isExpired && !hasShield)
          ? parseDatastorePnl(body)
          : null;

        finish({
          ok: statusCode === 200 && !isExpired && !hasShield,
          status: statusCode,
          isExpired,
          detail: hasShield
            ? "shield_detected"
            : isExpired
            ? (hasKickedOut ? "kicked_out_detected" : "login_form_detected")
            : "session_active",
          count: body.length,
          evidence,
          setCookies,
          ...(parsedPnl && parsedPnl.ok ? { pnl: parsedPnl.pnl } : {}),
        });
      };

      if (isChromeNetAvailable()) {
        chromeRequest({
          url: `${parsed.origin}${pathname}`,
          method: "GET",
          headers: probeHeaders,
          timeoutMs: 10000,
          maxBytes: touchActivity ? 512000 : 24000,
        }).then((cr) => {
          if (cr.error === "timeout" || cr.reason === "timeout") {
            return finish({ ok: false, status: 0, isExpired: false, detail: "timeout" });
          }
          if (!cr.ok && !cr.statusCode) {
            return finish({ ok: false, status: 0, isExpired: false, detail: cr.error || "network_error" });
          }
          const statusCode = cr.statusCode || 0;
          const location = String(cr.location || "").toLowerCase();
          if ([301, 302, 303, 307, 308].includes(statusCode)) {
            const rawLocation = String(cr.location || "").trim();
            const safeLocation = rawLocation
              .replace(/;jsessionid=[^?#]*/ig, "")
              .replace(/\?.*$/, "")
              .slice(0, 120);
            const safeProbePath = String(pathname || "").replace(/\?.*$/, "").slice(0, 80);
            const isToLogin = isRedirectToLogin(location, targetUrl);
            return finish({
              ok: !isToLogin,
              status: statusCode,
              isExpired: isToLogin,
              detail: isToLogin ? "redirect_to_login" : "redirect",
              location: safeLocation,
              probePath: safeProbePath,
              evidence: ["redirect"],
            });
          }
          if (!cr.ok && !cr.truncated) {
            return finish({ ok: false, status: statusCode, isExpired: false, detail: "response_error" });
          }
          const fullText = (cr.body || Buffer.alloc(0)).toString("utf8");
          const truncated = Boolean(cr.truncated || fullText.length > 20000);
          const body = fullText.length > 20000 ? fullText.slice(0, 20000) : fullText;
          evaluateBodyResult(statusCode, body, truncated, cr.setCookies || []);
        }).catch((err) => {
          finish({ ok: false, status: 0, isExpired: false, detail: err?.message || "network_error" });
        });
        return;
      }

      const options = {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: pathname,
        method: "GET",
        headers: probeHeaders,
        timeout: 10000,
      };

      const req = client.request(options, (res) => {
        const statusCode = res.statusCode || 0;
        const location = (res.headers.location || "").toLowerCase();

        // 若重定向至登录、PIN、根路径或包含 login.jsp，说明会话已被服务端强制注销
        if ([301, 302, 303, 307, 308].includes(statusCode)) {
          try { res.resume(); } catch (_) {}
          const rawLocation = String(res.headers.location || "").trim();
          const safeLocation = rawLocation
            .replace(/;jsessionid=[^?#]*/ig, "")
            .replace(/\?.*$/, "")
            .slice(0, 120);
          const safeProbePath = String(pathname || "").replace(/\?.*$/, "").slice(0, 80);
          const isToLogin = isRedirectToLogin(location, targetUrl);
          return finish({
            ok: !isToLogin,
            status: statusCode,
            isExpired: isToLogin,
            detail: isToLogin ? "redirect_to_login" : "redirect",
            location: safeLocation,
            probePath: safeProbePath,
            evidence: ["redirect"],
          });
        }

        const setCookies = Array.isArray(res.headers["set-cookie"])
          ? res.headers["set-cookie"]
          : (res.headers["set-cookie"] ? [res.headers["set-cookie"]] : []);
        let body = "";
        let truncated = false;
        const finishFromBody = () => {
          const lowerBody = body.toLowerCase();
          const isBusinessPage = lowerBody.includes("subaccount") || lowerBody.includes("tree_pt.js") || lowerBody.includes("member_tree") || lowerBody.includes("playerhk") || lowerBody.includes("vrttrans") || lowerBody.includes("select.jsp") || lowerBody.includes("main_txn");
          const hasLoginField = lowerBody.includes('id="uid2"') || lowerBody.includes('name="uid2"');
          const hasLoginLink = !isBusinessPage && lowerBody.includes("login.jsp");
          const hasLoginBox = hasLoginField || hasLoginLink;
          const hasShield = !isBusinessPage && (lowerBody.includes("_incapsula_resource") || lowerBody.includes("incident id") || lowerBody.includes("pardon our interruption"));
          const hasLogoutReference = !isBusinessPage && lowerBody.includes("top.logout");
          const hasKickNotice = lowerBody.includes("别处登录") || lowerBody.includes("请重新登录") || lowerBody.includes("kick_out");
          const hasKickedOut = hasLogoutReference || hasKickNotice;
          // 临时人机盾（WAF/Incapsula）不直接判为会话永久失效，避免单次误删有效会话文件
          const isExpired = hasLoginBox || hasKickedOut;
          const evidence = [];
          if (isBusinessPage) evidence.push("business_page");
          if (hasLoginField) evidence.push("login_field");
          if (hasLoginLink) evidence.push("login_link");
          if (hasShield) evidence.push("shield_marker");
          if (hasLogoutReference) evidence.push("logout_reference");
          if (hasKickNotice) evidence.push("kick_notice");
          if (truncated) evidence.push("truncated");

          const parsedPnl = (isMemberPlayer && !touchActivity && statusCode === 200 && !isExpired && !hasShield)
            ? parseDatastorePnl(body)
            : null;

          finish({
            ok: statusCode === 200 && !isExpired && !hasShield,
            status: statusCode,
            isExpired,
            detail: hasShield
              ? "shield_detected"
              : isExpired
              ? (hasKickedOut ? "kicked_out_detected" : "login_form_detected")
              : "session_active",
            count: body.length,
            evidence,
            setCookies,
            ...(parsedPnl && parsedPnl.ok ? { pnl: parsedPnl.pnl } : {}),
          });
        };
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (body.length < 20000) {
            body += chunk;
            if (body.length > 20000) {
              body = body.slice(0, 20000);
              truncated = true;
            }
          } else {
            truncated = true;
          }
          // 续命请求（touchActivity）必须等响应完整自然结束，不能中途 res.destroy() 掐断连接，确保服务端完整刷新会话活跃时间
          if (!touchActivity && truncated) {
            finishFromBody();
            res.destroy();
          }
        });
        res.on("end", finishFromBody);
        res.on("close", () => finish({ ok: false, status: statusCode, isExpired: false, detail: "response_closed" }));
        res.on("error", () => finish({ ok: false, status: statusCode, isExpired: false, detail: "response_error" }));
      });

      req.on("error", (err) => {
        finish({ ok: false, status: 0, isExpired: false, detail: err.message || "network_error" });
      });

      req.on("timeout", () => {
        req.destroy();
        finish({ ok: false, status: 0, isExpired: false, detail: "timeout" });
      });

      req.end();
    } catch (err) {
      finish({ ok: false, status: 0, isExpired: false, detail: err.message || "exception" });
    }
  });
}

/**
 * 会话心跳管理器类
 */
class SessionKeepAliveManager {
  /**
   * @param {object} [options]
   * @param {number} [options.intervalMs] 心跳检测间隔，默认 30 秒（30,000 毫秒）
   * @param {function(object): void} [options.onProbeResult] 接收已清理的检测记录，写入失败不影响检测。
   */
  constructor(options = {}) {
    this.intervalMs = options.intervalMs || 20 * 1000;
    this.onProbeResult = options.onProbeResult;
    this.shouldSkipProbe = typeof options.shouldSkipProbe === "function" ? options.shouldSkipProbe : null;
    /** @type {Map<string, { timer: NodeJS.Timeout, url: string, sessionFile: string, lastStatus: string }>} */
    this.monitors = new Map();
    /** @type {((event: { username: string, status: "alive"|"expired"|"error", detail?: string }) => void) | null} */
    this.onStatusChange = null;
  }

  /**
   * 注册或刷新某子账号的心跳保活任务
   * @param {string} username
   * @param {string} targetUrl
   * @param {string} sessionFile
   */
  register(username, targetUrl, sessionFile) {
    if (!username || !sessionFile) return;
    this.unregister(username);
    // 去重：同一个会话文件只保留 1 条保活定时器，避免同一子账号被不同 key 重复注册并发出双倍心跳
    const normFile = path.resolve(String(sessionFile)).toLowerCase();
    for (const [existingKey, existingItem] of [...this.monitors.entries()]) {
      if (existingKey !== username && existingItem && existingItem.sessionFile) {
        try {
          if (path.resolve(String(existingItem.sessionFile)).toLowerCase() === normFile) {
            this.unregister(existingKey);
          }
        } catch (_) {}
      }
    }

    // 会员跟单账号不再启动 20 秒 /datastore + 8 分钟 /playerhk.jsp 后台保活定时器（借鉴 CC 跟投零后台保活策略，避免触发网站风控踢人）；
    // 子账号（/subacc.jsp 等）仍保留原有后台保活定时器。
    let isMemberTarget = false;
    try {
      isMemberTarget = new URL(targetUrl).pathname.toLowerCase() === "/playerhk.jsp";
    } catch (_) {}

    let timer = null;
    if (!isMemberTarget) {
      timer = setInterval(() => {
        this.probeAccount(username);
      }, this.intervalMs);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
    }

    this.monitors.set(username, {
      timer,
      url: targetUrl,
      sessionFile,
      lastStatus: "alive",
    });

    if (this.onStatusChange) {
      this.onStatusChange({ username, url: targetUrl, status: "alive", detail: "registered" });
    }
  }

  /** 只向日志传递固定分类、账号名、页面路径和计数。 */
  recordProbe(username, item, result) {
    if (typeof this.onProbeResult !== "function") return;
    try {
      const target = new URL(item.url);
      const rawName = String(username || "");
      const account = rawName.includes("\n") ? rawName.split("\n").slice(1).join("\n") : rawName;
      this.onProbeResult({
        account,
        mode: target.pathname === "/playerhk.jsp" ? "member" : "subaccount",
        source: target.origin + target.pathname,
        status: result.isExpired ? "expired" : result.ok ? "alive" : "error",
        reason: PROBE_REASONS.has(result.detail) ? result.detail : "probe_error",
        httpStatus: Number.isInteger(result.status) && result.status >= 0 && result.status <= 599 ? result.status : 0,
        count: Number.isSafeInteger(result.count) && result.count >= 0 ? result.count : 0,
        evidence: Array.isArray(result.evidence) ? result.evidence.filter(value => PROBE_EVIDENCE.has(value)).slice(0, 8) : [],
      });
    } catch (_) {}
  }

  /**
   * 对指定账号执行一次心跳探测
   * @param {string} username
   */
  async probeAccount(username) {
    const item = this.monitors.get(username);
    if (!item) return;

    if (!fs.existsSync(item.sessionFile)) {
      this.recordProbe(username, item, { isExpired: true, detail: "session_file_removed" });
      this.unregister(username);
      if (this.onStatusChange) {
        this.onStatusChange({ username, url: item.url, status: "expired", detail: "session_file_removed" });
      }
      return;
    }

    // 当该会员账号的前台浏览器窗口正在桌面上打开时，由浏览器自身与网站维持会话，
    // 暂停后台 Node.js 重复请求 /datastore、/select.jsp、/playerhk.jsp，避免双端抢同一张通行证触发防火墙/限流踢窗。
    if (this.shouldSkipProbe) {
      let skip = false;
      try { skip = Boolean(this.shouldSkipProbe(username, item)); } catch (_) {}
      if (skip) {
        item.lastStatus = "alive";
        return;
      }
    }

    // Protocol readers may refresh this file without re-registering the monitor.
    // Bind this response to its saved session as well as the monitor instance.
    const version = sessionFileVersion(item.sessionFile);
    if (!version) return;
    // 读取文件时如遇 Windows 并发写入锁冲突/半写 JSON，直接跳过本次探测，绝不误判为永久失效
    let parsedState = null;
    try {
      parsedState = JSON.parse(fs.readFileSync(item.sessionFile, "utf8"));
    } catch (_) {
      return;
    }
    const cookieHeader = extractCookieHeaderFromStorageState(item.sessionFile, item.url);
    if (!cookieHeader) {
      if (!parsedState || !Array.isArray(parsedState.cookies) || parsedState.cookies.length === 0) {
        this.recordProbe(username, item, { isExpired: true, detail: "no_cookies_found" });
        this.unregister(username);
        if (this.onStatusChange) {
          this.onStatusChange({ username, url: item.url, status: "expired", detail: "no_cookies_found" });
        }
      }
      return;
    }

    item.probeCount = (item.probeCount || 0) + 1;
    // 会员端每 20 秒发轻量 /datastore 探测（顺带提取实时盈亏），每 24 次（约 8 分钟）完整请求一次 /playerhk.jsp 刷新服务端空闲超时（避开每小时 30 次主页面频控红线）
    const touchActivity = item.probeCount % 24 === 0;
    const activityPath = "/playerhk.jsp";
    const ua = readSessionUserAgent(item.sessionFile, item.url);
    let result = await sendKeepAliveProbe(item.url, cookieHeader, {
      userAgent: ua,
      touchActivity,
      activityPath,
    });
    // 若 /datastore 偶发报过期，再完整复核一次 /playerhk.jsp，确认真过期才清会话，避免误删活会话
    if (result.isExpired && !touchActivity) {
      const verify = await sendKeepAliveProbe(item.url, cookieHeader, {
        userAgent: ua,
        touchActivity: true,
        activityPath: "/playerhk.jsp",
      });
      if (verify.ok && !verify.isExpired) {
        result = verify;
      }
    }
    // A new login, manual unregister or stop invalidates this old request.
    // Its response must never delete the replacement file or publish status.
    if (this.monitors.get(username) !== item || sessionFileVersion(item.sessionFile) !== version) return;
    // 若服务端下发了新的 Set-Cookie（如会话/WAF 轮换 Cookie），同步合并写回本地会话文件（含更新有效期）
    if (result.ok && !result.isExpired && Array.isArray(result.setCookies) && result.setCookies.length > 0) {
      let tmpPath = "";
      try {
        const state = JSON.parse(fs.readFileSync(item.sessionFile, "utf8"));
        if (mergeSetCookiesIntoState(state, result.setCookies, item.url)) {
          tmpPath = `${item.sessionFile}.ka.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
          fs.writeFileSync(tmpPath, JSON.stringify(state), "utf8");
          fs.renameSync(tmpPath, item.sessionFile);
        }
      } catch (_) {
        try { if (tmpPath && fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
      }
    }
    if (result.ok && !result.isExpired && result.pnl !== undefined) {
      item.lastPnl = result.pnl;
      item.lastPnlAt = Date.now();
      item.lastPnlSessionVersion = sessionFileVersion(item.sessionFile) || version;
    }
    this.recordProbe(username, item, result);

    if (result.isExpired) {
      // 服务端已注销会话：自动安全清除过期缓存，防止下次带死 Cookie 产生幽灵数据
      try {
        if (fs.existsSync(item.sessionFile)) {
          fs.unlinkSync(item.sessionFile);
        }
      } catch (_) {}

      item.lastStatus = "expired";
      this.unregister(username);

      if (this.onStatusChange) {
        this.onStatusChange({ username, url: item.url, status: "expired", detail: result.detail });
      }
    } else if (result.ok) {
      item.lastStatus = "alive";
      if (this.onStatusChange) {
        this.onStatusChange({ username, url: item.url, status: "alive", detail: result.detail });
      }
    } else {
      if (this.onStatusChange) {
        this.onStatusChange({ username, url: item.url, status: "error", detail: result.detail });
      }
    }
  }

  /**
   * 取消指定子账号的保活任务
   * @param {string} username
   */
  unregister(username) {
    const item = this.monitors.get(username);
    if (item) {
      if (item.timer) clearInterval(item.timer);
      this.monitors.delete(username);
    }
  }

  /**
   * 读取保活心跳最近顺带采到的实时盈亏（免额外发请求）
   */
  getLatestPnl(username, sessionVersion, maxAgeMs = 90000) {
    const item = this.monitors.get(username);
    if (!item || item.lastPnl === undefined || !item.lastPnlAt) return null;
    if (Date.now() - item.lastPnlAt > maxAgeMs) return null;
    const reqVer = normalizeSessionVersion(sessionVersion);
    const savedVer = normalizeSessionVersion(item.lastPnlSessionVersion);
    if (reqVer && savedVer && savedVer !== reqVer) return null;
    return { ok: true, pnl: item.lastPnl, updatedAt: item.lastPnlAt };
  }

  seedLatestPnl(username, pnl, sessionVersion) {
    const item = this.monitors.get(username);
    if (!item || pnl === undefined) return;
    item.lastPnl = pnl;
    item.lastPnlAt = Date.now();
    item.lastPnlSessionVersion = normalizeSessionVersion(sessionVersion);
  }

  /**
   * 停止所有账号的心跳保活
   */
  stopAll() {
    for (const [username, item] of this.monitors.entries()) {
      if (item.timer) clearInterval(item.timer);
    }
    this.monitors.clear();
  }
}

module.exports = {
  extractCookieHeaderFromStorageState,
  mergeSetCookiesIntoState,
  sendKeepAliveProbe,
  isRedirectToLogin,
  fetchFollowAccountPnl,
  SessionKeepAliveManager,
};
