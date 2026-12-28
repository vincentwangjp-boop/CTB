"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const https = require("node:https");
const zlib = require("node:zlib");
const { createHash, randomBytes } = require("node:crypto");

const FORBIDDEN_PREFIXES = ["data/", "logs/", ".venv/", "node_modules/", "ms-playwright/"];
const FORBIDDEN_EXACT = new Set(["update_config.json"]);

let runtimeClientLabel = "";

function setRuntimeClientLabel(label) {
  const clean = String(label || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 60);
  if (clean) runtimeClientLabel = clean;
}

function resolveAutoClientLabel(appRoot, cfg) {
  if (cfg && typeof cfg.clientLabel === "string" && cfg.clientLabel.trim()) {
    return cfg.clientLabel.trim().slice(0, 60);
  }
  const parts = [];
  // 1. 共享客户端的客户编号（connection.json）
  for (const sub of ["shared-client", "full-client"]) {
    try {
      const connFile = path.join(appRoot, "data", sub, "connection.json");
      if (fs.existsSync(connFile)) {
        const obj = JSON.parse(fs.readFileSync(connFile, "utf8"));
        if (obj && obj.id && String(obj.id).trim()) {
          parts.push(`客户:${String(obj.id).trim()}`);
          break;
        }
      }
    } catch (_) {}
  }
  // 2. 运行时捕获到的登录账号名（不含密码/PIN）
  if (runtimeClientLabel && !parts.includes(runtimeClientLabel)) {
    parts.push(runtimeClientLabel);
  }
  return parts.join(" / ").slice(0, 60);
}

const UPDATE_SERVER_MIGRATIONS = {
  "http://47.76.117.80:8788": "http://149.104.0.175:8788",
};

function loadUpdateConfig(appRoot) {
  const cfgPath = path.join(appRoot, "update_config.json");
  if (!fs.existsSync(cfgPath)) return null;
  try {
    const raw = fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, "");
    const cfg = JSON.parse(raw);
    if (!cfg || cfg.enabled === false || !cfg.serverUrl || !cfg.channel) return null;
    const normalized = String(cfg.serverUrl).trim().replace(/\/+$/, "");
    if (UPDATE_SERVER_MIGRATIONS[normalized]) {
      cfg.serverUrl = UPDATE_SERVER_MIGRATIONS[normalized];
      try {
        const tmp = cfgPath + ".mig.tmp";
        fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", "utf8");
        fs.renameSync(tmp, cfgPath);
      } catch (_) {}
    }
    return cfg;
  } catch (_) {
    return null;
  }
}

function saveVersionToConfig(appRoot, newVersion) {
  const cfgPath = path.join(appRoot, "update_config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, ""));
  cfg.version = String(newVersion);
  cfg.lastUpdatedAt = new Date().toISOString();
  const tmp = cfgPath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, cfgPath);
}

function getOrCreateMachineId(appRoot) {
  const dataDir = path.join(appRoot, "data");
  const idFile = path.join(dataDir, "machine_id.txt");
  try {
    if (fs.existsSync(idFile)) {
      const existing = fs.readFileSync(idFile, "utf8").trim();
      if (existing) return existing;
    }
    fs.mkdirSync(dataDir, { recursive: true });
    const generated = `${os.hostname().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16) || "pc"}-${randomBytes(6).toString("hex")}`;
    fs.writeFileSync(idFile, generated, "utf8");
    return generated;
  } catch (_) {
    return `${os.hostname().slice(0, 16) || "pc"}-ephemeral`;
  }
}

function httpRequest(urlStr, { method = "GET", headers = {}, body = null, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (e) {
      reject(new Error("invalid_url"));
      return;
    }
    const mod = parsed.protocol === "https:" ? https : http;
    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("request_timeout"));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

/**
 * 纯 Node.js ZIP 解析器（支持 STORE 与 DEFLATE，零外部依赖）。
 */
function extractZipEntries(zipBuf) {
  // 从末尾向前查找 End of Central Directory (0x06054b50)
  const minEocd = 22;
  if (zipBuf.length < minEocd) throw new Error("zip_too_small");
  let eocdOffset = -1;
  const searchStart = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - minEocd; i >= searchStart; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("zip_eocd_not_found");

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const entries = [];
  let ptr = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (ptr + 46 > zipBuf.length || zipBuf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error("zip_central_dir_corrupt");
    }
    const method = zipBuf.readUInt16LE(ptr + 10);
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(ptr + 42);
    const name = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8").replace(/\\/g, "/");
    ptr += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue;

    if (localHeaderOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error("zip_local_header_corrupt");
    }
    const lhNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const compData = zipBuf.subarray(dataStart, dataStart + compSize);

    let data;
    if (method === 0) {
      data = Buffer.from(compData);
    } else if (method === 8) {
      data = zlib.inflateRawSync(compData);
    } else {
      throw new Error(`zip_unsupported_method_${method}`);
    }
    entries.push({ name, data });
  }
  return entries;
}

