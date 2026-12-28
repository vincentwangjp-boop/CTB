"use strict";

const { DomainValidationError, isPlainObject, validatePlan } = require("./model");

const STATUS = Object.freeze({ STOPPED: "STOPPED", RUNNING: "RUNNING", RECONNECTING: "RECONNECTING", PAUSED: "PAUSED", CLOSED: "CLOSED" });
const MAX_PART_PER_ORDER = 50000;
const WEBSITE_MAX_TOTAL = 200000;
const MIN_UNIT = 10;

function validation(code, message) { throw new DomainValidationError(code, message); }

function timeValue(value, field) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) validation("invalid_time", `${field} must be a finite non-negative number`);
  return value;
}

function recordIdValue(value) {
  if (typeof value !== "string" || value.trim() === "") validation("missing_stable_record_id", "each source record requires a caller-provided stable recordId");
  return value.trim();
}

function sourceKeyValue(value) {
  if (typeof value !== "string" || value.trim() === "") validation("missing_source_key", "sourceKey must identify the subaccount and member");
  return value.trim();
}

function identityValue(identity) {
  if (!isPlainObject(identity)) validation("invalid_type", "transaction identity must be an object");
  const sourceKey = sourceKeyValue(identity.sourceKey);
  const recordId = recordIdValue(identity.recordId);
  return { sourceKey, recordId, key: JSON.stringify([sourceKey, recordId]) };
}

function recordsValue(records) {
  if (!Array.isArray(records)) validation("invalid_type", "records must be an array");
  const seen = new Set();
  return records.filter((record) => {
    if (!isPlainObject(record)) validation("invalid_type", "record must be an object");
    // The site adapter must positively identify an unsettled trade in an open race.
    return record.fromUnsettled === true && record.raceOpen === true;
  }).map((record) => {
    const recordId = recordIdValue(record.recordId);
    if (seen.has(recordId)) validation("duplicate_record_id", `duplicate recordId ${recordId} in one scan`);
    seen.add(recordId);
    return { ...record, recordId };
  });
}

function orderValue(order) {
  if (!isPlainObject(order)) validation("invalid_type", "split order must be an object");
  for (const side of ["w", "p"]) {
    const value = order[side];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value % MIN_UNIT !== 0 || value > MAX_PART_PER_ORDER) {
      validation("invalid_split_order", `order.${side} must be a safe non-negative multiple of 10 at most 50000`);
    }
  }
  if (order.w === 0 && order.p === 0) validation("invalid_split_order", "split order cannot be empty");
  return { w: order.w, p: order.p };
}

function ordersValue(orders) {
  if (!Array.isArray(orders) || orders.length === 0) validation("invalid_split_orders", "split orders cannot be empty");
  if (orders.length > WEBSITE_MAX_TOTAL / MIN_UNIT) validation("invalid_split_orders", "split order count exceeds the finite safety bound");
  const normalized = orders.map(orderValue);
  const total = normalized.reduce((sum, order) => sum + order.w + order.p, 0);
  if (!Number.isSafeInteger(total) || total > WEBSITE_MAX_TOTAL) validation("invalid_split_orders", "source W/P total cannot exceed 200000");
  return normalized;
}

class FollowBetStateMachine {
  constructor({ plan, intervalMs = 3000, now = () => Date.now() } = {}) {
    this.plan = validatePlan(plan);
    if (typeof intervalMs !== "number" || !Number.isFinite(intervalMs) || intervalMs <= 0) validation("invalid_interval", "intervalMs must be a finite positive number");
    if (typeof now !== "function") validation("invalid_type", "now must be a function");
    this.intervalMs = intervalMs;
    this.now = now;
    this.status = STATUS.STOPPED;
    this.networkOnline = true;
    this.seenRecords = new Map();
    this.nextPollAt = null;
    this.nextReconnectAt = null;
    this.transactions = new Map();
    this.submitted = [];
    this.unknown = [];
    this.failures = [];
    this.lastValidProfitLoss = null;
    this.profitLossAvailable = false;
  }

  snapshot() {
    return {
      planId: this.plan.id,
      status: this.status,
      networkOnline: this.networkOnline,
      nextPollAt: this.nextPollAt,
      nextReconnectAt: this.nextReconnectAt,
      pendingSubmissionCount: [...this.transactions.values()].filter((tx) => tx.phase === "queued" || tx.phase === "in_flight").length,
      submitted: this.submitted.slice(),
      unknown: this.unknown.slice(),
      awaitingConfirmation: [...this.transactions.values()].some((tx) => tx.phase === "unknown" || tx.phase === "in_flight"),
      failures: this.failures.slice(),
      profitLoss: this.lastValidProfitLoss,
      profitLossAvailable: this.profitLossAvailable,
    };
  }

