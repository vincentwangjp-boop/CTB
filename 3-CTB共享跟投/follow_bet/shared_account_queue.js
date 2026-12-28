"use strict";

const { SqliteSubmissionJournal } = require("./submission_journal");

const SUBMITTED = new Set(["submitted", "hanging"]);
const TERMINAL = new Set(["failed", "unknown"]);

function nonEmpty(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${name} must be a non-empty string`);
  return value.trim();
}

function submissionOutcome(value) {
  if (!value || typeof value !== "object") return { status: "unknown", reason: "invalid_result" };
  if (SUBMITTED.has(value.status)) {
    if (value.status === "submitted" && value.confirmationKind === "unsettled_amount"
      && Number.isSafeInteger(value.matchedCents) && (value.matchedCents > 0 || value.submissionAccepted === true && value.matchedCents === 0) && !value.receiptId) {
      return { status: "submitted", confirmationKind: "unsettled_amount", matchedCents: value.matchedCents,
        ...(value.submissionAccepted === true ? { submissionAccepted: true } : {}),
        ...(["sent", "uncertain"].includes(value.deliveryStatus) ? { deliveryStatus: value.deliveryStatus } : {}) };
    }
    const receiptId = typeof value.receiptId === "string" ? value.receiptId.trim() : "";
    if (!receiptId) return { status: "unknown", reason: "receipt_missing" };
    return { status: value.status, receiptId };
  }
  if (TERMINAL.has(value.status)) return value.status === "failed" && value.confirmedNotSubmitted === true
    ? { status: "failed", confirmedNotSubmitted: true,
      ...(["race_started", "race_closed", "insufficient_balance", "account_restricted"].includes(value.reason) ? { reason: value.reason } : {}) }
    : { status: "unknown" };
  return { status: "unknown", reason: "invalid_result" };
}

/**
 * One login and one FIFO submission lane per follow account. accountKey must
 * identify both the login origin and username. operationKey must uniquely
 * identify one split of a source transaction or fixed-order target within a
 * plan. Different plans may legitimately submit the same source transaction.
 * waitUntilReady must confirm the current page is ready without submitting.
 * The caller owns the site adapter; this module never opens a browser.
 */
class SharedFollowAccountQueue {
  constructor({ login, waitUntilReady, submit, submissionTimeoutMs = 5000, interSubmissionDelayMs, journal, pauseOnConfirmation = true } = {}) {
    if (typeof login !== "function" || typeof waitUntilReady !== "function" || typeof submit !== "function") {
      throw new TypeError("login, waitUntilReady and submit adapters are required");
    }
    this.login = login;
    this.waitUntilReady = waitUntilReady;
    this.submit = submit;
    if (!Number.isSafeInteger(submissionTimeoutMs) || submissionTimeoutMs <= 0) throw new TypeError("invalid_submission_timeout");
    this.submissionTimeoutMs = submissionTimeoutMs;
    const defaultDelay = 0;
    this.interSubmissionDelayMs = Number.isSafeInteger(interSubmissionDelayMs) && interSubmissionDelayMs >= 0 ? interSubmissionDelayMs : defaultDelay;
    this.journal = journal || new SqliteSubmissionJournal();
    this.pauseOnConfirmation = pauseOnConfirmation !== false;
    this.activeSubmissions = new Set();
    this.pendingConfirmations = new Map();
    this.inFlightPlans = new Set();
    this.blockedPlans = new Set();
    this.outcomes = new Map();
    this.accounts = new Map();
    this.planAccounts = new Map();
    this.planGenerations = new Map();
    this.closed = false;
    // Restore only uncertainty and outcomes, never running plans or queued work.
    this._restorePending();
  }

  _restorePending(plan) {
    const pending = this.journal.listPending(plan)
      .filter((item) => !this.activeSubmissions.has(JSON.stringify([item.planId, item.operationKey])));
    for (const item of pending) {
      const identity = JSON.stringify([item.planId, item.operationKey]);
      this.pendingConfirmations.set(identity, { plan: item.planId, accountKey: item.accountKey });
      if (this.pauseOnConfirmation) this.blockedPlans.add(item.planId);
    }
    return pending;
  }

  // A site adapter must look up each exact task before calling reconcile().
  getPendingConfirmations(planId) {
    return this.journal.listPending(planId);
  }

  _blockEntry(account, entry) {
    if (this.pauseOnConfirmation) this.blockedPlans.add(entry.plan);
    this.pendingConfirmations.set(entry.identity, { plan: entry.plan, accountKey: account.key });
    if (this.pauseOnConfirmation) this.pausePlan(entry.plan);
  }

  attachPlan(planId, accountKey) {
    const plan = nonEmpty(planId, "planId");
    const key = nonEmpty(accountKey, "accountKey");
    if (this.closed) throw new Error("queue_closed");
    try { this._restorePending(plan); }
    catch (_) { this.pausePlan(plan); return { attached: false, reason: "submission_storage_unavailable" }; }
    if (this.blockedPlans.has(plan) || (this.inFlightPlans.has(plan) && !this.planAccounts.has(plan))) {
      return { attached: false, reason: "confirmation_pending" };
    }
    const previous = this.planAccounts.get(plan);
    if (previous && previous !== key) throw new Error("plan_already_attached_to_another_account");
    let account = this.accounts.get(key);
    if (!account) {
      account = { key, plans: new Set(), queue: [], seenKeys: new Set(), sessionPromise: null, running: false, online: true, generation: 0 };
      this.accounts.set(key, account);
    }
    account.plans.add(plan);
    this.planAccounts.set(plan, key);
    return { attached: true, shared: account.plans.size > 1 };
  }

  enqueue(planId, operationKey, order, submitContext = {}) {
    const plan = nonEmpty(planId, "planId");
    const operation = nonEmpty(operationKey, "operationKey");
    if (this.blockedPlans.has(plan)) return Promise.resolve({ status: "cancelled", reason: "confirmation_pending" });
    const key = this.planAccounts.get(plan);
    if (!key || this.closed) return Promise.resolve({ status: "cancelled", reason: "plan_not_running" });
    const account = this.accounts.get(key);
    if (account.submissionTimedOut) return Promise.resolve({ status: "cancelled", reason: "submission_still_pending" });
    if (!account.online) return Promise.resolve({ status: "cancelled", reason: "network_offline" });
    const identity = JSON.stringify([plan, operation]);
    try {
      if (this.pauseOnConfirmation && this._restorePending(plan).length) {
        this.pausePlan(plan);
        return Promise.resolve({ status: "cancelled", reason: "confirmation_pending" });
      }
      const existing = this.journal.get(plan, operation);
      if (existing && !(typeof this.journal.isRetryableRejected === "function" && this.journal.isRetryableRejected(existing))) {
        return Promise.resolve({ status: "skipped", reason: "duplicate_operation" });
      }
    } catch (_) {
      this.pausePlan(plan);
      return Promise.resolve({ status: "cancelled", reason: "submission_storage_unavailable" });
    }
    if (account.seenKeys.has(identity)) return Promise.resolve({ status: "skipped", reason: "duplicate_operation" });
    const orderSnapshot = structuredClone(order);
    const contextSnapshot = structuredClone(submitContext);
    account.seenKeys.add(identity);
    return new Promise((resolve) => {
      account.queue.push({ plan, operation, identity, planGeneration: this.planGenerations.get(plan) || 0,
        order: orderSnapshot, submitContext: contextSnapshot, resolve });
      this._drain(account);
    });
  }

  pausePlan(planId) {
    const plan = nonEmpty(planId, "planId");
    this.planGenerations.set(plan, (this.planGenerations.get(plan) || 0) + 1);
    const key = this.planAccounts.get(plan);
    if (!key) return { paused: false };
    this.planAccounts.delete(plan);
    const account = this.accounts.get(key);
    account.plans.delete(plan);
    this._cancelQueued(account, (entry) => entry.plan === plan, "plan_paused");
    return { paused: true, otherPlansRemain: account.plans.size > 0 };
  }

  // Called only with the result of a site-adapter lookup for this exact operation.
  // Resolving uncertainty never restarts a plan or resends its old queue.
  reconcile(planId, operationKey, accountKey, result) {
    const plan = nonEmpty(planId, "planId");
    const identity = JSON.stringify([plan, nonEmpty(operationKey, "operationKey")]);
    const pending = this.pendingConfirmations.get(identity);
    if (!pending || pending.accountKey !== accountKey) return { accepted: false, reason: "unknown_operation" };
    if (this.activeSubmissions.has(identity)) return { accepted: false, reason: "submission_still_pending" };
    const outcome = submissionOutcome(result);
    if (outcome.status === "unknown" || (outcome.status === "failed" && result.confirmedNotSubmitted !== true)) {
      return { accepted: false, reason: "confirmation_required" };
    }
    try { this.journal.settle(plan, operationKey, accountKey, outcome); }
    catch (_) { return { accepted: false, reason: "submission_storage_unavailable" }; }
    this.pendingConfirmations.delete(identity);
    this.outcomes.set(JSON.stringify([accountKey, identity]), { ...outcome });
    if (![...this.pendingConfirmations.values()].some((entry) => entry.plan === plan)) this.blockedPlans.delete(plan);
    return { accepted: true, ...outcome, requiresRestart: true };
  }

  clearPendingEntries(entries = []) {
    if (!Array.isArray(entries) || !entries.length) return 0;
    const touchedPlans = new Set();
    let removed = 0;
    for (const entry of entries) {
      if (!entry?.planId || !entry?.operationKey) continue;
      const identity = JSON.stringify([entry.planId, entry.operationKey]);
      if (this.pendingConfirmations.delete(identity)) removed++;
      touchedPlans.add(entry.planId);
    }
    for (const plan of touchedPlans) {
      if (![...this.pendingConfirmations.values()].some((item) => item.plan === plan)) {
        this.blockedPlans.delete(plan);
      }
    }
    return removed;
  }

  getOutcome(planId, operationKey, accountKey) {
    const identity = JSON.stringify([planId, operationKey]);
    const outcome = this.outcomes.get(JSON.stringify([accountKey, identity]));
    if (outcome) return { ...outcome };
    const saved = this.journal.get(planId, operationKey);
    return saved?.accountKey === accountKey ? { ...saved.outcome } : null;
  }

  async _submitEntry(account, entry) {
    // Commit before the adapter can click. If storage fails, do not submit.
    try {
      const claim = this.journal.reserve(entry.plan, entry.operation, account.key, entry.order);
      if (!claim.reserved) {
        if (claim.reason === "confirmation_pending") {
          account.seenKeys.delete(entry.identity);
          this._restorePending(entry.plan);
          if (this.pauseOnConfirmation) this.pausePlan(entry.plan);
        }
        return { status: "skipped", reason: claim.reason };
      }
    } catch (_) {
      account.seenKeys.delete(entry.identity);
      this.pausePlan(entry.plan);
      return { status: "cancelled", reason: "submission_storage_unavailable" };
    }
    this.inFlightPlans.add(entry.plan);
    this.activeSubmissions.add(entry.identity);
    if (this.pauseOnConfirmation) account.pendingAdapter = true;
    let timer, timedOut = false;
    const completion = Promise.resolve()
      .then(() => {
        if (this.closed || !account.plans.has(entry.plan) || !account.online || account.generation !== entry.generation
          || (this.planGenerations.get(entry.plan) || 0) !== entry.planGeneration) {
          return { status: "failed", confirmedNotSubmitted: true };
        }
        return this.submit(entry.session, entry.order, { ...entry.submitContext, planId: entry.plan, accountKey: account.key,
          isCurrent: () => !timedOut,
          // Backend capabilities bound to the already-reserved task, never renderer parameters.
          amountConfirmation: {
            captureBaseline: (snapshot) => this.journal.captureAmountBaseline(entry.plan, entry.operation, account.key, snapshot),
            observe: (snapshot) => this.journal.observeUnsettledAmount(entry.plan, entry.operation, account.key, snapshot),
            current: () => this.journal.getAmountConfirmation(entry.plan, entry.operation),
          },
          recordDispatch: (status) => this.journal.recordRequestDispatch(entry.plan, entry.operation, account.key, status),
          recordSiteAcceptance: (result) => this.journal.recordSiteAcceptance(entry.plan, entry.operation, account.key, result),
          recordBusinessReceipt: (value) => this.journal.recordBusinessReceipt(entry.plan, entry.operation, account.key, value),
        });
      })
      .then(submissionOutcome, () => ({ status: "unknown", reason: "submission_interrupted" }))
      .finally(() => {
        if (this.pauseOnConfirmation) { account.pendingAdapter = false; account.submissionTimedOut = false; }
        this.activeSubmissions.delete(entry.identity);
      });
    let outcome;
    try {
      outcome = await Promise.race([completion, new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve({ status: "unknown", reason: "submission_timeout" });
        }, this.submissionTimeoutMs);
      })]);
    } finally {
      clearTimeout(timer);
      this.inFlightPlans.delete(entry.plan);
    }
    this.outcomes.set(JSON.stringify([account.key, entry.identity]), { ...outcome });
    if (account.pendingAdapter) account.submissionTimedOut = true;
    let storageFailed = false;
    try { this.journal.settle(entry.plan, entry.operation, account.key, outcome); }
    catch (_) {
      // The prepared record is still durable. Even a known receipt must be saved
      // successfully before the plan is allowed to place another bet.
      this._blockEntry(account, entry);
      storageFailed = true;
    }
    if (!storageFailed && outcome.status === "failed" && outcome.confirmedNotSubmitted === true) {
      // 网站明确拒单且确认一分钱未投进去，释放内存占位，账号解限/充值/调额后允许重试；已提交或待确认的单绝不释放
      account.seenKeys.delete(entry.identity);
    }
    if (outcome.status === "unknown" || storageFailed) {
      this._blockEntry(account, entry);
      // The adapter may complete after our timeout, including after manual pause/close.
      // Keep that receipt and stay paused; never launch another submission here.
      completion.then((late) => {
        if (late.status !== "unknown") {
          const [, operation] = JSON.parse(entry.identity);
          this.reconcile(entry.plan, operation, account.key, late);
        }
      });
    }
    return storageFailed ? { status: "unknown", reason: "submission_storage_unavailable" } : outcome;
  }

  setNetwork(accountKey, online) {
    const key = nonEmpty(accountKey, "accountKey");
    if (typeof online !== "boolean") throw new TypeError("online must be boolean");
    const account = this.accounts.get(key);
    if (!account) return false;
    account.online = online;
    if (!online) {
      account.generation++;
      account.sessionPromise = null;
      this._cancelQueued(account, () => true, "network_offline");
    }
    return true;
  }

  close() {
    this.closed = true;
    this.planAccounts.clear();
    for (const account of this.accounts.values()) {
      account.plans.clear();
      this._cancelQueued(account, () => true, "queue_closed");
    }
  }

  _cancelQueued(account, predicate, reason) {
    const remaining = [];
    for (const entry of account.queue) {
      if (predicate(entry)) {
        account.seenKeys.delete(entry.identity);
        entry.resolve({ status: "cancelled", reason });
      }
      else remaining.push(entry);
    }
    account.queue = remaining;
  }

  _session(account) {
    if (!account.sessionPromise) {
      const pending = Promise.resolve()
        .then(() => this.login(account.key))
        .then((session) => {
          if (!session) throw new Error("login_not_confirmed");
          return session;
        })
        .catch((error) => {
          if (account.sessionPromise === pending) account.sessionPromise = null;
          throw error;
        });
      account.sessionPromise = pending;
    }
    return account.sessionPromise;
  }

  async _drain(account) {
    if (account.running) return;
    account.running = true;
    try {
      while (account.queue.length) {
        const entry = account.queue.shift();
        if (this.closed || !account.plans.has(entry.plan) || !account.online
          || (this.planGenerations.get(entry.plan) || 0) !== entry.planGeneration) {
          account.seenKeys.delete(entry.identity);
          entry.resolve({ status: "cancelled", reason: "plan_not_running" });
          continue;
        }
        let session;
        const generation = account.generation;
        try {
          session = await this._session(account);
        } catch (_) {
          account.seenKeys.delete(entry.identity);
          entry.resolve({ status: "failed", reason: "login_failed" });
          this._cancelQueued(account, () => true, "login_failed");
          break;
        }
        if (this.closed || !account.plans.has(entry.plan) || !account.online || account.generation !== generation
          || (this.planGenerations.get(entry.plan) || 0) !== entry.planGeneration) {
          account.seenKeys.delete(entry.identity);
          entry.resolve({ status: "cancelled", reason: account.generation !== generation ? "session_invalidated" : "plan_not_running" });
          continue;
        }
        let ready = false;
        try {
          ready = await this.waitUntilReady(session, { planId: entry.plan, accountKey: account.key,
            order: entry.order, submitContext: entry.submitContext });
        } catch (_) {}
        if (ready !== true || this.closed || !account.plans.has(entry.plan) || !account.online || account.generation !== generation
          || (this.planGenerations.get(entry.plan) || 0) !== entry.planGeneration) {
          account.seenKeys.delete(entry.identity);
          entry.resolve({ status: "cancelled", reason: ready !== true ? "page_not_ready" : "plan_not_running" });
          if (ready !== true && this.pauseOnConfirmation) {
            // This check includes plan-specific source/rule/stop state. Its
            // failure cannot invalidate another plan or the shared login.
            this._cancelQueued(account, (queued) => queued.plan === entry.plan, "page_not_ready");
          }
          continue;
        }
        entry.session = session;
        entry.generation = generation;
        entry.resolve(await this._submitEntry(account, entry));
        if (account.pendingAdapter) {
          this._cancelQueued(account, () => true, "submission_still_pending");
          break;
        }
        if (account.queue.length > 0 && !this.closed && this.interSubmissionDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.interSubmissionDelayMs));
        }
      }
    } finally {
      account.running = false;
    }
  }
}

module.exports = { SharedFollowAccountQueue };
