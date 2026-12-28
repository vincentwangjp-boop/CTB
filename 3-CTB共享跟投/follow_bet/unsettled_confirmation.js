"use strict";

// Backend-only input contract for a future verified website reader. No HTML guessing,
// receipt identifiers, fees or netted BET/EAT totals are accepted as matched stake.
const MAX_SNAPSHOT_AGE_MS = 10000;
const { basePlay, isInRunningPlay } = require('../renderer/modules/follow_rules');

function text(value) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError("confirmation_identity_required");
  return value.trim();
}

function moneyCents(value) {
  if (!["number", "string"].includes(typeof value) || !/^\d+(?:\.\d{1,2})?$/.test(String(value))) {
    throw new TypeError("invalid_matched_stake");
  }
  const [whole, fraction = ""] = String(value).split(".");
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents)) throw new TypeError("invalid_matched_stake");
  return cents;
}

function raceDate(value) {
  const raw = text(value);
  const iso = /^\d{2}-\d{2}-\d{4}$/.test(raw) ? raw.split("-").reverse().join("-") : raw;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || new Date(iso + "T00:00:00Z").toISOString().slice(0, 10) !== iso) {
    throw new TypeError("invalid_race_date");
  }
  return iso;
}

function market(value) {
  const play = text(value.play).toUpperCase() === "PQ" ? "QP" : text(value.play).toUpperCase();
  // Production splits WP into W and P. The reader must also supply each actual leg.
  if (!["W", "P", "Q", "QP"].includes(play) && !(isInRunningPlay(play) && basePlay(play) !== "WP")) throw new TypeError("unsupported_confirmation_play");
  const horses = value.horses;
  if (!Array.isArray(horses) || horses.length !== (["Q", "QP"].includes(play) ? 2 : 1)
      || horses.some((horse) => !/^\d+$/.test(String(horse)) || Number(horse) < 1 || !Number.isSafeInteger(Number(horse)))) {
    throw new TypeError("invalid_confirmation_horses");
  }
  const normalized = horses.map(Number).sort((a, b) => a - b);
  if (new Set(normalized).size !== normalized.length) throw new TypeError("invalid_confirmation_horses");
  const race = String(value.race).replace(/^R/i, "");
  if (!/^\d+$/.test(race) || Number(race) < 1 || !Number.isSafeInteger(Number(race))) throw new TypeError("invalid_confirmation_race");
  return { date: raceDate(value.raceDate), raceType: text(value.raceType).toUpperCase(),
    venue: text(value.venue), race: String(Number(race)), play, horses: normalized };
}

function orderIdentity(order) {
  const site = new URL(text(order.url));
  if (!["http:", "https:"].includes(site.protocol) || site.username || site.password) throw new TypeError("invalid_confirmation_origin");
  if (typeof order.reverse !== "boolean") throw new TypeError("confirmation_direction_required");
  const requestedCents = moneyCents(order.amount);
  if (requestedCents < 1000 || requestedCents % 1000) throw new TypeError("invalid_confirmation_amount");
  return { origin: site.origin, account: text(order.username), plan: text(order.planName),
    targetMember: text(order.targetMember), operation: text(order.operationKey), ...market(order),
    side: order.reverse ? "EAT" : "BET", requestedCents };
}

function totalMatchedCents(identity, snapshot, now) {
  if (!snapshot || snapshot.source !== "own-unsettled" || snapshot.readComplete !== true
      || snapshot.truncated !== false || !Array.isArray(snapshot.rows)
      || !Array.isArray(snapshot.warnings) || snapshot.warnings.length
      || !Array.isArray(snapshot.unrecognized) || snapshot.unrecognized.length) throw new TypeError("own_scan_incomplete");
  if (snapshot.origin !== identity.origin || snapshot.account !== identity.account) throw new TypeError("own_scan_identity_mismatch");
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(snapshot.observedAt) || snapshot.observedAt <= 0
      || snapshot.observedAt > now || now - snapshot.observedAt > MAX_SNAPSHOT_AGE_MS) throw new TypeError("own_scan_stale");
  if (!snapshot.rows.length && snapshot.emptyConfirmed !== true) throw new TypeError("own_empty_unconfirmed");
  let total = 0;
  for (const row of snapshot.rows) {
    // Validate every row before filtering. An unrecognized row can hide a matching fill.
    if (!row || row.section !== "unsettled" || !["BET", "EAT"].includes(row.side)) throw new TypeError("own_scan_incomplete");
    const scope = market(row), cents = moneyCents(row.matchedStake);
    const same = scope.date === identity.date && scope.raceType === identity.raceType
      && scope.venue === identity.venue && scope.race === identity.race && scope.play === identity.play
      && JSON.stringify(scope.horses) === JSON.stringify(identity.horses) && row.side === identity.side;
    if (same) total += cents;
    if (!Number.isSafeInteger(total)) throw new TypeError("invalid_matched_stake");
  }
  return total;
}

function captureBaseline(order, snapshot, now = Date.now()) {
  const identity = orderIdentity(order);
  return { version: 1, identity, matchedCents: totalMatchedCents(identity, snapshot, now), observedAt: snapshot.observedAt };
}