  start(at = this.now()) {
    timeValue(at, "at");
    if (this.status === STATUS.CLOSED) validation("closed", "closed plan cannot be started");
    if (this.status !== STATUS.STOPPED && this.status !== STATUS.PAUSED) validation("invalid_transition", "only a stopped or paused plan can be started");
    if (this.snapshot().awaitingConfirmation) validation("confirmation_pending", "pending results must be reconciled before restart");
    this.status = this.networkOnline ? STATUS.RUNNING : STATUS.RECONNECTING;
    this.seenRecords.clear();
    this.cancelPending("cancelled");
    this.nextPollAt = this.networkOnline ? at : null;
    this.nextReconnectAt = this.networkOnline ? null : at + this.intervalMs;
    return this.snapshot();
  }

  cancelPending(status) {
    for (const tx of this.transactions.values()) {
      if (tx.phase === "queued") tx.phase = status;
      // Already dispatched work cannot be cancelled. Keep its token for late receipts.
      if (tx.phase === "in_flight" || tx.phase === "unknown") tx.cancelRemaining = true;
    }
  }

  pause() {
    if (this.status !== STATUS.CLOSED) this.status = STATUS.PAUSED;
    this.nextPollAt = null;
    this.nextReconnectAt = null;
    this.cancelPending("cancelled");
    return this.snapshot();
  }

  close() {
    this.status = STATUS.CLOSED;
    this.nextPollAt = null;
    this.nextReconnectAt = null;
    this.cancelPending("cancelled");
    return this.snapshot();
  }

  setNetwork(online, at = this.now()) {
    if (typeof online !== "boolean") validation("invalid_type", "online must be boolean");
    timeValue(at, "at");
    this.networkOnline = online;
    if (!online && (this.status === STATUS.RUNNING || this.status === STATUS.RECONNECTING)) {
      this.status = STATUS.RECONNECTING;
      this.nextPollAt = null;
      this.nextReconnectAt = at + this.intervalMs;
      this.seenRecords.clear();
      this.cancelPending("cancelled");
    } else if (online && this.status === STATUS.RECONNECTING) {
      this.status = this.snapshot().awaitingConfirmation ? STATUS.PAUSED : STATUS.RUNNING;
      this.nextReconnectAt = null;
      this.nextPollAt = this.status === STATUS.RUNNING ? at : null;
      this.seenRecords.clear();
    }
    return this.snapshot();
  }

  tick(at = this.now()) {
    timeValue(at, "at");
    if (this.status === STATUS.RECONNECTING && this.nextReconnectAt !== null && at >= this.nextReconnectAt) {
      this.nextReconnectAt = at + this.intervalMs;
      return [{ type: "reconnect", at }];
    }
    if (this.status === STATUS.RUNNING && this.nextPollAt !== null && at >= this.nextPollAt) {
      this.nextPollAt = at + this.intervalMs;
      return [{ type: "poll_metadata", at }];
    }
    return [];
  }

  scan(source, records) {
    if (!isPlainObject(source)) validation("invalid_type", "source must be an object");
    const key = sourceKeyValue(source.sourceKey);
    if (this.status !== STATUS.RUNNING || !this.networkOnline) return { accepted: false, records: [], reason: "scanning_not_available" };
    if (source.freshSnapshot !== true) return { accepted: false, records: [], reason: "stale_source_snapshot" };
    const normalized = recordsValue(records);
    if (!this.seenRecords.has(key)) this.seenRecords.set(key, new Set());
    const seen = this.seenRecords.get(key);
    const fresh = [];
    for (const record of normalized) {
      if (!seen.has(record.recordId)) {
        seen.add(record.recordId);
        fresh.push(record);
      }
    }
    return { accepted: true, records: fresh, reason: fresh.length ? "new_records" : "no_new_records" };
  }

  readProfitLoss(result) {
    if (typeof result === "number" && Number.isFinite(result)) {
      this.lastValidProfitLoss = result;
      this.profitLossAvailable = true;
      return { value: result, available: true };
    }
    this.profitLossAvailable = false;
    return { value: this.lastValidProfitLoss, available: false, reason: "profit_loss_unavailable" };
  }

