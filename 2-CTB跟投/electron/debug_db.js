"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { validateMatchedEvidence } = require("../follow_bet/unsettled_confirmation");
const RaceIdentity = require('../renderer/modules/follow_rules');
const { readIdentifiedPlans, saveIdentifiedPlans, attachIdentities, pendingForIdentity } = require("./plan_identity");

let dbInstance = null;
let currentDbPath = null;
let isDebugModeEnabled = true; // 调试模式默认为开
const defaultDbPath = path.join(__dirname, "..", "data", "debug_credentials.db");

// Login callers upgrade HTTP to HTTPS. Keep host and port boundaries intact.
function credentialOrigin(value) {
  try {
    const url = new URL(String(value || '').trim().replace(/^http:/i, 'https:'));
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.origin : '';
  } catch (_) { return ''; }
}

function migrateCredentialSites(db) {
  if (db.prepare('PRAGMA table_info(debug_credentials)').all().some(field => field.name === 'origin')) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE debug_credentials_site_migration (
      id INTEGER PRIMARY KEY AUTOINCREMENT, category TEXT NOT NULL, username TEXT NOT NULL,
      password TEXT NOT NULL, pin TEXT NOT NULL, url TEXT NOT NULL, updated_at TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT '', UNIQUE(category,username,origin))`);
    const insert = db.prepare('INSERT INTO debug_credentials_site_migration VALUES(?,?,?,?,?,?,?,?)');
    for (const row of db.prepare('SELECT * FROM debug_credentials ORDER BY id').all()) {
      insert.run(row.id,row.category,row.username,row.password,row.pin,row.url,row.updated_at,credentialOrigin(row.url));
    }
    // Preserve the pre-upgrade table for recovery, never as a login fallback.
    db.exec(`ALTER TABLE debug_credentials RENAME TO debug_credentials_legacy_archive;
      ALTER TABLE debug_credentials_site_migration RENAME TO debug_credentials; COMMIT;`);
  } catch (error) { try { db.exec('ROLLBACK'); } catch (_) {} throw error; }
}

function migrateConfirmedLedger(db) {
  const fields = new Set(db.prepare("PRAGMA table_info(confirmed_follow_orders)").all().map((row) => row.name));
  for (const field of ["plan_id", "origin", "venue", "event_scope", "direction"]) {
    if (!fields.has(field)) db.exec(`ALTER TABLE confirmed_follow_orders ADD COLUMN ${field} TEXT NOT NULL DEFAULT ''`);
  }
  const oldUnique = db.prepare("PRAGMA index_list(confirmed_follow_orders)").all().some((index) => {
    if (!index.unique) return false;
    const names = db.prepare(`PRAGMA index_info("${index.name.replaceAll('"', '""')}")`).all().map((row) => row.name);
    return names.join(",") === "follow_account,receipt_id";
  });
  if (!oldUnique) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE confirmed_follow_orders_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, follow_account TEXT NOT NULL,
      target_member TEXT NOT NULL DEFAULT '', race TEXT NOT NULL, horse TEXT NOT NULL, play TEXT NOT NULL,
      amount REAL NOT NULL, receipt_id TEXT NOT NULL, created_at TEXT NOT NULL,
      plan_id TEXT NOT NULL DEFAULT '', origin TEXT NOT NULL DEFAULT '', venue TEXT NOT NULL DEFAULT '',
      event_scope TEXT NOT NULL DEFAULT '', direction TEXT NOT NULL DEFAULT '',
      UNIQUE(origin, follow_account, receipt_id));
      INSERT INTO confirmed_follow_orders_ledger
      SELECT id,date,follow_account,target_member,race,horse,play,amount,receipt_id,created_at,
        plan_id,origin,venue,event_scope,direction FROM confirmed_follow_orders;
      DROP TABLE confirmed_follow_orders;
      ALTER TABLE confirmed_follow_orders_ledger RENAME TO confirmed_follow_orders;
      CREATE INDEX idx_confirmed_orders_date ON confirmed_follow_orders(date);
      CREATE INDEX idx_confirmed_orders_acct ON confirmed_follow_orders(follow_account);
      COMMIT;`);
  } catch (error) { try { db.exec("ROLLBACK"); } catch (_) {} throw error; }
}

function protectDatabasePath(targetPath) {
  const dir = path.dirname(targetPath);
  const isDataDirectory = path.basename(dir) === "data";
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (isDataDirectory) fs.chmodSync(dir, 0o700);
  try {
    fs.closeSync(fs.openSync(targetPath, "wx", 0o600));
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  fs.chmodSync(targetPath, 0o600);
}

/**
 * 获取或初始化本地 SQLite 数据库实例
 * @param {string} [customPath] 自定义数据库路径（主要供单元测试使用）
 */
function getDatabase(customPath) {
  const targetPath = customPath || currentDbPath || defaultDbPath;

  protectDatabasePath(targetPath);

  if (dbInstance && currentDbPath === targetPath) {
    return dbInstance;
  }

  if (dbInstance) {
    closeDatabase();
  }

  const db = new DatabaseSync(targetPath);
  try {
    fs.chmodSync(targetPath, 0o600);
    // Keep synchronous waits short; subsequent scan cycles already retry
    // failed reads. WAL lets committed ledger reads coexist with a writer.
    db.exec("PRAGMA busy_timeout=250; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-16000; PRAGMA mmap_size=67108864;");
  } catch (error) {
    db.close();
    throw error;
  }
  dbInstance = db;
  currentDbPath = targetPath;

  try {

    // 初始化明文凭证表
    dbInstance.exec(`
      CREATE TABLE IF NOT EXISTS debug_credentials (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category TEXT NOT NULL,
        username TEXT NOT NULL,
        password TEXT NOT NULL,
        pin TEXT NOT NULL,
        url TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        origin TEXT NOT NULL DEFAULT '',
        UNIQUE(category, username, origin)
      )
    `);
    migrateCredentialSites(dbInstance);
    dbInstance.exec(`CREATE TABLE IF NOT EXISTS credential_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT, category TEXT NOT NULL, username TEXT NOT NULL,
      password TEXT NOT NULL, pin TEXT NOT NULL, url TEXT NOT NULL,
      input_only INTEGER NOT NULL, created_at TEXT NOT NULL)`);

    dbInstance.exec(`
      CREATE TABLE IF NOT EXISTS plan_config_snapshot (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        data_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS plan_name_registry (name TEXT PRIMARY KEY, plan_id TEXT NOT NULL)
    `);

    // 初始化已投注单持久化防重表（按天自动隔离，仅固定金额防重，选项甲 + 选项 A）
    dbInstance.exec(`
      CREATE TABLE IF NOT EXISTS follow_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        follow_account TEXT NOT NULL,
        race TEXT NOT NULL,
        horse TEXT NOT NULL,
        play TEXT NOT NULL,
        amount REAL NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(date, follow_account, race, horse, play)
      )
    `);

    const confirmedFields = dbInstance.prepare("PRAGMA table_info(confirmed_follow_orders)").all();
    if (confirmedFields.length && !confirmedFields.some(field => field.name === "target_member")) {
      dbInstance.exec(`ALTER TABLE confirmed_follow_orders ADD COLUMN target_member TEXT NOT NULL DEFAULT ''`);
    }

    // 检查并自动迁移 confirmed_follow_orders 旧约束（移除阻碍大额拆单连续发包与增量跟投的 race, horse, play 复合唯一键）
    try {
      const tableInfo = dbInstance.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='confirmed_follow_orders'").get();
      if (tableInfo && tableInfo.sql && (tableInfo.sql.includes("race, horse, play") || tableInfo.sql.includes("race,horse,play"))) {
        dbInstance.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE confirmed_follow_orders_v2 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            date TEXT NOT NULL,
            follow_account TEXT NOT NULL,
            target_member TEXT NOT NULL DEFAULT '',
            race TEXT NOT NULL,
            horse TEXT NOT NULL,
            play TEXT NOT NULL,
            amount REAL NOT NULL,
            receipt_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE(follow_account, receipt_id)
          );
          INSERT OR IGNORE INTO confirmed_follow_orders_v2 (id, date, follow_account, target_member, race, horse, play, amount, receipt_id, created_at)
          SELECT id, date, follow_account, coalesce(target_member, ''), race, horse, play, amount, receipt_id, created_at
          FROM confirmed_follow_orders;
          DROP TABLE confirmed_follow_orders;
          ALTER TABLE confirmed_follow_orders_v2 RENAME TO confirmed_follow_orders;
          COMMIT;
        `);
      }
    } catch (error) {
      try { dbInstance.exec("ROLLBACK"); } catch (_) {}
      throw error;
    }

    // 真实确认回执单独存放。仅按 (follow_account, receipt_id) 防重，保证大额分笔拆单与多次增量投注顺畅落库
    dbInstance.exec(`
      CREATE TABLE IF NOT EXISTS confirmed_follow_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        follow_account TEXT NOT NULL,
        target_member TEXT NOT NULL DEFAULT '',
        race TEXT NOT NULL,
        horse TEXT NOT NULL,
        play TEXT NOT NULL,
        amount REAL NOT NULL,
        receipt_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(follow_account, receipt_id)
      );
      CREATE INDEX IF NOT EXISTS idx_confirmed_orders_date ON confirmed_follow_orders(date);
      CREATE INDEX IF NOT EXISTS idx_confirmed_orders_acct ON confirmed_follow_orders(follow_account);
    `);

    try { migrateConfirmedLedger(dbInstance); }
    catch (error) { closeDatabase(); throw error; }

    // Cumulative actual stake by local operation, independent of website receipt IDs.
    try { dbInstance.exec(`CREATE TABLE IF NOT EXISTS matched_follow_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, follow_account TEXT NOT NULL,
      target_member TEXT NOT NULL, plan_id TEXT NOT NULL, operation_key TEXT NOT NULL,
      origin TEXT NOT NULL, venue TEXT NOT NULL, event_scope TEXT NOT NULL,
      race TEXT NOT NULL, horse TEXT NOT NULL, play TEXT NOT NULL, direction TEXT NOT NULL,
      amount_cents INTEGER NOT NULL CHECK(amount_cents > 0), requested_cents INTEGER NOT NULL,
      identity_json TEXT NOT NULL, confirmation_status TEXT NOT NULL, observed_at INTEGER NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(origin, follow_account, plan_id, operation_key));
      CREATE INDEX IF NOT EXISTS matched_follow_orders_date ON matched_follow_orders(date);`); }
    catch (error) { closeDatabase(); throw error; }

    // 真实来源注单的防重凭据。须在任何呈交动作之前写入；旧的按马号防重表不迁入此表。
    dbInstance.exec(`
      CREATE TABLE IF NOT EXISTS source_follow_claims (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        plan_id TEXT NOT NULL,
        source_key TEXT NOT NULL,
        source_date TEXT NOT NULL,
        record_id TEXT NOT NULL,
        follow_account TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'reserved',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(plan_id, source_key, source_date, record_id)
      )
    `);

    return dbInstance;
  } catch (error) {
    // A partially initialized connection must never become a reusable cache.
    closeDatabase();
    throw error;
  }
}

