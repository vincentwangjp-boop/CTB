"use strict";

const { randomUUID } = require("node:crypto");
const RaceIdentity = require('../renderer/modules/follow_rules');

function usableSnapshot(snapshot) {
  if (!snapshot || snapshot.readComplete !== true || snapshot.truncated !== false
      || !Array.isArray(snapshot.detailRows)) return false;
  if (!snapshot.detailRows.length && snapshot.emptyConfirmed !== true) return false;
  return true;
}

function dateKey(value) {
  const date = String(value || "").trim();
  const iso = date.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (iso) return `${iso[3].padStart(2, "0")}-${iso[2].padStart(2, "0")}-${iso[1]}`;
  const parts = date.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (parts) return `${parts[1].padStart(2, "0")}-${parts[2].padStart(2, "0")}-${parts[3]}`;
  return date.replaceAll("/", "-");
}

function combination(row) {
  const horses = String(row.horse || row.combination || "").match(/\d+/g) || [];
  return horses.map(Number).sort((a, b) => a - b).join("-");
}

function venueKey(value, raceType) {
  return RaceIdentity.venueKey(value, raceType);
}

function sourceScope(row) {
  return RaceIdentity.sourceMarket(row);
}

function completeRaceIdentity(row) {
  const play = String(row.play || "").toUpperCase().replace("PQ", "QP");
  const selection = String(row.horse || row.combination || "").trim();
  const selectionPattern = ["Q", "QP"].includes(play)
    ? /^(?:\(\s*\d+\s*[-&/]\s*\d+\s*\)|\d+\s*[-&/]\s*\d+)$/
    : /^\d+(?:号马?|號馬?)?$/;
  if (!selectionPattern.test(selection)) return false;
  const horses = combination(row).split("-").map(Number);
  const date = dateKey(row.date || row.raceDate).match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (!date) return false;
  const calendar = new Date(Date.UTC(Number(date[3]), Number(date[2]) - 1, Number(date[1])));
  if (calendar.getUTCFullYear() !== Number(date[3]) || calendar.getUTCMonth() + 1 !== Number(date[2])
      || calendar.getUTCDate() !== Number(date[1])) return false;
  const type = sourceScope(row);
  const racePattern = RaceIdentity.isOverseasMarket(type) ? /^(?:0?[1-9]|[1-9]\d)$/ : /^(?:0?[1-9]|1[01])$/;
  return racePattern.test(String(row.race || "").replace(/^R/i, ""))
    && (["W", "P", "WP", "Q", "QP"].includes(play) || RaceIdentity.isInRunningPlay(play))
    && horses.length === (["Q", "QP"].includes(play) ? 2 : 1)
    && new Set(horses).size === horses.length && horses.every((horse) => Number.isSafeInteger(horse) && horse > 0)
    && Boolean(type) && Boolean(venueKey(row.venue || row.location || "", type));
}

// Only a current worker may publish evidence. This is never an IPC write API.
class FollowScanGuard {
  constructor({ loadBinding, now = Date.now, maxAgeMs = 120000, onPublish = null }) {
    this.loadBinding = loadBinding;
    this.now = now;
    this.maxAgeMs = maxAgeMs;
    this.onPublish = typeof onPublish === "function" ? onPublish : null;
    this.sources = new Map();
  }

  begin(planName, source) {
    const generation = randomUUID();
    this.sources.set(planName, { ...source, origin: new URL(source.url).origin, generation, evidence: null });
    return generation;
  }

  invalidate(planName, generation) {
    const source = this.sources.get(planName);
    if (!source || (generation && source.generation !== generation)) return false;
    source.evidence = null;
    return true;
  }

