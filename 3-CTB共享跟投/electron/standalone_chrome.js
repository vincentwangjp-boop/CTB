"use strict";

const { spawn, spawnSync } = require("node:child_process");
const { createHash, randomBytes } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");

const KNOWN_CTB_APEXES = new Set(["ctbwp.com", "ctb988.com", "ctb288.net"]);
const inFlightOpensByProfile = new Map();

function extractApexHost(urlStr) {
  try {
    const h = new URL(urlStr).hostname.toLowerCase().replace(/^\.+|\.+$/g, "");
    const bare = h.startsWith("www.") ? h.slice(4) : h;
    return bare || h;
  } catch (_) {
    return "ctb288.net";
  }
}

function sameCtbSiteOrigin(originA, originB) {
  if (!originA || !originB) return false;
  if (originA === originB) return true;
  try {
    const a = new URL(originA);
    const b = new URL(originB);
    if (a.protocol !== b.protocol || (a.port || "") !== (b.port || "")) return false;
    const baseA = extractApexHost(originA);
    const baseB = extractApexHost(originB);
    return Boolean(baseA && baseA === baseB && KNOWN_CTB_APEXES.has(baseA));
  } catch (_) {
    return false;
  }
}

function validUserAgent(value) {
  return typeof value === "string" && value.length >= 20 && value.length <= 512 && !/[^\x20-\x7e]/.test(value);
}

function readStandaloneUserAgent(sessionPath, targetUrl) {
  if (!sessionPath || !fs.existsSync(sessionPath)) return undefined;
  try {
    const targetOrigin = new URL(targetUrl).origin;
    const data = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
    const profile = data && data.ctb988Transport;
    if (profile && validUserAgent(profile.userAgent) && sameCtbSiteOrigin(profile.origin, targetOrigin)) {
      return profile.userAgent;
    }
  } catch (_) {}
  return undefined;
}

