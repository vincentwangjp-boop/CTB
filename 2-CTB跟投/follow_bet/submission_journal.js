"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { validateBusinessReceipt } = require("../electron/business_receipt");
const { captureBaseline, assessIncrement, orderIdentity, validateMatchedEvidence, workingRows } = require("./unsettled_confirmation");
const { venueKey } = require("../renderer/modules/follow_rules");

const DEFAULT_PATH = path.join(__dirname, "..", "data", "follow_submissions.db");
const PENDING = new Set(["prepared", "unknown"]);
const SITE_REASONS = new Set(["race_started", "race_closed", "insufficient_balance", "account_restricted", "site_rejected",
  "limit_exceeded", "quota_insufficient", "invalid_horse", "invalid_combination", "invalid_parameters",
  "http_status_unconfirmed", "session_expired", "receipt_unconfirmed", "empty_response", "response_incomplete",
  "response_too_large", "network_error", "timeout", "build_error", "submission_storage_unavailable", "business_receipt_unavailable",
  "receipt_callback_missing", "receipt_script_incomplete", "receipt_callback_structure", "receipt_multiple_callbacks",
  "receipt_channel_mismatch", "receipt_error_unrecognized", "receipt_notice_unrecognized", "receipt_text_unrecognized",
  "submit_too_fast"]);

function identifier(value) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError("invalid_submission_identity");
  return value.trim();
}

function orderJson(order) {
  // Store business tasks, never browser sessions or authentication material.
  const json = JSON.stringify(order, (key, value) => {
    if (/^(password|passwd|pwd|pin(?:code)?|cookies?|(?:access|refresh|session)?token|authorization|captcha(?:text)?|valid|session|headers|credentials)$/i.test(key.replace(/[_-]/g, ""))) {
      throw new TypeError("authentication_field_in_order");
    }
    if (typeof value === "bigint" || typeof value === "function" || typeof value === "undefined"
      || (typeof value === "number" && !Number.isFinite(value))) throw new TypeError("invalid_order_snapshot");
    return value;
  });
  if (!json || Buffer.byteLength(json, "utf8") > 65536) throw new TypeError("invalid_order_snapshot");
  return json;
}

function record(row) {
  if (!row) return null;
  const outcome = { status: PENDING.has(row.state) ? "unknown" : row.state };
  if (row.receipt_id) outcome.receiptId = row.receipt_id;
  if (row.reason) outcome.reason = row.reason;
  if (row.confirmed_not_submitted) outcome.confirmedNotSubmitted = true;
  if (row.state === "prepared") outcome.reason = "recovery_confirmation_required";
  return { planId: row.plan_id, operationKey: row.operation_key, accountKey: row.account_key,
    order: JSON.parse(row.order_json), state: row.state, outcome,
    createdAt: row.created_at, updatedAt: row.updated_at };
}

// Read a task and its evidence in one SQLite snapshot. The single-key anchor
// also exposes orphaned acceptance/finalization proofs instead of hiding them.
function entryReadSql(single) {
  const key = single ? "k" : "s";
  return `SELECT s.*, f.matched_cents AS final_matched_cents,
    a.proof_json AS acceptance_json, c.account_key AS confirmation_account,
    c.baseline_json AS confirmation_baseline, c.progress_json AS confirmation_progress,
    w.proof_json AS working_json
    FROM ${single ? `(SELECT ? AS plan_id, ? AS operation_key) AS k
      LEFT JOIN follow_submissions s ON s.plan_id=k.plan_id AND s.operation_key=k.operation_key` : "follow_submissions s"}
    LEFT JOIN follow_amount_finalizations f ON f.plan_id=${key}.plan_id AND f.operation_key=${key}.operation_key
    LEFT JOIN follow_submission_acceptances a ON a.plan_id=${key}.plan_id AND a.operation_key=${key}.operation_key
    LEFT JOIN follow_amount_confirmations c ON c.plan_id=${key}.plan_id AND c.operation_key=${key}.operation_key
    LEFT JOIN follow_working_observations w ON w.plan_id=${key}.plan_id AND w.operation_key=${key}.operation_key
    ${single ? "" : "ORDER BY s.plan_id, s.operation_key"}`;
}

/** Durable write-ahead journal. A prepared task may already have reached the site.
 * No automatic replay, deletion or expiry; pending records survive race settlement.
 * operationKey must include a stable source/date identity, not a reusable row index.
 */