  publish(planName, generation, snapshot) {
    const source = this.sources.get(planName);
    if (!source || source.generation !== generation) return null;
    if (!usableSnapshot(snapshot) || snapshot.memberCode !== source.targetMember) {
      source.evidence = null;
      return null;
    }
    // 只过滤跳过单条不支持的杂单/残缺行，绝不因 1 条杂行连坐作废整包正常 W/P/Q/QP/走地注单；
    // 同时对已结算行按“日期+赛区+场地+场次”去重（每场仅保留 1 条代表行用于自动转场与清锁），
    // 并剔除无人使用的巨型字段（recordHtml/recordTables/browserSession/markdown），防止尾场数千条已结算记录撑爆渲染进程内存。
    const seenSettledRaces = new Set();
    const cleanRows = [];
    for (const row of snapshot.detailRows) {
      if (!row) continue;
      if (row.section === "unsettled") {
        if (completeRaceIdentity(row)) cleanRows.push(row);
      } else if (row.section === "settled") {
        const sScope = sourceScope(row) || "";
        const sKey = `${dateKey(row.date || row.raceDate)}|${sScope}|${venueKey(row.venue || row.location || "", sScope)}|${String(row.race || "").trim()}`;
        if (!seenSettledRaces.has(sKey)) {
          seenSettledRaces.add(sKey);
          cleanRows.push(row);
        }
      }
    }
    if (!cleanRows.length && snapshot.detailRows.length > 0 && snapshot.emptyConfirmed !== true) {
      return null;
    }
    const {
      recordHtml: _rh,
      recordTables: _rt,
      recordControls: _rc,
      browserSession: _bs,
      markdown: _md,
      ...slimSnapshot
    } = snapshot;
    const cleanSnapshotObj = { ...slimSnapshot, detailRows: cleanRows };
    // Keep the same scanToken across consecutive valid scans in the same worker
    // generation so newly arriving bets from the target member do not cancel
    // orders already queued from the previous scan. allows() still verifies
    // the order's race/play/horses exist in the latest snapshot.
    const previous = this.current(planName);
    const rowsKey = JSON.stringify(cleanRows);
    const scanToken = previous ? previous.scanToken : randomUUID();
    source.evidence = { snapshot: structuredClone(cleanSnapshotObj), scanToken, rowsKey, receivedAt: this.now() };
    const published = { ...cleanSnapshotObj, scanToken: source.evidence.scanToken, receivedAt: source.evidence.receivedAt };
    if (this.onPublish) {
      try { this.onPublish(planName, published); } catch (_) {}
    }
    return published;
  }

  current(planName) {
    const source = this.sources.get(planName);
    if (!source?.evidence || this.now() < source.evidence.receivedAt
        || this.now() - source.evidence.receivedAt > this.maxAgeMs) return null;
    try {
      const saved = this.loadBinding(planName);
      if (!saved || source.username !== saved.username || source.targetMember !== saved.targetMember
          || source.origin !== new URL(saved.url).origin) return null;
    } catch (_) { return null; }
    return source.evidence;
  }

  allows(order) {
    const evidence = this.current(order.planName);
    if (!evidence || order.scanToken !== evidence.scanToken) return false;
    const play = String(order.play).toUpperCase().replace("PQ", "QP");
    const horses = order.horses.map(Number).sort((a, b) => a - b).join("-");
    if (!order.raceDate) return false;
    const race = Number(order.race), date = dateKey(order.raceDate);
    const wantedVenue = venueKey(order.venue || "", order.raceType);
    const base = RaceIdentity.basePlay(play), wp = RaceIdentity.phasePlay(play, "WP");
    const win = RaceIdentity.phasePlay(play, "W"), place = RaceIdentity.phasePlay(play, "P");
    const plays = new Set();
    for (const row of evidence.snapshot.detailRows) {
      if (row.section !== "unsettled" || Number(String(row.race).replace(/^R/i, "")) !== race
        || combination(row) !== horses || dateKey(row.date || row.raceDate) !== date) continue;
      const scope = sourceScope(row);
      if (scope !== order.raceType) continue;
      const venue = venueKey(row.venue || row.location || "", scope);
      if (!venue || venue !== wantedVenue) continue;
      const sourcePlay = String(row.play || "").toUpperCase().replace("PQ", "QP");
      if (sourcePlay === play || sourcePlay === wp && ["W", "P"].includes(base)) return true;
      plays.add(sourcePlay);
      if (base === "WP" && plays.has(win) && plays.has(place)) return true;
    }
    return false;
  }
}

module.exports = { FollowScanGuard, usableSnapshot, dateKey, venueKey, sourceScope, combination };
