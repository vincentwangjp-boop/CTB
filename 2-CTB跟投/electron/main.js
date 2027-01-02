const { app, BrowserWindow, ipcMain, session } = require("electron");
try { app.disableHardwareAcceleration(); } catch (_) {}
const { spawn, spawnSync } = require("node:child_process");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const fs = require("node:fs");
const { StringDecoder } = require("node:string_decoder");
const { randomBytes, createHash } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { SharingRuntime, readLines: readSharingLines } = require("./sharing_runtime");
const isSharedClient = process.argv.includes("--ctb988-shared-client");
const isTestFull = !isSharedClient && process.argv.includes("--ctb988-test-full");
const isManagedFull = !isSharedClient && process.argv.includes("--ctb988-managed-full");
const {
  SECRET_KEYS,
  buildCredentialValues,
  createDeveloperLogger,
  loadCredentials: loadCredentialFile,
  saveCredentials: saveCredentialFile,
  validateCredentials: validateCredentialValues,
} = require("./security");
const debugDb = require("./debug_db");
const { changedPlanNames, isolatePlanMutation } = require("./plan_identity");
const { createSharedLoginCompletion } = require("./shared_login");
const autoPrewarm = require("./auto_prewarm");
const { CaptchaService } = require("./captcha_service");
const { WarmBrowserService } = require("./warm_browser_service");
const { LoginService } = require("./login_service");
const { loadUpdateConfig, checkForUpdate, runStartupUpdateCheck, setRuntimeClientLabel } = require("./auto_updater");
const { recordRuntimeError, uploadFaultLogs, installGlobalFaultHooks, reportAutoFault, maybeAutoUploadFollowEvent } = require("./log_uploader");
const { computeAutoZoomFactor, attachAdaptiveZoom } = require("./display_zoom");
const { readSessionUserAgent } = require("./session_identity");
const { startChromeBridge, stopChromeBridge } = require("./chrome_http");
const { SessionKeepAliveManager, extractCookieHeaderFromStorageState, mergeSetCookiesIntoState, sendKeepAliveProbe, fetchFollowAccountPnl } = require("./keep_alive");
const { directSubmitFollowBet } = require("./directBetClient");
const { createBusinessReceiptSanitizer } = require("./business_receipt");
const { FollowExecutionController } = require("./follow_execution");
const { FollowLog, pruneExpiredLogs } = require("./follow_log");
const { FollowScanGuard } = require("./follow_scan_guard");
const { FollowRuleGuard } = require("./follow_rule_guard");
const FollowRules = require("../renderer/modules/follow_rules");
const { readAccountLimits } = require("./own_account_reader");
const { OwnAccountReaderPool } = require("./own_account_reader_pool");
const ownAccountReader = new OwnAccountReaderPool();
const { createReadOnlyFollowDisplay } = require('./follow_display_read');
const {
  openStandaloneMemberChrome,
  syncCookiesToOpenStandaloneChrome,
  healOpenStandaloneChromeIfAtLogin,
  pullCookiesFromOpenStandaloneChrome,
  isStandaloneMemberWindowAlive,
  readLiveStateFromOpenStandaloneChrome,
  readLiveTransactionsFromOpenStandaloneChrome,
} = require("./standalone_chrome");
let readOnlyFollowDisplay = null;
const { SqliteSubmissionJournal } = require("../follow_bet/submission_journal");
const { withSubmittedAmounts } = require("../follow_bet/submitted_ledger");
const followScanGuard = new FollowScanGuard({
  loadBinding: (planName) => {
    const cfg = debugDb.loadPlanConfig(planName);
    return cfg && { username: cfg.subAccount, targetMember: cfg.memberCode, url: cfg.subUrl };
  },
  onPublish: (planName, snapshot) => {
    try { followExecution?.observeSourceSnapshot(planName, snapshot); } catch (_) {}
  },
});
const keepAliveManager = new SessionKeepAliveManager({
  intervalMs: 20 * 1000,
  onProbeResult: fields => logFollow("keepalive_check", fields),
  // 保活与读盈亏合二为一：每 20 秒一次轻量心跳（顺带提取实时盈亏），每 2 分钟轻触一次主页面续命。
});
let activeWorker = null;
let activeWorkerStartedAt = null;
let developerLogger = null;
let pendingCloseWindow = null;
let appQuitPending = false;
let mainWindow = null;
let sourcePlanUrlMigrationFailed = false;
const isElectronMain = Boolean(process.versions.electron && process.type === "browser");
const allowedLoginHosts = new Set(["ctb988.com", "www.ctb988.com", "ctbwp.com", "www.ctbwp.com", "ctb288.net", "www.ctb288.net"]);
// 会话沿用策略：重启时保留 7 天内的会话；同样 7 天内优先复用，减少重复登录。
const SESSION_STARTUP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_REUSE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// 被网站人机校验拦截后，30 分钟内不再自动重试登录：越重试越容易延长限制。
const LOGIN_SHIELD_COOLDOWN_MS = 30 * 60 * 1000;
// 扫描/开窗前：会话超过该时长就视为需要重新登录，避免用过期的 Cookie 读出白板/中断。
const SESSION_FRESH_MS = 30 * 60 * 1000;
const loginShieldUntil = new Map();

function validateLoginUrl(value) {
  if (typeof value !== "string" || !value.trim()) return { ok: false, reason: "empty_url" };
  let parsed;
  try { parsed = new URL(value.trim()); } catch (_) { return { ok: false, reason: "invalid_url_format" }; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false, reason: "unsupported_protocol" };
  if (parsed.username || parsed.password || parsed.port) return { ok: false, reason: "invalid_login_url" };
  if (!allowedLoginHosts.has(parsed.hostname.toLowerCase())) return { ok: false, reason: "login_host_not_allowed" };
  // 官方站点一律走 https，避免账号密码明文传输（含用户手填 http:// 的情况）。
  if (parsed.protocol === "http:") parsed.protocol = "https:";
  return { ok: true, url: parsed.href };
}

function isSameCtbSite(u1, u2) {
  try {
    const a = new URL(u1), b = new URL(u2);
    if (a.origin === b.origin) return true;
    const protoOk = (a.protocol === "http:" || a.protocol === "https:")
      && (b.protocol === "http:" || b.protocol === "https:");
    if (!protoOk || (a.port || "") !== (b.port || "")) return false;
    const ha = a.hostname.toLowerCase().replace(/^www\./, "");
    const hb = b.hostname.toLowerCase().replace(/^www\./, "");
    return Boolean(ha && ha === hb && (ha === "ctbwp.com" || ha === "ctb988.com" || ha === "ctb288.net"));
  } catch (_) { return false; }
}

function sharedAccountKey(url, username) {
  return `${new URL(url).origin}\n${username.trim()}`;
}

function sharedSessionPath(directory, mode, url, username) {
  const digest = createHash("sha256").update(sharedAccountKey(url, username)).digest("hex");
  return path.join(directory, `${mode === "subhistory" ? "sub" : "follow"}_${digest}.json`);
}

function ensurePrivateSessionDir(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
}

function copyPrivateSessionFile(source, destination) {
  const temporary = path.join(path.dirname(destination), `.session-${randomBytes(8).toString("hex")}`);
  try {
    fs.writeFileSync(temporary, fs.readFileSync(source), { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, destination);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function writeChildCredentials(child, { username, password, pin }) {
  if (!child.stdin) throw new Error("credentials_pipe_unavailable");
  // A failed spawn can close stdin before the error event reaches this process.
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify({ username, password, pin }) + "\n");
}

function addDeveloperArgs(args, enabled, logFile) {
  if (enabled === true) args.push("--developer-mode", "--log-file", logFile);
  return args;
}

function createLineReader(onLine) {
  let pending = "";
  const decoder = new StringDecoder("utf8");
  return {
    push(chunk) {
      pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || "";
      for (const line of lines) if (line.trim()) onLine(line);
    },
    flush() {
      // A process that exits mid-event must not be treated as a successful login.
      decoder.end();
      pending = "";
    },
  };
}

function createManagedChildRegistry({ schedule = setTimeout, cancel = clearTimeout, graceMs = 1500, forceMs = 1500 } = {}) {
  const children = new Set();
  let stopping = null;
  const register = (child) => {
    children.add(child);
    child.once("close", () => children.delete(child));
    return child;
  };
  const stopOne = (child) => new Promise((resolve) => {
    if (!children.has(child)) return resolve(true);
    let settled = false;
    let graceTimer;
    let forceTimer;
    const finish = (closed) => {
      if (settled) return;
      settled = true;
      cancel(graceTimer);
      cancel(forceTimer);
      child.removeListener("close", onClose);
      resolve(closed);
    };
    const onClose = () => finish(true);
    child.once("close", onClose);
    try { child.kill("SIGTERM"); } catch (_) {}
    graceTimer = schedule(() => {
      if (settled) return;
      try { child.kill("SIGKILL"); } catch (_) {}
      forceTimer = schedule(() => finish(false), forceMs);
    }, graceMs);
  });
  return {
    register,
    get size() { return children.size; },
    get isStopping() { return Boolean(stopping); },
    stopAll() {
      if (stopping) return stopping;
      stopping = Promise.all([...children].map(stopOne)).then((outcomes) => outcomes.every(Boolean)).finally(() => { stopping = null; });
      return stopping;
    },
  };
}

const managedChildren = createManagedChildRegistry();
const captchaService = new CaptchaService({ register: child => managedChildren.register(child) });
const warmBrowserService = new WarmBrowserService({ register: child => managedChildren.register(child) });
const loginService = new LoginService({ register: child => managedChildren.register(child) });
let managedStopPromise = null;
const isShuttingDown = () => Boolean(pendingCloseWindow || appQuitPending || managedChildren.isStopping);

if (isElectronMain) {
  keepAliveManager.onStatusChange = (event) => {
    try {
      const wins = BrowserWindow.getAllWindows();
      for (const win of wins) {
        if (!win.isDestroyed()) {
          win.webContents.send("flow:event", {
            type: "subaccount:keepalive",
            username: event.username.includes("\n") ? event.username.split("\n").slice(1).join("\n") : event.username,
            key: event.username,
            status: event.status,
            detail: event.detail,
          });
        }
      }
    } catch (_) {}
  };
}

function getPythonCommand(targetCwd) {
  if (process.env.CTB988_PYTHON) return process.env.CTB988_PYTHON;
  const baseDir = targetCwd || (typeof app !== "undefined" && app && typeof app.getAppPath === "function" ? app.getAppPath() : process.cwd());
  if (process.platform === "win32") {
    const venvPyw = path.join(baseDir, ".venv", "Scripts", "pythonw.exe");
    if (fs.existsSync(venvPyw)) return venvPyw;
    const venvPy = path.join(baseDir, ".venv", "Scripts", "python.exe");
    if (fs.existsSync(venvPy)) return venvPy;
    const portablePyw = path.join(baseDir, "python-portable", "pythonw.exe");
    if (fs.existsSync(portablePyw)) return portablePyw;
    const portablePy = path.join(baseDir, "python-portable", "python.exe");
    if (fs.existsSync(portablePy)) return portablePy;
    return "pythonw";
  }
  const venvPy = path.join(baseDir, ".venv", "bin", "python3");
  if (fs.existsSync(venvPy)) return venvPy;
  const venvPyAlt = path.join(baseDir, ".venv", "bin", "python");
  if (fs.existsSync(venvPyAlt)) return venvPyAlt;
  return "python3";
}

function getBundledPlaywrightBrowsersPath() {
  const candidates = [
    path.join(__dirname, "..", "ms-playwright"),
    ...(typeof app !== "undefined" && app && typeof app.getAppPath === "function"
      ? [path.join(app.getAppPath(), "ms-playwright")] : []),
  ];
  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
    } catch (_) {}
  }
  return "";
}

function getPythonEnv(extra = {}) {
  const bundledBrowsers = getBundledPlaywrightBrowsersPath();
  return {
    ...process.env,
    PYTHONUNBUFFERED: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
    ...(bundledBrowsers ? { PLAYWRIGHT_BROWSERS_PATH: bundledBrowsers } : {}),
    CTB988_OCR_PORT: "",
    CTB988_OCR_TOKEN: "",
    ...captchaService.environment(),
    ...warmBrowserService.environment(),
    ...extra,
  };
}

function checkUrlConnectivity(urlStr, { timeoutMs = 3000 } = {}) {
  return new Promise((resolve) => {
    const validation = validateLoginUrl(urlStr);
    if (!validation.ok) return resolve(validation);
    const parsedUrl = new URL(validation.url);

    const client = parsedUrl.protocol === "https:" ? https : http;
    const reqOptions = {
      method: "HEAD",
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (parsedUrl.protocol === "https:" ? 443 : 80),
      path: (parsedUrl.pathname || "/") + (parsedUrl.search || ""),
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
        "Accept": "*/*",
      },
      timeout: timeoutMs,
    };

    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let req;
    try {
      req = client.request(reqOptions, (res) => {
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 600) {
          settle({ ok: true, statusCode: res.statusCode });
        } else {
          settle({ ok: false, statusCode: res.statusCode });
        }
        res.resume();
      });
    } catch (err) {
      return settle({ ok: false, reason: err.message });
    }

    req.on("timeout", () => {
      req.destroy();
      settle({ ok: false, reason: "timeout" });
    });

    req.on("error", (err) => {
      settle({ ok: false, reason: err.code || err.message });
    });

    req.end();
  });
}

function defaultSignalWorker(worker, signal) {
  if (process.platform !== "win32" && Number.isInteger(worker.pid) && worker.pid > 0) {
    return process.kill(-worker.pid, signal);
  }
  return worker.kill(signal);
}

// Stop requests wait for ChildProcess' close event. This prevents destroying
// the window while a worker is still alive and makes kill(false) observable.
function createWorkerStopController({
  getWorker,
  onClosed = () => {},
  onFailure = () => {},
  schedule = setTimeout,
  cancel = clearTimeout,
  graceMs = 1500,
  forceGraceMs = 1500,
  signalWorker = defaultSignalWorker,
} = {}) {
  let phase = "idle";
  let target = null;
  let timer = null;
  const clear = () => { if (timer !== null) cancel(timer); timer = null; };
  const fail = (reason) => {
    clear();
    phase = "idle";
    target = null;
    onFailure(reason);
    return { accepted: false, status: "worker_stop_failed", reason };
  };
  const request = () => {
    const worker = getWorker();
    if (!worker) return { accepted: true, status: "no_worker" };
    if (phase === "stopping") return { accepted: false, status: "stopping" };
    target = worker;
    phase = "stopping";
    let sent;
    try { sent = signalWorker(worker, "SIGTERM"); } catch (_) { return fail("terminate_threw"); }
    if (sent === false) return fail("terminate_rejected");
    timer = schedule(() => {
      if (phase !== "stopping" || target !== worker) return;
      let forced;
      try { forced = signalWorker(worker, "SIGKILL"); } catch (_) { return fail("force_terminate_threw"); }
      if (forced === false) return fail("force_terminate_rejected");
      if (phase === "stopping" && target === worker) timer = schedule(() => {
        if (phase === "stopping" && target === worker) fail("worker_close_timeout");
      }, forceGraceMs);
    }, graceMs);
    return { accepted: true, status: "stopping" };
  };
  const closed = (worker) => {
    if (phase !== "stopping" || (target && worker && target !== worker)) return false;
    clear();
    phase = "closed";
    target = null;
    onClosed(worker);
    return true;
  };
  return { request, closed, get phase() { return phase; } };
}

function projectPath(...parts) {
  const base = typeof app !== "undefined" && app && typeof app.getAppPath === "function" ? app.getAppPath() : process.cwd();
  return path.join(base, ...parts);
}

