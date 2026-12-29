"use strict";

// 跟投日志落盘：只记录排查所需的业务字段，绝不写入密码、PIN、Cookie、令牌或会话内容。
// 按天分文件（logs/follow-YYYYMMDD.log），单文件超过上限自动换到 .1，旧文件按天数清理。

const fs = require("node:fs");
const path = require("node:path");

// 白名单：只有这些字段允许落盘。
const ALLOWED_FIELDS = new Set([
  "event", "plan", "raceDate", "raceType", "venue", "race", "play", "horses", "amount", "reverse",
  "status", "reason", "httpStatus", "matched", "attempts", "mode", "ok", "deliveryStatus",
  "source", "action", "count", "evidence", "account", "snippet",
  "hasOpenMemberWindow", "location", "windowPull", "probePath",
]);
// 即使出现在白名单里也绝不落盘的敏感词（双保险）。
const SENSITIVE = /pass(word|wd)?|pwd|pin|coo?kie|token|auth|captcha|session|credential|secret/i;

function sanitizeFields(fields = {}) {
  const safe = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!ALLOWED_FIELDS.has(key) || SENSITIVE.test(key)) continue;
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) { safe[key] = value.slice(0, 8).map((item) => String(item).slice(0, 40)); continue; }
    if (typeof value === "object") continue;
    safe[key] = String(value).replace(/[\r\n]+/g, " ").slice(0, 240);
  }
  return safe;
}

function dayStamp(now) {
  const date = new Date(now);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

function localStamp(now) {
  const date = new Date(now);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

const LOG_FILE_PATTERN = /\.log(\.\d+)?$/i;

function pruneExpiredLogs(dir, { maxAgeMs = 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
  try {
    if (!dir || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0 || !fs.existsSync(dir)) return 0;
    const cutoff = now - maxAgeMs;
    let removed = 0;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      // 只清理日志根目录下的 .log / .log.N 文件，绝不触碰 sessions、chrome-profiles 等子目录
      if (!ent.isFile() || !LOG_FILE_PATTERN.test(ent.name)) continue;
      const full = path.join(dir, ent.name);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) {
          fs.rmSync(full, { force: true });
          removed += 1;
        }
      } catch (_) {}
    }
    return removed;
  } catch (_) {
    return 0;
  }
}

class FollowLog {
  constructor({ dir, now = () => Date.now(), maxBytes = 5 * 1024 * 1024, keepDays = 1 } = {}) {
    this.dir = dir;
    this.now = now;
    this.maxBytes = maxBytes;
    this.keepDays = keepDays;
    this.pruned = false;
  }

  filePath(stamp = dayStamp(this.now())) {
    return path.join(this.dir, `follow-${stamp}.log`);
  }

  write(event, fields = {}) {
    try {
      if (!this.dir || typeof event !== "string" || !event) return false;
      fs.mkdirSync(this.dir, { recursive: true });
      if (!this.pruned) { this.prune(); this.pruned = true; }
      const target = this.filePath();
      try {
        if (fs.statSync(target).size >= this.maxBytes) {
          const rotated = `${target}.1`;
          try { fs.rmSync(rotated, { force: true }); } catch (_) {}
          fs.renameSync(target, rotated);
        }
      } catch (_) {}
      const when = new Date(this.now());
      const line = JSON.stringify({ ts: localStamp(this.now()), iso: when.toISOString(), event, ...sanitizeFields(fields) });
      fs.appendFileSync(target, line + "\n", "utf8");
      return true;
    } catch (_) {
      return false;
    }
  }

  prune() {
    if (!Number.isSafeInteger(this.keepDays) || this.keepDays <= 0) return 0;
    return pruneExpiredLogs(this.dir, {
      maxAgeMs: this.keepDays * 24 * 60 * 60 * 1000,
      now: this.now(),
    });
  }
}

module.exports = { FollowLog, sanitizeFields, dayStamp, pruneExpiredLogs };