/**
 * 获取当前调试模式开关状态（默认为开）
 */
function getDebugMode() {
  return isDebugModeEnabled;
}

/**
 * 切换或设置调试模式状态
 * @param {boolean} enabled 是否开启
 */
function setDebugMode(enabled) {
  isDebugModeEnabled = Boolean(enabled);
  return isDebugModeEnabled;
}

/**
 * 当调试模式为开时，以明文方式保存或更新凭证
 * @param {Object} param0 凭证信息
 * @param {string} param0.category 分类 (subaccount, follow, main)
 * @param {string} param0.username 用户名/子账号
 * @param {string} param0.password 密码
 * @param {string} param0.pin PIN 码
 * @param {string} param0.url 登录网址
 * @param {string} [customPath] 可选自定义数据库路径
 */
const SECRET_PREFIX = "enc:v1:";
let customCodec = null;

function configureEncryption(codec) {
  customCodec = codec && typeof codec.encrypt === "function" && typeof codec.decrypt === "function" ? codec : null;
}

function resolveSafeStorage() {
  try {
    const electron = require("electron");
    if (electron?.safeStorage && typeof electron.safeStorage.isEncryptionAvailable === "function" && electron.safeStorage.isEncryptionAvailable()) {
      return electron.safeStorage;
    }
  } catch (_) {}
  return null;
}

