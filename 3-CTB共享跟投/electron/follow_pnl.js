"use strict";
const http = require("node:http");
const https = require("node:https");
const zlib = require("node:zlib");
const { validUserAgent, DEFAULT_USER_AGENT } = require("./session_identity");
const { isChromeNetAvailable, chromeRequest } = require("./chrome_http");
const httpKeepAliveAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 16, maxFreeSockets: 8 });
const httpsKeepAliveAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 16, maxFreeSockets: 8 });
// 主页面回退冷却（60秒）：避免 /datastore 偶发抖动时每 10 秒回退拉整页 /playerhk.jsp 撞上每小时 30 次频控红线
const lastMainPageFallbackAt = new Map();
const MAIN_PAGE_FALLBACK_COOLDOWN_MS = 60 * 1000;

function visibleText(html) {
  return html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<([a-z][\w:-]*)\b[^>]*(?:\bhidden\b|style=["'][^"']*display\s*:\s*none)[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&#x([\da-f]+);|&#(\d+);/gi, (_m, hex, dec) => {
      const code = parseInt(hex || dec, hex ? 16 : 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    }).replace(/&amp;/gi, "&").replace(/[\u2212\uff0d]/g, "-")
    .replace(/（/g, "(").replace(/）/g, ")").replace(/\s+/g, " ").trim();
}

function parseFollowPnlHtml(html, account, verifyOnly = false) {
  if (!/<\/html\s*>/i.test(html) || !/<\/(?:body|frameset)\s*>/i.test(html)) return { ok: false, error: "incomplete_response" };
  const identities = [];
  const markup = html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->/gi, " ");
  for (const tag of markup.matchAll(/<([a-z][\w:-]*)\b[^>]*>/gi)) {
    const attrs = Object.fromEntries([...tag[0].matchAll(/\s([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)]
      .map(m => [m[1].toLowerCase(), m[2] ?? m[3] ?? m[4]]));
    if (attrs.id?.toLowerCase() !== "username") continue;
    if (tag[1].toLowerCase() === "input") identities.push(attrs.value || "");
    else {
      const remaining = markup.slice(tag.index + tag[0].length);
      const end = remaining.search(new RegExp(`</${tag[1]}\\s*>`, "i"));
      identities.push(end >= 0 ? visibleText(remaining.slice(0, end)) : "");
    }
  }
  // Fallback for No Race / alternate layouts if id="username" was not present
  if (identities.length === 0) {
    const h3Match = markup.match(/<div\b[^>]*class=["'][^"']*\baccount_info\b[^"']*["'][^>]*>[\s\S]*?<h3\b[^>]*>([\s\S]*?)<\/h3>/i);
    if (h3Match) {
      identities.push(visibleText(h3Match[1]));
    } else {
      const pageConfigMatch = html.match(/PageConfig\.username\s*=\s*["']([^"']+)["']/i);
      if (pageConfigMatch) identities.push(pageConfigMatch[1]);
    }
  }

  const escapedAccount = String(account || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const accountToken = new RegExp(`(?:^|[^a-zA-Z0-9_.-])${escapedAccount}(?=$|[^a-zA-Z0-9_.-])`, "g");
  if (!account || identities.length !== 1 || [...identities[0].matchAll(accountToken)].length !== 1) return { ok: false, error: "account_mismatch" };
  if (verifyOnly && !/<title\s*>\s*No Race\s*<\/title\s*>/i.test(markup)) return { ok: true };
  const text = visibleText(html), values = new Set();
  const labels = /(?:\bMy\s*P\s*\/?\s*L\b|\bProfit\s*(?:\/|&)\s*Loss\b|我的(?:输赢|輸贏|盈亏|盈虧))/gi;
  for (const label of text.matchAll(labels)) {
    const tail = text.slice(label.index + label[0].length);
    const match = tail.match(/^\s*[:：]?\s*((?:[-+]\s*)?(?:\(\s*)?(?:(?:HK\$|HKD|HK(?=\s|[($\d+-])|[$¥€£])\s*)?(?:[-+]\s*)?(?:\(\s*)?(?:[$¥€£]\s*)?(?:[-+]\s*)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?\s*\)?)(?=\s|$)/i);
    if (!match) continue;
    const raw = match[1];
    if ((raw.includes("(") !== raw.includes(")")) || (raw.match(/[+-]/g) || []).length > 1) continue;
    const numeric = raw.replace(/HK\$|HKD|HK|[$¥€£,()\s+-]/gi, "");
    const value = Number(numeric) * (raw.includes("-") || raw.includes("(") ? -1 : 1);
    if (Number.isFinite(value) && Number.isSafeInteger(Math.round(value * 100))) values.add(value.toFixed(2));
  }
  // Fallback to td id="AC_PL" if not found via labels
  if (values.size === 0) {
    const acPlMatch = html.match(/<([a-z][\w:-]*)\b[^>]*\bid=["']AC_PL["'][^>]*>([\s\S]*?)<\/\1\s*>/i);
    if (acPlMatch) {
      const cellText = visibleText(acPlMatch[2]);
      const match = cellText.match(/^\s*((?:[-+]\s*)?(?:\(\s*)?(?:(?:HK\$|HKD|HK(?=\s|[($\d+-])|[$¥€£])\s*)?(?:[-+]\s*)?(?:\(\s*)?(?:[$¥€£]\s*)?(?:[-+]\s*)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?\s*\)?)(?=\s|$)/i);
      if (match) {
        const raw = match[1];
        if (!(raw.includes("(") !== raw.includes(")")) && (raw.match(/[+-]/g) || []).length <= 1) {
          const numeric = raw.replace(/HK\$|HKD|HK|[$¥€£,()\s+-]/gi, "");
          const value = Number(numeric) * (raw.includes("-") || raw.includes("(") ? -1 : 1);
          if (Number.isFinite(value) && Number.isSafeInteger(Math.round(value * 100))) values.add(value.toFixed(2));
        }
      }
    }
  }

  if (values.size !== 1) return verifyOnly ? { ok: true } : { ok: false, error: values.size ? "pnl_ambiguous" : "pnl_not_found" };
  return { ok: true, pnl: [...values][0] };
}

function parseDatastorePnl(rawHtml) {
  const html = String(rawHtml || "").replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->/gi, "");
  const matches = [...html.matchAll(/<(pre|td|div)\b[^>]*\sid\s*=\s*(?:["']AC_PL["']|AC_PL(?=\s|>))[^>]*>([\s\S]*?)<\/\1\s*>/gi)];
  if (matches.length !== 1) return { ok: false, error: matches.length ? "pnl_ambiguous" : "pnl_not_found" };
  const raw = visibleText(matches[0][2]).replace(/^HK\s*(?=[($\d+-])/i, "");
  const amount = raw.match(/^((?:[-+]\s*)?(?:\(\s*)?(?:(?:HK\$|HKD|[$¥€£])\s*)?(?:[-+]\s*)?(?:\(\s*)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?\s*\)?)$/i)?.[1];
  if (!amount || (amount.includes("(") !== amount.includes(")")) || (amount.match(/[+-]/g) || []).length > 1) return { ok: false, error: "invalid_pnl" };
  const numeric = Number(amount.replace(/HK\$|HKD|[$¥€£,()\s+-]/gi, ""));
  if (!Number.isFinite(numeric) || !Number.isSafeInteger(Math.round(numeric * 100))) return { ok: false, error: "invalid_pnl" };
  const value = amount.includes("-") || amount.includes("(") ? -numeric : numeric;
  return { ok: true, pnl: value.toFixed(2) };
}

async function fetchFollowAccountPnl(targetUrl, cookieHeader, { account, timeoutMs = 20000, userAgent } = {}) {
  let start;
  try {
    start = new URL(targetUrl || "https://www.ctb288.net");
    if (start.protocol === "http:" && !["127.0.0.1", "localhost"].includes(start.hostname)) start.protocol = "https:";
    if (!["http:", "https:"].includes(start.protocol) || start.username || start.password) throw Error();
  } catch (_) { return { ok: false, error: "invalid_url" }; }
  if (!account || !cookieHeader) return { ok: false, error: "no_session" };
  const agent = validUserAgent(userAgent) ? userAgent : DEFAULT_USER_AGENT;
  const origin = start.origin;
  const entry = new URL(start.pathname.endsWith("/playerhk.jsp") ? start.href : "/playerhk.jsp", start);

  const seen = new Set();
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 20000;
  const deadline = Date.now() + budget;
  const blocked = url => /(?:login|validate_pin|logout|verifypin|brequest)/i.test(url.pathname);
  const loginForm = /(?:name|id)\s*=\s*["'](?:uid2|pass2|valid)["']/i;
  function readPage(url, remaining, referer) {
    if (isChromeNetAvailable()) {
      return chromeRequest({
        url: url.href,
        method: "GET",
        headers: {
          Cookie: cookieHeader,
          Referer: referer,
          "User-Agent": agent,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
          "Cache-Control": "no-cache",
        },
        timeoutMs: remaining,
        maxBytes: 512000,
      }).then((cr) => {
        if (cr.error === "timeout" || cr.reason === "timeout") return { ok: false, error: "timeout" };
        if (!cr.ok && !cr.statusCode) return { ok: false, error: "network_error" };
        const status = cr.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && cr.location) {
          return { redirect: cr.location };
        }
        if (status === 401) return { ok: false, error: "session_expired" };
        if (status !== 200) return { ok: false, error: "http_read_failed" };
        if (cr.truncated) return { ok: false, error: "response_too_large" };
        if (!cr.ok) return { ok: false, error: "incomplete_response" };
        return { html: (cr.body || Buffer.alloc(0)).toString("utf8"), setCookies: cr.setCookies || [] };
      }).catch(() => ({ ok: false, error: "network_error" }));
    }
    return new Promise(resolve => {
      let settled = false, timer, req;
      const finish = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
      try {
        const isHttps = url.protocol === "https:";
        const client = isHttps ? https : http;
        req = client.get(url, {
          agent: isHttps ? httpsKeepAliveAgent : httpKeepAliveAgent,
          headers: {
            Cookie: cookieHeader,
            Referer: referer,
            "User-Agent": agent,
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            "Cache-Control": "no-cache",
            "Accept-Encoding": "gzip, deflate",
          },
        }, res => {
          const status = res.statusCode || 0;
          if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
            finish({ redirect: res.headers.location }); res.resume(); return;
          }
          if (status === 401) { finish({ ok: false, error: "session_expired" }); res.resume(); return; }
          if (status !== 200) { finish({ ok: false, error: "http_read_failed" }); res.resume(); return; }
          const setCookies = Array.isArray(res.headers["set-cookie"])
            ? res.headers["set-cookie"]
            : (res.headers["set-cookie"] ? [res.headers["set-cookie"]] : []);
          const chunks = [];
          let size = 0;
          res.on("data", chunk => {
            size += chunk.length;
            if (size > 512000) { finish({ ok: false, error: "response_too_large" }); res.destroy(); }
            else chunks.push(chunk);
          });
          res.on("end", () => {
            try {
              let raw = Buffer.concat(chunks);
              const enc = String(res.headers["content-encoding"] || "").toLowerCase();
              if (enc.includes("gzip")) raw = zlib.gunzipSync(raw, { maxOutputLength: 2 * 1024 * 1024 });
              else if (enc.includes("deflate")) raw = zlib.inflateSync(raw, { maxOutputLength: 2 * 1024 * 1024 });
              finish({ html: raw.toString("utf8"), setCookies });
            } catch (_) {
              finish({ ok: false, error: "incomplete_response" });
            }
          });
          res.on("close", () => finish({ ok: false, error: "incomplete_response" }));
          res.on("error", () => finish({ ok: false, error: "network_error" }));
        });
        req.on("error", () => finish({ ok: false, error: "network_error" }));
        timer = setTimeout(() => { finish({ ok: false, error: "timeout" }); req.destroy(); }, remaining);
      } catch (_) { finish({ ok: false, error: "network_error" }); }
    });
  }
  const sameSite = (candidateUrl) => {
    if (candidateUrl.origin === origin) return true;
    if (candidateUrl.protocol !== start.protocol || (candidateUrl.port || "") !== (start.port || "")) return false;
    const ah = candidateUrl.hostname.toLowerCase().replace(/^www\./, "");
    const eh = start.hostname.toLowerCase().replace(/^www\./, "");
    return Boolean(ah && ah === eh && (ah === "ctbwp.com" || ah === "ctb988.com" || ah === "ctb288.net"));
  };
  async function read(url, verifyOnly = false) {
    if (!sameSite(url) || url.username || url.password) return { ok: false, error: "unexpected_origin" };
    if (blocked(url)) return { ok: false, error: "session_expired" };
    if (seen.has(url.href) || seen.size >= 4) return { ok: false, error: "redirect_limit" };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ok: false, error: "timeout" };
    seen.add(url.href);
    const page = await readPage(url, remaining, origin + "/");
    if (page.redirect) {
      try { return await read(new URL(page.redirect, url), verifyOnly); } catch (_) { return { ok: false, error: "invalid_redirect" }; }
    }
    if (page.html === undefined) return page;
    const html = page.html;
    if (loginForm.test(html)) return { ok: false, error: "session_expired" };
    const result = parseFollowPnlHtml(html, account, verifyOnly);
    if (result.ok) return page.setCookies?.length ? { ...result, setCookies: page.setCookies } : result;
    if (result.error === "pnl_ambiguous") return result;
    // Only follow an actual redirect shell or a discovered header frame;
    // never execute scripts or request a betting endpoint.
    const shell = visibleText(html) === "";
    const redirect = shell && html.match(/(?:location\.(?:replace|href)|(?:window\.)?top\.location(?:\.href)?)\s*(?:\(|=)\s*["']([^"']+)["']/i);
    const frameTag = [...html.matchAll(/<(?:i?frame)\b[^>]*>/gi)].map(m => m[0]).find(tag =>
      /(?:name|id)\s*=\s*["'][^"']*(?:header|top)[^"']*["']/i.test(tag));
    const frame = frameTag?.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
    const link = redirect?.[1] || frame?.[1];
    if (link) {
      try { return await read(new URL(link.replace(/&amp;/g, "&"), url), verifyOnly); } catch (_) { return { ok: false, error: "invalid_redirect" }; }
    }
    return result;
  }
  const dynamicPnl = ["ctbwp.com", "www.ctbwp.com", "ctb988.com", "www.ctb988.com", "ctb288.net", "www.ctb288.net"].includes(start.hostname.toLowerCase());
  if (!dynamicPnl) return read(entry);

  async function readLiveAmount() {
    const url = new URL("/datastore", start);
    const page = await readPage(url, Math.min(budget, 10000), entry.href);
    if (page.redirect) {
      try {
        const target = new URL(page.redirect, url);
        if (target.origin === origin && blocked(target)) return { ok: false, error: "session_expired" };
      } catch (_) {}
      return { ok: false, error: "http_read_failed" };
    }
    if (page.html === undefined) return page;
    if (/top\.logout\(\)/i.test(page.html) || loginForm.test(page.html)) return { ok: false, error: "session_expired" };
    const parsed = parseDatastorePnl(page.html);
    if (!parsed.ok) return parsed;
    return { ok: true, pnl: parsed.pnl, ...(page.setCookies?.length ? { setCookies: page.setCookies } : {}) };
  }

  // 直接优先读轻量实时数据接口 /datastore，不再每次绕路拉整页 playerhk.jsp 双倍核对
  const amount = await readLiveAmount();
  if (amount.ok || amount.error === "session_expired") return amount;
  // 只有轻量接口没取到且距上次主页面回退满 60 秒时才回退读主页，防每 10 秒高频拉主页撞频控踢窗
  const fbKey = `${origin}\n${account}`;
  const nowMs = Date.now();
  const lastFb = lastMainPageFallbackAt.get(fbKey) || 0;
  if (nowMs - lastFb < MAIN_PAGE_FALLBACK_COOLDOWN_MS) {
    return amount;
  }
  lastMainPageFallbackAt.set(fbKey, nowMs);
  return read(entry);
}

module.exports = { parseFollowPnlHtml, parseDatastorePnl, fetchFollowAccountPnl };