function findNativeChromeExecutable(appRoot) {
  const candidates = [];
  const seen = new Set();
  const pushCandidate = (p) => {
    if (!p || typeof p !== "string") return;
    const trimmed = p.trim().replace(/^"+|"+$/g, "");
    if (!trimmed) return;
    const key = process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    try {
      if (fs.existsSync(trimmed) && fs.statSync(trimmed).isFile()) {
        candidates.push(trimmed);
      }
    } catch (_) {}
  };

  if (process.env.CTB988_CHROME_PATH) {
    pushCandidate(process.env.CTB988_CHROME_PATH);
  }

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || "";
    const programFiles = process.env.PROGRAMFILES || "C:\\Program Files";
    const programFilesX86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    pushCandidate(path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"));
    pushCandidate(path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"));
    if (localAppData) {
      pushCandidate(path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"));
    }
    if (candidates.length === 0) {
      for (const regRoot of [
        "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe",
        "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe",
      ]) {
        try {
          const res = spawnSync("reg.exe", ["query", regRoot, "/ve"], {
            encoding: "utf8",
            windowsHide: true,
            timeout: 1500,
          });
          if (res && res.status === 0 && res.stdout) {
            const m = res.stdout.match(/REG_SZ\s+(.+\.exe)/i);
            if (m && m[1]) pushCandidate(m[1].trim());
          }
        } catch (_) {}
      }
    }
  } else if (process.platform === "darwin") {
    pushCandidate("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    if (process.env.HOME) {
      pushCandidate(path.join(process.env.HOME, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"));
    }
  } else {
    for (const linuxBin of ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium-browser", "/usr/bin/chromium"]) {
      pushCandidate(linuxBin);
    }
  }

  // Fallback 1: bundled Playwright Chromium inside appRoot/ms-playwright
  const pwRoots = [];
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) pwRoots.push(process.env.PLAYWRIGHT_BROWSERS_PATH);
  if (appRoot) pwRoots.push(path.join(appRoot, "ms-playwright"));
  pwRoots.push(path.join(__dirname, "..", "ms-playwright"));
  for (const pwDir of pwRoots) {
    try {
      if (!fs.existsSync(pwDir) || !fs.statSync(pwDir).isDirectory()) continue;
      const subs = fs.readdirSync(pwDir)
        .filter((d) => d.toLowerCase().startsWith("chromium-"))
        .sort()
        .reverse();
      for (const sub of subs) {
        pushCandidate(path.join(pwDir, sub, "chrome-win64", "chrome.exe"));
        pushCandidate(path.join(pwDir, sub, "chrome-win", "chrome.exe"));
      }
    } catch (_) {}
  }

  // Fallback 2: Microsoft Edge on Windows
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || "";
    const programFiles = process.env.PROGRAMFILES || "C:\\Program Files";
    const programFilesX86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    pushCandidate(path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"));
    pushCandidate(path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"));
    if (localAppData) {
      pushCandidate(path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"));
    }
  }

  return candidates[0] || "";
}

function getMemberProfileDir({ cwd, url, username, planName, profileRoot }) {
  const rootDir = profileRoot || path.join(cwd || process.cwd(), "logs", "chrome-profiles");
  const acctIdentity = `${extractApexHost(url)}\n${String(username || planName || "member").trim().toLowerCase()}`;
  const hash = createHash("sha256").update(acctIdentity).digest("hex").slice(0, 16);
  return path.join(rootDir, `member-${hash}`);
}

function getWindowMetaPath(profileDir) {
  return path.join(profileDir, ".ctb-window-meta.json");
}

function readWindowMeta(profileDir) {
  try {
    const metaPath = getWindowMetaPath(profileDir);
    if (!fs.existsSync(metaPath)) return null;
    return JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch (_) {
    return null;
  }
}

function writeWindowMeta(profileDir, meta) {
  try {
    fs.mkdirSync(profileDir, { recursive: true });
    const metaPath = getWindowMetaPath(profileDir);
    const tmpPath = `${metaPath}.${randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(meta), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, metaPath);
  } catch (_) {}
}

function readDevToolsActivePort(profileDir) {
  try {
    const dtFile = path.join(profileDir, "DevToolsActivePort");
    if (!fs.existsSync(dtFile)) return 0;
    const firstLine = String(fs.readFileSync(dtFile, "utf8")).split(/\r?\n/)[0].trim();
    const port = Number(firstLine);
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
  } catch (_) {
    return 0;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
}

function prepareCleanChromeProfile(profileDir) {
  fs.mkdirSync(profileDir, { recursive: true });
  // 启动全新会员独立窗口前，清除上次残留的 DevToolsActivePort、缓存与本地存储（不用 --incognito 以保证 CDP Network.setCookies 生效）
  const stalePaths = [
    path.join(profileDir, "DevToolsActivePort"),
    path.join(profileDir, "ShaderCache"),
    path.join(profileDir, "GrShaderCache"),
    path.join(profileDir, "GraphiteDawnCache"),
    path.join(profileDir, "Default", "Cache"),
    path.join(profileDir, "Default", "Code Cache"),
    path.join(profileDir, "Default", "GPUCache"),
    path.join(profileDir, "Default", "Local Storage"),
    path.join(profileDir, "Default", "Session Storage"),
    path.join(profileDir, "Default", "IndexedDB"),
    path.join(profileDir, "Default", "Service Worker"),
    path.join(profileDir, "Default", "Cookies"),
    path.join(profileDir, "Default", "Cookies-journal"),
    path.join(profileDir, "Default", "Network"),
    path.join(profileDir, "Default", "Storage"),
  ];
  for (const stalePath of stalePaths) {
    try {
      fs.rmSync(stalePath, { recursive: true, force: true });
    } catch (_) {}
  }

  const defaultDir = path.join(profileDir, "Default");
  fs.mkdirSync(defaultDir, { recursive: true });

  const firstRunFile = path.join(profileDir, "First Run");
  try {
    if (!fs.existsSync(firstRunFile)) fs.writeFileSync(firstRunFile, "", "utf8");
  } catch (_) {}

  const prefFile = path.join(defaultDir, "Preferences");
  let prefs = {};
  try {
    if (fs.existsSync(prefFile)) {
      prefs = JSON.parse(fs.readFileSync(prefFile, "utf8")) || {};
    }
  } catch (_) {
    prefs = {};
  }
  if (!prefs.profile || typeof prefs.profile !== "object") prefs.profile = {};
  prefs.profile.exit_type = "Normal";
  prefs.profile.exited_cleanly = true;
  prefs.profile.password_manager_enabled = false;
  prefs.credentials_enable_service = false;
  if (!prefs.translate || typeof prefs.translate !== "object") prefs.translate = {};
  prefs.translate.enabled = false;
  if (!prefs.browser || typeof prefs.browser !== "object") prefs.browser = {};
  prefs.browser.has_seen_welcome_page = true;
  prefs.browser.check_default_browser = false;

  try {
    fs.writeFileSync(prefFile, JSON.stringify(prefs), "utf8");
  } catch (_) {}
}

function reserveLocalPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function buildMemberTargetUrl(baseUrl, { raceType = "", raceDate = "" } = {}) {
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch (_) {
    parsed = new URL("https://www.ctb288.net");
  }
  const origin = parsed.origin;
  if (raceType && raceDate) {
    const qs = new URLSearchParams({
      race_type: String(raceType),
      race_date: String(raceDate),
      lang: "CH",
    });
    return `${origin}/playerhk.jsp?${qs.toString()}`;
  }
  // 网站对只带 race_type 而无 race_date 的请求会返回空白页；直接进中文香港会员主页 /playerhk.jsp?lang=CH 最稳最快
  return `${origin}/playerhk.jsp?lang=CH`;
}

function loadNormalizedCdpCookies(sessionPath, targetUrl) {
  let target;
  try {
    target = new URL(targetUrl);
  } catch (_) {
    return [];
  }
  const targetHost = target.hostname.toLowerCase();
  const targetBase = targetHost.startsWith("www.") ? targetHost.slice(4) : targetHost;
  const isKnownApex = KNOWN_CTB_APEXES.has(targetBase);
  const isHttps = target.protocol === "https:";
  const hostOriginSlash = `${target.origin}/`;
  const nowSec = Date.now() / 1000;

  const dedup = new Map();
  let bestJsession = null;
  const putCookie = (cdpCookie) => {
    const scopeKey = cdpCookie.domain ? `dom:${cdpCookie.domain}` : `url:${cdpCookie.url}`;
    dedup.set(`${cdpCookie.name}\n${scopeKey}\n${cdpCookie.path || "/"}`, cdpCookie);
  };

  if (sessionPath && fs.existsSync(sessionPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
      if (data && Array.isArray(data.cookies)) {
        for (let idx = 0; idx < data.cookies.length; idx++) {
          const c = data.cookies[idx];
          if (!c || typeof c.name !== "string" || !c.name || typeof c.value !== "string") continue;
          if (typeof c.expires === "number" && c.expires > 0 && c.expires <= nowSec) continue;
          const rawDom = typeof c.domain === "string" ? c.domain.trim().toLowerCase() : "";
          const bare = rawDom.replace(/^\.+/, "");
          if (rawDom) {
            const exactHost = bare === targetHost;
            const dotMatch = rawDom.startsWith(".") && (targetHost === bare || targetHost.endsWith(rawDom));
            const apexMatch = isKnownApex && (bare === targetBase || bare === `www.${targetBase}`);
            if (!exactHost && !dotMatch && !apexMatch) continue;
          }

          const cPath = typeof c.path === "string" && c.path.startsWith("/") ? c.path : "/";
          const secure = isHttps ? Boolean(c.secure) : false;
          /** @type {Record<string, any>} */
          const entry = {
            name: c.name,
            value: c.value,
            path: cPath,
            httpOnly: Boolean(c.httpOnly),
            secure,
          };

          if (typeof c.expires === "number" && Number.isFinite(c.expires) && c.expires > nowSec) {
            entry.expires = c.expires;
          }
          if (c.sameSite === "Lax" || c.sameSite === "Strict" || (c.sameSite === "None" && secure)) {
            entry.sameSite = c.sameSite;
          }

          // 严格按名称去重 JSESSIONID：每个目标站点只保留 1 条规范 JSESSIONID（优先精确主机 / 最新条目）
          if (c.name.toUpperCase() === "JSESSIONID") {
            const isExactHost = !rawDom || (bare === targetHost && !rawDom.startsWith("."));
            const priority = isExactHost ? 2 : 1;
            const canonicalEntry = {
              ...entry,
              url: `${target.origin}${cPath}`,
            };
            if (!bestJsession || priority >= bestJsession.priority) {
              bestJsession = { priority, idx, cookie: canonicalEntry };
            }
            continue;
          }

          if (rawDom.startsWith(".")) {
            entry.domain = isKnownApex ? `.${targetBase}` : rawDom;
          } else if (!rawDom || bare === targetHost) {
            entry.url = `${target.origin}${cPath}`;
          } else if (isKnownApex) {
            entry.domain = `.${targetBase}`;
          } else {
            entry.domain = bare;
          }

          putCookie(entry);
        }
      }
    } catch (_) {}
  }

  if (bestJsession && bestJsession.cookie) {
    putCookie(bestJsession.cookie);
  }

  // 确保中文字体语言 Cookie 始终就位
  putCookie({ name: "lang", value: "CH", url: hostOriginSlash, path: "/" });
  putCookie({ name: "language", value: "CH", url: hostOriginSlash, path: "/" });
  if (isKnownApex) {
    putCookie({ name: "lang", value: "CH", domain: `.${targetBase}`, path: "/" });
  }

  return Array.from(dedup.values());
}

function fetchLocalJson(port, pathname, timeoutMs = 900) {
  return new Promise((resolve) => {
    if (!port) return resolve(null);
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.get(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return finish(null);
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          try {
            finish(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (_) {
            finish(null);
          }
        });
      }
    );
    req.on("timeout", () => {
      try { req.destroy(); } catch (_) {}
      finish(null);
    });
    req.on("error", () => finish(null));
  });
}

function encodeWsClientFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let headerLen = 2;
  if (len >= 126 && len <= 65535) headerLen = 4;
  else if (len > 65535) headerLen = 10;

  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len <= 65535) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeUInt32BE(0, 2);
    frame.writeUInt32BE(len, 6);
    offset = 10;
  }

  const mask = randomBytes(4);
  mask.copy(frame, offset);
  offset += 4;
  for (let i = 0; i < len; i++) {
    frame[offset + i] = payloadBuf[i] ^ mask[i & 3];
  }
  return frame;
}

function connectCdpWebSocket(wsUrl, connectTimeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(wsUrl);
    } catch (err) {
      return reject(err);
    }

    const key = randomBytes(16).toString("base64");
    let settled = false;
    let socketRef = null;

    const req = http.request({
      host: parsed.hostname || "127.0.0.1",
      port: Number(parsed.port) || 80,
      path: `${parsed.pathname}${parsed.search}`,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": key,
      },
    });

    const connectTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { req.destroy(); } catch (_) {}
        reject(new Error("cdp_ws_connect_timeout"));
      }
    }, connectTimeoutMs);
    connectTimer.unref?.();

    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(connectTimer);
        reject(err);
      }
    });

    req.on("response", (res) => {
      res.resume();
      if (!settled) {
        settled = true;
        clearTimeout(connectTimer);
        reject(new Error(`cdp_ws_unexpected_http_${res.statusCode}`));
      }
    });

    req.on("upgrade", (_res, socket, head) => {
      if (settled) {
        try { socket.destroy(); } catch (_) {}
        return;
      }
      settled = true;
      clearTimeout(connectTimer);
      socketRef = socket;
      socket.setNoDelay(true);

      let closed = false;
      let nextId = 1;
      const pendingCalls = new Map();
      let recvBuf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
      let fragChunks = [];

      const failAllPending = (reason) => {
        for (const [, item] of pendingCalls) {
          clearTimeout(item.timer);
          item.reject(new Error(reason));
        }
        pendingCalls.clear();
      };

      const closeNow = () => {
        if (closed) return;
        closed = true;
        failAllPending("cdp_ws_closed");
        try {
          if (socketRef && !socketRef.destroyed) {
            socketRef.write(encodeWsClientFrame(0x08, Buffer.alloc(0)));
            socketRef.end();
            socketRef.destroy();
          }
        } catch (_) {
          try { socketRef?.destroy(); } catch (_) {}
        }
      };

      const handleTextMessage = (jsonText) => {
        let msg;
        try {
          msg = JSON.parse(jsonText);
        } catch (_) {
          return;
        }
        if (msg && typeof msg.id === "number" && pendingCalls.has(msg.id)) {
          const item = pendingCalls.get(msg.id);
          pendingCalls.delete(msg.id);
          clearTimeout(item.timer);
          if (msg.error) {
            item.reject(new Error(msg.error.message || "cdp_command_error"));
          } else {
            item.resolve(msg.result || {});
          }
        }
      };

      const drainFrames = () => {
        while (recvBuf.length >= 2) {
          const b0 = recvBuf[0];
          const b1 = recvBuf[1];
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let payloadLen = b1 & 0x7f;
          let offset = 2;

          if (payloadLen === 126) {
            if (recvBuf.length < 4) return;
            payloadLen = recvBuf.readUInt16BE(2);
            offset = 4;
          } else if (payloadLen === 127) {
            if (recvBuf.length < 10) return;
            const high = recvBuf.readUInt32BE(2);
            const low = recvBuf.readUInt32BE(6);
            payloadLen = high * 0x100000000 + low;
            offset = 10;
          }

          const maskBytes = masked ? 4 : 0;
          if (recvBuf.length < offset + maskBytes + payloadLen) return;

          let payload = recvBuf.subarray(offset + maskBytes, offset + maskBytes + payloadLen);
          if (masked) {
            const mask = recvBuf.subarray(offset, offset + 4);
            const unmasked = Buffer.allocUnsafe(payloadLen);
            for (let i = 0; i < payloadLen; i++) {
              unmasked[i] = payload[i] ^ mask[i & 3];
            }
            payload = unmasked;
          } else {
            payload = Buffer.from(payload);
          }
          recvBuf = recvBuf.subarray(offset + maskBytes + payloadLen);

          if (opcode === 0x08) {
            closeNow();
            return;
          }
          if (opcode === 0x09) {
            try {
              if (!closed && !socket.destroyed) {
                socket.write(encodeWsClientFrame(0x0a, payload));
              }
            } catch (_) {}
            continue;
          }
          if (opcode === 0x0a) continue;

          if (opcode === 0x01 || opcode === 0x00) {
            fragChunks.push(payload);
            if (fin) {
              const fullText = Buffer.concat(fragChunks).toString("utf8");
              fragChunks = [];
              handleTextMessage(fullText);
            }
          }
        }
      };

      socket.on("data", (chunk) => {
        recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
        drainFrames();
      });
      socket.on("error", () => closeNow());
      socket.on("close", () => closeNow());
      socket.on("end", () => closeNow());

      if (recvBuf.length > 0) drainFrames();

      resolve({
        send(method, params = {}, callTimeoutMs = 8000) {
          if (closed || socket.destroyed) {
            return Promise.reject(new Error("cdp_ws_not_open"));
          }
          const id = nextId++;
          const body = Buffer.from(JSON.stringify({ id, method, params }), "utf8");
          return new Promise((resCall, rejCall) => {
            const timer = setTimeout(() => {
              pendingCalls.delete(id);
              rejCall(new Error(`cdp_timeout:${method}`));
            }, callTimeoutMs);
            timer.unref?.();
            pendingCalls.set(id, { resolve: resCall, reject: rejCall, timer });
            try {
              socket.write(encodeWsClientFrame(0x01, body));
            } catch (err) {
              clearTimeout(timer);
              pendingCalls.delete(id);
              rejCall(err);
            }
          });
        },
        close: closeNow,
      });
    });

    req.end();
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isPageTargetsList(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((t) => {
    if (!t || t.type !== "page") return false;
    const u = String(t.url || "").toLowerCase();
    return !u.startsWith("devtools://") && !u.startsWith("chrome-extension://");
  });
}

function isTargetSiteUrl(urlStr, targetUrl) {
  try {
    const parsed = new URL(String(urlStr || ""));
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const targetOrigin = new URL(String(targetUrl || "")).origin;
    return sameCtbSiteOrigin(parsed.origin, targetOrigin);
  } catch (_) {
    return false;
  }
}

function isLoginOrBlankUrl(urlStr) {
  const u = String(urlStr || "").toLowerCase().trim();
  // 绝不把 about:blank 弹窗/新标签页误判为登录页，避免清空整个浏览器的有效 Cookie
  if (!u || u === "about:blank" || u.startsWith("chrome://") || u.startsWith("edge://")) return false;
  if (u.startsWith("chrome-error://")) return true;
  if (
    u.includes("login.jsp") ||
    u.includes("_login.jsp") ||
    u.includes("validate_pin") ||
    u.includes("accessdenied") ||
    u.includes("/logout")
  ) {
    return true;
  }
  // 网站踢线常直接 302 到站点根路径 /（如 https://www.ctb288.net/），无 login.jsp 字样也属于登录首页
  try {
    const parsed = new URL(u);
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && (parsed.pathname === "/" || parsed.pathname === "") && !parsed.search.includes("race_type")) {
      return true;
    }
  } catch (_) {}
  return false;
}

const INSPECT_PAGE_STATE_EXPRESSION = `(() => {
  try {
    const href = String(location.href || "");
    const hrefLow = href.toLowerCase();
    if (hrefLow.startsWith("chrome-error://")) {
      return { readyState: "complete", chromeError: true };
    }
    const readyState = String(document.readyState || "loading");
    const frameEls = Array.from(document.querySelectorAll("frame,iframe"));
    const docs = [{ win: window, doc: document, url: href }];
    let pendingSubframe = false;
    for (const el of frameEls) {
      try {
        const cw = el.contentWindow;
        const cd = el.contentDocument || (cw && cw.document);
        const fu = String((cw && cw.location && cw.location.href) || el.getAttribute("src") || "");
        if (!cd || (fu === "about:blank" && el.getAttribute("src") && el.getAttribute("src") !== "about:blank") || cd.readyState === "loading") {
          pendingSubframe = true;
        }
        if (cd) docs.push({ win: cw, doc: cd, url: fu });
      } catch (_) {}
    }

    let isExpired = false;
    let isBusiness = false;
    let isBlank = true;
    let combinedHtmlLen = 0;
    let combinedSample = "";

    for (const item of docs) {
      const uLow = String(item.url || "").toLowerCase();
      if (uLow.includes("login.jsp") || uLow.includes("_login.jsp") || uLow.includes("validate_pin") || uLow.includes("accessdenied") || uLow.includes("/logout")) {
        isExpired = true;
      }
      const d = item.doc;
      if (!d) continue;
      const titleLow = String(d.title || "").toLowerCase().trim();
      if (titleLow === "login" || titleLow.includes("登录") || titleLow.includes("登入")) {
        isExpired = true;
      }
      if (d.querySelector && d.querySelector("#uid2, #pass2, input[name='uid2'], input[name='pass2']")) {
        isExpired = true;
      }
      const html = (d.documentElement && d.documentElement.innerHTML) || "";
      const htmlLow = html.toLowerCase();
      combinedHtmlLen += html.length;
      if (combinedSample.length < 4000) combinedSample += " " + html.slice(0, 4000);
      if (htmlLow.includes("_login.jsp") || htmlLow.includes("accessdenied")) {
        isExpired = true;
      }
      if (/\\bnewBET\\b|\\bnewEAT\\b|database\\.user\\.insert|\\bMy\\s*P\\s*\\/?\\s*L\\b|id\\s*=\\s*['"]?(?:username|AC_PL)\\b|account_info|PageConfig\\.username\\s*=/i.test(html)) {
        isBusiness = true;
      }
      const bodyText = String((d.body && d.body.innerText) || "").trim();
      if (bodyText || (d.querySelector && d.querySelector("form,input,button,frame,iframe,canvas,img,a,table"))) {
        isBlank = false;
      }
    }

    const hasFrameset = frameEls.length > 0;
    const isSiteShield = !hasFrameset && !isBusiness && !isExpired && combinedHtmlLen > 0 && combinedHtmlLen < 2500 &&
      /try\\s+again\\s+later|_incapsula_resource|\\\/tlbcp|access\\s+denied|error\\s+1[56]/i.test(combinedSample);

    return {
      readyState,
      pendingSubframe,
      hasFrameset,
      chromeError: false,
      isBlank,
      isExpired,
      isBusiness,
      isSiteShield,
      href,
    };
  } catch (e) {
    return { readyState: "loading", error: String(e && e.message || e) };
  }
})()`;

function focusWindowOnDesktop(pid, targetTitle) {
  if (process.platform === "win32") {
    try {
      const safeTitle = String(targetTitle || "").replace(/'/g, "''");
      const safePid = Number.isInteger(pid) && pid > 0 ? pid : 0;
      const psScript = [
        "$ws = New-Object -ComObject WScript.Shell;",
        safePid ? `if (-not $ws.AppActivate(${safePid})) {` : "if ($true) {",
        safeTitle ? `  [void]$ws.AppActivate('${safeTitle}');` : "",
        "}",
        "exit 0",
      ].join(" ");
      const focusChild = spawn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", psScript], {
        windowsHide: true,
        stdio: "ignore",
        detached: true,
      });
      focusChild.on?.("error", () => {});
      focusChild.unref?.();
    } catch (_) {}
  } else if (process.platform === "darwin") {
    try {
      const focusChild = spawn("osascript", ["-e", 'tell application "Google Chrome" to activate'], {
        stdio: "ignore",
        detached: true,
      });
      focusChild.on?.("error", () => {});
      focusChild.unref?.();
    } catch (_) {}
  }
}

async function probeOpenStandaloneChrome(profileDir) {
  const meta = readWindowMeta(profileDir);
  const candidatePorts = [];
  if (meta && Number.isInteger(meta.port) && meta.port > 0) candidatePorts.push(meta.port);
  const dtPort = readDevToolsActivePort(profileDir);
  if (dtPort > 0 && !candidatePorts.includes(dtPort)) candidatePorts.push(dtPort);

  for (const port of candidatePorts) {
    const list = await fetchLocalJson(port, "/json/list", 800);
    const pages = isPageTargetsList(list);
    if (pages.length > 0) {
      const pid = meta && isPidAlive(meta.pid) ? meta.pid : 0;
      return { open: true, port, pid, pages, meta };
    }
  }
  // 若端口均不可达且初始进程已退出（且非刚启动 15 秒内），清理过期 meta 与 DevToolsActivePort 防止后续误判存活
  if (meta && !isPidAlive(meta.pid) && (!meta.openedAt || Date.now() - Number(meta.openedAt) > 15000)) {
    try { fs.rmSync(getWindowMetaPath(profileDir), { force: true }); } catch (_) {}
    try { fs.rmSync(path.join(profileDir, "DevToolsActivePort"), { force: true }); } catch (_) {}
  }
  return { open: false, port: 0, pid: 0, pages: [], meta };
}

function isStandaloneMemberWindowAlive({ cwd, url, username, planName, profileRoot } = {}) {
  try {
    const profileDir = getMemberProfileDir({ cwd, url, username, planName, profileRoot });
    const meta = readWindowMeta(profileDir);
    if (!meta) return false;
    const dtPort = readDevToolsActivePort(profileDir);
    const pidAlive = isPidAlive(meta.pid);
    if (dtPort > 0) {
      return pidAlive || (Number.isInteger(meta.port) && meta.port > 0);
    }
    if (pidAlive && meta.openedAt && Date.now() - Number(meta.openedAt) < 15000) {
      return true;
    }
  } catch (_) {}
  return false;
}

const READ_LIVE_STATE_EXPRESSION = `(() => {
  try {
    const visited = new Set();
    const docs = [];
    const walk = (win, depth) => {
      if (!win || depth > 5) return;
      let doc = null;
      let href = "";
      try {
        doc = win.document;
        href = String((win.location && win.location.href) || "");
      } catch (_) {
        return;
      }
      if (!doc || visited.has(doc)) return;
      visited.add(doc);
      docs.push({ win, doc, url: href });
      try {
        const frameEls = doc.querySelectorAll ? doc.querySelectorAll("frame,iframe") : [];
        for (const el of frameEls) {
          try {
            if (el.contentWindow) walk(el.contentWindow, depth + 1);
          } catch (_) {}
        }
      } catch (_) {}
      try {
        const len = win.frames ? win.frames.length : 0;
        for (let i = 0; i < len && i < 20; i++) {
          try {
            walk(win.frames[i], depth + 1);
          } catch (_) {}
        }
      } catch (_) {}
    };
    walk(window, 0);

    let atLogin = false;
    let isBusiness = false;
    let isSiteShield = false;
    const detectedUsernames = [];
    const rawPnlCandidates = [];
    const pushUnique = (arr, val) => {
      const s = String(val || "").replace(/\\s+/g, " ").trim();
      if (s && !arr.includes(s)) arr.push(s);
    };

    const topHref = String((window.location && window.location.href) || "");
    const topHrefLow = topHref.toLowerCase();
    if (topHrefLow.startsWith("chrome-error://")) {
      return { atLogin: true, isBusiness: false, isSiteShield: false, detectedUsernames: [], rawPnlCandidates: [], href: topHref };
    }
    try {
      const topParsed = new URL(topHref);
      if ((topParsed.pathname === "/" || topParsed.pathname === "") && !topParsed.search.includes("race_type")) {
        atLogin = true;
      }
    } catch (_) {}

    for (const item of docs) {
      const uLow = String(item.url || "").toLowerCase();
      if (uLow.includes("login.jsp") || uLow.includes("_login.jsp") || uLow.includes("validate_pin") || uLow.includes("accessdenied") || uLow.includes("/logout")) {
        atLogin = true;
      }
      const d = item.doc;
      if (!d) continue;
      const titleLow = String(d.title || "").toLowerCase().trim();
      if (titleLow === "login" || titleLow.includes("登录") || titleLow.includes("登入")) {
        atLogin = true;
      }
      if (d.querySelector && d.querySelector("#uid2, #pass2, input[name='uid2'], input[name='pass2']")) {
        atLogin = true;
      }

      try {
        const uEl = d.getElementById ? d.getElementById("username") : null;
        if (uEl) {
          pushUnique(detectedUsernames, uEl.tagName === "INPUT" ? uEl.value : (uEl.innerText || uEl.textContent));
          isBusiness = true;
        }
      } catch (_) {}
      try {
        const h3 = d.querySelector && d.querySelector(".account_info h3");
        if (h3) {
          pushUnique(detectedUsernames, h3.innerText || h3.textContent);
          isBusiness = true;
        }
      } catch (_) {}
      try {
        if (item.win && item.win.PageConfig && item.win.PageConfig.username) {
          pushUnique(detectedUsernames, item.win.PageConfig.username);
          isBusiness = true;
        }
      } catch (_) {}

      try {
        const plEl = d.getElementById ? d.getElementById("AC_PL") : null;
        if (plEl) {
          pushUnique(rawPnlCandidates, plEl.innerText || plEl.textContent);
          isBusiness = true;
        }
      } catch (_) {}

      try {
        const bodyText = String((d.body && d.body.innerText) || "").replace(/[\\u2212\\uff0d]/g, "-").replace(/（/g, "(").replace(/）/g, ")").replace(/\\s+/g, " ").trim();
        if (bodyText) {
          const labelRe = /(?:\\bMy\\s*P\\s*\\/?\\s*L\\b|\\bProfit\\s*(?:\\/|&)\\s*Loss\\b|我的(?:输赢|輸贏|盈亏|盈虧))/gi;
          let m;
          while ((m = labelRe.exec(bodyText)) !== null) {
            const tail = bodyText.slice(m.index + m[0].length);
            const amt = tail.match(/^\\s*[:：]?\\s*((?:[-+]\\s*)?(?:\\(\\s*)?(?:HK\\$|HKD|HK(?=\\s|[($\\d+-])|[$¥€£])?\\s*(?:[-+]\\s*)?(?:\\(\\s*)?(?:[$¥€£]\\s*)?(?:[-+]\\s*)?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d{1,2})?\\s*\\)?)(?=\\s|$)/i);
            if (amt && amt[1]) {
              pushUnique(rawPnlCandidates, amt[1]);
              isBusiness = true;
            }
          }
        }
      } catch (_) {}

      try {
        const html = (d.documentElement && d.documentElement.innerHTML) || "";
        const htmlLow = html.toLowerCase();
        if (htmlLow.includes("_login.jsp") || htmlLow.includes("accessdenied")) {
          atLogin = true;
        }
        if (/\\bnewBET\\b|\\bnewEAT\\b|database\\.user\\.insert|\\bMy\\s*P\\s*\\/?\\s*L\\b|id\\s*=\\s*['"]?(?:username|AC_PL)\\b|account_info|PageConfig\\.username\\s*=|new_history|playerhk/i.test(html)) {
          isBusiness = true;
        }
        if (!isBusiness && !atLogin && html.length > 0 && html.length < 2500 &&
            /try\\s+again\\s+later|_incapsula_resource|\\\/tlbcp|access\\s+denied|error\\s+1[56]/i.test(html)) {
          isSiteShield = true;
        }
      } catch (_) {}
    }

    return {
      atLogin: Boolean(atLogin && !isBusiness),
      isBusiness,
      isSiteShield,
      detectedUsernames,
      rawPnlCandidates,
      href: topHref,
    };
  } catch (e) {
    return { error: String(e && e.message || e) };
  }
})()`;

function parseLivePnlText(rawText) {
  const cleaned = String(rawText || "")
    .replace(/[\u2212\uff0d]/g, "-")
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .replace(/HK\$|HKD|HK(?=\s|[($\d+-])|[$¥€£]/gi, "")
    .replace(/\s+/g, "")
    .trim();
  if (!cleaned) return null;
  const amount = cleaned.match(/^((?:[-+])?(?:\()?(?:[-+])?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?\)?)$/)?.[1];
  if (!amount || (amount.includes("(") !== amount.includes(")")) || (amount.match(/[+-]/g) || []).length > 1) {
    return null;
  }
  const numeric = Number(amount.replace(/[,()+-]/g, ""));
  if (!Number.isFinite(numeric) || !Number.isSafeInteger(Math.round(numeric * 100))) return null;
  const value = amount.includes("-") || amount.includes("(") ? -numeric : numeric;
  return value.toFixed(2);
}

function matchLiveUsername(detectedUsernames, expectedUsername) {
  const expected = String(expectedUsername || "").trim();
  if (!expected) return { hasIdentity: detectedUsernames.length > 0, matched: true };
  if (!Array.isArray(detectedUsernames) || detectedUsernames.length === 0) {
    return { hasIdentity: false, matched: false };
  }
  const escaped = expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tokenRe = new RegExp(`(?:^|[^a-zA-Z0-9_.-])${escaped}(?=$|[^a-zA-Z0-9_.-])`, "i");
  for (const item of detectedUsernames) {
    if (tokenRe.test(String(item || ""))) {
      return { hasIdentity: true, matched: true };
    }
  }
  return { hasIdentity: true, matched: false };
}

/**
 * 纯本机 CDP 读取桌面已打开的会员 Chrome 实时状态与盘面盈亏（零网站 HTTP 请求）：
 * - 遍历所有目标站点页签，并递归检查同源 frame/iframe；
 * - 校验页内用户名与目标账号匹配，防串号；
 * - 若用户在历史页/非盘面页暂时读不到 AC_PL，返回 { ok: true, open: true, atLogin: false, pnl: null }；
 * - 仅当所有目标站点页签都明确停在登录页时才返回 atLogin: true。
 */
async function readLiveStateFromOpenStandaloneChrome({
  cwd,
  url,
  username,
  planName = "方案",
  profileRoot,
} = {}) {
  const profileDir = getMemberProfileDir({ cwd, url, username, planName, profileRoot });
  const probed = await probeOpenStandaloneChrome(profileDir);
  if (!probed.open || probed.pages.length === 0) {
    return { ok: false, open: false, atLogin: false, pnl: null, usernameMatched: false };
  }

  const targetUrl = buildMemberTargetUrl(url);
  const siteTabs = probed.pages.filter((p) => p && p.webSocketDebuggerUrl && isTargetSiteUrl(p.url, targetUrl));
  if (siteTabs.length === 0) {
    return { ok: true, open: true, atLogin: false, pnl: null, usernameMatched: false };
  }

  let inspectedTabs = 0;
  let allAtLogin = true;
  let anyUsernameMatched = false;

  for (const tab of siteTabs) {
    let cdp = null;
    try {
      cdp = await connectCdpWebSocket(tab.webSocketDebuggerUrl, 2000);
      const evalRes = await cdp.send(
        "Runtime.evaluate",
        { expression: READ_LIVE_STATE_EXPRESSION, returnByValue: true },
        2000
      );
      const val = evalRes && evalRes.result && evalRes.result.value;
      if (!val || val.error) continue;
      inspectedTabs += 1;

      const tabAtLogin = Boolean(val.atLogin || (isLoginOrBlankUrl(tab.url) && !val.isBusiness));
      if (!tabAtLogin) {
        allAtLogin = false;
      }

      const detectedUsernames = Array.isArray(val.detectedUsernames) ? val.detectedUsernames : [];
      const userCheck = matchLiveUsername(detectedUsernames, username);
      if (userCheck.matched) anyUsernameMatched = true;
      // 页内存在用户名但与当前方案账号不一致，严格跳过以防串号
      if (userCheck.hasIdentity && !userCheck.matched) {
        continue;
      }

      const candidates = Array.isArray(val.rawPnlCandidates) ? val.rawPnlCandidates : [];
      const parsedSet = new Set();
      for (const rawCandidate of candidates) {
        const parsed = parseLivePnlText(rawCandidate);
        if (parsed !== null) parsedSet.add(parsed);
      }
      if (parsedSet.size === 1 && !tabAtLogin) {
        return {
          ok: true,
          open: true,
          atLogin: false,
          pnl: [...parsedSet][0],
          usernameMatched: userCheck.matched,
        };
      }
    } catch (_) {
      // 忽略单个页签临时连接失败，继续检查其它目标页签
    } finally {
      try { cdp?.close(); } catch (_) {}
    }
  }

  if (inspectedTabs === 0) {
    return { ok: false, open: false, atLogin: false, pnl: null, usernameMatched: false };
  }

  if (allAtLogin) {
    return { ok: true, open: true, atLogin: true, pnl: null, usernameMatched: false };
  }

  return { ok: true, open: true, atLogin: false, pnl: null, usernameMatched: anyUsernameMatched };
}

async function inspectTabLoginState(tab) {
  let atLogin = isLoginOrBlankUrl(tab.url);
  let cdp = null;
  try {
    cdp = await connectCdpWebSocket(tab.webSocketDebuggerUrl, 2000);
    const evalRes = await cdp.send(
      "Runtime.evaluate",
      { expression: INSPECT_PAGE_STATE_EXPRESSION, returnByValue: true },
      2000
    );
    const val = evalRes && evalRes.result && evalRes.result.value;
    if (val) {
      if (val.isBusiness) {
        atLogin = false;
      } else if (val.isExpired || val.chromeError) {
        atLogin = true;
      }
    }
    return { inspected: true, atLogin };
  } catch (_) {
    return { inspected: false, atLogin };
  } finally {
    try { cdp?.close(); } catch (_) {}
  }
}

async function syncCookiesToOpenStandaloneChrome({
  cwd,
  url,
  username,
  planName = "方案",
  sessionPath,
  profileRoot,
  refreshCookiesOnly = false,
} = {}) {
  // 禁止后台静默倒灌覆写活窗 Cookie（防止后台滞后 Cookie 覆盖前台最新会话/WAF 导致踢窗）
  if (refreshCookiesOnly) {
    return { ok: true, synced: false, skipped: true, reason: "refresh_cookies_only_disabled" };
  }
  if (!sessionPath || !fs.existsSync(sessionPath)) {
    return { ok: false, reason: "no_session_file" };
  }
  const profileDir = getMemberProfileDir({ cwd, url, username, planName, profileRoot });
  const probed = await probeOpenStandaloneChrome(profileDir);
  if (!probed.open || probed.pages.length === 0) {
    return { ok: false, reason: "window_not_open" };
  }

  const targetUrl = buildMemberTargetUrl(url);
  const cookies = loadNormalizedCdpCookies(sessionPath, targetUrl);
  if (cookies.length === 0) {
    return { ok: false, reason: "no_cookies" };
  }

  // 仅检查实际属于目标站点的页签，绝不把 about:blank 弹窗/新标签当登录页
  const siteTabs = probed.pages.filter((p) => p && p.webSocketDebuggerUrl && isTargetSiteUrl(p.url, targetUrl));
  if (siteTabs.length === 0) {
    return { ok: false, synced: false, reason: "no_target_site_tab" };
  }

  let allAtLogin = true;
  let inspectedCount = 0;
  for (const tab of siteTabs) {
    const st = await inspectTabLoginState(tab);
    if (st.inspected) inspectedCount += 1;
    if (!st.atLogin) {
      allAtLogin = false;
      break;
    }
  }
  if (inspectedCount === 0) {
    allAtLogin = siteTabs.every((t) => isLoginOrBlankUrl(t.url));
  }
  if (!allAtLogin) {
    return { ok: true, synced: false, skipped: true, reason: "window_still_online" };
  }

  const primaryPage = siteTabs[0];
  let cdp = null;
  try {
    cdp = await connectCdpWebSocket(primaryPage.webSocketDebuggerUrl, 2500);
    try {
      await cdp.send("Network.clearBrowserCookies", {}, 2500);
    } catch (_) {
      const apex = extractApexHost(targetUrl);
      const targetHost = new URL(targetUrl).hostname.toLowerCase();
      const delDomains = Array.from(new Set([targetHost, `.${apex}`, apex, `www.${apex}`]));
      for (const dom of delDomains) {
        await cdp.send("Network.deleteCookies", { name: "JSESSIONID", domain: dom }, 1000).catch(() => {});
      }
    }
    await cdp.send("Network.setCookies", { cookies }, 3000);
    await cdp.send("Page.navigate", { url: targetUrl }, 5000).catch(() => {});
    return { ok: true, synced: true, navigatedBack: true, port: probed.port, pid: probed.pid };
  } catch (err) {
    return { ok: false, reason: err && err.message ? err.message : "cdp_sync_failed" };
  } finally {
    try { cdp?.close(); } catch (_) {}
  }
}

const lastWindowHealAt = new Map();
const WINDOW_HEAL_COOLDOWN_MS = 20 * 1000;

/**
 * 纯本机零网站负担巡查：如果桌面独立会员窗口正开着，且所有目标站点页签均已退回登录页（含内层 frame 登录页），
 * 用本地已确认存活的最新通行证静默注入并自动跳回盘面页；正在正常看盘或仅有 about:blank 弹窗时绝不打扰。
 */
async function healOpenStandaloneChromeIfAtLogin({
  cwd,
  url,
  username,
  planName = "方案",
  sessionPath,
  profileRoot,
} = {}) {
  if (!sessionPath || !username || !fs.existsSync(sessionPath)) {
    return { ok: false, healed: false, reason: "no_session" };
  }
  if (!isStandaloneMemberWindowAlive({ cwd, url, username, planName, profileRoot })) {
    return { ok: true, healed: false, reason: "window_not_open" };
  }
  const profileDir = getMemberProfileDir({ cwd, url, username, planName, profileRoot });
  const now = Date.now();
  let sessionMtimeMs = 0;
  try { sessionMtimeMs = Number(fs.statSync(sessionPath).mtimeMs || 0); } catch (_) {}
  const prevHeal = lastWindowHealAt.get(profileDir);
  const lastAt = typeof prevHeal === "number" ? prevHeal : Number(prevHeal?.at || 0);
  const lastMtime = typeof prevHeal === "object" && prevHeal ? Number(prevHeal.mtimeMs || 0) : 0;
  const hasNewerSession = sessionMtimeMs > 0 && lastMtime > 0 && sessionMtimeMs > lastMtime;
  if (!hasNewerSession && (now - lastAt < WINDOW_HEAL_COOLDOWN_MS)) {
    return { ok: true, healed: false, reason: "cooldown" };
  }
  const probed = await probeOpenStandaloneChrome(profileDir);
  if (!probed.open || probed.pages.length === 0) {
    return { ok: true, healed: false, reason: "window_not_open" };
  }
  const targetUrl = buildMemberTargetUrl(url);
  const siteTabs = probed.pages.filter((p) => p && p.webSocketDebuggerUrl && isTargetSiteUrl(p.url, targetUrl));
  if (siteTabs.length === 0) {
    return { ok: true, healed: false, reason: "no_target_site_tab" };
  }
  let allAtLogin = true;
  let inspectedCount = 0;
  for (const tab of siteTabs) {
    const st = await inspectTabLoginState(tab);
    if (st.inspected) inspectedCount += 1;
    if (!st.atLogin) {
      allAtLogin = false;
      break;
    }
  }
  if (inspectedCount === 0 || !allAtLogin) {
    return { ok: true, healed: false, reason: "already_on_business_page" };
  }
  lastWindowHealAt.set(profileDir, { at: now, mtimeMs: sessionMtimeMs });
  const res = await syncCookiesToOpenStandaloneChrome({
    cwd,
    url,
    username,
    planName,
    sessionPath,
    profileRoot,
    refreshCookiesOnly: false,
  });
  return { ok: Boolean(res?.ok), healed: Boolean(res?.ok && res?.navigatedBack), reason: res?.reason || (res?.navigatedBack ? "healed_back_to_board" : "synced") };
}

async function pullCookiesFromOpenStandaloneChrome({
  cwd,
  url,
  username,
  planName = "方案",
  sessionPath,
  profileRoot,
} = {}) {
  if (!sessionPath) return { ok: false, alive: false, reason: "no_session_path" };
  const profileDir = getMemberProfileDir({ cwd, url, username, planName, profileRoot });
  const probed = await probeOpenStandaloneChrome(profileDir);
  if (!probed.open || probed.pages.length === 0) {
    return { ok: false, alive: false, reason: "window_not_open" };
  }

  const targetUrl = buildMemberTargetUrl(url);
  const targetApex = extractApexHost(targetUrl);
  const targetHost = new URL(targetUrl).hostname.toLowerCase();
  const isKnownApex = KNOWN_CTB_APEXES.has(targetApex);

  const siteTabs = probed.pages.filter((p) => p && p.webSocketDebuggerUrl && isTargetSiteUrl(p.url, targetUrl));
  const candidateTabs = siteTabs.length > 0 ? siteTabs : probed.pages.filter((p) => p && p.webSocketDebuggerUrl);
  if (candidateTabs.length === 0) {
    return { ok: false, alive: false, reason: "no_ws_url" };
  }

  let liveTab = null;
  for (const tab of candidateTabs) {
    const st = await inspectTabLoginState(tab);
    if (st.inspected && !st.atLogin) {
      liveTab = tab;
      break;
    }
  }
  if (!liveTab) {
    return { ok: false, alive: false, reason: "window_at_login" };
  }

  let cdp = null;
  try {
    cdp = await connectCdpWebSocket(liveTab.webSocketDebuggerUrl, 2500);
    const ckRes = await cdp.send("Network.getCookies", { urls: [targetUrl, `${new URL(targetUrl).origin}/`] }, 2500);
    const rawCookies = Array.isArray(ckRes?.cookies) ? ckRes.cookies : [];
    const matched = rawCookies.filter((c) => {
      if (!c || typeof c.name !== "string" || !c.name || typeof c.value !== "string") return false;
      const dom = String(c.domain || "").toLowerCase();
      const bare = dom.replace(/^\.+/, "");
      if (bare === targetHost) return true;
      if (dom.startsWith(".") && (targetHost === bare || targetHost.endsWith(dom))) return true;
      if (isKnownApex && (bare === targetApex || bare === `www.${targetApex}`)) return true;
      return false;
    });
    if (!matched.some((c) => c.name === "JSESSIONID" && c.value)) {
      return { ok: false, alive: false, reason: "no_jsessionid_in_window" };
    }

    let state = { cookies: [], origins: [] };
    if (fs.existsSync(sessionPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
        if (parsed && typeof parsed === "object") state = parsed;
        if (!Array.isArray(state.cookies)) state.cookies = [];
      } catch (_) {}
    }
    let updated = false;
    for (const c of matched) {
      const cDom = String(c.domain || targetHost);
      const cDomLower = cDom.toLowerCase();
      const cBare = cDomLower.replace(/^\.+/, "");
      const cPath = typeof c.path === "string" && c.path ? c.path : "/";
      const nextExp = typeof c.expires === "number" && Number.isFinite(c.expires) && c.expires > 0 ? c.expires : -1;
      const matchedIndices = [];
      for (let i = 0; i < state.cookies.length; i++) {
        const ec = state.cookies[i];
        if (!ec || ec.name !== c.name) continue;
        const ePath = typeof ec.path === "string" && ec.path ? ec.path : "/";
        if (ePath !== cPath) continue;
        const eDom = String(ec.domain || "").toLowerCase();
        const eBare = eDom.replace(/^\.+/, "");
        if (
          eDom === cDomLower ||
          eBare === cBare ||
          (isKnownApex && (eBare === targetApex || eBare === `www.${targetApex}`) && (cBare === targetApex || cBare === `www.${targetApex}`))
        ) {
          matchedIndices.push(i);
        }
      }
      if (matchedIndices.length > 0) {
        const existing = state.cookies[matchedIndices[0]];
        if (existing.value !== c.value) { existing.value = c.value; updated = true; }
        if (nextExp > 0 && existing.expires !== nextExp) { existing.expires = nextExp; updated = true; }
        for (let j = matchedIndices.length - 1; j >= 1; j--) {
          state.cookies.splice(matchedIndices[j], 1);
          updated = true;
        }
      } else {
        state.cookies.push({
          name: c.name,
          value: c.value,
          domain: cDom,
          path: cPath,
          expires: nextExp,
          httpOnly: Boolean(c.httpOnly),
          secure: Boolean(c.secure),
          sameSite: c.sameSite === "Strict" || c.sameSite === "None" ? c.sameSite : "Lax",
        });
        updated = true;
      }
    }
    if (updated) {
      let tmpPath = "";
      try {
        fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
        tmpPath = `${sessionPath}.pull.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
        fs.renameSync(tmpPath, sessionPath);
      } catch (_) {
        try { if (tmpPath && fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
      }
    }
    return { ok: true, alive: true, updated, port: probed.port, pid: probed.pid };
  } catch (err) {
    return { ok: false, alive: false, reason: err && err.message ? err.message : "cdp_pull_failed" };
  } finally {
    try { cdp?.close(); } catch (_) {}
  }
}

async function openStandaloneMemberChrome(options = {}) {
  const cwd = options.cwd || process.cwd();
  const url = options.url || "https://www.ctb288.net";
  const username = String(options.username || "").trim();
  const planName = String(options.planName || "方案").trim() || "方案";
  const sessionPath = options.sessionPath || "";
  const profileDir = getMemberProfileDir({
    cwd,
    url,
    username,
    planName,
    profileRoot: options.profileRoot,
  });

  if (inFlightOpensByProfile.has(profileDir)) {
    return inFlightOpensByProfile.get(profileDir);
  }

  const task = _doOpenStandaloneMemberChrome({
    ...options,
    cwd,
    url,
    username,
    planName,
    sessionPath,
    profileDir,
  }).finally(() => {
    if (inFlightOpensByProfile.get(profileDir) === task) {
      inFlightOpensByProfile.delete(profileDir);
    }
  });

  inFlightOpensByProfile.set(profileDir, task);
  return task;
}

async function _doOpenStandaloneMemberChrome({
  cwd,
  url,
  username,
  planName,
  sessionPath,
  raceType = "",
  raceDate = "",
  windowPosition = "",
  profileDir,
  focusDesktop = true,
}) {
  const targetTitle = `跟单账号 - ${planName}`;
  const targetUrl = buildMemberTargetUrl(url, { raceType, raceDate });

  // 1. 先探测同账号独立 Chrome 是否已打开（即使主软件重启过也能跨进程精准认领，绝不双开）
  const existing = await probeOpenStandaloneChrome(profileDir);
  if (existing.open && existing.pages.length > 0) {
    const siteTabs = existing.pages.filter((p) => p && p.webSocketDebuggerUrl && isTargetSiteUrl(p.url, targetUrl));
    const primary = siteTabs[0] || existing.pages[0];
    if (primary && primary.webSocketDebuggerUrl) {
      let cdp = null;
      try {
        const cookies = loadNormalizedCdpCookies(sessionPath, targetUrl);
        const hasSessionCookie = cookies.some((c) => c.name === "JSESSIONID");
        let allAtLogin = false;
        if (siteTabs.length > 0 && hasSessionCookie) {
          allAtLogin = true;
          for (const tab of siteTabs) {
            const st = await inspectTabLoginState(tab);
            if (!st.atLogin) {
              allAtLogin = false;
              break;
            }
          }
        }
        cdp = await connectCdpWebSocket(primary.webSocketDebuggerUrl, 2000);
        if (allAtLogin && hasSessionCookie) {
          await cdp.send("Network.clearBrowserCookies", {}, 2500).catch(() => {});
          await cdp.send("Network.setCookies", { cookies }, 3000).catch(() => {});
          await cdp.send("Page.navigate", { url: targetUrl }, 5000).catch(() => {});
        }
        await cdp.send("Page.bringToFront", {}, 1500).catch(() => {});
      } catch (_) {
      } finally {
        try { cdp?.close(); } catch (_) {}
      }
    }
    if (focusDesktop) {
      focusWindowOnDesktop(existing.pid, targetTitle);
    }
    return {
      ok: true,
      mode: "member",
      planName,
      url,
      alreadyOpen: true,
      refocused: true,
      standalone: true,
      pid: existing.pid || undefined,
      port: existing.port,
    };
  }

  // 2. 查找本机原生 Chrome（及兜底 Chromium / Edge）
  const chromeExe = findNativeChromeExecutable(cwd);
  if (!chromeExe) {
    return { ok: false, error: "spawn_error", mode: "member", planName, url };
  }

  // 3. 准备干净的独立账号配置目录与本地临时调试端口
  try {
    prepareCleanChromeProfile(profileDir);
  } catch (_) {}

  let port = 0;
  try {
    port = await reserveLocalPort();
  } catch (_) {
    return { ok: false, error: "spawn_error", mode: "member", planName, url };
  }

  let posArg = "--window-position=60,50";
  if (windowPosition && /^\d+,\d+$/.test(String(windowPosition).trim())) {
    posArg = `--window-position=${String(windowPosition).trim()}`;
  } else {
    let sum = 0;
    for (const ch of planName) sum += ch.charCodeAt(0);
    const slot = sum % 6;
    posArg = `--window-position=${40 + slot * 50},${40 + slot * 40}`;
  }

  // 不传 --user-agent 覆写，让原生 Chrome 自身 UA 与 sec-ch-ua / navigator.userAgentData 完全一致
  const chromeArgs = [
    `--user-data-dir=${profileDir}`,
    "--remote-debugging-address=127.0.0.1",
    `--remote-debugging-port=${port}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-fre",
    "--disable-search-engine-choice-screen",
    "--hide-crash-restore-bubble",
    "--disable-session-crashed-bubble",
    "--disable-infobars",
    "--disable-features=OriginAgentCluster,Translate,OptimizationHints,MediaRouter",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-domain-reliability",
    "--disable-client-side-phishing-detection",
    "--no-pings",
    "--disable-gpu",
    "--lang=zh-CN",
    "--new-window",
    posArg,
    "--window-size=1060,800",
    "about:blank",
  ];

  // 4. 完全脱钩（detached + stdio: ignore + unref）拉起原生 Chrome，绝不纳入 managedChildren
  let child;
  try {
    child = spawn(chromeExe, chromeArgs, {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
  } catch (_) {
    return { ok: false, error: "spawn_error", mode: "member", planName, url };
  }

  let spawnFailed = false;
  child.once("error", () => {
    spawnFailed = true;
  });
  child.unref?.();

  if (!child.pid) {
    return { ok: false, error: "spawn_error", mode: "member", planName, url };
  }

  writeWindowMeta(profileDir, {
    pid: child.pid,
    port,
    username,
    url: new URL(targetUrl).origin,
    planName,
    targetUrl,
    openedAt: Date.now(),
  });

  // 5. 等待 Chrome 本地调试端点就绪（通常 0.3~0.8 秒）
  const readyDeadline = Date.now() + 15000;
  let pageTarget = null;
  let activePort = port;
  while (Date.now() < readyDeadline) {
    if (spawnFailed) {
      return { ok: false, error: "spawn_error", mode: "member", planName, url };
    }
    const dtPort = readDevToolsActivePort(profileDir);
    if (dtPort > 0) activePort = dtPort;
    const list = await fetchLocalJson(activePort, "/json/list", 700);
    const pages = isPageTargetsList(list);
    if (pages.length > 0 && pages[0].webSocketDebuggerUrl) {
      pageTarget = pages[0];
      break;
    }
    await sleep(120);
  }

  if (!pageTarget || !pageTarget.webSocketDebuggerUrl) {
    return { ok: false, error: "window_open_timeout", mode: "member", planName, url };
  }

  if (activePort !== port) {
    writeWindowMeta(profileDir, {
      pid: child.pid,
      port: activePort,
      username,
      url: new URL(targetUrl).origin,
      planName,
      targetUrl,
      openedAt: Date.now(),
    });
  }

  // 6. 注入最新登录态 Cookie、直达香港会员主页、设置标题，随后立即断开 WebSocket 彻底放手！
  const cookies = loadNormalizedCdpCookies(sessionPath, targetUrl);
  let reason = "view_ready";
  let cdp = null;
  try {
    cdp = await connectCdpWebSocket(pageTarget.webSocketDebuggerUrl, 5000);
    await cdp.send("Network.clearBrowserCookies", {}, 4000);
    if (cookies.length > 0) {
      await cdp.send("Network.setCookies", { cookies }, 5000);
    }

    let navigationFailed = false;
    try {
      const navRes = await cdp.send("Page.navigate", { url: targetUrl }, 25000);
      if (navRes && navRes.errorText && navRes.errorText !== "net::ERR_ABORTED") {
        navigationFailed = true;
      }
    } catch (_) {
      navigationFailed = true;
    }

    let lastState = null;
    if (!navigationFailed) {
      const inspectDeadline = Date.now() + 18000;
      const frameWaitCap = Date.now() + 10000;
      while (Date.now() < inspectDeadline) {
        try {
          const evalRes = await cdp.send(
            "Runtime.evaluate",
            { expression: INSPECT_PAGE_STATE_EXPRESSION, returnByValue: true },
            3000
          );
          const val = evalRes && evalRes.result && evalRes.result.value;
          if (val && val.readyState && val.readyState !== "loading") {
            lastState = val;
            if (val.chromeError || val.isExpired || val.isSiteShield || val.isBusiness) {
              break;
            }
            if (!val.pendingSubframe || Date.now() >= frameWaitCap) {
              break;
            }
          }
        } catch (_) {}
        await sleep(250);
      }

      // 若页面意外返回空白页，多给 2.5 秒缓冲；仍空白则回退站点根入口一次（保留浏览器窗口供用户使用）
      if (lastState && lastState.isBlank && !lastState.chromeError) {
        await sleep(2500);
        try {
          const recheck = await cdp.send(
            "Runtime.evaluate",
            { expression: INSPECT_PAGE_STATE_EXPRESSION, returnByValue: true },
            3000
          );
          lastState = (recheck && recheck.result && recheck.result.value) || lastState;
        } catch (_) {}
        if (lastState && lastState.isBlank) {
          const entryUrl = `${new URL(targetUrl).origin}/`;
          await cdp.send("Page.navigate", { url: entryUrl }, 12000).catch(() => {});
          await sleep(1500);
          try {
            const entryCheck = await cdp.send(
              "Runtime.evaluate",
              { expression: INSPECT_PAGE_STATE_EXPRESSION, returnByValue: true },
              3000
            );
            lastState = (entryCheck && entryCheck.result && entryCheck.result.value) || lastState;
          } catch (_) {}
        }
      }
    }

    if (navigationFailed || (lastState && (lastState.chromeError || lastState.isBlank))) {
      reason = "navigation_failed";
    } else if (lastState && lastState.isSiteShield) {
      reason = "site_shield";
    } else if (lastState && lastState.isExpired) {
      reason = "login_required";
    } else {
      reason = "view_ready";
    }

    await cdp
      .send(
        "Runtime.evaluate",
        { expression: `try { document.title = ${JSON.stringify(targetTitle)}; } catch (_) {}` },
        2000
      )
      .catch(() => {});
    await cdp.send("Page.bringToFront", {}, 2000).catch(() => {});
  } catch (_) {
    // 即使页面检查中途异常，Chrome 窗口已成功拉起，保留现场绝不关窗
    reason = "navigation_failed";
  } finally {
    try { cdp?.close(); } catch (_) {}
  }

  if (focusDesktop) {
    focusWindowOnDesktop(child.pid, targetTitle);
  }

  return {
    ok: true,
    windowOpened: true,
    reason,
    mode: "member",
    planName,
    url,
    standalone: true,
    pid: child.pid,
    port: activePort,
  };
}

function normalizeFeedDate(rawDate) {
  const s = String(rawDate || "").trim();
  const dmy = /^(\d{2})-(\d{2})-(\d{4})$/.exec(s);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return "";
}

function parseStakeCents(raw) {
  const s = String(raw || "").trim().replace(/,/g, "");
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  const n = Number(whole) * 100 + Number(frac.padEnd(2, "0"));
  return Number.isSafeInteger(n) ? n : null;
}

function parseFeedHorses(raw, isPair) {
  const nums = String(raw || "").match(/\d+/g);
  if (!nums) return null;
  const vals = nums.map(Number);
  if (vals.some((n) => !Number.isSafeInteger(n) || n <= 0 || n > 9999)) return null;
  if (isPair) {
    if (vals.length !== 2 || vals[0] === vals[1]) return null;
    vals.sort((a, b) => a - b);
    return vals;
  }
  if (vals.length !== 1) return null;
  return vals;
}

/**
 * 解析会员窗口实时 DOM 里的 TRANS_DATA（0 次网站 HTTP 请求），
 * 返回与 OwnAccountDisplay.update() 兼容的 snapshot（含实投与等待吃单）。
 */
function parseLiveTransData(rawText, { origin, account, raceDate, raceType, venue, observedAt = Date.now() } = {}) {
  const day = normalizeFeedDate(raceDate);
  const rType = String(raceType || "").trim();
  if (!origin || !account || !day || !rType || !venue) return null;
  const text = String(rawText || "").trim();
  if (!text || text.includes("\ufffd")) return null;
  const tokens = [];
  const tokRe = /\[([^\[\]]*)\]/g;
  let tm;
  while ((tm = tokRe.exec(text)) !== null) tokens.push(tm[1]);
  if (tokens.length === 0 || !/^V#[1-9]\d*#0$/.test(tokens[0])) return null;

  let race = null;
  let ended = true;
  let waiting = false;
  const waitingRows = [];
  const pendingWp = [];
  const pendingQ = [];
  const seenKeys = new Set();
  const seenRaces = new Set();
  const matchedTotals = new Map();

  for (let i = 1; i < tokens.length; i++) {
    const f = tokens[i].split("#");
    const kind = f[0];
    if (kind === "S" && f.length === 2) {
      if (!ended || pendingWp.length || pendingQ.length) return null;
      const rNum = String(f[1] || "").replace(/^0+/, "") || "0";
      if (!/^[1-9]\d{0,3}$/.test(rNum) || seenRaces.has(rNum)) return null;
      seenRaces.add(rNum);
      race = rNum;
      ended = false;
      waiting = false;
    } else if (kind === "E" && f.length === 2) {
      if (ended || pendingWp.length || pendingQ.length || f[1] !== race) return null;
      ended = true;
    } else if (race === null || ended) {
      return null;
    } else if (kind === "U" && f.length === 2 && f[1] === race) {
      if (waiting) return null;
      waiting = true;
    } else if (kind === "D") {
      const pairM = f.length === 9 && /^mr\('(\d+),3,\d+,([\d-]+),(\d+[HS]),(\d+)'\)$/.exec(f[2] || "");
      if (pairM) {
        if (!waiting || f[1] !== "E" || normalizeFeedDate(pairM[2]) !== day || pairM[3] !== rType || pairM[4] !== race || f[3] !== race) return null;
        const rawPlay = String(f[4] || "").toUpperCase();
        if (!["Q", "QP", "PQ", "FC", "PFT"].includes(rawPlay)) return null;
        const horses = parseFeedHorses(f[5], true);
        const cents = parseStakeCents(f[6]);
        if (!horses || cents === null || seenKeys.has(f[2])) return null;
        seenKeys.add(f[2]);
        if (cents > 0) {
          pendingQ.push({
            raceDate: day, raceType: rType, venue, race, horses,
            play: rawPlay === "Q" || rawPlay === "FC" ? "Q" : "QP",
            side: "EAT",
            waitingStake: `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`,
            ticketKey: `DEmr('${pairM[1]}_3__${pairM[2]}_${rType}_${race}')`,
          });
        }
        continue;
      }
      const wpM = f.length === 10 && /^mr\('(\d+),2,,([\d-]+),(\d+[HS]),(\d+)'\)$/.exec(f[2] || "");
      if (!waiting || !wpM || f[1] !== "E" || normalizeFeedDate(wpM[2]) !== day || wpM[3] !== rType || wpM[4] !== race || f[3] !== race || f[9] !== "0") return null;
      const horses = parseFeedHorses(f[4], false);
      if (!horses || seenKeys.has(f[2])) return null;
      seenKeys.add(f[2]);
      for (const [play, rawAmt] of [["W", f[5]], ["P", f[6]]]) {
        const cents = parseStakeCents(rawAmt);
        if (cents === null) return null;
        if (cents > 0) {
          pendingWp.push({
            raceDate: day, raceType: rType, venue, race, horses, play, side: "EAT",
            waitingStake: `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`,
            ticketKey: `DEmr('${wpM[1]}_2__${wpM[2]}_${rType}_${race}')`,
          });
        }
      }
    } else if (kind === "DA") {
      const mWp = f.length === 4 && /^mr\('(\d+),5,(\d+[HS]),([\d-]+),(\d+[HS]),(\d+)'\)$/.exec(f[1] || "");
      const mQ = f.length === 4 && /^mr\('(\d+),6,(\d+[HS]),([\d-]+),(\d+[HS]),(\d+)'\)$/.exec(f[1] || "");
      const m = mWp || mQ;
      if (!waiting || !m || m[1] !== race || m[5] !== race || m[2] !== rType || m[4] !== rType || normalizeFeedDate(m[3]) !== day) return null;
      if (mWp) {
        if (!pendingWp.length) return null;
        waitingRows.push(...pendingWp);
        pendingWp.length = 0;
      } else {
        if (!pendingQ.length) return null;
        waitingRows.push(...pendingQ);
        pendingQ.length = 0;
      }
    } else {
      if (waiting) return null;
      if (["W", "P", "WP"].includes(kind) && f.length === 9 && ["B", "E"].includes(f[1]) && f[2] === race && ["0", "1"].includes(f[8])) {
        const horses = parseFeedHorses(f[3], false);
        const wCents = parseStakeCents(f[4]);
        const pCents = parseStakeCents(f[5]);
        if (!horses || wCents === null || pCents === null) return null;
        const side = f[1] === "E" ? "EAT" : "BET";
        const suffix = f[8] === "1" ? "走地" : "";
        if (wCents > 0) {
          const k = JSON.stringify([day, venue, rType, race, horses, `W${suffix}`, side]);
          matchedTotals.set(k, (matchedTotals.get(k) || 0) + wCents);
        }
        if (pCents > 0) {
          const k = JSON.stringify([day, venue, rType, race, horses, `P${suffix}`, side]);
          matchedTotals.set(k, (matchedTotals.get(k) || 0) + pCents);
        }
      } else if (["Q", "QP", "FC", "PFT"].includes(kind) && f.length === 7 && ["B", "E"].includes(f[1]) && f[2] === race) {
        const horses = parseFeedHorses(f[3], true);
        const qCents = parseStakeCents(f[4]);
        if (!horses || qCents === null) return null;
        if (qCents > 0) {
          const side = f[1] === "E" ? "EAT" : "BET";
          const play = kind === "Q" || kind === "FC" ? "Q" : "QP";
          const k = JSON.stringify([day, venue, rType, race, horses, play, side]);
          matchedTotals.set(k, (matchedTotals.get(k) || 0) + qCents);
        }
      }
    }
  }
  if (!ended || pendingWp.length || pendingQ.length) return null;

  const matchedRows = [];
  for (const [k, cents] of matchedTotals.entries()) {
    const [rDate, vName, rt, rNum, horses, play, side] = JSON.parse(k);
    matchedRows.push({
      section: "unsettled",
      raceDate: rDate,
      raceType: rt,
      venue: vName,
      race: rNum,
      horses,
      play,
      side,
      matchedStake: `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`,
    });
  }

  return {
    source: "own-unsettled",
    origin,
    account,
    observedAt,
    readComplete: true,
    truncated: false,
    warnings: [],
    unrecognized: [],
    partialMarket: { raceDate: day, raceType: rType, venue },
    rows: matchedRows,
    waitingSnapshot: {
      source: "own-working-eat",
      origin,
      account,
      observedAt,
      readComplete: true,
      truncated: false,
      warnings: [],
      unrecognized: [],
      coverage: { raceDate: day, raceType: rType, venue, plays: ["W", "P", "Q", "QP"] },
      rows: waitingRows,
    },
  };
}

function extractMarketParamsFromUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ""));
    const raceType = String(u.searchParams.get("race_type") || "").trim();
    const raceDate = normalizeFeedDate(u.searchParams.get("race_date") || "");
    return { raceType, raceDate };
  } catch (_) {
    return { raceType: "", raceDate: "" };
  }
}

function feedMatchesRequestedMarket(feedEntry, expectedDate, expectedType) {
  const candidates = [feedEntry?.url, feedEntry?.parentUrl, feedEntry?.topUrl, feedEntry?.tabUrl];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const params = extractMarketParamsFromUrl(candidate);
    if (params.raceType || params.raceDate) {
      return params.raceType === expectedType && params.raceDate === expectedDate;
    }
  }
  return false;
}

const READ_LIVE_TRANS_DATA_EXPRESSION = `(() => {
  try {
    const visited = new Set();
    const docs = [];
    const topUrl = String((window.location && window.location.href) || "");
    const walk = (win, depth) => {
      if (!win || depth > 5) return;
      let doc = null;
      let docUrl = "";
      let parentUrl = "";
      try {
        doc = win.document;
        docUrl = String((win.location && win.location.href) || (doc && doc.URL) || "");
      } catch (_) { return; }
      try {
        parentUrl = String((win.parent && win.parent.location && win.parent.location.href) || "");
      } catch (_) {}
      if (!doc || visited.has(doc)) return;
      visited.add(doc);
      docs.push({ win, doc, url: docUrl, parentUrl });
      try {
        for (const el of (doc.querySelectorAll ? doc.querySelectorAll("frame,iframe") : [])) {
          try { if (el.contentWindow) walk(el.contentWindow, depth + 1); } catch (_) {}
        }
      } catch (_) {}
      try {
        const len = win.frames ? win.frames.length : 0;
        for (let i = 0; i < len && i < 20; i++) {
          try { walk(win.frames[i], depth + 1); } catch (_) {}
        }
      } catch (_) {}
    };
    walk(window, 0);
    const detectedUsernames = [];
    const feeds = [];
    for (const item of docs) {
      const d = item.doc;
      try {
        const uEl = d.getElementById ? d.getElementById("username") : null;
        if (uEl) {
          const uv = String(uEl.tagName === "INPUT" ? uEl.value : (uEl.innerText || uEl.textContent || "")).trim();
          if (uv && !detectedUsernames.includes(uv)) detectedUsernames.push(uv);
        }
      } catch (_) {}
      try {
        const td = d.getElementById ? d.getElementById("TRANS_DATA") : null;
        if (td) {
          const txt = String(td.innerText || td.textContent || "").trim();
          if (txt.startsWith("[V#")) {
            feeds.push({ text: txt, url: item.url, parentUrl: item.parentUrl, topUrl });
          }
        }
      } catch (_) {}
    }
    return { detectedUsernames, feeds };
  } catch (e) {
    return { error: String(e && e.message || e) };
  }
})()`;

/**
 * 纯本机 CDP 从已打开的会员窗口直读 TRANS_DATA（0 次网站 HTTP 请求），
 * 严格校验 #TRANS_DATA 所在 document/frame URL 的 race_type 与 race_date 与入参一致，
 * 若窗口未开、市场/日期不匹配或页面未挂载对应市场的 TRANS_DATA，返回 { ok: false } 交由调用方无缝回退原通道。
 */
async function readLiveTransactionsFromOpenStandaloneChrome({
  cwd,
  url,
  username,
  planName = "方案",
  market,
  profileRoot,
} = {}) {
  if (!market || !market.raceDate || !market.raceType || !market.venue) {
    return { ok: false, reason: "invalid_market" };
  }
  const expectedDate = normalizeFeedDate(market.raceDate);
  const expectedType = String(market.raceType || "").trim();
  if (!expectedDate || !expectedType) {
    return { ok: false, reason: "invalid_market" };
  }
  const profileDir = getMemberProfileDir({ cwd, url, username, planName, profileRoot });
  const probed = await probeOpenStandaloneChrome(profileDir);
  if (!probed.open || probed.pages.length === 0) {
    return { ok: false, open: false, reason: "window_not_open" };
  }
  const targetUrl = buildMemberTargetUrl(url);
  const origin = new URL(targetUrl).origin;
  const siteTabs = probed.pages.filter((p) => p && p.webSocketDebuggerUrl && isTargetSiteUrl(p.url, targetUrl));
  let sawAnyFeed = false;
  let sawMarketMismatch = false;
  for (const tab of siteTabs) {
    let cdp = null;
    try {
      cdp = await connectCdpWebSocket(tab.webSocketDebuggerUrl, 2000);
      const evalRes = await cdp.send(
        "Runtime.evaluate",
        { expression: READ_LIVE_TRANS_DATA_EXPRESSION, returnByValue: true },
        2000
      );
      const val = evalRes && evalRes.result && evalRes.result.value;
      if (!val || val.error) continue;
      const userCheck = matchLiveUsername(val.detectedUsernames || [], username);
      if (userCheck.hasIdentity && !userCheck.matched) continue;
      for (const feedItem of (val.feeds || [])) {
        sawAnyFeed = true;
        const feedObj = typeof feedItem === "string"
          ? { text: feedItem, url: "", parentUrl: "", topUrl: "", tabUrl: tab.url }
          : { ...feedItem, tabUrl: tab.url };
        if (!feedMatchesRequestedMarket(feedObj, expectedDate, expectedType)) {
          sawMarketMismatch = true;
          continue;
        }
        const snapshot = parseLiveTransData(feedObj.text, {
          origin,
          account: username,
          raceDate: expectedDate,
          raceType: expectedType,
          venue: market.venue,
        });
        if (snapshot) {
          return {
            ok: true,
            fromWindow: true,
            partialMarket: snapshot.partialMarket,
            snapshot,
          };
        }
      }
    } catch (_) {
    } finally {
      try { cdp?.close(); } catch (_) {}
    }
  }
  if (sawAnyFeed && sawMarketMismatch) {
    return { ok: false, open: true, reason: "market_mismatch" };
  }
  return { ok: false, open: true, reason: "no_matching_feed_in_window" };
}

module.exports = {
  findNativeChromeExecutable,
  getMemberProfileDir,
  buildMemberTargetUrl,
  loadNormalizedCdpCookies,
  openStandaloneMemberChrome,
  syncCookiesToOpenStandaloneChrome,
  healOpenStandaloneChromeIfAtLogin,
  pullCookiesFromOpenStandaloneChrome,
  readLiveStateFromOpenStandaloneChrome,
  readLiveTransactionsFromOpenStandaloneChrome,
  parseLiveTransData,
  isStandaloneMemberWindowAlive,
  probeOpenStandaloneChrome,
  isLoginOrBlankUrl,
  isTargetSiteUrl,
};