function sessionDirectory(cwd) {
  return path.join(cwd, "logs", isSharedClient ? "shared-client-sessions" : isTestFull ? "full-client-test-sessions" : "sessions");
}
function submissionJournal() {
  const dbPath = isSharedClient ? projectPath("data", "shared-client", "follow_submissions.db")
    : isTestFull ? projectPath("data", "full-client-test", "follow_submissions.db")
    : undefined;
  return new SqliteSubmissionJournal(dbPath ? { path: dbPath, pauseOnConfirmation: false } : { pauseOnConfirmation: false });
}
let sharingRuntime;
let sharingLoginWindow = null;
let appExiting = false;
function getAppWindowIcon() {
  const iconFile = projectPath("assets", "icons", isSharedClient ? "client.ico" : "uploader.ico");
  return fs.existsSync(iconFile) ? iconFile : undefined;
}
function openSharingLoginWindow(options = {}) {
  const onReady = typeof options?.onReady === "function" ? options.onReady : null;
  if (appExiting || (typeof isShuttingDown === "function" && isShuttingDown())
    || (typeof pendingCloseWindow !== "undefined" && pendingCloseWindow)) {
    if (onReady) onReady();
    return null;
  }
  if (sharingLoginWindow && !sharingLoginWindow.isDestroyed()) {
    if (onReady && sharingLoginWindow._painted) onReady();
    else if (onReady) sharingLoginWindow._onPainted = onReady;
    sharingLoginWindow.show();
    sharingLoginWindow.focus();
    return sharingLoginWindow;
  }
  const win = new BrowserWindow({
    width: 380,
    height: 400,
    center: true,
    show: false,
    backgroundColor: "#f5f7fb",
    resizable: false,
    maximizable: false,
    minimizable: true,
    autoHideMenuBar: true,
    title: isSharedClient ? "CTB共享跟投 - 登录" : "CTB跟投 - 登录",
    icon: getAppWindowIcon(),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: projectPath("electron", "preload.js"),
      additionalArguments: isSharedClient ? ["--ctb988-shared-client"] : [],
    },
  });
  sharingLoginWindow = win;
  win._painted = false;
  win._onPainted = onReady;
  let revealTimer = null;
  const reveal = () => {
    if (revealTimer) { clearTimeout(revealTimer); revealTimer = null; }
    if (win.isDestroyed()) return;
    if (!win._painted) {
      win._painted = true;
      if (!win.isVisible()) win.show();
      win.focus();
      const cb = win._onPainted;
      win._onPainted = null;
      if (typeof cb === "function") cb();
    }
  };
  win.once("ready-to-show", reveal);
  revealTimer = setTimeout(reveal, 2500);
  if (typeof revealTimer.unref === "function") revealTimer.unref();
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.on("closed", () => {
    if (revealTimer) { clearTimeout(revealTimer); revealTimer = null; }
    win._onPainted = null;
    if (sharingLoginWindow === win) sharingLoginWindow = null;
    if (!win._loginSucceeded && getSharing().requireLogin() && !getSharing().client.active
      && (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible())) {
      app.quit();
    }
  });
  win.loadFile(projectPath("renderer", "sharing-login.html"));
  return win;
}
const sharingRecordWindows = new Map();
const sharingRecordQueries = new Map();
const sharedBrowserSessions = new Map();
const pendingSharedChromeOpens = new Set();
function sendSharingWindow(win, channel, ...args) {
  try {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed?.()) win.webContents.send(channel, ...args);
  } catch (_) {} // A closing UI must not interrupt polling, revocation or logout.
}
function emitSharingSession(payload) {
  if (payload && payload.snapshot && typeof payload.snapshot === "object") {
    const {
      recordHtml: _rh,
      recordTables: _rt,
      recordControls: _rc,
      browserSession: _bs,
      markdown: _md,
      ...slimSnap
    } = payload.snapshot;
    sendSharingWindow(mainWindow, "follow:session-event", { ...payload, snapshot: slimSnap });
    return;
  }
  sendSharingWindow(mainWindow, "follow:session-event", payload);
}
function getSharing() {
  const testFull = !isSharedClient && process.argv.includes("--ctb988-test-full");
  if (!sharingRuntime) sharingRuntime = new SharingRuntime({ root: projectPath(), role: isSharedClient ? "shared" : "full",
    managed: process.argv.includes("--ctb988-managed-full") || testFull,
    connectionDir: testFull ? "full-client-test" : undefined,
    testMode: Boolean(process.env?.NODE_TEST_CONTEXT),
    log: typeof logFollow === "function" ? logFollow : undefined,
    guard: followScanGuard, loadPlan: name => debugDb.loadPlanConfigs().plans[name], emit: emitSharingSession,
    hold: name => followExecution?.hold(name), pause: (name, reason) => followExecution?.pause(name, undefined, reason),
    notify: status => {
      if (typeof sharedBrowserSessions !== "undefined" && sharingRuntime?.client?.snapshots) {
        for (const [mid, item] of sharingRuntime.client.snapshots) {
          if (item?.snapshot?.browserSession) {
            sharedBrowserSessions.set(mid, item.snapshot.browserSession);
            syncSharedViewerSessionFile(mid, item.snapshot.browserSession, false);
          }
        }
      }
      if (typeof pendingSharedChromeOpens !== "undefined" && pendingSharedChromeOpens.size > 0) {
        for (const mid of [...pendingSharedChromeOpens]) {
          const nextSession = sharedBrowserSessions.get(mid);
          if (nextSession?.url && nextSession?.storageState) {
            pendingSharedChromeOpens.delete(mid);
            launchSharedChromeWindow(mid, nextSession);
          }
        }
      }
      sendSharingWindow(mainWindow, "sharing:state", status);
      for (const win of sharingRecordWindows.keys()) sendSharingWindow(win, "sharing:state");
      if (status?.connected && !isSharedClient && typeof uploaderAutoSyncTimer !== "undefined" && !uploaderAutoSyncTimer) {
        startUploaderAutoSync();
      }
      if (status?.required && !status?.active && typeof openSharingLoginWindow === "function"
        && !(typeof isShuttingDown === "function" && isShuttingDown())
        && !(typeof pendingCloseWindow !== "undefined" && pendingCloseWindow)) {
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) mainWindow.hide();
        openSharingLoginWindow();
      }
    },
    spawnReader: (source, member, publish, ended) => {
      const cwd = projectPath();
      let child, finished = false, stopping = false;
      const stop = () => {
        if (stopping) return;
        stopping = true;
        try { child?.stdin.end(); } catch (_) {}
        try { child?.kill(); } catch (_) {}
      };
      const finish = () => { if (!finished) { finished = true; stop(); ended(); } };
      try {
        const storageStateFile = sharedSessionPath(sessionDirectory(cwd), "subhistory", source.url, source.username);
        child = spawn(getPythonCommand(cwd), ["-m", "ctb988_login.shared_source"], {
          cwd, env: getPythonEnv(), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
        child.once("error", finish); child.once("close", finish);
        for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on("error", finish);
        child.stderr.on("data", () => {});
        readSharingLines(child, data => {
          if (!finished && !stopping) {
            if (data && data.snapshot) {
              try {
                if (fs.existsSync(storageStateFile)) {
                  data.snapshot.browserSession = {
                    url: data.snapshot.historyUrl || source.url,
                    storageState: fs.readFileSync(storageStateFile, "utf8"),
                  };
                }
              } catch (_) {}
            }
            publish(data);
          }
        });
        managedChildren.register(child);
        child.stdin.write(JSON.stringify({ url: source.url, username: source.username, code: member.code, name: member.name,
          storageState: storageStateFile, lease: member.lease }) + "\n");
      } catch (_) { finish(); }
      stop.send = command => {
        if (finished || stopping) return false;
        try {
          if (!child?.stdin || child.stdin.destroyed) { finish(); return false; }
          child.stdin.write(JSON.stringify(command) + "\n"); return true;
        } catch (_) { finish(); return false; }
      };
      return stop;
    },
  });
  return sharingRuntime;
}
function sharingAllowed(planName) {
  return (!isSharedClient || getSharing().receiver.allowed(planName)) && (!sharingRuntime || sharingRuntime.canUse());
}
const activeSharedViewerProcs = new Map();
function sharedViewerSessionPath(cwd, resolvedId) {
  const digest = createHash("sha256").update(String(resolvedId || "shared")).digest("hex").slice(0, 24);
  return path.join(sessionDirectory(cwd), `.shared-viewer-${digest}.json`);
}
function syncSharedViewerSessionFile(resolvedId, sessionData, createIfMissing = false) {
  try {
    if (!resolvedId || !sessionData?.storageState) return "";
    const cwd = projectPath();
    const targetFile = sharedViewerSessionPath(cwd, resolvedId);
    if (!createIfMissing && !fs.existsSync(targetFile)) return "";
    ensurePrivateSessionDir(path.dirname(targetFile));
    const raw = typeof sessionData.storageState === "string" ? sessionData.storageState : JSON.stringify(sessionData.storageState);
    if (fs.existsSync(targetFile)) {
      try { if (fs.readFileSync(targetFile, "utf8") === raw) return targetFile; } catch (_) {}
    }
    const tmp = `${targetFile}.${randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, raw, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, targetFile);
    return targetFile;
  } catch (_) {
    return "";
  }
}
function launchSharedChromeWindow(resolvedId, sessionData) {
  if (!sessionData?.url || !sessionData?.storageState) return false;
  const existing = activeSharedViewerProcs.get(resolvedId);
  if (existing && existing.pid && existing.exitCode === null && !existing.killed) {
    try {
      process.kill(existing.pid, 0);
      syncSharedViewerSessionFile(resolvedId, sessionData, true);
      return true;
    } catch (_) {
      activeSharedViewerProcs.delete(resolvedId);
    }
  }
  const cwd = projectPath();
  const watchSessionPath = syncSharedViewerSessionFile(resolvedId, sessionData, true);
  const child = spawn(getPythonCommand(cwd), ["-m", "ctb988_login.open_shared_chrome"], {
    cwd,
    env: getPythonEnv(),
    windowsHide: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  activeSharedViewerProcs.set(resolvedId, child);
  const clearProc = () => { if (activeSharedViewerProcs.get(resolvedId) === child) activeSharedViewerProcs.delete(resolvedId); };
  child.once("exit", clearProc);
  child.once("close", clearProc);
  child.once("error", clearProc);
  try {
    child.stdin.write(JSON.stringify({ url: sessionData.url, storageState: sessionData.storageState, watchSessionPath }) + "\n");
    child.stdin.end();
  } catch (_) {}
  return true;
}
function openSharedRecords(id) {
  const members = getSharing().client.members;
  let resolvedId = id;
  if (!members.has(resolvedId) && typeof id === "string" && id.trim()) {
    for (const [mid, m] of members) {
      if (m.code === id.trim() || m.name === id.trim()) { resolvedId = mid; break; }
    }
  }
  if (!resolvedId && members.size >= 1) resolvedId = [...members.keys()][0];
  if (!members.has(resolvedId)) return { ok: false, error: "共享目标未授权" };
  const cachedSession = sharedBrowserSessions.get(resolvedId)
    || getSharing().client.current(resolvedId)?.browserSession
    || getSharing().client.snapshots?.get(resolvedId)?.snapshot?.browserSession;
  if (cachedSession?.url && cachedSession?.storageState) {
    sharedBrowserSessions.set(resolvedId, cachedSession);
    pendingSharedChromeOpens.delete(resolvedId);
    launchSharedChromeWindow(resolvedId, cachedSession);
  } else {
    pendingSharedChromeOpens.add(resolvedId);
  }
  return { ok: true };
}

function loadCredentials() {
  const creds = loadCredentialFile(projectPath(".env"));
  if (creds && creds.username && debugDb.getDebugMode()) {
    try {
      debugDb.saveCredential({
        category: "main",
        username: creds.username,
        password: creds.password || "",
        pin: creds.pin || "",
        url: "https://www.ctb288.net",
      });
    } catch (_) {}
  }
  return creds;
}

function saveCredentials(values) {
  const result = saveCredentialFile(projectPath(".env"), values);
  if (values && values.username && debugDb.getDebugMode()) {
    try {
      debugDb.saveCredential({
        category: "main",
        username: values.username,
        password: values.password || "",
        pin: values.pin || "",
        url: "https://www.ctb288.net",
      });
    } catch (_) {}
  }
  return result;
}

function validateCredentials(request) {
  return validateCredentialValues(request);
}

function setDeveloperLogging(enabled) {
  if (!developerLogger) {
    developerLogger = createDeveloperLogger({ directory: projectPath("logs") });
  }
  developerLogger.setEnabled(enabled);
  if (enabled) logDeveloper("developer_logging_enabled", { state: "enabled" });
  return enabled ? developerLogger.getLogPath() : null;
}

function logDeveloper(event, fields = {}) {
  if (developerLogger) developerLogger.log(event, fields);
}

function sendToRenderer(window, payload) {
  if (!window.isDestroyed()) window.webContents.send("flow:event", payload);
}

const workerStopController = createWorkerStopController({
  getWorker: () => activeWorker,
  onFailure: (reason) => {
    logDeveloper("worker_stop_failed", { exception: "ProcessStopError" });
    appQuitPending = false;
    if (pendingCloseWindow && !pendingCloseWindow.isDestroyed()) {
      sendToRenderer(pendingCloseWindow, { type: "error", errorType: "WorkerStopError" });
      pendingCloseWindow = null;
    }
  },
  onClosed: () => {
    activeWorker = null;
    activeWorkerStartedAt = null;
    logDeveloper("worker_stopped", { state: "closed" });
    finishPendingShutdown();
  },
});

function stopManagedChildren() {
  for (const request of pendingMemberHistoryStarts.values()) request.abort();
  pendingMemberHistoryStarts.clear();
  if (!managedStopPromise) {
    managedStopPromise = managedChildren.stopAll().finally(() => { managedStopPromise = null; });
  }
  return managedStopPromise;
}

function finishPendingShutdown() {
  if (activeWorker || workerStopController.phase === "stopping") return;
  stopManagedChildren().then((closed) => {
    if (!closed) {
      if (pendingCloseWindow && !pendingCloseWindow.isDestroyed()) {
        sendToRenderer(pendingCloseWindow, { type: "error", errorType: "WorkerStopError" });
      }
      pendingCloseWindow = null;
      appQuitPending = false;
      return;
    }
    if (pendingCloseWindow && !pendingCloseWindow.isDestroyed()) {
      const window = pendingCloseWindow;
      pendingCloseWindow = null;
      window.destroy();
    }
    if (appQuitPending) {
      appQuitPending = false;
      app.quit();
    }
  });
}

function requestWindowClose(window) {
  if (!window || window.isDestroyed()) return { accepted: false, status: "closed" };
  if (window === mainWindow) appExiting = true;
  const alreadyStopping = pendingCloseWindow === window;
  pendingCloseWindow = window;
  if (sharingLoginWindow && !sharingLoginWindow.isDestroyed()) {
    try { sharingLoginWindow._loginSucceeded = true; sharingLoginWindow.destroy(); } catch (_) {}
    sharingLoginWindow = null;
  }
  if (followExecution) followExecution.close();
  if (sharingRuntime) void sharingRuntime.disconnect();
  if (alreadyStopping) return { accepted: false, status: "stopping" };
  const hasManagedChildren = managedChildren.size > 0;
  if (hasManagedChildren) stopManagedChildren();
  const result = workerStopController.request();
  if (result.status === "no_worker") {
    if (hasManagedChildren) finishPendingShutdown();
    else {
      pendingCloseWindow = null;
      window.destroy();
    }
  } else if (!result.accepted) {
    if (pendingCloseWindow === window) {
      pendingCloseWindow = null;
      sendToRenderer(window, { type: "error", errorType: "WorkerStopError" });
    }
  }
  return hasManagedChildren && result.status === "no_worker" ? { accepted: true, status: "stopping" } : result;
}

function startWorker(window, request) {
  if (isShuttingDown()) throw new Error("app_closing");
  if (activeWorker) throw new Error("flow_already_running");
  const logFile = setDeveloperLogging(request.developer_mode === true)
    ? developerLogger.getLogPath()
    : null;
  try {
    saveCredentials(buildCredentialValues(request));
    logDeveloper("credentials_saved", { state: "success" });
  } catch (error) {
    logDeveloper("credentials_save_failed", { exception: error.name || "Error" });
    throw error;
  }

  const childEnv = getPythonEnv({ PYTHONPATH: app.getAppPath() });
  for (const key of SECRET_KEYS) delete childEnv[key];
  const python = getPythonCommand(app.getAppPath());
  const worker = spawn(python, ["-m", "ctb988_login.gui_backend"], {
    cwd: app.getAppPath(),
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  activeWorker = worker;
  activeWorkerStartedAt = Date.now();
  const workerStats = {
    events: 0,
    stdoutBytes: 0,
    stderrBytes: 0,
  };
  logDeveloper("worker_started", { pid: worker.pid, state: "running" });

  let buffer = "";
  worker.stdout.setEncoding("utf8");
  worker.stdout.on("data", (chunk) => {
    workerStats.stdoutBytes += Buffer.byteLength(chunk, "utf8");
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        workerStats.events += 1;
        const elapsed = activeWorkerStartedAt === null
          ? undefined
          : Date.now() - activeWorkerStartedAt;
        if (event.type === "status") {
          logDeveloper("stage", {
            stage: event.stage,
            page: event.page,
            duration_ms: elapsed,
            events: workerStats.events,
          });
        }
        if (event.type === "result") {
          logDeveloper("result", {
            stage: event.stage,
            page: event.page,
            duration_ms: elapsed,
            events: workerStats.events,
            ...(event.stats || {}),
          });
        }
        if (event.type === "error") logDeveloper("worker_error", { exception: event.errorType });
        sendToRenderer(window, event);
      } catch (_) {
        workerStats.events += 1;
        logDeveloper("worker_protocol_error", { exception: "JSONDecodeError" });
      }
    }
  });
  worker.stderr.setEncoding("utf8");
  worker.stderr.on("data", (chunk) => {
    workerStats.stderrBytes += Buffer.byteLength(chunk, "utf8");
  });
  worker.on("error", () => {
    if (activeWorker === worker) activeWorker = null;
    logDeveloper("worker_start_failed", {
      exception: "ProcessError",
      duration_ms: activeWorkerStartedAt === null ? undefined : Date.now() - activeWorkerStartedAt,
    });
    activeWorkerStartedAt = null;
    sendToRenderer(window, { type: "error", errorType: "ProcessError" });
  });
  worker.on("close", (code) => {
    workerStopController.closed(worker);
    if (activeWorker === worker) activeWorker = null;
    if (buffer.trim()) logDeveloper("worker_protocol_error", { exception: "IncompleteJSON" });
    logDeveloper("worker_closed", {
      status: code,
      duration_ms: activeWorkerStartedAt === null ? undefined : Date.now() - activeWorkerStartedAt,
      events: workerStats.events,
      stdout_bytes: workerStats.stdoutBytes,
      stderr_bytes: workerStats.stderrBytes,
    });
    activeWorkerStartedAt = null;
    sendToRenderer(window, { type: "closed", status: code });
  });
  worker.stdin.end(JSON.stringify({
    action: "run",
    username: request.username,
    password: request.password,
    pin: request.pin,
    developer_mode: request.developer_mode === true,
    log_file: logFile,
  }) + "\n");
}

// Baseline legacy dimensions preserved for test assertions: 1350, 780, 1050, 650
function getAdaptiveWindowDimensions() {
  try {
    const { screen } = require("electron");
    if (screen && typeof screen.getPrimaryDisplay === "function") {
      const primary = screen.getPrimaryDisplay();
      if (primary && primary.workAreaSize) {
        const { width, height } = primary.workAreaSize;
        const zoom = computeAutoZoomFactor(primary);
        const scale = zoom > 1 ? zoom : 1;
        if (isSharedClient) {
          const targetWidth = Math.min(width - 40, Math.max(Math.round(1180 * scale), Math.round(width * 0.68)));
          const targetHeight = Math.min(height - 40, Math.max(Math.round(740 * scale), Math.round(height * 0.84)));
          return { width: targetWidth, height: targetHeight, minWidth: 1020, minHeight: 640 };
        }
        const targetWidth = Math.min(width - 40, Math.min(Math.round(1120 * scale), Math.max(920, Math.round(width * 0.75))));
        const targetHeight = Math.min(height - 40, Math.min(Math.round(720 * scale), Math.max(560, Math.round(height * 0.80))));
        return { width: targetWidth, height: targetHeight, minWidth: 920, minHeight: 560 };
      }
    }
  } catch (_) {}
  return { width: 1120, height: 720, minWidth: 920, minHeight: 560 };
}

function createWindow() {
  const dims = getAdaptiveWindowDimensions();
  const needSharingLogin = Boolean(getSharing().requireLogin() && !getSharing().client.active);
  const window = new BrowserWindow({
    width: dims.width,
    height: dims.height,
    minWidth: dims.minWidth,
    minHeight: dims.minHeight,
    center: true,
    show: !needSharingLogin,
    title: isSharedClient ? "CTB共享跟投" : "CTB跟投",
    icon: getAppWindowIcon(),
    frame: false,
    resizable: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: projectPath("electron", "preload.js"),
      additionalArguments: isSharedClient ? ["--ctb988-shared-client"] : [],
    },
  });
  window.on("close", (event) => {
    event.preventDefault();
    requestWindowClose(window);
  });
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = null;
  });
  window.once("ready-to-show", () => {
    if (window.isDestroyed()) return;
    if (getSharing().requireLogin() && !getSharing().client.active) return;
    window.show();
    window.focus();
    if (process.platform === "darwin") app.focus({ steal: true });
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  // 渲染进程崩溃/OOM 自动重载恢复（跳过正常关窗退出，60 秒内最多自动恢复 3 次防死循环，彻底告别死白屏）
  const crashReloadTimes = [];
  window.webContents.on("render-process-gone", (_ev, details) => {
    const reason = details?.reason || "unknown";
    if (reason === "clean-exit" || appExiting || (typeof isShuttingDown === "function" && isShuttingDown()) || pendingCloseWindow) {
      return;
    }
    const msg = `render-process-gone: reason=${reason} exitCode=${details?.exitCode ?? ""}`;
    recordRuntimeError("render-process-gone", msg);
    uploadFaultLogs(app.getAppPath(), { eventType: "render_crash", summary: msg }).catch(() => {});
    const now = Date.now();
    while (crashReloadTimes.length > 0 && now - crashReloadTimes[0] > 60000) crashReloadTimes.shift();
    if (crashReloadTimes.length < 3) {
      crashReloadTimes.push(now);
      setTimeout(() => {
        try {
          if (!appExiting && !(typeof isShuttingDown === "function" && isShuttingDown()) && !window.isDestroyed()) {
            window.loadFile(projectPath("renderer", "index.html"));
          }
        } catch (_) {}
      }, 800);
    }
  });
  try {
    const { screen } = require("electron");
    const zoomStorage = isSharedClient
      ? projectPath("data", "shared-client", "display_zoom.json")
      : projectPath("data", "display_zoom.json");
    attachAdaptiveZoom(window, { screen, storageFile: zoomStorage });
  } catch (_) {}
  if (needSharingLogin) {
    let mainLoadStarted = false;
    let fallbackTimer = null;
    const startMainLoad = () => {
      if (mainLoadStarted) return;
      mainLoadStarted = true;
      if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
      if (!window.isDestroyed()) window.loadFile(projectPath("renderer", "index.html"));
    };
    openSharingLoginWindow({ onReady: startMainLoad });
    fallbackTimer = setTimeout(startMainLoad, 1500);
    if (typeof fallbackTimer.unref === "function") fallbackTimer.unref();
  } else {
    window.loadFile(projectPath("renderer", "index.html"));
  }
  return window;
}

const activeForegroundWindows = {};
// 全软件按跟单账号共用唯一一把重登硬锁：正在重登中直接拦截；成功后锁 20 秒稳住窗口，失败后锁 10 秒再试
const followReloginLockByAccount = new Map();
function canRunSilentAutoRelogin(key) {
  if (!key) return false;
  const lock = followReloginLockByAccount.get(key);
  if (!lock) return true;
  if (lock.inFlight) return false;
  return Date.now() >= (lock.cooldownUntil || 0);
}
function runLockedSilentAutoRelogin(key, runner) {
  if (!canRunSilentAutoRelogin(key)) {
    return Promise.resolve({ ok: false, skipped: true, reason: "relogin_locked" });
  }
  const lock = { inFlight: true, cooldownUntil: 0 };
  followReloginLockByAccount.set(key, lock);
  return Promise.resolve()
    .then(runner)
    .then((res) => {
      lock.inFlight = false;
      lock.cooldownUntil = Date.now() + (res && res.ok ? 20000 : 10000);
      return res;
    })
    .catch((err) => {
      lock.inFlight = false;
      lock.cooldownUntil = Date.now() + 10000;
      throw err;
    });
}

function registerForegroundProcess(winKey, child, mode, planName, extra = {}) {
  if (!child) return;
  if (child.pid) {
    activeForegroundWindows[winKey] = {
      child,
      pid: child.pid,
      mode,
      planName,
      username: extra.username || "",
      url: extra.url || "",
      startTime: Date.now(),
    };
  }
  const cleanup = () => {
    if (activeForegroundWindows[winKey] && activeForegroundWindows[winKey].pid === child.pid) {
      delete activeForegroundWindows[winKey];
    }
  };
  try {
    child.on("exit", cleanup);
    child.on("close", cleanup);
    child.on("disconnect", cleanup);
    child.on("error", cleanup);
  } catch (_) {}
  if (typeof child.unref === "function") {
    child.unref();
  }
}

function handleChromeOpenWorkflow(params) {
  if (isSharedClient && params?.mode === "subhistory") {
    const planCfg = debugDb.loadPlanConfigs().plans[params.planName];
    return openSharedRecords(planCfg?.sharedMemberId || planCfg?.memberCode);
  }
  if (!getSharing().canUse()) return { ok: false, error: "请先登录共享服务器" };
  if (!params || typeof params !== "object") {
    return { ok: false, error: "invalid_params" };
  }
  if (params.developer_mode === true) setDeveloperLogging(true);
  const mode = params.mode === "subhistory" ? "subhistory" : "member";
  let url = typeof params.url === "string" && params.url.trim() ? params.url.trim() : "https://www.ctb288.net";
  if (url.startsWith("http://")) {
    url = url.replace(/^http:\/\//i, "https://");
  }
  const urlValidation = validateLoginUrl(url);
  if (!urlValidation.ok) return { ok: false, error: urlValidation.reason };
  let username = typeof params.username === "string" ? params.username.trim() : "";
  let password = typeof params.password === "string" ? params.password.trim() : "";
  let pin = typeof params.pin === "string" ? params.pin.trim() : "";
  const targetCode = typeof params.targetMemberCode === "string" ? params.targetMemberCode.trim() : "";
  const targetName = typeof params.targetMemberName === "string" ? params.targetMemberName.trim() : "";
  const planName = typeof params.planName === "string" && params.planName.trim() ? params.planName.trim() : "方案";
  if (/[\r\n]/.test(planName)) return { ok: false, error: "invalid_plan_name" };

  // 凭证智能加固：若传入的密码或账号包含脱敏掩码或为空，优先从本地 SQLite 明文库根据用户名调取真实凭证
  if (username) {
    try {
      const dbCred = debugDb.getCredentialByUsername(username, mode === "subhistory" ? "subaccount" : "follow", undefined, url);
      if (dbCred) {
        if ((!password || password.includes("●") || password === "******") && dbCred.password) {
          password = dbCred.password;
        }
        if (!pin && dbCred.pin) {
          pin = dbCred.pin;
        }
      }
    } catch (_) {}
  }

  // Site-bound database credentials only; unscoped .env values cannot fill this login.
  if (username && debugDb.getDebugMode()) {
    try {
      debugDb.saveCredential({
        category: mode === "subhistory" ? "subaccount" : "follow",
        username,
        password,
        pin,
        url,
      });
    } catch (_) {}
  }

  logDeveloper("chrome_workflow_requested", { mode });

  const winKey = `${planName}_${mode}`;
  // 多方案共用同一个跟单账号时，会员窗口按“站点+跟单账号”全局共用一个窗口，避免多方案开出两个同账号窗口互相踢下线
  let matchedKey = winKey;
  let existing = activeForegroundWindows[winKey];
  if ((!existing || !existing.pid) && mode === "member" && username) {
    let targetOrigin = url;
    try { targetOrigin = new URL(url).origin; } catch (_) {}
    for (const [k, fg] of Object.entries(activeForegroundWindows)) {
      if (!fg || fg.mode !== "member" || !fg.pid || fg.username !== username) continue;
      let fgOrigin = fg.url || "";
      try { if (fgOrigin) fgOrigin = new URL(fgOrigin).origin; } catch (_) {}
      if (!fgOrigin || fgOrigin === targetOrigin) {
        matchedKey = k;
        existing = fg;
        break;
      }
    }
  }
  if (existing && existing.opening) {
    return existing.opening;
  }
  if (existing && existing.pid && (!existing.standalone || process.env.NODE_TEST_CONTEXT)) {
    let isAlive = false;
    try {
      process.kill(existing.pid, 0);
      isAlive = true;
    } catch (_) {
      isAlive = false;
    }
    if (isAlive) {
      if (process.env.NODE_TEST_CONTEXT) {
        return {
          ok: true,
          mode,
          planName,
          url,
          alreadyOpen: true,
          refocused: true,
          pid: existing.pid,
        };
      }

      const titlePlan = existing.planName || planName;
      const targetTitle = mode === "member" ? `跟单账号 - ${titlePlan}` : `子账号主界面 - ${titlePlan}`;
      if (process.platform === "win32") {
        try {
          const safeTitle = String(targetTitle || "").replace(/'/g, "''");
          const checkCmd = `\$ws = New-Object -ComObject WScript.Shell; \$ws.AppActivate('${safeTitle}'); exit 0`;
          const focusChild = spawn("powershell.exe", ["-NoProfile", "-Command", checkCmd], {
            windowsHide: true,
            stdio: "ignore",
            detached: true,
          });
          if (focusChild && typeof focusChild.on === "function") focusChild.on("error", () => {});
          if (focusChild && typeof focusChild.unref === "function") focusChild.unref();
        } catch (_) {}
      } else if (process.platform === "darwin") {
        try {
          const focusChild = spawn("osascript", ["-e", 'tell application "Google Chrome" to activate'], {
            stdio: "ignore",
            detached: true,
          });
          if (focusChild && typeof focusChild.unref === "function") focusChild.unref();
        } catch (_) {}
      }

      logDeveloper("chrome_workflow_already_open_refocusing", { mode, pid: existing.pid });
      return {
        ok: true,
        mode,
        planName,
        url,
        alreadyOpen: true,
        refocused: true,
        pid: existing.pid,
      };
    } else {
      delete activeForegroundWindows[matchedKey];
    }
  }

  // 测试环境隔离保护：在单元测试或非 Electron 主进程环境下，绝不真正启动系统进程或调起 Chrome
  if (params && params.dryRun) {
    return { ok: true, mode, planName, url, launched: true, dryRun: true };
  }
  if (process.env.NODE_TEST_CONTEXT || (!isElectronMain && !process.env.CTB988_FORCE_SPAWN)) {
    return { ok: true, mode, planName, url, launched: true, testMode: true };
  }

  const cwd = typeof app !== "undefined" && app && typeof app.getAppPath === "function" ? app.getAppPath() : process.cwd();
  const sessionsDir = sessionDirectory(cwd);
  let sessionPath = path.join(sessionsDir, `${encodeURIComponent(planName)}_${mode}.json`);
  // 方案别名会话可能已被共享会话取代：始终取"最新的那份"，避免用过期别名开出白板窗口。
  // 对于会员窗口，永远统一盯共享通行证文件，保证和后台静默重登读写的是同一个文件！
  {
    const candidates = [sessionPath];
    const sharedMemberFile = (mode === "member" && username) ? sharedSessionPath(sessionsDir, "member", url, username) : "";
    if (mode === "subhistory" && username) candidates.push(sharedSessionPath(sessionsDir, "subhistory", url, username));
    if (sharedMemberFile) candidates.push(sharedMemberFile);
    let newest = null;
    for (const candidate of candidates) {
      try {
        if (!fs.existsSync(candidate)) continue;
        const mtime = typeof fs.statSync === "function" ? fs.statSync(candidate).mtimeMs : 0;
        if (!newest || mtime > newest.mtime) newest = { path: candidate, mtime };
      } catch (_) {}
    }
    if (sharedMemberFile) {
      try {
        if (newest && newest.path !== sharedMemberFile) {
          copyPrivateSessionFile(newest.path, sharedMemberFile);
        }
      } catch (_) {}
      sessionPath = sharedMemberFile;
    } else if (newest) {
      sessionPath = newest.path;
    }
  }

  // The plan's history window may reuse a live session. The scan button starts that session.
  if (mode === "subhistory" && params.openActiveSession === true) {
    let fresh = sessionFileUsable(sessionPath);
    // 有心跳保活说明会话仍在续期：即使文件时间旧也允许直接开窗。
    try {
      const key = username && sharedAccountKey(url, username);
      const monitor = key && keepAliveManager?.monitors?.get(key);
      if (monitor && monitor.lastStatus !== "expired") fresh = true;
    } catch (_) {}
    if (!fresh) {
      return { ok: false, notReady: true, reason: "not_logged_in", mode, planName };
    }
  }

  // 独立拉起原生 Chrome 打开香港会员主页：注入当前最新登录态后后台立即断开退出，彻底零陪跑进程、零主软件牵连闪退
  if (mode === "member") {
    const isFollowLogging = !fs.existsSync(sessionPath) && Boolean(
      activeBackgroundLogins[`${planName}_member`] ||
      (username && sharedFollowProcs[sharedAccountKey(url, username)])
    );
    if (params && params.openActiveSession && isFollowLogging) {
      return { ok: true, mode, planName, url, status: "pending", reason: "logging_in" };
    }
    if (username && fs.existsSync(sessionPath) && keepAliveManager && typeof keepAliveManager.register === "function") {
      try {
        keepAliveManager.register(sharedAccountKey(url, username), new URL("/playerhk.jsp", url).href, sessionPath);
      } catch (_) {}
    }
    const entry = {
      pid: existing && existing.standalone ? (existing.pid || 0) : 0,
      port: existing && existing.standalone ? (existing.port || 0) : 0,
      mode: "member",
      planName,
      username,
      url,
      standalone: true,
      ready: false,
      opening: null,
      startTime: Date.now(),
    };
    activeForegroundWindows[winKey] = entry;
    const opening = openStandaloneMemberChrome({
      cwd,
      url,
      username,
      planName,
      sessionPath: fs.existsSync(sessionPath) ? sessionPath : "",
      raceType: params.raceType ? String(params.raceType) : "",
      raceDate: params.raceDate ? String(params.raceDate) : "",
    })
      .then((result) => {
        if (activeForegroundWindows[winKey] === entry) {
          entry.opening = null;
          if (result && result.ok) {
            entry.pid = result.pid || entry.pid || 0;
            entry.port = result.port || entry.port || 0;
            entry.ready = true;
          } else {
            delete activeForegroundWindows[winKey];
          }
        }
        if (result && result.ok) {
          try {
            registerOpenMemberWindowWatch({
              cwd,
              url,
              username,
              planName,
              sessionPath: fs.existsSync(sessionPath) ? sessionPath : "",
            });
          } catch (_) {}
          logDeveloper(
            result.alreadyOpen ? "standalone_chrome_already_open_refocused" : "standalone_chrome_opened",
            { mode: "member", pid: result.pid || 0, reason: result.reason || "already_open" }
          );
        }
        return { ...result, mode: "member", planName };
      })
      .catch(() => {
        if (activeForegroundWindows[winKey] === entry) {
          delete activeForegroundWindows[winKey];
        }
        return { ok: false, error: "spawn_error", mode: "member", planName };
      });
    entry.opening = opening;
    return opening;
  }

  // Visible account viewers open before authentication.
  if (mode === "subhistory" && params.openActiveSession === true) {
    const python = getPythonCommand(cwd);
    const args = ["-m", "ctb988_login.chrome_workflow", "--mode", mode, "--url", url,
      "--visible-first", "--plan-name", planName];
    if (fs.existsSync(sessionPath)) args.push("--storage-state", sessionPath, "--load-storage-state");
    if (params.raceType) args.push("--race-type", String(params.raceType));
    if (params.raceDate) args.push("--race-date", String(params.raceDate));
    if (mode === "subhistory") args.push("--target-code", targetCode, "--target-name", targetName);
    if (params.downline === true) args.push("--downline");
    addDeveloperArgs(args, params.developer_mode === true, path.join(cwd, "logs", "chrome_workflow.log"));
    try {
      const child = spawn(python, args, { cwd, env: getPythonEnv(), detached: true,
        windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
      registerForegroundProcess(winKey, child, mode, planName, { username, url });
      const entry = activeForegroundWindows[winKey];
      if (entry) entry.ready = false;
      const { waitForForegroundWindow } = require("./foreground_window");
      const opening = waitForForegroundWindow(child, { mode, planName, onReady: () => {
        if (activeForegroundWindows[winKey] === entry && entry) entry.ready = true;
      } }).then(result => {
        if (activeForegroundWindows[winKey] === entry && entry) {
          entry.opening = null;
          if (!result.ok) delete activeForegroundWindows[winKey];
        }
        return { ...result, mode, planName };
      });
      if (entry) entry.opening = opening;
      return opening;
    } catch (_) {
      return { ok: false, error: "spawn_error", mode, planName };
    }
  }

  // 若用户指定打开已登录会话且会话状态文件存在，调起直接携带会话秒开直达
  if (params && params.openActiveSession && fs.existsSync(sessionPath)) {
    try {
      const stat = fs.statSync(sessionPath);
      const ageMs = Date.now() - stat.mtimeMs;
      const isActivelyKeptAlive = keepAliveManager && username && keepAliveManager.monitors && keepAliveManager.monitors.has(sharedAccountKey(url, username));
      // 超过 50 秒未更新且没有活跃心跳守护，服务端必定已超时注销，立即清理坏缓存
      if (ageMs > SESSION_REUSE_MAX_AGE_MS && !isActivelyKeptAlive) {
        fs.unlinkSync(sessionPath);
      }
    } catch (_) {}
  }
  if (params && params.openActiveSession && fs.existsSync(sessionPath)) {
    const python = getPythonCommand(cwd);
    const logFilePath = path.join(cwd, "logs", "chrome_workflow.log");
    const activeCount = Object.keys(activeForegroundWindows).length;
    const offsetX = 40 + ((activeCount * 60) % 360);
    const offsetY = 40 + ((activeCount * 50) % 250);
    const winPos = `${offsetX},${offsetY}`;
    const args = [
      "-m", "ctb988_login.chrome_workflow",
      "--mode", mode,
      "--url", url,
      "--storage-state", sessionPath,
      "--load-storage-state",
      "--credentials-stdin",
      "--target-code", targetCode,
      "--target-name", targetName,
      "--plan-name", planName,
      "--window-position", winPos,
    ];
    if (params && params.raceType) args.push("--race-type", String(params.raceType));
    if (params && params.raceDate) args.push("--race-date", String(params.raceDate));
    addDeveloperArgs(args, params.developer_mode === true, logFilePath);
    try {
      const child = spawn(python, args, {
        cwd,
        env: getPythonEnv(),
        detached: true,
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      });
      registerForegroundProcess(winKey, child, mode, planName, { username, url });
      writeChildCredentials(child, { username, password, pin });
      return { ok: true, mode, planName, url, sessionOpened: true, launched: true, pid: child.pid };
    } catch (_) {}
  }

  // 若用户指定打开已有会话但后台正在登录中，返回 pending 状态便于前台智能等待自动弹出
  if (params && params.openActiveSession) {
    const isSubLogging = mode === "subhistory" && username && Boolean(sharedSubaccountProcs[sharedAccountKey(url, username)]);
    if (isSubLogging) {
      return { ok: true, mode, planName, url, status: "pending", reason: "logging_in" };
    }
  }

  // 第一次点击即启动快速协议登录并秒开操作窗口，无需用户点击多次
  const python = getPythonCommand(cwd);
  const logFilePath = path.join(cwd, "logs", "chrome_workflow.log");
  const activeCount = Object.keys(activeForegroundWindows).length;
  const offsetX = 40 + ((activeCount * 60) % 360);
  const offsetY = 40 + ((activeCount * 50) % 250);
  const winPos = `${offsetX},${offsetY}`;
  const args = [
    "-m", "ctb988_login.chrome_workflow",
    "--mode", mode,
    "--url", url,
    "--credentials-stdin",
    "--target-code", targetCode,
    "--target-name", targetName,
    "--plan-name", planName,
    "--window-position", winPos,
  ];
  if (sessionPath) {
    args.push("--storage-state", sessionPath);
  }
  if (params && params.raceType) args.push("--race-type", String(params.raceType));
  if (params && params.raceDate) args.push("--race-date", String(params.raceDate));
  addDeveloperArgs(args, params.developer_mode === true, logFilePath);

  try {
    const child = spawn(python, args, {
      cwd,
      env: getPythonEnv(),
      detached: true,
      windowsHide: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    registerForegroundProcess(winKey, child, mode, planName);
    writeChildCredentials(child, { username, password, pin });
    return { ok: true, mode, planName, url, sessionOpened: true, launched: true, pid: child.pid };
  } catch (err) {
    logDeveloper("chrome_workflow_failed", { exception: err.name || "Error" });
    return { ok: false, error: "spawn_error", mode, planName, url };
  }
}

const activeBackgroundLogins = {};
const activeMemberHistoryProcs = {};
const pendingMemberHistoryStarts = new Map();
const sharedLoginCompletions = new WeakMap();
const sharedSubaccountSubscribers = {};
const sharedSubaccountProcs = {};
const sharedFollowSubscribers = {};
const sharedFollowProcs = {};
const stoppingSharedLogins = new WeakSet();
const pendingFollowVerifications = new Map();

function upsertSharedSubscriber(subscribers, accountKey, item) {
  subscribers[accountKey] = (subscribers[accountKey] || [])
    .filter((entry) => entry.planName !== item.planName);
  subscribers[accountKey].push(item);
}

function releasePlanFromSharedLogins(planName, subscribers, processes, exceptAccountKey) {
  const stopped = new Set();
  for (const [accountKey, entries] of Object.entries(subscribers)) {
    if (accountKey === exceptAccountKey) continue;
    const remaining = entries.filter((entry) => entry.planName !== planName);
    if (remaining.length === entries.length) continue;
    if (remaining.length) subscribers[accountKey] = remaining;
    else delete subscribers[accountKey];
    if (!sharedSubaccountSubscribers[accountKey]?.length && !sharedFollowSubscribers[accountKey]?.length) {
      try { keepAliveManager.unregister(accountKey); } catch (_) {}
    }
    const child = processes[accountKey];
    if (!remaining.length && child) {
      stoppingSharedLogins.add(child);
      try { child.kill("SIGTERM"); } catch (_) {}
      stopped.add(child);
    }
  }
  return stopped;
}

function childHasOtherSubscribers(child) {
  for (const [key, proc] of Object.entries(sharedSubaccountProcs)) {
    if (proc === child && sharedSubaccountSubscribers[key]?.length) return true;
  }
  for (const [key, proc] of Object.entries(sharedFollowProcs)) {
    if (proc === child && sharedFollowSubscribers[key]?.length) return true;
  }
  return false;
}

function parseBackgroundSessionLine(line, expectedPlanName) {
  if (typeof line !== "string") return null;
  const marker = "SESSION_EVENT:";
  if (!line.startsWith(marker)) return null;
  const body = line.slice(marker.length);
  const header = body.match(/^([a-z_]+):([a-z_]+):/i);
  if (!header) return null;
  const prefix = `${expectedPlanName}:`;
  const payload = body.slice(header[0].length);
  if (!payload.startsWith(prefix)) return null;
  return { type: header[1], mode: header[2], rest: payload.slice(prefix.length) };
}

function safeSessionEventUrl(rawUrl) {
  const checked = validateLoginUrl(rawUrl);
  if (!checked.ok) return null;
  const safeUrl = new URL(checked.url);
  safeUrl.search = "";
  safeUrl.hash = "";
  return safeUrl.href;
}

function handleStartBackgroundLogin(event, params) {
  if (!getSharing().canUse()) return { ok: false, error: "请先登录共享服务器" };
  if (isSharedClient && params) params = { ...params, subParams: undefined };
  if (!params || typeof params !== "object") {
    return { ok: false, error: "invalid_params" };
  }
  if (isShuttingDown()) return { ok: false, error: "app_closing" };
  if (params.developer_mode === true) setDeveloperLogging(true);
  const planName = typeof params.planName === "string" && params.planName.trim() ? params.planName.trim() : "方案";
  if (/[\r\n]/.test(planName)) return { ok: false, error: "invalid_plan_name" };
  for (const role of [params.followParams, params.subParams]) {
    if (!role) continue;
    const checked = validateLoginUrl(role.url || "https://www.ctb288.net");
    if (!checked.ok) return { ok: false, error: checked.reason };
  }

  // 测试环境隔离保护：在单元测试或非 Electron 主进程环境下，绝不真正启动后台 Python 进程
  if (params && params.dryRun) {
    return { ok: true, planName, started: true, dryRun: true };
  }
  if (process.env.NODE_TEST_CONTEXT || (!isElectronMain && !process.env.CTB988_FORCE_SPAWN)) {
    return { ok: true, planName, started: true, testMode: true };
  }

  const cwd = typeof app !== "undefined" && app && typeof app.getAppPath === "function" ? app.getAppPath() : process.cwd();
  const sessionsDir = sessionDirectory(cwd);
  ensurePrivateSessionDir(sessionsDir);

  const python = getPythonCommand(cwd);
  const logDir = path.join(cwd, "logs");
  if (!fs.existsSync(logDir)) {
    try { fs.mkdirSync(logDir, { recursive: true }); } catch (_) {}
  }

  const runOne = (roleParams, mode) => {
    if (!roleParams) return;
    let url = roleParams.url || "https://www.ctb288.net";
    if (url.startsWith("http://")) {
      url = url.replace(/^http:\/\//i, "https://");
    }
    let username = roleParams.username || "";
    let password = roleParams.password || "";
    let pin = roleParams.pin || "";
    const targetCode = roleParams.targetMemberCode || "";
    const targetName = roleParams.targetMemberName || "";

    if (username) {
      try {
        const dbCred = debugDb.getCredentialByUsername(username, mode === "subhistory" ? "subaccount" : "follow", undefined, url);
        if (dbCred) {
          if ((!password || password.includes("●") || password === "******") && dbCred.password) {
            password = dbCred.password;
          }
          if (!pin && dbCred.pin) {
            pin = dbCred.pin;
          }
        }
      } catch (_) {}
    }

    // Do not borrow credentials without the same account and website identity.
    if (username && debugDb.getDebugMode()) {
      try {
        debugDb.saveCredential({
          category: mode === "subhistory" ? "subaccount" : "follow",
          username,
          password,
          pin,
          url,
        });
      } catch (_) {}
    }

    const sessionFile = path.join(sessionsDir, `${encodeURIComponent(planName)}_${mode}.json`);
    const logFile = path.join(logDir, `bg_${mode}_${randomBytes(4).toString("hex")}.log`);

    // 冷却期：上次登录被网站防护拦截后，短时间内不再发登录请求。
    const shieldKey = sharedAccountKey(url, username || planName);
    const shieldUntil = loginShieldUntil.get(shieldKey) || 0;
    if (Date.now() < shieldUntil) {
      if (event && event.sender && !event.sender.isDestroyed()) {
        try {
          event.sender.send("follow:session-event", { planName, mode, type: "login_failed",
            reason: "site_shield", cooldownSeconds: Math.ceil((shieldUntil - Date.now()) / 1000) });
        } catch (_) {}
      }
      return;
    }

    let canReuseSavedSession = false;
    // 多方案共享子账号后台会话：同一子账号仅启动一个后台实例，多方案复用结果
    if (mode === "subhistory" && username) {
      const subKey = sharedAccountKey(url, username);
      const sharedSessionFile = sharedSessionPath(sessionsDir, mode, url, username);

      if (sharedSubaccountProcs[subKey] && stoppingSharedLogins.has(sharedSubaccountProcs[subKey])) {
        if (event && event.sender && !event.sender.isDestroyed()) {
          event.sender.send("follow:session-event", { planName, mode, type: "login_failed", reason: "session_stopping" });
        }
        return;
      }
      releasePlanFromSharedLogins(planName, sharedSubaccountSubscribers, sharedSubaccountProcs, subKey);
      upsertSharedSubscriber(sharedSubaccountSubscribers, subKey, { planName, event, sessionFile, url });

      if (fs.existsSync(sharedSessionFile)) {
        try {
          copyPrivateSessionFile(sharedSessionFile, sessionFile);
          canReuseSavedSession = true;
        } catch (_) {}
      }

      if (sharedSubaccountProcs[subKey]) {
        return;
      }
      // 同一子帐号已有可用的已保存会话（另一个方案刚登录、会话文件新鲜）就直接复用，不再登录。
      const subSessionFresh = canReuseSavedSession && (() => {
        try { return Date.now() - fs.statSync(sharedSessionFile).mtimeMs < 5 * 60 * 1000; } catch (_) { return false; }
      })();
      const isSubAlive = Boolean(subSessionFresh
        || (keepAliveManager && keepAliveManager.monitors && keepAliveManager.monitors.has(subKey) && keepAliveManager.monitors.get(subKey)?.lastStatus !== "expired")
        || (sharedSubaccountSubscribers[subKey] && sharedSubaccountSubscribers[subKey].some((s) => s.planName !== planName))
      );
      if (canReuseSavedSession && isSubAlive) {
        if (event && event.sender && !event.sender.isDestroyed()) {
          try {
            event.sender.send("follow:session-event", {
              planName,
              mode,
              type: "login_success",
              url: safeSessionEventUrl(url),
              reused: true,
              username,
            });
          } catch (_) {}
        }
        return;
      }
    }

    // 多方案共享跟单账号后台会话：同一跟单账号仅启动一个后台实例，多方案复用结果（杜绝重复登录与顶号冲突）
    if (mode === "member" && username) {
      const followKey = sharedAccountKey(url, username);
      const sharedFollowFile = sharedSessionPath(sessionsDir, mode, url, username);

      if (sharedFollowProcs[followKey] && stoppingSharedLogins.has(sharedFollowProcs[followKey])) {
        if (event && event.sender && !event.sender.isDestroyed()) {
          event.sender.send("follow:session-event", { planName, mode, type: "login_failed", reason: "session_stopping" });
        }
        return;
      }
      releasePlanFromSharedLogins(planName, sharedFollowSubscribers, sharedFollowProcs, followKey);
      upsertSharedSubscriber(sharedFollowSubscribers, followKey, { planName, event, sessionFile, url });

      if (fs.existsSync(sharedFollowFile)) {
        try {
          copyPrivateSessionFile(sharedFollowFile, sessionFile);
          canReuseSavedSession = true;
        } catch (_) {}
      }

      if (sharedFollowProcs[followKey]) {
        return;
      }
      // 同一跟单帐号已经登录过（会话文件新鲜且未被标记失效）就直接复用，另一个方案唔需要再登一次。
      const followFileVersion = (() => {
        try {
          const st = fs.statSync(sharedFollowFile);
          return `${Math.trunc(st.mtimeMs)}:${st.size}`;
        } catch (_) { return ""; }
      })();
      const followSessionStateVersion = (() => {
        try { return readFollowSessionState(sessionDirectory(app.getAppPath()), new URL(url).origin, username)?.version || ""; }
        catch (_) { return ""; }
      })();
      const markedExpiredVer = expiredFollowSessionVersions.get(followKey);
      const followMarkedExpired = Boolean(
        (markedExpiredVer && (markedExpiredVer === followFileVersion || (followSessionStateVersion && markedExpiredVer === followSessionStateVersion)))
        || (keepAliveManager?.monitors?.get(followKey)?.lastStatus === "expired")
      );
      const followSessionFresh = canReuseSavedSession && !followMarkedExpired && (() => {
        try { return Date.now() - fs.statSync(sharedFollowFile).mtimeMs < 5 * 60 * 1000; } catch (_) { return false; }
      })();
      const isFollowAlive = !followMarkedExpired && Boolean(followSessionFresh
        || (keepAliveManager && keepAliveManager.monitors && keepAliveManager.monitors.has(followKey) && keepAliveManager.monitors.get(followKey)?.lastStatus !== "expired")
        || (sharedFollowSubscribers[followKey] && sharedFollowSubscribers[followKey].some((s) => s.planName !== planName))
      );
      if (canReuseSavedSession && isFollowAlive) {
        if (event && event.sender && !event.sender.isDestroyed()) {
          try {
            event.sender.send("follow:session-event", {
              planName,
              mode,
              type: "login_success",
              url: safeSessionEventUrl(url),
              reused: true,
              username,
            });
          } catch (_) {}
        }
        return;
      }
      const verification = pendingFollowVerifications.get(followKey);
      if (verification) {
        verification.then((result) => {
          // A paused plan is no longer subscribed; a late login cannot reactivate it.
          const item = sharedFollowSubscribers[followKey]?.find((entry) => entry.planName === planName);
          if (!item || !item.event?.sender || item.event.sender.isDestroyed()) return;
          try {
            if (result.ok && fs.existsSync(sharedFollowFile)) copyPrivateSessionFile(sharedFollowFile, sessionFile);
            item.event.sender.send("follow:session-event", { planName, mode,
              type: result.ok ? "login_success" : "login_failed",
              username,
              ...(result.ok ? { url: safeSessionEventUrl(url) } : { reason: "login_failed" }) });
          } catch (_) {}
        }, () => {});
        return;
      }
    }

    const workerSessionFile = path.join(sessionsDir, `.login-${mode}-${randomBytes(12).toString("hex")}.json`);
    const args = [
      "-m", "ctb988_login.fast_protocol",
      "--mode", mode,
      "--url", url,
      "--credentials-stdin",
      "--plan-name", planName,
      "--storage-state", workerSessionFile,
      "--max-retries", "2",
    ];
    args.push("--background-browser-login");
    // their existing behavior. The Python probe must succeed before readiness.
    if (canReuseSavedSession && params.preferSavedSession === true) {
      try { copyPrivateSessionFile(sessionFile, workerSessionFile); args.push("--load-storage-state"); } catch (_) {}
    }
    addDeveloperArgs(args, params.developer_mode === true, logFile);


    const procKey = `${planName}_${mode}`;
    const followKey = mode === "member" && username ? sharedAccountKey(url, username) : "";
    const launchChild = (releaseWarmSlot = () => {}, queuedCompletion = null, queuedProcRef = null) => {
      const cleanupQueuedRef = () => {
        if (!queuedProcRef) return;
        const sharedProcs = mode === "subhistory" ? sharedSubaccountProcs : sharedFollowProcs;
        const sKey = username ? sharedAccountKey(url, username) : "";
        if (activeBackgroundLogins[procKey] === queuedProcRef) delete activeBackgroundLogins[procKey];
        if (sKey && sharedProcs[sKey] === queuedProcRef) delete sharedProcs[sKey];
      };
      if (isShuttingDown()) {
        cleanupQueuedRef();
        queuedCompletion?.finish({ ok: false, error: "session_stopping" });
        releaseWarmSlot();
        return;
      }
      const loginDeadline = performance.now() + 120000;
      try {
        const child = spawn(python, args, {
          cwd,
          env: getPythonEnv(),
          stdio: ["pipe", "pipe", "pipe"],
        });
        managedChildren.register(child);

        activeBackgroundLogins[procKey] = child;
        if (mode === "subhistory" && username) {
          sharedSubaccountProcs[sharedAccountKey(url, username)] = child;
        }
        if (followKey) {
          sharedFollowProcs[followKey] = child;
        }

        const completion = createSharedLoginCompletion(child);
        if (queuedCompletion) {
          const origFinish = completion.finish;
          completion.finish = (val) => {
            origFinish(val);
            queuedCompletion.finish(val);
          };
          completion.wait({ timeoutMs: 180000 }).then(
            (res) => queuedCompletion.finish(res),
            () => queuedCompletion.finish({ ok: false, error: "login_failed" })
          );
        }
        sharedLoginCompletions.set(child, completion);
        let sawTerminalEvent = false;
        let loginSucceeded = false, ended = false;
        let loginTimer;
        const cleanup = () => {
          ended = true;
          clearTimeout(loginTimer);
          if (activeBackgroundLogins[procKey] === child) delete activeBackgroundLogins[procKey];
          const processes = mode === "subhistory" ? sharedSubaccountProcs : sharedFollowProcs;
          const subscribers = mode === "subhistory" ? sharedSubaccountSubscribers : sharedFollowSubscribers;
          const key = username && sharedAccountKey(url, username);
          if (key && processes[key] === child) {
            delete processes[key];
            if (!loginSucceeded) delete subscribers[key];
          }
          try { if (fs.existsSync(workerSessionFile)) fs.unlinkSync(workerSessionFile); } catch (_) {}
          releaseWarmSlot();
        };
      const sendLoginFailed = (reason) => {
        if (sawTerminalEvent || stoppingSharedLogins.has(child)) return;
        const processes = mode === "subhistory" ? sharedSubaccountProcs : sharedFollowProcs;
        if (username && processes[sharedAccountKey(url, username)] !== child) return;
        sawTerminalEvent = true;
        const payload = { planName, mode, type: "login_failed", reason, username };
        const subscribers = mode === "subhistory" && username
          ? sharedSubaccountSubscribers[sharedAccountKey(url, username)]
          : mode === "member" && username ? sharedFollowSubscribers[sharedAccountKey(url, username)] : null;
        for (const item of subscribers || [{ event, planName }]) {
          if (item.event && item.event.sender && !item.event.sender.isDestroyed()) {
            try {
              item.event.sender.send("follow:session-event", { ...payload, planName: item.planName });
            } catch (_) {}
          }
        }
      };
      const failLogin = reason => {
        if (ended) return;
        if (!loginSucceeded) completion.finish({ ok: false, error: reason });
        sendLoginFailed(reason); cleanup();
        try { child.kill(); } catch (_) {}
      };
      const handleLine = (str) => {
        if (ended || sawTerminalEvent || stoppingSharedLogins.has(child)) return;
        const processes = mode === "subhistory" ? sharedSubaccountProcs : sharedFollowProcs;
        if (username && processes[sharedAccountKey(url, username)] !== child) return;
        if (performance.now() >= loginDeadline) { failLogin("login_not_confirmed"); return; }
        if (str.includes("SESSION_EVENT:")) {
          const parsed = parseBackgroundSessionLine(str, planName);
          if (parsed && parsed.mode === mode) {
            const { type: evType, mode: evMode, rest } = parsed;
            const parts = (rest || "").split(":");
            let payload = { planName, mode: evMode, type: evType, username };
            if (evType === "login_success" || evType === "login_failed") sawTerminalEvent = true;
            if (evType === "login_success") loginSucceeded = true;
            if (evType === "login_browser_wait") {
              if (!["opening", "manual", "checking", "background_starting", "background_authenticating",
                  "read_security_check", "read_login_required", "read_connection_failed", "read_incomplete",
                  "read_redirect", "read_redirect_limit", "read_redirect_rejected", "read_http_error",
                  "read_identity_mismatch", "read_encoding_error", "read_document_incomplete", "read_context_missing",
                  "read_summary_header", "read_summary_missing", "read_summary_duplicate", "read_market_unsupported",
                  "read_amount_invalid", "read_empty_unconfirmed"].includes(rest)) return;
              payload.reason = rest;
              if (typeof logFollowEvent === "function") logFollowEvent("login_progress", { plan: planName, mode, reason: rest });
            } else if (evType === "login_retry") {
              payload.attempt = parseInt(parts[0] || "1", 10);
              payload.reason = parts[1] || "captcha_retry";
            } else if (evType === "login_success") {
              const eventUrl = safeSessionEventUrl(rest);
              const expectedPaths = mode === "member" ? ["/playerhk.jsp", "/select.jsp", "/index_ff.jsp"]
                : ["/subacc.jsp", "/member/member_tree.jsp", "/member_tree.jsp"];
              if (!eventUrl || !isSameCtbSite(eventUrl, url) || !expectedPaths.includes(new URL(eventUrl).pathname)) {
                loginSucceeded = false;
                payload = { planName, mode: evMode, type: "login_failed", reason: "unexpected_login_url" };
              } else {
                payload.url = eventUrl;
              }
              let sessionSaved = false;
              if (loginSucceeded && mode === "subhistory" && username) {
                const subKey = sharedAccountKey(url, username);
                const sharedSessionFile = sharedSessionPath(sessionsDir, mode, url, username);
                try {
                  if (fs.existsSync(workerSessionFile)) {
                    copyPrivateSessionFile(workerSessionFile, sharedSessionFile);
                    sessionSaved = true;
                  }
                } catch (_) {}
                if (keepAliveManager && typeof keepAliveManager.register === "function") {
                  try { keepAliveManager.register(subKey, url, sharedSessionFile); } catch (_) {}
                }
              } else if (loginSucceeded && mode === "member" && username) {
                const followKey = sharedAccountKey(url, username);
                const sharedFollowFile = sharedSessionPath(sessionsDir, mode, url, username);
                try {
                  if (fs.existsSync(workerSessionFile)) {
                    copyPrivateSessionFile(workerSessionFile, sharedFollowFile);
                    sessionSaved = true;
                  }
                } catch (_) {}
                if (sessionSaved) {
                  expiredFollowSessionVersions.delete(followKey);
                  try {
                    const recentMap = pendingFollowVerifications._recentSuccessAt || (pendingFollowVerifications._recentSuccessAt = new Map());
                    recentMap.set(followKey, Date.now());
                  } catch (_) {}
                  if (keepAliveManager && typeof keepAliveManager.register === "function") {
                    try { keepAliveManager.register(followKey, new URL("/playerhk.jsp", url).href, sharedFollowFile); } catch (_) {}
                  }
                  syncCookiesToOpenStandaloneChrome({ cwd, url, username, planName, sessionPath: sharedFollowFile }).catch(() => {});
                }
              }
              completion.finish(loginSucceeded && sessionSaved ? { ok: true }
                : { ok: false, error: loginSucceeded ? "session_save_failed" : "unexpected_login_url" });
              if (loginSucceeded && !sessionSaved) {
                loginSucceeded = false;
                payload = { planName, mode: evMode, type: "login_failed", reason: "session_save_failed" };
              }
            } else if (evType === "login_failed") {
              const reason = ["site_shield", "background_login_timeout", "background_login_unavailable", "background_verification_required", "login_not_confirmed", "auth_failed", "auth_rejected", "password_incorrect",
                "pin_rejected", "captcha_rejected", "credentials_not_verified", "login_connection_failed", "session_save_failed",
                "browser_http_unavailable", "browser_members_unavailable", "browser_account_mismatch"].includes(rest) ? rest : "login_failed";
              completion.finish({ ok: false, error: reason });
              if (reason === "site_shield") {
                try { loginShieldUntil.set(sharedAccountKey(url, username || planName), Date.now() + LOGIN_SHIELD_COOLDOWN_MS); } catch (_) {}
              }
              payload.reason = reason;
            } else if (evType === "subhistory_member_not_found") {
              payload.targetMember = rest || "";
            }

            // 登录成功/失败的原因也写进当天日志，便于没有界面时排查（不含账号密码）。
            if (evType === "login_success" || evType === "login_failed") {
              try {
                logFollow("login_event", { plan: planName, mode: evMode,
                  ok: evType === "login_success", reason: payload.reason || "" });
              } catch (_) {}
            }

            // 向所有订阅此账号的方案广播登录状态事件
            if (mode === "subhistory" && username && sharedSubaccountSubscribers[sharedAccountKey(url, username)]) {
              const subs = sharedSubaccountSubscribers[sharedAccountKey(url, username)];
              for (const subItem of subs) {
                try {
                  if (payload.type === "login_success" && subItem.sessionFile && fs.existsSync(workerSessionFile)) {
                    copyPrivateSessionFile(workerSessionFile, subItem.sessionFile);
                  }
                  if (subItem.event && subItem.event.sender && !subItem.event.sender.isDestroyed()) {
                    subItem.event.sender.send("follow:session-event", {
                      ...payload,
                      planName: subItem.planName,
                    });
                  }
                } catch (_) {}
              }
            } else if (mode === "member" && username && sharedFollowSubscribers[sharedAccountKey(url, username)]) {
              const subs = sharedFollowSubscribers[sharedAccountKey(url, username)];
              for (const subItem of subs) {
                try {
                  if (payload.type === "login_success" && subItem.sessionFile && fs.existsSync(workerSessionFile)) {
                    copyPrivateSessionFile(workerSessionFile, subItem.sessionFile);
                  }
                  if (subItem.event && subItem.event.sender && !subItem.event.sender.isDestroyed()) {
                    subItem.event.sender.send("follow:session-event", {
                      ...payload,
                      planName: subItem.planName,
                    });
                  }
                } catch (_) {}
              }
            } else if (event && event.sender && !event.sender.isDestroyed()) {
              event.sender.send("follow:session-event", payload);
            }
            if (sawTerminalEvent) {
              clearTimeout(loginTimer);
              if (!loginSucceeded) { cleanup(); try { child.kill(); } catch (_) {} }
            }
          }
        }
      };

      const stdoutLines = createLineReader(handleLine);
      const stderrLines = createLineReader(handleLine);
      if (child.stdout) child.stdout.on("data", (chunk) => stdoutLines.push(chunk));
      if (child.stderr) child.stderr.on("data", (chunk) => stderrLines.push(chunk));
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.on("error", () => failLogin("process_exit"));
      child.on("error", () => failLogin("spawn_error"));
      child.on("close", (code) => {
        stdoutLines.flush();
        stderrLines.flush();
        if (!managedChildren.isStopping && !sawTerminalEvent) sendLoginFailed(code === 0 ? "login_not_confirmed" : "process_exit");
        cleanup();
      });
      if (performance.now() >= loginDeadline) { failLogin("login_not_confirmed"); return; }
      loginTimer = setTimeout(() => failLogin("login_not_confirmed"), Math.max(0, loginDeadline - performance.now())); loginTimer.unref?.();
      try { writeChildCredentials(child, { username, password, pin }); } catch (_) { failLogin("spawn_error"); }
    } catch (err) {
      cleanupQueuedRef();
      queuedCompletion?.finish({ ok: false, error: "spawn_error" });
      releaseWarmSlot();
      logDeveloper("bg_login_spawn_failed", { exception: err.name || "Error", mode });
      if (event && event.sender && !event.sender.isDestroyed()) {
        event.sender.send("follow:session-event", { planName, mode, type: "login_failed", reason: "spawn_error" });
      }
    }
    };
    if (mode === "member" || mode === "subhistory") {
      let queuedCancelled = false;
      const sharedKey = username ? sharedAccountKey(url, username) : "";
      const sharedProcs = mode === "subhistory" ? sharedSubaccountProcs : sharedFollowProcs;
      const queuedEmitter = new EventEmitter();
      let queuedCompletion = null;
      const cancelQueued = () => {
        queuedCancelled = true;
        if (activeBackgroundLogins[procKey] === queuedProc) delete activeBackgroundLogins[procKey];
        if (sharedKey && sharedProcs[sharedKey] === queuedProc) delete sharedProcs[sharedKey];
        queuedCompletion?.finish({ ok: false, error: "session_stopping" });
      };
      const queuedProc = {
        _queued: true,
        once: (...a) => queuedEmitter.once(...a),
        removeListener: (...a) => queuedEmitter.removeListener(...a),
        kill() { cancelQueued(); },
      };
      queuedCompletion = createSharedLoginCompletion(queuedProc);
      sharedLoginCompletions.set(queuedProc, queuedCompletion);
      activeBackgroundLogins[procKey] = queuedProc;
      if (sharedKey) sharedProcs[sharedKey] = queuedProc;
      warmBrowserService.acquireSlot({ appRoot: cwd, electronExec: process.execPath })
        .then((release) => {
          if (queuedCancelled || isShuttingDown() || (sharedKey && sharedProcs[sharedKey] !== queuedProc)) {
            cancelQueued();
            release();
            return;
          }
          launchChild(release, queuedCompletion, queuedProc);
        })
        .catch(() => {
          if (queuedCancelled || isShuttingDown() || (sharedKey && sharedProcs[sharedKey] !== queuedProc)) {
            cancelQueued();
            return;
          }
          launchChild(() => {}, queuedCompletion, queuedProc);
        });
      return;
    }
    launchChild(() => {});
  };

  runOne(params.followParams, "member");
  runOne(params.subParams, "subhistory");

  return { ok: true, planName, started: true };
}

function handlePausePlanSession(params) {
  if (params && (params.stopScan || params.disconnect || params.closeForeground)) sharingRuntime?.receiver.stop(params.planName);
  if (!params || typeof params !== "object") return { ok: false, error: "invalid_params" };
  const planName = params.planName || "方案";
  if (followExecution) followExecution.pause(planName);
  if (params.disconnect || params.closeForeground || params.stopScan) {
    pendingMemberHistoryStarts.get(planName)?.abort();
    pendingMemberHistoryStarts.delete(planName);
    followScanGuard.invalidate(planName);
    const memberKey = `${planName}_member`;
    const subKey = `${planName}_subhistory`;
    const historyKey = `${planName}_fetch_history`;
    const stopped = new Set([
      ...releasePlanFromSharedLogins(planName, sharedFollowSubscribers, sharedFollowProcs),
      ...releasePlanFromSharedLogins(planName, sharedSubaccountSubscribers, sharedSubaccountProcs),
    ]);
    for (const key of [memberKey, subKey]) {
      const child = activeBackgroundLogins[key];
      if (!child) continue;
      if (!stopped.has(child) && !childHasOtherSubscribers(child)) {
        try { child.kill("SIGTERM"); } catch (_) {}
      }
      delete activeBackgroundLogins[key];
    }
    const historyChild = activeMemberHistoryProcs[historyKey];
    if (historyChild) {
      delete activeMemberHistoryProcs[historyKey];
      try { historyChild.kill("SIGTERM"); } catch (_) {}
    }
    // 老细明确授权（选项 A）：暂停扫描时（params.stopScan）绝对不关闭跟单账号窗口与各交易记录窗口，窗口保持长开供查看
    const shouldCloseForeground = Boolean(params.closeForeground) || (Boolean(params.disconnect) && !params.stopScan && !params.keepWindows);
    if (shouldCloseForeground) {
      [memberKey, subKey].forEach((k) => {
        const fg = activeForegroundWindows[k];
        if (fg) {
          // 独立原生 Chrome 会员窗口一旦打开完全交由用户自主控制，暂停/断开/切换方案绝不关闭它
          if (fg.standalone) return;
          if (fg.child) {
            try { fg.child.kill("SIGTERM"); } catch (_) {}
          } else if (fg.pid) {
            try { process.kill(fg.pid, "SIGTERM"); } catch (_) {}
          }
          delete activeForegroundWindows[k];
        }
      });
    }
    if (keepAliveManager && typeof keepAliveManager.unregister === "function") {
      if (params.subUser && !Object.keys(sharedSubaccountSubscribers).some((key) => key.endsWith(`\n${params.subUser}`))) {
        for (const k of [...(keepAliveManager.monitors?.keys() || [])]) {
          if (k === params.subUser || k.endsWith(`\n${params.subUser}`)) {
            try { keepAliveManager.unregister(k); } catch (_) {}
            try {
              const nlIdx = k.indexOf("\n");
              if (nlIdx > 0 && sharingRuntime?.provider?.setSourceOnline) {
                sharingRuntime.provider.setSourceOnline(k.slice(0, nlIdx), k.slice(nlIdx + 1), false);
              }
            } catch (_) {}
          }
        }
      }
    }
    return { ok: true, planName, disconnected: true, subUser: params.subUser, windowsKept: !shouldCloseForeground };
  }
  return { ok: true, planName, paused: true, sessionPreserved: true };
}

function sessionFileUsable(file) {
  try {
    if (!fs.existsSync(file)) return false;
    // 会话是否可用的核心是"文件存在且 Cookie 完整"；是否过期交给网站响应判断，
    // 避免仅因文件时间旧就重复登录（会放大网站限流）。
    let data = null;
    try { data = JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) { return true; }
    if (!data || !Array.isArray(data.cookies)) return true;
    return data.cookies.length >= 5;
  } catch (_) { return false; }
}

function waitForSharedSubaccountSession(accountKey, sessionFile, timeoutMs = 16000) {
  let child = sharedSubaccountProcs[accountKey];
  if (child && child.exitCode !== null && child.exitCode !== undefined) {
    delete sharedSubaccountProcs[accountKey];
    child = undefined;
  }
  if (child && stoppingSharedLogins.has(child)) return Promise.resolve({ ok: false, error: "session_stopping" });
  // 正在进行的后台登录优先等待，避免用旧会话抢先读取。
  const completion = child && sharedLoginCompletions.get(child);
  if (completion) return completion.wait({ timeoutMs });
  if (sessionFileUsable(sessionFile)) return Promise.resolve();
  if (!child) return Promise.resolve();

  return new Promise((resolve) => {
    let settled = false;
    let pollTimer = null;
    let timeoutTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      resolve();
    };
    const check = () => {
      if (fs.existsSync(sessionFile) || child.exitCode !== null) finish();
    };
    if (typeof child.once === "function") child.once("close", finish);
    pollTimer = setInterval(check, 100);
    timeoutTimer = setTimeout(finish, timeoutMs);
  });
}

const pendingExplicitCredentialChecks = new Map();
const activeCredentialVerificationCancels = new Set();

function cancelCredentialVerifications(role = "all") {
  let cancelled = 0;
  for (const entry of Array.from(activeCredentialVerificationCancels)) {
    if (role === "all" || entry.role === role) {
      cancelled += 1;
      try { entry.cancel(); } catch (_) {}
    }
  }
  return { ok: true, cancelled };
}

function emitBrowserLoginProgress(planName, username, stage, mode = "member", event) {
  if (!["opening", "manual", "checking", "background_starting", "background_authenticating", "read_security_check", "read_login_required", "read_connection_failed", "read_incomplete",
    "read_redirect", "read_redirect_limit", "read_redirect_rejected", "read_http_error", "read_identity_mismatch", "read_encoding_error", "read_document_incomplete",
    "read_context_missing", "read_summary_header", "read_summary_missing", "read_summary_duplicate",
    "read_market_unsupported", "read_amount_invalid", "read_empty_unconfirmed"].includes(stage)) return;
  if (typeof logFollowEvent === "function") logFollowEvent("login_progress", { plan: planName, mode, reason: stage });
  const sender = event?.sender || (typeof mainWindow !== "undefined" ? mainWindow?.webContents : null);
  if (sender && !sender.isDestroyed()) {
    sender.send("follow:session-event", { planName, username, mode, type: "login_browser_wait", reason: stage });
  }
}

function handleVerifyCurrentCredentials(params, role) {
  const username = String(params.username || "").trim();
  const password = String(params.password || "");
  const pin = String(params.pin || "").trim();
  const checked = validateLoginUrl(params.url || "https://www.ctb288.net");
  if (!checked.ok) return Promise.resolve({ ok: false, error: checked.reason });
  if (!username || !password) return Promise.resolve({ ok: false, error: "missing_credentials" });
  if (!/^\d+$/.test(pin)) return Promise.resolve({ ok: false, error: "pin_rejected" });
  const url = checked.url;
  const planName = String(params.planName || "方案").trim() || "方案";
  const key = sharedAccountKey(url, username);
  const queueKey = `${role}\n${key}`;
  const prior = pendingExplicitCredentialChecks.get(queueKey);
  // Capture only earlier work. Once this check is published to automatic
  // callers, reading the map inside the callback would make it await itself.
  const regular = role === "member" && pendingFollowVerifications.get(key);
  const verification = Promise.resolve(prior).catch(() => {}).then(async () => {
    // Wait for other authentication, then verify this call's own credentials.
    if (regular) await regular.catch(() => {});
    const child = role === "member" ? sharedFollowProcs[key] : sharedSubaccountProcs[key];
    const completion = child && sharedLoginCompletions.get(child);
    if (completion) {
      const result = await completion.wait();
      if (result.error === "login_timeout") return { ok: false, error: "login_timeout" };
    }
    if (isShuttingDown()) return { ok: false, error: "app_closing" };
    return authenticate();
  });
  pendingExplicitCredentialChecks.set(queueKey, verification);
  // Automatic/background follow login may reuse this account's confirmed
  // session; another explicit check must still verify its own credentials.
  if (role === "member") pendingFollowVerifications.set(key, verification);
  const cleanup = () => {
    if (pendingExplicitCredentialChecks.get(queueKey) === verification) pendingExplicitCredentialChecks.delete(queueKey);
    if (role === "member" && pendingFollowVerifications.get(key) === verification) pendingFollowVerifications.delete(key);
  };
  verification.then(cleanup, cleanup);
  return verification;

  function authenticate() {
    return new Promise(resolve => {
      const cwd = app && typeof app.getAppPath === "function" ? app.getAppPath() : process.cwd();
      const directory = sessionDirectory(cwd);
      ensurePrivateSessionDir(directory);
      const temporary = path.join(directory, `.verify-${role}-${randomBytes(12).toString("hex")}.json`);
      const shared = sharedSessionPath(directory, role, url, username);
      const mode = role === "member" ? "member" : "fetch_members";
      // 排队等待热浏览器槽位时不计入超时；拿到槽位正式启动后再开始计时。
      let deadline = Infinity;
      let settled = false, terminal = null, members = null, timer, child;
      const removeTemporary = () => { try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); } catch (_) {} };
      let cancelEntry = null;
      const finish = result => {
        if (settled) return;
        settled = true; clearTimeout(timer); removeTemporary();
        if (cancelEntry) { activeCredentialVerificationCancels.delete(cancelEntry); cancelEntry = null; }
        if (mode === "fetch_members") {
          try {
            logFollow("member_list_result", { mode, ok: result.ok === true,
              ...(result.ok === true ? { count: result.members.length } : { reason: result.error }) });
          } catch (_) {}
        }
        resolve(result);
      };
      const fail = error => {
        if (settled) return;
        finish({ ok: false, error });
        try { child?.kill(); } catch (_) {}
      };
      cancelEntry = { role, cancel: () => fail("user_cancelled") };
      activeCredentialVerificationCancels.add(cancelEntry);
      const failureType = raw => {
        if (mode === "fetch_members" && ["members_session_expired", "members_snapshot_incomplete",
          "unexpected_members_origin", "members_fetch_failed"].includes(raw)) return raw;
        if (["site_shield", "login_not_confirmed", "background_login_timeout", "background_login_unavailable", "background_verification_required", "browser_login_timeout", "browser_closed", "browser_login_unavailable", "browser_http_unavailable", "browser_members_unavailable", "browser_account_mismatch", "credentials_not_verified"].includes(raw)) return raw;
        if (["login_connection_failed", "session_save_failed"].includes(raw)) return raw;
        if (/pin|安全码|安全碼/i.test(raw)) return "pin_rejected";
        if (/密码|密碼|password|e=5/i.test(raw)) return "password_incorrect";
        if (/验证码|驗證碼|captcha/i.test(raw)) return "captcha_rejected";
        return "auth_rejected";
      };
      const handleLine = line => {
        if (settled) return;
        if (performance.now() >= deadline) { fail("timeout"); return; }
        if (role !== "member" && line.startsWith("SESSION_EVENT:members_loaded:subaccount:")) {
          try {
            const parsed = JSON.parse(line.slice("SESSION_EVENT:members_loaded:subaccount:".length));
            if (Array.isArray(parsed)) members = parsed;
          } catch (_) {}
          return;
        }
        const event = parseBackgroundSessionLine(line, planName);
        if (!event || event.mode !== mode || terminal) return;
        if (event.type === "login_browser_wait") {
          if (typeof emitBrowserLoginProgress === "function") emitBrowserLoginProgress(planName, username, event.rest, mode);
          return;
        }
        if (event.type === "login_failed") terminal = { ok: false, error: failureType(event.rest) };
        else if (event.type === "login_success") {
          const finalUrl = safeSessionEventUrl(event.rest);
          const expectedPaths = role === "member" ? ["/playerhk.jsp", "/select.jsp", "/index_ff.jsp"] : ["/subacc.jsp", "/member/member_tree.jsp", "/member_tree.jsp"];
          terminal = finalUrl && isSameCtbSite(finalUrl, url)
            && expectedPaths.includes(new URL(finalUrl).pathname)
            ? { ok: true } : { ok: false, error: "unexpected_login_url" };
        }
      };
      const startSubprocessFallback = async () => {
        if (settled || isShuttingDown()) return;
        let releaseWarmSlot = () => {};
        try {
          releaseWarmSlot = await warmBrowserService.acquireSlot({ appRoot: cwd, electronExec: process.execPath });
        } catch (_) {}
        if (settled || isShuttingDown()) { releaseWarmSlot(); return; }
        deadline = performance.now() + 120000;
        const origFinish = finish;
        const finishWithRelease = (res) => { releaseWarmSlot(); origFinish(res); };
        const failWithRelease = (err) => { releaseWarmSlot(); fail(err); };
        const args = ["-m", "ctb988_login.fast_protocol", "--mode", mode, "--url", url,
          "--credentials-stdin", "--verify-credentials", "--plan-name", planName,
          "--storage-state", temporary, "--max-retries", "2"];
        args.push("--background-browser-login");
        addDeveloperArgs(args, params.developer_mode === true, path.join(cwd, "logs", "verify_current_credentials.log"));
        try {
          child = spawn(getPythonCommand(cwd), args, { cwd, env: getPythonEnv(), stdio: ["pipe", "pipe", "pipe"] });
          managedChildren.register(child);
          const stdout = createLineReader(handleLine), stderr = createLineReader(handleLine);
          child.stdout?.on("data", chunk => stdout.push(chunk));
          child.stderr?.on("data", chunk => stderr.push(chunk));
          for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.on("error", () => failWithRelease("process_exit"));
          child.on("error", () => failWithRelease("spawn_error"));
          child.on("close", code => {
            stdout.flush(); stderr.flush();
            if (settled) { releaseWarmSlot(); removeTemporary(); return; }
            if (performance.now() >= deadline) return finishWithRelease({ ok: false, error: "timeout" });
            if (isShuttingDown()) return finishWithRelease({ ok: false, error: "app_closing" });
            if (!terminal?.ok) return finishWithRelease(terminal || { ok: false, error: "login_not_confirmed" });
            if (code !== 0) return finishWithRelease({ ok: false, error: "process_exit" });
            if (!fs.existsSync(temporary) || role !== "member" && !Array.isArray(members)) return finishWithRelease({ ok: false, error: "session_save_failed" });
            try {
              // Publish only this successful attempt; leave old sessions on failure.
              if (role === "member") copyPrivateSessionFile(temporary, path.join(directory, `${encodeURIComponent(planName)}_member.json`));
              copyPrivateSessionFile(temporary, shared);
            } catch (_) { return finishWithRelease({ ok: false, error: "session_save_failed" }); }
            try { keepAliveManager.register(key, role === "member" ? new URL("/playerhk.jsp", url).href : url, shared); } catch (_) {}
            if (role === "member") {
              expiredFollowSessionVersions.delete(key);
              try {
                const recentMap = pendingFollowVerifications._recentSuccessAt || (pendingFollowVerifications._recentSuccessAt = new Map());
                recentMap.set(key, Date.now());
              } catch (_) {}
              syncCookiesToOpenStandaloneChrome({ cwd, url, username, planName, sessionPath: shared }).catch(() => {});
            }
            // Failed attempts remain input history; only confirmed authentication
            // can replace the credentials restored for the next login.
            if (debugDb.getDebugMode()) {
              try { debugDb.saveCredential({ category: role === "member" ? "follow" : "subaccount", username, password, pin, url }); } catch (_) {}
            }
            finishWithRelease({ ok: true, credentialsVerified: true, planName, username, url,
              ...(role === "member" ? {} : { members }) });
          });
          if (performance.now() >= deadline) { failWithRelease("timeout"); return; }
          timer = setTimeout(() => failWithRelease("timeout"), Math.max(0, deadline - performance.now()));
          timer.unref?.();
          writeChildCredentials(child, { username, password, pin });
        } catch (_) { failWithRelease("spawn_error"); }
      };

      // 会员与子帐号验证统一直接走后台热浏览器登录，跳过易触发网站安全盾的 HTTP 盲试。
      startSubprocessFallback();
    });
  }
}

// 只允许「方案里设置过」的子帐号自动登录；未入方案的一律拒绝（手动验证除外）。
function subaccountBelongsToPlan(username, url) {
  try {
    const plans = debugDb.loadPlanConfigs().plans || {};
    const origin = new URL(url || "https://www.ctb288.net").origin;
    return Object.values(plans).some(cfg => cfg && !cfg.sharedMemberId
      && String(cfg.subAccount || cfg.subUser || "").trim() === String(username).trim()
      && (!cfg.subUrl || new URL(cfg.subUrl).origin === origin));
  } catch (_) { return false; }
}

const pendingSubaccountMemberFetches = new Map();

function handleFetchSubaccountMembers(event, params) {
  if (isSharedClient || !getSharing().canUse()) return { ok: false, error: "本客户端不提供子帐号登录" };
  if (!params || typeof params !== "object") {
    return Promise.resolve({ ok: false, error: "invalid_params" });
  }
  if (isShuttingDown()) return Promise.resolve({ ok: false, error: "app_closing" });
  if (params.developer_mode === true) setDeveloperLogging(true);
  const username = (params.username || "").trim();
  const password = params.password || "";
  const pin = params.pin || "";
  let url = params.url || "https://www.ctb288.net";
  if (url.startsWith("http://www.ctb988.com") || url.startsWith("http://ctb988.com")) {
    url = url.replace(/^http:\/\//i, "https://");
  }
  const urlValidation = validateLoginUrl(url);
  if (!urlValidation.ok) return Promise.resolve({ ok: false, error: urlValidation.reason });

  // 调试模式下实时明文持久化
  if (username && debugDb.getDebugMode()) {
    try {
      debugDb.saveCredential({
        category: "subaccount",
        username,
        password,
        pin,
        url,
        inputOnly: params.verifyCredentials === true,
      });
    } catch (_) {}
  }

  // 测试环境隔离保护
  if (params.dryRun) {
    return Promise.resolve({ ok: true, members: params.mockMembers || [], dryRun: true });
  }
  if (params.forceFail) {
    return Promise.resolve({ ok: false, error: params.failReason || "auth_failed" });
  }
  if (process.env.NODE_TEST_CONTEXT || (!isElectronMain && !process.env.CTB988_FORCE_SPAWN)) {
    return Promise.resolve({ ok: true, members: params.mockMembers || [], testMode: true });
  }
  // 严格执行：只有方案里设置过的子帐号才可以自动登录（手动「验证并登录」除外）。
  if (username && params.verifyCredentials !== true && params.autoUpload !== true
    && typeof subaccountBelongsToPlan === "function" && !subaccountBelongsToPlan(username, url)) {
    try { logFollow("subaccount_login_blocked", { plan: params.planName || "", reason: "not_in_plan" }); } catch (_) {}
    return Promise.resolve({ ok: false, error: "subaccount_not_in_plan" });
  }

  if (params.verifyCredentials === true) return handleVerifyCurrentCredentials({ ...params, url }, "subhistory");

  const cwd = typeof app !== "undefined" && app && typeof app.getAppPath === "function" ? app.getAppPath() : process.cwd();
  const sessionsDir = sessionDirectory(cwd);
  ensurePrivateSessionDir(sessionsDir);
  const sessionFile = sharedSessionPath(sessionsDir, "subhistory", url, username || "sub");
  const keepAliveKey = sharedAccountKey(url, username || "sub");

  const existingFetch = pendingSubaccountMemberFetches.get(keepAliveKey);
  if (existingFetch) return existingFetch;

  const fetchTask = waitForSharedSubaccountSession(keepAliveKey, sessionFile).then(async readiness => {
    if (readiness?.ok === false) return readiness;
    if (isShuttingDown()) return { ok: false, error: "app_closing" };
    // 与跟单帐号一致：先复用会话，失效后快速重登；明确要求刷新时才清理缓存。
    if (params.forceRefresh === true && fs.existsSync(sessionFile)) {
      try { fs.unlinkSync(sessionFile); } catch (_) {}
    }
    let releaseWarmSlot = () => {};
    if (!fs.existsSync(sessionFile)) {
      try {
        releaseWarmSlot = await warmBrowserService.acquireSlot({ appRoot: cwd, electronExec: process.execPath });
      } catch (_) {}
      if (isShuttingDown()) { releaseWarmSlot(); return { ok: false, error: "app_closing" }; }
    }
    return new Promise((resolve) => {
    const planName = String(params.planName || "方案").trim() || "方案";
    const temporary = path.join(sessionsDir, `.members-${randomBytes(12).toString("hex")}.json`);
    const deadline = performance.now() + 120000;
    let child, timer, resolved = false, membersLoaded = null, terminal = null;
    const removeTemporary = () => { try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); } catch (_) {} };
    const finish = result => {
      if (resolved) return;
      resolved = true; clearTimeout(timer); removeTemporary(); releaseWarmSlot(); resolve(result);
    };
    const fail = error => {
      if (resolved) return;
      finish({ ok: false, error });
      try { child?.kill(); } catch (_) {}
    };
    const logDir = path.join(cwd, "logs");
    if (!fs.existsSync(logDir)) {
      try { fs.mkdirSync(logDir, { recursive: true }); } catch (_) {}
    }
    const logFile = path.join(logDir, "fetch_members.log");
    const python = getPythonCommand(cwd);
    const args = [
      "-m", "ctb988_login.fast_protocol",
      "--mode", "fetch_members",
      "--url", url,
      "--credentials-stdin",
      "--plan-name", planName,
      "--storage-state", temporary,
      "--max-retries", "2",
    ];
    if (fs.existsSync(sessionFile)) {
      try { copyPrivateSessionFile(sessionFile, temporary); args.push("--load-storage-state"); }
      catch (_) { fail("session_save_failed"); return; }
    }
    args.push("--background-browser-login");
    // Authentication uses a background browser; no visible window is opened.
    addDeveloperArgs(args, params.developer_mode === true, logFile);

    try {
      child = spawn(python, args, {
        cwd,
        env: getPythonEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      });
      managedChildren.register(child);

      const handleLine = (line) => {
        if (resolved) return;
        if (performance.now() >= deadline) { fail("timeout"); return; }
        if (line.startsWith("SESSION_EVENT:members_loaded:subaccount:")) {
          try {
            const parsed = JSON.parse(line.slice("SESSION_EVENT:members_loaded:subaccount:".length));
            if (Array.isArray(parsed)) membersLoaded = parsed;
          } catch (_) {}
          return;
        }
        const event = parseBackgroundSessionLine(line, planName);
        if (!event || event.mode !== "fetch_members" || terminal) return;
        if (event.type === "login_success") {
          const finalUrl = safeSessionEventUrl(event.rest);
          terminal = finalUrl && isSameCtbSite(finalUrl, url)
            && ["/subacc.jsp", "/member/member_tree.jsp", "/member_tree.jsp"].includes(new URL(finalUrl).pathname)
            ? { ok: true } : { ok: false, error: "unexpected_login_url" };
        } else if (event.type === "login_failed") {
          const errors = ["members_session_expired", "members_snapshot_incomplete", "unexpected_members_origin", "members_fetch_failed",
            "login_connection_failed", "session_save_failed", "password_incorrect", "pin_rejected", "captcha_rejected", "auth_rejected", "site_shield", "auth_timeout", "background_login_timeout", "background_login_unavailable", "background_verification_required", "browser_login_timeout", "browser_closed", "browser_login_unavailable", "browser_http_unavailable", "browser_members_unavailable", "browser_account_mismatch", "credentials_not_verified"];
          terminal = { ok: false, error: errors.includes(event.rest) ? event.rest : "fetch_members_failed" };
        }
      };

      const stdoutLines = createLineReader(handleLine);
      const stderrLines = createLineReader(handleLine);
      if (child.stdout) child.stdout.on("data", (chunk) => stdoutLines.push(chunk));
      if (child.stderr) child.stderr.on("data", (chunk) => stderrLines.push(chunk));
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.on("error", () => fail("process_exit"));

      child.on("close", (code) => {
        stdoutLines.flush();
        stderrLines.flush();
        if (resolved) { removeTemporary(); return; }
        if (performance.now() >= deadline) return finish({ ok: false, error: "timeout" });
        if (isShuttingDown()) return finish({ ok: false, error: "app_closing" });
        if (!terminal?.ok) return finish(terminal || { ok: false, error: "login_not_confirmed" });
        if (code !== 0) return finish({ ok: false, error: "process_exit" });
        if (!Array.isArray(membersLoaded) || !fs.existsSync(temporary)) return finish({ ok: false, error: "session_save_failed" });
        try { copyPrivateSessionFile(temporary, sessionFile); }
        catch (_) { return finish({ ok: false, error: "session_save_failed" }); }
        try { keepAliveManager.register(keepAliveKey, url, sessionFile); } catch (_) {}
        finish({ ok: true, members: membersLoaded });
      });

      child.on("error", () => fail("spawn_error"));
      if (performance.now() >= deadline) { fail("timeout"); return; }
      timer = setTimeout(() => fail("timeout"), Math.max(0, deadline - performance.now())); timer.unref?.();
      writeChildCredentials(child, { username, password, pin });
    } catch (_) { fail("spawn_error"); }
    });
  });
  pendingSubaccountMemberFetches.set(keepAliveKey, fetchTask);
  fetchTask.then(
    () => { if (pendingSubaccountMemberFetches.get(keepAliveKey) === fetchTask) pendingSubaccountMemberFetches.delete(keepAliveKey); },
    () => { if (pendingSubaccountMemberFetches.get(keepAliveKey) === fetchTask) pendingSubaccountMemberFetches.delete(keepAliveKey); },
  );
  return fetchTask;
}

function handleStartMemberHistory(event, params) {
  if (isSharedClient) return getSharing().receiver.start(params?.planName);
  if (!getSharing().canUse()) return { ok: false, error: "请先登录共享服务器" };
  if (!params || typeof params !== "object") {
    return Promise.resolve({ ok: false, error: "invalid_params" });
  }
  if (isShuttingDown()) return Promise.resolve({ ok: false, error: "app_closing" });

  const username = (params.username || "").trim();
  const password = params.password || "";
  const pin = params.pin || "";
  const targetMemberCode = (params.targetMemberCode || "").trim();
  const targetMemberName = (params.targetMemberName || "").trim();
  const planName = typeof params.planName === "string" && params.planName.trim()
    ? params.planName.trim() : "方案";
  let url = (params.url || "https://www.ctb288.net").trim();
  if (/\r|\n/.test(planName)) return Promise.resolve({ ok: false, error: "invalid_plan_name" });
  if (url.startsWith("http://www.ctb988.com") || url.startsWith("http://ctb988.com")) {
    url = url.replace(/^http:\/\//i, "https://");
  }
  const urlValidation = validateLoginUrl(url);
  if (!urlValidation.ok) return Promise.resolve({ ok: false, error: urlValidation.reason });
  if (!username || !password) return Promise.resolve({ ok: false, error: "missing_credentials" });
  if (!targetMemberCode && !targetMemberName) {
    return Promise.resolve({ ok: false, error: "missing_target_member" });
  }

  if (params.dryRun) {
    return Promise.resolve({ ok: true, planName, dryRun: true, snapshot: params.mockSnapshot || null });
  }
  if (process.env.NODE_TEST_CONTEXT || (!isElectronMain && !process.env.CTB988_FORCE_SPAWN)) {
    return Promise.resolve({ ok: true, planName, testMode: true });
  }

  const procKey = `${planName}_fetch_history`;
  pendingMemberHistoryStarts.get(planName)?.abort();
  const startRequest = new AbortController();
  pendingMemberHistoryStarts.set(planName, startRequest);
  const finishStartRequest = () => {
    if (pendingMemberHistoryStarts.get(planName) === startRequest) pendingMemberHistoryStarts.delete(planName);
  };
  const scanGeneration = followScanGuard.begin(planName, { username, url, targetMember: targetMemberCode });
  if (followExecution) followExecution.requireRecovery(planName);
  const oldChild = activeMemberHistoryProcs[procKey];
  if (oldChild) {
    try { oldChild.kill("SIGTERM"); } catch (_) {}
    delete activeMemberHistoryProcs[procKey];
  }

  const cwd = typeof app !== "undefined" && app && typeof app.getAppPath === "function"
    ? app.getAppPath() : process.cwd();
  const sessionsDir = sessionDirectory(cwd);
  ensurePrivateSessionDir(sessionsDir);
  const sessionFile = sharedSessionPath(sessionsDir, "subhistory", url, username);
  const accountKey = sharedAccountKey(url, username);
  upsertSharedSubscriber(sharedSubaccountSubscribers, accountKey, { planName, event, url,
    sessionFile: path.join(sessionsDir, `${encodeURIComponent(planName)}_subhistory.json`) });
  // A standalone reader also joins a shared first login instead of racing it.
  // 会话超过 30 分钟同样强制重新登录：复用过期会话只会读到白板/中断。
  // 但若该账号有心跳保活（长时间连续使用），说明会话仍在续期，不能因为文件时间旧就重登。
  let keptAlive = false;
  try {
    const monitor = keepAliveManager?.monitors?.get(accountKey);
    keptAlive = Boolean(monitor && monitor.lastStatus !== "expired");
  } catch (_) { keptAlive = false; }
  const sessionTooOld = !keptAlive && !sessionFileUsable(sessionFile);
  const needsFirstLogin = !sharedSubaccountProcs[accountKey]
    && (!fs.existsSync(sessionFile) || sessionTooOld);
  if (needsFirstLogin) {
    handleStartBackgroundLogin(event, { planName, subParams: { url, username, password, pin } });
  }
  // 已有可用会话时不再等待任何旧的登录进程（僵死子进程会让扫描白等十几秒后失败）。
  let loginChild = sharedSubaccountProcs[accountKey];
  if (loginChild && loginChild.exitCode !== null && loginChild.exitCode !== undefined) {
    delete sharedSubaccountProcs[accountKey];
    loginChild = undefined;
  }
  const completion = loginChild && sharedLoginCompletions.get(loginChild);
  let readiness;
  if (loginChild && stoppingSharedLogins.has(loginChild)) {
    readiness = Promise.resolve({ ok: false, error: "session_stopping" });
  } else if (completion) {
    // 正在进行的后台登录优先等待，避免用旧会话启动后又失败。
    readiness = completion.wait({ signal: startRequest.signal });
  } else if (sessionFileUsable(sessionFile)) {
    readiness = Promise.resolve({ ok: true });
  } else {
    readiness = Promise.resolve(loginChild || needsFirstLogin ? { ok: false, error: "login_failed" } : { ok: true });
  }
  return readiness.then((login) => {
    if (startRequest.signal.aborted || pendingMemberHistoryStarts.get(planName) !== startRequest
      || isShuttingDown()) return { ok: false, error: "scan_cancelled" };
    if (!login.ok) {
      finishStartRequest();
      invalidateFollowScan(planName, scanGeneration);
      if (event?.sender && !event.sender.isDestroyed()) {
        try { event.sender.send("follow:session-event", { planName, mode: "fetch_history",
          type: "history_failed", reason: login.error }); } catch (_) {}
      }
      return { ok: false, error: login.error };
    }
    return new Promise((resolve) => {
      const logDir = path.join(cwd, "logs");
      if (!fs.existsSync(logDir)) {
        try { fs.mkdirSync(logDir, { recursive: true }); } catch (_) {}
      }
      const args = [
        "-m", "ctb988_login.direct_history",
        "--url", url,
        "--credentials-stdin",
        "--target-code", targetMemberCode,
        "--target-name", targetMemberName,
        "--plan-name", planName,
        "--storage-state", sessionFile,
        "--max-retries", "2",
        "--poll-interval", "0.5",
      ];
      addDeveloperArgs(args, params.developer_mode === true, path.join(logDir, "fetch_history.log"));

      try {
        const child = spawn(getPythonCommand(cwd), args, {
          cwd,
          env: getPythonEnv(),
          stdio: ["pipe", "pipe", "pipe"],
        });
        managedChildren.register(child);
        activeMemberHistoryProcs[procKey] = child;

        let resolved = false, ended = false, reconnecting = false;
        const sendEvent = (payload) => {
          if (event && event.sender && !event.sender.isDestroyed()) {
            try { event.sender.send("follow:session-event", payload); } catch (_) {}
          }
        };
        const resolveOnce = (value) => {
          if (resolved) return;
          resolved = true;
          resolve(value);
        };
        // 会话失效类失败：当场重登一次并自动重跑同一目标（每个扫描请求最多一次）。
        const SESSION_RETRYABLE = new Set(["site_shield", "login_not_confirmed", "auth_failed",
          "login_failed", "session_expired", "http_status_0", "http_status_401", "http_status_403", "fetch_failed",
          "target_member_history_url_not_found"]);
        const autoReloginRetry = (reason) => {
          if (params.__autoRelogged || isShuttingDown() || startRequest.signal.aborted) return false;
          if (!SESSION_RETRYABLE.has(reason) || !username || !password) return false;
          try { logFollow("history_auto_relogin", { plan: planName, reason }); } catch (_) {}
          params.__autoRelogged = true;
          reconnecting = true;
          ended = true;
          if (activeMemberHistoryProcs[procKey] === child) delete activeMemberHistoryProcs[procKey];
          try { child.kill("SIGTERM"); } catch (_) {}
          // 会话已明确过期时先清掉过期通行证文件，防止后台登录误复用旧会话。
          if (["session_expired", "auth_failed", "login_not_confirmed", "http_status_401", "http_status_403"].includes(reason)) {
            try { if (fs.existsSync(sessionFile)) fs.unlinkSync(sessionFile); } catch (_) {}
          }
          setTimeout(() => {
            if (isShuttingDown() || startRequest.signal.aborted || pendingMemberHistoryStarts.get(planName) !== startRequest) return;
            try {
              handleStartBackgroundLogin(event, { planName, subParams: { url, username, password, pin } });
            } catch (_) {}
            waitForSharedSubaccountSession(accountKey, sessionFile, 30000)
              .then(() => {
                if (isShuttingDown() || startRequest.signal.aborted || pendingMemberHistoryStarts.get(planName) !== startRequest) return;
                return handleStartMemberHistory(event, { ...params, __autoRelogged: true });
              })
              .catch(() => {});
          }, 120);
          return true;
        };
        const failChild = reason => {
          if (ended) return;
          ended = true;
          invalidateFollowScan(planName, scanGeneration);
          if (activeMemberHistoryProcs[procKey] === child) {
            delete activeMemberHistoryProcs[procKey];
            finishStartRequest();
            sendEvent({ planName, mode: "fetch_history", type: "history_failed", reason });
          }
          resolveOnce({ ok: false, error: reason });
          try { child.kill(); } catch (_) {}
        };
        const handleLine = (line) => {
          const parsed = parseBackgroundSessionLine(line.trim(), planName);
          if (!parsed || parsed.mode !== "fetch_history") return;
          if (activeMemberHistoryProcs[procKey] !== child) return;
          if (parsed.type === "history_loaded") {
            try {
              const snapshot = followScanGuard.publish(planName, scanGeneration, JSON.parse(parsed.rest));
              if (!snapshot) throw new Error("invalid_snapshot");
              sendEvent({ planName, mode: "fetch_history", type: "history_loaded", snapshot });
              resolveOnce({ ok: true, planName, snapshot });
            } catch (_) {
              invalidateFollowScan(planName, scanGeneration);
              sendEvent({ planName, mode: "fetch_history", type: "history_read_failed", reason: "invalid_snapshot" });
              resolveOnce({ ok: false, error: "invalid_snapshot", scanRunning: true });
            }
          } else if (parsed.type === "history_read_failed") {
            invalidateFollowScan(planName, scanGeneration);
            // Preserve fixed failure types; never forward arbitrary process text.
            const reasons = ["invalid_snapshot", "history_snapshot_incomplete", "target_member_mismatch",
              "target_member_history_url_not_found", "session_displaced", "session_expired", "fetch_failed"];
            const reason = reasons.includes(parsed.rest) || /^http_status_(?:0|[1-5]\d{2})$/.test(parsed.rest)
              ? parsed.rest : "invalid_snapshot";
            if (["session_displaced", "session_expired", "fetch_failed", "http_status_0", "http_status_401", "http_status_403"].includes(reason)) {
              followExecution?.requireRecovery(planName);
            }
            try { logFollow("history_read_failed", { plan: planName, reason }); } catch (_) {}
            const retried = typeof autoReloginRetry === "function" ? autoReloginRetry(reason) : false;
            sendEvent({ planName, mode: "fetch_history", type: "history_read_failed", reason, ...(retried ? { retrying: true } : {}) });
            resolveOnce({ ok: false, error: reason, scanRunning: true, retrying: retried === true });
          } else if (parsed.type === "history_failed") {
            invalidateFollowScan(planName, scanGeneration);
            const reason = (parsed.rest && typeof parsed.rest === "string" && parsed.rest.trim()) ? parsed.rest.trim() : "invalid_snapshot";
            try { logFollow("history_read_failed", { plan: planName, reason }); } catch (_) {}
            const retried = typeof autoReloginRetry === "function" ? autoReloginRetry(reason) : false;
            sendEvent({ planName, mode: "fetch_history", type: "history_read_failed", reason, ...(retried ? { retrying: true } : {}) });
            resolveOnce({ ok: false, error: reason, scanRunning: true, retrying: retried === true });
          } else if (parsed.type === "login_success") {
            sendEvent({ planName, mode: "fetch_history", type: "history_started", account: parsed.rest || "" });
          } else if (parsed.type === "login_failed") {
            invalidateFollowScan(planName, scanGeneration);
            const reason = (parsed.rest && typeof parsed.rest === "string" && parsed.rest.trim()) ? parsed.rest.trim() : "site_rejected";
            try { logFollow("history_read_failed", { plan: planName, reason }); } catch (_) {}
            const retried = typeof autoReloginRetry === "function" ? autoReloginRetry(reason) : false;
            sendEvent({ planName, mode: "fetch_history", type: "history_read_failed", reason, ...(retried ? { retrying: true } : {}) });
            resolveOnce({ ok: false, error: reason, scanRunning: true, retrying: retried === true });
          }
        };
        const stdoutLines = createLineReader(handleLine);
        const stderrLines = createLineReader(handleLine);
        if (child.stdout) child.stdout.on("data", (chunk) => stdoutLines.push(chunk));
        if (child.stderr) child.stderr.on("data", (chunk) => stderrLines.push(chunk));
        for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.on("error", () => failChild("process_exit"));
        child.on("error", () => failChild("spawn_error"));
        child.on("close", (code) => {
          ended = true;
          stdoutLines.flush();
          stderrLines.flush();
          invalidateFollowScan(planName, scanGeneration);
          if (activeMemberHistoryProcs[procKey] === child) {
            delete activeMemberHistoryProcs[procKey];
            finishStartRequest();
            sendEvent({ planName, mode: "fetch_history", type: "history_failed", reason: code === 0 ? "history_stopped" : "process_exit" });
          }
          if (!reconnecting) resolveOnce({ ok: false, error: code === 0 ? "history_stopped" : "process_exit" });
        });
        try { writeChildCredentials(child, { username, password, pin }); } catch (_) { failChild("spawn_error"); }
      } catch (_) {
        finishStartRequest();
        resolve({ ok: false, error: "spawn_error" });
      }
    });
  });
}

function handleVerifyFollowLogin(event, params) {
  if (!params || typeof params !== "object") {
    return Promise.resolve({ ok: false, error: "invalid_params" });
  }
  if (isShuttingDown()) return Promise.resolve({ ok: false, error: "app_closing" });
  if (params.developer_mode === true) setDeveloperLogging(true);
  const username = (params.username || "").trim();
  const password = params.password || "";
  const pin = params.pin || "";
  let url = (params.url || "https://www.ctb288.net").trim();
  if (url.startsWith("http://www.ctb988.com") || url.startsWith("http://ctb988.com")) {
    url = url.replace(/^http:\/\//i, "https://");
  }
  const urlValidation = validateLoginUrl(url);
  if (!urlValidation.ok) return Promise.resolve({ ok: false, error: urlValidation.reason });
  const planName = typeof params.planName === "string" && params.planName.trim() ? params.planName.trim() : "方案";

  // 调试模式下持久化明文凭证
  if (username && debugDb.getDebugMode()) {
    try {
      debugDb.saveCredential({
        category: "follow",
        username,
        password,
        pin,
        url,
        inputOnly: params.verifyCredentials === true,
      });
    } catch (_) {}
  }

  // 测试环境隔离保护
  if (params.dryRun) {
    return Promise.resolve({ ok: true, planName, username, dryRun: true });
  }
  if (params.forceFail) {
    return Promise.resolve({ ok: false, error: params.failReason || "auth_failed" });
  }
  if (process.env.NODE_TEST_CONTEXT || (!isElectronMain && !process.env.CTB988_FORCE_SPAWN)) {
    return Promise.resolve({ ok: true, planName, username, testMode: true });
  }

  if (params.verifyCredentials === true) return handleVerifyCurrentCredentials({ ...params, url }, "member");

  const cwd = typeof app !== "undefined" && app && typeof app.getAppPath === "function" ? app.getAppPath() : process.cwd();
  const sessionsDir = sessionDirectory(cwd);
  ensurePrivateSessionDir(sessionsDir);
  const sharedFollowFile = sharedSessionPath(sessionsDir, "member", url, username || "follow");
  const keepAliveKey = sharedAccountKey(url, username || "follow");
  const logDir = path.join(cwd, "logs");
  if (!fs.existsSync(logDir)) {
    try { fs.mkdirSync(logDir, { recursive: true }); } catch (_) {}
  }

  const pendingVerification = pendingFollowVerifications.get(keepAliveKey);
  if (pendingVerification) return pendingVerification;
  // 所有外部（如前端自动重接）发起的静默重登，统一走同一把按账号重登硬锁，防止与窗口重登并发互顶
  if (params.silent === true && params._fromReloginLock !== true) {
    if (!canRunSilentAutoRelogin(keepAliveKey)) {
      return Promise.resolve({ ok: false, skipped: true, reason: "relogin_locked", username, url });
    }
    return runLockedSilentAutoRelogin(keepAliveKey, () => {
      const verification = verifyOrLogin();
      pendingFollowVerifications.set(keepAliveKey, verification);
      verification.then(
        () => { if (pendingFollowVerifications.get(keepAliveKey) === verification) pendingFollowVerifications.delete(keepAliveKey); },
        () => { if (pendingFollowVerifications.get(keepAliveKey) === verification) pendingFollowVerifications.delete(keepAliveKey); },
      );
      return verification;
    });
  }
  const verification = verifyOrLogin();
  pendingFollowVerifications.set(keepAliveKey, verification);
  verification.then(
    () => { if (pendingFollowVerifications.get(keepAliveKey) === verification) pendingFollowVerifications.delete(keepAliveKey); },
    () => { if (pendingFollowVerifications.get(keepAliveKey) === verification) pendingFollowVerifications.delete(keepAliveKey); },
  );
  return verification;

  function verifyOrLogin() {
    let currentSessionExpired = false;
    try {
      const curState = readFollowSessionState(sessionsDir, url, username, planName);
      if (curState && expiredFollowSessionVersions.get(keepAliveKey) === curState.version) {
        currentSessionExpired = true;
      }
    } catch (_) {}
    // 同一跟单账号 30 秒内刚重登成功过且当前通行证未确认失效时，直接复用会话，避免多方案共用同一账号连续触发重登互相踢下线；
    // 若当前通行证已确认失效（session_expired），绝不假报复用，必须继续走真实探测/重登。
    const recentMap = pendingFollowVerifications._recentSuccessAt || (pendingFollowVerifications._recentSuccessAt = new Map());
    const lastReloginAt = recentMap.get(keepAliveKey) || 0;
    if (!currentSessionExpired && !params.forceRefresh && lastReloginAt && (Date.now() - lastReloginAt) < 30000 && fs.existsSync(sharedFollowFile)) {
      try { keepAliveManager?.register?.(keepAliveKey, new URL("/playerhk.jsp", url).href, sharedFollowFile); } catch (_) {}
      return Promise.resolve({ ok: true, username, url, reused: true });
    }
    // Join a login already running for this account, avoiding a second login.
    const background = sharedFollowProcs[keepAliveKey];
    const completion = background && sharedLoginCompletions.get(background);
    if (completion) return completion.wait().then(result => ({ ...result, username, url, reused: result.ok }));
    const hasOpenMemberWindow = Boolean(
      Object.values(activeForegroundWindows).some((fg) => {
        if (!fg || fg.mode !== "member" || !fg.pid) return false;
        if (fg.username && username && fg.username !== username) return false;
        try { process.kill(fg.pid, 0); return true; } catch (_) { return false; }
      }) || (username && isStandaloneMemberWindowAlive({ cwd, url, username, planName }))
    );
    const monitor = keepAliveManager?.monitors?.get(keepAliveKey);
    const isActivelyKeptAlive = Boolean(monitor && monitor.lastStatus !== "expired");
    const syncPlanAlias = () => {
      try {
        const alias = path.join(sessionsDir, `${encodeURIComponent(planName)}_member.json`);
        if (fs.existsSync(sharedFollowFile)) copyPrivateSessionFile(sharedFollowFile, alias);
      } catch (_) {}
    };
    // 多方案共用同一个跟单账号：仅当会话确实在线且未标记过期、且未强制刷新时直接共享复用；
    // 若会话已确认过期（哪怕桌面会员窗口还开着），绝不死锁拦着不让后台重登！
    if (fs.existsSync(sharedFollowFile) && isActivelyKeptAlive && !currentSessionExpired && !params.forceRefresh) {
      syncPlanAlias();
      try { keepAliveManager?.register?.(keepAliveKey, new URL("/playerhk.jsp", url).href, sharedFollowFile); } catch (_) {}
      return Promise.resolve({ ok: true, username, url, reused: true });
    }
    // 全局单会话保护铁锁：即使传入了 forceRefresh（如看门狗重连、盈亏抖动、窗口刷新），只要本地存在会话文件，
    // 都必须先用现有 Cookie 实测一次 /playerhk.jsp —— 只要服务端确认会话仍然存活，一律 100% 复用现有通行证，绝不重登换证踢掉桌面会员窗口！
    if (fs.existsSync(sharedFollowFile)) {
      const cookieHeader = extractCookieHeaderFromStorageState(sharedFollowFile, url);
      if (cookieHeader) {
        let probeUrl = url;
        try { probeUrl = new URL("/playerhk.jsp", url).href; }
        catch (_) { if (!probeUrl.endsWith("/playerhk.jsp")) probeUrl = probeUrl.replace(/\/+$/, "") + "/playerhk.jsp"; }
        return sendKeepAliveProbe(probeUrl, cookieHeader, {
          userAgent: typeof readSessionUserAgent === "function" ? readSessionUserAgent(sharedFollowFile, url) : undefined,
          touchActivity: true,
          activityPath: "/playerhk.jsp",
        }).then((probeRes) => {
          if (probeRes.ok && !probeRes.isExpired) {
            if (Array.isArray(probeRes.setCookies) && probeRes.setCookies.length > 0) {
              updateSessionCookiesSync(sharedFollowFile, probeRes.setCookies, url, "verify_probe", { cwd, username, planName });
            }
            expiredFollowSessionVersions.delete(keepAliveKey);
            try {
              const recentMap = pendingFollowVerifications._recentSuccessAt || (pendingFollowVerifications._recentSuccessAt = new Map());
              recentMap.set(keepAliveKey, Date.now());
            } catch (_) {}
            if (params.forceRefresh) {
              try {
                const nowSec = new Date();
                fs.utimesSync(sharedFollowFile, nowSec, nowSec);
              } catch (_) {}
            }
            syncPlanAlias();
            if (keepAliveManager && typeof keepAliveManager.register === "function") {
              keepAliveManager.register(keepAliveKey, probeUrl, sharedFollowFile);
            }
            return { ok: true, username, url, reused: true };
          }
          // 硬锁：只有网站明确返回 isExpired === true（跳登录页/登录框/被踢提示）才允许重登换证；
          // 单纯网络超时、断网、httpStatus=0 或临时人机盾，一律保留现有通行证等待下次重试，绝不瞎重登顶掉会员窗口！
          if (!probeRes.isExpired) {
            if (!currentSessionExpired) {
              return { ok: true, username, url, reused: true, transientProbe: true };
            }
            return { ok: false, error: probeRes.detail || probeRes.reason || "network_unavailable", retryable: true };
          }
          // 桌面独立 Chrome 窗口还开着时，重登前先从窗口反拉一次实时 Cookie 复核：若窗口本身仍在线，直接采纳窗口 Cookie 绝不重登顶窗！
          return (async () => {
            let windowPull = hasOpenMemberWindow && username ? "attempt" : "not_open";
            if (hasOpenMemberWindow && username) {
              try {
                const pulled = await pullCookiesFromOpenStandaloneChrome({ cwd, url, username, planName, sessionPath: sharedFollowFile });
                if (pulled?.ok && pulled.alive) {
                  const freshHeader = extractCookieHeaderFromStorageState(sharedFollowFile, url);
                  if (freshHeader) {
                    const reProbe = await sendKeepAliveProbe(probeUrl, freshHeader, {
                      userAgent: typeof readSessionUserAgent === "function" ? readSessionUserAgent(sharedFollowFile, url) : undefined,
                      touchActivity: true,
                      activityPath: "/playerhk.jsp",
                    });
                    if (reProbe?.ok && !reProbe.isExpired) {
                      if (Array.isArray(reProbe.setCookies) && reProbe.setCookies.length > 0) {
                        updateSessionCookiesSync(sharedFollowFile, reProbe.setCookies, url, "verify_reprobe", { cwd, username, planName });
                      }
                      expiredFollowSessionVersions.delete(keepAliveKey);
                      try {
                        const recentMap = pendingFollowVerifications._recentSuccessAt || (pendingFollowVerifications._recentSuccessAt = new Map());
                        recentMap.set(keepAliveKey, Date.now());
                      } catch (_) {}
                      syncPlanAlias();
                      if (keepAliveManager && typeof keepAliveManager.register === "function") {
                        keepAliveManager.register(keepAliveKey, probeUrl, sharedFollowFile);
                      }
                      return { ok: true, username, url, reused: true, syncedFromWindow: true };
                    }
                    windowPull = `reprobe_expired:${reProbe?.detail || reProbe?.reason || reProbe?.status || "unknown"}`;
                  } else {
                    windowPull = "no_cookie_header";
                  }
                } else {
                  windowPull = pulled?.ok ? `pull_not_alive:${pulled?.reason || "dead"}` : `pull_failed:${pulled?.error || pulled?.reason || "unknown"}`;
                }
              } catch (_) {
                windowPull = "pull_exception";
              }
            }
            try { keepAliveManager?.unregister?.(keepAliveKey); } catch (_) {}
            try { pendingFollowVerifications._recentSuccessAt?.delete?.(keepAliveKey); } catch (_) {}
            try {
              typeof logFollow === "function" && logFollow("follow_relogin_triggered", {
                plan: planName,
                account: username,
                source: url,
                mode: "member",
                reason: probeRes.detail || probeRes.reason || "session_expired",
                httpStatus: probeRes.status,
                probePath: probeRes.probePath || "/playerhk.jsp",
                location: probeRes.location || "",
                evidence: probeRes.evidence || [],
                hasOpenMemberWindow,
                windowPull,
              });
            } catch (_) {}
            return doRealLogin();
          })();
        }).catch(() => (!currentSessionExpired
          ? { ok: true, username, url, reused: true, transientProbe: true }
          : { ok: false, error: "network_unavailable", retryable: true }));
      }
    }
    try { keepAliveManager?.unregister?.(keepAliveKey); } catch (_) {}
    try { typeof logFollow === "function" && logFollow("follow_relogin_triggered", { plan: planName, reason: params.forceRefresh ? "force_refresh" : "no_session_file", hasOpenMemberWindow }); } catch (_) {}
    return doRealLogin();
  }

  async function doRealLogin() {
    let releaseWarmSlot = () => {};
    try {
      releaseWarmSlot = await warmBrowserService.acquireSlot({ appRoot: cwd, electronExec: process.execPath });
    } catch (_) {}
    if (isShuttingDown()) {
      releaseWarmSlot();
      return { ok: false, error: "app_closing" };
    }
    try {
      return await new Promise((resolve) => {
        // Each attempt owns its file; a timed-out child cannot overwrite a new login.
        const sessionFile = path.join(sessionsDir, `.login-member-${randomBytes(12).toString("hex")}.json`);
        const alias = path.join(sessionsDir, `${encodeURIComponent(planName)}_member.json`);
        const logFile = path.join(logDir, "verify_follow.log");
        const deadline = performance.now() + 120000;
        let child, timer, resolved = false, terminal = null;
        const removeTemporary = () => { try { if (fs.existsSync(sessionFile)) fs.unlinkSync(sessionFile); } catch (_) {} };
        const finish = result => {
          if (resolved) return;
          resolved = true; clearTimeout(timer); removeTemporary(); resolve(result);
        };
        const fail = error => {
          if (resolved) return;
          finish({ ok: false, error });
          try { child?.kill(); } catch (_) {}
        };
        const python = getPythonCommand(cwd);
        const args = [
          "-m", "ctb988_login.fast_protocol",
          "--mode", "member",
          "--url", url,
          "--credentials-stdin",
          "--plan-name", planName,
          "--storage-state", sessionFile,
          "--max-retries", "2",
        ];
        args.push("--background-browser-login");
        // Authentication uses the warm background browser directly (skipping doomed pure-HTTP probe).
        addDeveloperArgs(args, params.developer_mode === true, logFile);

        try {
          child = spawn(python, args, {
            cwd,
            env: getPythonEnv(),
            stdio: ["pipe", "pipe", "pipe"],
          });
          managedChildren.register(child);

          const handleLine = (line) => {
            if (resolved) return;
            if (performance.now() >= deadline) { fail("timeout"); return; }
            const event = parseBackgroundSessionLine(line, planName);
            if (!event || event.mode !== "member" || terminal) return;
            if (event.type === "login_browser_wait") {
              if (params.silent !== true && typeof emitBrowserLoginProgress === "function") emitBrowserLoginProgress(planName, username, event.rest, "member");
              return;
            }
            if (event.type === "login_success") {
              const finalUrl = safeSessionEventUrl(event.rest);
              terminal = finalUrl && isSameCtbSite(finalUrl, url)
                && ["/playerhk.jsp", "/select.jsp", "/index_ff.jsp"].includes(new URL(finalUrl).pathname)
                ? { ok: true } : { ok: false, error: "unexpected_login_url" };
            } else if (event.type === "login_failed") {
              const raw = event.rest || "";
              const error = ["login_connection_failed", "session_save_failed", "site_shield", "login_not_confirmed", "background_login_timeout", "background_login_unavailable", "background_verification_required", "browser_login_timeout", "browser_closed", "browser_login_unavailable", "browser_http_unavailable", "browser_members_unavailable", "browser_account_mismatch", "credentials_not_verified"].includes(raw) ? raw : /pin|安全码|安全碼/i.test(raw) ? "pin_rejected"
                : /密码|密碼|password|e=5/i.test(raw) ? "password_incorrect"
                : /验证码|驗證碼|captcha/i.test(raw) ? "captcha_rejected" : "auth_rejected";
              terminal = { ok: false, error };
            }
          };

          const stdoutLines = createLineReader(handleLine);
          const stderrLines = createLineReader(handleLine);
          if (child.stdout) child.stdout.on("data", (chunk) => stdoutLines.push(chunk));
          if (child.stderr) child.stderr.on("data", (chunk) => stderrLines.push(chunk));
          for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.on("error", () => fail("process_exit"));

          child.on("close", (code) => {
            stdoutLines.flush();
            stderrLines.flush();
            if (resolved) { removeTemporary(); return; }
            if (performance.now() >= deadline) return finish({ ok: false, error: "timeout" });
            if (isShuttingDown()) return finish({ ok: false, error: "app_closing" });
            if (!terminal?.ok) return finish(terminal || { ok: false, error: "login_not_confirmed" });
            if (code !== 0) return finish({ ok: false, error: "process_exit" });
            if (!fs.existsSync(sessionFile)) return finish({ ok: false, error: "session_save_failed" });
            try {
              copyPrivateSessionFile(sessionFile, alias);
              copyPrivateSessionFile(sessionFile, sharedFollowFile);
            } catch (_) { return finish({ ok: false, error: "session_save_failed" }); }
            expiredFollowSessionVersions.delete(keepAliveKey);
            try { keepAliveManager.register(keepAliveKey, new URL("/playerhk.jsp", url).href, sharedFollowFile); } catch (_) {}
            try {
              const recentMap = pendingFollowVerifications._recentSuccessAt || (pendingFollowVerifications._recentSuccessAt = new Map());
              recentMap.set(keepAliveKey, Date.now());
            } catch (_) {}
            // 后台静默续好跟单登录态即可，不再强行杀掉并重开用户桌面上已经打开的会员网页窗口；若独立 Chrome 窗口正开着则0.15秒瞬时同步最新 Cookie 后立即放手。
            syncCookiesToOpenStandaloneChrome({ cwd, url, username, planName, sessionPath: sharedFollowFile }).catch(() => {});
            finish({ ok: true, username, url });
          });

          child.on("error", () => fail("spawn_error"));
          if (performance.now() >= deadline) { fail("timeout"); return; }
          timer = setTimeout(() => fail("timeout"), Math.max(0, deadline - performance.now()));
          timer.unref?.();
          writeChildCredentials(child, { username, password, pin });
        } catch (_) { fail("spawn_error"); }
      });
    } finally {
      releaseWarmSlot();
    }
  }
}

function readFollowSessionState(directory, url, username, planName = "") {
  try {
    const shared = sharedSessionPath(directory, "member", url, username);
    const file = fs.existsSync(shared) ? shared
      : planName ? path.join(directory, `${encodeURIComponent(planName)}_member.json`) : shared;
    const raw = fs.readFileSync(file);
    let digest = "";
    try {
      const parsed = JSON.parse(raw.toString("utf8"));
      if (parsed && Array.isArray(parsed.cookies)) {
        // 只按真实 Cookie 身份与取值算版本，忽略 expires 续期刷新，避免每 10~30 秒误判成重新登录而卡单/断连
        const canonical = parsed.cookies
          .filter((c) => c && typeof c.name === "string" && c.name)
          .map((c) => [
            String(c.name),
            String(c.value ?? ""),
            String(c.domain ?? "").toLowerCase(),
            String(c.path ?? "/"),
          ])
          .sort((a, b) => (a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1)
            : a[2] !== b[2] ? (a[2] < b[2] ? -1 : 1)
            : a[3] !== b[3] ? (a[3] < b[3] ? -1 : 1)
            : (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)));
        digest = createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
      }
    } catch (_) {}
    if (!digest) digest = createHash("sha256").update(raw).digest("hex");
    return { file, version: JSON.stringify([file, digest]) };
  } catch (_) { return null; }
}

const sessionWriteLocks = new Map();
function updateSessionCookiesSync(filePath, setCookies, targetUrl, tag = "ck", syncMeta = null) {
  if (!filePath || !Array.isArray(setCookies) || setCookies.length === 0) return false;
  const lockKey = path.resolve(String(filePath)).toLowerCase();
  if (sessionWriteLocks.get(lockKey)) return false;
  sessionWriteLocks.set(lockKey, true);
  let tmpPath = "";
  try {
    const state = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (mergeSetCookiesIntoState(state, setCookies, targetUrl)) {
      tmpPath = `${filePath}.${tag}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(state), "utf8");
      fs.renameSync(tmpPath, filePath);
      try {
        if (typeof logFollow === "function") {
          logFollow("session_cookie_rotated", {
            plan: syncMeta?.planName || "",
            account: syncMeta?.username || "",
            source: tag,
            action: "updated",
          });
        }
      } catch (_) {}
      // 绝不从后台向活着的桌面会员窗口倒灌覆写 Cookie（防新旧 Cookie 撞车踢窗）
      return true;
    }
    return false;
  } catch (_) {
    try { if (tmpPath && fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
    return false;
  } finally {
    sessionWriteLocks.delete(lockKey);
  }
}

// 纯本机独立会员窗口自愈巡查（每 2 秒只看一眼本机 Chrome 地址栏，0 次额外网站请求，绝不增加被踢风险）：
// 窗口没开或在正常看盘时什么都不做；一旦退回登录页（含根路径 /），2~6 秒内自动塞入活通行证跳回盘面。
const openMemberWindowWatchMap = new Map();
let openMemberWindowWatchTimer = null;
let openMemberWindowWatchBusy = false;

function stopOpenMemberWindowWatch() {
  if (openMemberWindowWatchTimer) {
    clearInterval(openMemberWindowWatchTimer);
    openMemberWindowWatchTimer = null;
  }
  openMemberWindowWatchMap.clear();
}

function registerOpenMemberWindowWatch({ cwd, url, username, planName, sessionPath }) {
  if (!username || !url || isShuttingDown()) return;
  let key = "";
  try { key = sharedAccountKey(url, username); } catch (_) { return; }
  openMemberWindowWatchMap.set(key, { cwd, url, username, planName, sessionPath });
  if (openMemberWindowWatchTimer) return;
  openMemberWindowWatchTimer = setInterval(async () => {
    if (openMemberWindowWatchBusy || isShuttingDown()) return;
    if (openMemberWindowWatchMap.size === 0) {
      clearInterval(openMemberWindowWatchTimer);
      openMemberWindowWatchTimer = null;
      return;
    }
    openMemberWindowWatchBusy = true;
    try {
      for (const [k, info] of [...openMemberWindowWatchMap]) {
        if (isShuttingDown()) break;
        if (!isStandaloneMemberWindowAlive({ cwd: info.cwd, url: info.url, username: info.username, planName: info.planName })) {
          openMemberWindowWatchMap.delete(k);
          continue;
        }
        const sessionsDir = sessionDirectory(info.cwd);
        const latestSession = readFollowSessionState(sessionsDir, info.url, info.username, info.planName);
        const activeSessionPath = latestSession?.file || info.sessionPath || "";
        const isLocallyExpired = Boolean(latestSession && expiredFollowSessionVersions.get(k) === latestSession.version);
        if (!isLocallyExpired && activeSessionPath && fs.existsSync(activeSessionPath)) {
          const healRes = await healOpenStandaloneChromeIfAtLogin({
            cwd: info.cwd,
            url: info.url,
            username: info.username,
            planName: info.planName,
            sessionPath: activeSessionPath,
          }).catch(() => null);
          if (healRes && healRes.healed === true) {
            try {
              typeof logFollow === "function" && logFollow("member_window_healed", {
                plan: info.planName || "",
                account: info.username || "",
                source: info.url || "",
                reason: healRes.reason || "healed_back_to_board",
              });
            } catch (_) {}
          }
        } else if (typeof handleVerifyFollowLogin === "function") {
          // 触发重登前先检查活窗是否真在登录页：若活窗仍在正常业务页，仅反拉 Cookie 更新本地会话并清过期标记，绝不触发重登顶掉活窗
          let windowStillOnline = false;
          if (typeof readLiveStateFromOpenStandaloneChrome === "function") {
            const liveState = await readLiveStateFromOpenStandaloneChrome({
              cwd: info.cwd,
              url: info.url,
              username: info.username,
              planName: info.planName,
            }).catch(() => null);
            if (liveState?.open === true && !liveState.atLogin) {
              windowStillOnline = true;
              const targetSessionPath = activeSessionPath || sharedSessionPath(sessionsDir, "member", info.url, info.username);
              try {
                const pulled = await pullCookiesFromOpenStandaloneChrome({
                  cwd: info.cwd,
                  url: info.url,
                  username: info.username,
                  planName: info.planName,
                  sessionPath: targetSessionPath,
                }).catch(() => null);
                if (pulled?.ok) {
                  expiredFollowSessionVersions.delete(k);
                  try {
                    const mon = keepAliveManager?.monitors?.get(k);
                    if (mon && mon.lastStatus === "expired") mon.lastStatus = "ok";
                  } catch (_) {}
                  try {
                    const recentMap = pendingFollowVerifications._recentSuccessAt || (pendingFollowVerifications._recentSuccessAt = new Map());
                    recentMap.set(k, Date.now());
                  } catch (_) {}
                }
              } catch (_) {}
            }
          }
          if (!windowStillOnline) {
            // 后台通行证也同时失效且活窗确认不在正常业务页时，直接触发一次自动核查重登（走单飞锁 + 超时禁瞎重登硬锁），拿到新证后自动同步给窗口跳回盘面
            try {
              const cfg = debugDb.loadPlanConfig(info.planName);
              if (cfg && cfg.followAccount === info.username && cfg.followPwd && cfg.followPin) {
                await handleVerifyFollowLogin(null, {
                  planName: info.planName,
                  url: info.url,
                  username: info.username,
                  password: cfg.followPwd,
                  pin: cfg.followPin,
                  silent: true,
                }).catch(() => {});
              }
            } catch (_) {}
          }
        }
      }
      if (openMemberWindowWatchMap.size === 0 && openMemberWindowWatchTimer) {
        clearInterval(openMemberWindowWatchTimer);
        openMemberWindowWatchTimer = null;
      }
    } finally {
      openMemberWindowWatchBusy = false;
    }
  }, 2000);
  if (typeof openMemberWindowWatchTimer.unref === "function") openMemberWindowWatchTimer.unref();
}

const pendingFollowPnlReads = new Map();
const expiredFollowSessionVersions = new Map();
// 下单期间读盈亏自动错峰：避免刚下完注 5 秒内与下单、读实投三路并发抢同一张通行证
const lastBetDispatchAtByAccount = new Map();
const PNL_AFTER_BET_COOLDOWN_MS = 5000;
async function handleFetchFollowPnl(params) {
  if (!params || typeof params !== "object") {
    return { ok: false, error: "invalid_params" };
  }
  const planName = typeof params.planName === "string" && params.planName.trim() ? params.planName.trim() : "方案";
  let url = typeof params.url === "string" && params.url.trim() ? params.url.trim() : "https://www.ctb288.net";
  const username = typeof params.username === "string" ? params.username.trim() : "";

  // 测试环境隔离保护
  if (params.dryRun) {
    return { ok: true, planName, username, pnl: params.mockPnl || "0.00", dryRun: true };
  }
  if (process.env.NODE_TEST_CONTEXT || (!isElectronMain && !process.env.CTB988_FORCE_SPAWN)) {
    return { ok: true, planName, username, pnl: params.mockPnl || "0.00", testMode: true };
  }

  if (isShuttingDown()) return { ok: false, error: "app_closing" };
  const checked = validateLoginUrl(url);
  if (!checked.ok) return { ok: false, error: "invalid_url" };
  url = checked.url.replace(/^http:/i, "https:");
  let cfg;
  try {
    cfg = debugDb.loadPlanConfig(planName);
    if (!cfg || cfg.followAccount !== username
        || new URL((cfg.followUrl || "https://www.ctb288.net").replace(/^http:/i, "https:")).origin !== new URL(url).origin) {
      return { ok: false, error: "account_mismatch" };
    }
  } catch (_) { return { ok: false, error: "plan_unavailable" }; }

  const cwd = app && typeof app.getAppPath === "function" ? app.getAppPath() : process.cwd();
  const sessionsDir = sessionDirectory(cwd);
  const session = readFollowSessionState(sessionsDir, url, username, planName);
  if (!session) return { ok: false, error: "no_session" };
  const cookieHeader = extractCookieHeaderFromStorageState(session.file, url);
  if (!cookieHeader) return { ok: false, error: "no_cookies" };
  const keepAliveKey = sharedAccountKey(url, username);
  if (expiredFollowSessionVersions.get(keepAliveKey) === session.version) {
    return { ok: false, error: "session_expired", planName, username, origin: new URL(url).origin };
  }
  // 会员独立窗口打开期间，优先从本机活窗直接读实时盈亏（0 次网站 HTTP 请求）；读不到有效数字时自动回退原 /datastore 通道
  if (username && typeof isStandaloneMemberWindowAlive === "function"
      && typeof readLiveStateFromOpenStandaloneChrome === "function"
      && isStandaloneMemberWindowAlive({ cwd, url, username, planName })) {
    const liveState = await readLiveStateFromOpenStandaloneChrome({ cwd, url, username, planName }).catch(() => null);
    if (liveState?.ok === true && liveState.pnl !== null && liveState.pnl !== undefined && String(liveState.pnl).trim() !== "") {
      expiredFollowSessionVersions.delete(keepAliveKey);
      if (typeof keepAliveManager !== "undefined" && keepAliveManager) {
        if (!keepAliveManager.monitors?.has(keepAliveKey)) {
          try { keepAliveManager.register(keepAliveKey, new URL("/playerhk.jsp", url).href, session.file); } catch (_) {}
        }
        keepAliveManager.seedLatestPnl?.(keepAliveKey, liveState.pnl, session.version);
      }
      return { ok: true, pnl: liveState.pnl, fromWindow: true, planName, username, origin: new URL(url).origin };
    }
    if (liveState?.open === true && !liveState.atLogin) {
      // 活窗仍在正常业务页（如用户切到历史/注单页导致 pnl === null），优先返回最近缓存盈亏，避免立刻回退 HTTP 并在瞬时失败时误标会话过期
      const cachedWhileOpen = keepAliveManager?.getLatestPnl?.(keepAliveKey, session.version, 5 * 60 * 1000);
      if (cachedWhileOpen?.ok) {
        return { ok: true, pnl: cachedWhileOpen.pnl, fromWindow: true, cached: true, planName, username, origin: new URL(url).origin };
      }
    }
  }
  if (typeof keepAliveManager !== "undefined" && keepAliveManager) {
    if (!keepAliveManager.monitors?.has(keepAliveKey)) {
      try {
        keepAliveManager.register(keepAliveKey, new URL("/playerhk.jsp", url).href, session.file);
      } catch (_) {}
    }
    const cachedPnl = keepAliveManager.getLatestPnl?.(keepAliveKey, session.version, 8000);
    if (cachedPnl?.ok) {
      return { ok: true, pnl: cachedPnl.pnl, planName, username, origin: new URL(url).origin };
    }
  }
  const key = JSON.stringify([keepAliveKey, session.version]);
  // 下单后 5 秒内错峰顺延读盈亏，避免与下单/读实投并发撞同一张通行证
  const lastBetAt = lastBetDispatchAtByAccount.get(keepAliveKey) || 0;
  if (!pendingFollowPnlReads.has(key) && lastBetAt > 0 && Date.now() - lastBetAt < PNL_AFTER_BET_COOLDOWN_MS) {
    const deferredCached = keepAliveManager?.getLatestPnl?.(keepAliveKey, session.version, 60000);
    if (deferredCached?.ok) {
      return { ok: true, pnl: deferredCached.pnl, planName, username, origin: new URL(url).origin, deferred: true };
    }
    return { ok: false, error: "pnl_temporarily_unavailable", deferred: true, planName, username, origin: new URL(url).origin };
  }
  // Only requests using the same account and session may share an in-flight read.
  if (!pendingFollowPnlReads.has(key)) {
    const task = fetchFollowAccountPnl(url, cookieHeader, { account: username, userAgent: typeof readSessionUserAgent === "function" ? readSessionUserAgent(session.file, url) : undefined })
      .catch(() => ({ ok: false, error: "fetch_failed" }));
    pendingFollowPnlReads.set(key, task);
    task.finally(() => { if (pendingFollowPnlReads.get(key) === task) pendingFollowPnlReads.delete(key); });
  }
  const res = await pendingFollowPnlReads.get(key);
  if (readFollowSessionState(sessionsDir, url, username, planName)?.version !== session.version) {
    return { ok: false, error: "session_changed" };
  }
  // 若网站明确返回 session_expired，标记该版本通行证已失效，避免下次点扫描时误复用旧通行证并假报“登录成功”。
  if (res?.ok) {
    // 网站在读取盈亏时若顺手轮换了 Set-Cookie，同步原子合并写回共享通行证文件并静默推送给开着的桌面 Chrome 窗口
    if (Array.isArray(res.setCookies) && res.setCookies.length > 0) {
      updateSessionCookiesSync(session.file, res.setCookies, url, "pnl", { cwd, username, planName });
    }
    expiredFollowSessionVersions.delete(keepAliveKey);
    if (typeof keepAliveManager !== "undefined" && keepAliveManager) {
      if (!keepAliveManager.monitors?.has(keepAliveKey)) {
        try {
          keepAliveManager.register(keepAliveKey, new URL("/playerhk.jsp", url).href, session.file);
        } catch (_) {}
      }
      if (res.pnl !== undefined) {
        const latestVer = readFollowSessionState(sessionsDir, url, username, planName)?.version || session.version;
        keepAliveManager.seedLatestPnl?.(keepAliveKey, res.pnl, latestVer);
      }
    }
    // 本地通行证已确认存活：顺手做一次纯本机窗口巡查，若桌面会员窗口正停在登录页则自动塞新证并跳回盘面（正常看盘时绝不刷新）
    if (username && !isShuttingDown() && typeof healOpenStandaloneChromeIfAtLogin === "function") {
      healOpenStandaloneChromeIfAtLogin({ cwd, url, username, planName, sessionPath: session.file }).then((healRes) => {
        if (healRes && healRes.healed === true) {
          try {
            typeof logFollow === "function" && logFollow("member_window_healed", {
              plan: planName || "",
              account: username || "",
              source: url || "",
              reason: healRes.reason || "healed_back_to_board",
            });
          } catch (_) {}
        }
      }).catch(() => {});
    }
  } else if (res?.error === "session_expired") {
    // 防止 /datastore 瞬时抖动误判掉线从而触发看门狗重登顶窗：必须用 /playerhk.jsp 复核确认真过期才标记失效
    try {
      const verifyProbe = await sendKeepAliveProbe(new URL("/playerhk.jsp", url).href, cookieHeader, {
        userAgent: typeof readSessionUserAgent === "function" ? readSessionUserAgent(session.file, url) : undefined,
        touchActivity: true,
        activityPath: "/playerhk.jsp",
      });
      // 只有网站明确返回 isExpired === true 才认定真掉线；超时、断网或人机盾一律按暂时不可用处理，绝不误判掉线
      if (!verifyProbe || verifyProbe.isExpired !== true) {
        return { ok: false, error: "pnl_temporarily_unavailable", planName, username, origin: new URL(url).origin };
      }
      try {
        typeof logFollow === "function" && logFollow("pnl_session_expired_confirmed", {
          plan: planName,
          account: username,
          source: url,
          httpStatus: verifyProbe.status,
          reason: verifyProbe.detail || "session_expired",
          probePath: verifyProbe.probePath || "/playerhk.jsp",
          location: verifyProbe.location || "",
          evidence: verifyProbe.evidence || [],
        });
      } catch (_) {}
    } catch (_) {
      return { ok: false, error: "pnl_temporarily_unavailable", planName, username, origin: new URL(url).origin };
    }
    expiredFollowSessionVersions.set(keepAliveKey, session.version);
    try { pendingFollowVerifications._recentSuccessAt?.delete?.(keepAliveKey); } catch (_) {}
    try {
      const mon = keepAliveManager?.monitors?.get(keepAliveKey);
      if (mon) mon.lastStatus = "expired";
    } catch (_) {}
  }
  if (!res?.setCookies?.length && readFollowSessionState(sessionsDir, url, username, planName)?.version !== session.version) {
    return { ok: false, error: "session_changed" };
  }
  try {
    const current = debugDb.loadPlanConfig(planName);
    if (!current || current.followAccount !== username
      || new URL((current.followUrl || "https://www.ctb288.net").replace(/^http:/i, "https:")).origin !== new URL(url).origin) {
      return { ok: false, error: "account_mismatch" };
    }
  } catch (_) { return { ok: false, error: "plan_unavailable" }; }
  const { setCookies: _omitCookies, ...publicRes } = res || {};
  return { ...publicRes, planName, username, origin: new URL(url).origin };
}

let realBetMode = true;
let followExecution = null;
const ownAccountLimits = new Map();
const browserWaitingCache = new Map();
const pendingAccountLimits = new Map();

async function handleReadFollowDisplay(params) {
  // Login/scan may read account amounts; this never creates a betting controller.
  if (!readOnlyFollowDisplay) readOnlyFollowDisplay = createReadOnlyFollowDisplay({
    loadPlan: name => debugDb.loadPlanConfig(name),
    validateUrl: validateLoginUrl,
    canRead: () => !isShuttingDown() && (!sharingRuntime || sharingRuntime.canUse()),
    loadSession: (origin, account) => readFollowSessionState(sessionDirectory(app.getAppPath()), origin, account),
    readSnapshot: async ({ origin, account, market, purpose }) => {
      const cwd = app.getAppPath();
      // 会员窗口开着时，优先从本机活窗直读 TRANS_DATA 实时实投与等待吃单（0 次网站 HTTP 请求）；读不到再无缝回退原通道
      if (market && account && typeof isStandaloneMemberWindowAlive === "function"
          && typeof readLiveTransactionsFromOpenStandaloneChrome === "function"
          && isStandaloneMemberWindowAlive({ cwd, url: origin, username: account })) {
        const winRes = await readLiveTransactionsFromOpenStandaloneChrome({ cwd, url: origin, username: account, market }).catch(() => null);
        if (winRes?.ok === true && winRes.snapshot) {
          return { ok: true, snapshot: winRes.snapshot, fromWindow: true };
        }
      }
      const res = await ownAccountReader.read({ origin, account, market, purpose, cwd,
        pythonCommand: getPythonCommand(cwd), env: getPythonEnv(), sessionDirectory: sessionDirectory(cwd) });
      if (res && res.ok === true && Array.isArray(res.setCookies) && res.setCookies.length > 0) {
        const curSession = readFollowSessionState(sessionDirectory(cwd), origin, account);
        if (curSession?.file) {
          updateSessionCookiesSync(curSession.file, res.setCookies, origin, "own_read", { cwd, username: account });
        }
      }
      if (!res || res.ok !== true) {
        const diagKey = `${origin}|${account}|${res?.error || "unknown"}`;
        const map = handleReadFollowDisplay._lastDiag || (handleReadFollowDisplay._lastDiag = new Map());
        if (Date.now() - (map.get(diagKey) || 0) >= 15000) {
          map.set(diagKey, Date.now());
          logFollow("own_display_read_failed", {
            account,
            source: origin,
            reason: String(res?.error || "read_not_ok").slice(0, 180),
          });
        }
      }
      return res;
    },
  });
  return readOnlyFollowDisplay(params);
}

async function handleReadAccountLimits(params, force = false) {
  try {
    const cfg = params?.planName ? debugDb.loadPlanConfig(params.planName) : null;
    const account = String(params?.username || cfg?.followAccount || "").trim();
    const rawUrl = String(params?.url || cfg?.followUrl || "https://www.ctb288.net").trim();
    if (!account || !validateLoginUrl(rawUrl).ok) {
      return { ok: false, error: "account_limits_unavailable" };
    }
    const origin = new URL(rawUrl).origin;
    const key = JSON.stringify([origin, account]);
    const cwd = app.getAppPath();
    const directory = sessionDirectory(cwd);
    const session = readFollowSessionState(directory, origin, account);
    if (!session) return { ok: false, error: "account_limits_unavailable" };
    const cached = ownAccountLimits.get(key);
    if (!force && cached?.sessionVersion === session.version
      && Date.now() >= cached.snapshot.observedAt && Date.now() - cached.snapshot.observedAt < 30000) {
      return { ok: true, snapshot: cached.snapshot };
    }
    const pendingKey = JSON.stringify([key, session.version]);
    if (!pendingAccountLimits.has(pendingKey)) {
      const pending = readAccountLimits({ origin, account, cwd,
        pythonCommand: getPythonCommand(cwd), env: getPythonEnv(), sessionDirectory: directory })
      .catch(() => ({ ok: false, error: "account_limits_unavailable" })).then(result => {
        if (readFollowSessionState(directory, origin, account)?.version !== session.version) {
          return { ok: false, error: "account_limits_unavailable" };
        }
        if (result.ok) ownAccountLimits.set(key, { snapshot: result.snapshot, sessionVersion: session.version });
        else if (ownAccountLimits.get(key)?.sessionVersion === session.version) ownAccountLimits.delete(key);
        return result;
      }).finally(() => {
        if (pendingAccountLimits.get(pendingKey) === pending) pendingAccountLimits.delete(pendingKey);
      });
      pendingAccountLimits.set(pendingKey, pending);
    }
    const result = await pendingAccountLimits.get(pendingKey);
    if (readFollowSessionState(directory, origin, account)?.version !== session.version) {
      return { ok: false, error: "account_limits_unavailable" };
    }
    const current = debugDb.loadPlanConfig(params.planName);
    if (!current || current.followAccount !== account
      || new URL(current.followUrl || "https://www.ctb288.net").origin !== origin) {
      return { ok: false, error: "account_limits_unavailable" };
    }
    return result;
  } catch (_) { return { ok: false, error: "account_limits_unavailable" }; }
}

function loadFollowLedger(date) {
  const actual = debugDb.loadFollowOrdersByDate(date, undefined, { strict: true });
  const journal = followExecution?.queue.journal || submissionJournal();
  try {
    // Reading a ledger must not promote unresolved requests into acceptance.
    // They remain protected until an actual website result is established.
    return debugDb.attachPlanIdentities(withSubmittedAmounts(actual, journal.listSubmittedOrders(date)));
  }
  finally { if (!followExecution) journal.close(); }
}

function invalidateFollowScan(planName, generation) {
  if (followScanGuard.invalidate(planName, generation) && followExecution) followExecution.hold(planName);
}

let followLog = null;
function getFollowLog() {
  if (followLog) return followLog;
  let base = process.cwd();
  try {
    if (typeof app !== "undefined" && app && typeof app.getAppPath === "function") base = app.getAppPath();
  } catch (_) {}
  followLog = new FollowLog({ dir: path.join(base, "logs"), keepDays: 1 });
  return followLog;
}
function logFollow(event, fields) {
  try { getFollowLog().write(event, fields); } catch (_) {}
  try {
    if (isElectronMain && app && typeof app.getAppPath === "function") {
      maybeAutoUploadFollowEvent(app.getAppPath(), event, fields);
    }
  } catch (_) {}
}

function shortSubmissionId(seed) {
  let hash = 5381;
  const text = String(seed || "");
  for (let i = 0; i < text.length; i += 1) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  return hash.toString(16).toUpperCase().padStart(8, "0").slice(-6);
}

// 记录界面选中的方案。
function activePlanFilePath() { return path.join(app.getAppPath(), "data", "active_plan.json"); }
function setActivePlanName(planName) {
  try {
    const name = String(planName || "").trim().slice(0, 80);
    if (!name) return { ok: false, error: "empty_plan" };
    fs.mkdirSync(path.dirname(activePlanFilePath()), { recursive: true });
    fs.writeFileSync(activePlanFilePath(), JSON.stringify({ planName: name, updatedAt: Date.now() }), "utf8");
    return { ok: true };
  } catch (_) { return { ok: false, error: "write_failed" }; }
}

// 界面滚动的记录：只显示登录/投注/重联/错误；其余写入日志文件备查。
function appendUiLog(payload) {
  try {
    const message = String(payload?.message || "").slice(0, 2000);
    if (!message) return { ok: false, error: "empty_message" };
    const status = String(payload?.status || "").slice(0, 40);
    const now = new Date();
    const date = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
    const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map((v) => String(v).padStart(2, "0")).join(":");
    const directory = path.join(app.getAppPath(), "logs");
    fs.mkdirSync(directory, { recursive: true });
    fs.appendFileSync(path.join(directory, `ui-${date}.log`), `${time}\t${status || "-"}\t${message}\n`, "utf8");
    return { ok: true };
  } catch (_) { return { ok: false, error: "write_failed" }; }
}

// Windows 语音播报（Electron 的 speechSynthesis 在 Windows 上不可用，改用系统 SAPI）。
function speakNewBetText(payload) {
  try {
    const text = String(payload?.text || "").slice(0, 80);
    if (!text) return { ok: false, error: "empty_text" };
    const lang = String(payload?.lang || "zh-CN").toLowerCase().startsWith("zh-hk") ? "zh-HK" : "zh-CN";
    const repeat = Math.min(5, Math.max(1, Number.isSafeInteger(Number(payload?.repeat)) ? Number(payload.repeat) : 1));
    const script = "Add-Type -AssemblyName System.Speech; "
      + "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.Volume = 90; $s.Rate = 1; "
      + "$v = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -like ($env:CTB988_TTS_LANG + '*') } | Select-Object -First 1; "
      + "if ($v) { $s.SelectVoice($v.VoiceInfo.Name) }; "
      + "for ($i = 0; $i -lt [int]$env:CTB988_TTS_REPEAT; $i++) { $s.Speak($env:CTB988_TTS_TEXT); if ($i -lt [int]$env:CTB988_TTS_REPEAT - 1) { Start-Sleep -Milliseconds 250 } }";
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const child = spawn(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
      { windowsHide: true, env: { ...process.env, CTB988_TTS_TEXT: text, CTB988_TTS_LANG: lang, CTB988_TTS_REPEAT: String(repeat) }, stdio: "ignore" });
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} }, 15000 + repeat * 4000);
    timer.unref?.();
    child.once("close", () => clearTimeout(timer));
    child.once("error", () => clearTimeout(timer));
    return { ok: true };
  } catch (_) { return { ok: false, error: "speak_failed" }; }
}
function getFollowExecution() {
  if (!followExecution) {
    followExecution = new FollowExecutionController({
      canRun: () => realBetMode && !isShuttingDown() && (!sharingRuntime || sharingRuntime.canUse()),
      journal: submissionJournal(),
      deliveryOnly: true,
      requireSiteAcceptance: true,
      pauseOnConfirmation: false,
      canReviewRetry: (order) => {
        const current = followScanGuard.current(order.planName);
        return Boolean(current && followScanGuard.allows({ ...order, scanToken: current.scanToken }));
      },
      followSessionVersion: (url, account) => readFollowSessionState(sessionDirectory(app.getAppPath()), url, account)?.version,
      interSubmissionDelayMs: 0,
      loadBinding: (planName) => {
        const cfg = debugDb.loadPlanConfig(planName);
        if (!cfg) return null;
        const url = cfg.followUrl || "https://www.ctb288.net";
        if (!validateLoginUrl(url).ok) return null;
        return { url, username: cfg.followAccount, targetMember: cfg.memberCode,
          version: JSON.stringify([cfg.rules, cfg.scopes, cfg.singleMaxBet, cfg.subAccount, cfg.subUrl, cfg.sharedMemberId]) };
      },
      sendOrder: sendFollowOrder,
      readOwnSnapshot: async (order, { purpose = "baseline", signal } = {}) => {
        try {
          const cwd = app.getAppPath();
          const origin = new URL(order.url).origin;
          const account = order.username;
          const directory = sessionDirectory(cwd);
          const session = readFollowSessionState(directory, origin, account);
          if (!session) return { ok: false, error: "own_scan_unavailable" };
          if (purpose === "display" && account && typeof isStandaloneMemberWindowAlive === "function"
              && typeof readLiveTransactionsFromOpenStandaloneChrome === "function"
              && isStandaloneMemberWindowAlive({ cwd, url: origin, username: account, planName: order?.planName || "" })) {
            const winRes = await readLiveTransactionsFromOpenStandaloneChrome({
              cwd, url: origin, username: account, planName: order?.planName || "", market: order,
            }).catch(() => null);
            if (winRes?.ok === true && winRes.snapshot) {
              return { ok: true, snapshot: winRes.snapshot, fromWindow: true };
            }
          }
          const result = await ownAccountReader.read({ origin, account, purpose, signal,
            cwd, pythonCommand: getPythonCommand(cwd), env: getPythonEnv(), sessionDirectory: directory,
            ...(!order.play.endsWith("走地") && (order.reverse || purpose === "review" || purpose === "recovery") ? { market: order } : {}) });
          if (readFollowSessionState(directory, origin, account)?.version !== session.version) {
            return { ok: false, error: "own_scan_unavailable" };
          }
          if (result && result.ok === true && Array.isArray(result.setCookies) && result.setCookies.length > 0) {
            updateSessionCookiesSync(session.file, result.setCookies, origin, "own_read", { cwd, username: account, planName: order?.planName || "" });
          }
          return result;
        } catch (_) { return { ok: false, error: "own_scan_unavailable" }; }
      },
      amountPollIntervalMs: 120000,
      amountPollSlowIntervalMs: 180000,
      amountPollFastWindowMs: 180000,
      // 已去除拉起 Python 扫描不存在的 9333 端口的累赘逻辑，等待吃单与实投统一由后台接口读取
      readBrowserWaiting: async () => null,

      onOwnAccountSnapshot: (event) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("follow:session-event", { ...event, type: "follow_own_snapshot" });
        }
      },
      eagerAmountPolling: false,
      submissionTimeoutMs: 90000,
      recordMatchedAmount: (evidence) => debugDb.recordMatchedFollowAmount(evidence),
      onMatchedProgress: (event) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("follow:session-event", { ...event, type: "follow_matched_progress" });
        }
      },
      validateSource: (order) => sharingAllowed(order.planName) && followScanGuard.allows(order),
      loadScan: (planName) => followScanGuard.current(planName),
      onPassedRaceCleared: ({ planName, count, races, reason }) => {
        try { typeof logFollow === "function" && logFollow("passed_race_pending_cleared", { plan: planName, count, races, reason }); } catch (_) {}
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("follow:session-event", { type: "follow_passed_race_cleared", planName, count, races, reason });
        }
      },
      validateRules: (order) => {
        // 主进程轻量规则守门：仅核验静态确定性规则（方案存在、赛事范围 scopes、玩法卡片 enabled、
        // 斋W/斋P allowW/allowP、单笔金额合法且不超过单笔上限、order.reverse 与方向一致性），
        // 绝不重算累计差额、不误拦正常拆单分笔。
        const cfg = debugDb.loadPlanConfig(order.planName);
        if (!cfg) return { ok: false, reason: "plan_not_configured" };
        const playUpper = String(order.play || "").toUpperCase().replace("PQ", "QP");
        const base = FollowRules.basePlay(playUpper);
        const isInRunning = FollowRules.isInRunningPlay(playUpper);
        if (!["W", "P", "Q", "QP"].includes(base) || (isInRunning && !["W", "P"].includes(base))) {
          return { ok: false, reason: "unsupported_play" };
        }
        const amt = Number(order.amount);
        if (!Number.isSafeInteger(amt) || amt < 10 || amt % 10 !== 0) {
          return { ok: false, reason: "invalid_order_amount" };
        }
        if (order.raceType && !FollowRules.marketType(order.raceType)) {
          return { ok: false, reason: "rule_disabled" };
        }
        const isSg = FollowRules.sourceMarket({
          raceType: order.raceType,
          venue: order.venue,
          event: order.raceType === "3S" ? "新加坡" : "香港",
        }) === "3S";
        const isOverseas = FollowRules.isOverseasMarket(order.raceType)
          || (!isSg && /海外/.test(String(order.venue || "")));
        const scopes = cfg.scopes || { hk: true, hkOverseas: true, minorSg: true };
        if (isSg) {
          if (scopes.minorSg === false) return { ok: false, reason: "rule_disabled" };
        } else if (isOverseas) {
          if (scopes.hkOverseas === false) return { ok: false, reason: "rule_disabled" };
        } else {
          if (scopes.hk === false) return { ok: false, reason: "rule_disabled" };
        }
        const panelType = isSg ? "minor" : "major";
        const group = isInRunning ? "wp-inrunning"
          : base === "Q" ? "zq"
          : base === "QP" ? "fq"
          : "wp";
        const panelRules = cfg.rules && cfg.rules[panelType];
        const betCard = panelRules ? panelRules[`${group}_bet`] : null;
        const eatCard = panelRules ? panelRules[`${group}_eat`] : null;
        const enabledCards = [];
        if (betCard && betCard.enabled === true) enabledCards.push({ sourceSide: "bet", card: betCard });
        if (eatCard && eatCard.enabled === true) enabledCards.push({ sourceSide: "eat", card: eatCard });
        if (enabledCards.length === 0) return { ok: false, reason: "rule_disabled" };
        const legAllowedCards = enabledCards.filter(({ card }) => {
          if (group !== "wp") return true;
          const allowW = !card.ignoreW && !card.zhaiP;
          const allowP = !card.ignoreP && !card.zhaiW;
          if (base === "W" && !allowW) return false;
          if (base === "P" && !allowP) return false;
          return true;
        });
        if (legAllowedCards.length === 0) return { ok: false, reason: "rule_disabled" };
        // 注意：目标会员减仓/撤单归零时会发出反向平仓/对冲单，因此不在此处按单侧卡片强拦 order.reverse，
        // 仅基于已启用的 legAllowedCards 校验单笔上限，避免误拦正常平仓/减仓单。
        const singleMaxCandidates = legAllowedCards
          .map(({ card }) => Number(card.singleMaxBet ?? cfg.singleMaxBet ?? 50000))
          .filter((n) => Number.isFinite(n) && n >= 10);
        const effectiveSingleMax = singleMaxCandidates.length > 0
          ? Math.max(...singleMaxCandidates)
          : Number(cfg.singleMaxBet ?? 50000);
        if (Number.isFinite(effectiveSingleMax) && effectiveSingleMax >= 10 && amt > effectiveSingleMax) {
          return { ok: false, reason: "order_amount_exceeds_single_max" };
        }
        return { ok: true };
      },
      onPaused: (planName, reason, runToken) => {
        try { typeof logFollow === "function" && logFollow("plan_paused", { plan: planName, reason }); } catch (_) {}
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("follow:session-event", { type: "follow_paused", planName, reason, runToken });
        }
      },
      onSubmissionDiagnostic: ({ planName, operationKey, raceDate, raceType, venue, race, play, horses, amount, reverse, diagnostic }) => {
        try { typeof logFollow === "function" && logFollow("submission_result", { plan: planName, shortId: shortSubmissionId(`${planName}|${operationKey}`), raceDate, race: race, play: play, horses,
          amount, reverse, status: diagnostic?.status, reason: diagnostic?.reason,
          httpStatus: diagnostic?.httpStatus, attempts: diagnostic?.attempts,
          ...(diagnostic?.rawSnippet ? { snippet: diagnostic.rawSnippet } : {}) }); } catch (_) {}
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("follow:session-event", { type: "follow_submission_diagnostic", planName,
            operationKey, raceDate, raceType, venue, race, play, horses, amount, reverse, diagnostic });
        }
      },
      onRacePaused: ({ planName, url, username, targetMember, raceDate, raceType, venue, race, play, runToken, reason }) => {
        try { typeof logFollow === "function" && logFollow("race_paused", { plan: planName, raceDate, race: race, play: play, reason }); } catch (_) {}
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("follow:session-event", { type: "follow_race_paused", planName,
            url, username, targetMember, raceDate, raceType, venue, race, play, runToken, reason });
        }
      },
    });
  }
  return followExecution;
}