function encryptSecret(plain) {
  const value = String(plain || "");
  if (!value || value.startsWith(SECRET_PREFIX)) return value;
  if (customCodec) return `${SECRET_PREFIX}${customCodec.encrypt(value)}`;
  const ss = resolveSafeStorage();
  if (!ss) return value;
  return `${SECRET_PREFIX}${ss.encryptString(value).toString("base64")}`;
}

function decryptSecret(stored) {
  const value = String(stored || "");
  if (!value) return "";
  if (!value.startsWith(SECRET_PREFIX)) return value;
  const payload = value.slice(SECRET_PREFIX.length);
  try {
    if (customCodec) return String(customCodec.decrypt(payload) || "");
    const ss = resolveSafeStorage();
    if (!ss) return "";
    return ss.decryptString(Buffer.from(payload, "base64"));
  } catch (_) {
    // 拷贝到其他电脑或用户后无法解密：安全返回空字符串，提示重新输入
    return "";
  }
}

function hydrateCredentialRow(row) {
  if (!row) return null;
  return {
    ...row,
    password: decryptSecret(row.password),
    pin: decryptSecret(row.pin),
  };
}

function migratePlaintextCredentials(customPath) {
  if (!customCodec && !resolveSafeStorage()) return { ok: false, reason: "encryption_unavailable", encrypted: 0, scrubbedObservations: 0 };
  const db = getDatabase(customPath);
  const rows = db.prepare("SELECT id, password, pin FROM debug_credentials").all();
  let encrypted = 0;
  let scrubbedObservations = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    const upd = db.prepare("UPDATE debug_credentials SET password = ?, pin = ? WHERE id = ?");
    for (const row of rows) {
      const needPwd = Boolean(row.password && !String(row.password).startsWith(SECRET_PREFIX));
      const needPin = Boolean(row.pin && !String(row.pin).startsWith(SECRET_PREFIX));
      if (needPwd || needPin) {
        upd.run(needPwd ? encryptSecret(row.password) : String(row.password || ""),
          needPin ? encryptSecret(row.pin) : String(row.pin || ""), row.id);
        encrypted += 1;
      }
    }
    const obsRes = db.prepare("UPDATE credential_observations SET password = '', pin = '' WHERE password != '' OR pin != ''").run();
    scrubbedObservations = Number(obsRes?.changes || 0);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch (_) {}
    throw error;
  }
  if (encrypted > 0 || scrubbedObservations > 0) {
    try { db.exec("VACUUM"); } catch (_) {}
  }
  return { ok: true, encrypted, scrubbedObservations };
}

