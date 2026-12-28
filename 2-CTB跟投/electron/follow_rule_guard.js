"use strict";

const FollowRules = require("../renderer/modules/follow_rules");
const { dateKey, venueKey, sourceScope, combination } = require("./follow_scan_guard");

function playKey(value) { return String(value || "").toUpperCase().replace("PQ", "QP"); }
function money(row, fields) {
  for (const field of fields) {
    if (row[field] === null || row[field] === undefined || row[field] === "") continue;
    const value = Number(row[field]);
    if (!Number.isFinite(value) || value < 0 && row.direction !== "eat") throw new Error("invalid_source_amount");
    return Math.abs(value);
  }
  throw new Error("invalid_source_amount");
}

// Reads authenticated main-process evidence and this plan's durable ledger only.
class FollowRuleGuard {
  constructor({ loadConfig, loadScan, loadOrders, loadAccountLimits }) {
    this.loadConfig = loadConfig;
    this.loadScan = loadScan;
    this.loadOrders = loadOrders;
    this.loadAccountLimits = loadAccountLimits;
  }

  check(order) {
    try { return this._check(order); }
    catch (_) { return { ok: false, reason: "rule_data_unavailable" }; }
  }

  _check(order) {
    const cfg = this.loadConfig(order.planName);
    const evidence = this.loadScan(order.planName);
    if (!cfg || !evidence || evidence.scanToken !== order.scanToken) return { ok: false, reason: "scan_unavailable" };
    const play = playKey(order.play);
    const base = FollowRules.basePlay(play), wp = FollowRules.phasePlay(play, "WP");
    if (!["W", "P", "Q", "QP"].includes(base)) return { ok: false, reason: "unsupported_play" };
    const horses = order.horses.map(Number).sort((a, b) => a - b).join("-");
    const race = Number(order.race), date = dateKey(order.raceDate), venue = venueKey(order.venue, order.raceType);
    const isPair = play.includes("Q"), inRunning = FollowRules.isInRunningPlay(play);
    const rows = evidence.snapshot.detailRows.filter((row) => row.section === "unsettled"
      && Number(String(row.race).replace(/^R/i, "")) === race
      && combination(row) === horses && dateKey(row.date || row.raceDate) === date
      && sourceScope(row) === order.raceType && venueKey(row.venue || row.location || "", order.raceType) === venue);
    let win = 0, place = 0, tickets = 0, hasTargetLeg = false;
    for (const row of rows) {
      const rowPlay = playKey(row.play);
      if (FollowRules.isInRunningPlay(rowPlay) !== inRunning) continue;
      const rowBase = FollowRules.basePlay(rowPlay);
      if (isPair ? rowPlay !== play : !["W", "P", "WP"].includes(rowBase)) continue;
      if (!["bet", "eat"].includes(row.direction)) return { ok: false, reason: "invalid_source_direction" };
      if (rowPlay === play || rowPlay === wp && !isPair) hasTargetLeg = true;
      const sign = row.direction === "eat" ? -1 : 1;
      if (isPair) tickets += sign * money(row, ["ticketAmount", "stake"]);
      else {
        if (rowBase !== "P") win += sign * money(row, ["winAmount", "stake", "ticketAmount"]);
        if (rowBase !== "W") place += sign * money(row, ["placeAmount", "stake", "ticketAmount"]);
      }
    }
    win = Math.round(win * 100) / 100;
    place = Math.round(place * 100) / 100;
    tickets = isPair ? Math.round(tickets * 100) / 100 : (base === "W" ? win : place);
    const sourcePlay = !isPair && win !== 0 && win === place ? wp : play;
    let quote = FollowRules.evaluate(cfg, { tickets, sourcePair: { win, place }, play: sourcePlay, venue: order.venue,
      raceType: order.raceType, event: order.raceType === "3S" ? "新加坡" : "香港" });
    if (tickets === 0 ? !hasTargetLeg : !quote.enabled || play === "W" && quote.allowW === false || play === "P" && quote.allowP === false) {
      return { ok: false, reason: "rule_disabled" };
    }
    const isoDate = date.split("-").reverse().join("-");
    const origin = new URL(order.url).origin;
    const scope = FollowRules.marketScope(order.raceType);
    let actual = 0, count = 0;
    const seen = new Set();
    for (const record of this.loadOrders(isoDate)) {
      if ((cfg.planId ? record.plan_identity !== cfg.planId : record.plan_id !== order.planName) || record.follow_account !== order.username
        || record.target_member !== order.targetMember || record.origin !== origin
        || dateKey(record.date) !== date || Number(record.race) !== race
        || venueKey(record.venue, order.raceType) !== venue || record.event_scope !== scope
        || combination(record) !== horses) continue;
      const recordPlay = playKey(record.play);
      if (recordPlay !== play && !(recordPlay === wp && ["W", "P"].includes(base))) continue;
      if (!["bet", "eat"].includes(record.direction) || !Number.isFinite(Number(record.amount)) || Number(record.amount) < 0) {
        return { ok: false, reason: "rule_data_unavailable" };
      }
      let ledgerKey;
      if (record.confirmation_kind === "unsettled_amount") {
        if (!record.operation_key || record.receipt_id || !["partial", "complete"].includes(record.confirmation_status)) {
          return { ok: false, reason: "rule_data_unavailable" };
        }
        ledgerKey = JSON.stringify(["unsettled_amount", record.plan_id, record.operation_key]);
      } else {
        if (record.confirmation_kind || !record.receipt_id) return { ok: false, reason: "rule_data_unavailable" };
        ledgerKey = JSON.stringify(["receipt", record.receipt_id]);
      }
      if (seen.has(ledgerKey)) continue;
      seen.add(ledgerKey);
      count++;
      // A verified accepted remainder is consumed allowance, not an actual fill.
      // Missing acceptance evidence keeps the previous actual-only behaviour.
      let consumed = Number(record.amount);
      if (record.submitted_amount !== undefined) {
        if (record.submission_status !== "submitted" || !Number.isFinite(Number(record.submitted_amount))
          || !/^\d+(?:\.\d{1,2})?$/.test(String(record.submitted_amount))
          || Number(record.submitted_amount) <= 0 || Number(record.submitted_amount) < consumed) {
          return { ok: false, reason: "rule_data_unavailable" };
        }
        consumed = Number(record.submitted_amount);
      }
      actual += (record.direction === "eat" ? -1 : 1) * consumed;
    }
    actual = Math.round(actual * 100) / 100;
    const source = { tickets, sourcePair: { win, place }, play: sourcePlay, venue: order.venue, raceType: order.raceType,
      event: order.raceType === "3S" ? "新加坡" : "香港", zeroConfirmed: hasTargetLeg, submittedAmount: actual };
    if (tickets === 0) quote = FollowRules.evaluate(cfg, source);
    if (!quote.enabled || (play === "W" && quote.allowW === false) || (play === "P" && quote.allowP === false)) {
      return { ok: false, reason: "rule_disabled" };
    }
    if (this.loadAccountLimits) {
      const limitsSnapshot = this.loadAccountLimits(order);
      if (limitsSnapshot) {
        try { quote = FollowRules.applyAccountLimit(quote, limitsSnapshot, {
          origin, account: order.username, raceType: order.raceType, venue: order.venue }); }
        catch (_) {}
      }
    }
    if (quote.isFixedAmount && count && actual === quote.shouldBet) return { ok: false, reason: "fixed_order_already_followed" };
    if (quote.accountMaxAmount !== undefined && (quote.accountMaxAmount < 10
      || Math.sign(actual) === (quote.isEat ? -1 : 1) && Math.abs(actual) >= Math.floor(quote.accountMaxAmount / 10) * 10)) {
      return { ok: false, reason: "account_limit_reached" };
    }
    const diff = Math.round((quote.shouldBet - actual) * 100) / 100;
    if (Math.abs(diff) < 10) return { ok: false, reason: "order_amount_mismatch" };
    // 网站额度是「同一只马 + 同一方向」合计（赌/吃分开，但 W/P 同方向合计）：
    // 先用同马同方向已用额度扣减，剩几多就只落几多，唔送注定被拒的大单。
    let sameSideRemaining = null;
    if (quote.accountMaxAmount !== undefined && !isPair) {
      const side = quote.isEat ? "eat" : "bet";
      let usedSide = 0;
      for (const record of this.loadOrders(isoDate)) {
        if ((cfg.planId ? record.plan_identity !== cfg.planId : record.plan_id !== order.planName) || record.follow_account !== order.username
          || record.target_member !== order.targetMember || record.origin !== origin
          || dateKey(record.date) !== date || Number(record.race) !== race
          || venueKey(record.venue, order.raceType) !== venue || record.event_scope !== scope
          || combination(record) !== horses) continue;
        if (String(record.direction || "") !== side) continue;
        if (!["W", "P", "WP"].includes(playKey(record.play))) continue;
        const submitted = record.submitted_amount !== undefined && record.submission_status === "submitted"
          ? Number(record.submitted_amount) : Number(record.amount);
        if (Number.isFinite(submitted) && submitted > 0) usedSide += submitted;
      }
      const cap = Math.floor(Number(quote.accountMaxAmount) / 10) * 10;
      sameSideRemaining = Math.max(0, cap - Math.round(usedSide));
      if (sameSideRemaining < 10) return { ok: false, reason: "account_limit_reached" };
    }
    const eat = diff < 0;
    let parameters;
    try { parameters = FollowRules.parameters(cfg, quote, eat); }
    catch (_) { return { ok: false, reason: "invalid_rule_parameters" }; }
    if (Boolean(order.reverse) !== eat) return { ok: false, reason: "order_direction_mismatch" };
    // 只有「本来合法（≤ 应跟差额）但超出同马同方向剩额」才自动减到剩额；
    // 金额本身同差额唔符仍然按原本规则拒绝，避免掩盖渲染器算错。
    if (sameSideRemaining !== null && order.amount > sameSideRemaining) {
      if (order.amount > Math.abs(diff)) return { ok: false, reason: "order_amount_mismatch" };
      const allowed = Math.floor(sameSideRemaining / 10) * 10;
      if (allowed < 10) return { ok: false, reason: "account_limit_reached" };
      order.amount = allowed;
    }
    if (!Number.isSafeInteger(order.amount) || order.amount < 10 || order.amount % 10 !== 0
      || order.amount > Math.abs(diff) || order.amount > parameters.singleMaxBet) return { ok: false, reason: "order_amount_mismatch" };
    if (order.discount !== parameters.discount || !Array.isArray(order.limits)
      || order.limits.length !== parameters.limits.length
      || order.limits.some((value, index) => value !== parameters.limits[index])) return { ok: false, reason: "order_parameters_mismatch" };
    return { ok: true, quote, remaining: Math.abs(diff), parameters };
  }
}

module.exports = { FollowRuleGuard };