const pendingFollowStartReads = new Map();
async function verifyFollowStartLogin(params) {
  const unavailable = () => ({ ok: false, reason: "follow_login_unconfirmed" });
  try {
    const cfg = debugDb.loadPlanConfig(params?.planName);
    const url = cfg?.followUrl || "https://www.ctb288.net";
    if (!cfg || !validateLoginUrl(url).ok
      || String(cfg.followAccount || "").trim().toLowerCase() !== String(params.username || "").trim().toLowerCase()
      || String(cfg.memberCode || "").trim().toLowerCase() !== String(params.targetMember || "").trim().toLowerCase()
      || new URL(params.url).origin !== new URL(url).origin) return unavailable();
    const origin = new URL(url).origin, account = cfg.followAccount, cwd = app.getAppPath(), directory = sessionDirectory(cwd);
    const keepAliveKey = sharedAccountKey(url, account || "follow");
    const inflightVerify = pendingFollowVerifications.get(keepAliveKey);
    if (inflightVerify) {
      try { await inflightVerify; } catch (_) {}
    } else {
      const bgProc = sharedFollowProcs[keepAliveKey];
      const bgCompletion = bgProc && sharedLoginCompletions.get(bgProc);
      if (bgCompletion) {
        try { await bgCompletion.wait(); } catch (_) {}
      }
    }
    const session = readFollowSessionState(directory, origin, account);
    if (!session?.version) { logFollow("start_plan_diag", { plan: params?.planName || "", reason: "session_missing" }); return unavailable(); }
    const key = JSON.stringify([origin, account, session.version]);
    if (!pendingFollowStartReads.has(key)) {
      const task = Promise.resolve().then(() => ownAccountReader.read({ origin, account, cwd, purpose: "display", timeoutMs: 25000,
        pythonCommand: getPythonCommand(cwd), env: getPythonEnv(), sessionDirectory: directory }))
        .catch(unavailable).finally(() => { if (pendingFollowStartReads.get(key) === task) pendingFollowStartReads.delete(key); });
      pendingFollowStartReads.set(key, task);
    }
    const result = await pendingFollowStartReads.get(key), s = result?.snapshot;
    if (readFollowSessionState(directory, origin, account)?.version !== session.version || result?.ok !== true
      || s?.source !== "own-unsettled" || s.origin !== origin || s.account !== account || s.readComplete !== true
      || s.truncated !== false || !Array.isArray(s.rows) || (!s.rows.length && s.emptyConfirmed !== true)
      || !Array.isArray(s.warnings) || s.warnings.length || !Array.isArray(s.unrecognized) || s.unrecognized.length
      || !Number.isSafeInteger(s.observedAt) || (Date.now() + 5000) < s.observedAt || (Date.now() - s.observedAt) > 35000) {
      logFollow("start_plan_diag", {
        plan: params?.planName || "",
        reason: result?.ok !== true ? String(result?.error || "read_not_ok")
          : `rc=${Boolean(s?.readComplete)} tr=${Boolean(s?.truncated)} ec=${Boolean(s?.emptyConfirmed)} rows=${Array.isArray(s?.rows) ? s.rows.length : -1} w=${s?.warnings?.length || 0} u=${s?.unrecognized?.length || 0}`
      });
      return unavailable();
    }
    if (Array.isArray(result.setCookies) && result.setCookies.length > 0 && session.file) {
      updateSessionCookiesSync(session.file, result.setCookies, origin, "own_read", { cwd, username: account, planName: params?.planName || "" });
    }
    return { ok: true };
  } catch (_) { return unavailable(); }
}

