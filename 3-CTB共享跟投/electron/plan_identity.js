"use strict";
const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");

// Names are durable aliases, not financial identities. Never rewrite journal
// baselines or trade evidence on rename, or lend an old name to another plan.
const validId = (value) => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const fail = (reason) => { throw new Error(reason); };
function readSnapshot(db) {
  const row = db.prepare("SELECT data_json FROM plan_config_snapshot WHERE id=1").get();
  if (!row) return {};
  const plans = JSON.parse(row.data_json);
  if (!plans || typeof plans !== "object" || Array.isArray(plans)) fail("invalid_plans");
  return plans;
}
function migrate(db) {
  const plans = readSnapshot(db), seen = new Set();
  let changed = false;
  for (const [name, cfg] of Object.entries(plans)) {
    if (!name || name === "__proto__" || !cfg || typeof cfg !== "object" || Array.isArray(cfg)) fail("invalid_plans");
    const prior = db.prepare("SELECT plan_id FROM plan_name_registry WHERE name=?").get(name);
    const id = prior?.plan_id || cfg.planId || randomUUID();
    if (!validId(id) || cfg.planId && cfg.planId !== id || seen.has(id)) fail("plan_identity_conflict");
    seen.add(id);
    db.prepare("INSERT INTO plan_name_registry(name,plan_id) VALUES (?,?) ON CONFLICT(name) DO NOTHING").run(name, id);
    if (cfg.planId !== id) { cfg.planId = id; changed = true; }
  }
  if (changed) db.prepare("UPDATE plan_config_snapshot SET data_json=? WHERE id=1").run(JSON.stringify(plans));
  return plans;
}
function readIdentifiedPlans(db) {
  // Most reads already have durable identities. Validate one committed
  // snapshot without requesting a write lock or repeating no-op inserts.
  let plans, needsMigration = false;
  db.exec("BEGIN");
  try {
    plans = readSnapshot(db);
    const registry = new Map(db.prepare("SELECT name,plan_id FROM plan_name_registry").all().map(row => [row.name, row.plan_id]));
    const seen = new Set();
    for (const [name, cfg] of Object.entries(plans)) {
      if (!name || name === "__proto__" || !cfg || typeof cfg !== "object" || Array.isArray(cfg)) fail("invalid_plans");
      const prior = registry.get(name), id = prior || cfg.planId;
      if (!id) { needsMigration = true; continue; }
      if (!validId(id) || cfg.planId && cfg.planId !== id || seen.has(id)) fail("plan_identity_conflict");
      seen.add(id);
      if (!prior || cfg.planId !== id) needsMigration = true;
    }
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  if (!needsMigration) return plans;
  // Re-read inside the writer transaction: another process may have migrated
  // or edited the snapshot since the read-only check completed.
  db.exec("BEGIN IMMEDIATE");
  try { const plans = migrate(db); db.exec("COMMIT"); return plans; }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}
function isolatePlanMutation(before, incoming, mutation) {
  if (!mutation) return incoming; // Explicit legacy bulk operations keep their contract.
  const owns = (value, name) => value && Object.prototype.hasOwnProperty.call(value, name);
  const validName = name => typeof name === 'string' && name.trim() && name !== '__proto__';
  if (typeof mutation !== 'object' || !incoming || typeof incoming !== 'object' || Array.isArray(incoming)) fail('invalid_plan_edit');
  const original = mutation.originalName;
  if (mutation.operation === 'delete') {
    if (!validName(original) || !owns(before, original)
      || mutation.expectedPlanId && mutation.expectedPlanId !== before[original].planId) fail('plan_identity_conflict');
    const next = { ...before }; delete next[original]; return next;
  }
  const desired = mutation.desiredName;
  if (mutation.operation || typeof mutation.isNew !== 'boolean' || !validName(desired) || !owns(incoming, desired)) fail('invalid_plan_edit');
  if (!mutation.isNew && (!validName(original) || !owns(before, original)
    || mutation.expectedPlanId && mutation.expectedPlanId !== before[original].planId)) fail('plan_identity_conflict');
  const next = { ...before };
  if (!mutation.isNew && original !== desired) delete next[original];
  next[desired] = incoming[desired];
  return next;
}
function saveIdentifiedPlans(db, incoming, mutation, beforeCommit) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const prior = migrate(db);
    incoming = isolatePlanMutation(prior, incoming, mutation);
    if (mutation && mutation.operation !== 'delete') {
      if (!mutation || typeof mutation !== "object" || typeof mutation.isNew !== "boolean"
        || typeof mutation.desiredName !== "string" || !incoming[mutation.desiredName]) fail("invalid_plan_edit");
      const occupied = db.prepare("SELECT plan_id FROM plan_name_registry WHERE name=?").get(mutation.desiredName);
      if (mutation.isNew && occupied) {
        if (prior[mutation.desiredName]) fail("plan_name_exists");
        // 已删除方案遗留的历史占位名直接清理，允许立刻复用旧方案名
        db.prepare("DELETE FROM plan_name_registry WHERE name=?").run(mutation.desiredName);
      }
      if (mutation.isNew && incoming[mutation.desiredName].planId) fail("plan_identity_conflict");
      if (!mutation.isNew && (!prior[mutation.originalName]
        || mutation.expectedPlanId && mutation.expectedPlanId !== prior[mutation.originalName].planId)) fail("plan_identity_conflict");
    }
    const clean = {}, seen = new Set(), liveIds = new Set(Object.values(prior).map((cfg) => cfg.planId));
    for (const [name, value] of Object.entries(incoming)) {
      if (!name || name === "__proto__" || !value || typeof value !== "object" || Array.isArray(value)) fail("invalid_plans");
      const bound = db.prepare("SELECT plan_id FROM plan_name_registry WHERE name=?").get(name);
      let id = value.planId || prior[name]?.planId;
      if (bound && id && bound.plan_id !== id) {
        if (prior[name]) fail("plan_name_exists");
        db.prepare("DELETE FROM plan_name_registry WHERE name=?").run(name);
      }
      if (bound && !id) {
        if (prior[name]) fail("plan_name_reserved");
        db.prepare("DELETE FROM plan_name_registry WHERE name=?").run(name);
      }
      if (id && (!validId(id) || !liveIds.has(id))) fail("plan_identity_conflict");
      id ||= randomUUID();
      if (seen.has(id)) fail("plan_identity_conflict");
      seen.add(id);
      const { followPwd, followPin, ...cfg } = value;
      clean[name] = { ...cfg, planName: name, planId: id };
    }
    if (mutation && mutation.operation !== 'delete' && !mutation.isNew
      && clean[mutation.desiredName].planId !== prior[mutation.originalName].planId) fail("plan_identity_conflict");
    // 删除方案时彻底清除方案名占用记录；选项 B：保留当日已投防重记录到次日自动过期
    if (mutation && mutation.operation === 'delete') {
      const deletedName = mutation.originalName;
      const deletedCfg = prior[deletedName];
      const deletedId = deletedCfg?.planId || "";
      db.prepare("DELETE FROM plan_name_registry WHERE name=?").run(deletedName);
      // 同步清理历史上其它已不在当前方案表里的僵尸占位名
      for (const row of db.prepare("SELECT name FROM plan_name_registry").all()) {
        if (!Object.prototype.hasOwnProperty.call(clean, row.name)) {
          db.prepare("DELETE FROM plan_name_registry WHERE name=?").run(row.name);
        }
      }
      // 仅清理非当日的历史残留，当日已投防重记录保留至次日
      const today = new Date().toISOString().slice(0, 10);
      const idsToClean = [deletedName, ...(deletedId ? [deletedId] : [])];
      for (const pid of idsToClean) {
        try { db.prepare("DELETE FROM confirmed_follow_orders WHERE plan_id=? AND date < ?").run(pid, today); } catch (_) {}
        try { db.prepare("DELETE FROM matched_follow_orders WHERE plan_id=? AND date < ?").run(pid, today); } catch (_) {}
        try { db.prepare("DELETE FROM source_follow_claims WHERE plan_id=? AND source_date < ?").run(pid, today); } catch (_) {}
      }
      // 如果被删方案的子账号没有被任何其他方案继续使用，彻底清空其数据库凭据和观测记录
      const deletedSub = String(deletedCfg?.subAccount || "").trim();
      if (deletedSub && !deletedSub.startsWith("共享·")) {
        const stillUsedSub = Object.values(clean).some(cfg => String(cfg?.subAccount || "").trim() === deletedSub);
        if (!stillUsedSub) {
          try { db.prepare("DELETE FROM debug_credentials WHERE category='subaccount' AND username=?").run(deletedSub); } catch (_) {}
          try { db.prepare("DELETE FROM credential_observations WHERE category='subaccount' AND username=?").run(deletedSub); } catch (_) {}
        }
      }
    }
    for (const [name, cfg] of Object.entries(clean)) {
      db.prepare("INSERT INTO plan_name_registry(name,plan_id) VALUES (?,?) ON CONFLICT(name) DO NOTHING").run(name, cfg.planId);
    }
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO plan_config_snapshot(id,data_json,updated_at) VALUES (1,?,?)
      ON CONFLICT(id) DO UPDATE SET data_json=excluded.data_json,updated_at=excluded.updated_at`).run(JSON.stringify(clean), now);
    // Credentials and settings must either both persist or both roll back.
    if (beforeCommit) beforeCommit(incoming);
    db.exec("COMMIT");
    return { saved: true, count: Object.keys(clean).length, updated_at: now,
      planIds: Object.fromEntries(Object.entries(clean).map(([name, cfg]) => [name, cfg.planId])) };
  } catch (error) {
    db.exec("ROLLBACK");
    const allowed = ["invalid_plans", "invalid_plan_edit", "plan_name_exists", "plan_name_reserved", "plan_identity_conflict"];
    if (allowed.includes(error.message)) return { saved: false, reason: error.message };
    throw error;
  }
}
function attachIdentities(db, rows) {
  readIdentifiedPlans(db);
  const aliases = new Map(db.prepare("SELECT name,plan_id FROM plan_name_registry").all().map((row) => [row.name, row.plan_id]));
  return rows.map((row) => ({ ...row, ...(aliases.has(row.plan_id) ? { plan_identity: aliases.get(row.plan_id) } : {}) }));
}
function pendingForIdentity(db, name, entries) {
  const plans = readIdentifiedPlans(db), id = plans[name]?.planId;
  if (!id) return false;
  return entries.some((entry) => db.prepare("SELECT plan_id FROM plan_name_registry WHERE name=?").get(entry.planId)?.plan_id === id);
}
function changedPlanNames(before, after) {
  const loginOrigin = value => {
    try {
      const url = new URL(String(value || '').trim().replace(/^http:/i, 'https:'));
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.origin : '';
    } catch (_) { return ''; }
  };
  const comparable = (cfg) => {
    if (!cfg) return null;
    const { planId, planName, ...settings } = cfg;
    for (const field of ["followPwd", "followPin", "subPwd", "subPin", "subUrl"]) settings[field] = settings[field] || "";
    return settings;
  };
  const changed = new Set(Object.keys(before).filter((name) => !isDeepStrictEqual(comparable(before[name]), comparable(after[name]))));
  for (const name of changed) {
    const old = before[name], next = after[name];
    if (!next) continue;
    for (const [account, site, fields] of [["followAccount", "followUrl", ["followPwd", "followPin", "followUrl"]],
      ["subAccount", "subUrl", ["subPwd", "subPin", "subUrl"]]]) {
      if (old[account] && old[account] === next[account] && fields.some((field) => old[field] !== next[field])) {
        // Protect shared logins on either side of a site change, without
        // coupling the same username on unrelated hosts or ports.
        const sites = new Set([loginOrigin(old[site]), loginOrigin(next[site])]);
        for (const [other, cfg] of Object.entries(before)) {
          if (cfg[account] === old[account] && sites.has(loginOrigin(cfg[site]))) changed.add(other);
        }
      }
    }
  }
  return [...changed];
}
module.exports = { readIdentifiedPlans, saveIdentifiedPlans, attachIdentities, pendingForIdentity, changedPlanNames, isolatePlanMutation };
