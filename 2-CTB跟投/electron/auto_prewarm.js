const { spawnSync } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");

let mockState = null;

function isWindows() {
  return process.platform === "win32";
}

function getAppRoot() {
  return path.resolve(__dirname, "..");
}

function getPrewarmCommand(options = {}) {
  const root = options.appRoot || getAppRoot();
  const isPackaged = options.isPackaged || false;
  if (isPackaged && process.execPath) {
    return `"${process.execPath}" --prewarm-daemon`;
  }
  const localElectron = path.join(root, "node_modules", "electron", "dist", "electron.exe");
  const electronExe = options.electronPath || (fs.existsSync(localElectron) ? localElectron : process.execPath);
  return `"${electronExe}" "${root}" --prewarm-daemon`;
}

function isAutoPrewarmEnabled(options = {}) {
  if (options.mock !== undefined) return Boolean(options.mock);
  if (mockState !== null) return mockState;
  if (!isWindows()) return false;

  try {
    const res = spawnSync("reg.exe", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "CTB988Prewarm"], {
      encoding: "utf8",
      windowsHide: true,
    });
    return res.status === 0 && (res.stdout || "").includes("CTB988Prewarm");
  } catch (_) {
    return false;
  }
}

function setAutoPrewarmEnabled(enabled, options = {}) {
  const shouldEnable = Boolean(enabled);
  if (options.useMock || !isWindows()) {
    mockState = shouldEnable;
    return { ok: true, enabled: shouldEnable, mock: true };
  }

  try {
    if (shouldEnable) {
      const cmd = getPrewarmCommand(options);
      const res = spawnSync("reg.exe", [
        "add",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
        "/v",
        "CTB988Prewarm",
        "/t",
        "REG_SZ",
        "/d",
        cmd,
        "/f",
      ], {
        encoding: "utf8",
        windowsHide: true,
      });
      if (res.status === 0) {
        mockState = true;
        return { ok: true, enabled: true, command: cmd };
      }
      return { ok: false, error: res.stderr || "reg_add_failed" };
    } else {
      const res = spawnSync("reg.exe", [
        "delete",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
        "/v",
        "CTB988Prewarm",
        "/f",
      ], {
        encoding: "utf8",
        windowsHide: true,
      });
      mockState = false;
      return { ok: true, enabled: false };
    }
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

let prewarmStatus = {
  active: false,
  ready: false,
  startedAt: null,
  completedAt: null,
  accounts: [],
  logs: [],
};

function getPrewarmStatus() {
  return { ...prewarmStatus };
}

function updatePrewarmStatus(patch) {
  prewarmStatus = { ...prewarmStatus, ...patch };
  return prewarmStatus;
}

async function runPrewarmCycle({
  loadPlansFn,
  verifyFollowFn,
  startSubFn,
  checkNetFn,
  logFn = () => {},
  maxWaitNetMs = 30000,
  pollNetIntervalMs = 3000,
} = {}) {
  updatePrewarmStatus({
    active: true,
    ready: false,
    startedAt: new Date().toISOString(),
    completedAt: null,
    accounts: [],
    logs: ["启动后台隐形预热登录服务..."],
  });
  logFn("启动后台隐形预热登录服务...");

  // 1. 等待开机网络通畅
  if (typeof checkNetFn === "function") {
    const startNetCheck = Date.now();
    let netOk = false;
    while (Date.now() - startNetCheck < maxWaitNetMs) {
      try {
        const netRes = await checkNetFn();
        if (netRes && (netRes.ok || netRes.connected)) {
          netOk = true;
          break;
        }
      } catch (_) {}
      logFn("等待开机网络连接就绪中...");
      await new Promise((r) => setTimeout(r, pollNetIntervalMs));
    }
    if (!netOk) {
      const warnMsg = "开机网络检测超时，仍尝试执行本地账号登录预热";
      logFn(warnMsg);
      prewarmStatus.logs.push(warnMsg);
    }
  }

  // 2. 加载方案配置
  let plans = {};
  if (typeof loadPlansFn === "function") {
    try {
      const loaded = await loadPlansFn();
      if (loaded?.reason || loaded?.plans && (typeof loaded.plans !== 'object' || Array.isArray(loaded.plans))) throw new Error('load_failed');
      if (loaded && loaded.plans) plans = loaded.plans;
    } catch (_) {
      const message = "读取方案配置失败，预热未就绪。";
      logFn(message);
      return updatePrewarmStatus({ active: false, ready: false, completedAt: new Date().toISOString(),
        logs: [...prewarmStatus.logs, message] });
    }
  }

  const planEntries = Object.entries(plans);
  if (planEntries.length === 0) {
    const doneMsg = "未检测到已配置的方案账号，预热待命完成。";
    logFn(doneMsg);
    updatePrewarmStatus({
      active: false,
      ready: true,
      completedAt: new Date().toISOString(),
      logs: [...prewarmStatus.logs, doneMsg],
    });
    return prewarmStatus;
  }

  // 3. 提取所有唯一的跟单账号与子账号
  const followAccounts = new Map();
  const subAccounts = new Map();
  const accountKey = (username, value) => {
    try { return new URL(value.trim().replace(/^http:/i, 'https:')).origin + '\n' + username; }
    catch (_) { return String(value) + '\n' + username; }
  };

  for (const [planName, config] of planEntries) {
    if (!config || typeof config !== "object") continue;
    if (config.followAccount) {
      followAccounts.set(accountKey(config.followAccount, config.followUrl || "https://www.ctb288.net"), {
        planName,
        username: config.followAccount,
        password: config.followPwd || "",
        pin: config.followPin || "",
        url: config.followUrl || "https://www.ctb288.net",
      });
    }
    const subAccount = config.subAccount || config.subUser;
    if (subAccount && !config.sharedMemberId) {
      subAccounts.set(accountKey(subAccount, config.subUrl || "https://www.ctb288.net"), {
        planName,
        username: subAccount,
        password: config.subPwd || "",
        pin: config.subPin || "",
        url: config.subUrl || "https://www.ctb288.net",
      });
    }
  }

  const results = [];

  // 4. 并发预热跟单账号
  if (typeof verifyFollowFn === "function") {
    for (const info of followAccounts.values()) {
      const acc = info.username;
      try {
        logFn(`[开机预热] 正在预热登录跟单账号: ${acc}...`);
        const res = await verifyFollowFn({
          planName: info.planName,
          username: info.username,
          password: info.password,
          pin: info.pin,
          url: info.url,
        });
        results.push({ type: "follow", account: acc, ok: Boolean(res && res.ok), error: res && res.error });
        logFn(`[开机预热] 跟单账号 ${acc} 登录状态: ${res && res.ok ? "成功就绪" : "失败"}`);
      } catch (_) {
        results.push({ type: "follow", account: acc, ok: false, error: "login_error" });
        logFn(`[开机预热] 跟单账号 ${acc} 登录异常`);
      }
    }
  }

  // 5. 并发预热子账号
  if (typeof startSubFn === "function") {
    for (const info of subAccounts.values()) {
      const sub = info.username;
      try {
        logFn(`[开机预热] 正在预热登录子账号: ${sub}...`);
        const res = await startSubFn({
          planName: info.planName,
          subParams: {
            username: info.username,
            password: info.password,
            pin: info.pin,
            url: info.url,
          },
        });
        results.push({ type: "subaccount", account: sub, ok: Boolean(res && res.ok), error: res && res.error });
        logFn(`[开机预热] 子账号 ${sub} 登录状态: ${res && res.ok ? "成功就绪" : "失败"}`);
      } catch (_) {
        results.push({ type: "subaccount", account: sub, ok: false, error: "login_error" });
        logFn(`[开机预热] 子账号 ${sub} 登录异常`);
      }
    }
  }

  const failures = results.filter(result => !result.ok).length;
  const finishMsg = `开机预热完成，共预热 ${results.length} 个账号${failures ? `，其中 ${failures} 个失败` : ""}，处于暂停待命状态。`;
  logFn(finishMsg);
  updatePrewarmStatus({
    active: false,
    ready: failures === 0 && results.length === followAccounts.size + subAccounts.size,
    completedAt: new Date().toISOString(),
    accounts: results,
    logs: [...prewarmStatus.logs, finishMsg],
  });

  return prewarmStatus;
}

module.exports = {
  isWindows,
  getPrewarmCommand,
  isAutoPrewarmEnabled,
  setAutoPrewarmEnabled,
  getPrewarmStatus,
  updatePrewarmStatus,
  runPrewarmCycle,
};
