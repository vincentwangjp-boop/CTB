"use strict";

function matchesDetailedAcceptance(text, expected) {
  if (!expected || typeof expected !== "object") return false;
  // Only the observed presentation grammar is admitted. Do not strip arbitrary
  // HTML, execute callback code or accept a success substring in mixed text.
  const space = String.raw`(?:\s|&nbsp;)*`;
  const span = String.raw`<span style=(?:"color:#FF0000"|\\"color:#FF0000\\")><strong>([0-9]{1,16})</strong></span>`;
  const details = text.match(new RegExp(`^(?:#\\s*)?(?:你的(?:下注|吃票|吃单|彩票)交易已(?:所有)?被|(?:你的|此|您的)(?:彩票|吃票|吃单|下注交易)已被)(?:证实|證實)<br><br>`
    + `[场場]:${space}${span}${space}[马馬]:${space}${span}${space}`
    + `[头頭]:${space}${span}${space}[脚腳]:${space}${span}$`))
    || text.match(new RegExp(`^(?:#\\s*)?Your\\s+(?:BET|EAT)\\s+(?:order|request|ticket)\\s+has\\s+been\\s+(?:(?:fully|partially|all)\\s+)?(?:transacted|confirmed|accepted)[.。!！]?<br><br>`
    + `Rc:${space}${span}${space}Hs:${space}${span}${space}`
    + `Win:${space}${span}${space}Plc:${space}${span}$`, "i"));
  if (!details) return false;
  return ["race", "horse", "win", "place"].every((field, index) => {
    const value = expected[field];
    return /^(?:0|[1-9][0-9]*)$/.test(String(value)) && Number.isSafeInteger(Number(value))
      && Number(value) >= (index < 2 ? 1 : 0) && Number(value) === Number(details[index + 1]);
  }) && Number(expected.win) + Number(expected.place) > 0;
}