function validateRelativeTarget(name) {
  const norm = String(name || "").replace(/\\/g, "/");
  if (!norm || norm.startsWith("/") || /^[a-zA-Z]:/.test(norm) || norm.split("/").includes("..")) {
    throw new Error(`illegal_patch_path:${norm}`);
  }
  const low = norm.toLowerCase();
  if (FORBIDDEN_EXACT.has(low) || FORBIDDEN_PREFIXES.some((p) => low.startsWith(p)) || low.endsWith(".db")) {
    throw new Error(`forbidden_patch_path:${norm}`);
  }
  return norm;
}

async function checkForUpdate(appRoot) {
  const cfg = loadUpdateConfig(appRoot);
  if (!cfg) return { ok: false, skipped: true, reason: "disabled_or_missing_config" };
  const machineId = getOrCreateMachineId(appRoot);
  const qs = new URLSearchParams({
    channel: cfg.channel,
    version: cfg.version || "0.0.0",
    machine: machineId,
    hostname: os.hostname(),
    label: resolveAutoClientLabel(appRoot, cfg),
  });
  const baseUrl = cfg.serverUrl.replace(/\/+$/, "");
  const res = await httpRequest(`${baseUrl}/api/update/check?${qs.toString()}`, {
    method: "GET",
    headers: cfg.clientToken ? { "X-Client-Token": cfg.clientToken } : {},
    timeoutMs: Math.max(Number(cfg.checkTimeoutMs) || 0, 12000),
  });
  if (res.status !== 200) {
    throw new Error(`update_check_http_${res.status}`);
  }
  const data = JSON.parse(res.body.toString("utf8"));
  return { ...data, config: cfg };
}