function saveCredential({ category = "subaccount", username = "", password = "", pin = "", url = "", inputOnly = false }, customPath) {
  if (!isDebugModeEnabled) {
    return { saved: false, reason: "debug_mode_disabled" };
  }

  const cleanUser = String(username || "").trim();
  if (!cleanUser && !inputOnly) {
    return { saved: false, reason: "empty_username" };
  }

  const db = getDatabase(customPath);
  const now = new Date().toISOString();
  // 不再向观察历史表写入明文密码/PIN
  db.prepare(`INSERT INTO credential_observations(category,username,password,pin,url,input_only,created_at)
    VALUES(?,?,?,?,?,?,?)`).run(String(category || "subaccount").trim(), cleanUser,
      "", "", String(url || "").trim(), inputOnly ? 1 : 0, now);
  if (inputOnly) return { saved: true, inputOnly: true, updated_at: now };

  const stmt = db.prepare(`
    INSERT INTO debug_credentials (category, username, password, pin, url, updated_at, origin)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(category, username, origin) DO UPDATE SET
      password = excluded.password,
      pin = excluded.pin,
      url = excluded.url,
      updated_at = excluded.updated_at
  `);

  stmt.run(
    String(category || "subaccount").trim(),
    cleanUser,
    encryptSecret(password),
    encryptSecret(pin),
    String(url || "").trim(),
    now,
    credentialOrigin(url)
  );

  return { saved: true, updated_at: now };
}

/**
 * 查询所有已保存的凭证（自动解密）
 * @param {string} [customPath] 可选自定义数据库路径
 */
function getAllCredentials(customPath) {
  const db = getDatabase(customPath);
  const stmt = db.prepare(`
    SELECT id, category, username, password, pin, url, updated_at
    FROM debug_credentials
    ORDER BY id ASC
  `);
  return stmt.all().map(hydrateCredentialRow);
}

/**
 * 根据用户名与可选分类精确获取最新明文凭证
 * @param {string} username 用户名
 * @param {string} [category] 分类 (subaccount, follow)
 * @param {string} [customPath] 可选自定义数据库路径
 */
function getCredentialByUsername(username, category, customPath, url) {
  const cleanUser = String(username || "").trim();
  if (!cleanUser) return null;
  return readCredential(getDatabase(customPath), cleanUser, category, url);
}

function readCredential(db, cleanUser, category, url) {
  try {
    const origin = url === undefined ? undefined : credentialOrigin(url);
    if (origin === '') return null;
    const fields = ['username = ?'], values = [cleanUser];
    if (category) { fields.push('category = ?'); values.push(String(category).trim()); }
    if (origin !== undefined) { fields.push('origin = ?'); values.push(origin); }
    const rows = db.prepare(`SELECT id,category,username,password,pin,url,updated_at FROM debug_credentials
      WHERE ${fields.join(' AND ')} ORDER BY id DESC LIMIT 2`).all(...values);
    // Legacy callers without a site may only use an unambiguous record.
    return rows.length === 1 ? hydrateCredentialRow(rows[0]) : null;
  } catch (_) {
    return null;
  }
}

function savePlanConfigs(plans, customPath, mutation, options = {}) {
  if (!plans || typeof plans !== "object" || Array.isArray(plans)) return { saved: false, reason: "invalid_plans" };
  const result = saveIdentifiedPlans(getDatabase(customPath), plans, mutation, options.persistFollowCredentials ? (effectivePlans) => {
    if (!isDebugModeEnabled) return;
    for (const cfg of Object.values(effectivePlans)) {
      const hasPassword = Object.prototype.hasOwnProperty.call(cfg, 'followPwd');
      const hasPin = Object.prototype.hasOwnProperty.call(cfg, 'followPin');
      if (!cfg.followAccount || (!hasPassword && !hasPin)) continue;
      const prior = getCredentialByUsername(cfg.followAccount, 'follow', customPath, cfg.followUrl);
      saveCredential({ category: 'follow', username: cfg.followAccount, url: cfg.followUrl,
        password: hasPassword ? cfg.followPwd : prior?.password || '',
        pin: hasPin ? cfg.followPin : prior?.pin || '' }, customPath);
    }
  } : undefined);
  return result.saved && options.persistFollowCredentials ? { ...result, credentialsHandled: true } : result;
}

function purgeDeletedPlanData({
  planId = "",
  followAccount = "",
  followUrl = "",
  subAccount = "",
  subUrl = "",
  keepFollowAccount = false,
  keepSubAccount = false,
} = {}, customPath) {
  const db = getDatabase(customPath);
  const cleanPlanId = String(planId || "").trim();
  const cleanFollow = String(followAccount || "").trim();
  const cleanSub = String(subAccount || "").trim();
  const followOrigin = credentialOrigin(followUrl);
  const subOrigin = credentialOrigin(subUrl);
  let deletedRows = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (cleanPlanId) {
      deletedRows += Number(db.prepare("DELETE FROM confirmed_follow_orders WHERE plan_id = ?").run(cleanPlanId)?.changes || 0);
    }
    if (cleanFollow && !keepFollowAccount) {
      deletedRows += Number(db.prepare("DELETE FROM confirmed_follow_orders WHERE plan_id = '' AND follow_account = ?").run(cleanFollow)?.changes || 0);
      if (followOrigin) {
        deletedRows += Number(db.prepare("DELETE FROM debug_credentials WHERE category = 'follow' AND username = ? AND (origin = ? OR origin = '')").run(cleanFollow, followOrigin)?.changes || 0);
      } else {
        deletedRows += Number(db.prepare("DELETE FROM debug_credentials WHERE category = 'follow' AND username = ?").run(cleanFollow)?.changes || 0);
      }
      deletedRows += Number(db.prepare("DELETE FROM credential_observations WHERE category = 'follow' AND username = ?").run(cleanFollow)?.changes || 0);
    }
    if (cleanSub && !keepSubAccount && !cleanSub.startsWith("共享·")) {
      if (subOrigin) {
        deletedRows += Number(db.prepare("DELETE FROM debug_credentials WHERE category = 'subaccount' AND username = ? AND (origin = ? OR origin = '')").run(cleanSub, subOrigin)?.changes || 0);
      } else {
        deletedRows += Number(db.prepare("DELETE FROM debug_credentials WHERE category = 'subaccount' AND username = ?").run(cleanSub)?.changes || 0);
      }
      deletedRows += Number(db.prepare("DELETE FROM credential_observations WHERE category = 'subaccount' AND username = ?").run(cleanSub)?.changes || 0);
    }
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch (_) {}
    throw error;
  }
  if (deletedRows > 0) {
    try { db.exec("VACUUM"); } catch (_) {}
  }
  return { ok: true, deletedRows };
}

