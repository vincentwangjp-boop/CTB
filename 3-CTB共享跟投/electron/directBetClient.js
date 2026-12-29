// @ts-check
/**
 * ctb988 纯底层 HTTP 协议直发跟单下注客户端模块
 *
 * 根据老细明确指示：“正常是走网站底层协议投注而唔咪调用浏览器”
 * 本模块直接复用已保存的跟单会话 Cookie，通过底层 HTTP GET/POST 协议
 * 直发投注指令到 www.ctbwp.com / www.ctb988.com，
 * 提交不启动 Chromium 浏览器；实际耗时取决于网络及平台响应。
 */

const http = require("node:http");
const https = require("node:https");
const http2 = require("node:http2");
const { URL } = require("node:url");
const { parseDirectReceipt } = require("./direct_receipt");
const { validUserAgent, DEFAULT_USER_AGENT } = require("./session_identity");
const { isChromeNetAvailable, chromeRequest } = require("./chrome_http");

// 网站支持 HTTP/2（ALPN h2），且 HTTP/1.1 每次响应都是 Connection: close。
// 因此每个来源保留一条 h2 常驻会话：后续请求不再重复 TCP+TLS 握手（约省 120~300ms/笔）。
const H2_IDLE_MS = 120 * 1000;
const h2Sessions = new Map();
const httpKeepAliveAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 16, maxFreeSockets: 8 });
const httpsKeepAliveAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 16, maxFreeSockets: 8 });

function h2SessionFor(origin) {
  const existing = h2Sessions.get(origin);
  if (existing && existing.session && !existing.session.closed && !existing.session.destroyed) {
    existing.lastUsed = Date.now();
    return existing;
  }
  try {
    const session = http2.connect(origin);
    const record = { session, lastUsed: Date.now(), timer: null, ready: null };
    record.ready = new Promise((resolve) => {
      let done = false;
      const settle = (value) => { if (!done) { done = true; resolve(value); } };
      session.once("connect", () => settle(true));
      session.once("error", () => settle(false));
      const guard = setTimeout(() => settle(false), 3000);
      if (typeof guard.unref === "function") guard.unref();
    });
    session.on("error", () => { if (h2Sessions.get(origin) === record) h2Sessions.delete(origin); });
    session.on("close", () => { if (h2Sessions.get(origin) === record) h2Sessions.delete(origin); });
    session.on("goaway", () => { try { session.close(); } catch (_) {} if (h2Sessions.get(origin) === record) h2Sessions.delete(origin); });
    record.timer = setInterval(() => {
      if (Date.now() - record.lastUsed > H2_IDLE_MS) {
        if (h2Sessions.get(origin) === record) h2Sessions.delete(origin);
        try { session.close(); } catch (_) {}
      }
    }, 30000);
    if (typeof record.timer.unref === "function") record.timer.unref();
    h2Sessions.set(origin, record);
    return record;
  } catch (_) {
    return null;
  }
}

function closeH2Sessions() {
  for (const [origin, record] of h2Sessions) {
    try { clearInterval(record.timer); } catch (_) {}
    try { record.session.close(); } catch (_) {}
    h2Sessions.delete(origin);
  }
}

const { requestEvidence, extractMessages } = require("./business_receipt");
const RaceIdentity = require('../renderer/modules/follow_rules');