async function downloadAndApplyUpdate(appRoot, updateInfo, onProgress = () => {}) {
  const cfg = updateInfo.config || loadUpdateConfig(appRoot);
  if (!cfg) throw new Error("missing_update_config");
  const baseUrl = cfg.serverUrl.replace(/\/+$/, "");
  const dlUrl = updateInfo.downloadUrl.startsWith("http")
    ? updateInfo.downloadUrl
    : `${baseUrl}${updateInfo.downloadUrl}`;

  onProgress("正在下载升级补丁...");
  const res = await httpRequest(dlUrl, {
    method: "GET",
    headers: cfg.clientToken ? { "X-Client-Token": cfg.clientToken } : {},
    timeoutMs: 60000,
  });
  if (res.status !== 200) throw new Error(`download_http_${res.status}`);

  onProgress("正在校验补丁 SHA256 完整性...");
  const actualHash = createHash("sha256").update(res.body).digest("hex");
  if (updateInfo.sha256 && actualHash.toLowerCase() !== String(updateInfo.sha256).toLowerCase()) {
    throw new Error("sha256_mismatch");
  }

  onProgress("正在解析补丁文件...");
  const entries = extractZipEntries(res.body);
  if (!entries.length) throw new Error("empty_patch_zip");

  const resolvedRoot = path.resolve(appRoot);
  let cleanupDeleteList = [];
  let syncManifest = null;
  const fileEntries = [];
  for (const entry of entries) {
    const norm = validateRelativeTarget(entry.name);
    if (norm === "_cleanup.json") {
      try {
        const parsed = JSON.parse(entry.data.toString("utf8"));
        if (Array.isArray(parsed?.delete)) cleanupDeleteList = parsed.delete;
      } catch (_) {}
      continue;
    }
    if (norm === "_manifest.json") {
      try {
        const parsed = JSON.parse(entry.data.toString("utf8"));
        if (Array.isArray(parsed?.files) && parsed.files.length >= 10) {
          syncManifest = parsed;
        }
      } catch (_) {}
      continue;
    }
    const dest = path.resolve(resolvedRoot, norm);
    if (!dest.startsWith(resolvedRoot + path.sep)) {
      throw new Error(`path_escape:${norm}`);
    }
    fileEntries.push({ norm, dest, data: entry.data });
  }
  if (!fileEntries.length && !cleanupDeleteList.length) throw new Error("empty_patch_zip");

  // 备份原有文件，确保任何异常都能完整回滚
  onProgress("正在备份旧文件并写入更新...");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = path.join(resolvedRoot, "data", "update_backup", `${cfg.version || "old"}_${stamp}`);
  const backedUp = [];
  const createdNew = [];

  try {
    for (const entry of fileEntries) {
      const { norm, dest } = entry;
      if (fs.existsSync(dest)) {
        const bDest = path.join(backupDir, norm);
        fs.mkdirSync(path.dirname(bDest), { recursive: true });
        fs.copyFileSync(dest, bDest);
        backedUp.push({ dest, bDest });
      } else {
        createdNew.push(dest);
      }
    }

    for (const entry of fileEntries) {
      const { dest, data } = entry;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const tmp = dest + ".upd_tmp";
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, dest);
    }

    for (const rel of cleanupDeleteList) {
      try {
        const norm = validateRelativeTarget(String(rel || ""));
        const top = norm.split("/")[0].toLowerCase();
        if (["data", "node_modules", "python-portable"].includes(top) || norm.toLowerCase().endsWith(".exe")) continue;
        const target = path.resolve(resolvedRoot, norm);
        if (!target.startsWith(resolvedRoot + path.sep)) continue;
        if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
      } catch (_) {}
    }

    // 根据 _manifest.json 自动同步清理 5 个纯代码目录中不再需要的旧代码文件（绝不触碰 data/logs/运行环境/exe）
    if (syncManifest) {
      const ALLOWED_DIRS = new Set(["ctb988_login", "electron", "follow_bet", "renderer", "sharing"]);
      const ALLOWED_EXTS = new Set([".js", ".py", ".html", ".css"]);
      const dirs = (Array.isArray(syncManifest.managedDirs) ? syncManifest.managedDirs : [...ALLOWED_DIRS])
        .map((d) => String(d || "").trim()).filter((d) => ALLOWED_DIRS.has(d));
      const exts = new Set((Array.isArray(syncManifest.managedExts) ? syncManifest.managedExts : [...ALLOWED_EXTS])
        .map((e) => String(e || "").toLowerCase()).filter((e) => ALLOWED_EXTS.has(e)));
      const keepSet = new Set(syncManifest.files.map((f) => String(f || "").replace(/\\/g, "/").replace(/^\/+/, "")));

      const walkPrune = (dirAbs) => {
        if (!fs.existsSync(dirAbs)) return;
        for (const dirent of fs.readdirSync(dirAbs, { withFileTypes: true })) {
          const full = path.join(dirAbs, dirent.name);
          if (dirent.isDirectory()) {
            if (dirent.name === "__pycache__") continue;
            walkPrune(full);
            try {
              if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
            } catch (_) {}
          } else if (dirent.isFile()) {
            const ext = path.extname(dirent.name).toLowerCase();
            if (!exts.has(ext)) continue;
            const rel = path.relative(resolvedRoot, full).replace(/\\/g, "/");
            if (!keepSet.has(rel)) {
              try {
                const bDest = path.join(backupDir, rel);
                fs.mkdirSync(path.dirname(bDest), { recursive: true });
                fs.copyFileSync(full, bDest);
                backedUp.push({ dest: full, bDest });
                fs.unlinkSync(full);
              } catch (_) {}
            }
          }
        }
      };

      for (const dirName of dirs) {
        const dirAbs = path.join(resolvedRoot, dirName);
        walkPrune(dirAbs);
        try {
          if (fs.existsSync(dirAbs) && fs.readdirSync(dirAbs).length === 0) fs.rmdirSync(dirAbs);
        } catch (_) {}
      }
    }

    saveVersionToConfig(resolvedRoot, updateInfo.latestVersion);
    try {
      const backupRoot = path.dirname(backupDir);
      const keepName = path.basename(backupDir);
      for (const name of fs.readdirSync(backupRoot)) {
        if (name !== keepName) fs.rmSync(path.join(backupRoot, name), { recursive: true, force: true });
      }
    } catch (_) {}
  } catch (err) {
    // 回滚
    for (const item of backedUp) {
      try { fs.copyFileSync(item.bDest, item.dest); } catch (_) {}
    }
    for (const newFile of createdNew) {
      try { if (fs.existsSync(newFile)) fs.unlinkSync(newFile); } catch (_) {}
    }
    throw err;
  }

  onProgress("升级完成，正在重启软件...");
  return { ok: true, newVersion: updateInfo.latestVersion, updatedFiles: fileEntries.length };
}