// Explicit one-time upgrade, called before the desktop window or login
// workers exist. Ordinary reads and later custom site choices stay read-only.
function migrateSourcePlanUrls(customPath) {
  const db = getDatabase(customPath), target = "https://www.ctbwp.com";
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS plan_source_url_upgrade (
      id INTEGER PRIMARY KEY CHECK(id=1), previous_snapshot TEXT, applied_at TEXT NOT NULL)`);
    if (db.prepare("SELECT id FROM plan_source_url_upgrade WHERE id=1").get()) {
      db.exec("COMMIT"); return { applied: false, changed: 0 };
    }
    const row = db.prepare("SELECT data_json FROM plan_config_snapshot WHERE id=1").get();
    const plans = row ? JSON.parse(row.data_json) : {};
    if (!plans || typeof plans !== "object" || Array.isArray(plans)) throw new Error("invalid_plans");
    const candidates = new Map();
    let changed = 0;
    for (const cfg of Object.values(plans)) {
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new Error("invalid_plans");
      if (!cfg.subAccount || cfg.sharedMemberId) continue;
      const user = String(cfg.subAccount).trim();
      const old = cfg.subUrl ? getCredentialByUsername(user, "subaccount", customPath, cfg.subUrl) : null;
      if (old) {
        const list = candidates.get(user) || [];
        list.push(old); candidates.set(user, list);
      }
      if (cfg.subUrl !== target) { cfg.subUrl = target; changed++; }
    }
    // Keep every old record. A current CTBWP record, including an intentional
    // blank, wins; conflicting old-site passwords are never guessed.
    if (isDebugModeEnabled) for (const [user, list] of candidates) {
      if (getCredentialByUsername(user, "subaccount", customPath, target)) continue;
      const variants = new Set(list.map(item => JSON.stringify([item.password, item.pin])));
      if (variants.size === 1) saveCredential({ category: "subaccount", username: user,
        password: list[0].password, pin: list[0].pin, url: target }, customPath);
    }
    const now = new Date().toISOString();
    db.prepare("INSERT INTO plan_source_url_upgrade(id,previous_snapshot,applied_at) VALUES(1,?,?)")
      .run(row?.data_json ?? null, now);
    if (changed) db.prepare("UPDATE plan_config_snapshot SET data_json=?,updated_at=? WHERE id=1")
      .run(JSON.stringify(plans), now);
    db.exec("COMMIT"); return { applied: true, changed };
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

// One-time startup migration: switch saved plan default URLs (followUrl & subUrl)
// to https://www.ctb288.net while copying credentials so passwords/PINs never break.
// After this one-time migration, any URL chosen by the user is respected.
function migratePlanUrlsToCtb288(customPath) {
  const db = getDatabase(customPath), target = "https://www.ctb288.net";
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS plan_url_upgrade_ctb288 (
      id INTEGER PRIMARY KEY CHECK(id=1), previous_snapshot TEXT, applied_at TEXT NOT NULL)`);
    if (db.prepare("SELECT id FROM plan_url_upgrade_ctb288 WHERE id=1").get()) {
      db.exec("COMMIT"); return { applied: false, changed: 0 };
    }
    const row = db.prepare("SELECT data_json FROM plan_config_snapshot WHERE id=1").get();
    const plans = row ? JSON.parse(row.data_json) : {};
    if (!plans || typeof plans !== "object" || Array.isArray(plans)) throw new Error("invalid_plans");
    let changed = 0;
    const copyCredIfMissing = (username, category, oldUrl) => {
      const user = String(username || "").trim();
      if (!user || !isDebugModeEnabled) return;
      if (getCredentialByUsername(user, category, customPath, target)) return;
      const old = (oldUrl ? getCredentialByUsername(user, category, customPath, oldUrl) : null)
        || getCredentialByUsername(user, category, customPath);
      if (old) {
        saveCredential({ category, username: user, password: old.password || "", pin: old.pin || "", url: target }, customPath);
      }
    };
    for (const cfg of Object.values(plans)) {
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
      if (cfg.followAccount && cfg.followUrl !== target) {
        copyCredIfMissing(cfg.followAccount, "follow", cfg.followUrl || "https://www.ctbwp.com");
        cfg.followUrl = target;
        changed++;
      }
      if (cfg.subAccount && !cfg.sharedMemberId && cfg.subUrl !== target) {
        copyCredIfMissing(cfg.subAccount, "subaccount", cfg.subUrl || "https://www.ctbwp.com");
        cfg.subUrl = target;
        changed++;
      }
    }
    const now = new Date().toISOString();
    db.prepare("INSERT INTO plan_url_upgrade_ctb288(id,previous_snapshot,applied_at) VALUES(1,?,?)")
      .run(row?.data_json ?? null, now);
    if (changed) db.prepare("UPDATE plan_config_snapshot SET data_json=?,updated_at=? WHERE id=1")
      .run(JSON.stringify(plans), now);
    db.exec("COMMIT"); return { applied: true, changed };
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