/**
 * 纯底层 HTTP 协议极速提交跟单注单
 *
 * @param {object} params
 * @param {string} params.url 目标网站地址，如 https://www.ctbwp.com
 * @param {string|number} params.race 场次，如 1, 2, "4"
 * @param {string} params.play 玩法，如 W, P, WP, Q, QP, PQ
 * @param {Array<string|number>} params.horses 涉及马号，如 ["2", "10"] 或 ["3"]
 * @param {number} params.amount 下注金额（纯整数数字，>= 10）
 * @param {boolean} [params.reverse] 是否反向反打/吃单
 * @param {number} [params.discount] 下注折头（如吃Q填81，吃WP填78，赌单填100）
 * @param {string} [params.raceType] 赛事类型，默认 "3H" (跑马地)
 * @param {string} [params.raceDate] 赛事日期，如 "07-10-2026"
 * @param {string} cookieHeader 从 storageState 中提取的已认证 Cookie 标头
 * @param {number} [timeoutMs] 超时毫秒数，默认 8000ms
 * @returns {Promise<{ ok: boolean, status: string, receiptId?: string, receiptStatus?: string, detail?: string, error?: string, reason?: string, race?: string, play?: string, horses?: string[], amount?: number, reverse?: boolean }>}
 */
function submitOnce(params, cookieHeader, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let settled = false;
    let siteOutcomeReported = false;
    let businessRequest = null, businessBody = "", businessComplete = false, businessTruncated = false;
    const recordedPhases = new Set();
    const recordBusiness = (phase, result) => {
      if (businessRequest && typeof params.onBusinessReceipt === "function") {
        if (!recordedPhases.has(phase)) {
          recordedPhases.add(phase);
          try {
            const messages = extractMessages(businessBody);
            params.onBusinessReceipt({ ...businessRequest, ...messages, phase, receivedAt: Date.now(),
              outcome: ["submitted","failed","unknown"].includes(result.status) ? result.status : "unknown",
              truncated: businessTruncated || messages.truncated });
          } catch (_) { try { params.onBusinessReceiptFailure?.(); } catch (_) {} }
        }
      }
    };
    const finish = (result, siteOutcome = true) => {
      if (siteOutcome) recordBusiness(businessComplete ? "response" : "terminal", result);
      if (settled) {
        // Sending completes the task, but the later response remains diagnostic
        // evidence. Error/close/timeout can describe the same response only once.
        if (params?.deliveryOnly && siteOutcome && !siteOutcomeReported) {
          siteOutcomeReported = true;
          try { params.onSiteOutcome?.(result); } catch (_) {}
        }
        return;
      }
      settled = true;
      resolve(result);
    };

    try {
      if (!params || typeof params !== "object") {
        return finish({ ok: false, status: "failed", confirmedNotSubmitted: true, error: "参数无效", reason: "invalid_params" });
      }

      if (!cookieHeader || typeof cookieHeader !== "string" || !cookieHeader.trim()) {
        return finish({ ok: false, status: "failed", confirmedNotSubmitted: true, error: "未找到跟单会话 Cookie，请确保跟单账号已登录", reason: "missing_cookie" });
      }

      const rawPlay = String(params.play || "W").trim().toUpperCase();
      const inRunning = RaceIdentity.isInRunningPlay(rawPlay);
      // Never let the friendly-name fallback strip an unverified phase marker.
      if (rawPlay.includes("走地") && !inRunning) return finish({ ok: false, status: "failed", confirmedNotSubmitted: true, reason: "unsupported_play" });
      let cleanPlay = inRunning ? RaceIdentity.basePlay(rawPlay) : rawPlay;

      // 与 trans_history.py 官网友好词典完全对齐：兼容所有中英文写法
      if (/^(?:WP|W\/P|WIN\/PLC|WIN\/PLA|WIN\/PLACE|PLC\/WIN|独赢\/位置|獨贏\/位置|位置\/独赢|独赢位置|獨贏位置|W\+P|W,P)$/i.test(cleanPlay) || cleanPlay.includes("WP") || cleanPlay.includes("独赢位置") || cleanPlay.includes("獨贏位置") || (cleanPlay.includes("独赢") && cleanPlay.includes("位置")) || (cleanPlay.includes("獨贏") && cleanPlay.includes("位置"))) {
        cleanPlay = "WP";
      } else if (/^(?:QP|PQ|FQ|PFT|QUINELLA|QUINELLAPLACE|QUINELLA_PLACE|连赢位置|連贏位置|位置Q|位置連贏|副Q)$/i.test(cleanPlay) || cleanPlay.includes("位置连赢") || cleanPlay.includes("位置連贏") || cleanPlay.includes("位置Q") || cleanPlay.includes("QP") || cleanPlay.includes("PQ") || cleanPlay.includes("FQ")) {
        cleanPlay = "QP";
      } else if (/^(?:Q|ZQ|FC|FORECAST|连赢|連贏|正Q)$/i.test(cleanPlay) || cleanPlay.includes("连赢") || cleanPlay.includes("連贏") || cleanPlay.includes("FORECAST") || cleanPlay.includes("Q")) {
        cleanPlay = "Q";
      } else if (/^(?:W|WIN|WINONLY|独赢|獨贏)$/i.test(cleanPlay) || cleanPlay.includes("WIN") || cleanPlay.includes("独赢") || cleanPlay.includes("獨贏")) {
        cleanPlay = "W";
      } else if (/^(?:P|PLC|PLA|PLACE|SHOW|位置)$/i.test(cleanPlay) || cleanPlay.includes("PLC") || cleanPlay.includes("PLACE") || cleanPlay.includes("位置")) {
        cleanPlay = "P";
      }

      const isQuinella = cleanPlay === "Q" || cleanPlay === "QP";
      if (!["W", "P", "WP", "Q", "QP"].includes(cleanPlay)) return finish({ ok: false, status: "failed", confirmedNotSubmitted: true, reason: "unsupported_play" });

      // 提取纯数字马号
      const rawHorses = Array.isArray(params.horses) ? params.horses : [params.horses];
      const cleanedHorses = [];
      for (const h of rawHorses) {
        const digits = String(h).match(/\d+/g);
        if (digits) {
          cleanedHorses.push(...digits);
        } else if (String(h).trim()) {
          cleanedHorses.push(String(h).trim());
        }
      }

      if (!cleanedHorses.length) {
        return finish({ ok: false, status: "failed", confirmedNotSubmitted: true, error: "马号不能为空", reason: "empty_horses" });
      }

      const amount = Math.trunc(Number(params.amount) || 0);
      if (amount < 10) {
        return finish({ ok: false, status: "failed", confirmedNotSubmitted: true, error: `金额 ${amount} 低于最低下注限制 10 元`, reason: "below_min_unit" });
      }

      const raceStr = String(params.race || "1").replace(/^[Rr]/, "").trim();
      const reverse = Boolean(params.reverse);
      const isQ = isQuinella;
      let discount = 100;
      if (params.discount !== undefined && params.discount !== null && !isNaN(Number(params.discount)) && Number(params.discount) > 0) {
        discount = Number(params.discount);
      } else {
        discount = reverse ? (isQ ? 81 : 78) : 100;
      }

      // Saved limits must survive the transport unchanged. Invalid supplied values are unsent.
      const limits = params.limits;
      if (inRunning && limits === undefined) return finish({ ok: false, status: "failed", confirmedNotSubmitted: true, reason: "invalid_rule_parameters" });
      if (limits !== undefined && (!Array.isArray(limits) || limits.length !== (isQ ? 1 : 2)
        || limits.some((value) => value === null || value === undefined || String(value).trim() === ""
          || !Number.isFinite(Number(value)) || Number(value) < 0))) {
        return finish({ ok: false, status: "failed", confirmedNotSubmitted: true, reason: "invalid_rule_parameters" });
      }

      const raceType = RaceIdentity.sourceMarket(params);
      if (!raceType) return finish({ ok: false, status: 'failed', confirmedNotSubmitted: true, reason: 'invalid_race_type' });

      const getTodayRaceDate = () => {
        const d = new Date();
        const dd = String(d.getDate()).padStart(2, "0");
        const mm = String(d.getMonth() + 1).padStart(2, "0");
        const yyyy = d.getFullYear();
        return `${dd}-${mm}-${yyyy}`;
      };
      const rawRaceDate = String(params.raceDate || "").trim();
      const isoDateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rawRaceDate);
      const raceDate = isoDateMatch ? `${isoDateMatch[3]}-${isoDateMatch[2]}-${isoDateMatch[1]}` : (rawRaceDate || getTodayRaceDate());

      let baseUrl = params.url || "https://www.ctb288.net";
      if (!baseUrl.startsWith("http://") && !baseUrl.startsWith("https://")) {
        baseUrl = `https://${baseUrl}`;
      }
      const parsedUrl = new URL(baseUrl);
      const isHttps = parsedUrl.protocol === "https:";
      const client = isHttps ? https : http;

      // 依据网站底层 JavaScript（chkKB1, chkKB3, chkBET, chkEAT）构建确切协议请求路径
      let targetPath = "";
      let orderDetails;
      if (isQuinella) {
        // 连赢 / 位置连赢 (Q / QP) 协议：/forecast?task=betBox...
        // A pair must contain exactly two distinct numeric horses; never truncate extras.
        const sortedHorses = cleanedHorses.map(Number).sort((a, b) => a - b);
        const h1 = sortedHorses[0];
        const h2 = sortedHorses[1];
        if (sortedHorses.length !== 2 || sortedHorses.some(h => !Number.isSafeInteger(h) || h <= 0) || h1 === h2) {
          finish({
            ok: false,
            status: "failed",
            error: "连赢(Q/QP)须为2匹不同的马号",
            reason: "invalid_horses_count",
            confirmedNotSubmitted: true,
          });
          return;
        }

        // 经实测抓包核对：fctype=0 为连赢(Q)，fctype=1 为位置连赢(QP)
        const isQP = cleanPlay === "QP";
        const fctype = isQP ? "1" : "0";
        const fclmt = limits ? Number(limits[0]) : (isQP ? 400 : 700);
        const hssStr = `${h1}_${h2}`;
        const typeStr = reverse ? "EAT" : "BET";
        const query = [
          "task=betBox",
          "combo=0",
          `Tix=${amount}`,
          `Race=${raceStr}`,
          `Hs1=${h1}`,
          `Hs2=${h2}`,
          `Hss=${encodeURIComponent(hssStr)}`,
          `fctype=${fctype}`,
          "Q=Q",
          `type=${typeStr}`,
          "overflow=1",
          `amount=${discount}`,
          `fclmt=${fclmt}`,
          `race_type=${raceType}`,
          `race_date=${raceDate}`,
          "show=0",
          `rd=${Math.random().toFixed(16)}`,
        ].join("&");
        targetPath = `/forecast?${query}`;
      } else {
        // 独赢 / 位置 / 独赢位置 (W / P / WP) 协议：/brequest 或 /erequest (现代)，fallback /bets 或 /bookings
        const isWP = cleanPlay === "WP" || cleanPlay.includes("WP");
        const isW = !isWP && (cleanPlay === "W" || cleanPlay.includes("WIN"));
        const isP = !isWP && (cleanPlay === "P" || cleanPlay.includes("PLC") || cleanPlay.includes("PLACE"));

        const winAmt = (isW || isWP) ? amount : 0;
        const placeAmt = (isP || isWP) ? amount : 0;
        const horseStr = cleanedHorses[0];
        orderDetails = { race: raceStr, horse: horseStr, win: winAmt, place: placeAmt };

        // 关键修复：依据 Citibet 官方 player_v7_common.js chkBET / chkEAT 逻辑注入额度
        // 赌单: W_Lmt = 110, P_Lmt = 30 (未投注项限额设为0)
        // 吃单: W_Lmt = 240, P_Lmt = 60 (未投注项限额设为0)
        const defaultWinLmt = limits ? Number(limits[0]) : (reverse ? 240 : 110);
        const defaultPlaceLmt = limits ? Number(limits[1]) : (reverse ? 60 : 30);
        const lWin = (isW || isWP) ? defaultWinLmt : 0;
        const lPlace = (isP || isWP) ? defaultPlaceLmt : 0;

        const queryParts = [
          "t=frm",
          `race=${raceStr}`,
          `horse=${horseStr}`,
          `win=${winAmt}`,
          `place=${placeAmt}`,
          `amount=${discount}`,
          `l_win=${lWin}`,
          `l_place=${lPlace}`,
          `race_type=${raceType}`,
          `race_date=${raceDate}`,
        ];

        // Captured chkLiveBET/chkLiveEAT use the same fields with lu=1.
        if (inRunning) queryParts.push("lu=1");
        // 关键修复：严格按 Citibet 官方 normalBetTickets / normalEatTickets 逻辑注入勾选参数
        // The amount fields choose W/P legs. Keep the observed website default
        // ticket-matching option even for a zero W or P amount; do not force
        // a single-only counterparty filter merely because one leg is submitted.
        queryParts.push("wptck=1");

        queryParts.push("show=0", "post=1", `rd=${Math.random().toFixed(16)}`);
        const queryString = queryParts.join("&");

        const primaryEndpoint = reverse ? "/erequest" : "/brequest";
        targetPath = `${primaryEndpoint}?${queryString}`;
      }

      async function executeRequest(currentPath) {
        if (typeof params.canSubmit === "function" && !params.canSubmit()) {
          return finish({ ok: false, status: "failed", confirmedNotSubmitted: true,
            reason: "plan_not_running" });
        }
        const options = {
          protocol: parsedUrl.protocol,
          hostname: parsedUrl.hostname,
          port: parsedUrl.port || (isHttps ? 443 : 80),
          path: currentPath,
          method: "GET",
          headers: {
            "User-Agent": validUserAgent(params.userAgent) ? params.userAgent : DEFAULT_USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            "Referer": `${parsedUrl.origin}/${isQuinella ? "Q.jsp" : "playerhk.jsp"}?race_type=${raceType}&race_date=${raceDate}`,
            "Cookie": cookieHeader,
          },
          agent: isHttps ? httpsKeepAliveAgent : httpKeepAliveAgent,
          timeout: timeoutMs,
        };

        if (typeof params.onBusinessReceipt === "function") businessRequest = {
          ...requestEvidence(parsedUrl.origin, currentPath), startedAt: Date.now(), dispatchedAt: null, httpStatus: null };
      const requestHeaders = options.headers;

      const markDispatched = () => {
        if (businessRequest) businessRequest.dispatchedAt = Date.now();
        recordBusiness("dispatch", { status: "unknown" });
        if (params.deliveryOnly !== true) return;
        try {
          params.onDispatched?.();
          // Production waits for the current request's verified website reply.
          // The legacy delivery-only mode remains available for old adapters.
          if (params.requireSiteAcceptance !== true) finish({ ok: true, status: "submitted", confirmationKind: "unsettled_amount",
            submissionAccepted: true, matchedCents: 0, deliveryStatus: "sent", directProtocol: true }, false);
        } catch (_) { finish({ ok: false, status: "unknown", reason: "submission_storage_unavailable" }); }
      };

      const handleResponse = (res, statusCode) => {
        if (businessRequest) businessRequest.httpStatus = statusCode || null;
        if (typeof params.onSetCookies === "function" && res && res.headers && res.headers["set-cookie"]) {
          const sc = Array.isArray(res.headers["set-cookie"]) ? res.headers["set-cookie"] : [res.headers["set-cookie"]];
          if (sc.length > 0) {
            try { params.onSetCookies(sc); } catch (_) {}
          }
        }

        // A request already left this process. A 404/405 is not proof of non-submission.
        if (statusCode === 404 || statusCode === 405) {
          if (typeof res.resume === "function") res.resume();
          return finish({ ok: false, status: "unknown", reason: "http_status_unconfirmed", httpStatus: statusCode });
        }

        // 若重定向至登录页，说明 Cookie 已被服务端注销
        if (statusCode >= 300 && statusCode < 400 && res.headers && res.headers.location) {
          const loc = String(res.headers.location || "").toLowerCase();
          if (loc.includes("login") || loc.includes("validate_pin")) {
            if (typeof res.resume === "function") res.resume();
            return finish({
              ok: false,
              status: "unknown",
              error: "跟单账号会话已失效，请重新登录跟单账号",
              reason: "session_expired",
              httpStatus: statusCode,
            });
          }
        }

        const chunks = [];
        let bodyLength = 0;
        let responseComplete = false;
        res.on("data", (chunk) => {
          chunks.push(chunk);
          bodyLength += chunk.length;
          if (bodyLength > 30000) {
            finish({ ok: false, status: "unknown", reason: "response_too_large", httpStatus: statusCode });
            res.destroy();
          }
        });

        res.on("end", () => {
          responseComplete = true;
          businessComplete = true;
          const buffer = Buffer.concat(chunks);
          let body = "";
          const contentType = String((res.headers && res.headers["content-type"]) || "").toLowerCase();
          const isGbkHeader = /gbk|gb2312|gb18030/i.test(contentType);
          if (isGbkHeader) {
            try { body = new TextDecoder("gbk").decode(buffer); } catch (_) { body = buffer.toString("utf8"); }
          } else {
            const utf8 = buffer.toString("utf8");
            if (utf8.includes("\ufffd") || /charset=["']?(?:gbk|gb2312|gb18030)/i.test(utf8)
              || (!utf8.includes("证实") && !utf8.includes("證實") && !utf8.includes("成功") && !utf8.includes("交易")
                  && (buffer.includes(0xd6) && buffer.includes(0xa4) || buffer.includes(0xb4) && buffer.includes(0xcb)))) {
              try {
                const gbk = new TextDecoder("gbk").decode(buffer);
                body = (gbk.includes("证实") || gbk.includes("證實") || gbk.includes("彩票") || gbk.includes("成功") || gbk.includes("交易")) ? gbk : utf8;
              } catch (_) {
                body = utf8;
              }
            } else {
              body = utf8;
            }
          }
          if (businessRequest) { businessBody = body.slice(0,30000); businessTruncated = body.length > 30000; }
          parseServerOutcome(body);
        });
        res.on("close", () => {
          if (!responseComplete) finish({ ok: false, status: "unknown", reason: "response_incomplete", httpStatus: statusCode });
        });
        res.on("error", () => finish({ ok: false, status: "unknown", reason: "response_incomplete", httpStatus: statusCode }));

        function parseServerOutcome(html) {
          if (!html || !html.trim()) return finish({ ok: false, status: "unknown", reason: "empty_response", httpStatus: statusCode });
          const result = parseDirectReceipt(html, statusCode, reverse ? "bookings" : "bets",
            { deliveryOnly: params.deliveryOnly === true, orderDetails });
          finish({ ...result, race: raceStr, play: inRunning ? RaceIdentity.phasePlay(rawPlay, cleanPlay) : cleanPlay, horses: cleanedHorses, amount, reverse,
            venue: params.venue || "", directProtocol: true, httpStatus: statusCode });
        }
      };

      // 1) HTTP/2 通道：TLS 层支持，但网站 WAF 对 h2 的登录后页面/接口返回 403（已实测），
      //    因此生产默认**不使用**，只有测试显式传 http2:true 时才走这条路径。
      if (params.http2 === true && !settled) {
        const record = h2SessionFor(parsedUrl.origin);
        if (record) {
          const ready = await record.ready;
          if (ready && !settled && (typeof params.canSubmit !== "function" || params.canSubmit())) {
            try {
              const stream = record.session.request({
                ":method": "GET",
                ":path": currentPath,
                "user-agent": requestHeaders["User-Agent"],
                "accept": requestHeaders.Accept,
                "referer": requestHeaders.Referer,
                "cookie": requestHeaders.Cookie,
              });
              stream.setTimeout(timeoutMs, () => {
                finish({ ok: false, status: "unknown", error: "底层投注请求超时，结果待核对", reason: "timeout" });
                try { stream.close(); } catch (_) {}
              });
              stream.on("response", (resHeaders) => {
                stream.statusCode = Number(resHeaders[":status"] || 0);
                stream.headers = resHeaders;
                if (typeof stream.resume !== "function") stream.resume = () => {};
                handleResponse(stream, stream.statusCode);
              });
              stream.on("error", (err) => {
                finish({ ok: false, status: "unknown", error: `底层网络请求异常: ${err.message || "未知错误"}`, reason: "network_error" });
              });
              stream.on("aborted", () => finish({ ok: false, status: "unknown", reason: "response_incomplete" }));
              stream.end();
              markDispatched();
              return;
            } catch (_) { /* 落到下面的 HTTP/1.1 回退 */ }
          }
        }
      }

      // 1.5) Electron 真 Chrome 网络引擎通道（生产默认优先：统一真 Chrome TLS 指纹 + 自动 HTTP/2 + 自动解压）
      if (params.http2 !== true && isChromeNetAvailable() && !settled) {
        if (typeof params.canSubmit === "function" && !params.canSubmit()) {
          return finish({ ok: false, status: "failed", confirmedNotSubmitted: true, reason: "plan_stopped" });
        }
        const fullUrl = `${parsedUrl.origin}${currentPath}`;
        const cr = await chromeRequest({
          url: fullUrl,
          method: "GET",
          headers: requestHeaders,
          timeoutMs,
          maxBytes: 30000,
          onDispatched: markDispatched,
        });
        if (settled) return;
        if (cr.error === "timeout" || cr.reason === "timeout") {
          return finish({ ok: false, status: "unknown", error: "底层投注请求超时，结果待核对", reason: "timeout" });
        }
        if (!cr.ok && !cr.statusCode) {
          return finish({ ok: false, status: "unknown", error: `底层网络请求异常: ${cr.error || "未知错误"}`, reason: cr.reason || "network_error" });
        }
        const statusCode = cr.statusCode || 0;
        if (businessRequest) businessRequest.httpStatus = statusCode || null;
        if (typeof params.onSetCookies === "function" && Array.isArray(cr.setCookies) && cr.setCookies.length > 0) {
          try { params.onSetCookies(cr.setCookies); } catch (_) {}
        }
        if (statusCode === 404 || statusCode === 405) {
          return finish({ ok: false, status: "unknown", reason: "http_status_unconfirmed", httpStatus: statusCode });
        }
        if (statusCode >= 300 && statusCode < 400 && cr.location) {
          const loc = String(cr.location || "").toLowerCase();
          if (loc.includes("login") || loc.includes("validate_pin") || loc === "/" || loc === `${parsedUrl.origin.toLowerCase()}/`) {
            return finish({
              ok: false,
              status: "unknown",
              error: "跟单账号会话已失效，请重新登录跟单账号",
              reason: "session_expired",
              httpStatus: statusCode,
            });
          }
        }
        if (cr.truncated) {
          return finish({ ok: false, status: "unknown", reason: "response_too_large", httpStatus: statusCode });
        }
        if (!cr.ok) {
          return finish({ ok: false, status: "unknown", reason: cr.reason || "response_incomplete", httpStatus: statusCode });
        }
        businessComplete = true;
        const buffer = cr.body || Buffer.alloc(0);
        let body = "";
        const contentType = String((cr.headers && (cr.headers["content-type"] || cr.headers["Content-Type"])) || "").toLowerCase();
        const isGbkHeader = /gbk|gb2312|gb18030/i.test(contentType);
        if (isGbkHeader) {
          try { body = new TextDecoder("gbk").decode(buffer); } catch (_) { body = buffer.toString("utf8"); }
        } else {
          const utf8 = buffer.toString("utf8");
          if (utf8.includes("\ufffd") || /charset=["']?(?:gbk|gb2312|gb18030)/i.test(utf8)
            || (!utf8.includes("证实") && !utf8.includes("證實") && !utf8.includes("成功") && !utf8.includes("交易")
                && (buffer.includes(0xd6) && buffer.includes(0xa4) || buffer.includes(0xb4) && buffer.includes(0xcb)))) {
            try {
              const gbk = new TextDecoder("gbk").decode(buffer);
              body = (gbk.includes("证实") || gbk.includes("證實") || gbk.includes("彩票") || gbk.includes("成功") || gbk.includes("交易")) ? gbk : utf8;
            } catch (_) {
              body = utf8;
            }
          } else {
            body = utf8;
          }
        }
        if (businessRequest) { businessBody = body.slice(0, 30000); businessTruncated = body.length > 30000; }
        if (!body || !body.trim()) return finish({ ok: false, status: "unknown", reason: "empty_response", httpStatus: statusCode });
        const result = parseDirectReceipt(body, statusCode, reverse ? "bookings" : "bets",
          { deliveryOnly: params.deliveryOnly === true, orderDetails });
        return finish({ ...result, race: raceStr, play: inRunning ? RaceIdentity.phasePlay(rawPlay, cleanPlay) : cleanPlay, horses: cleanedHorses, amount, reverse,
          venue: params.venue || "", directProtocol: true, httpStatus: statusCode });
      }

      // 2) HTTP/1.1 回退（非 Electron 单元测试环境）
      const req = client.request(options, (res) => handleResponse(res, res.statusCode || 0));
      req.once("finish", markDispatched);
      req.on("error", (err) => {
        finish({
          ok: false,
          status: "unknown",
          error: `底层网络请求异常: ${err.message || "未知错误"}`,
          reason: "network_error",
        });
      });
      req.on("timeout", () => {
        finish({
          ok: false,
          status: "unknown",
          error: "底层投注请求超时，结果待核对",
          reason: "timeout",
        });
        req.destroy();
      });
      req.end();
    }

    executeRequest(targetPath);
  } catch (err) {
      finish({
        ok: false,
        status: "failed",
        error: `构建底层投注异常: ${err.message || err}`,
        reason: "build_error",
      });
    }
  });
}