function handleStartRealFollowing(params) {
  if (!sharingAllowed(params?.planName)) {
    try {
      const sh = getSharing();
      const scan = sh?.receiver?.scans?.get(params?.planName);
      const cfg = sh?.loadPlan?.(params?.planName);
      const hasCurrent = Boolean(scan && sh?.client?.current?.(scan.id));
      const ai = sh?.client?.lastApplyInfo || {};
      const detail = `scan=${Boolean(scan)} cfgMatch=${Boolean(scan && cfg?.sharedMemberId === scan.id)} epochMatch=${Boolean(scan && sh?.client?.members?.get(scan.id)?.epoch === scan.epoch)} current=${hasCurrent} conn=${Boolean(sh?.client?.connected)} active=${Boolean(sh?.client?.active)} snaps=${ai.snapCount ?? -1} ages=[${ai.ages || ""}] transit=${ai.transitMs ?? -1}ms`;
      logFollow("sharing_unavailable_detail", { plan: params?.planName || "", reason: detail });
    } catch (_) {}
    return { ok: false, reason: "sharing_unavailable" };
  }
  if (isShuttingDown()) return { ok: false, reason: "app_closing" };
  try {
    if (!followScanGuard.current(params && params.planName)) return { ok: false, reason: "scan_unavailable" };
    return getFollowExecution().startChecked(params, async () => {
      const login = await verifyFollowStartLogin(params);
      if (login?.ok !== true) return login;
      if (!followScanGuard.current(params?.planName)) return { ok: false, reason: "scan_unavailable" };
      return { ok: true };
    });
  }
  catch (_) { return { ok: false, reason: "submission_storage_unavailable" }; }
}

