"use strict";

const { DomainValidationError, finiteNonNegative, isPlainObject, normalizeFilters } = require("./model");

const MIN_UNIT = 10;
const MAX_PART_PER_ORDER = 50000;
const WEBSITE_MAX_TOTAL = 200000;
const MAX_SPLIT_ORDERS = Math.floor(WEBSITE_MAX_TOTAL / MIN_UNIT);

function error(code, message) { throw new DomainValidationError(code, message); }

function unsupported(playType) {
  const exception = new DomainValidationError("unsupported_play_type", `calculateWPAmounts only handles WP, not ${String(playType || "unknown")}`);
  exception.playType = playType;
  exception.supportedPlayTypes = ["WP"];
  throw exception;
}

function requireObject(value, field) {
  if (!isPlainObject(value)) error("invalid_type", `${field} must be an object`);
}

// Convert the Number's canonical decimal spelling into an exact rational.
// No epsilon is added: 100 * 2.3 is calculated as exactly 230.
function decimal(value, field) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) error("invalid_number", `${field} must be a finite non-negative number`);
  const text = value.toString().toLowerCase();
  const match = text.match(/^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/);
  if (!match) error("invalid_number", `${field} has an unsupported decimal representation`);
  const fraction = match[2] || "";
  const exponent = Number(match[3] || 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 10000) error("unsafe_number", `${field} exponent is unsafe`);
  let coefficient = BigInt(`${match[1]}${fraction}`);
  let scale = fraction.length - exponent;
  if (scale < 0) {
    coefficient *= 10n ** BigInt(-scale);
    scale = 0;
  }
  while (scale > 0 && coefficient % 10n === 0n) {
    coefficient /= 10n;
    scale -= 1;
  }
  return { coefficient, scale };
}

function multiply(left, right) { return { coefficient: left.coefficient * right.coefficient, scale: left.scale + right.scale }; }

function compare(left, right) {
  if (left.scale === right.scale) return left.coefficient < right.coefficient ? -1 : left.coefficient > right.coefficient ? 1 : 0;
  if (left.scale > right.scale) {
    const a = left.coefficient;
    const b = right.coefficient * (10n ** BigInt(left.scale - right.scale));
    return a < b ? -1 : a > b ? 1 : 0;
  }
  const a = left.coefficient * (10n ** BigInt(right.scale - left.scale));
  const b = right.coefficient;
  return a < b ? -1 : a > b ? 1 : 0;
}

function subtractAtLeastZero(left, right) {
  const scale = Math.max(left.scale, right.scale);
  const leftValue = left.coefficient * (10n ** BigInt(scale - left.scale));
  const rightValue = right.coefficient * (10n ** BigInt(scale - right.scale));
  return { coefficient: leftValue > rightValue ? leftValue - rightValue : 0n, scale };
}

function floorToUnit(value, unit = MIN_UNIT) {
  const integer = value.coefficient / (10n ** BigInt(value.scale));
  return integer / BigInt(unit) * BigInt(unit);
}

function floorRatioToUnit(numerator, scale, denominator, unit = MIN_UNIT) {
  const integer = numerator / ((10n ** BigInt(scale)) * denominator);
  return integer / BigInt(unit) * BigInt(unit);
}

function integerToNumber(value, field) {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) error("unsafe_number", `${field} is outside the safe integer range`);
  return Number(value);
}

function normalizeSource(source) {
  requireObject(source, "source");
  return { w: finiteNonNegative(source.w === undefined ? 0 : source.w, "source.w"), p: finiteNonNegative(source.p === undefined ? 0 : source.p, "source.p") };
}

function normalizeMember(member) {
  requireObject(member, "member");
  if (member.amountMode !== "multiplier" && member.amountMode !== "fixed") error("invalid_amount_mode", "member.amountMode must be multiplier or fixed");
  return {
    amountMode: member.amountMode,
    multiplier: finiteNonNegative(member.multiplier === undefined ? 1 : member.multiplier, "member.multiplier"),
    fixedAmount: finiteNonNegative(member.fixedAmount === undefined ? 0 : member.fixedAmount, "member.fixedAmount"),
  };
}