function assessIncrement(order, baseline, snapshot, previous = null, now = Date.now(), excludedMatchedCents = 0) {
  const unknown = (reason) => ({ status: "unknown", reason });
  try {
    const identity = orderIdentity(order);
    if (!Number.isSafeInteger(excludedMatchedCents) || excludedMatchedCents < 0) return unknown("matched_amount_ambiguous");
    if (!baseline || baseline.version !== 1 || JSON.stringify(baseline.identity) !== JSON.stringify(identity)
        || !Number.isSafeInteger(baseline.matchedCents) || baseline.matchedCents < 0
        || !Number.isSafeInteger(baseline.observedAt) || baseline.observedAt <= 0) return unknown("baseline_identity_mismatch");
    if (previous && (!["partial", "complete"].includes(previous.status) || previous.kind !== "unsettled_amount"
        || !Number.isSafeInteger(previous.matchedCents) || previous.matchedCents <= 0
        || previous.matchedCents > identity.requestedCents || !Number.isSafeInteger(previous.observedAt)
        || previous.observedAt <= baseline.observedAt)) return unknown("prior_confirmation_invalid");
    // Once the entire request is proven, its actual stake is immutable. Later
    // manual hedges, settlement or unavailable scans do not reopen this request.
    if (previous?.status === "complete") {
      validateMatchedEvidence({ order, baseline, progress: previous });
      return { ...previous };
    }
    const total = totalMatchedCents(identity, snapshot, now);
    if (snapshot.observedAt <= baseline.observedAt || (previous && snapshot.observedAt <= previous.observedAt)) return unknown("own_scan_stale");
    // Other already-delivered requests can fill after this baseline. Their
    // possible contribution is excluded before confirming this particular task.
    const delta = total - baseline.matchedCents - excludedMatchedCents;
    if (delta < 0 || (previous && delta < previous.matchedCents)) return unknown("own_records_disappeared");
    if (delta > identity.requestedCents) return unknown("matched_amount_ambiguous");
    if (!delta) return unknown("no_new_match_yet");
    const complete = delta === identity.requestedCents;
    return { status: complete ? "complete" : "partial", kind: "unsettled_amount", matchedCents: delta,
      matchedAmount: delta / 100, side: identity.side, signedMatchedAmount: (identity.side === "EAT" ? -delta : delta) / 100,
      requestedAmount: identity.requestedCents / 100,
      // This unfilled difference is not proof of a working EAT order.
      unfilledAmount: (identity.requestedCents - delta) / 100,
      pendingEat: identity.side === "EAT" && !complete && !isInRunningPlay(identity.play) ? null : 0,
      observedAt: snapshot.observedAt,
      ...(excludedMatchedCents ? { excludedMatchedCents } : {}) };
  } catch (_) { return unknown("own_scan_unavailable"); }
}

// Checks persisted backend evidence before publishing it into the actual ledger.
// This does not verify website HTML; only the backend reader may create the evidence.
function validateMatchedEvidence({ order, baseline, progress } = {}) {
  const identity = orderIdentity(order);
  if (!baseline || baseline.version !== 1 || JSON.stringify(baseline.identity) !== JSON.stringify(identity)
      || !Number.isSafeInteger(baseline.matchedCents) || baseline.matchedCents < 0
      || !Number.isSafeInteger(baseline.observedAt) || baseline.observedAt <= 0
      || !progress || progress.kind !== "unsettled_amount" || !["partial", "complete"].includes(progress.status)
      || !Number.isSafeInteger(progress.matchedCents) || progress.matchedCents <= 0
      || progress.matchedCents > identity.requestedCents || !Number.isSafeInteger(progress.observedAt)
      || progress.observedAt <= baseline.observedAt) throw new TypeError("invalid_matched_evidence");
  const complete = progress.matchedCents === identity.requestedCents;
  if (progress.excludedMatchedCents !== undefined && (!Number.isSafeInteger(progress.excludedMatchedCents)
    || progress.excludedMatchedCents < 0)) throw new TypeError("invalid_matched_evidence");
  if ((progress.status === "complete") !== complete || progress.side !== identity.side
      || progress.matchedAmount !== progress.matchedCents / 100
      || progress.signedMatchedAmount !== (identity.side === "EAT" ? -1 : 1) * progress.matchedCents / 100
      || progress.requestedAmount !== identity.requestedCents / 100
      || progress.unfilledAmount !== (identity.requestedCents - progress.matchedCents) / 100
      || progress.pendingEat !== (identity.side === "EAT" && !complete && !isInRunningPlay(identity.play) ? null : 0)) throw new TypeError("invalid_matched_evidence");
  return { identity, matchedCents: progress.matchedCents, complete };
}

function workingRows(identity, snapshot, now = Date.now()) {
  // The own-account reader supplies a separate, complete working-ticket frame.
  // Reuse the same account/market/age checks, without treating waiting as fills.
  if (!snapshot || snapshot.source !== "own-working-eat") throw new TypeError("own_waiting_unavailable");
  totalMatchedCents(identity, { ...snapshot, source: "own-unsettled", rows: snapshot.rows.map((row) =>
    ({ ...row, section: "unsettled", matchedStake: row.waitingStake })) }, now);
  const result = [];
  const seen = new Set();
  for (const row of snapshot.rows) {
    if (row.side !== "EAT" || typeof row.ticketKey !== "string" || !row.ticketKey || seen.has(row.ticketKey + row.play)) {
      throw new TypeError("own_waiting_unavailable");
    }
    seen.add(row.ticketKey + row.play);
    const scope = market(row);
    if (identity.side === "EAT" && scope.date === identity.date && scope.raceType === identity.raceType
      && scope.venue === identity.venue && scope.race === identity.race && scope.play === identity.play
      && JSON.stringify(scope.horses) === JSON.stringify(identity.horses)) {
      result.push({ key: row.ticketKey, cents: moneyCents(row.waitingStake) });
    }
  }
  return result;
}

module.exports = { captureBaseline, assessIncrement, orderIdentity, validateMatchedEvidence, workingRows };