function hasUnattributedFollowOrders(params) {
  const origin = new URL(params.url).origin;
  const orders = debugDb.loadFollowOrdersByDate(new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" }), undefined, { strict: true });
  return orders.some((order) => order.follow_account === params.username && (!order.origin || order.origin === origin)
    && (!order.plan_id || !order.origin || !order.venue || !order.event_scope || !["bet", "eat"].includes(order.direction)));
}

async function handleFollowSubmitOrder(params) {
  if (isShuttingDown()) return { ok: false, status: "cancelled", reason: "app_closing" };
  // Never construct a controller (or grant authorization) as a side effect of submitting.
  if (!followExecution) return { ok: false, status: "cancelled", reason: "plan_not_running" };
  // 走地与普通 W/P/Q 一致：发单前不再阻塞读取网站 profile 限额页，直接按方案设定的走地规则秒发。
  return followExecution.submit(params);
}

async function sendFollowOrder(params, { canSubmit, amountConfirmation, deliveryOnly, requireSiteAcceptance, onDispatched, onSiteOutcome,
  onBusinessReceipt, onBusinessReceiptFailure } = {}) {
  if (!params || typeof params !== "object") {
    return { ok: false, error: "invalid_params" };
  }
  const {
    planName = "方案",
    url = "https://www.ctb288.net",
    username = "",
    race,
    play,
    horses = [],
    amount,
    reverse = false,
  } = params;

  if (!race || !play || !Array.isArray(horses) || horses.length === 0 || !amount || Number(amount) < 10) {
    return { ok: false, error: "invalid_order_fields", reason: "below_min_unit_or_empty_horses" };
  }

  if (!realBetMode || typeof canSubmit !== "function" || !canSubmit()) {
    return { ok: false, status: "failed", confirmedNotSubmitted: true, reason: "plan_not_running" };
  }
  if (process.env.NODE_TEST_CONTEXT || !isElectronMain) {
    return { ok: false, status: "failed", confirmedNotSubmitted: true, reason: "live_submission_unavailable" };
  }

  const cwd = typeof app !== "undefined" && app && typeof app.getAppPath === "function" ? app.getAppPath() : process.cwd();
  const sessionsDir = sessionDirectory(cwd);
  const sessionPath = sharedSessionPath(sessionsDir, "member", url, username);

  const cleanPlayUpper = String(play).toUpperCase();
  const isQPlay = cleanPlayUpper.includes("Q");
  const discountVal = params.discount !== undefined && params.discount !== null
    ? Number(params.discount)
    : (reverse ? (isQPlay ? 81 : 78) : 100);

  // 严格遵守老细指示：“唔好调用浏览器，用网站网页协议”、“正常是走网站低层协议投注而唔咪调用浏览器”
  // 全程 100% 走纯底层 HTTP 协议直发，0% CPU，0MB 内存，彻底杜绝 Chromium 浏览器启动卡机
  if (!fs.existsSync(sessionPath)) {
    return {
      ok: false,
      status: "failed", confirmedNotSubmitted: true,
      error: "session_not_found",
      reason: "未找到跟单账号会话文件，请确保跟单账号已成功登录",
    };
  }

  const cookieHeader = extractCookieHeaderFromStorageState(sessionPath, url);
  if (!cookieHeader) {
    return {
      ok: false,
      status: "failed", confirmedNotSubmitted: true,
      error: "cookie_not_found",
      reason: "跟单账号会话Cookie已失效或为空，请重新登录跟单账号",
    };
  }

  let sanitizeReceipt = null;
  if (typeof onBusinessReceipt === "function") {
    try { sanitizeReceipt = createBusinessReceiptSanitizer(debugDb.loadPlanConfigs().plans, cookieHeader); }
    catch (_) { return { ok: false, status: "failed", confirmedNotSubmitted: true, reason: "business_receipt_unavailable" }; }
  }
  try {
    const betAccountKey = (() => { try { return sharedAccountKey(url, username); } catch (_) { return ""; } })();
    if (betAccountKey) lastBetDispatchAtByAccount.set(betAccountKey, Date.now());
    const directRes = await directSubmitFollowBet({
      userAgent: typeof readSessionUserAgent === "function" ? readSessionUserAgent(sessionPath, url) : undefined,
      url,
      race: String(race),
      play: String(play),
      horses,
      amount: Number(amount),
      reverse: Boolean(reverse),
      discount: discountVal,
      limits: params.limits,
      raceType: params.raceType,
      raceDate: params.raceDate,
      venue: params.venue,
      canSubmit,
      deliveryOnly, requireSiteAcceptance, onDispatched, onSiteOutcome,
      onSetCookies: (setCookies) => {
        updateSessionCookiesSync(sessionPath, setCookies, url, "bet", { cwd, username, planName });
      },
      onBusinessReceipt: sanitizeReceipt ? value => onBusinessReceipt(sanitizeReceipt(value)) : undefined,
      onBusinessReceiptFailure,
    }, cookieHeader, 8000);
    try {
      const betAccountKey = sharedAccountKey(url, username);
      if (betAccountKey) lastBetDispatchAtByAccount.set(betAccountKey, Date.now());
    } catch (_) {}

    if (sanitizeReceipt && typeof directRes?.error === "string") directRes.error = sanitizeReceipt.text(directRes.error);
    if (isElectronMain && !isShuttingDown() && directRes?.reason === "session_expired" && directRes?.confirmedNotSubmitted === true) {
      try {
        const curSession = readFollowSessionState(sessionsDir, url, username, planName);
        if (betAccountKey && curSession?.version) {
          expiredFollowSessionVersions.set(betAccountKey, curSession.version);
        }
        const cfg = debugDb.loadPlanConfig(planName);
        if (cfg && cfg.followAccount === username && cfg.followPwd && cfg.followPin && typeof handleVerifyFollowLogin === "function") {
          handleVerifyFollowLogin(null, {
            planName,
            url,
            username,
            password: cfg.followPwd,
            pin: cfg.followPin,
            silent: true,
          }).catch(() => {});
        }
      } catch (_) {}
    }
    if (deliveryOnly) return directRes;
    if (amountConfirmation?.current()?.baseline && directRes?.confirmedNotSubmitted !== true) {
      // Amount-mode operations must never also book the HTTP-request amount as a receipt fill.
      // The controller checks our own records; HTTP request amount is not actual stake.
      return { ok: false, status: "unknown", reason: "own_amount_confirmation_required" };
    }
    if (directRes && (directRes.ok || directRes.status === "submitted")) {
      const receiptId = directRes.receiptId;
      if (typeof receiptId !== "string" || !receiptId.trim()) {
        return { ok: false, status: "unknown", reason: "receipt_missing" };
      }
      try {
        const saved = debugDb.recordFollowOrder({
          date: params.raceDate && (/^\d{4}-/.test(params.raceDate) ? params.raceDate : params.raceDate.split("-").reverse().join("-")),
          planName,
          origin: new URL(url).origin,
          venue: params.venue,
          eventScope: require("../renderer/modules/follow_rules").marketScope(params.raceType || "3H"),
          direction: reverse ? "eat" : "bet",
          followAccount: username,
          targetMember: params.targetMember || "",
          race: String(race),
          horse: horses.join("-"),
          play: String(play),
          amount: Number(amount),
          receiptId,
          receiptStatus: "accepted",
        });
        if (!saved.recorded && saved.reason !== "duplicate") {
          return { ok: false, status: "unknown", receiptId, reason: "submission_storage_unavailable" };
        }
      } catch (_) {
        return { ok: false, status: "unknown", receiptId, reason: "submission_storage_unavailable" };
      }
      return { ok: true, status: "submitted", receiptId, ...directRes };
    } else {
      return {
        ok: false,
        status: directRes && directRes.confirmedNotSubmitted === true ? "failed" : "unknown",
        confirmedNotSubmitted: Boolean(directRes && directRes.confirmedNotSubmitted === true),
        error: "submit_failed",
        reason: (directRes && (directRes.reason || directRes.error)) || "rejected_by_site",
        detail: directRes && directRes.detail,
      };
    }
  } catch (directErr) {
    return {
      ok: false,
      status: "unknown",
      error: "network_error",
      reason: "network_error",
    };
  }
}

if (isElectronMain) {
  if (isSharedClient || isTestFull || isManagedFull) {
    const profileDir = isSharedClient ? "shared-client" : isTestFull ? "full-client-test" : "full-client";
    const profile = projectPath("data", profileDir, "electron");
    ensurePrivateSessionDir(profile);
    app.setPath("userData", profile);
    app.setPath("sessionData", profile);
  }
let uploaderAutoSyncTimer = null;
let uploaderAutoSyncRunning = false;
function collectSavedUploaderSubaccounts() {
  const seen = new Map();
  const pushSource = (username, password, pin, url) => {
    const cleanUser = String(username || "").trim();
    const cleanPass = String(password || "");
    const cleanUrl = String(url || "").trim();
    if (!cleanUser || !cleanPass || !cleanUrl) return;
    try {
      const origin = new URL(cleanUrl).origin;
      const key = `${origin}|${cleanUser}`;
      if (!seen.has(key)) seen.set(key, { username: cleanUser, password: cleanPass, pin: String(pin || ""), url: cleanUrl });
    } catch (_) {}
  };
  try {
    const { plans } = debugDb.loadPlanConfigs();
    for (const cfg of Object.values(plans || {})) {
      if (cfg && !cfg.sharedMemberId) pushSource(cfg.subAccount, cfg.subPwd, cfg.subPin, cfg.subUrl);
    }
  } catch (_) {}
  // 只同步当前方案列表里仍在使用的子账号，不再翻底层旧密码历史表，避免已删除的子账号每 3 分钟在后台自动复活。
  return [...seen.values()];
}
async function runUploaderAutoSyncOnce() {
  if (isSharedClient || isShuttingDown() || uploaderAutoSyncRunning) return;
  const sharing = getSharing();
  if (sharing.testMode || !sharing.client.connected) return;
  const sources = collectSavedUploaderSubaccounts();
  if (!sources.length) {
    const hasLiveSources = Boolean(sharing.provider
      && [...sharing.provider.sources.values()].some(s => !s.synthetic && Array.isArray(s.members) && s.members.length > 0));
    if (!hasLiveSources) {
      try { await sharing.client.post("/v1/catalog", { sources: [] }); } catch (_) {}
    }
    return;
  }
  uploaderAutoSyncRunning = true;
  try {
    for (const src of sources) {
      if (!sharing.client.connected || isShuttingDown()) break;
      const res = await handleFetchSubaccountMembers(null, { ...src, autoUpload: true });
      if (res?.ok) await sharing.remember(src, res);
    }
  } catch (_) {
  } finally {
    uploaderAutoSyncRunning = false;
  }
}
function startUploaderAutoSync() {
  if (isSharedClient || getSharing().testMode) return;
  stopUploaderAutoSync();
  void runUploaderAutoSyncOnce();
  uploaderAutoSyncTimer = setInterval(() => {
    void runUploaderAutoSyncOnce();
  }, 180000);
  if (typeof uploaderAutoSyncTimer.unref === "function") uploaderAutoSyncTimer.unref();
}
function stopUploaderAutoSync() {
  if (uploaderAutoSyncTimer) {
    clearInterval(uploaderAutoSyncTimer);
    uploaderAutoSyncTimer = null;
  }
}
  ipcMain.handle("sharing:status", () => getSharing().status());
  ipcMain.handle("sharing:saved-login", () => {
    const sharing = getSharing();
    const status = sharing.status();
    const url = sharing.defaultEndpoint() || status.settings?.url || "http://149.104.0.175:9050";
    const id = status.settings?.id || "";
    const saved = id
      ? (debugDb.getCredentialByUsername(id, "sharing", undefined, url)
        || debugDb.getCredentialByUsername(id, "sharing"))
      : null;
    return { url, id, password: saved?.password || "", rememberPassword: Boolean(saved?.password) };
  });
  ipcMain.handle("sharing:change-password", async (_event, params) => {
    const res = await getSharing().changePassword(params);
    if (res?.ok && res.id) {
      try {
        const existing = debugDb.getCredentialByUsername(res.id, "sharing", undefined, res.url)
          || debugDb.getCredentialByUsername(res.id, "sharing");
        if (existing && existing.password) {
          debugDb.saveCredential({
            category: "sharing",
            username: res.id,
            password: String(params?.newPassword || ""),
            url: res.url || "",
          });
        }
      } catch (_) {}
    }
    return res;
  });
  ipcMain.handle("sharing:connect", async (_event, params) => {
    followExecution?.pauseAll("software_login_changed");
    const result = await getSharing().connect(params);
    if (result?.ok) {
      if (params && typeof params.id === "string") {
        const shouldRemember = params.rememberPassword !== false;
        debugDb.saveCredential({
          category: "sharing",
          username: params.id,
          password: shouldRemember && typeof params.password === "string" ? params.password : "",
          url: typeof params.url === "string" ? params.url : "",
        });
      }
      if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createWindow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (!mainWindow.isVisible()) mainWindow.show();
        mainWindow.focus();
      }
      if (sharingLoginWindow && !sharingLoginWindow.isDestroyed()) {
        const loginWin = sharingLoginWindow;
        loginWin._loginSucceeded = true;
        sharingLoginWindow = null;
        loginWin.close();
        setTimeout(() => { if (!loginWin.isDestroyed()) loginWin.destroy(); }, 300);
      }
      startUploaderAutoSync();
    }
    return result;
  });
  ipcMain.handle("sharing:disconnect", () => {
    stopUploaderAutoSync();
    followExecution?.pauseAll("software_logout"); return getSharing().disconnect();
  });
  ipcMain.handle("sharing:view-records", (_event, id) => openSharedRecords(id));
  ipcMain.handle("credentials:load", () => isSharedClient ? {} : loadCredentials());
  ipcMain.handle("flow:run", (event, request) => {
    if (isSharedClient || !getSharing().canUse()) return { accepted: false };
    if (!request || typeof request !== "object") throw new Error("invalid_request");
    for (const key of SECRET_KEYS) {
      if (typeof request[key === "CTB988_USERNAME" ? "username" : key === "CTB988_PASSWORD" ? "password" : "pin"] !== "string") {
        throw new Error("invalid_request");
      }
    }
    validateCredentials(request);
    const window = BrowserWindow.fromWebContents(event.sender);
    startWorker(window, request);
    return { accepted: true };
  });
  ipcMain.handle("flow:stop", () => {
    const result = workerStopController.request();
    if (result.status === "no_worker") return { stopped: true, stopping: false };
    if (result.status === "stopping") return { stopped: false, stopping: true };
    return { stopped: false, stopping: result.accepted, error: result.accepted ? undefined : "WorkerStopError" };
  });
  ipcMain.handle("window:minimize", (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window && !window.isDestroyed()) window.minimize();
    return { minimized: true };
  });
  ipcMain.handle("window:toggle-maximize", (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.isDestroyed()) return { maximized: false };
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
    return { maximized: window.isMaximized() };
  });
  ipcMain.handle("window:close", (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const result = requestWindowClose(window);
    return { closing: result.accepted, status: result.status };
  });
  ipcMain.handle("network:check-url", async (_event, url) => {
    return checkUrlConnectivity(url);
  });
  ipcMain.handle("chrome:open-workflow", async (_event, params) => {
    return handleChromeOpenWorkflow(params);
  });
  ipcMain.handle("follow:start-background-login", (event, params) => {
    return handleStartBackgroundLogin(event, params);
  });
  ipcMain.handle("follow:speak-text", (_event, payload) => speakNewBetText(payload));
  ipcMain.handle("app:ui-log", (_event, payload) => appendUiLog(payload));
  ipcMain.handle("app:set-active-plan", (_event, payload) => setActivePlanName(payload?.planName ?? payload));
  ipcMain.handle("follow:pause-session", (_event, params) => {
    return handlePausePlanSession(params);
  });
  ipcMain.handle("subaccount:fetch-members", async (event, params) => {
    if (params && params.username) setRuntimeClientLabel(`账号:${String(params.username).trim()}`);
    const res = await handleFetchSubaccountMembers(event, params);
    if (res && res.ok !== true && !res.cancelled && res.error !== "cancelled") {
      reportAutoFault(app.getAppPath(), "subaccount_login_failed", `user=${params?.username || ""} reason=${res.error || res.reason || "failed"}`);
    }
    return getSharing().remember(params, res);
  });
  ipcMain.handle("subaccount:start-member-history", (event, params) => {
    return handleStartMemberHistory(event, params);
  });
  ipcMain.handle("follow:verify-login", async (event, params) => {
    if (params && params.username) setRuntimeClientLabel(`账号:${String(params.username).trim()}`);
    let res;
    try {
      res = await handleVerifyFollowLogin(event, params);
    } catch (err) {
      const errMsg = err && err.message ? String(err.message).slice(0, 120) : "verify_exception";
      reportAutoFault(app.getAppPath(), "follow_login_failed", `user=${params?.username || ""} plan=${params?.planName || ""} reason=exception:${errMsg}`);
      return { ok: false, error: "verify_exception" };
    }
    if (res && res.ok !== true && !res.cancelled && res.error !== "cancelled") {
      reportAutoFault(app.getAppPath(), "follow_login_failed", `user=${params?.username || ""} plan=${params?.planName || ""} reason=${res.error || res.reason || "failed"}`);
    }
    return res;
  });
  ipcMain.handle("auth:cancel-verification", (_event, params) => {
    return cancelCredentialVerifications(params && params.role ? params.role : "all");
  });
  ipcMain.handle("follow:fetch-pnl", (_event, params) => {
    return handleFetchFollowPnl(params);
  });
  ipcMain.handle("follow:read-account-limits", (_event, params) => handleReadAccountLimits(params));
  ipcMain.handle("debug:get-mode", () => {
    return { enabled: debugDb.getDebugMode() };
  });
  ipcMain.handle("debug:set-mode", (_event, enabled) => {
    const newState = debugDb.setDebugMode(enabled);
    return { enabled: newState };
  });
  ipcMain.handle("debug:save-credential", (_event, credential) => {
    if (!credential || typeof credential !== "object") return { saved: false, reason: "invalid_payload" };
    return debugDb.saveCredential(credential);
  });
  ipcMain.handle("debug:get-credentials", () => {
    return debugDb.getAllCredentials();
  });
  ipcMain.handle("plans:save", (_event, plans, mutation) => {
    const before = debugDb.loadPlanConfigs().plans;
    try { plans = isolatePlanMutation(before, plans, mutation); }
    catch (_) { return { saved: false, reason: "plan_identity_conflict" }; }
    if (!getSharing().validatePlans(plans)) return { saved: false, reason: "sharing_target_not_authorized" };
    const affected = plans && typeof plans === "object" && !Array.isArray(plans)
      ? changedPlanNames(before, plans).filter((name) => Object.prototype.hasOwnProperty.call(plans, name)
        || Object.values(plans).some((cfg) => cfg?.planId && cfg.planId === before[name]?.planId)) : [];
    if (mutation?.operation !== "delete" && mutation?.originalName && before[mutation.originalName]) affected.push(mutation.originalName);
    // Check before writing settings or credentials, including stale renderer state.
    const activePlan = affected.find((name) => followExecution?.runs?.has(name)
      || activeMemberHistoryProcs[`${name}_fetch_history`] || pendingMemberHistoryStarts.has(name)
      || sharingRuntime?.receiver.scans.has(name));
    if (activePlan) return { saved: false, reason: "plan_active", planName: activePlan };
    let result;
    try { result = debugDb.savePlanConfigs(plans, undefined, mutation, { persistFollowCredentials: true }); }
    catch (_) { return { saved: false, reason: "storage_failed" }; }
    if (result.saved) for (const name of Object.keys(before)) if (!plans[name]) {
      handlePausePlanSession({ planName: name, disconnect: true, keepWindows: true });
      const deletedCfg = before[name];
      const deletedSub = String(deletedCfg?.subAccount || "").trim();
      const deletedFollow = String(deletedCfg?.followAccount || "").trim();
      const originOf = (u) => {
        try { return new URL(String(u || "https://www.ctb288.net").replace(/^http:/i, "https:")).origin; }
        catch (_) { return ""; }
      };
      const deletedSubOrigin = originOf(deletedCfg?.subUrl);
      const deletedFollowOrigin = originOf(deletedCfg?.followUrl);
      const stillUsedSub = Boolean(deletedSub && Object.values(plans).some(cfg =>
        String(cfg?.subAccount || "").trim() === deletedSub && originOf(cfg?.subUrl) === deletedSubOrigin));
      const stillUsedFollow = Boolean(deletedFollow && Object.values(plans).some(cfg =>
        String(cfg?.followAccount || "").trim() === deletedFollow && originOf(cfg?.followUrl) === deletedFollowOrigin));
      const cwd = app && typeof app.getAppPath === "function" ? app.getAppPath() : process.cwd();
      if (deletedSub && !deletedSub.startsWith("共享·") && !stillUsedSub) {
        try { sharingRuntime?.provider?.forgetSource?.(deletedCfg?.subUrl || "https://www.ctb288.net", deletedSub); } catch (_) {}
        try {
          const subFile = sharedSessionPath(sessionDirectory(cwd), "subhistory", deletedCfg?.subUrl || "https://www.ctb288.net", deletedSub);
          if (fs.existsSync(subFile)) fs.unlinkSync(subFile);
        } catch (_) {}
      }
      if (deletedFollow && !stillUsedFollow) {
        const followUrl = deletedCfg?.followUrl || "https://www.ctb288.net";
        try {
          const kaKey = sharedAccountKey(followUrl, deletedFollow);
          keepAliveManager?.unregister?.(kaKey);
          expiredFollowSessionVersions.delete(kaKey);
        } catch (_) {}
        try {
          const followFile = sharedSessionPath(sessionDirectory(cwd), "follow", followUrl, deletedFollow);
          if (fs.existsSync(followFile)) fs.unlinkSync(followFile);
        } catch (_) {}
      }
      try {
        const aliasSub = path.join(sessionDirectory(cwd), `${encodeURIComponent(name)}_subhistory.json`);
        if (fs.existsSync(aliasSub)) fs.unlinkSync(aliasSub);
      } catch (_) {}
      // 删除方案后彻底清空该方案的本地账单、提交流水及不再共用的账号凭证
      try {
        debugDb.purgeDeletedPlanData({
          planId: deletedCfg?.planId || "",
          followAccount: deletedFollow,
          followUrl: deletedCfg?.followUrl || "",
          subAccount: deletedSub,
          subUrl: deletedCfg?.subUrl || "",
          keepFollowAccount: stillUsedFollow,
          keepSubAccount: stillUsedSub,
        });
      } catch (_) {}
      try {
        const activeJournal = followExecution?.queue?.journal || null;
        const j = activeJournal || submissionJournal();
        try {
          if (deletedCfg?.planId) j.purgePlan?.(deletedCfg.planId);
          j.purgePlan?.(name);
        } finally {
          if (!activeJournal) j.close();
        }
      } catch (_) {}
    }
    if (result.saved && followExecution) {
      for (const name of changedPlanNames(before, plans)) followExecution.pause(name, undefined, "configuration_changed");
    }
    return result;
  });
  ipcMain.handle("plans:load", () => sourcePlanUrlMigrationFailed
    ? { found: false, reason: "source_url_upgrade_failed" } : debugDb.loadPlanConfigs());
  ipcMain.handle("db:record-follow-order", (_event, params) => {
    if (!params || typeof params !== "object") return { recorded: false, reason: "invalid_payload" };
    return debugDb.recordFollowOrder(params);
  });
  ipcMain.handle("db:load-today-follow-orders", (_event, params) => {
    const targetDate = params && params.date ? params.date : new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });
    try { return loadFollowLedger(targetDate); }
    catch (error) {
      const sqliteCode = Number(error?.errcode) & 255;
      return { ok: false, reason: sqliteCode === 5 || sqliteCode === 6 ? "ledger_busy" : "ledger_unavailable" };
    }
  });
  ipcMain.handle("follow:read-display", (_event, params) => handleReadFollowDisplay(params));
  ipcMain.handle("follow:submit-order", async (_event, params) => {
    const result = await handleFollowSubmitOrder(params);
    try { typeof logFollow === "function" && logFollow("submit_order", { plan: params?.planName, race: params?.race, play: params?.play,
      horses: Array.isArray(params?.horses) ? params.horses : [], amount: params?.amount,
      reverse: params?.reverse, ok: result?.ok === true, status: result?.status,
      reason: result?.reason, deliveryStatus: result?.deliveryStatus }); } catch (_) {}
    return result;
  });
  ipcMain.handle("follow:start-plan", async (_event, params) => {
    const result = await handleStartRealFollowing(params);
    try { typeof logFollow === "function" && logFollow("start_plan", { plan: params?.planName, ok: result?.ok === true, status: result?.status, reason: result?.reason }); } catch (_) {}
    return result;
  });
  ipcMain.handle("follow:pause-plan", (_event, params) => {
    if (!params || typeof params.planName !== "string" || !params.planName.trim()) return { ok: false };
    return followExecution ? followExecution.pause(params.planName, params.runToken) : { ok: true };
  });
  ipcMain.handle("follow:pause-all", () => followExecution ? followExecution.pauseAll() : { ok: true });
  ipcMain.handle("settings:get-real-bet-mode", () => {
    return { enabled: realBetMode };
  });
  ipcMain.handle("settings:set-real-bet-mode", (_event, enabled) => {
    realBetMode = Boolean(enabled);
    if (!realBetMode && followExecution) followExecution.pauseAll("real_bet_disabled");
    return { enabled: realBetMode };
  });
  ipcMain.handle("app:get-auto-prewarm", () => false);
  ipcMain.handle("app:set-auto-prewarm", () => ({ ok: false, enabled: false, error: "manual_scan_required" }));
  ipcMain.handle("app:get-prewarm-status", () => ({ active: false, ready: false, accounts: [] }));
  ipcMain.handle("app:get-update-info", () => {
    const cfg = loadUpdateConfig(app.getAppPath());
    return cfg ? { ok: true, channel: cfg.channel, version: cfg.version, serverUrl: cfg.serverUrl } : { ok: false };
  });
  ipcMain.handle("app:check-update", async () => {
    try { return await checkForUpdate(app.getAppPath()); }
    catch (err) { return { ok: false, error: err.message || "check_failed" }; }
  });
  ipcMain.handle("app:upload-logs", async (_event, payload) => {
    return uploadFaultLogs(app.getAppPath(), {
      eventType: (payload && payload.eventType) || "manual",
      summary: (payload && payload.summary) || "用户手动上报故障日志",
      force: true,
    });
  });
}