function normalizeRule(rule = {}) {
  requireObject(rule, "rule");
  return {
    maxAmount: finiteNonNegative(rule.maxAmount === undefined ? 0 : rule.maxAmount, "rule.maxAmount"),
    filters: normalizeFilters(rule.filters === undefined ? rule : rule.filters),
  };
}

function applyFilters(amounts, filters) {
  let { w, p } = amounts;
  if (filters.singleW) p = 0n;
  if (filters.singleP) w = 0n;
  if (filters.ignoreW) w = 0n;
  if (filters.ignoreP) p = 0n;
  return { w, p };
}

const MAX_DECIMAL = decimal(Number.MAX_VALUE, "Number.MAX_VALUE");

function scaleToCap(amounts, cap) {
  const total = amounts.w + amounts.p;
  if (compare({ coefficient: total, scale: 0 }, cap) <= 0 || total === 0n) return { amounts: { ...amounts }, capped: false };
  return {
    amounts: {
      w: floorRatioToUnit(amounts.w * cap.coefficient, cap.scale, total),
      p: floorRatioToUnit(amounts.p * cap.coefficient, cap.scale, total),
    },
    capped: true,
  };
}

function validateOrderSide(value, field) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value % MIN_UNIT !== 0 || value > MAX_PART_PER_ORDER) error("invalid_split_order", `${field} must be a safe non-negative multiple of 10 at most 50000`);
  return value;
}

function validateSplitAmounts(amounts) {
  requireObject(amounts, "amounts");
  const w = validateOrderSide(amounts.w, "amounts.w");
  const p = validateOrderSide(amounts.p, "amounts.p");
  if (w === 0 && p === 0) error("invalid_split_order", "split order cannot be empty");
  return { w, p };
}

function splitOrders(amounts) {
  requireObject(amounts, "amounts");
  if (typeof amounts.w !== "number" || !Number.isSafeInteger(amounts.w) || amounts.w < 0 || amounts.w % MIN_UNIT !== 0) error("invalid_split_order", "amounts.w must be a safe non-negative multiple of 10");
  if (typeof amounts.p !== "number" || !Number.isSafeInteger(amounts.p) || amounts.p < 0 || amounts.p % MIN_UNIT !== 0) error("invalid_split_order", "amounts.p must be a safe non-negative multiple of 10");
  if (amounts.w + amounts.p > WEBSITE_MAX_TOTAL) error("invalid_split_order", "W/P total cannot exceed 200000");
  if (amounts.w === 0 && amounts.p === 0) return [];
  const orders = [];
  let w = amounts.w;
  let p = amounts.p;
  for (let count = 0; (w >= MIN_UNIT || p >= MIN_UNIT) && count < MAX_SPLIT_ORDERS; count += 1) {
    const order = validateSplitAmounts({ w: Math.min(w, MAX_PART_PER_ORDER), p: Math.min(p, MAX_PART_PER_ORDER) });
    orders.push(order);
    w -= order.w;
    p -= order.p;
  }
  if (w !== 0 || p !== 0) error("split_iteration_limit", "split order count exceeded the finite safety bound");
  return orders;
}

