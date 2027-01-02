"use strict";

// An isolated, owned Electron process: no main-client config, IPC or ledger.
const { app, BrowserWindow, session } = require("electron");
app.disableHardwareAcceleration();
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const prefix = "--ctb988-auth-bootstrap=";
const argument = process.argv.find(value => value.startsWith(prefix));
let request, directory, origin;
const ALLOWED_HOSTS = new Set(["ctbwp.com", "www.ctbwp.com", "ctb988.com", "www.ctb988.com", "ctb288.net", "www.ctb288.net", "127.0.0.1", "localhost"]);
const samePrefix = (a, b) => process.platform === "win32" ? a.toLowerCase().startsWith(b.toLowerCase()) : a.startsWith(b);
try {
  const bootstrap = path.resolve(argument.slice(prefix.length));
  const privateRoot = path.join(root, "logs", "sessions") + path.sep;
  if (!samePrefix(bootstrap, privateRoot) || fs.statSync(bootstrap).size > 4096) throw Error();
  request = JSON.parse(fs.readFileSync(bootstrap, "utf8"));
  directory = path.dirname(bootstrap);
  origin = new URL(request.origin);
  if (origin.origin !== request.origin || origin.username || origin.password
      || !["https:", "http:"].includes(origin.protocol)
      || !ALLOWED_HOSTS.has(origin.hostname)
      || origin.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(origin.hostname)
      || !Number.isInteger(request.port) || request.port < 1024 || request.port > 65535
      || !Number.isInteger(request.parentPid) || request.parentPid < 1
      || !/^[a-f0-9]{48}$/.test(request.nonce)
      || (!request.warm && !samePrefix(path.resolve(request.lease), root + path.sep))) throw Error();
} catch { process.exit(1); }
const isWarm = request.warm === true;

app.setPath("userData", path.join(directory, "profile"));
app.setAppLogsPath(path.join(directory, "engine-logs"));
app.commandLine.appendSwitch("remote-debugging-address", "127.0.0.1");
app.commandLine.appendSwitch("remote-debugging-port", String(request.port));
const forbidden = new Set(["/brequest", "/erequest", "/forecast"]);
const windows = new Set();
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  for (const window of windows) if (!window.isDestroyed()) window.destroy();
  app.quit();
  setTimeout(() => app.exit(0), 1000).unref();
}
function allowed(url) {
  if (url === "about:blank") return true;
  try {
    const target = new URL(url);
    const hostOk = isWarm ? ALLOWED_HOSTS.has(target.hostname) : target.origin === origin.origin;
    const protoOk = target.protocol === "https:" || (target.protocol === "http:" && ["127.0.0.1", "localhost"].includes(target.hostname));
    return hostOk && protoOk && !target.username && !target.password && !forbidden.has(target.pathname.toLowerCase());
  }
  catch { return false; }
}
const preferences = { nodeIntegration: false, contextIsolation: true, sandbox: true };
function register(window) {
  windows.add(window);
  window.on("closed", () => windows.delete(window));
  window.webContents.on("will-navigate", (event, url) => { if (!allowed(url)) event.preventDefault(); });
  window.webContents.on("will-redirect", (event, url) => { if (!allowed(url)) event.preventDefault(); });
  window.webContents.setWindowOpenHandler(({ url }) => allowed(url)
    ? { action: "allow", overrideBrowserWindowOptions: { show: false, skipTaskbar: true, webPreferences: preferences } }
    : { action: "deny" });
  window.webContents.on("did-create-window", register);
}
app.on("window-all-closed", () => app.quit());
app.on("login", (event, _contents, _request, _authInfo, callback) => { event.preventDefault(); callback(); });
app.whenReady().then(async () => {
  const rawUa = session.defaultSession.getUserAgent() || "";
  const chromeMatch = rawUa.match(/Chrome\/(\d+)/i);
  const chromeMajor = chromeMatch ? chromeMatch[1] : (String(process.versions?.chrome || "").split(".")[0] || "134");
  session.defaultSession.setUserAgent(`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor}.0.0.0 Safari/537.36`);
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.on("will-download", event => event.preventDefault());
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    let cancel = false;
    try {
      const target = new URL(details.url);
      const pathLow = target.pathname.toLowerCase();
      const hostOk = isWarm ? ALLOWED_HOSTS.has(target.hostname) : target.origin === origin.origin;
      cancel = forbidden.has(pathLow) || !!target.username || !!target.password
        || (!["GET", "HEAD"].includes(details.method) && !hostOk);
    } catch {}
    callback({ cancel });
  });
  const window = new BrowserWindow({ show: false, skipTaskbar: true, webPreferences: preferences });
  register(window);
  await window.loadURL("about:blank");
  fs.writeFileSync(path.join(directory, "ready.json"), JSON.stringify({ port: request.port, pid: process.pid, nonce: request.nonce, hidden: !window.isVisible() }), { mode: 0o600 });
  const deadline = isWarm ? Infinity : (Date.now() + 85000);
  const watchdog = setInterval(() => {
    let alive = false;
    try { process.kill(request.parentPid, 0); alive = true; } catch {}
    if (!alive || Date.now() > deadline || (!isWarm && !fs.existsSync(request.lease)) || fs.existsSync(path.join(directory, "stop"))) stop();
  }, 2000);
  watchdog.unref();
}).catch(stop);