function hydratePlanConfig(name, config, credentialFor) {
  const credential = credentialFor(config.followAccount, "follow", config.followUrl || 'https://www.ctb288.net');
  const subCredential = credentialFor(config.subAccount, "subaccount", config.subUrl || undefined);
  return {
    ...config,
    planName: name,
    followPwd: credential ? credential.password : "",
    followPin: credential ? credential.pin : "",
    subPwd: subCredential ? subCredential.password : (config.subPwd || ""),
    subPin: subCredential ? subCredential.pin : (config.subPin || ""),
    subUrl: subCredential ? subCredential.url : (config.subUrl || ""),
  };
}

// Safety checks need one current plan, not every plan's login credentials.
// Keep full identity validation and fresh reads; never cache across checks.
function loadPlanConfig(name, customPath) {
  if (typeof name !== "string" || !name || name === "__proto__") return null;
  const db = getDatabase(customPath);
  const plans = readIdentifiedPlans(db);
  if (!Object.prototype.hasOwnProperty.call(plans, name)) return null;
  return hydratePlanConfig(name, plans[name], (username, category, url) => {
    const cleanUser = String(username || "").trim();
    return cleanUser ? readCredential(db, cleanUser, category, url) : null;
  });
}

function loadPlanConfigs(customPath) {
  const db = getDatabase(customPath);
  const row = db.prepare("SELECT data_json FROM plan_config_snapshot WHERE id = 1").get();
  if (!row) return { found: false, plans: {} };
  const parsed = readIdentifiedPlans(db);
  // Reuse credentials only within this synchronous load. The next safety check
  // must read current settings and credentials, including intentionally blanks.
  const credentials = new Map();
  const credentialFor = (username, category, url) => {
    const cleanUser = String(username || "").trim();
    if (!cleanUser) return null;
    const key = JSON.stringify([cleanUser, category, typeof url, url]);
    if (!credentials.has(key)) credentials.set(key, readCredential(db, cleanUser, category, url));
    return credentials.get(key);
  };
  const plans = {};
  for (const [name, config] of Object.entries(parsed)) {
    if (!name || name === "__proto__" || !config || typeof config !== "object" || Array.isArray(config)) continue;
    plans[name] = hydratePlanConfig(name, config, credentialFor);
  }
  return { found: true, plans };
}

function attachPlanIdentities(rows, customPath) { return attachIdentities(getDatabase(customPath), rows); }
function hasPendingPlanIdentity(name, entries, customPath) { return pendingForIdentity(getDatabase(customPath), name, entries); }

/**
 * 记录一笔跟投成功的固定金额注单（按天自动隔离，选项甲 + 选项 A）
 * @param {Object} param0 注单参数
 * @param {string} [param0.date] 比赛日期 (YYYY-MM-DD)
 * @param {string} param0.followAccount 跟单账号
 * @param {string} param0.race 赛事场次
 * @param {string} param0.horse 马匹
 * @param {string} param0.play 玩法
 * @param {number} [param0.amount] 金额
 * @param {string} param0.receiptId 已确认订单回执编号
 * @param {string} param0.receiptStatus 必须为 accepted
 * @param {string} [customPath] 可选自定义数据库路径
 */