class SqliteSubmissionJournal {
  constructor({ path: databasePath = DEFAULT_PATH, pauseOnConfirmation = true } = {}) {
    this.path = databasePath === ":memory:" ? databasePath : path.resolve(databasePath);
    this.pauseOnConfirmation = pauseOnConfirmation !== false;
    if (this.path !== ":memory:") {
      fs.mkdirSync(path.dirname(this.path), { recursive: true, mode: 0o700 });
      const fd = fs.openSync(this.path, "a", 0o600);
      fs.closeSync(fd);
      fs.chmodSync(this.path, 0o600);
    }
    this.db = new DatabaseSync(this.path);
    try {
      this.db.exec(`PRAGMA busy_timeout=5000;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS follow_submissions (
          plan_id TEXT NOT NULL, operation_key TEXT NOT NULL, account_key TEXT NOT NULL,
          order_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('prepared','unknown','submitted','hanging','failed')),
          receipt_id TEXT, reason TEXT, confirmed_not_submitted INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          PRIMARY KEY(plan_id, operation_key),
          CHECK(state NOT IN ('submitted','hanging') OR (receipt_id IS NOT NULL AND length(trim(receipt_id)) > 0)),
          CHECK(state != 'failed' OR confirmed_not_submitted = 1)
        );
        CREATE INDEX IF NOT EXISTS follow_submissions_pending ON follow_submissions(plan_id, state);
        CREATE INDEX IF NOT EXISTS follow_submissions_account_pending ON follow_submissions(account_key, state);
        CREATE TABLE IF NOT EXISTS follow_amount_confirmations (
          plan_id TEXT NOT NULL, operation_key TEXT NOT NULL, account_key TEXT NOT NULL,
          baseline_json TEXT NOT NULL, progress_json TEXT, updated_at TEXT NOT NULL,
          PRIMARY KEY(plan_id, operation_key)
        );
        CREATE INDEX IF NOT EXISTS follow_amount_account ON follow_amount_confirmations(account_key);
        CREATE TABLE IF NOT EXISTS follow_amount_finalizations (
          plan_id TEXT NOT NULL, operation_key TEXT NOT NULL, matched_cents INTEGER NOT NULL CHECK(matched_cents>0),
          finalized_at TEXT NOT NULL, PRIMARY KEY(plan_id,operation_key)
        );
        CREATE TABLE IF NOT EXISTS follow_submission_acceptances (
          plan_id TEXT NOT NULL, operation_key TEXT NOT NULL, proof_json TEXT NOT NULL,
          accepted_at TEXT NOT NULL, PRIMARY KEY(plan_id,operation_key)
        );
        CREATE TABLE IF NOT EXISTS follow_working_observations (
          plan_id TEXT NOT NULL, operation_key TEXT NOT NULL, proof_json TEXT NOT NULL,
          PRIMARY KEY(plan_id,operation_key)
        );
        CREATE TABLE IF NOT EXISTS follow_site_outcomes (
          plan_id TEXT NOT NULL, operation_key TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('submitted','failed','unknown')),
          reason TEXT NOT NULL, http_status INTEGER, observed_at INTEGER NOT NULL,
          PRIMARY KEY(plan_id,operation_key)
        );
        CREATE TABLE IF NOT EXISTS follow_business_receipts (
          plan_id TEXT NOT NULL, operation_key TEXT NOT NULL, phase TEXT NOT NULL,
          receipt_json TEXT NOT NULL, received_at INTEGER NOT NULL,
          PRIMARY KEY(plan_id,operation_key,phase)
        );
        CREATE TABLE IF NOT EXISTS follow_acceptance_verified (
          plan_id TEXT NOT NULL, operation_key TEXT NOT NULL,
          verified_at TEXT NOT NULL,
          PRIMARY KEY(plan_id,operation_key)
        );`);
    } catch (_) { this.db.close(); throw new Error("submission_storage_unavailable"); }
  }

