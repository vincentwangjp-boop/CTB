"use strict";

const DIRECTIONS = Object.freeze(["bet", "eat"]);
const AMOUNT_MODES = Object.freeze(["multiplier", "fixed"]);

class DomainValidationError extends TypeError {
  constructor(code, message) {
    super(message);
    this.name = "DomainValidationError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new DomainValidationError(code, message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requiredString(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    fail("invalid_type", `${field} must be a non-empty string`);
  }
  return value.trim();
}

function finiteNonNegative(value, field) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    fail("invalid_number", `${field} must be a finite non-negative number`);
  }
  return value;
}

function booleanValue(value, field, fallback = false) {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") fail("invalid_type", `${field} must be boolean`);
  return value;
}

function sourceKey(subaccountId, memberNo) {
  return JSON.stringify([
    requiredString(subaccountId, "subaccountId"),
    requiredString(memberNo, "memberNo"),
  ]);
}

function validateFollowAccount(input) {
  if (!isPlainObject(input)) fail("invalid_type", "followAccount must be an object");
  return {
    id: requiredString(input.id, "followAccount.id"),
    name: requiredString(input.name === undefined ? input.id : input.name, "followAccount.name"),
  };
}

function validateMember(input, subaccountId) {
  if (!isPlainObject(input)) fail("invalid_type", "member must be an object");
  const memberNo = requiredString(input.memberNo, "member.memberNo");
  const amountMode = input.amountMode === undefined ? "multiplier" : input.amountMode;
  if (!AMOUNT_MODES.includes(amountMode)) fail("invalid_amount_mode", "member.amountMode must be multiplier or fixed");
  const member = {
    memberNo,
    name: requiredString(input.name === undefined ? memberNo : input.name, "member.name"),
    enabled: booleanValue(input.enabled, "member.enabled"),
    amountMode,
    multiplier: finiteNonNegative(input.multiplier === undefined ? 1 : input.multiplier, "member.multiplier"),
    fixedAmount: finiteNonNegative(input.fixedAmount === undefined ? 0 : input.fixedAmount, "member.fixedAmount"),
    sourceKey: sourceKey(subaccountId, memberNo),
  };
  if (amountMode === "multiplier" && member.multiplier === 0) {
    // Zero is valid and intentionally results in no order; it is not a malformed value.
  }
  return member;
}

function validateSubaccount(input) {
  if (!isPlainObject(input)) fail("invalid_type", "subaccount must be an object");
  const id = requiredString(input.id, "subaccount.id");
  if (!Array.isArray(input.members)) fail("invalid_type", "subaccount.members must be an array");
  const members = input.members.map((member) => validateMember(member, id));
  const seen = new Set();
  for (const member of members) {
    if (seen.has(member.memberNo)) fail("duplicate_source", `duplicate member ${member.memberNo} in subaccount ${id}`);
    seen.add(member.memberNo);
  }
  return { id, name: requiredString(input.name === undefined ? id : input.name, "subaccount.name"), members };
}

function normalizeFilters(input = {}) {
  if (!isPlainObject(input)) fail("invalid_type", "rules.wp.filters must be an object");
  const filters = {
    singleW: booleanValue(input.singleW, "rules.wp.filters.singleW"),
    singleP: booleanValue(input.singleP, "rules.wp.filters.singleP"),
    ignoreW: booleanValue(input.ignoreW, "rules.wp.filters.ignoreW"),
    ignoreP: booleanValue(input.ignoreP, "rules.wp.filters.ignoreP"),
  };
  if (filters.singleW && filters.singleP) fail("conflicting_filters", "singleW and singleP are mutually exclusive");
  if (filters.singleW && filters.ignoreW) fail("conflicting_filters", "singleW and ignoreW conflict");
  if (filters.singleP && filters.ignoreP) fail("conflicting_filters", "singleP and ignoreP conflict");
  return filters;
}

function normalizeDirectionRule(input, direction) {
  if (!isPlainObject(input)) fail("invalid_type", `rules.wp.${direction} must be an object`);
  return {
    enabled: booleanValue(input.enabled, `rules.wp.${direction}.enabled`),
  };
}

function normalizeWPRule(input = {}) {
  if (!isPlainObject(input)) fail("invalid_type", "rules.wp must be an object");
  return {
    bet: normalizeDirectionRule(input.bet === undefined ? {} : input.bet, "bet"),
    eat: normalizeDirectionRule(input.eat === undefined ? {} : input.eat, "eat"),
    maxAmount: finiteNonNegative(input.maxAmount === undefined ? 0 : input.maxAmount, "rules.wp.maxAmount"),
    filters: normalizeFilters(input.filters === undefined ? {} : input.filters),
  };
}

function unsupportedRule(name) {
  return { supported: false, reason: `${name}_site_adapter_unverified` };
}

function normalizeRules(input = {}) {
  if (!isPlainObject(input)) fail("invalid_type", "rules must be an object");
  const rules = {
    wp: normalizeWPRule(input.wp === undefined ? {} : input.wp),
    q: unsupportedRule("q"),
    pq: unsupportedRule("pq"),
  };
  for (const name of ["q", "pq"]) {
    if (input[name] !== undefined) {
      if (!isPlainObject(input[name])) fail("invalid_type", `rules.${name} must be an object`);
      if (input[name].enabled === true || input[name].supported === true) {
        fail("unsupported_play_type", `${name.toUpperCase()} cannot submit until the site adapter is verified`);
      }
      rules[name] = { ...unsupportedRule(name), ...input[name], supported: false };
    }
  }
  return rules;
}

function validatePlan(input) {
  if (!isPlainObject(input)) fail("invalid_type", "plan must be an object");
  const id = requiredString(input.id, "plan.id");
  if (!Array.isArray(input.subaccounts)) fail("invalid_type", "plan.subaccounts must be an array");
  const subaccounts = input.subaccounts.map(validateSubaccount);
  const ids = new Set();
  for (const subaccount of subaccounts) {
    if (ids.has(subaccount.id)) fail("duplicate_subaccount", `duplicate subaccount ${subaccount.id}`);
    ids.add(subaccount.id);
  }
  return {
    id,
    name: requiredString(input.name === undefined ? id : input.name, "plan.name"),
    subaccounts,
    followAccount: validateFollowAccount(input.followAccount),
    rules: normalizeRules(input.rules === undefined ? {} : input.rules),
    status: "STOPPED",
  };
}

function createPlan(input) {
  return validatePlan(input);
}

module.exports = {
  AMOUNT_MODES,
  DIRECTIONS,
  DomainValidationError,
  createPlan,
  finiteNonNegative,
  isPlainObject,
  normalizeFilters,
  normalizeRules,
  sourceKey,
  validateMember,
  validatePlan,
  validateSubaccount,
};