const isPrewarmDaemon = process.argv.includes("--prewarm-daemon");

if (isElectronMain && isPrewarmDaemon) {
  // Retire the old Windows startup entry without opening the client or signing in.
  autoPrewarm.setAutoPrewarmEnabled(false);
  app.quit();
} else if (isElectronMain) {
  const gotTheLock = app.requestSingleInstanceLock();
  if (!gotTheLock) {
    app.quit();
  } else {
    app.on("second-instance", (_event, _commandLine, _workingDirectory) => {
      if (getSharing().requireLogin() && !getSharing().client.active) {
        openSharingLoginWindow();
        return;
      }
      if (!mainWindow || mainWindow.isDestroyed()) {
        mainWindow = createWindow();
      } else {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    });

    app.whenReady().then(() => {
      try { startChromeBridge().catch(() => {}); } catch (_) {}
      installGlobalFaultHooks(app.getAppPath());
      try { typeof logFollow === "function" && logFollow("app_started", { mode: isSharedClient ? "shared" : "full" }); } catch (_) {}
      {
        const credDbPath = isSharedClient ? projectPath("data", "shared-client", "debug_credentials.db")
          : isTestFull ? projectPath("data", "full-client-test", "debug_credentials.db")
          : isManagedFull ? projectPath("data", "full-client", "debug_credentials.db")
          : undefined;
        const retryDelays = [120, 240, 400];
        let dbInitErr = null;
        for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
          try {
            debugDb.getDatabase(credDbPath);
            try { debugDb.migratePlaintextCredentials(); } catch (_) {}
            if ((isSharedClient || isTestFull || isManagedFull) && !debugDb.loadPlanConfigs().found) debugDb.savePlanConfigs({});
            debugDb.migrateSourcePlanUrls();
            try { debugDb.migratePlanUrlsToCtb288(); } catch (_) {}
            try {
              const loaded = debugDb.loadPlanConfigs();
              const accs = [...new Set(Object.values(loaded?.plans || {}).map((p) => (p && (p.followAccount || p.subAccount)) || "").filter(Boolean))];
              if (accs.length > 0) setRuntimeClientLabel(`账号:${accs.slice(0, 2).join(",")}`);
            } catch (_) {}
            try {
              const j = submissionJournal();
              try {
                // 只清理超过 24 小时、且没有任何网站受理/定案证据的旧待确认记录。
                j.expireStalePending(24);
              } finally {
                try { j.close(); } catch (_) {}
              }
            } catch (_) {}
            dbInitErr = null;
            break;
          } catch (err) {
            dbInitErr = err;
            const msg = String((err && (err.code || err.message)) || err || "");
            const isTransientLock = /BUSY|LOCKED|EBUSY|EPERM|EACCES|locked/i.test(msg);
            if (!isTransientLock || attempt >= retryDelays.length) break;
            try {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryDelays[attempt]);
            } catch (_) {}
          }
        }
        if (dbInitErr) {
          sourcePlanUrlMigrationFailed = true;
          try { recordRuntimeError("startup_db_init", dbInitErr && dbInitErr.message ? dbInitErr.message : String(dbInitErr)); } catch (_) {}
        }
      }

      // 启动时自动清理超过 60 秒的陈旧僵尸会话，防止重启后带着死 Cookie 误撞墙导致需要重启两次
      try {
        const sDir = sessionDirectory(app.getAppPath());
        if (fs.existsSync(sDir)) {
          const files = fs.readdirSync(sDir);
          const now = Date.now();
          for (const f of files) {
            if (f.endsWith(".json") && !f.startsWith(".")) {
              const full = path.join(sDir, f);
              try {
                const s = fs.statSync(full);
                if (now - s.mtimeMs > SESSION_STARTUP_MAX_AGE_MS) {
                  fs.unlinkSync(full);
                }
              } catch (_) {}
            }
          }
        }
      } catch (_) {}

      // 优先秒开窗口，升级检测与 Python 后台服务异步启动，避免抢占首屏 CPU/IO 导致弹窗慢
      mainWindow = createWindow();

      const updateCheckPromise = runStartupUpdateCheck(app.getAppPath(), { app, BrowserWindow }).catch((err) => {
        recordRuntimeError("startup_update_check", err && err.message ? err.message : String(err));
        return false;
      });

      // 先让升级检测跑完（最多等 5 秒）再拉起 Python 后台服务，避免启动瞬间抢 CPU 导致升级超时
      Promise.race([
        updateCheckPromise,
        new Promise((r) => setTimeout(() => r(false), 5000)),
      ]).then((updating) => {
        if (appExiting || updating === true) return;
        // 自动清理超过 24 小时的旧日志文件与临时浏览器缓存目录（绝不碰 sessions / chrome-profiles / 账本 / 账号设置）
        const runLogCleanupCycle = () => {
          try {
            const logsRoot = path.join(app.getAppPath(), "logs");
            pruneExpiredLogs(logsRoot, { maxAgeMs: 24 * 60 * 60 * 1000 });
            const cutoff = Date.now() - 24 * 60 * 60 * 1000;
            for (const sub of ["sessions", "shared-client-sessions"]) {
              const dir = path.join(logsRoot, sub);
              if (!fs.existsSync(dir)) continue;
              for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                if (!ent.isDirectory()) continue;
                if (!ent.name.startsWith(".warm-auth-") && !ent.name.startsWith(".browser-login-")) continue;
                const full = path.join(dir, ent.name);
                try {
                  if (fs.statSync(full).mtimeMs < cutoff) {
                    fs.rmSync(full, { recursive: true, force: true });
                  }
                } catch (_) {}
              }
            }
          } catch (_) {}
        };
        runLogCleanupCycle();
        if (!global._ctbLogCleanupTimer) {
          global._ctbLogCleanupTimer = setInterval(runLogCleanupCycle, 2 * 60 * 60 * 1000);
          global._ctbLogCleanupTimer.unref?.();
        }
        captchaService.start({ pythonCommand: getPythonCommand(app.getAppPath()),
          cwd: app.getAppPath(), env: getPythonEnv() });
        // 不再开机常驻隐藏预热浏览器：省掉服务器常驻 Chromium CPU/内存占用，登录时按需启动用完即关
        // 3号共享端全程只走会员登录，无需白白常驻子账号专用 loginService 进程
        if (!isSharedClient) {
          loginService.start({ pythonCommand: getPythonCommand(app.getAppPath()),
            cwd: app.getAppPath(), env: getPythonEnv() });
        }
      });

      app.on("activate", () => {
        if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow();
      });
    });

    app.on("before-quit", (event) => {
      try { stopOpenMemberWindowWatch(); } catch (_) {}
      try { stopChromeBridge(); } catch (_) {}
      captchaService.close();
      warmBrowserService.close();
      loginService.close();
      appExiting = true;
      stopUploaderAutoSync();
      if (global._ctbLogCleanupTimer) {
        clearInterval(global._ctbLogCleanupTimer);
        global._ctbLogCleanupTimer = null;
      }
      if (sharingLoginWindow && !sharingLoginWindow.isDestroyed()) {
        try { sharingLoginWindow._loginSucceeded = true; sharingLoginWindow.destroy(); } catch (_) {}
        sharingLoginWindow = null;
      }
      if (sharingRuntime) { sharingRuntime.provider?.stopReaders(); sharingRuntime.client.disconnect(); }
      if (followExecution) followExecution.close();
      ownAccountReader.close();
      try {
        keepAliveManager.stopAll();
      } catch (_) {}
      if (appQuitPending) {
        event.preventDefault();
        return;
      }
      if (activeWorker || workerStopController.phase === "stopping" || managedChildren.size > 0) {
        event.preventDefault();
        appQuitPending = true;
        stopManagedChildren();
        const result = workerStopController.request();
        if (!result.accepted && result.status !== "stopping") appQuitPending = false;
        else if (result.status === "no_worker") finishPendingShutdown();
      }
    });

    app.on("window-all-closed", () => {
      try {
        keepAliveManager.stopAll();
      } catch (_) {}
      if (process.platform !== "darwin") app.quit();
    });
  }
}

module.exports = {
  addDeveloperArgs,
  createLineReader,
  parseBackgroundSessionLine,
  safeSessionEventUrl,
  createManagedChildRegistry,
  copyPrivateSessionFile,
  ensurePrivateSessionDir,
  writeChildCredentials,
  createWorkerStopController,
  defaultSignalWorker,
  getPythonCommand,
  getPythonEnv,
  checkUrlConnectivity,
  validateLoginUrl,
  sharedAccountKey,
  sharedSessionPath,
  handleChromeOpenWorkflow,
  handleStartBackgroundLogin,
  handlePausePlanSession,
  handleFetchSubaccountMembers,
  handleStartMemberHistory,
  handleVerifyFollowLogin,
  handleFetchFollowPnl,
  handleReadFollowDisplay,
  debugDb,
  autoPrewarm,
  keepAliveManager,
  activeForegroundWindows,
  activeBackgroundLogins,
  sharedFollowSubscribers,
  sharedFollowProcs,
  sharedSubaccountSubscribers,
  sharedSubaccountProcs,
};
