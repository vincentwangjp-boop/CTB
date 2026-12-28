"use strict";

// Join trusted backend submission evidence to actual fills without booking an
// accepted request's unfilled remainder as actual. Never used on renderer IPC.
function ledgerIdentity(row) {
  if (!row || !row.plan_id || !row.origin || !row.follow_account || !row.target_member
    || !row.date || !row.venue || !row.event_scope || !row.race || !row.horse || !row.play
    || !["bet", "eat"].includes(row.direction)) throw new Error("submitted_ledger_identity_required");
  const byAmount = row.confirmation_kind === "unsettled_amount";
  if (byAmount ? !row.operation_key || row.receipt_id : row.confirmation_kind || !row.receipt_id) {
    throw new Error("submitted_ledger_identity_required");
  }
  return JSON.stringify([row.origin, row.follow_account, byAmount ? "amount" : "receipt",
    byAmount ? row.plan_id : "", byAmount ? row.operation_key : row.receipt_id]);
}

function scope(row) {
  return JSON.stringify([row.plan_id, row.origin, row.follow_account, row.target_member,
    row.date, row.venue, row.event_scope, String(row.race), String(row.horse), row.play, row.direction]);
}

function cents(value) {
  if (!["number", "string"].includes(typeof value) || !/^\d+(?:\.\d{1,2})?$/.test(String(value))) {
    throw new Error("submitted_ledger_amount_required");
  }
  const [whole, fraction = ""] = String(value).split(".");
  const amount = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(amount)) throw new Error("submitted_ledger_amount_required");
  return amount;
}

function withSubmittedAmounts(actualRows, submittedRows) {
  if (!Array.isArray(actualRows) || !Array.isArray(submittedRows)) throw new Error("submitted_ledger_unavailable");
  const result = actualRows.map((row) => ({ ...row }));
  const indexed = new Map();
  // Preserve old unattributed rows for the existing review gate, not as evidence.
  result.forEach((row, index) => {
    if (!row.plan_id || !row.origin || !row.venue || !row.event_scope || !row.direction) return;
    const key = ledgerIdentity(row);
    if (indexed.has(key)) throw new Error("submitted_ledger_duplicate");
    indexed.set(key, index);
  });
  const seen = new Set();
  for (const submitted of submittedRows) {
    const key = ledgerIdentity(submitted), amount = cents(submitted.submitted_amount);
    if (!amount || submitted.submission_status !== "submitted" || seen.has(key)) throw new Error("submitted_ledger_unavailable");
    seen.add(key);
    let waiting;
    if (submitted.waiting_amount !== undefined) {
      if (submitted.waiting_status !== "confirmed" || submitted.direction !== "eat") throw new Error("waiting_ledger_unavailable");
      waiting = cents(submitted.waiting_amount);
      if (waiting > amount) throw new Error("waiting_ledger_conflict");
    }
    const index = indexed.get(key);
    if (index === undefined) {
      // Known submitted amount with no fill: actual is zero, never the request.
      if (submitted.confirmation_kind !== "unsettled_amount") throw new Error("submitted_ledger_missing_receipt_actual");
      result.push({ ...submitted, amount: 0, submitted_amount: amount / 100 });
    } else {
      const actual = result[index];
      if (scope(actual) !== scope(submitted) || cents(actual.amount) > amount) throw new Error("submitted_ledger_conflict");
      result[index] = { ...actual, submitted_amount: amount / 100, submission_status: "submitted" };
    }
    if (waiting !== undefined) {
      const target = index === undefined ? result[result.length - 1] : result[index];
      // A later fill reduces the remaining working stake. A confirmed website
      // queue value of zero clears display only, never the accepted allowance.
      target.waiting_amount = Math.min(waiting, amount - cents(target.amount)) / 100;
      target.waiting_status = "confirmed";
    }
  }
  return result;
}

module.exports = { withSubmittedAmounts };