function calculateWPAmounts({ playType = "WP", source, member, rule, alreadyFollowedAmount = 0 } = {}) {
  if (playType !== "WP") unsupported(playType);
  const normalizedSource = normalizeSource(source);
  const normalizedMember = normalizeMember(member);
  const normalizedRule = normalizeRule(rule);
  const sourceW = decimal(normalizedSource.w, "source.w");
  const sourceP = decimal(normalizedSource.p, "source.p");
  const multiplier = decimal(normalizedMember.multiplier, "member.multiplier");
  let rawW;
  let rawP;
  if (normalizedMember.amountMode === "multiplier") {
    rawW = multiply(sourceW, multiplier);
    rawP = multiply(sourceP, multiplier);
    if (compare(rawW, MAX_DECIMAL) > 0 || compare(rawP, MAX_DECIMAL) > 0) error("amount_overflow", "multiplier result exceeds the finite Number range");
  } else {
    const fixed = decimal(normalizedMember.fixedAmount, "member.fixedAmount");
    rawW = normalizedSource.w > 0 ? fixed : { coefficient: 0n, scale: 0 };
    rawP = normalizedSource.p > 0 ? fixed : { coefficient: 0n, scale: 0 };
  }
  const amounts = applyFilters({ w: floorToUnit(rawW), p: floorToUnit(rawP) }, normalizedRule.filters);
  const maxAmount = decimal(normalizedRule.maxAmount, "rule.maxAmount");
  const followed = decimal(alreadyFollowedAmount, "alreadyFollowedAmount");
  const websiteCap = decimal(WEBSITE_MAX_TOTAL, "websiteCap");
  const personalRemaining = subtractAtLeastZero(maxAmount, followed);
  const cap = normalizedMember.amountMode !== "multiplier" || normalizedRule.maxAmount === 0
    ? websiteCap
    : (compare(personalRemaining, websiteCap) < 0 ? personalRemaining : websiteCap);
  const scaled = scaleToCap(amounts, cap);
  const finalAmounts = { w: integerToNumber(scaled.amounts.w, "W amount"), p: integerToNumber(scaled.amounts.p, "P amount") };
  const total = finalAmounts.w + finalAmounts.p;
  const skipped = total < MIN_UNIT;
  return {
    playType: "WP",
    amounts: finalAmounts,
    total,
    cap: integerToNumber(floorToUnit(cap, 1), "effective cap"),
    capped: scaled.capped,
    skipped,
    skipReason: skipped ? "below_minimum" : null,
    orders: skipped ? [] : splitOrders(finalAmounts),
  };
}

// Q/PQ each combination receives its own fixed amount. This produces a quote,
// not site orders: the live panel limits and receipt shape remain unverified.
function calculateCombinationAmounts({ playType, combinations, member } = {}) {
  if (playType !== "Q" && playType !== "PQ") unsupported(playType);
  if (!Array.isArray(combinations) || combinations.length > 1000) error("invalid_combinations", "combinations must be a bounded array");
  const normalizedMember = normalizeMember(member);
  const multiplier = decimal(normalizedMember.multiplier, "member.multiplier");
  const fixed = decimal(normalizedMember.fixedAmount, "member.fixedAmount");
  const seen = new Set();
  let total = 0;
  const entries = combinations.map((item) => {
    requireObject(item, "combination");
    if (typeof item.id !== "string" || !item.id.trim()) error("missing_combination_id", "combination.id is required");
    const id = item.id.trim();
    if (seen.has(id)) error("duplicate_combination", "combination ids must be unique within one source transaction");
    seen.add(id);
    const sourceAmount = finiteNonNegative(item.sourceAmount, "combination.sourceAmount");
    const raw = normalizedMember.amountMode === "fixed"
      ? (sourceAmount > 0 ? fixed : { coefficient: 0n, scale: 0 })
      : multiply(decimal(sourceAmount, "combination.sourceAmount"), multiplier);
    if (compare(raw, MAX_DECIMAL) > 0) error("amount_overflow", "combination amount exceeds the finite Number range");
    const amount = integerToNumber(floorToUnit(raw), "combination amount");
    total += amount;
    if (!Number.isSafeInteger(total)) error("unsafe_number", "combination total is outside the safe integer range");
    return { id, amount, skipped: amount < MIN_UNIT };
  });
  return { playType, combinations: entries, total, skipped: entries.every((entry) => entry.skipped), executionReady: false };
}

function roundDown10(value) { return integerToNumber(floorToUnit(decimal(value, "value")), "rounded amount"); }

module.exports = { MAX_PART_PER_ORDER, MAX_SPLIT_ORDERS, MIN_UNIT, WEBSITE_MAX_TOTAL, calculateCombinationAmounts, calculateWPAmounts, roundDown10, splitOrders };