  queueSplit(identity, orders) {
    const transaction = identityValue(identity);
    const normalized = ordersValue(orders);
    if (this.transactions.has(transaction.key)) return { accepted: false, reason: "duplicate_transaction" };
    if (this.status !== STATUS.RUNNING || !this.networkOnline) return { accepted: false, reason: "submission_not_available" };
    this.transactions.set(transaction.key, { ...transaction, phase: "queued", orders: normalized, nextIndex: 0, inFlight: null });
    return { accepted: true, sourceKey: transaction.sourceKey, recordId: transaction.recordId, count: normalized.length };
  }

  nextSubmission(identity, options = {}) {
    const transaction = identityValue(identity);
    if (!isPlainObject(options)) validation("invalid_type", "nextSubmission options must be an object");
    const pageReady = options.pageReady === undefined ? false : options.pageReady;
    if (typeof pageReady !== "boolean") validation("invalid_type", "pageReady must be explicitly boolean");
    const tx = this.transactions.get(transaction.key);
    if (!tx) return { available: false, reason: "no_pending_submission" };
    if (tx.phase === "in_flight") return { available: false, reason: "in_flight" };
    if (tx.phase !== "queued") return { available: false, reason: `transaction_${tx.phase}` };
    if (this.status !== STATUS.RUNNING || !this.networkOnline) return { available: false, reason: "submission_not_available" };
    if (!pageReady) return { available: false, reason: "page_not_ready" };
    const token = `${transaction.key}:${tx.nextIndex}`;
    tx.phase = "in_flight";
    tx.inFlight = { token, index: tx.nextIndex, order: { ...tx.orders[tx.nextIndex] } };
    return { available: true, sourceKey: tx.sourceKey, recordId: tx.recordId, index: tx.nextIndex, token, order: { ...tx.inFlight.order } };
  }

  submissionResult(identity, token, result) {
    const transaction = identityValue(identity);
    if (typeof token !== "string" || token === "") validation("invalid_token", "submission receipt token is required");
    const tx = this.transactions.get(transaction.key);
    if (!tx) return { accepted: false, retry: false, reason: "no_pending_submission" };
    if (!["in_flight", "unknown"].includes(tx.phase) || !tx.inFlight || tx.inFlight.token !== token) return { accepted: false, retry: false, reason: "invalid_or_late_token" };
    const wasUnknown = tx.phase === "unknown";
    const receiptId = isPlainObject(result) && typeof result.receiptId === "string" ? result.receiptId.trim() : "";
    let outcome = isPlainObject(result) ? result.status : result;
    if (!["submitted", "hanging", "failed", "unknown"].includes(outcome)) outcome = "unknown";
    // Legacy success strings and missing receipts are uncertain, never successful.
    if ((outcome === "submitted" || outcome === "hanging") && !receiptId) outcome = "unknown";
    if (wasUnknown && outcome === "failed" && (!isPlainObject(result) || result.confirmedNotSubmitted !== true)) {
      return { accepted: false, retry: false, reason: "confirmation_required" };
    }
    const index = tx.inFlight.index;
    if (outcome === "failed" || outcome === "unknown") {
      tx.phase = outcome;
      const entry = { sourceKey: tx.sourceKey, recordId: tx.recordId, index, status: outcome };
      if (outcome === "failed") {
        tx.inFlight = null;
        this.failures.push(entry);
        this.unknown = this.unknown.filter((item) => item.sourceKey !== tx.sourceKey || item.recordId !== tx.recordId);
      } else {
        if (!wasUnknown) this.unknown.push(entry);
        this.pause();
      }
      return { accepted: true, retry: false, status: outcome, remaining: 0 };
    }
    if (outcome !== "submitted" && outcome !== "hanging") validation("invalid_submission_result", "submission result must be submitted, hanging, failed, or unknown");
    this.submitted.push({ sourceKey: tx.sourceKey, recordId: tx.recordId, index, status: outcome, receiptId });
    this.unknown = this.unknown.filter((item) => item.sourceKey !== tx.sourceKey || item.recordId !== tx.recordId);
    tx.nextIndex += 1;
    tx.inFlight = null;
    if (tx.nextIndex >= tx.orders.length || tx.cancelRemaining || this.status !== STATUS.RUNNING || !this.networkOnline) {
      tx.phase = outcome;
      return { accepted: true, retry: false, status: outcome, remaining: 0 };
    }
    tx.phase = "queued";
    return { accepted: true, retry: false, status: outcome, remaining: tx.orders.length - tx.nextIndex };
  }
}

module.exports = { FollowBetStateMachine, STATUS };
