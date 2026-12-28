"use strict";
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.FollowRules = factory();
})(globalThis, function () {
function isInRunningPlay(value) { return /^(?:W|P|WP)走地$/.test(String(value || '').toUpperCase()); }
function basePlay(value) {
  const play = String(value || '').toUpperCase();
  return isInRunningPlay(play) ? play.slice(0, -2) : play === 'PQ' ? 'QP' : play;
}
function phasePlay(value, leg) { return leg + (isInRunningPlay(value) ? '走地' : ''); }
// Round decimal inputs at the ten-unit boundary without binary-product drift.
// Values below the boundary stay below it; no epsilon changes the amount.
function roundProductToTen(left, right) {
  if (!Number.isFinite(left) || left < 0 || !Number.isFinite(right) || right < 0) return NaN;
  const factors = [left, right].map(value => {
    const [mantissa, exponent = "0"] = String(value).toLowerCase().split("e");
    const [whole, fraction = ""] = mantissa.split(".");
    return { coefficient: BigInt(whole + fraction), scale: fraction.length - Number(exponent) };
  });
  let numerator = factors[0].coefficient * factors[1].coefficient;
  const scale = factors[0].scale + factors[1].scale;
  let denominator = 10n;
  if (scale >= 0) denominator *= 10n ** BigInt(scale);
  else numerator *= 10n ** BigInt(-scale);
  return Number(((numerator * 2n + denominator) / (denominator * 2n)) * 10n);
}
// The numeric market code comes from the website, not the track's country.
// 3H is domestic HK, 3S is the existing Singapore pool; other numeric H codes
// identify HK overseas pools (for example the captured Kyoto page uses 173H).
function marketType(value) {
  const text = String(value || '').trim().toUpperCase();
  return text === '3S' || /^[1-9]\d{0,5}H$/.test(text) ? text : '';
}
function isOverseasMarket(value) { const type = marketType(value); return !!type && type !== '3H' && type !== '3S'; }
function sourceMarket(row) {
  if (row.raceType) return marketType(row.raceType);
  const text = `${row.venue || ''} ${row.location || ''} ${row.event || ''}`;
  // A labelled overseas record without its website code cannot become 3H.
  if (/海外/.test(text)) return '';
  return row.oddsRegion === 'SG' || /新加坡|克兰芝|克蘭芝|Kranji|香港\s*[（(]新[）)]|\bSG\b/i.test(text) ? '3S' : '3H';
}
function marketScope(value) {
  const type = marketType(value);
  return type === '3H' ? 'HK' : type === '3S' ? 'SG' : type;
}
function venueKey(value, raceType) {
  const text = String(value || '').normalize('NFKC').trim();
  if (/跑马地|跑馬地|快活谷|Happy Valley|\bHV\b/i.test(text)) return 'HV';
  if (/沙田|Sha Tin|\bST\b/i.test(text)) return 'ST';
  if (/克兰芝|克蘭芝|Kranji/i.test(text)) return 'KR';
  if (!isOverseasMarket(raceType)) return '';
  const track = text.split(/\s*[/／]\s*/).pop().trim();
  if (!track || /^(?:unknown|undefined|null|海外|香港|HK|SG|不详|未知)$/i.test(track)
    || !/^[\p{L}][\p{L}\p{M} .'-]{0,79}$/u.test(track)) return '';
  return track.toLowerCase().replace(/\s+/g, ' ');
}
function evaluate(cfg, { event, venue, raceType, play, tickets, sourcePair, zeroConfirmed = false, submittedAmount = 0 }) {
  const tVal = Number(tickets || 0);

  // A visible, complete zero may close this plan's submitted position only.
  // Missing rows and failed scans must never manufacture a zero target.
  if (tVal === 0 && zeroConfirmed === true && Number.isFinite(submittedAmount) && submittedAmount !== 0) {
    for (const sign of [1, -1]) {
      // Other W/P exposure must not prevent closing this observed zero leg.
      const quote = evaluate(cfg, { event, venue, raceType, play, tickets: sign, sourcePair: { win: 0, place: 0 } });
      if (quote.enabled && (quote.isEat ? -1 : 1) === Math.sign(submittedAmount)) {
        return { ...quote, shouldBet: 0, zeroTarget: true };
      }
    }
  }
  if (!Number.isFinite(tVal) || tVal === 0) {
    return { enabled: false, direction: "正向", shouldBet: 0, reason: "票数为0" };
  }

  // 2. 赛事范围 (scopes) 门禁拦截
  if (raceType && !marketType(raceType)) return { enabled: false, shouldBet: 0, direction: '不跟投', reason: '赛事编号未识别' };
  const isSg = sourceMarket({ raceType, venue, event }) === '3S';
  const isOverseas = isOverseasMarket(raceType) || (!isSg && /海外/.test(`${venue || ''} ${event || ''}`));
  const scopes = cfg.scopes || { hk: true, hkOverseas: true, minorSg: true };

  if (isSg) {
    if (scopes.minorSg === false) {
      return { enabled: false, direction: "不跟投", shouldBet: 0, reason: "次要赛事(新加坡)未勾选" };
    }
  } else if (isOverseas) {
    if (scopes.hkOverseas === false) {
      return { enabled: false, direction: "不跟投", shouldBet: 0, reason: "主要赛事(海外)未勾选" };
    }
  } else {
    if (scopes.hk === false) {
      return { enabled: false, direction: "不跟投", shouldBet: 0, reason: "主要赛事(香港)未勾选" };
    }
  }

  // 3. 面板类型 (主要赛事 major / 次要赛事 minor)
  const panelType = isSg ? "minor" : "major";

  // 4. 玩法分组判定 (wp / zq / fq / wp-inrunning)
  const playUpper = String(play || "").toUpperCase();
  if (!["W", "P", "WP", "Q", "QP", "PQ"].includes(playUpper) && !isInRunningPlay(playUpper)) return { enabled: false, shouldBet: 0, direction: "未支持", reason: "玩法协议尚未核实" };
  let group = "wp";
  if (playUpper.includes("走地")) {
    group = "wp-inrunning";
  } else if (playUpper === "Q" || (playUpper.includes("连赢") && !playUpper.includes("位置"))) {
    group = "zq";
  } else if (playUpper === "PQ" || playUpper === "QP" || playUpper.includes("位置连赢")) {
    group = "fq";
  } else {
    group = "wp";
  }

  // 5. 赌吃侧精准定位：母账号 tickets > 0 为 bet 赌单；tickets < 0 为 eat 吃单
  const sourceSide = tVal < 0 ? "eat" : "bet";
  const key = `${group}_${sourceSide}`;

  // 6. 精确定位独立玩法卡片
  const cardRule = cfg.rules && cfg.rules[panelType] ? cfg.rules[panelType][key] : null;

  // 7. 检查卡片是否勾选启用
  if (!cardRule || cardRule.enabled !== true) {
    return { enabled: false, direction: "未启用", shouldBet: 0, reason: `玩法卡片[${key}]未启用` };
  }

  // 8. 针对独赢/位置 (WP) 玩法的专属过滤 (忽略与斋单)
  const isW = !playUpper.includes("WP") && (playUpper === "W" || playUpper.includes("独赢"));
  const isP = !playUpper.includes("WP") && (playUpper === "P" || playUpper.includes("位置"));
  const isWP = playUpper === "WP" || playUpper.includes("WP") || (playUpper.includes("独赢") && playUpper.includes("位置"));

  let allowW = true;
  let allowP = true;
  if (group === "wp") {
    if (cardRule.ignoreW) allowW = false;
    if (cardRule.ignoreP) allowP = false;
    if (cardRule.zhaiW) {
      // 只打斋W：拆开只跟独赢(W)，位置(P)一律忽略；WP 复合单也只跟 W 部分
      allowP = false;
    }
    if (cardRule.zhaiP) {
      // 只打斋P：拆开只跟位置(P)，独赢(W)一律忽略；WP 复合单也只跟 P 部分
      allowW = false;
    }

    if (isW && !allowW) {
      return { enabled: false, allowW, allowP, direction: "已忽略", shouldBet: 0, reason: cardRule.zhaiP ? "卡片设置只打斋P" : "卡片设置忽略独赢(W)" };
    }
    if (isP && !allowP) {
      return { enabled: false, allowW, allowP, direction: "已忽略", shouldBet: 0, reason: cardRule.zhaiW ? "卡片设置只打斋W" : "卡片设置忽略位置(P)" };
    }
    if (isWP && !allowW && !allowP) {
      return { enabled: false, allowW, allowP, direction: "已忽略", shouldBet: 0, reason: "卡片设置独赢和位置均被忽略" };
    }
  }

  // 9. 方向判定 (反向 / 正向)
  const isReverse = Boolean(cardRule.reverse);
  const baseDir = isReverse ? "反向" : "正向";
  const isReversePlan = (baseDir === "反向" || baseDir === "反打");
  const targetSign = tickets < 0 ? -1 : (tickets > 0 ? 1 : 0);
  // 反向核心定义：跟目标对着干！目标赌(+1)反向变吃单(-1)；目标吃(-1)反向变赌单(+1)；正向则同向
  const sign = isReversePlan ? -targetSign : targetSign;
  const directionText = isReverse ? "反向" : "正向";

  // 10. 计算应投金额基准值 (最少10为单位，四舍五入到10的倍数)
  let baseAmount = 0;
  // (A) 固定金额优先模式
  const fixedAmt = cardRule.fixedAmount !== null && cardRule.fixedAmount !== undefined ? Number(cardRule.fixedAmount) : 0;
  if (fixedAmt > 0) {
    if (!Number.isSafeInteger(fixedAmt) || fixedAmt % 10 !== 0) return { enabled: false, direction: "未启用", shouldBet: 0, reason: "固定金额须为10的倍数" };
    baseAmount = fixedAmt;
  } else {
    // A zero/empty card multiplier never falls back to an unrelated plan value.
    const mult = Number(cardRule.multiplier);
    if (!Number.isFinite(mult) || mult <= 0) return { enabled: false, direction: "未启用", shouldBet: 0, reason: "未设置有效倍率或固定金额" };

    baseAmount = roundProductToTen(Math.abs(tVal), mult);
  }

  // 11. 最高金额只截断倍率模式；固定金额独立，0为不限制。
  let isCapped = false;
  const maxCap = cardRule.maxAmount !== null && cardRule.maxAmount !== undefined ? Number(cardRule.maxAmount) : 0;
  if (!Number.isFinite(maxCap) || maxCap < 0) return { enabled: false, shouldBet: 0, direction: "未启用", reason: "最大金额无效" };
  if (fixedAmt <= 0 && maxCap > 0 && baseAmount > maxCap) {
    baseAmount = Math.floor(maxCap / 10) * 10;
    isCapped = true;
  }


  const followAmt = sign * baseAmount;
  const shouldBet = followAmt;

  const isQGroup = group === "zq" || group === "fq";
  const defaultDiscount = sign < 0 ? (isQGroup ? 81 : 78) : 100;
  const parsedCardDiscount = cardRule && cardRule.discount !== null && cardRule.discount !== undefined && !isNaN(Number(cardRule.discount)) && Number(cardRule.discount) > 0 ? Number(cardRule.discount) : null;
  let discount = parsedCardDiscount !== null ? parsedCardDiscount : defaultDiscount;

  return {
    enabled: baseAmount >= 0 && Number.isSafeInteger(baseAmount),
    allowW, allowP,
    direction: directionText,
    followSide: sign < 0 ? "eat" : "bet",
    isEat: sign < 0,
    isBet: sign > 0,
    shouldBet,
    discount,
    isFixedAmount: fixedAmt > 0,
    fixedAmount: fixedAmt,
    cardRule,
    panelType,
    group,
    sourceSide,
    key: `${group}_${sourceSide}`,
    isCapped,
    maxAmount: maxCap,
  };
}

function parameters(cfg, quote, actualEat) {
  const card = cfg.rules?.[quote.panelType]?.[`${quote.group}_${actualEat ? "eat" : "bet"}`];
  const count = ["wp", "wp-inrunning"].includes(quote.group) ? 2 : 1;
  if (!card || !Array.isArray(card.limits) || card.limits.length !== count) throw new Error("invalid_rule_parameters");
  const limits = card.limits.map((value) => {
    if (value === null || value === undefined || String(value).trim() === "") throw new Error("invalid_rule_parameters");
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) throw new Error("invalid_rule_parameters");
    return number;
  });
  // Saved discounts describe the card's effective direction after reversal.
  // A hedge needs the actual side's price, not that side's reversed price.
  let value = quote.cardRule?.discount ?? quote.discount;
  if (actualEat !== quote.isEat) {
    const opposite = cfg.rules?.[quote.panelType]?.[`${quote.group}_${actualEat ? "bet" : "eat"}`];
    value = !card.reverse ? card.discount : opposite?.reverse ? opposite.discount
      : actualEat ? (["wp", "wp-inrunning"].includes(quote.group) ? 78 : 81) : 100;
  }
  const discount = Number(value);
  if (!Number.isFinite(discount) || discount <= 0) throw new Error("invalid_rule_parameters");
  const singleMaxBet = Number(quote.cardRule?.singleMaxBet ?? cfg.singleMaxBet ?? 50000);
  if (!Number.isSafeInteger(singleMaxBet) || singleMaxBet < 10 || singleMaxBet % 10 !== 0) throw new Error("invalid_rule_parameters");
  return { discount, limits, singleMaxBet };
}
// Agent limits cap the total per horse/combination; per-request splitting is separate.
// 3S is the Singapore odds pool, including Hong Kong races at Sha Tin/Happy Valley.
function applyAccountLimit(quote, snapshot, { origin, account, raceType, venue }, now = Date.now()) {
  if (!quote.enabled) return quote;
  if (!snapshot || snapshot.source !== "own-account-limits" || snapshot.readComplete !== true
    || snapshot.origin !== origin || snapshot.account !== account || !Number.isSafeInteger(snapshot.observedAt)
    || now < snapshot.observedAt || now - snapshot.observedAt > 60000
    || !marketType(raceType) || !(isOverseasMarket(raceType) ? venueKey(venue, raceType) : /^(沙田|跑马地|跑馬地)$/.test(venue))) {
    throw new Error("account_limits_unavailable");
  }
  const panel = raceType === "3S" ? "minor" : "major";
  // In-running limits must be read explicitly; never borrow normal W/P caps.
  const group = ["wp", "wp-inrunning"].includes(quote.group) ? quote.group : ["zq", "fq"].includes(quote.group) ? "q" : "";
  const cap = snapshot.limits?.[panel]?.[group]?.[quote.isEat ? "EAT" : "BET"];
  if (typeof cap !== "number" || !Number.isFinite(cap) || cap < 0 || !Number.isSafeInteger(Math.round(cap * 100))) {
    throw new Error("account_limits_unavailable");
  }
  const allowed = Math.floor(cap / 10) * 10;
  const amount = Math.min(Math.abs(quote.shouldBet), allowed);
  return { ...quote, shouldBet: (quote.isEat ? -1 : 1) * amount,
    accountMaxAmount: cap, isAccountCapped: amount < Math.abs(quote.shouldBet) };
}
return { evaluate, parameters, applyAccountLimit, marketType, isOverseasMarket, sourceMarket, marketScope, venueKey, isInRunningPlay, basePlay, phasePlay, roundProductToTen };
});

