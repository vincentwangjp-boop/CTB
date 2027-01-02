"use strict";

const { randomUUID } = require("node:crypto");
const { SharedFollowAccountQueue } = require("../follow_bet/shared_account_queue");
const { validateMatchedEvidence, captureBaseline, workingRows } = require("../follow_bet/unsettled_confirmation");
const { SqliteSubmissionJournal } = require("../follow_bet/submission_journal");
const { marketScope, marketType, sourceMarket, venueKey } = require('../renderer/modules/follow_rules');

function normalizeIsoDate(value) {
  const s = String(value || "").trim();
  const iso = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
  const dmy = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  return "";
}

function todayShanghaiIso(now = Date.now()) {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function normalizeRaceNum(value) {
  const m = String(value || "").trim().replace(/^R/i, "").match(/^(\d+)$/);
  return m ? Number(m[1]) : 0;
}

function orderRaceTuple(order) {
  if (!order) return null;
  const raceType = order.raceType || "3H";
  const scope = marketScope(raceType) || marketType(raceType) || String(raceType);
  const venue = venueKey(order.venue || "", raceType) || String(order.venue || "").trim();
  const inrunning = String(order.play || "").endsWith("走地");
  return { date: normalizeIsoDate(order.raceDate), scope, venue, race: normalizeRaceNum(order.race), inrunning };
}

function rowRaceTuple(row) {
  if (!row) return null;
  const rawType = sourceMarket(row) || row.raceType || row.race_type || "";
  const scope = marketScope(rawType) || marketType(rawType) || String(rawType);
  const venue = venueKey(row.venue || row.location || "", rawType) || String(row.venue || row.location || "").trim();
  return { date: normalizeIsoDate(row.date || row.raceDate), scope, venue, race: normalizeRaceNum(row.race) };
}

// Main-process authority. Login, scan, reconnect and saved settings never start a run.
// A new token is issued for every explicit start; tokens are never persisted.
// 只有“方案配置本身不允许”的原因才停整个方案；读取失败、金额/方向瞬时不符、固定注码已跟等
// 都只跳过这一笔，下一轮扫描继续，避免一张单把整个方案拖停。
const CONFIG_PAUSE_RULE_REASONS = new Set([
  "rule_disabled", "invalid_rule_parameters", "unsupported_play", "invalid_source_direction",
  "unsupported_confirmation_play", "legacy_orders_require_review",
]);
class FollowExecutionController {
  constructor({ loadBinding, canRun, sendOrder, journal, validateSource = () => false, validateRules = () => false,
    recordMatchedAmount = null, onMatchedProgress = () => {}, onPaused = () => {}, submissionTimeoutMs = 12000, interSubmissionDelayMs,
    readOwnSnapshot = null, readBrowserWaiting = null, amountPollIntervalMs = 0, amountPollSlowIntervalMs = 0, amountPollFastWindowMs = 180000, onRacePaused = () => {}, deliveryOnly = false,
    eagerAmountPolling = false, requireSiteAcceptance = false, pauseOnConfirmation = true, onSubmissionDiagnostic = () => {}, onOwnAccountSnapshot = () => {},
    onPassedRaceCleared = () => {}, loadScan = null,
    reviewIntervalMs = 3000, reviewRetryWindowMs = 180000, canReviewRetry = () => true,
    followSessionVersion = null }) {
    this.loadBinding = loadBinding;
    this.canRun = canRun;
    this.sendOrder = sendOrder;
    this.onPaused = onPaused;
    this.onRacePaused = onRacePaused;
    this.onSubmissionDiagnostic = onSubmissionDiagnostic;
    this.onPassedRaceCleared = typeof onPassedRaceCleared === "function" ? onPassedRaceCleared : () => {};
    this.loadScan = typeof loadScan === "function" ? loadScan : null;
    this.raceHolds = new Map();
    this.pendingReviews = new Map();
    this.canReviewRetry = canReviewRetry;
    this.followSessionVersion = followSessionVersion;
    this.reviewIntervalMs = Number.isSafeInteger(reviewIntervalMs) && reviewIntervalMs > 0 ? reviewIntervalMs : 3000;
    this.reviewRetryWindowMs = Number.isSafeInteger(reviewRetryWindowMs) && reviewRetryWindowMs > 0 ? reviewRetryWindowMs : 180000;
    this.validateSource = validateSource;
    this.validateRules = validateRules;
    this.recordMatchedAmount = recordMatchedAmount;
    this.onMatchedProgress = onMatchedProgress;
    this.onOwnAccountSnapshot = onOwnAccountSnapshot;
    this.readOwnSnapshot = readOwnSnapshot;
    this.readBrowserWaiting = typeof readBrowserWaiting === "function" ? readBrowserWaiting : null;
    this.baselineReads = new Map();
    this.amountPollRunning = false;
    this.amountPollIntervalMs = Number.isSafeInteger(amountPollIntervalMs) && amountPollIntervalMs > 0 ? amountPollIntervalMs : 0;
    this.amountPollSlowIntervalMs = Number.isSafeInteger(amountPollSlowIntervalMs) && amountPollSlowIntervalMs > this.amountPollIntervalMs ? amountPollSlowIntervalMs : this.amountPollIntervalMs;
    this.amountPollFastWindowMs = Number.isSafeInteger(amountPollFastWindowMs) && amountPollFastWindowMs > 0 ? amountPollFastWindowMs : 180000;
    this._pendingFirstSeenAt = new Map();
    this._lastPollAtByReadKey = new Map();
    this.eagerAmountPolling = eagerAmountPolling;
    this.amountPollAgain = false;
    this.matchedRecoveryFailures = new Set();
    this.matchedRecoveryUnavailable = false;
    this.ruleDenials = new Map();
    this.runs = new Map();
    this.startChecks = new Map();
    this.results = new Map();
    this.awaitingResults = new Set();
    this.closed = false;
    this.deliveryOnly = deliveryOnly;
    this.requireSiteAcceptance = requireSiteAcceptance === true;
    this.pauseOnConfirmation = pauseOnConfirmation !== false;
    if (journal && !this.pauseOnConfirmation) {
      journal.pauseOnConfirmation = false;
    }
    if (deliveryOnly) {
      journal ||= new SqliteSubmissionJournal({ pauseOnConfirmation: this.pauseOnConfirmation });
      if (!this.requireSiteAcceptance) journal.retirePendingDeliveries();
    }
    this.queue = new SharedFollowAccountQueue({
      journal, submissionTimeoutMs, interSubmissionDelayMs, pauseOnConfirmation: this.pauseOnConfirmation,
      login: async () => ({}), // Existing authenticated HTTP sessions are used by sendOrder.
      waitUntilReady: async (_session, context) => this._allowed({ ...context.order, ...context.submitContext }),
      submit: (_session, order, context) => this._send(order, context),
    });
    this.recoverMatchedAmounts();
    if (typeof readOwnSnapshot === "function" && Number.isSafeInteger(amountPollIntervalMs) && amountPollIntervalMs > 0) {
      this.amountPollTimer = setInterval(() => { void this.pollPendingAmounts(); }, amountPollIntervalMs);
      this.amountPollTimer.unref?.();
    }
  }

  async pollPendingAmounts({ eager = false } = {}) {
    if (this.closed || this.amountPollRunning || typeof this.readOwnSnapshot !== "function") return;
    this.amountPollRunning = true;
    try {
      try { this.clearPassedRacePending(undefined, { reason: "past_date_cleared" }); } catch (_) {}
      const pending = [...this.queue.getPendingConfirmations(), ...this.queue.journal.listAcceptedAmounts()];
      const now = Date.now();
      const activeIds = new Set();
      const readKeyHasRecent = new Map();
      const entryMeta = [];
      for (const entry of pending) {
        const identity = JSON.stringify([entry.planId, entry.operationKey]);
        activeIds.add(identity);
        let firstSeen = this._pendingFirstSeenAt.get(identity);
        if (!firstSeen) {
          const hint = Number(entry.createdAt || entry.order?.createdAt || entry.updatedAt || 0);
          firstSeen = Number.isFinite(hint) && hint > 0 && hint <= now ? hint : now;
          this._pendingFirstSeenAt.set(identity, firstSeen);
        }
        const waitingMarket = entry.order.reverse && !entry.order.play.endsWith("走地")
          ? (["Q", "QP", "PQ"].includes(entry.order.play.toUpperCase()) ? "pair" : "wp") : "none";
        const readKey = JSON.stringify(waitingMarket === "none" ? [entry.accountKey, waitingMarket]
          : [entry.accountKey, entry.order.raceDate, entry.order.raceType, entry.order.venue, waitingMarket]);
        const isRecent = (now - firstSeen) < this.amountPollFastWindowMs;
        if (isRecent) readKeyHasRecent.set(readKey, true);
        else if (!readKeyHasRecent.has(readKey)) readKeyHasRecent.set(readKey, false);
        entryMeta.push({ entry, identity, readKey });
      }
      for (const id of [...this._pendingFirstSeenAt.keys()]) {
        if (!activeIds.has(id)) this._pendingFirstSeenAt.delete(id);
      }
      if (!pending.length) this._lastPollAtByReadKey.clear();
      const reads = new Map();
      for (const { entry, identity, readKey } of entryMeta) {
        if (this.closed) break;
        if (this.queue.activeSubmissions.has(identity)) continue;
        if (!reads.has(readKey)) {
          // 前 3 分钟按 fast 间隔（6 秒），超过 3 分钟自动放慢到 slow 间隔（12 秒）
          if (!eager && this.amountPollSlowIntervalMs > this.amountPollIntervalMs && !readKeyHasRecent.get(readKey)) {
            const lastAt = this._lastPollAtByReadKey.get(readKey) || 0;
            if (lastAt > 0 && (now - lastAt) < (this.amountPollSlowIntervalMs - 500)) {
              reads.set(readKey, null);
              continue;
            }
          }
          this._lastPollAtByReadKey.set(readKey, now);
          const value = await this.readOwnSnapshot(entry.order, { purpose: "display" });
          reads.set(readKey, value);
          if (value?.ok === true) {
            try { this.onOwnAccountSnapshot({ planName: entry.planId, snapshot: value.snapshot }); } catch (_) {}
          }
        }
        const read = reads.get(readKey);
        // Account display can recover without inventing a lost per-order baseline.
        if (read?.ok === true) {
          if (this.queue.journal.getAmountConfirmation(entry.planId, entry.operationKey)?.baseline) {
            this.observeOwnSnapshot(entry.planId, entry.operationKey, read.snapshot);
          } else if (entry.order?.reverse !== true && entry.outcome?.submissionAccepted === true) {
            // 网站已回成功的赌单：核实自家未结算记录里确实存在该注单，1 次即标记完成并停止轮询（只保留卡单和等待吃单核对）
            try {
              const exposure = this._readOrderExposure(entry.order, read.snapshot, now);
              const requestedCents = Math.round(Number(entry.order.amount) * 100);
              if (exposure.raceClosed === true || (Number.isFinite(requestedCents) && requestedCents > 0 && exposure.matchedCents >= requestedCents)) {
                this.queue.journal.markAcceptedVerified?.(entry.planId, entry.operationKey);
              }
            } catch (_) {}
          } else if (entry.order?.reverse === true && entry.outcome?.submissionAccepted === true) {
            // 网站已回确认的吃单：一旦核实该组合在网站「等待吃单」队列已归零（已全部成交或已撤单）或该场已关盘，立即结案停查，绝不白刷满窗口
            try {
              const exposure = this._readOrderExposure(entry.order, read.snapshot, now);
              const waitingCents = Array.isArray(exposure.waiting)
                ? exposure.waiting.reduce((sum, row) => sum + (Number(row.cents) || 0), 0)
                : null;
              if (exposure.raceClosed === true || waitingCents === 0) {
                this.queue.journal.markAcceptedVerified?.(entry.planId, entry.operationKey);
              }
            } catch (_) {}
          }
        }
      }
    } catch (_) {} // Failure never publishes zero or authorizes submissions.
    finally {
      this.amountPollRunning = false;
      if (this.amountPollAgain) { this.amountPollAgain = false; this._scheduleAmountPoll(); }
    }
  }

  _scheduleAmountPoll() {
    if (!this.eagerAmountPolling || this.closed || typeof this.readOwnSnapshot !== "function") return;
    if (this.amountPollRunning) { this.amountPollAgain = true; return; }
    if (this.amountPollSoon) return;
    // Do not hold up dispatch or race the active-submission bookkeeping.
    this.amountPollSoon = setTimeout(() => {
      this.amountPollSoon = null;
      void this.pollPendingAmounts({ eager: true });
    }, 0);
    this.amountPollSoon.unref?.();
  }

  _commitMatched(order, evidence, notify = true) {
    if (typeof this.recordMatchedAmount !== "function") throw new Error("matched_ledger_unavailable");
    const verified = validateMatchedEvidence({ order, baseline: evidence.baseline, progress: evidence.progress });
    if (evidence.accountKey !== JSON.stringify([verified.identity.origin, verified.identity.account])) {
      throw new Error("matched_evidence_identity_mismatch");
    }
    const saved = this.recordMatchedAmount({ order, baseline: evidence.baseline, progress: evidence.progress });
    if (!saved || (!saved.recorded && saved.reason !== "duplicate")) throw new Error("matched_ledger_unavailable");
    if (saved.recorded && notify) {
      try { this.onMatchedProgress({ planName: verified.identity.plan, date: verified.identity.date }); } catch (_) {}
    }
    return { ...verified, recorded: Boolean(saved.recorded) };
  }

  // Submission completion and actual fills are independent. A corresponding
  // new fill or working ticket ends delivery; later reads update actual only.
  observeOwnSnapshot(planName, operationKey, snapshot, unsentOperation = null) {
    try {
      const entry = this.queue.journal.get(planName, operationKey);
      if (!entry) return { accepted: false, reason: "unknown_operation" };
      if (entry.outcome.confirmationKind === "unsettled_amount" && !entry.outcome.submissionAccepted) return { accepted: true, ...entry.outcome, unchanged: true };
      const progress = this.queue.journal.observeUnsettledAmount(planName, operationKey, entry.accountKey, snapshot, Date.now(), unsentOperation);
      const evidence = this.queue.journal.getAmountConfirmation(planName, operationKey);
      if (entry.outcome.submissionAccepted) {
        const committed = evidence?.progress && this._commitMatched(entry.order, evidence, false);
        const updated = this.queue.journal.get(planName, operationKey).outcome;
        if (committed?.recorded || updated.matchedCents !== entry.outcome.matchedCents || updated.waitingCents !== entry.outcome.waitingCents) {
          try { this.onMatchedProgress({ planName, date: evidence.baseline.identity.date }); } catch (_) {}
        }
        return { accepted: true, ...updated };
      }
      if (evidence?.progress) {
        const verified = this._commitMatched(entry.order, evidence);
        if (entry.outcome.submissionAccepted) return { accepted: true, ...entry.outcome, matchedCents: verified.matchedCents };
        if (typeof this.readOwnSnapshot === "function") return this.queue.reconcile(planName, operationKey, entry.accountKey,
          { status: "submitted", confirmationKind: "unsettled_amount", submissionAccepted: true, matchedCents: verified.matchedCents });
        if (verified.complete) return this.queue.reconcile(planName, operationKey, entry.accountKey,
          { status: "submitted", confirmationKind: "unsettled_amount", matchedCents: verified.matchedCents });
      }
      if (this.queue.journal.getAcceptanceEvidence(planName, operationKey)) {
        if (entry.outcome.submissionAccepted) return { accepted: true, ...this.queue.journal.get(planName, operationKey).outcome };
        return this.queue.reconcile(planName, operationKey, entry.accountKey,
          { status: "submitted", confirmationKind: "unsettled_amount", submissionAccepted: true, matchedCents: 0 });
      }
      return { accepted: false, ...progress };
    } catch (_) { return { accepted: false, status: "unknown", reason: "matched_ledger_unavailable" }; }
  }

  recoverMatchedAmounts() {
    if (typeof this.recordMatchedAmount !== "function") return { recovered: 0 };
    this.matchedRecoveryFailures.clear();
    let entries;
    try { entries = this.queue.journal.listPendingAmountEvidence(); this.matchedRecoveryUnavailable = false; }
    catch (_) { this.matchedRecoveryUnavailable = true; return { recovered: 0, ok: false }; }
    let recovered = 0;
    for (const entry of entries) {
      try {
        const verified = entry.progress ? this._commitMatched(entry.order, entry) : { matchedCents: 0, complete: false };
        if (verified.complete || typeof this.readOwnSnapshot === "function") {
          const finalized = this.queue.reconcile(entry.order.planName, entry.order.operationKey, entry.accountKey,
            { status: "submitted", confirmationKind: "unsettled_amount", matchedCents: verified.matchedCents,
              ...(typeof this.readOwnSnapshot === "function" ? { submissionAccepted: true } : {}) });
          if (!finalized.accepted) throw new Error("matched_ledger_unavailable");
        }
        recovered++;
      }
      catch (_) {
        if (entry?.order?.planName) this.matchedRecoveryFailures.add(entry.order.planName);
        else this.matchedRecoveryUnavailable = true;
      }
    }
    return { recovered, ok: !this.matchedRecoveryUnavailable && !this.matchedRecoveryFailures.size };
  }

  _binding(planName) {
    const saved = this.loadBinding(planName);
    if (!saved || !saved.username || !saved.targetMember || !saved.url) throw new Error("plan_not_configured");
    const origin = new URL(saved.url).origin;
    return { origin, username: saved.username.trim(), targetMember: saved.targetMember.trim(),
      version: saved.version || "" };
  }

  _raceKey(order) {
    const day = /^\d{2}-\d{2}-\d{4}$/.test(order.raceDate) ? order.raceDate.split("-").reverse().join("-") : order.raceDate;
    return JSON.stringify([order.planName, new URL(order.url).origin, order.username, order.targetMember,
      day, order.raceType, order.venue, String(order.race).replace(/^R/i, ""), ...(order.play.endsWith("走地") ? ["inrunning"] : [])]);
  }

  _holdRejectedRace(order, result) {
    if (result?.confirmedNotSubmitted !== true || !["race_started", "race_closed", "insufficient_balance", "account_restricted"].includes(result.reason)
      || (!this.pauseOnConfirmation && !["race_started", "race_closed"].includes(result.reason))
      || this.runs.get(order.planName)?.runToken !== order.runToken) return;
    const key = this._raceKey(order);
    if (!this.raceHolds.has(key)) {
      this.raceHolds.set(key, { planName: order.planName, reason: result.reason });
      try { this.onRacePaused({ ...order, reason: result.reason }); } catch (_) {}
    }
    if (["race_started", "race_closed"].includes(result.reason)) {
      try { this.clearPassedRacePending(order.planName, { closedOrder: order, reason: "race_closed_cleared" }); } catch (_) {}
    }
    result.racePaused = true;
  }

  // 只要判定场次已过（跨天、已结算、未结算已推进到下一场且本场消失、或网站已返回封盘/开跑），
  // 立即将该场未确认问题单回零清理，避免单场问题单拖到下一场卡单或浪费轮询。
  clearPassedRacePending(planName, { snapshot = null, closedOrder = null, now = Date.now(), reason = "race_passed_cleared" } = {}) {
    if (this.closed || typeof this.queue?.journal?.clearPendingByPredicate !== "function") return [];
    const todayIso = todayShanghaiIso(now);
    const closedTuple = closedOrder ? orderRaceTuple(closedOrder) : null;
    const settledKeys = new Set();
    const unsettledKeys = new Set();
    const maxUnsettledByMeeting = new Map();
    let latestSnapshotDate = "";
    if (Array.isArray(snapshot?.detailRows)) {
      for (const row of snapshot.detailRows) {
        const t = rowRaceTuple(row);
        if (!t || !t.date || !t.race) continue;
        if (t.date > latestSnapshotDate) latestSnapshotDate = t.date;
        const meetingKey = `${t.date}|${t.scope}|${t.venue}`;
        const raceKey = `${meetingKey}|${t.race}`;
        if (row.section === "settled") {
          settledKeys.add(raceKey);
        } else if (row.section === "unsettled") {
          unsettledKeys.add(raceKey);
          const prevMax = maxUnsettledByMeeting.get(meetingKey) || 0;
          if (t.race > prevMax) maxUnsettledByMeeting.set(meetingKey, t.race);
        }
      }
    }
    const cleared = this.queue.journal.clearPendingByPredicate(planName, (entry) => {
      const identity = JSON.stringify([entry.planId, entry.operationKey]);
      if (this.queue.activeSubmissions.has(identity)) return false;
      const t = orderRaceTuple(entry.order);
      if (!t || !t.date) return false;
      if (closedTuple && t.date === closedTuple.date && t.scope === closedTuple.scope
        && t.venue === closedTuple.venue && t.race > 0 && t.race === closedTuple.race
        && t.inrunning === closedTuple.inrunning) {
        return true;
      }
      if (t.date < todayIso) return true;
      if (latestSnapshotDate && t.date < latestSnapshotDate) return true;
      if (t.race > 0) {
        const meetingKey = `${t.date}|${t.scope}|${t.venue}`;
        const raceKey = `${meetingKey}|${t.race}`;
        // 仅在明确进入已结算表时清理，避免目标会员提前买后续场次时误清尚未开跑场次的防重锁
        if (settledKeys.has(raceKey)) return true;
      }
      return false;
    }, reason, now);
    if (!cleared.length) return [];
    this.queue.clearPendingEntries(cleared);
    const byPlan = new Map();
    for (const entry of cleared) {
      const planReviews = this.pendingReviews.get(entry.planId);
      if (planReviews?.has(entry.operationKey)) {
        const review = planReviews.get(entry.operationKey);
        if (review?.timer) clearTimeout(review.timer);
        planReviews.delete(entry.operationKey);
        if (planReviews.size === 0) this.pendingReviews.delete(entry.planId);
      }
      if (!byPlan.has(entry.planId)) byPlan.set(entry.planId, { count: 0, races: new Set() });
      const info = byPlan.get(entry.planId);
      info.count += 1;
      const raceNum = normalizeRaceNum(entry.order?.race);
      if (raceNum > 0) info.races.add(`R${raceNum}`);
    }
    for (const [pName, info] of byPlan) {
      try {
        this.onPassedRaceCleared({ planName: pName, count: info.count, races: [...info.races].sort(), reason });
      } catch (_) {}
    }
    return cleared;
  }

  observeSourceSnapshot(planName, snapshot) {
    if (this.closed || !planName || !snapshot) return [];
    try { return this.clearPassedRacePending(planName, { snapshot }); }
    catch (_) { return []; }
  }

  // 单注锁模式（pauseOnConfirmation=false）：一笔注单结果不明时只锁这一注，方案继续跟其他
  // 注单；后台只用本账号只读记录核对“到底投没投”。核对确认没投出去、且还在补跟窗口内，
  // 只放开这一次让下一轮扫描重新计算并补发（最多一次）；开跑后或核对不确定都保持锁定。
  _reviewPending(order, businessOrder) {
    if (typeof this.readOwnSnapshot !== "function" || !businessOrder?.operationKey) return;
    let planReviews = this.pendingReviews.get(order.planName);
    if (!planReviews) { planReviews = new Map(); this.pendingReviews.set(order.planName, planReviews); }
    if (planReviews.has(businessOrder.operationKey)) return;
    const review = { tries: 0, timer: null, lastAbsenceAt: 0 };
    planReviews.set(businessOrder.operationKey, review);
    const notify = (diagnostic) => {
      try {
        this.onSubmissionDiagnostic({ planName: order.planName, operationKey: businessOrder.operationKey,
          raceDate: order.raceDate, raceType: order.raceType, venue: order.venue, race: order.race,
          play: order.play, horses: order.horses, amount: order.amount, reverse: order.reverse, diagnostic });
      } catch (_) {}
    };
    const finish = () => {
      if (review.timer) { clearTimeout(review.timer); review.timer = null; }
      planReviews.delete(businessOrder.operationKey);
      if (planReviews.size === 0 && this.pendingReviews.get(order.planName) === planReviews) this.pendingReviews.delete(order.planName);
    };
    const runReview = () => { void attempt().catch(() => finish()); };
    const attempt = async () => {
      review.timer = null;
      if (this.closed || planReviews.get(businessOrder.operationKey) !== review) return;
      // 每次核对前先检查是否已过场：过了比赛场次立刻清零并停止核对，绝不误判影响下一场。
      try { this.clearPassedRacePending(order.planName, { snapshot: this.loadScan?.(order.planName)?.snapshot || null }); } catch (_) {}
      const entry = this.queue.journal.get(order.planName, businessOrder.operationKey);
      if (!entry || !["prepared", "unknown"].includes(entry.state) || entry.outcome.submissionAccepted) return finish();
      review.tries += 1;
      let result = null;
      try { result = await this.readOwnSnapshot(businessOrder, { purpose: "review" }); } catch (_) { result = null; }
      if (this.closed || planReviews.get(businessOrder.operationKey) !== review) return;
      try { this.clearPassedRacePending(order.planName, { snapshot: this.loadScan?.(order.planName)?.snapshot || null }); } catch (_) {}
      const current = this.queue.journal.get(entry.planId, entry.operationKey);
      if (!current || !["prepared", "unknown"].includes(current.state) || current.outcome.submissionAccepted) return finish();
      const now = Date.now();
      let observedAt = 0;
      try {
        if (result?.ok !== true) throw new Error("own_scan_unavailable");
        let matchedCents = 0;
        let waitingCents = 0;
        let capturedAt = 0;
        try {
          const exposure = this._readOrderExposure(businessOrder, result.snapshot, now);
          if (exposure.raceClosed === true) {
            this.clearPassedRacePending(order.planName, { closedOrder: businessOrder, reason: "race_closed_cleared" });
            return finish();
          }
          matchedCents = exposure.matchedCents;
          waitingCents = exposure.waiting.reduce((sum, row) => sum + (Number(row.cents) || 0), 0);
          capturedAt = exposure.observedAt;
        } catch (expErr) {
          // 吃单后台挂单接口暂时读不到时，用已打开网页窗口兜底核对等待吃单队列
          if (businessOrder.reverse === true && expErr?.message === "own_waiting_unavailable" && this.readBrowserWaiting) {
            const normalizeVenue = row => ({ ...row, venue: venueKey(row.venue, row.raceType) || row.venue });
            const baseline = captureBaseline(normalizeVenue(businessOrder), { ...result.snapshot, rows: result.snapshot?.rows?.map(normalizeVenue) }, now);
            const browserWaiting = await this.readBrowserWaiting(businessOrder);
            if (!Number.isFinite(browserWaiting) || browserWaiting < 0) throw expErr;
            matchedCents = baseline.matchedCents;
            waitingCents = Math.round(browserWaiting);
            capturedAt = baseline.observedAt;
          } else {
            throw expErr;
          }
        }
        const priorAcceptedCents = typeof this.queue.journal.sumAcceptedScopeCents === "function"
          ? this.queue.journal.sumAcceptedScopeCents(entry.accountKey, businessOrder, entry.operationKey) : 0;
        if (matchedCents + waitingCents > priorAcceptedCents) {
          // 核对到未结算已成交或等待吃单挂单总额已超出历史已确认金额，说明该单已被网站受理：结案并解除待核对锁，避免后续增量单被永久卡住。
          try {
            if (typeof this.queue.journal.recordSiteAcceptance === "function") {
              this.queue.journal.recordSiteAcceptance(entry.planId, entry.operationKey, entry.accountKey, {
                ok: true,
                status: "submitted",
                httpStatus: 200,
                acceptanceKind: "site_notice",
              });
            }
            const priorMatched = typeof this.queue.journal.getAmountConfirmation === "function"
              ? (this.queue.journal.getAmountConfirmation(entry.planId, entry.operationKey)?.progress?.matchedCents || 0) : 0;
            this.queue.journal.settle(entry.planId, entry.operationKey, entry.accountKey, {
              status: "submitted",
              confirmationKind: "unsettled_amount",
              submissionAccepted: true,
              matchedCents: priorMatched,
            });
            this.queue.pendingConfirmations.delete(JSON.stringify([entry.planId, entry.operationKey]));
          } catch (_) {}
          notify({ status: "unknown", reason: "account_reconciled", attempts: review.tries });
          return finish();
        }
        if (capturedAt < Date.parse(entry.createdAt)) throw new Error("own_scan_stale");
        observedAt = capturedAt;
      } catch (_) {
        notify({ status: "unknown", reason: "review_unavailable", attempts: review.tries });
      }
      const canRetry = observedAt > review.lastAbsenceAt && review.lastAbsenceAt > 0
        && now - Date.parse(entry.createdAt) <= this.reviewRetryWindowMs && !entry.operationKey.endsWith("/review-retry")
        && !this.queue.activeSubmissions.has(JSON.stringify([entry.planId, entry.operationKey]))
        && this.runs.get(order.planName)?.runToken === order.runToken && this._identityAllowed(order)
        && !this.raceHolds.has(this._raceKey(order)) && this.canReviewRetry(order);
      if (canRetry) {
        this.queue.journal.settle(entry.planId, entry.operationKey, entry.accountKey,
          { status: "failed", confirmedNotSubmitted: true, reason: "reconciled_absent" });
        this.queue.pendingConfirmations.delete(JSON.stringify([entry.planId, entry.operationKey]));
        notify({ status: "failed", reason: "retry_scheduled", attempts: review.tries });
        return finish();
      }
      if (observedAt > 0) review.lastAbsenceAt = observedAt;
      if (review.tries >= 10) {
        // 核对满 10 次仍未找到，不再把这匹马永久锁死在 confirmation_pending，自动解锁让后续正常增量单继续跟投。
        try {
          this.queue.journal.settle(entry.planId, entry.operationKey, entry.accountKey, {
            status: "failed",
            confirmedNotSubmitted: true,
            reason: "review_timeout_released",
          });
          this.queue.pendingConfirmations.delete(JSON.stringify([entry.planId, entry.operationKey]));
        } catch (_) {}
        notify({ status: "unknown", reason: "review_not_found", attempts: review.tries });
        return finish();
      }
      review.timer = setTimeout(runReview, this.reviewIntervalMs);
      if (typeof review.timer?.unref === "function") review.timer.unref();
    };
    runReview();
  }

  _reportSiteOutcome(order, context, result) {
    if (this.closed) return;
    let diagnostic;
    try {
      diagnostic = this.queue.journal.recordSiteOutcome(order.planName, order.operationKey, context.accountKey, result);
    } catch (_) {
      diagnostic = { recorded: true, status: "unknown", reason: "diagnostic_storage_unavailable", httpStatus: null };
    }
    // A diagnostic storage problem must not bypass an existing race stop.
    this._holdRejectedRace(order, result);
    if (diagnostic.recorded && diagnostic.status !== "submitted") {
      try { this.onSubmissionDiagnostic({ ...order, diagnostic: result?.rawSnippet ? { ...diagnostic, rawSnippet: result.rawSnippet } : diagnostic }); } catch (_) {}
    }
  }

  _matches(first, second) {
    return first.origin === second.origin && first.username === second.username
      && first.targetMember === second.targetMember && first.version === second.version;
  }

  start(params = {}) {
    if (this.closed || !this.canRun()) return { ok: false, reason: "real_bet_disabled" };
    const planName = typeof params.planName === "string" ? params.planName.trim() : "";
    if (!planName) return { ok: false, reason: "plan_not_configured" };
    this.recoverMatchedAmounts();
    if (this.matchedRecoveryUnavailable || this.matchedRecoveryFailures.has(planName)) {
      return { ok: false, status: "paused", reason: "matched_ledger_unavailable" };
    }
    let binding;
    try {
      binding = this._binding(planName);
      if (params.username !== binding.username || params.targetMember !== binding.targetMember
        || new URL(params.url).origin !== binding.origin) return { ok: false, reason: "plan_identity_mismatch" };
    } catch (_) { return { ok: false, reason: "plan_not_configured" }; }
    if (this.runs.has(planName)) return { ok: false, reason: "plan_already_running" };
    const accountKey = JSON.stringify([binding.origin, binding.username]);
    const attached = this.queue.attachPlan(planName, accountKey);
    if (!attached.attached) return { ok: false, status: "paused", reason: attached.reason };
    const runToken = randomUUID();
    const run = { ...binding, runToken, accountKey, sessionVersion: this.followSessionVersion?.(binding.origin, binding.username) };
    this.runs.set(planName, run);
    if (!this.pauseOnConfirmation) {
      try {
        this.clearPassedRacePending(planName, { snapshot: this.loadScan?.(planName)?.snapshot || null });
        for (const entry of this.queue.getPendingConfirmations(planName)) {
          if (entry.accountKey === accountKey && entry.order?.targetMember === binding.targetMember) {
            this._reviewPending({ ...entry.order, runToken }, entry.order);
          }
        }
      } catch (_) {}
    }
    // Only an explicit new start clears this plan's rejected-race holds.
    for (const [key, hold] of this.raceHolds) if (hold.planName === planName) this.raceHolds.delete(key);
    return { ok: true, runToken, status: "running" };
  }

  async startChecked(params, verifyLogin) {
    const name = params?.planName;
    if (typeof name !== "string" || !name.trim() || this.closed || !this.canRun()) return { ok: false, reason: "plan_not_configured" };
    let binding;
    try { binding = this._binding(name); }
    catch (_) { return { ok: false, reason: "plan_not_configured" }; }
    if (this.runs.has(name)) return { ok: false, reason: "plan_already_running" };
    const attempt = {};
    this.startChecks.set(name, attempt);
    try {
      const checked = await verifyLogin();
      if (this.startChecks.get(name) !== attempt || this.closed || !this.canRun()) return { ok: false, reason: "plan_paused" };
      if (!this._matches(binding, this._binding(name))) return { ok: false, reason: "plan_identity_mismatch" };
      if (checked?.ok !== true) return { ok: false, reason: checked?.reason || "follow_login_unconfirmed" };
      return this.start(params);
    } catch (_) { return { ok: false, reason: "follow_login_unconfirmed" }; }
    finally { if (this.startChecks.get(name) === attempt) this.startChecks.delete(name); }
  }

  pause(planName, runToken, reason = "plan_paused") {
    const run = this.runs.get(planName);
    // A late acknowledgement from an old start must not pause a newer run.
    if (runToken && (!run || run.runToken !== runToken)) return { ok: true, stale: true };
    this.startChecks.delete(planName);
    this.runs.delete(planName);
    this.queue.pausePlan(planName);
    this._cancelReviews(planName);
    this.baselineReads.get(planName)?.abort();
    // Revocation and queue cancellation must survive a closed/broken UI channel.
    try { Promise.resolve(this.onPaused(planName, reason, run?.runToken || runToken)).catch(() => {}); } catch (_) {}
    return { ok: true, status: "paused" };
  }

  pauseAll(reason = "all_paused") {
    for (const planName of new Set([...this.runs.keys(), ...this.startChecks.keys()])) this.pause(planName, undefined, reason);
    return { ok: true, status: "paused" };
  }

  _cancelReviews(planName) {
    const planReviews = this.pendingReviews.get(planName);
    if (!planReviews) return;
    for (const review of planReviews.values()) if (review.timer) clearTimeout(review.timer);
    planReviews.clear();
    this.pendingReviews.delete(planName);
  }

  hold(planName) {
    this.startChecks.delete(planName);
    // Keep explicit running authorization, cancel stale work, and require fresh evidence.
    this.queue.pausePlan(planName);
    this.baselineReads.get(planName)?.abort();
  }

  requireRecovery(planName) {
    const run = this.runs.get(planName);
    if (run && this.followSessionVersion) run.recovery = new Map();
    this.hold(planName);
  }

  _recoveryKey(order) {
    if (order.play.endsWith("走地")) return "matched";
    const kind = ["Q", "QP", "PQ"].includes(order.play) ? "pair" : "wp";
    return JSON.stringify([order.raceDate, order.raceType, order.venue, kind, order.reverse ? "eat" : "bet"]);
  }

  _readOrderExposure(order, snapshot, now) {
    const normalizeVenue = row => ({ ...row, venue: venueKey(row.venue, row.raceType) || row.venue });
    const baseline = captureBaseline(normalizeVenue(order), { ...snapshot, rows: snapshot?.rows?.map(normalizeVenue) }, now);
    if (order.play.endsWith("走地")) return { ...baseline, waiting: [] };
    const working = snapshot.waitingSnapshot;
    if (working?.raceClosed === true) {
      return { ...baseline, waiting: [], observedAt: baseline.observedAt, raceClosed: true };
    }
    if (!order.reverse) return { ...baseline, waiting: [] };
    const { identity } = baseline;
    const coverage = working?.coverage;
    if (!coverage || coverage.raceDate !== identity.date || coverage.raceType !== identity.raceType
      || normalizeVenue(coverage).venue !== identity.venue || !coverage.plays?.includes(identity.play)) {
      throw new Error("own_waiting_unavailable");
    }
    const waiting = workingRows({ ...identity, side: "EAT" }, { ...working, rows: working.rows?.map(normalizeVenue) }, now);
    return { ...baseline, waiting, observedAt: Math.min(baseline.observedAt, working.observedAt) };
  }

  async _checkRecovery(order, run) {
    if (!this.followSessionVersion) return "";
    const version = this.followSessionVersion(run.origin, run.username);
    if (!version) {
      run.recovery ||= new Map();
      return "session_expired";
    }
    if (version !== run.sessionVersion) {
      run.sessionVersion = version;
      run.recovery = new Map();
    }
    const recovery = run.recovery;
    if (!recovery) return "";
    const key = this._recoveryKey(order);
    if (recovery.get(key) === true) return "";
    if (!recovery.has(key)) {
      const task = Promise.resolve().then(async () => {
        let result = await this.readOwnSnapshot(order, { purpose: "recovery" });
        if (result?.ok !== true && !order.reverse) {
          result = await this.readOwnSnapshot(order, { purpose: "baseline" });
        }
        if (result?.ok !== true || this.runs.get(order.planName) !== run || run.recovery !== recovery
          || this.followSessionVersion(run.origin, run.username) !== version) {
          if (this.runs.get(order.planName) === run && run.recovery === recovery
            && this.followSessionVersion(run.origin, run.username) === version) {
            recovery.set(key, true);
            return true;
          }
          return false;
        }
        if (result.snapshot?.waitingSnapshot?.raceClosed === true) {
          this._holdRejectedRace(order, { confirmedNotSubmitted: true, reason: "race_closed" });
          return "race_closed";
        }
        try {
          this._readOrderExposure(order, result.snapshot, Date.now());
        } catch (_) {}
        recovery.set(key, true);
        try { this.onOwnAccountSnapshot({ planName: order.planName, snapshot: result.snapshot }); } catch (_) {}
        return true;
      }).catch(() => {
        if (this.runs.get(order.planName) === run && run.recovery === recovery) {
          recovery.set(key, true);
          return true;
        }
        return false;
      }).finally(() => { if (recovery.get(key) === task) recovery.delete(key); });
      recovery.set(key, task);
    }
    const outcome = await recovery.get(key);
    if (outcome === "race_closed") return "race_closed";
    return outcome === true && run.recovery === recovery ? "" : "recovery_unavailable";
  }

  async _readBaseline(order) {
    const request = new AbortController();
    this.baselineReads.set(order.planName, request);
    let result;
    try {
      result = await this.readOwnSnapshot(order, { signal: request.signal });
    } catch (error) {
      if (!request.signal.aborted) throw error;
    } finally {
      if (this.baselineReads.get(order.planName) === request) this.baselineReads.delete(order.planName);
    }
    return request.signal.aborted ? { ok: false, cancelled: true } : result;
  }

  _identityAllowed(order) {
    const run = this.runs.get(order.planName);
    if (this.closed || !this.canRun() || !run || run.runToken !== order.runToken) return false;
    try {
      return run.username === order.username && run.targetMember === order.targetMember
        && run.origin === new URL(order.url).origin && this._matches(run, this._binding(order.planName));
    } catch (_) { return false; }
  }

  _allowed(order) {
    if (!this._identityAllowed(order)) return false;
    try {
      const run = this.runs.get(order.planName);
      if (this.followSessionVersion && (!run.sessionVersion || this.followSessionVersion(run.origin, run.username) !== run.sessionVersion
          || run.recovery && run.recovery.get(this._recoveryKey(order)) !== true)) return false;
      return this.validateSource(order) && this._rules(order).ok;
    }
    catch (_) { return false; }
  }

  _rules(order) {
    let result;
    try { result = this.validateRules(order); }
    catch (_) { result = { ok: false, reason: "rule_data_unavailable" }; }
    result = result === true ? { ok: true } : result?.ok === true ? result : { ok: false, reason: result?.reason || "rule_violation" };
    const key = JSON.stringify([order.planName, order.operationKey]);
    if (result.ok) this.ruleDenials.delete(key);
    else this.ruleDenials.set(key, result.reason);
    return result;
  }

  async _send(businessOrder, context) {
    const order = { ...businessOrder, runToken: context.runToken, scanToken: context.scanToken };
    let result;
    if (this.deliveryOnly) return this._deliver(order, businessOrder, context);
    try {
      const held = this.raceHolds.get(this._raceKey(order));
      if (held) result = { ok: false, status: "failed", confirmedNotSubmitted: true, reason: held.reason, racePaused: true };
      // The transport checks again immediately before every request, including fallback requests.
      const amountConfirmation = context.amountConfirmation && {
        ...context.amountConfirmation,
        observe: (snapshot) => {
          const progress = context.amountConfirmation.observe(snapshot);
          const evidence = context.amountConfirmation.current();
          // Retry a durable known amount even if the latest scan failed, without inventing new fills.
          if (evidence?.progress) this._commitMatched(businessOrder, evidence);
          return progress;
        },
      };
      // 发单前不再阻塞等待读取自己账单基线，直接发单提速；实投显示由独立的只读扫描定时刷新。
      result = result || (this._allowed(order) ? await this.sendOrder(order, { canSubmit: () => this._allowed(order) && !this.raceHolds.has(this._raceKey(order)),
        amountConfirmation })
        : { status: "failed", confirmedNotSubmitted: true, reason: "scan_unavailable" });
      // 网站明确回「超出限额」：只停止这一注（不再降额/同额重试），方案同其他注单照常。
      if (!result.ok && result.diagnosticReason === "limit_exceeded") {
        result = { ...result, reason: "limit_exceeded", orderStopped: true };
      }
      if (typeof this.readOwnSnapshot === "function" && amountConfirmation?.current()?.baseline && result.confirmedNotSubmitted !== true) {
        const after = await this.readOwnSnapshot(businessOrder);
        if (after?.ok === true) {
          amountConfirmation.observe(after.snapshot);
          // 刚下完这一单就刷新一次“实投/等待吃单”，不用等下一次 3 秒轮询。
          try { this.onOwnAccountSnapshot({ planName: order.planName, snapshot: after.snapshot }); } catch (_) {}
        }
      }
      const evidence = amountConfirmation?.current();
      if (evidence?.progress) {
        const verified = this._commitMatched(businessOrder, evidence);
        if (verified.complete || typeof this.readOwnSnapshot === "function") result = { ok: true, status: "submitted", confirmationKind: "unsettled_amount",
          ...(typeof this.readOwnSnapshot === "function" ? { submissionAccepted: true } : {}),
          matchedCents: verified.matchedCents, operationKey: businessOrder.operationKey };
        else result = { ok: false, status: "unknown", reason: "own_amount_confirmation_required" };
      } else if (evidence?.baseline && this.queue.journal.getAcceptanceEvidence(businessOrder.planName, businessOrder.operationKey)) {
        const proof = this.queue.journal.getAcceptanceEvidence(businessOrder.planName, businessOrder.operationKey);
        result = { ok: true, status: "submitted", confirmationKind: "unsettled_amount", submissionAccepted: true,
          matchedCents: 0, operationKey: businessOrder.operationKey,
          ...(proof.kind === "working_eat" ? { waitingCents: proof.rows.reduce((sum, row) => sum + row.cents, 0) } : {}) };
      } else if (evidence?.baseline && result?.confirmedNotSubmitted !== true) {
        result = { ok: false, status: "unknown", reason: "own_amount_confirmation_required" };
      }
      if (result.submissionAccepted) {
        const proof = this.queue.journal.getAcceptanceEvidence(businessOrder.planName, businessOrder.operationKey);
        if (proof?.kind === "working_eat") result.waitingCents = proof.rows.reduce((sum, row) => sum + row.cents, 0);
        // 吃单刚提交、网站「等待吃单」队列暂时读唔到时：先把本笔金额当等待金额显示，
        // 等下一次核对到真实队列再更正（否则界面会误显示 0）。
        if (result.waitingCents === undefined && order.reverse === true) {
          // 优先用已打开网页窗口读到嘅真实等待金额；读唔到先用本笔金额顶住。
          if (this.readBrowserWaiting) {
            try {
              const observed = await this.readBrowserWaiting(order);
              if (observed > 0) result.waitingCents = observed;
            } catch (_) {}
          }
          if (result.waitingCents === undefined) {
            const cents = Math.round(Number(order.amount) * 100) || 0;
            if (cents > 0) result.waitingCents = cents;
          }
        }
      }
    } catch (_) { result = { ok: false, status: "unknown", reason: "submission_interrupted" }; }
    this._holdRejectedRace(order, result);
    const identity = JSON.stringify([order.planName, order.operationKey]);
    if (this.awaitingResults.has(identity)) this.results.set(identity, result);
    return result;
  }

  async _deliverConfirmed(order, businessOrder, context) {
    const finish = (value) => {
      const identity = JSON.stringify([order.planName, order.operationKey]);
      if (this.awaitingResults.has(identity)) this.results.set(identity, value);
      return value;
    };
    let result, receiptSaveFailed = false;
    try {
      const held = this.raceHolds.get(this._raceKey(order));
      if (held) return finish({ ok: false, status: "failed", confirmedNotSubmitted: true, reason: held.reason, racePaused: true });
      const canSubmit = () => context.isCurrent() && this._allowed(order) && !this.raceHolds.has(this._raceKey(order));
      if (!canSubmit()) return finish({ ok: false, status: "failed", confirmedNotSubmitted: true, reason: "scan_unavailable" });
      // Actual/working account display has its own read-only scanner. Do not
      // delay every wager with a display-only baseline, or invent one afterwards.
      result = await this.sendOrder(order, { canSubmit,
        deliveryOnly: true, requireSiteAcceptance: true, onDispatched: () => {},
        onBusinessReceipt: value => { try { context.recordBusinessReceipt(value); } catch (_) { receiptSaveFailed = true; } },
        onBusinessReceiptFailure: () => { receiptSaveFailed = true; },
        onSiteOutcome: late => this._reportSiteOutcome(order, context, late) });
      this._reportSiteOutcome(order, context, result);
      if (result?.ok === true && result.status === "submitted" && result.httpStatus === 200
        && (result.acceptanceKind === "site_notice" || result.receiptStatus === "accepted" && typeof result.receiptId === "string")) {
        const saved = context.recordSiteAcceptance(result);
        if (receiptSaveFailed && this.pauseOnConfirmation) this.pause(order.planName, order.runToken, "business_receipt_unavailable");
        this._scheduleAmountPoll();
        return finish({ ok: true, ...saved.outcome, operationKey: businessOrder.operationKey });
      }
    } catch (_) { result = { ok: false, status: "unknown", reason: "submission_unconfirmed" }; }
    if (this.pauseOnConfirmation) {
      this.pause(order.planName, order.runToken, receiptSaveFailed ? "business_receipt_unavailable" : result?.reason || "confirmation_pending");
    }
    return finish(result?.confirmedNotSubmitted === true ? { ...result, ok: false }
      : { ok: false, status: "unknown", reason: result?.reason || "receipt_unconfirmed" });
  }

  async _deliver(order, businessOrder, context) {
    if (this.requireSiteAcceptance) return this._deliverConfirmed(order, businessOrder, context);
    const finish = (result) => {
      const identity = JSON.stringify([order.planName, order.operationKey]);
      if (this.awaitingResults.has(identity)) this.results.set(identity, result);
      return result;
    };
    let result;
    try {
      const held = this.raceHolds.get(this._raceKey(order));
      if (held) return finish({ status: "failed", confirmedNotSubmitted: true, reason: held.reason, racePaused: true });
      if (!this._allowed(order)) return finish({ status: "failed", confirmedNotSubmitted: true, reason: "scan_unavailable" });
      // 发单前不再阻塞等待读取自己账单基线，直接发单提速；实投显示由独立的只读扫描定时刷新。
      if (!this._allowed(order)) return finish({ status: "failed", confirmedNotSubmitted: true, reason: "scan_unavailable" });
      result = await this.sendOrder(order, { canSubmit: () => this._allowed(order) && !this.raceHolds.has(this._raceKey(order)),
        deliveryOnly: true, onDispatched: () => context.recordDispatch("sent"),
        onSiteOutcome: (late) => this._reportSiteOutcome(order, context, late) });
      if (["unknown", "failed"].includes(result?.status)) {
        this._reportSiteOutcome(order, context, result);
      }
      if (result?.confirmedNotSubmitted !== true) {
        const saved = context.recordDispatch(result?.deliveryStatus === "sent" ? "sent" : "uncertain");
        result = { ok: true, ...saved.outcome, operationKey: businessOrder.operationKey };
        this._scheduleAmountPoll();
      } else this._holdRejectedRace(order, result);
    } catch (_) {
      try {
        const saved = context.recordDispatch("uncertain");
        result = { ok: true, ...saved.outcome, operationKey: businessOrder.operationKey };
        this._scheduleAmountPoll();
      } catch (_) { result = { ok: false, status: "unknown", reason: "submission_storage_unavailable" }; }
    }
    return finish(result);
  }

  async submit(params = {}) {
    const run = this.runs.get(params.planName);
    if (!run || !params.runToken || run.runToken !== params.runToken || !this.canRun() || this.closed) {
      return { ok: false, status: "cancelled", reason: "plan_not_running" };
    }
    if (typeof params.operationKey !== "string" || !params.operationKey.trim() || params.operationKey.length > 2048) {
      return { ok: false, status: "cancelled", reason: "operation_identity_required" };
    }
    if (params.limits !== undefined && (!Array.isArray(params.limits) || params.limits.some((value) =>
      !["string", "number"].includes(typeof value) || String(value).trim() === ""
      || !Number.isFinite(Number(value)) || Number(value) < 0))) {
      return { ok: false, status: "cancelled", reason: "invalid_rule_parameters" };
    }
    // Allowlisted business fields only: no password, PIN, Cookie or login material in the journal.
    let origin;
    try { origin = new URL(params.url).origin; }
    catch (_) { return { ok: false, status: "cancelled", reason: "plan_identity_mismatch" }; }
    const order = {
      planName: params.planName, operationKey: params.operationKey,
      url: origin, username: params.username, targetMember: params.targetMember,
      race: String(params.race || ""), play: String(params.play || ""),
      horses: Array.isArray(params.horses) ? params.horses.map(String) : [],
      amount: Number(params.amount), reverse: Boolean(params.reverse),
      discount: Number(params.discount ?? 100), raceType: params.raceType || "3H",
      limits: Array.isArray(params.limits) ? params.limits.map(Number) : [],
      raceDate: params.raceDate || "", venue: params.venue || "",
    };
    if (!Number.isSafeInteger(order.amount) || order.amount < 10 || order.amount % 10 !== 0
      || !order.horses.length || !order.race || !order.play || !Number.isFinite(order.discount) || order.discount <= 0) {
      return { ok: false, status: "cancelled", reason: "invalid_order_fields" };
    }
    const held = this.raceHolds.get(this._raceKey(order));
    if (held) return { ok: false, status: "failed", confirmedNotSubmitted: true, reason: held.reason, racePaused: true };
    if (!this.validateSource({ ...order, scanToken: params.scanToken })) {
      return { ok: false, status: "cancelled", reason: "scan_unavailable" };
    }
    const rules = this._rules({ ...order, scanToken: params.scanToken });
    if (!rules.ok) {
      this.ruleDenials.delete(JSON.stringify([order.planName, order.operationKey]));
      if (this.pauseOnConfirmation && CONFIG_PAUSE_RULE_REASONS.has(String(rules.reason || ""))) {
        this.pause(order.planName, params.runToken, rules.reason);
      }
      return { ok: false, status: "cancelled", reason: rules.reason };
    }
    // Source and rules were checked above without yielding. Only the running
    // identity remains here; queued and final transport checks still use _allowed.
    if (!this._identityAllowed({ ...order, runToken: params.runToken, scanToken: params.scanToken })) {
      if (this.pauseOnConfirmation) this.pause(order.planName, params.runToken, "plan_identity_mismatch");
      return { ok: false, status: "cancelled", reason: "plan_identity_mismatch" };
    }
    if (this.followSessionVersion) {
      const currentOrder = { ...order, runToken: params.runToken, scanToken: params.scanToken || "" };
      const recoveryError = await this._checkRecovery(currentOrder, run).catch(() => "recovery_unavailable");
      if (recoveryError || !this._allowed(currentOrder)) {
        this.ruleDenials.delete(JSON.stringify([order.planName, order.operationKey]));
        if (recoveryError === "race_closed") {
          return { ok: false, status: "failed", confirmedNotSubmitted: true, reason: "race_closed", racePaused: true };
        }
        return { ok: false, status: "cancelled", reason: recoveryError || "scan_unavailable" };
      }
    }
    if (this.queue.inFlightPlans.has(order.planName) && !this.queue.planAccounts.has(order.planName)) {
      return { ok: false, status: "cancelled", reason: "scan_unavailable" };
    }
    const attached = this.queue.attachPlan(order.planName, run.accountKey);
    if (!attached.attached) {
      if (this.pauseOnConfirmation) this.pause(order.planName, params.runToken, "confirmation_pending");
      return { ok: false, status: "unknown", reason: attached.reason };
    }
    // A verified unsent attempt may be recalculated from a new scan, never replayed blindly.
    let previous;
    try { previous = this.queue.journal.get(order.planName, order.operationKey); }
    catch (_) {
      if (this.pauseOnConfirmation) this.pause(order.planName, params.runToken, "confirmation_pending");
      return { ok: false, status: "unknown", reason: "submission_storage_unavailable" };
    }
    if (previous?.outcome.status === "failed" && previous.outcome.confirmedNotSubmitted
      && !["stale_pending_expired", "race_passed_cleared", "race_closed_cleared", "past_date_cleared"].includes(previous.outcome.reason)) {
      if (previous.outcome.reason === "reconciled_absent") {
        order.operationKey += "/review-retry";
      } else if (params.scanToken) {
        order.operationKey += `/confirmed-unsent/${params.scanToken}`;
      }
    }
    let outcome;
    const identity = JSON.stringify([order.planName, order.operationKey]);
    this.awaitingResults.add(identity);
    try { outcome = await this.queue.enqueue(order.planName, order.operationKey, order, { runToken: params.runToken, scanToken: params.scanToken || "" }); }
    catch (_) { outcome = { status: "unknown", reason: "submission_storage_unavailable" }; }
    this.awaitingResults.delete(identity);
    const detail = this.results.get(identity) || {};
    this.results.delete(identity);
    const denial = this.ruleDenials.get(identity);
    this.ruleDenials.delete(identity);
    if (this.followSessionVersion && this.runs.get(order.planName) === run
        && [detail.reason, detail.error].some(reason => ["session_expired", "session_not_found", "cookie_not_found"].includes(reason))) {
      run.recovery = new Map();
    }
    if (denial && !["submitted", "hanging", "unknown"].includes(outcome.status)) {
      if (this.pauseOnConfirmation && CONFIG_PAUSE_RULE_REASONS.has(String(denial))) {
        this.pause(order.planName, params.runToken, denial);
      }
      return { ...detail, ...outcome, ok: false, status: "cancelled", reason: denial };
    }
    if (!this.pauseOnConfirmation && outcome.reason === "confirmation_pending") {
      return { ...outcome, ok: false, status: "skipped" };
    }
    if (outcome.status === "unknown" || ["confirmation_pending", "submission_storage_unavailable"].includes(outcome.reason)) {
      if (this.pauseOnConfirmation) {
        this.pause(order.planName, params.runToken, "confirmation_pending");
      } else if (outcome.status === "unknown" && outcome.reason !== "submission_storage_unavailable") {
        this._reviewPending({ ...order, runToken: params.runToken }, order);
      }
      return { ...detail, ...outcome, ok: false, status: "unknown", reason: outcome.reason || detail.reason || "confirmation_pending" };
    }
    const stillAuthorized = this.runs.get(order.planName)?.runToken === params.runToken && this.canRun() && !this.closed;
    const waitingForScan = stillAuthorized && (["page_not_ready", "plan_paused", "plan_not_running", "session_invalidated"].includes(outcome.reason)
      || detail.reason === "scan_unavailable" || (detail.reason === "plan_not_running" && detail.confirmedNotSubmitted === true));
    return { ...detail, ...outcome, ...(waitingForScan ? { status: "cancelled", reason: "scan_unavailable" } : {}),
      ok: ["submitted", "hanging"].includes(outcome.status) };
  }

  close() {
    this.closed = true;
    clearInterval(this.amountPollTimer);
    clearTimeout(this.amountPollSoon);
    this.amountPollAgain = false;
    this.pauseAll("app_closing");
    this.queue.close(); // Keep the journal open for late results; prepared records survive process exit.
  }
}

module.exports = { FollowExecutionController };