// 网站提示“提交过快 / Submit too fast”属于限速，不是拒绝；退避重试（1.2s/2.4s/3.6s，最多 3 次）。
// 旧版把它当作确定性拒绝，导致同一账号连续发 W 后紧接的 P 被直接判死（历史“九笔 P”）。
const TOO_FAST_RETRY_DELAY_MS = 500;
const TOO_FAST_MAX_RETRIES = 3;

function isTooFastRejection(result) {
  return Boolean(result) && result.status === "failed"
    && (result.diagnosticReason === "submit_too_fast" || result.reason === "submit_too_fast");
}

async function directSubmitFollowBet(params, cookieHeader, timeoutMs = 8000) {
  let result = await submitOnce(params, cookieHeader, timeoutMs);
  const maxRetries = params?.retryOnTooFast === false ? 0 : TOO_FAST_MAX_RETRIES;
  const baseDelay = Number.isSafeInteger(params?.tooFastRetryDelayMs) && params.tooFastRetryDelayMs >= 0
    ? params.tooFastRetryDelayMs : TOO_FAST_RETRY_DELAY_MS;
  for (let attempt = 1; attempt <= maxRetries && isTooFastRejection(result); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, baseDelay * attempt));
    if (typeof params?.canSubmit === "function" && !params.canSubmit()) {
      return { ...result, reason: "plan_not_running", confirmedNotSubmitted: true };
    }
    result = await submitOnce(params, cookieHeader, timeoutMs);
  }
  return result;
}

module.exports = {
  directSubmitFollowBet,
};