function recordFollowOrder({ date, followAccount, targetMember, race, horse, play, amount, receiptId, receiptStatus,
  planName = "", origin = "", venue = "", eventScope = "", direction = "" } = {}, customPath) {
  const cleanAccount = String(followAccount || "").trim();
  const cleanMember = String(targetMember || "").trim();
  const cleanRace = String(race || "").trim();
  const cleanHorse = String(horse || "").trim();
  const cleanPlay = String(play || "").trim();
  const orderDate = (date && String(date).trim()) || new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });

  const cleanReceiptId = String(receiptId || "").trim();
  const cleanAmount = Number(amount);
  let cleanOrigin = "";
  try { if (origin) cleanOrigin = new URL(origin).origin; } catch (_) { return { recorded: false, reason: "invalid_params" }; }
  const cleanPlan = String(planName).trim(), cleanVenue = String(venue).trim();
  const attributed = Boolean(cleanPlan || cleanOrigin || cleanVenue || eventScope || direction);
  if (attributed && (!cleanPlan || !cleanOrigin || !cleanVenue || !(["HK", "SG"].includes(eventScope) || RaceIdentity.isOverseasMarket(eventScope))
      || !["bet", "eat"].includes(direction))) return { recorded: false, reason: "invalid_params" };
  if (!cleanAccount || !cleanRace || !cleanHorse || !cleanPlay || !cleanReceiptId || receiptStatus !== "accepted" || !Number.isFinite(cleanAmount) || cleanAmount <= 0) {
    return { recorded: false, reason: "invalid_params" };
  }

  const db = getDatabase(customPath);
  const now = new Date().toISOString();
  try {
    const stmt = db.prepare(`
      INSERT OR IGNORE INTO confirmed_follow_orders
      (date, follow_account, target_member, race, horse, play, amount, receipt_id, created_at, plan_id, origin, venue, event_scope, direction)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(orderDate, cleanAccount, cleanMember, cleanRace, cleanHorse, cleanPlay, cleanAmount, cleanReceiptId, now,
      cleanPlan, cleanOrigin, cleanVenue, eventScope, direction);
    if (result.changes !== 1) {
      const prior = db.prepare("SELECT * FROM confirmed_follow_orders WHERE origin=? AND follow_account=? AND receipt_id=?")
        .get(cleanOrigin, cleanAccount, cleanReceiptId);
      const same = prior && prior.date === orderDate && prior.target_member === cleanMember && prior.race === cleanRace
        && prior.horse === cleanHorse && prior.play === cleanPlay && prior.amount === cleanAmount
        && prior.plan_id === cleanPlan && prior.venue === cleanVenue && prior.event_scope === eventScope && prior.direction === direction;
      return { recorded: false, reason: same ? "duplicate" : "receipt_conflict" };
    }
    return { recorded: true, date: orderDate, created_at: now };
  } catch (_) {
    return { recorded: false, reason: "storage_failed" };
  }
}

// Backend-only cumulative amount evidence. Not exposed through a write IPC endpoint.
function recordMatchedFollowAmount(evidence, customPath) {
  let verified;
  try { verified = validateMatchedEvidence(evidence); }
  catch (_) { return { recorded: false, reason: "invalid_matched_evidence" }; }
  const { identity, matchedCents } = verified;
  if (!RaceIdentity.marketType(identity.raceType)) return { recorded: false, reason: "invalid_matched_evidence" };
  const db = getDatabase(customPath), identityJson = JSON.stringify(identity);
  try {
    db.exec("BEGIN IMMEDIATE");
    const prior = db.prepare(`SELECT * FROM matched_follow_orders
      WHERE origin=? AND follow_account=? AND plan_id=? AND operation_key=?`)
      .get(identity.origin, identity.account, identity.plan, identity.operation);
    if (prior) {
      let reason;
      if (prior.identity_json !== identityJson) reason = "matched_identity_conflict";
      else if (matchedCents < prior.amount_cents) reason = "matched_amount_regression";
      else if (matchedCents === prior.amount_cents) reason = "duplicate";
      else if (evidence.progress.observedAt <= prior.observed_at) reason = "matched_snapshot_stale";
      if (reason) {
        db.exec("COMMIT");
        return { recorded: false, reason };
      }
      db.prepare(`UPDATE matched_follow_orders SET amount_cents=?,confirmation_status=?,observed_at=?,updated_at=?
        WHERE id=?`).run(matchedCents, evidence.progress.status, evidence.progress.observedAt, new Date().toISOString(), prior.id);
    } else {
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO matched_follow_orders
        (date,follow_account,target_member,plan_id,operation_key,origin,venue,event_scope,race,horse,play,direction,
         amount_cents,requested_cents,identity_json,confirmation_status,observed_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(identity.date, identity.account, identity.targetMember, identity.plan, identity.operation, identity.origin,
          identity.venue, RaceIdentity.marketScope(identity.raceType), identity.race, identity.horses.join("-"), identity.play,
          identity.side === "EAT" ? "eat" : "bet", matchedCents, identity.requestedCents, identityJson,
          evidence.progress.status, evidence.progress.observedAt, now, now);
    }
    db.exec("COMMIT");
    return { recorded: true, amount: matchedCents / 100, date: identity.date };
  } catch (_) {
    try { db.exec("ROLLBACK"); } catch (_) {}
    return { recorded: false, reason: "storage_failed" };
  }
}

// Both legacy receipts and amount-confirmed operations retain their distinct identities.
function loadFollowOrdersByDate(date, customPath, { strict = false } = {}) {
  const cleanDate = (date && String(date).trim()) || new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });
  const db = getDatabase(customPath);
  try {
    const stmt = db.prepare(`
      SELECT id, date, follow_account, target_member, race, horse, play, amount, receipt_id, created_at,
        plan_id, origin, venue, event_scope, direction
      FROM confirmed_follow_orders
      WHERE date = ?
      ORDER BY id ASC
    `);
    const matched = db.prepare(`SELECT id,date,follow_account,target_member,race,horse,play,
      amount_cents / 100.0 AS amount,NULL AS receipt_id,created_at,plan_id,origin,venue,event_scope,direction,
      operation_key,'unsettled_amount' AS confirmation_kind,confirmation_status
      FROM matched_follow_orders WHERE date=? ORDER BY id ASC`).all(cleanDate);
    return [...stmt.all(cleanDate), ...matched];
  } catch (error) {
    if (strict) throw error;
    return [];
  }
}

function sourceFollowIdentity({ planId, sourceKey, sourceDate, recordId, followAccount } = {}) {
  const identity = {
    planId: String(planId || "").trim(),
    sourceKey: String(sourceKey || "").trim(),
    sourceDate: String(sourceDate || "").trim(),
    recordId: String(recordId || "").trim(),
    followAccount: String(followAccount || "").trim(),
  };
  if (!identity.planId || !identity.sourceKey || !/^\d{4}-\d{2}-\d{2}$/.test(identity.sourceDate) || !identity.recordId || !identity.followAccount) {
    return null;
  }
  return identity;
}

function findSourceFollowClaim(db, identity) {
  return db.prepare(`
    SELECT id, state, follow_account FROM source_follow_claims
    WHERE plan_id = ? AND source_key = ? AND source_date = ? AND record_id = ?
  `).get(identity.planId, identity.sourceKey, identity.sourceDate, identity.recordId);
}

/** Give an identified source trade a stable local number without marking it followed. */
function observeSourceFollow(params = {}, customPath) {
  const identity = sourceFollowIdentity(params);
  if (!identity) return { observed: false, reason: "invalid_identity" };
  const db = getDatabase(customPath);
  const now = new Date().toISOString();
  try {
    const result = db.prepare(`
      INSERT OR IGNORE INTO source_follow_claims
        (plan_id, source_key, source_date, record_id, follow_account, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'seen', ?, ?)
    `).run(identity.planId, identity.sourceKey, identity.sourceDate, identity.recordId, identity.followAccount, now, now);
    const row = findSourceFollowClaim(db, identity);
    if (row.follow_account !== identity.followAccount) return { observed: false, reason: "account_changed" };
    return { observed: true, localId: row.id, state: row.state, created: result.changes === 1 };
  } catch (_) {
    return { observed: false, reason: "storage_failed" };
  }
}

/** Reserve a real source transaction before the first submission. A reservation survives restart. */
function reserveSourceFollow(params = {}, customPath) {
  const identity = sourceFollowIdentity(params);
  if (!identity) return { reserved: false, reason: "invalid_identity" };
  const db = getDatabase(customPath);
  const now = new Date().toISOString();
  try {
    const result = db.prepare(`
      INSERT OR IGNORE INTO source_follow_claims
        (plan_id, source_key, source_date, record_id, follow_account, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(identity.planId, identity.sourceKey, identity.sourceDate, identity.recordId, identity.followAccount, now, now);
    if (result.changes !== 1) {
      const promoted = db.prepare(`
        UPDATE source_follow_claims SET state = 'reserved', updated_at = ?
        WHERE plan_id = ? AND source_key = ? AND source_date = ? AND record_id = ?
          AND follow_account = ? AND state = 'seen'
      `).run(now, identity.planId, identity.sourceKey, identity.sourceDate, identity.recordId, identity.followAccount);
      if (promoted.changes !== 1) {
        const existing = findSourceFollowClaim(db, identity);
        if (existing.follow_account !== identity.followAccount) return { reserved: false, reason: "account_changed" };
        return { reserved: false, reason: "already_reserved", localId: existing.id, state: existing.state };
      }
    }
    return { reserved: true, localId: findSourceFollowClaim(db, identity).id };
  } catch (_) {
    return { reserved: false, reason: "storage_failed" };
  }
}

/** A failed or uncertain submission keeps its reservation; no automatic replay after a crash. */
function markSourceFollow(params = {}, state, customPath) {
  const identity = sourceFollowIdentity(params);
  if (!identity || !["completed", "failed", "unknown"].includes(state)) return { updated: false, reason: "invalid_params" };
  const db = getDatabase(customPath);
  try {
    const result = db.prepare(`
      UPDATE source_follow_claims SET state = ?, updated_at = ?
      WHERE plan_id = ? AND source_key = ? AND source_date = ? AND record_id = ?
        AND follow_account = ? AND state = 'reserved'
    `).run(state, new Date().toISOString(), identity.planId, identity.sourceKey, identity.sourceDate, identity.recordId, identity.followAccount);
    return result.changes === 1 ? { updated: true } : { updated: false, reason: "not_reserved" };
  } catch (_) {
    return { updated: false, reason: "storage_failed" };
  }
}

/**
 * 关闭当前数据库连接
 */
function closeDatabase() {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch (_) {
      // 忽略关闭异常
    }
    dbInstance = null;
    currentDbPath = null;
  }
}

module.exports = {
  getDatabase,
  getDebugMode,
  setDebugMode,
  configureEncryption,
  migratePlaintextCredentials,
  saveCredential,
  getAllCredentials,
  getCredentialByUsername,
  savePlanConfigs,
  purgeDeletedPlanData,
  migrateSourcePlanUrls,
  migratePlanUrlsToCtb288,
  loadPlanConfigs,
  loadPlanConfig,
  attachPlanIdentities,
  hasPendingPlanIdentity,
  recordFollowOrder,
  recordMatchedFollowAmount,
  loadFollowOrdersByDate,
  observeSourceFollow,
  reserveSourceFollow,
  markSourceFollow,
  closeDatabase,
};
