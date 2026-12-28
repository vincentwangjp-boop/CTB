"use strict";
const { createHash } = require("node:crypto");
const { isIP } = require("node:net");
const { usableSnapshot, FollowScanGuard } = require("../electron/follow_scan_guard");
const fail = (reason) => { throw new Error(reason); };
function text(value, max = 160) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x1f]/.test(value)) fail("invalid_text");
  return value.trim();
}
function ip(value, { allowWildcard = false } = {}) {
  value = String(value || "").replace(/^::ffff:/, "").trim();
  if (allowWildcard && (value === "*" || value === "" || value === "0.0.0.0")) return "*";
  if (!isIP(value)) fail("invalid_ip");
  return value.includes(":") ? new URL(`http://[${value}]/`).hostname.slice(1, -1) : value;
}
function endpoint(value, { allowPlaintext = false } = {}) {
  const url = new URL(text(value, 2048));
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if ((url.protocol !== "https:" && !((loopback || allowPlaintext) && url.protocol === "http:"))
    || url.username || url.password || url.search || url.hash || url.pathname !== "/") fail("https_required");
  return url.origin;
}
function memberId(provider, source, code) {
  return createHash("sha256").update(JSON.stringify([provider, source, code])).digest("hex");
}
const ROW_FIELDS = new Set(["ref", "date", "raceDate", "time", "race", "venue", "location", "horse", "combination",
  "play", "playRaw", "direction", "directionRaw", "odds", "stake", "winLoss", "status", "moneyCells", "moneyCurrencies",
  "section", "tableId", "rowIndex", "cells", "raceType", "oddsRegion", "event", "betAmount", "eatAmount", "currency",
  "payout", "winAmount", "placeAmount", "ticketAmount", "limit", "tax", "total", "market", "discount", "tickets"]);
function scalar(value) {
  if (value === null || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.length <= 8192) return value;
  if (Array.isArray(value) && value.length <= 128) return value.map(scalar);
  fail("invalid_snapshot_value");
}
function cleanControls(input) {
  if (!Array.isArray(input) || input.length > 100) fail("invalid_record_controls");
  return input.map(control => {
    if (!Array.isArray(control.fields) || control.fields.length > 30) fail("invalid_record_controls");
    return { id: text(control.id), label: text(control.label), fields: control.fields.map(field => {
      if (!["text", "date", "number", "select"].includes(field.type)) fail("invalid_record_controls");
      const safe = { name: text(field.name, 64), label: text(field.label), type: field.type, value: String(scalar(field.value)) };
      if (field.type === "select") {
        if (!Array.isArray(field.options) || field.options.length > 500) fail("invalid_record_controls");
        safe.options = field.options.map(option => ({ value: String(scalar(option.value)), label: String(scalar(option.label)) }));
      }
      return safe;
    }) };
  });
}
function cleanSnapshot(input, member) {
  if (!usableSnapshot(input) || input.memberCode !== member.code || input.detailRows.length > 20000) fail("invalid_snapshot");
  const rows = (values) => (values || []).map(row => Object.fromEntries(Object.entries(row)
    .filter(([key]) => ROW_FIELDS.has(key)).map(([key, value]) => [key, scalar(value)])));
  const result = { memberCode: member.code, memberName: member.name, readComplete: true, truncated: false,
    emptyConfirmed: input.emptyConfirmed === true, detailRows: rows(input.detailRows), summaryRows: rows(input.summaryRows),
    warnings: input.warnings.map(scalar), unrecognized: input.unrecognized.map(() => ({ reason: "no_play_and_no_money" })) };
  // The same race/date/horse checks protect both a local scan and a shared scan.
  const binding = { username: "relay", url: "https://relay.invalid", targetMember: member.code };
  const guard = new FollowScanGuard({ loadBinding: () => binding });
  if (!guard.publish("check", guard.begin("check", binding), result)) fail("invalid_snapshot");
  if (input.recordTables !== undefined) {
    if (!Array.isArray(input.recordTables) || input.recordTables.length > 100) fail("invalid_record_tables");
    result.recordTables = input.recordTables.map(table => {
      if (!Array.isArray(table) || table.length > 20001) fail("invalid_record_tables");
      return table.map(row => { if (!Array.isArray(row) || row.length > 128) fail("invalid_record_tables"); return row.map(scalar); });
    });
  }
  if (input.recordControls !== undefined) result.recordControls = cleanControls(input.recordControls);
  if (typeof input.recordHtml === "string" && input.recordHtml.length > 0) {
    if (input.recordHtml.length > 2 * 1024 * 1024 || /<\s*script|javascript:|onerror\s*=|onload\s*=|onclick\s*=|valid=|cookie|password/i.test(input.recordHtml)) {
      fail("invalid_record_html");
    }
    result.recordHtml = input.recordHtml;
  }
  if (input.browserSession && typeof input.browserSession === "object") {
    const bUrl = typeof input.browserSession.url === "string" ? input.browserSession.url.trim() : "";
    const bState = typeof input.browserSession.storageState === "string" ? input.browserSession.storageState : "";
    if (bUrl.startsWith("http") && bUrl.length <= 512 && bState.length > 2 && bState.length <= 512 * 1024) {
      result.browserSession = { url: bUrl, storageState: bState };
    }
  }
  if (Buffer.byteLength(JSON.stringify(result)) > 8 * 1024 * 1024) fail("snapshot_too_large");
  return result;
}
module.exports = { text, ip, endpoint, memberId, cleanSnapshot, cleanControls };