function parseDirectReceipt(html, statusCode, channel, options = {}) {
  const unknown = (reason, diagnosticReason) => ({ ok: false, status: "unknown", reason,
    ...(diagnosticReason ? { diagnosticReason } : {}) });
  if (statusCode !== 200) return unknown("http_status_unconfirmed");
  if (/login\.jsp|validate_pin|(?:top|parent|window)\.logout\s*\(|session\s*timeout|请重新登录|請重新登入|登录已过期|登入已過期/i.test(html)) {
    // 登录页说明这一注没有被网站接受：返回 failed + confirmedNotSubmitted:true，不锁死马号，允许重登后重试。
    return { ok: false, status: "failed", confirmedNotSubmitted: true, reason: "session_expired", error: "跟单账号会话已失效，请核对网站成交记录" };
  }
  if (/All the races were closed|此赛事已结束|此賽事已結束/i.test(html)) {
    return { ok: false, status: "failed", confirmedNotSubmitted: true, reason: "race_closed", error: "网站提示：赛事已结束" };
  }
  const literal = '(?:"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\')';
  const callback = new RegExp(`^\\s*(?:window\\.)?parent\\.reply\\(\\s*(${literal})\\s*,\\s*(${literal})\\s*\\)\\s*;?\\s*$`);
  const replies = [];
  const source = html.replace(/<!--[\s\S]*?-->/g, "");
  const scripts = source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi);
  const decode = (value) => value.slice(1, -1).replace(/\\(u[0-9a-f]{4}|x[0-9a-f]{2}|[\\'"nrt])/gi, (_match, escape) => {
    if (/^[ux]/i.test(escape)) return String.fromCharCode(parseInt(escape.slice(1), 16));
    return ({ n: "\n", r: "\r", t: "\t" })[escape] ?? escape;
  });
  for (const [, body] of scripts) {
    if (!body.includes("parent.reply")) continue;
    const match = body.match(callback);
    if (!match) return unknown("receipt_unconfirmed", "receipt_callback_structure");
    replies.push({ channel: decode(match[1]), text: decode(match[2]).trim() });
  }
  if (!replies.length) return unknown("receipt_unconfirmed",
    /<script\b[^>]*>(?:(?!<\/script\s*>)[\s\S])*parent\.reply(?:(?!<\/script\s*>)[\s\S])*$/i.test(source)
      ? "receipt_script_incomplete" : "receipt_callback_missing");
  if (replies.length !== 1) return unknown("receipt_unconfirmed", "receipt_multiple_callbacks");
  if (replies[0].channel !== channel) return unknown("receipt_unconfirmed", "receipt_channel_mismatch");
  const text = replies[0].text;
  const notice = text.replace(/^@/, "").trim();
  const plainText = text.replace(/<[^>]+>/g, "").trim();
  const cleanSiteMessage = plainText.replace(/^[@#]\s*/, "").replace(/\b(cookie|token|password|JSESSIONID|valid)\s*[:=]\s*\S+/gi, "$1=***").replace(/\s+/g, " ").trim().slice(0, 140);
  const isAtError = text.trim().startsWith("@");
  const isHashNotice = text.trim().startsWith("#");
  const hasSuccessWord = /成功|证实|證實|交易(?:编号|編號|号码|號碼)|\b(?:transacted|confirmed|accepted)\b/i.test(plainText);
  const hasNegatedSuccess = /(?:未|不|无法|無法|没|沒|失败|失敗|拒绝|拒絕|错误|錯誤).{0,6}(?:成功|证实|證實)|\b(?:not|un|never|failed?\s+to)\s*(?:be\s+)?(?:transacted|confirmed|accepted|success)\b/i.test(plainText);

  // 1. 优先识别成功回执：只要不是 @ 拒单弹窗、不含否定词，且带成功/证实/交易编号，宽松直接判成功
  if (!isAtError && hasSuccessWord && !hasNegatedSuccess) {
    const idMatch = plainText.match(/交易(?:编号|編號|号码|號碼)\s*[:：#]?\s*([A-Za-z0-9][A-Za-z0-9_-]{0,79})/)
      || plainText.match(/\b(?:transaction|ticket|ref(?:erence)?|order)\s*(?:id|no\.?|number|#)\s*[:：#]?\s*([A-Za-z0-9][A-Za-z0-9_-]{0,79})/i);
    if (idMatch && !/^0+$/.test(idMatch[1])) {
      return { ok: true, status: "submitted", receiptId: idMatch[1], receiptStatus: "accepted" };
    }
    if (options?.deliveryOnly === true || isHashNotice || matchesDetailedAcceptance(text, options?.orderDetails)) {
      return { ok: true, status: "submitted", receiptStatus: "accepted", acceptanceKind: "site_notice" };
    }
  }

  // 2. 宽松识别拒单原因：开跑/封盘/停止下注/等待赛果统一归入开跑或封盘停本场，不再逐字死抠
  if (isAtError || !hasSuccessWord) {
    let reason, diagnosticReason;
    if (/开跑|開跑|开赛|開賽|\brace\b[^.!\n]{0,24}\bstarted\b|\bin[-\s]?running\b/i.test(notice)) {
      reason = "race_started";
    } else if (/封盘|封盤|结束|結束|关闭|關閉|停止|截止|无法下注|無法下注|不能下注|禁止下注|暂停下注|暫停下注|赛果|賽果|All the races were closed|\b(?:race|betting)\b[^.!\n]{0,24}\bclosed\b|Unable to accept bets|waiting for Results|is not available for betting/i.test(notice)) {
      reason = "race_closed";
    } else if (/余额.*(?:不足|不够)|餘額.*(?:不足|不夠)|\binsufficient\s+(?:balance|credit|funds?)\b/i.test(notice)) {
      reason = "insufficient_balance";
    } else if (/(?:帐号|帳號|账号|帳戶|账户|帐户|賬戶|户口|戶口).*(?:限制|受限|冻结|凍結)|\baccount\s+(?:is\s+|has\s+been\s+)?(?:restricted|suspended|locked)\b/i.test(notice)) {
      reason = "account_restricted";
    } else if (/submit\s*too\s*fast|提交过快|提交太快|下注过快|下注太快|操作过快|操作太快/i.test(notice)) {
      reason = "site_rejected";
      diagnosticReason = "submit_too_fast";
    }
    if (reason) {
      return {
        ok: false, status: "failed", confirmedNotSubmitted: true, reason,
        ...(diagnosticReason ? { diagnosticReason } : {}),
        ...(cleanSiteMessage ? { siteMessage: cleanSiteMessage } : {}),
        error: ({
          race_started: "赛事已开跑投注失败",
          race_closed: "赛事已开跑投注失败",
          insufficient_balance: "网站提示：余额不足",
          account_restricted: "网站提示：帐号受限制，请联系上线",
          site_rejected: "网站提示：发单过快 (Submit too fast)",
        })[reason],
      };
    }
  }

  // 3. 凡是 @ 开头的网站拒单提示，哪怕网站以后换了没见过的新词，也一律按明确拒单（未成交）处理，绝不卡在收单不明
  if (isAtError && !hasSuccessWord) {
    const diagnosticReason = /限额|限額|限定.*数额|限定.*數額|exceed.*limit|over.*limit|\blimit\b/i.test(notice) ? "limit_exceeded"
      : /(?:额度|額度).*不足|insufficient.*(?:quota|limit)/i.test(notice) ? "quota_insufficient"
      : /割马|割馬|无此号|無此號|退赛|退賽|invalid\s*horse|horse\s+unavailable|scratched/i.test(notice) ? "invalid_horse"
      : /无此组合|無此組合|invalid\s*comb/i.test(notice) ? "invalid_combination"
      : /无效|無效|invalid/i.test(notice) ? "invalid_parameters" : "site_rejected";
    let limitRemaining = null;
    if (diagnosticReason === "limit_exceeded") {
      // 优先精确匹配紧跟“只剩/剩余/尚余/还余/remaining/left”之后的数字（兼容 <strong> 包裹、千分位逗号、小数点），
      // 不再盲抓全文第一个 <strong>数字</strong>，避免误把马号、场次或总限额当成剩余额度。
      const found = text.match(/(?:只剩|剩餘|剩余|尚余|尚餘|还余|還餘|remaining|left)(?:[^0-9<]|<[^>]+>){0,24}\$?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,9})(?:\.[0-9]+)?/i);
      if (found) {
        const parsed = Number(found[1].replace(/,/g, ""));
        if (Number.isFinite(parsed) && parsed > 0) limitRemaining = parsed;
      }
    }
    return {
      ok: false, status: "failed", confirmedNotSubmitted: true, reason: "site_rejected", diagnosticReason,
      ...(limitRemaining ? { limitRemaining } : {}),
      ...(cleanSiteMessage ? { siteMessage: cleanSiteMessage } : {}),
      error: `网站拒绝投注: ${cleanSiteMessage || notice}`,
    };
  }

  const rawSnippet = cleanSiteMessage.slice(0, 120);
  return { ...unknown("receipt_unconfirmed", isAtError ? "receipt_error_unrecognized"
    : isHashNotice ? "receipt_notice_unrecognized" : "receipt_text_unrecognized"), rawSnippet, ...(cleanSiteMessage ? { siteMessage: cleanSiteMessage } : {}) };
}

module.exports = { parseDirectReceipt };