  get(planId, operationKey) {
    return this.#restoreEntry(this.db.prepare(entryReadSql(true))
      .get(identifier(planId), identifier(operationKey)));
  }

  #restoreEntry(row) {
    const entry = row?.plan_id == null ? null : record(row);
    const final = row.final_matched_cents;
    const acceptance = row.acceptance_json;
    // Parse confirmation data only when a proof needs it, as in the original
    // per-task reader. An unresolved task never acquires accepted allowance.
    const confirmation = () => row.confirmation_baseline === null ? null : {
      accountKey: row.confirmation_account, baseline: JSON.parse(row.confirmation_baseline),
      progress: row.confirmation_progress ? JSON.parse(row.confirmation_progress) : null };
    if (final !== null) {
      if (!entry || !PENDING.has(entry.state)) throw new Error("settlement_conflict");
      const evidence = confirmation();
      const verified = validateMatchedEvidence({ order: entry.order, ...evidence });
      if (!verified.complete || verified.matchedCents !== final) throw new Error("settlement_conflict");
      entry.state = "submitted";
      entry.outcome = { status: "submitted", confirmationKind: "unsettled_amount", matchedCents: final };
    }
    if (acceptance !== null) {
      if (!entry) throw new Error("settlement_conflict");
      const proof = JSON.parse(acceptance), evidence = confirmation();
      this._verifyAcceptance(entry.order, evidence, proof);
      entry.state = "submitted";
      entry.outcome = { status: "submitted", confirmationKind: "unsettled_amount", submissionAccepted: true,
        matchedCents: evidence?.progress?.matchedCents || 0,
        ...(proof.kind === "request_dispatch" ? { deliveryStatus: proof.deliveryStatus } : {}),
        ...(proof.kind === "site_reply" ? { siteAccepted: true } : {}) };
      if (row.working_json !== null) entry.outcome.waitingCents = JSON.parse(row.working_json).rows.reduce((sum, row) => sum + row.cents, 0);
    }
    return entry;
  }

  listPending(planId, accountKey) {
    const filters = [], params = [];
    if (planId !== undefined) { filters.push(" AND s.plan_id=?"); params.push(identifier(planId)); }
    if (accountKey !== undefined) { filters.push(" AND s.account_key=?"); params.push(identifier(accountKey)); }
    const statement = this.db.prepare(`SELECT s.* FROM follow_submissions AS s WHERE s.state IN ('prepared','unknown')
      AND NOT EXISTS (SELECT 1 FROM follow_amount_finalizations f WHERE f.plan_id=s.plan_id AND f.operation_key=s.operation_key)
      AND NOT EXISTS (SELECT 1 FROM follow_submission_acceptances a WHERE a.plan_id=s.plan_id AND a.operation_key=s.operation_key)
      ${filters.join("")} ORDER BY s.created_at, s.plan_id, s.operation_key`);
    return statement.all(...params).map(record);
  }

  // Main-process website adapters only; never accept these snapshots from renderer IPC.
  recordRequestDispatch(planId, operationKey, accountKey, deliveryStatus) {
    if (!["sent", "uncertain"].includes(deliveryStatus)) throw new TypeError("invalid_dispatch_status");
    const entry = this.get(planId, operationKey);
    if (!entry || entry.accountKey !== identifier(accountKey)) throw new Error("unknown_operation");
    if (entry.outcome.submissionAccepted) return entry;
    if (!PENDING.has(entry.state)) throw new Error("settlement_conflict");
    orderIdentity(entry.order);
    this.db.prepare(`INSERT INTO follow_submission_acceptances VALUES (?,?,?,?)
      ON CONFLICT(plan_id,operation_key) DO NOTHING`).run(planId, operationKey,
        orderJson({ kind: "request_dispatch", deliveryStatus, dispatchedAt: Date.now() }), new Date().toISOString());
    return this.get(planId, operationKey);
  }

  // Only the trusted transport adapter can call this for its reserved request.
  // Keep website acceptance separate from both socket dispatch and actual fills.
  recordSiteAcceptance(planId, operationKey, accountKey, result) {
    const receipt = typeof result?.receiptId === "string" ? result.receiptId.trim() : "";
    const numbered = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(receipt) && !/^0+$/.test(receipt);
    if (result?.ok !== true || result.status !== "submitted" || result.httpStatus !== 200
      || !(result.acceptanceKind === "site_notice" || numbered && result.receiptStatus === "accepted")) throw new Error("confirmation_required");
    const entry = this.get(planId, operationKey);
    if (!entry || entry.accountKey !== identifier(accountKey)) throw new Error("unknown_operation");
    if (entry.outcome.submissionAccepted) return entry;
    if (!PENDING.has(entry.state)) throw new Error("settlement_conflict");
    const proof = { kind: "site_reply", acceptanceKind: numbered ? "receipt" : "site_notice", acceptedAt: Date.now(),
      ...(numbered ? { siteReceiptId: receipt } : {}) };
    this._verifyAcceptance(entry.order, null, proof);
    this.db.prepare(`INSERT INTO follow_submission_acceptances VALUES (?,?,?,?)
      ON CONFLICT(plan_id,operation_key) DO NOTHING`).run(planId, operationKey, orderJson(proof), new Date().toISOString());
    return this.get(planId, operationKey);
  }

  // Diagnostic-only: never settle a task, release allowance or manufacture an
  // actual fill. Tie the first terminal response to its immutable stored order.
  recordSiteOutcome(planId, operationKey, accountKey, result) {
    const entry = this.get(planId, operationKey);
    if (!entry || entry.accountKey !== identifier(accountKey)) throw new Error("unknown_operation");
    if (!["submitted", "failed", "unknown"].includes(result?.status)) throw new TypeError("invalid_site_outcome");
    const reason = SITE_REASONS.has(result.diagnosticReason) ? result.diagnosticReason
      : SITE_REASONS.has(result.reason) ? result.reason
      : result.status === "submitted" ? "reply_accepted" : "reply_unclassified";
    const httpStatus = Number.isInteger(result.httpStatus) && result.httpStatus >= 100 && result.httpStatus <= 599
      ? result.httpStatus : null;
    const inserted = this.db.prepare(`INSERT INTO follow_site_outcomes VALUES (?,?,?,?,?,?)
      ON CONFLICT(plan_id,operation_key) DO NOTHING`).run(identifier(planId), identifier(operationKey),
        result.status, reason, httpStatus, Date.now());
    return { recorded: inserted.changes === 1, ...this.getSiteOutcome(planId, operationKey) };
  }

  getSiteOutcome(planId, operationKey) {
    const row = this.db.prepare("SELECT status,reason,http_status,observed_at FROM follow_site_outcomes WHERE plan_id=? AND operation_key=?")
      .get(identifier(planId), identifier(operationKey));
    return row ? { status: row.status, reason: row.reason, httpStatus: row.http_status, observedAt: row.observed_at } : null;
  }

  // Sanitized business evidence is neither an acceptance proof nor a fill.
  recordBusinessReceipt(planId, operationKey, accountKey, evidence) {
    const entry = this.get(planId, operationKey), safe = validateBusinessReceipt(evidence);
    if (!entry || entry.accountKey !== identifier(accountKey) || new URL(entry.order.url).origin !== safe.origin) throw Error("unknown_operation");
    const inserted = this.db.prepare(`INSERT INTO follow_business_receipts VALUES (?,?,?,?,?)
      ON CONFLICT(plan_id,operation_key,phase) DO NOTHING`).run(identifier(planId), identifier(operationKey), safe.phase,
        JSON.stringify(safe), safe.receivedAt);
    return { recorded: inserted.changes === 1 };
  }

  getBusinessReceipts(planId, operationKey) {
    return this.db.prepare("SELECT receipt_json FROM follow_business_receipts WHERE plan_id=? AND operation_key=? ORDER BY received_at,phase")
      .all(identifier(planId),identifier(operationKey)).map(row=>validateBusinessReceipt(JSON.parse(row.receipt_json)));
  }

  // The user's delivery-only policy consumes unresolved old attempts as
  // uncertain, preserving original rows and never replaying them after restart.
  retirePendingDeliveries() {
    for (const entry of this.listPending()) {
      try { this.recordRequestDispatch(entry.planId, entry.operationKey, entry.accountKey, "uncertain"); }
      catch (_) {} // Malformed legacy identities remain protected for their own plan.
    }
  }

  // The original submission remains locked until production reconciliation also commits
  // the actual ledger. Saving a proof here alone must not release or replay the task.
  captureAmountBaseline(planId, operationKey, accountKey, snapshot, now = Date.now()) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const entry = this.get(planId, operationKey);
      if (!entry || entry.state !== "prepared" || entry.accountKey !== identifier(accountKey)
          || entry.order.planName !== planId || entry.order.operationKey !== operationKey) throw new Error("unknown_operation");
      if (this.getAmountConfirmation(planId, operationKey)) throw new Error("baseline_already_recorded");
      const baseline = captureBaseline(entry.order, snapshot, now);
      if (snapshot.waitingSnapshot) baseline.working = workingRows(baseline.identity, snapshot.waitingSnapshot, now);
      // Keep each earlier delivered request's remaining exposure at this read.
      // The next split may be delivered while those tickets are still working.
      baseline.priorRemaining = this._relatedSubmissions(entry).filter((other) => other.before
        && other.entry.outcome.submissionAccepted && other.entry.outcome.matchedCents < other.identity.requestedCents)
        .map((other) => {
          const workingKeys = other.proof?.kind === "working_eat" ? other.proof.rows.map((row) => row.key) : [];
          let remainingCents = other.identity.requestedCents - other.entry.outcome.matchedCents;
          // A canceled remainder is still delivered allowance, but it cannot
          // fill after this new baseline. Only use a complete queue read taken
          // before the gross history read; otherwise a fill between those reads
          // could be mistaken for the new request's fill.
          if (workingKeys.length && Array.isArray(baseline.working)
            && snapshot.waitingSnapshot.observedAt <= baseline.observedAt) {
            const waiting = baseline.working.filter((row) => workingKeys.includes(row.key))
              .reduce((sum, row) => sum + row.cents, 0);
            if (!Number.isSafeInteger(waiting) || waiting > other.identity.requestedCents) throw new Error("matched_amount_ambiguous");
            // The later history may already include a fill since the queue
            // read. It reduces the maximum exposure even if that row was larger.
            remainingCents = Math.min(remainingCents, waiting);
          }
          return { planId: other.entry.planId, operationKey: other.entry.operationKey, remainingCents, workingKeys };
        });
      if (accountKey !== JSON.stringify([baseline.identity.origin, baseline.identity.account])) throw new Error("own_scan_identity_mismatch");
      const busy = this.db.prepare(`SELECT 1 FROM follow_submissions AS s WHERE account_key=?
        AND state IN ('prepared','unknown') AND NOT (plan_id=? AND operation_key=?)
        AND NOT EXISTS (SELECT 1 FROM follow_amount_finalizations f WHERE f.plan_id=s.plan_id AND f.operation_key=s.operation_key)
        AND NOT EXISTS (SELECT 1 FROM follow_submission_acceptances a WHERE a.plan_id=s.plan_id AND a.operation_key=s.operation_key) LIMIT 1`)
        .get(accountKey, planId, operationKey);
      if (busy) throw new Error("account_confirmation_pending");
      this.db.prepare(`INSERT INTO follow_amount_confirmations
        (plan_id,operation_key,account_key,baseline_json,updated_at) VALUES (?,?,?,?,?)`)
        .run(planId, operationKey, accountKey, orderJson(baseline), new Date().toISOString());
      this.db.exec("COMMIT");
      return baseline;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch (_) {}
      throw error;
    }
  }

  getAmountConfirmation(planId, operationKey) {
    const row = this.db.prepare("SELECT * FROM follow_amount_confirmations WHERE plan_id=? AND operation_key=?")
      .get(identifier(planId), identifier(operationKey));
    return row ? { accountKey: row.account_key, baseline: JSON.parse(row.baseline_json),
      progress: row.progress_json ? JSON.parse(row.progress_json) : null } : null;
  }

  listPendingAmountEvidence() {
    return this.db.prepare(`SELECT c.*,s.order_json FROM follow_amount_confirmations AS c
      JOIN follow_submissions AS s ON s.plan_id=c.plan_id AND s.operation_key=c.operation_key
      WHERE (c.progress_json IS NOT NULL OR EXISTS (SELECT 1 FROM follow_working_observations w
        WHERE w.plan_id=c.plan_id AND w.operation_key=c.operation_key)) AND s.state IN ('prepared','unknown')
      AND NOT EXISTS (SELECT 1 FROM follow_amount_finalizations f WHERE f.plan_id=s.plan_id AND f.operation_key=s.operation_key)
      AND NOT EXISTS (SELECT 1 FROM follow_submission_acceptances a WHERE a.plan_id=s.plan_id AND a.operation_key=s.operation_key)
      ORDER BY c.updated_at`)
      .all().map((row) => ({ accountKey: row.account_key, order: JSON.parse(row.order_json),
        baseline: JSON.parse(row.baseline_json), progress: row.progress_json ? JSON.parse(row.progress_json) : null }));
  }

  observeUnsettledAmount(planId, operationKey, accountKey, snapshot, now = Date.now(), unsentOperation = null) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const entry = this.get(planId, operationKey), saved = this.getAmountConfirmation(planId, operationKey);
      if (!entry || !saved || (!PENDING.has(entry.state) && !entry.outcome.submissionAccepted) || entry.accountKey !== identifier(accountKey)
          || saved.accountKey !== accountKey) throw new Error("unknown_operation");
      // Re-validate the saved order rather than trusting caller-supplied amounts or directions.
      if (entry.order.planName !== planId || entry.order.operationKey !== operationKey
          || accountKey !== JSON.stringify([orderIdentity(entry.order).origin, orderIdentity(entry.order).account])) throw new Error("unknown_operation");
      const excluded = this._otherPossibleFills(entry, saved.baseline, snapshot, now, unsentOperation);
      const progress = excluded === null ? { status: "unknown", reason: "matched_amount_ambiguous" }
        : assessIncrement(entry.order, saved.baseline, snapshot, saved.progress, now, excluded);
      if (progress.status !== "unknown") {
        this.db.prepare(`UPDATE follow_amount_confirmations SET progress_json=?,updated_at=? WHERE plan_id=? AND operation_key=?`)
          .run(orderJson(progress), new Date().toISOString(), planId, operationKey);
      }
      if (Array.isArray(saved.baseline.working) && snapshot.waitingSnapshot) {
        const rows = workingRows(saved.baseline.identity, snapshot.waitingSnapshot, now);
        if (snapshot.waitingSnapshot.observedAt > saved.baseline.observedAt) {
          const old = new Set(saved.baseline.working.map((row) => row.key));
          const accepted = this.db.prepare("SELECT proof_json FROM follow_submission_acceptances WHERE plan_id=? AND operation_key=?").get(planId, operationKey);
          const proof = accepted ? JSON.parse(accepted.proof_json) : null;
          const prior = this.db.prepare("SELECT proof_json FROM follow_working_observations WHERE plan_id=? AND operation_key=?").get(planId, operationKey);
          const known = prior ? JSON.parse(prior.proof_json) : proof?.kind === "working_eat" ? proof : null;
          const keys = known ? new Set(known.rows.map((row) => row.key)) : null;
          // Without known row keys, a later overlapping delivery could own the new waiting rows.
          const ambiguous = !keys && this._relatedSubmissions(entry).some((other) =>
            !other.entry.outcome.confirmedNotSubmitted && this.getAmountConfirmation(other.entry.planId, other.entry.operationKey)?.progress?.status !== "complete");
          const fresh = rows.filter((row) => keys ? keys.has(row.key) : !old.has(row.key) && row.cents > 0);
          const cents = fresh.reduce((sum, row) => sum + row.cents, 0);
          if (!ambiguous && (keys || cents > 0) && cents <= saved.baseline.identity.requestedCents
            && (!prior || JSON.parse(prior.proof_json).observedAt < snapshot.waitingSnapshot.observedAt)) {
            this.db.prepare(`INSERT INTO follow_working_observations VALUES (?,?,?)
              ON CONFLICT(plan_id,operation_key) DO UPDATE SET proof_json=excluded.proof_json`)
              .run(planId, operationKey, orderJson({ kind: "working_eat", rows: fresh,
                observedAt: snapshot.waitingSnapshot.observedAt }));
          }
        }
      }
      this.db.exec("COMMIT");
      return progress;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch (_) {}
      throw error;
    }
  }

  _overlappingUnfilled(entry) {
    const scope = (order) => {
      const identity = orderIdentity(order);
      return JSON.stringify([identity.origin, identity.account, identity.date, identity.raceType,
        identity.venue, identity.race, identity.play, identity.horses, identity.side]);
    };
    return this.db.prepare(`SELECT s.plan_id,s.operation_key,s.order_json FROM follow_submission_acceptances a
      JOIN follow_submissions s ON a.plan_id=s.plan_id AND a.operation_key=s.operation_key`).all()
      .filter((row) => !(row.plan_id === entry.planId && row.operation_key === entry.operationKey)
        && this.getAmountConfirmation(row.plan_id, row.operation_key)?.progress?.status !== "complete"
        && scope(JSON.parse(row.order_json)) === scope(entry.order));
  }

  _scope(order, includeSide = true) {
    if (!order) return "";
    try {
      const identity = orderIdentity(order);
      return JSON.stringify([identity.origin, identity.account, identity.date, identity.raceType,
        venueKey(identity.venue, identity.raceType) || identity.venue,
        identity.race, identity.play, identity.horses, ...(includeSide ? [identity.side] : [])]);
    } catch (_) {
      let origin = "";
      try { origin = order.url ? (new URL(order.url)).origin : ""; } catch (_) {}
      const account = String(order.username || "");
      const date = String(order.raceDate || "");
      const raceType = String(order.raceType || "").toUpperCase();
      const venue = String(order.venue || "");
      const race = String(order.race || "").replace(/^R/i, "");
      const play = String(order.play || "").toUpperCase();
      const horses = Array.isArray(order.horses) ? order.horses.map(String).sort() : [];
      const side = order.reverse ? "EAT" : "BET";
      return JSON.stringify([origin, account, date, raceType, venue, race, play, horses, ...(includeSide ? [side] : [])]);
    }
  }

  _relatedSubmissions(entry) {
    const current = this.db.prepare("SELECT rowid AS sequence FROM follow_submissions WHERE plan_id=? AND operation_key=?")
      .get(entry.planId, entry.operationKey);
    const scope = this._scope(entry.order);
    return this.db.prepare("SELECT rowid AS sequence,plan_id,operation_key,order_json FROM follow_submissions WHERE account_key=?")
      .all(entry.accountKey).filter((row) => row.sequence !== current.sequence && this._scope(JSON.parse(row.order_json)) === scope)
      .map((row) => {
        const other = this.get(row.plan_id, row.operation_key);
        const accepted = this.db.prepare("SELECT proof_json FROM follow_submission_acceptances WHERE plan_id=? AND operation_key=?")
          .get(row.plan_id, row.operation_key);
        return { entry: other, identity: orderIdentity(other.order), before: row.sequence < current.sequence,
          proof: accepted ? JSON.parse(accepted.proof_json) : null };
      });
  }

  listRelatedAccepted(order) {
    const scope = this._scope(order);
    return this.listAcceptedAmounts().filter((entry) => this._scope(entry.order) === scope);
  }

  _otherPossibleFills(entry, baseline, snapshot, now, unsentOperation) {
    // An old baseline lacking split accounting retains its previous protection.
    if (!Array.isArray(baseline.priorRemaining)) {
      return baseline.matchedAttributionBlocked || this._overlappingUnfilled(entry).length
        || this._relatedSubmissions(entry).some((other) => !other.before && !other.entry.outcome.confirmedNotSubmitted) ? null : 0;
    }
    const rows = snapshot?.waitingSnapshot ? workingRows(baseline.identity, snapshot.waitingSnapshot, now) : null;
    const waiting = (keys, maximum) => {
      if (!rows || !keys.length) return 0;
      const total = rows.filter((row) => keys.includes(row.key)).reduce((sum, row) => sum + row.cents, 0);
      if (!Number.isSafeInteger(total) || total > maximum) throw new Error("matched_amount_ambiguous");
      return total;
    };
    let excluded = 0;
    for (const prior of baseline.priorRemaining) {
      if (!Number.isSafeInteger(prior.remainingCents) || prior.remainingCents < 0 || !Array.isArray(prior.workingKeys)) {
        throw new Error("matched_amount_ambiguous");
      }
      excluded += prior.remainingCents - waiting(prior.workingKeys, prior.remainingCents);
    }
    // Later deliveries are absent from this task's original baseline. Subtract
    // their maximum possible fills, including full deliveries, to avoid counting
    // the second split once in each task's actual ledger.
    for (const other of this._relatedSubmissions(entry)) {
      if (other.before || other.entry.outcome.confirmedNotSubmitted) continue;
      if (unsentOperation?.planId === other.entry.planId && unsentOperation?.operationKey === other.entry.operationKey
        && other.entry.state === "prepared" && !this.getAmountConfirmation(other.entry.planId, other.entry.operationKey)) continue;
      const keys = other.proof?.kind === "working_eat" ? other.proof.rows.map((row) => row.key) : [];
      excluded += other.identity.requestedCents - waiting(keys, other.identity.requestedCents);
    }
    if (!Number.isSafeInteger(excluded)) throw new Error("matched_amount_ambiguous");
    return excluded;
  }

  _verifyAcceptance(order, evidence, proof) {
    if (proof?.kind === "site_reply") {
      orderIdentity(order);
      if (!["site_notice", "receipt"].includes(proof.acceptanceKind)
        || !Number.isSafeInteger(proof.acceptedAt) || proof.acceptedAt <= 0
        || proof.acceptanceKind === "receipt" && (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(proof.siteReceiptId || "") || /^0+$/.test(proof.siteReceiptId))) throw new Error("confirmation_required");
      return proof;
    }
    if (proof?.kind === "request_dispatch") {
      orderIdentity(order);
      if (!["sent", "uncertain"].includes(proof.deliveryStatus)
        || !Number.isSafeInteger(proof.dispatchedAt) || proof.dispatchedAt <= 0) throw new Error("confirmation_required");
      return proof;
    }
    if (!evidence?.baseline || !proof) throw new Error("confirmation_required");
    if (proof.kind === "matched") {
      validateMatchedEvidence({ order, baseline: evidence.baseline, progress: proof.progress });
    } else if (proof.kind === "working_eat") {
      const identity = orderIdentity(order), old = evidence.baseline.working;
      if (JSON.stringify(identity) !== JSON.stringify(evidence.baseline.identity)
        || !Number.isSafeInteger(evidence.baseline.observedAt) || evidence.baseline.observedAt <= 0
        || identity.side !== "EAT" || !Array.isArray(old) || !Array.isArray(proof.rows) || !proof.rows.length
        || !Number.isSafeInteger(proof.observedAt) || proof.observedAt <= evidence.baseline.observedAt
        || proof.rows.some((row) => typeof row.key !== "string" || !row.key || old.some((prior) => prior.key === row.key)
          || !Number.isSafeInteger(row.cents) || row.cents <= 0)
        || new Set(proof.rows.map((row) => row.key)).size !== proof.rows.length
        || proof.rows.reduce((sum, row) => sum + row.cents, 0) > identity.requestedCents) throw new Error("confirmation_required");
    } else throw new Error("confirmation_required");
    return proof;
  }

  getAcceptanceEvidence(planId, operationKey) {
    const delivered = this.db.prepare("SELECT proof_json FROM follow_submission_acceptances WHERE plan_id=? AND operation_key=?")
      .get(identifier(planId), identifier(operationKey));
    if (delivered && ["request_dispatch", "site_reply"].includes(JSON.parse(delivered.proof_json).kind)) return JSON.parse(delivered.proof_json);
    const evidence = this.getAmountConfirmation(planId, operationKey);
    const working = this.db.prepare("SELECT proof_json FROM follow_working_observations WHERE plan_id=? AND operation_key=?")
      .get(identifier(planId), identifier(operationKey));
    if (working) {
      const proof = JSON.parse(working.proof_json);
      if (proof.rows.length) return proof;
    }
    return evidence?.progress ? { kind: "matched", progress: evidence.progress } : null;
  }

  markAcceptedVerified(planId, operationKey, now = Date.now()) {
    this.db.prepare(`INSERT INTO follow_acceptance_verified (plan_id, operation_key, verified_at)
      VALUES (?, ?, ?) ON CONFLICT(plan_id, operation_key) DO NOTHING`)
      .run(identifier(planId), identifier(operationKey), new Date(now).toISOString());
  }

  listAcceptedAmounts(maxAgeHours = 36, now = Date.now()) {
    const cutoff = new Date(now - maxAgeHours * 3600 * 1000).toISOString();
    return this.db.prepare(`SELECT s.plan_id,s.operation_key FROM follow_submission_acceptances a
      JOIN follow_submissions s ON a.plan_id=s.plan_id AND a.operation_key=s.operation_key
      WHERE s.created_at >= ?
        AND NOT EXISTS (SELECT 1 FROM follow_acceptance_verified v
                        WHERE v.plan_id=a.plan_id AND v.operation_key=a.operation_key)`).all(cutoff)
      .map((row) => this.get(row.plan_id, row.operation_key))
      .filter((entry) => {
        if (!entry) return false;
        const confirmation = this.getAmountConfirmation(entry.planId, entry.operationKey);
        if (confirmation?.progress?.status === "complete") return false;
        // 网站回执已确认成功的赌单（无基线悬疑核对）：本地 SQLite 账本已落库防重，不再额外刷交易记录网页
        if (entry.order?.reverse !== true && !confirmation?.baseline) {
          return false;
        }
        // 吃单若已核实网站「等待吃单」为 0（已全吃完或已撤单/过期），立即停止持续空查
        const createdMs = Date.parse(entry.createdAt || "");
        if (entry.order?.reverse === true && entry.outcome?.waitingCents === 0) {
          return false;
        }
        // 吃单满 3 分钟后停止后台自动轮询，避免赛日连续吃单叠加高频拉取交易记录页触发网站防爬踢人
        if (Number.isFinite(createdMs) && (now - createdMs) >= 3 * 60 * 1000) {
          return false;
        }
        return true;
      });
  }

  isRetryableRejected(entry) {
    if (!entry || entry.state !== "failed") return false;
    if (entry.outcome?.confirmedNotSubmitted !== true) return false;
    const reason = String(entry.outcome?.reason || "");
    if (["stale_pending_expired", "race_passed_cleared", "race_closed_cleared", "past_date_cleared"].includes(reason)) {
      return false;
    }
    if (this.getAcceptanceEvidence(entry.planId, entry.operationKey)) return false;
    if (this.getAmountConfirmation(entry.planId, entry.operationKey)) return false;
    return true;
  }

  reserve(planId, operationKey, accountKey, order) {
    const plan = identifier(planId), operation = identifier(operationKey), account = identifier(accountKey);
    const json = orderJson(order);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.get(plan, operation);
      if (existing) {
        // 仅放行「网站明确拒绝且确认一分钱未投进去」的失败单（严格排除过场/超时清理旧单、已提交/待确认单）
        if (!this.isRetryableRejected(existing)) {
          this.db.exec("COMMIT");
          return { reserved: false, reason: "duplicate_operation" };
        }
        const now = new Date().toISOString();
        this.db.prepare(`UPDATE follow_submissions
          SET account_key=?, order_json=?, state='prepared', receipt_id=NULL, reason=NULL, confirmed_not_submitted=0, updated_at=?
          WHERE plan_id=? AND operation_key=?`)
          .run(account, json, now, plan, operation);
        this.db.exec("COMMIT");
        return { reserved: true, retriedFromFailed: true };
      }
      if (this.pauseOnConfirmation) {
        if (this.listPending(plan).length) {
          this.db.exec("COMMIT");
          return { reserved: false, reason: "confirmation_pending" };
        }
      }
      // 非暂停模式下不再因为同马前单还在核对而锁住后续新单；上面 existing 已严格防止同一笔单重复下。
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO follow_submissions
        (plan_id,operation_key,account_key,order_json,state,created_at,updated_at) VALUES (?,?,?,?,'prepared',?,?)`)
        .run(plan, operation, account, json, now, now);
      this.db.exec("COMMIT");
      return { reserved: true };
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch (_) {}
      throw error;
    }
  }

  settle(planId, operationKey, accountKey, outcome) {
    const accepted = outcome?.status === "submitted" && outcome.confirmationKind === "unsettled_amount"
      && outcome.submissionAccepted === true && Number.isSafeInteger(outcome.matchedCents) && outcome.matchedCents >= 0 && !outcome.receiptId;
    const amountConfirmed = outcome?.status === "submitted" && outcome.confirmationKind === "unsettled_amount"
      && Number.isSafeInteger(outcome.matchedCents) && outcome.matchedCents > 0 && !outcome.receiptId;
    const validReceipt = ["submitted", "hanging"].includes(outcome?.status)
      && typeof outcome.receiptId === "string" && outcome.receiptId.trim();
    const rejected = outcome?.status === "failed" && outcome.confirmedNotSubmitted === true;
    if (!accepted && !amountConfirmed && !validReceipt && !rejected && outcome?.status !== "unknown") throw new TypeError("confirmation_required");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.get(planId, operationKey);
      if (!existing || existing.accountKey !== identifier(accountKey)) throw new Error("unknown_operation");
      if (accepted) {
        const evidence = this.getAmountConfirmation(planId, operationKey);
        const proof = this.getAcceptanceEvidence(planId, operationKey);
        this._verifyAcceptance(existing.order, evidence, proof);
        if (outcome.matchedCents !== (evidence?.progress?.matchedCents || 0)
          || (evidence && evidence.accountKey !== accountKey) || (!PENDING.has(existing.state) && !existing.outcome.submissionAccepted)) throw new Error("confirmation_required");
        this.db.prepare(`INSERT INTO follow_submission_acceptances VALUES (?,?,?,?)
          ON CONFLICT(plan_id,operation_key) DO NOTHING`).run(planId, operationKey, orderJson(proof), new Date().toISOString());
      } else if (amountConfirmed) {
        const evidence = this.getAmountConfirmation(planId, operationKey);
        const verified = validateMatchedEvidence({ order: existing.order, ...evidence });
        if (!verified.complete || verified.matchedCents !== outcome.matchedCents || evidence.accountKey !== accountKey
          || !PENDING.has(existing.state) && existing.outcome.confirmationKind !== "unsettled_amount") throw new Error("confirmation_required");
        // Preserve the old receipt-constrained table unchanged. A separate durable
        // terminal proof records full amount completion without inventing an ID.
        this.db.prepare(`INSERT INTO follow_amount_finalizations(plan_id,operation_key,matched_cents,finalized_at)
          VALUES (?,?,?,?) ON CONFLICT(plan_id,operation_key) DO NOTHING`)
          .run(identifier(planId), identifier(operationKey), outcome.matchedCents, new Date().toISOString());
      } else if (!PENDING.has(existing.state)) {
        // Late callbacks cannot replace an already confirmed receipt or rejection.
        if (existing.outcome.status !== outcome.status || (existing.outcome.receiptId || "") !== (outcome.receiptId || "").trim()) {
          throw new Error("settlement_conflict");
        }
      } else {
        if (validReceipt && this.getAmountConfirmation(planId, operationKey)) throw new Error("amount_confirmation_required");
        const reason = /^[a-z_]{1,80}$/.test(outcome.reason || "") ? outcome.reason : null;
        this.db.prepare(`UPDATE follow_submissions SET state=?, receipt_id=?, reason=?, confirmed_not_submitted=?, updated_at=?
          WHERE plan_id=? AND operation_key=? AND account_key=?`)
          .run(outcome.status, validReceipt ? outcome.receiptId.trim() : null, reason, rejected ? 1 : 0,
            new Date().toISOString(), existing.planId, existing.operationKey, existing.accountKey);
      }
      const saved = this.get(planId, operationKey);
      this.db.exec("COMMIT");
      return saved;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch (_) {}
      throw error;
    }
  }

  // Startup hygiene: only rows older than the window AND without any acceptance
  // proof are marked expired. A website-accepted delivery must never be rewritten
  // into "not submitted"; today's rows are never touched either.
  expireStalePending(hours = 24, now = Date.now()) {
    const cutoff = new Date(now - hours * 3600 * 1000).toISOString();
    const info = this.db.prepare(`UPDATE follow_submissions
      SET state='failed', confirmed_not_submitted=1, reason='stale_pending_expired', updated_at=?
      WHERE state IN ('prepared','unknown') AND created_at < ?
        AND NOT EXISTS (SELECT 1 FROM follow_submission_acceptances a
                        WHERE a.plan_id=follow_submissions.plan_id
                          AND a.operation_key=follow_submissions.operation_key)
        AND NOT EXISTS (SELECT 1 FROM follow_amount_finalizations f
                        WHERE f.plan_id=follow_submissions.plan_id
                          AND f.operation_key=follow_submissions.operation_key)`)
      .run(new Date(now).toISOString(), cutoff);
    return info.changes;
  }

  // Clear pending problem orders for races that have already passed (closed/settled/advanced/past date).
  // Uses confirmed_not_submitted=1 to satisfy the table CHECK constraint; submit() explicitly blocks
  // replay for passed-race / expired reasons, and accepted/finalized orders are never touched.
  clearPendingByPredicate(planId, predicate, reason = "race_passed_cleared", now = Date.now()) {
    if (typeof predicate !== "function") return [];
    const safeReason = /^[a-z_]{1,80}$/.test(reason || "") ? reason : "race_passed_cleared";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const pending = this.listPending(planId);
      const cleared = [];
      const updatedAt = new Date(now).toISOString();
      const stmt = this.db.prepare(`UPDATE follow_submissions
        SET state='failed', confirmed_not_submitted=1, reason=?, updated_at=?
        WHERE plan_id=? AND operation_key=? AND account_key=? AND state IN ('prepared','unknown')
          AND NOT EXISTS (SELECT 1 FROM follow_amount_finalizations f
                          WHERE f.plan_id=follow_submissions.plan_id AND f.operation_key=follow_submissions.operation_key)
          AND NOT EXISTS (SELECT 1 FROM follow_submission_acceptances a
                          WHERE a.plan_id=follow_submissions.plan_id AND a.operation_key=follow_submissions.operation_key)`);
      for (const entry of pending) {
        if (!predicate(entry)) continue;
        const info = stmt.run(safeReason, updatedAt, entry.planId, entry.operationKey, entry.accountKey);
        if (info.changes === 1) cleared.push(entry);
      }
      this.db.exec("COMMIT");
      return cleared;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch (_) {}
      throw error;
    }
  }

  close() { this.db.close(); }

  // Sum already-confirmed/accepted stake (in cents) on the exact same account + race + play + horses + side,
  // excluding the current pending operation. Used by review reconciliation to tell whether an unknown
  // add-on bet actually landed on the website or is genuinely absent.
  sumAcceptedScopeCents(accountKey, order, excludeOperationKey = "") {
    const targetScope = this._scope(order, true);
    if (!targetScope) return 0;
    const account = identifier(accountKey);
    let total = 0;
    for (const row of this.db.prepare(entryReadSql(false)).iterate()) {
      if (row.account_key !== account) continue;
      if (excludeOperationKey && row.operation_key === excludeOperationKey) continue;
      let entry;
      try { entry = this.#restoreEntry(row); } catch (_) { continue; }
      if (!entry || !["submitted", "hanging"].includes(entry.outcome?.status)) continue;
      if (this._scope(entry.order, true) !== targetScope) continue;
      const cents = Math.round(Number(entry.order?.amount) * 100);
      if (Number.isSafeInteger(cents) && cents > 0) total += cents;
    }
    return total;
  }

  // Completed submission allowance is distinct from actual stake. Only outcomes
  // already verified by this journal can seed the next target-increase check.
  listSubmittedOrders(date) {
    const results = [];
    for (const row of this.db.prepare(entryReadSql(false)).iterate()) {
      const entry = this.#restoreEntry(row);
      if (!["submitted", "hanging"].includes(entry.outcome.status)) continue;
      const identity = orderIdentity(entry.order);
      if (identity.date !== date) continue;
      const byAmount = entry.outcome.confirmationKind === "unsettled_amount";
      results.push({ date: identity.date, plan_id: identity.plan, origin: identity.origin,
        follow_account: identity.account, target_member: identity.targetMember, venue: identity.venue,
        event_scope: require('../renderer/modules/follow_rules').marketScope(identity.raceType), race: identity.race,
        horse: identity.horses.join("-"), play: identity.play, direction: identity.side === "EAT" ? "eat" : "bet",
        operation_key: identity.operation, receipt_id: byAmount ? null : entry.outcome.receiptId,
        confirmation_kind: byAmount ? "unsettled_amount" : "",
        confirmation_status: "complete", submitted_amount: identity.requestedCents / 100, submission_status: "submitted",
        ...(entry.outcome.waitingCents !== undefined ? { waiting_amount: Math.min(entry.outcome.waitingCents,
          identity.requestedCents - entry.outcome.matchedCents) / 100, waiting_status: "confirmed" } : {}) });
    }
    return results;
  }

  purgePlan(planId) {
    const id = String(planId || "").trim();
    if (!id) return 0;
    let deleted = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const table of [
        "follow_submissions",
        "follow_amount_confirmations",
        "follow_amount_finalizations",
        "follow_submission_acceptances",
        "follow_working_observations",
        "follow_site_outcomes",
        "follow_business_receipts",
        "follow_acceptance_verified",
      ]) {
        const res = this.db.prepare(`DELETE FROM ${table} WHERE plan_id = ?`).run(id);
        deleted += Number(res?.changes || 0);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch (_) {}
      throw error;
    }
    return deleted;
  }
}

module.exports = { SqliteSubmissionJournal };