function buildUpdateWindowHtml(info) {
  const esc = (s) => String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
    body{margin:0;background:#0f172a;color:#f1f5f9;font-family:"Microsoft YaHei",sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;user-select:none}
    .box{width:380px;padding:22px;border-radius:12px;background:#1e293b;border:1px solid #334155;box-shadow:0 12px 30px rgba(0,0,0,.45)}
    h3{margin:0 0 8px;font-size:16px;color:#60a5fa}
    .ver{font-size:12px;color:#94a3b8;margin-bottom:10px}
    .notes{font-size:13px;background:#0f172a;padding:10px;border-radius:6px;margin-bottom:12px;max-height:76px;overflow:auto;white-space:pre-wrap}
    .status{font-size:13px;color:#4ade80;font-weight:600}
    .err{color:#f87171}
  </style></head><body><div class="box">
    <h3>发现重要更新，正在自动升级</h3>
    <div class="ver">当前版本 v${esc(info.currentVersion)} → 最新版本 v${esc(info.latestVersion)}</div>
    <div class="notes">${esc(info.notes || "优化系统稳定性与修复已知问题")}</div>
    <div id="st" class="status">正在连接升级服务器...</div>
  </div></body></html>`;
}

/**
 * 启动期强制更新拦截器：
 * - 若有强制更新：弹出升级进度窗 -> 下载校验覆盖 -> 自动重启（返回 true 表示已接管启动流程）
 * - 若无更新或服务器暂不可达：返回 false，正常打开主窗口
 */
async function runStartupUpdateCheck(appRoot, { app, BrowserWindow }) {
  let check;
  try {
    check = await checkForUpdate(appRoot);
  } catch (_) {
    // 启动瞬间若并发扫描抢占导致首次超时，等 2 秒重试一次
    await new Promise((r) => setTimeout(r, 2000));
    try { check = await checkForUpdate(appRoot); }
    catch (_) { return false; }
  }
  if (!check || !check.ok || !check.hasUpdate) return false;
  // 非强制更新时也允许静默或后续处理；强制更新时立即拦截升级并隐藏业务窗口
  if (!check.force) return false;
  try {
    for (const w of BrowserWindow.getAllWindows()) {
      if (w && !w.isDestroyed()) w.hide();
    }
  } catch (_) {}

  const win = new BrowserWindow({
    width: 440,
    height: 250,
    frame: false,
    resizable: false,
    closable: false,
    alwaysOnTop: true,
    center: true,
    backgroundColor: "#0f172a",
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  const htmlUrl = "data:text/html;charset=utf-8," + encodeURIComponent(buildUpdateWindowHtml(check));
  await win.loadURL(htmlUrl);

  const setStatus = (text, isErr = false) => {
    if (win.isDestroyed()) return;
    const safe = JSON.stringify(String(text));
    win.webContents.executeJavaScript(
      `(() => { const el = document.getElementById('st'); if (el) { el.textContent = ${safe}; el.className = ${isErr ? "'status err'" : "'status'"}; } })()`
    ).catch(() => {});
  };

  try {
    await downloadAndApplyUpdate(appRoot, check, (msg) => setStatus(msg));
    await new Promise((r) => setTimeout(r, 900));
    if (!win.isDestroyed()) win.destroy();
    app.relaunch();
    app.exit(0);
    return true;
  } catch (err) {
    setStatus(`升级失败（${err.message}），5 秒后自动退出，请检查网络后重试`, true);
    await new Promise((r) => setTimeout(r, 5000));
    if (!win.isDestroyed()) win.destroy();
    app.exit(1);
    return true;
  }
}

module.exports = {
  loadUpdateConfig,
  getOrCreateMachineId,
  setRuntimeClientLabel,
  resolveAutoClientLabel,
  checkForUpdate,
  downloadAndApplyUpdate,
  extractZipEntries,
  runStartupUpdateCheck,
};
