const form = document.getElementById("flow-form");
const username = document.getElementById("username");
const password = document.getElementById("password");
const pin = document.getElementById("pin");
const developerMode = document.getElementById("developer-mode");
const run = document.getElementById("run");
const stop = document.getElementById("stop");
const openSubaccount = document.getElementById("open-subaccount");
const status = document.getElementById("status");
const output = document.getElementById("output");
const stats = document.getElementById("stats");
const rightTitle = document.getElementById("right-title");
const outputView = document.getElementById("output-view");
const subaccountView = document.getElementById("subaccount-view");
const subaccountFrame = document.getElementById("subaccount-frame");
const subaccountState = document.getElementById("subaccount-state");
const showOutput = document.getElementById("show-output");
const toggleUiEditor = document.getElementById("toggle-ui-editor");
const uiEditorPanel = document.getElementById("ui-editor-panel");
const uiEditorSelection = document.getElementById("ui-editor-selection");
const addUiButton = document.getElementById("add-ui-button");
const clearUiSelection = document.getElementById("clear-ui-selection");
const uiButtonForm = document.getElementById("ui-button-form");
const customButtonLabel = document.getElementById("custom-button-label");
const customButtonAction = document.getElementById("custom-button-action");
const customButtonValue = document.getElementById("custom-button-value");
const customButtonValueLabel = document.getElementById("custom-button-value-label");
const customButtonPlacement = document.getElementById("custom-button-placement");
const uiButtonFormError = document.getElementById("ui-button-form-error");
const saveUiButton = document.getElementById("save-ui-button");
const cancelUiButton = document.getElementById("cancel-ui-button");

// Keep the window controls usable even if a later business initializer fails.
const windowControls = window.ctb988 && window.ctb988.windowControls;
if (windowControls) {
  document.getElementById("window-minimize").addEventListener("click", () => windowControls.minimize());
  document.getElementById("window-maximize").addEventListener("click", () => windowControls.toggleMaximize());
  document.getElementById("window-close").addEventListener("click", () => windowControls.close());
} else {
  document.querySelectorAll(".window-button").forEach((button) => { button.hidden = true; });
}

const SUBACCOUNT_URL = "https://example.com";

function escapeHtml(value) {
  return String(value == null ? "" : value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}
const UI_BUTTONS_STORAGE_KEY = "ctb988.ui-buttons.v1";
let uiEditMode = false;
let selectedUiElement = null;
let hoveredUiElement = null;

// The remote-page view is intentionally available only in the local Web debug UI.
if (window.ctb988 && location.protocol === "file:") openSubaccount.hidden = true;

const errorMessages = {
  CaptchaRecognitionError: "验证码识别失败，请重试",
  PinOcrError: "PIN 页面处理失败，请重试",
  TermsOcrError: "条款页面处理失败，请查看开发者日志",
  AnnouncementOcrError: "公告页面处理失败，请查看开发者日志",
  PopupOcrError: "公告弹窗处理失败，请查看开发者日志",
  FullLoginFlowError: "登录页面跳转异常，请重试",
  FastLoginAuthError: "快速登录失败：帐号认证未通过",
  FastLoginCaptchaError: "快速登录失败：验证码未通过",
  FastLoginPinError: "快速登录失败：PIN 未通过",
  FastLoginSiteError: "快速登录失败：网站未确认登录",
  FastLoginShieldError: "快速登录失败：网站线路暂时拦截",
  FastLoginSessionError: "快速登录失败：未取得有效会话",
  FastLoginPageError: "快速登录后未能进入采集页面",
  ProcessError: "本机采集进程异常退出，请查看开发者日志",
  WorkerStopError: "本机采集进程未能停止，窗口保持打开，请稍后重试",
  ProtocolError: "本机采集进程返回了无效结果",
};

const stages = {
  stopping: "正在停止，请稍候…",
  stopped: "已停止",
  starting: "正在登录…",
  fast_login_ready: "已登录，正在打开采集页面…",
  pin_required: "已进入 PIN 页面…",
  pin_submitted: "PIN 已提交，等待条款页面…",
  terms_ready: "条款页面已就绪…",
  announcement_ready: "公告页面已就绪…",
  player_ready: "采集页面已就绪…",
  popup_closed: "公告弹窗已处理，正在采集…",
  popup_not_present: "无公告弹窗，正在采集…",
  collecting_visible_data: "正在识别页面内容…",
  cleaning_visible_data: "正在整理采集结果…",
};

function setRunning(value) {
  run.disabled = value;
  stop.disabled = !value;
  username.disabled = value;
  password.disabled = value;
  pin.disabled = value;
}

function showOutputView() {
  outputView.hidden = false;
  subaccountView.hidden = true;
  rightTitle.textContent = "页面可见数据";
}

function showSubaccountView() {
  outputView.hidden = true;
  subaccountView.hidden = false;
  rightTitle.textContent = "子帐号页面";
  if (!subaccountFrame.dataset.opened) {
    subaccountFrame.dataset.opened = "true";
    subaccountFrame.src = SUBACCOUNT_URL;
  }
  subaccountState.textContent = "正在打开子帐号页面…如果右侧空白，请点击“在新标签页打开”。";
  status.textContent = "子帐号页面已打开";
}

function readCustomButtons() {
  try {
    const value = JSON.parse(window.localStorage.getItem(UI_BUTTONS_STORAGE_KEY) || "[]");
    return Array.isArray(value) ? value : [];
  } catch (_) {
    return [];
  }
}

function writeCustomButtons(buttons) {
  try {
    window.localStorage.setItem(UI_BUTTONS_STORAGE_KEY, JSON.stringify(buttons));
    return true;
  } catch (_) {
    return false;
  }
}

function getDomPath(element) {
  const parts = [];
  let current = element;
  while (current && current !== document.body) {
    let index = 1;
    let sibling = current;
    while ((sibling = sibling.previousElementSibling)) {
      if (sibling.tagName === current.tagName) index += 1;
    }
    parts.unshift(`${current.tagName.toLowerCase()}:nth-of-type(${index})`);
    current = current.parentElement;
  }
  return `body > ${parts.join(" > ")}`;
}

function findUiElement(record) {
  if (record.anchorId) {
    const byId = [...document.querySelectorAll("[data-ui-id]")].find((element) => element.dataset.uiId === record.anchorId);
    if (byId) return byId;
  }
  if (record.anchorPath) {
    try { return document.querySelector(record.anchorPath); } catch (_) { return null; }
  }
  return null;
}

function getUiElementName(element) {
  const text = element.getAttribute("aria-label") || element.textContent || element.id || element.tagName;
  return text.replace(/\s+/g, " ").trim().slice(0, 40) || element.tagName;
}

function setUiSelection(element) {
  if (selectedUiElement) selectedUiElement.classList.remove("ui-selected");
  selectedUiElement = element;
  selectedUiElement.classList.add("ui-selected");
  const identity = element.dataset.uiId || getDomPath(element);
  const rect = element.getBoundingClientRect();
  uiEditorSelection.textContent = `已选中：${getUiElementName(element)}（${element.tagName.toLowerCase()}，位置 ${Math.round(rect.left)},${Math.round(rect.top)}，${Math.round(rect.width)}×${Math.round(rect.height)}）`;
  uiEditorSelection.dataset.identity = identity;
  addUiButton.disabled = false;
  clearUiSelection.disabled = false;
}

function clearUiSelectionState() {
  if (selectedUiElement) selectedUiElement.classList.remove("ui-selected");
  if (hoveredUiElement) hoveredUiElement.classList.remove("ui-hover-target");
  selectedUiElement = null;
  hoveredUiElement = null;
  uiEditorSelection.textContent = "尚未选中控件";
  delete uiEditorSelection.dataset.identity;
  addUiButton.disabled = true;
  clearUiSelection.disabled = true;
}

function updateCustomButtonValueField() {
  const showValue = customButtonAction.value !== "none";
  customButtonValue.hidden = !showValue;
  customButtonValueLabel.hidden = !showValue;
  customButtonValue.placeholder = customButtonAction.value === "url" ? "例如：https://example.com" : "输入提示内容";
}

function showUiButtonForm() {
  uiButtonForm.hidden = false;
  uiButtonFormError.hidden = true;
  customButtonLabel.value = "";
  customButtonAction.value = "message";
  customButtonValue.value = "";
  customButtonPlacement.value = "after";
  updateCustomButtonValueField();
  customButtonLabel.focus();
}

function hideUiButtonForm() {
  uiButtonForm.hidden = true;
  uiButtonFormError.hidden = true;
}

function reportUiButtonFormError(message) {
  uiButtonFormError.textContent = message;
  uiButtonFormError.hidden = false;
}

function executeCustomButton(record) {
  if (record.action === "url") {
    try {
      const target = new URL(record.value);
      if (!/^https?:$/.test(target.protocol)) throw new Error("unsupported_protocol");
      window.open(target.href, "_blank", "noopener,noreferrer");
      status.textContent = `已打开：${record.label}`;
      return;
    } catch (_) {
      status.textContent = "按钮网址无效，只允许 http 或 https 地址";
      return;
    }
  }
  if (record.action === "message") {
    status.textContent = record.value || `已点击：${record.label}`;
    return;
  }
  status.textContent = `已点击：${record.label}（尚未设置操作）`;
}

function createCustomButton(record) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary custom-ui-button";
  button.dataset.uiId = `custom-${record.id}`;
  button.dataset.uiEditable = "true";
  button.dataset.uiGenerated = "true";
  button.textContent = record.label;
  button.addEventListener("click", () => executeCustomButton(record));
  return button;
}

function insertCustomButton(record) {
  const anchor = findUiElement(record);
  if (!anchor) return false;
  const button = createCustomButton(record);
  if (record.placement === "before") anchor.before(button);
  else if (record.placement === "append") (anchor.parentElement || anchor).append(button);
  else anchor.after(button);
  return true;
}

function saveCustomButton() {
  if (!selectedUiElement) {
    reportUiButtonFormError("请先选中一个控件");
    return;
  }
  const label = customButtonLabel.value.trim();
  const action = customButtonAction.value;
  const value = customButtonValue.value.trim();
  if (!label) {
    reportUiButtonFormError("请填写按钮名称");
    return;
  }
  if (action === "url") {
    try {
      const target = new URL(value);
      if (!/^https?:$/.test(target.protocol)) throw new Error("unsupported_protocol");
    } catch (_) {
      reportUiButtonFormError("请输入有效的 http 或 https 地址");
      return;
    }
  }
  const record = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    label,
    action,
    value,
    placement: customButtonPlacement.value,
    anchorId: selectedUiElement.dataset.uiId,
    anchorPath: getDomPath(selectedUiElement),
  };
  const buttons = readCustomButtons();
  buttons.push(record);
  if (!writeCustomButtons(buttons) || !insertCustomButton(record)) {
    reportUiButtonFormError("按钮保存失败，请检查浏览器本地存储");
    return;
  }
  hideUiButtonForm();
  status.textContent = `已添加按钮：${label}`;
}

function isVisibleLocalElement(element) {
  if (!(element instanceof Element) || element === document.body || element.closest("[data-ui-editor]") || element.closest("iframe")) return false;
  if (element.hidden || element.getAttribute("aria-hidden") === "true") return false;
  const style = window.getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden") return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function isSelectableLocalElement(element) {
  return isVisibleLocalElement(element) && element.matches(
    "button, a, input, select, textarea, label, h1, h2, h3, h4, p, main, section.panel, div.result-view, div.browser-toolbar, .status, .note, .intro"
  );
}

function getSelectableElement(event) {
  const path = event.composedPath ? event.composedPath() : [event.target];
  const interactive = path.find((item) => (
    item instanceof Element
    && isVisibleLocalElement(item)
    && item.matches("button, a, input, select, textarea")
  ));
  if (interactive) return interactive;
  for (const item of path) {
    if (isSelectableLocalElement(item)) return item;
  }
  return null;
}

function handleUiPointerOver(event) {
  if (!uiEditMode || event.target.closest("[data-ui-editor]")) return;
  const element = getSelectableElement(event);
  if (hoveredUiElement && hoveredUiElement !== element) hoveredUiElement.classList.remove("ui-hover-target");
  hoveredUiElement = element;
  if (hoveredUiElement && hoveredUiElement !== selectedUiElement) hoveredUiElement.classList.add("ui-hover-target");
}

function handleUiClick(event) {
  if (!uiEditMode || event.target.closest("[data-ui-editor]")) return;
  const element = getSelectableElement(event);
  if (!element) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  setUiSelection(element);
}

function setUiEditorMode(enabled) {
  uiEditMode = enabled;
  document.body.classList.toggle("ui-editing", enabled);
  uiEditorPanel.hidden = !enabled;
  toggleUiEditor.textContent = enabled ? "退出界面编辑" : "进入界面编辑";
  if (!enabled) {
    hideUiButtonForm();
    clearUiSelectionState();
    status.textContent = "界面编辑已关闭。";
  } else {
    status.textContent = "界面编辑已开启：点击本地控件进行选择。";
  }
  const feedback = document.getElementById("advanced-tools-status");
  if (feedback) feedback.textContent = status.textContent;
  const summary = document.getElementById("advanced-tools-toggle");
  if (summary) summary.textContent = enabled ? "高级工具 · 编辑中" : "高级工具";
}

function initAdvancedTools() {
  const tools = document.getElementById("advanced-tools");
  if (!tools || typeof tools.addEventListener !== "function") return;
  tools.addEventListener("toggle", () => {
    if (!tools.open && uiEditMode) setUiEditorMode(false);
  });
  document.addEventListener("pointerdown", (event) => {
    if (tools.open && !uiEditMode && !tools.contains(event.target)) tools.open = false;
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !tools.open) return;
    tools.open = false;
    if (uiEditMode) setUiEditorMode(false);
    document.getElementById("advanced-tools-toggle")?.focus();
  });
}

function loadCustomButtons() {
  for (const record of readCustomButtons()) insertCustomButton(record);
}

loadCustomButtons();
document.addEventListener("pointerover", handleUiPointerOver, true);
document.addEventListener("click", handleUiClick, true);
toggleUiEditor.addEventListener("click", () => setUiEditorMode(!uiEditMode));
addUiButton.addEventListener("click", showUiButtonForm);
clearUiSelection.addEventListener("click", clearUiSelectionState);
customButtonAction.addEventListener("change", updateCustomButtonValueField);
saveUiButton.addEventListener("click", saveCustomButton);
cancelUiButton.addEventListener("click", hideUiButtonForm);
initAdvancedTools();

window.ctb988.loadCredentials().then((values) => {
  username.value = values.CTB988_USERNAME || "";
  password.value = values.CTB988_PASSWORD || "";
  pin.value = values.CTB988_PIN || "";
}).catch(() => {
  status.textContent = "无法读取本地配置";
});

function handleFlowEvent(event) {
  if (event.type === "connection_lost") {
    status.textContent = "无法连接本机后台，正在重连…";
    setRunning(true);
    stop.disabled = true;
    return;
  }
  if (event.type === "snapshot") {
    if (event.result) handleFlowEvent(event.result);
    if (event.event && event.event.type !== "result") handleFlowEvent(event.event);
    if (!event.event) status.textContent = "就绪";
    developerMode.checked = event.developer_mode;
    setRunning(event.running);
    if (event.stopping) stop.disabled = true;
    return;
  }
  if (event.type === "status") {
    status.textContent = stages[event.stage] || event.stage;
    return;
  }
  if (event.type === "result") {
    output.value = event.markdown || "";
    const data = event.stats || {};
    stats.textContent = `Frame ${data.frames || 0} · OCR ${data.ocr_lines || 0} · 截图 ${data.scroll_captures || 0}`;
    status.textContent = subaccountView.hidden
      ? "完成：结果已显示在右侧只读区域"
      : "完成：结果已保存，可切换查看采集结果";
    setRunning(false);
    return;
  }
  if (event.type === "error") {
    const errorType = event.errorType || "UnknownError";
    status.textContent = `流程失败：${errorMessages[errorType] || errorType}`;
    if (errorType === "WorkerStopError") {
      setRunning(true);
      stop.disabled = false;
      return;
    }
    setRunning(false);
    return;
  }
  if (event.type === "closed" && run.disabled) {
    setRunning(false);
  }
}
window.ctb988.onFlowEvent(handleFlowEvent);

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const pinValue = pin.value.trim();
  if (!username.value.trim() || !password.value || !/^\d+$/.test(pinValue) || new Set(pinValue).size !== 1) {
    status.textContent = "请填写用户名、密码，并输入重复数字 PIN";
    return;
  }
  output.value = "";
  stats.textContent = "";
  setRunning(true);
  status.textContent = "正在保存配置并启动…";
  try {
    await window.ctb988.runFlow({
      username: username.value,
      password: password.value,
      pin: pin.value,
      developer_mode: developerMode.checked,
    });
  } catch (error) {
    status.textContent = "无法启动流程";
    setRunning(false);
  }
});

stop.addEventListener("click", async () => {
  try {
    const response = await window.ctb988.stopFlow();
    if (response.error) {
      status.textContent = `停止失败：${errorMessages[response.error] || "请稍后重试"}`;
      setRunning(true);
      stop.disabled = false;
      return;
    }
    status.textContent = response.stopping ? "正在停止，请稍候…" : "已停止";
    setRunning(Boolean(response.stopping));
    stop.disabled = true;
  } catch (_) {
    status.textContent = "停止请求未确认，请检查后台连接后重试";
  }
});

openSubaccount.addEventListener("click", showSubaccountView);
showOutput.addEventListener("click", showOutputView);
subaccountFrame.addEventListener("load", () => {
  subaccountState.textContent = "子帐号页面已加载；如果内容空白，请点击“在新标签页打开”。";
});

// Stage A follow-bet pages are intentionally local-only. They never call the
// existing login/collection bridge; the legacy flow remains under 登录采集.
function setActiveMainTab(tabId) {
  document.querySelectorAll(".main-tab").forEach((tab) => {
    const active = tab.id === tabId;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
    const panel = document.getElementById(tab.getAttribute("aria-controls"));
    if (panel) panel.hidden = !active;
  });
}

document.querySelectorAll(".main-tab").forEach((tab) => {
  tab.addEventListener("click", () => setActiveMainTab(tab.id));
});

function syncSimulationMessages() {
  const simulationMode = document.getElementById("mode-sim-radio")?.checked === true;
  document.querySelectorAll("#demo-log [data-simulation-message]").forEach((entry) => {
    entry.hidden = !simulationMode;
  });
}

// 滚动记录只保留 3 类：投注信息、登录在线信息、投注失败信息；其余一律只写日志文件备查。
function shouldShowConsoleMessage(message, statusClass) {
  const text = String(message || "");
  if (/暂停扫描|暫停掃描|暂停跟投|暫停跟投|跟投中|目标扫描中|目標掃描中/.test(text)) return true;
  // 排除界面操作、自动转场、过场清理、扫描读取提示、过程废话及后台例行自动重接成功等杂项
  if (/正在打开|窗口已打开|已置顶|保存方案|已切换|运行记录已清空|自动转场|过场|清理|恢复扫描|已暂停|界面编辑|读取交易记录|未结算注单已消失|正在连接帐号|正在根据扫描注单实时跟投|正在核对登录/.test(text)) {
    return false;
  }
  if (/自动重接|自動重接|自动连接成功|自動連接成功/.test(text) && !/失败|失敗|失效|过期|過期|被踢|中断|中斷/.test(text)) {
    return false;
  }
  const isBetFail = /投注失败|投注失敗|下注失败|下注失敗|跟投失败|跟投失敗|发单失败|發單失敗|吃单失败|吃單失敗|未发单|未發單|跳过跟投|跳過跟投|超出限额|超限|余额不足|餘額不足|封盘|封盤|赛事已开始|賽事已開始|赛事已结束|賽事已結束|被网站拒绝|被網站拒絕|拒绝投注|拒絕投注|投注被拒/.test(text);
  if (isBetFail) return true;
  const isBetSuccess = /已提交|提交成功|投:|下单|下單|投注成功|下注成功|落单|落單|已跟投|自动重新投注|重新投注|重投|已成交|成交|吃单|吃單|等待吃单|发包|發包|单号|單號/.test(text);
  if (isBetSuccess && !/读取|讀取|扫描|掃描|同步/.test(text)) return true;
  const isLoginOnline = /登录成功|登入成功|登录失败|登入失敗|连接失败|連接失敗|已上线|已上線|在线|在線|已离线|已離線|掉线|掉線|会话已失效|會話已失效|会话已过期|會話已過期|被踢|退出登录|退出登入|重新登录|重新登入/.test(text);
  return isLoginOnline;
}

function demoMessage(message, statusClass = "status-red", simulationOnly = false, tickerMessage = message) {
  if (simulationOnly && document.getElementById("mode-sim-radio")?.checked !== true) return;
  // 无论显示与否，都写进当天日志文件，方便日后核对。
  try { window.ctb988?.appendUiLog?.({ message, status: statusClass }); } catch (_) {}
  const target = document.getElementById("demo-status");
  if (target) {
    target.className = `demo-status ${statusClass}`;
    const dot = document.createElement("span");
    dot.className = "status-dot";
    const label = document.createElement("span");
    label.textContent = message;
    target.replaceChildren(dot, label);
  }
  const log = document.getElementById("demo-log");
  if (log && (typeof shouldShowConsoleMessage !== "function" || shouldShowConsoleMessage(message, statusClass))) {
    const followTail = (log.scrollHeight || 0) - (log.clientHeight || 0) - (log.scrollTop || 0) <= 24;
    const anchor = followTail ? null : Array.from(log.children).find((item) =>
      !item.hidden && item.getBoundingClientRect().bottom > log.getBoundingClientRect().top);
    const anchorTop = anchor?.getBoundingClientRect().top;
    const now = new Date();
    const timeStr = [now.getHours(), now.getMinutes(), now.getSeconds()]
      .map((v) => String(v).padStart(2, "0"))
      .join(":");
    const previous = log.lastElementChild;
    if (previous?.dataset?.logMessage === String(message)
        && previous.dataset.logStatus === statusClass
        && (previous.dataset.simulationMessage === "true") === simulationOnly) {
      const count = Number(previous.dataset.repeatCount || 1) + 1;
      previous.dataset.repeatCount = String(count);
      const isAutoReconnectOk = (String(message).startsWith("[自动重接]") && String(message).includes("成功"))
        || /暂停跟投|暂停扫描|跟投中|目标扫描中|下注成功/.test(String(message));
      if (isAutoReconnectOk) {
        previous.querySelector(".console-time").textContent = `[${timeStr}]`;
        const repeat = previous.querySelector(".console-repeat");
        if (repeat) repeat.remove();
      } else {
        previous.querySelector(".console-time").textContent = `[${previous.dataset.firstTime} → ${timeStr}]`;
        let repeat = previous.querySelector(".console-repeat");
        if (!repeat) {
          repeat = document.createElement("span");
          repeat.className = "console-repeat";
          previous.append(repeat);
        }
        repeat.textContent = `（共${count}次）`;
      }
    } else {
      const entry = document.createElement("div");
      if (entry.dataset) {
        entry.dataset.logMessage = String(message);
        entry.dataset.logStatus = statusClass;
        entry.dataset.firstTime = timeStr;
      }
      if (simulationOnly) entry.dataset.simulationMessage = "true";
      const time = document.createElement("span");
      time.className = "console-time";
      time.textContent = `[${timeStr}]`;
      const detail = document.createElement("span");
      detail.textContent = ` ${tickerMessage}`;
      entry.append(time, detail);
      log.append(entry);
    }
    while (log.children.length > 200) log.firstElementChild.remove();
    if (followTail) log.scrollTop = log.scrollHeight;
    else if (anchor?.isConnected) log.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
  }
}

document.getElementById("demo-clear-log").addEventListener("click", () => {
  document.getElementById("demo-log").replaceChildren();
  demoMessage("运行记录已清空。", "status-green");
});
// 方案跟投监控引擎配置与状态存储
const activePlanMonitors = {};
const activePlanConnecting = {};
const activePlanActivators = {};
const planFollowRunTokens = {};
const planScanStartAttempts = new Map();
const memberHistoryViewerPlans = new Set();

// Initialize before the first plan/account render calls getPlanCredentials().
let followAccountsPool = {};

const planConfigs = {
  "方案一": {
    planName: "方案一",
    followAccount: "follow001",
    followPwd: "",
    followPin: "",
    followUrl: "https://www.ctb288.net",
    subKey: "subA",
    subAccount: "pipi007",
    memberCode: "会员01",
    memberName: "张三",
    multiplier: 1.0,
  },
  "方案二": {
    planName: "方案二",
    followAccount: "follow001",
    followPwd: "",
    followPin: "",
    followUrl: "https://www.ctb288.net",
    subKey: "subA",
    subAccount: "pipi007",
    memberCode: "会员02",
    memberName: "李四",
    multiplier: 1.0,
  },
  "方案三": {
    planName: "方案三",
    followAccount: "follow002",
    followPwd: "",
    followPin: "",
    followUrl: "https://www.ctb288.net",
    subKey: "subB",
    subAccount: "subuser02",
    memberCode: "会员06",
    memberName: "赵六",
    multiplier: 2.0,
  },
};

function getOrderSplits(amount, maxPerBet = 50000) {
  const cap = Number(maxPerBet) > 0 ? Number(maxPerBet) : 50000;
  const amt = Math.trunc(Number(amount) || 0);
  if (!Number.isFinite(amt) || amt < 10) return [];
  if (amt <= cap) return [amt];
  const splits = [];
  let rem = amt;
  while (rem > 0) {
    const chunk = Math.min(rem, cap);
    splits.push(chunk);
    rem -= chunk;
  }
  return splits;
}

function calculatePlanFollowOrder(targetAmount, multiplier = 1.0, fixedAmount = null) {
  let raw = (fixedAmount !== null && fixedAmount !== undefined && fixedAmount > 0)
    ? Number(fixedAmount)
    : Number(targetAmount) * Number(multiplier);
  if (!Number.isFinite(raw) || raw <= 0) return { total: 0, splits: [] };
  const rounded = FollowRules.roundProductToTen(
    fixedAmount !== null && fixedAmount !== undefined && fixedAmount > 0 ? Number(fixedAmount) : Math.abs(Number(targetAmount)),
    fixedAmount !== null && fixedAmount !== undefined && fixedAmount > 0 ? 1 : Math.abs(Number(multiplier)));
  if (rounded < 10) return { total: 0, splits: [] };
  const splits = [];
  let rem = rounded;
  while (rem > 0) {
    const part = Math.min(rem, 50000);
    splits.push(part);
    rem -= part;
  }
  return { total: rounded, splits };
}

function evaluateFollowRule(planCfg, targetOrder) {
  if (!planCfg || !targetOrder) return null;

  // 1. 赛事范围与 scope 判定 (主要赛事香港/海外，次要赛事新加坡)
  let panelType = "major";
  const race = String(targetOrder.race || "");
  const scopes = planCfg.scopes || { hk: true, hkOverseas: false, minorSg: true };

  if (race.includes("新加坡")) {
    panelType = "minor";
    if (!scopes.minorSg) return null; // 未勾选次要赛事：静默跳过 (问题2选B)
  } else if (race.includes("海外")) {
    panelType = "major";
    if (!scopes.hkOverseas) return null; // 未勾选海外赛事：静默跳过 (问题2选B)
  } else {
    panelType = "major";
    if (scopes.hk !== undefined && !scopes.hk) return null; // 未勾选主要香港赛事：静默跳过 (问题2选B)
  }

  // 2. 玩法类型判定 (WP / 正Q / 副Q / WP走地)
  let group = "wp";
  const play = String(targetOrder.play || "");
  if (play.includes("走地")) {
    group = "wp-inrunning";
  } else if (play.includes("连赢(Q)") || play.includes("正Q") || play === "Q") {
    group = "zq";
  } else if (play.includes("连赢位置(PQ)") || play.includes("副Q") || play === "PQ") {
    group = "fq";
  } else if (play.includes("独赢") || play.includes("位置") || play.includes("WP") || play === "W" || play === "P") {
    group = "wp";
  } else {
    return null;
  }

  // 3. 定位卡片
  if (targetOrder.side !== "bet" && targetOrder.side !== "eat") return null;
  const sourceSide = targetOrder.side;
  const key = `${group}_${sourceSide}`;
  const cardRule = planCfg.rules && planCfg.rules[panelType] ? planCfg.rules[panelType][key] : null;

  // Q/PQ 已确认每组合固定金额，但本演示记录没有组合明细和网站面板验收，不能据此生成提交单。
  if ((group === "zq" || group === "fq") || !cardRule || cardRule.enabled !== true) return null;
  if ((cardRule.zhaiW && cardRule.zhaiP) || (cardRule.zhaiW && cardRule.ignoreW) || (cardRule.zhaiP && cardRule.ignoreP)) return null;
  const side = cardRule.reverse ? (sourceSide === "bet" ? "eat" : "bet") : sourceSide;

  // 4. 仅对已知的 W/P 组成应用斋和忽略规则。WP 缺少两边金额时，过滤后不能猜金额。
  const isWP = play.includes("WP") || play.includes("独赢/位置");
  const isW = !isWP && (play === "W" || play === "独赢" || play.includes("独赢(W)"));
  const isP = !isWP && (play === "P" || play === "位置" || play.includes("位置(P)"));
  if (!isWP && !isW && !isP) return null;
  let allowW = isWP || isW;
  let allowP = isWP || isP;
  if (cardRule.zhaiW || cardRule.ignoreP) allowP = false;
  if (cardRule.zhaiP || cardRule.ignoreW) allowW = false;
  if (!allowW && !allowP) return null;
  const sourceParts = targetOrder.amounts;
  const hasParts = sourceParts && Number.isFinite(sourceParts.w) && sourceParts.w >= 0
    && Number.isFinite(sourceParts.p) && sourceParts.p >= 0;
  if (isWP && !hasParts && (!allowW || !allowP)) return null;
  const sourceAmount = hasParts
    ? (allowW ? sourceParts.w : 0) + (allowP ? sourceParts.p : 0)
    : Number(targetOrder.targetAmt || 0);
  const partCount = (allowW ? 1 : 0) + (allowP ? 1 : 0);

  // 5. 计算跟投金额基准值 (问题1选A)
  let amt = 0;
  // 固定金额按同一组合只投一次；真实提交前仍须按跟单账号和组合检查已确认回执。
  const isFixedAmount = Boolean(cardRule && cardRule.fixedAmount !== null && cardRule.fixedAmount !== undefined && Number(cardRule.fixedAmount) > 0);
  if (isFixedAmount) {
    amt = Number(cardRule.fixedAmount) * partCount;
  } else {
    // 否则按下注倍数计算：支持订单特定倍率multOverride（如2倍跟投），未设则按卡片倍数/全局倍数
    const mult = targetOrder.multOverride !== undefined
      ? Number(targetOrder.multOverride)
      : ((cardRule && cardRule.multiplier !== undefined && !isNaN(cardRule.multiplier))
        ? Number(cardRule.multiplier)
        : (planCfg.multiplier !== undefined ? Number(planCfg.multiplier) : 1.0));
    amt = FollowRules.roundProductToTen(sourceAmount, mult);
  }

  // 最高金额只约束倍率模式，并扣除同一组合已经确认跟投的金额。
  if (!isFixedAmount && cardRule && cardRule.maxAmount !== undefined && Number(cardRule.maxAmount) > 0) {
    const maxCap = Number(cardRule.maxAmount);
    const followed = targetOrder.alreadyFollowedAmount === undefined ? 0 : Number(targetOrder.alreadyFollowedAmount);
    if (!Number.isFinite(followed) || followed < 0) return null;
    amt = Math.min(amt, Math.floor(Math.max(0, maxCap - followed) / 10) * 10);
  }

  if (!Number.isFinite(amt) || amt <= 0) {
    return null;
  }

  // 6. 10元向下取整与50000单注拆单
  const order = calculatePlanFollowOrder(amt, 1.0, null);
  if (!order || order.total <= 0) return null;

  return {
    total: order.total,
    splits: order.splits,
    cardRule,
    panelType,
    group,
    side,
    sourceAmounts: hasParts ? { w: allowW ? sourceParts.w : 0, p: allowP ? sourceParts.p : 0 } : null,
    isFixedAmount,
  };
}

// 目标注单增量跟投去重表（单次事件驱动：买完打剔；老细在操作窗口手动平仓/食返后，软件绝对不补仓！）
// 键名格式: date::followAccount::targetMember::race::horse::play
const planFollowedTargetTicketsMap = new Map();

function getFollowTicketsTrackingKey(followAccount, targetMember, race, horse, play, date) {
  const orderDate = (date && String(date).trim()) || new Date().toISOString().slice(0, 10);
  const memberKey = String(targetMember || "").trim();
  const cleanHorse = String(horse || "").replace(/号马|号/g, "").trim();
  const cleanPlay = String(play || "").toUpperCase().trim();
  return `${orderDate}::${String(followAccount || "").trim()}::${memberKey}::${String(race || "").trim()}::${cleanHorse}::${cleanPlay}`;
}

/**
 * 核心防重与平仓防补仓检查：
 * 规则：
 * 1. 若为固定注码：已投过一次即完全跳过（不重复补投）；
 * 2. 若为倍数跟投：比对目标会员当前票数与已跟投票数。
 *    - 若当前票数 <= 已跟投票数（目标未加注）：判定为「已跟过/无新增量」，绝对不发起跟投！即便老细在跟单窗口手动平仓实投变0，也绝不补仓！
 *    - 若当前票数 > 已跟投票数（目标加注了）：仅针对「增加的差额票数（deltaTickets）」计算应投并跟单！
 */
function shouldSkipFollowDueToManualOverrideOrDedup({
  followAccount,
  targetMember,
  race,
  horse,
  play,
  tickets,
  isFixedAmount = false,
  date,
}) {
  const key = getFollowTicketsTrackingKey(followAccount, targetMember, race, horse, play, date);
  const curTickets = Math.abs(Math.trunc(Number(tickets || 0)));

  // 1. 固定注码：只要下过一次，绝不重复补投
  if (isFixedAmount) {
    if (globalAccountFixedFollowedKeySet.has(key)) {
      return { shouldSkip: true, reason: "fixed_order_already_placed", deltaTickets: 0 };
    }
  }

  // 2. 目标增量跟投检查：检查该目标会员当前马匹注单是否已跟投过
  if (planFollowedTargetTicketsMap.has(key)) {
    const record = planFollowedTargetTicketsMap.get(key);
    const maxFollowed = record ? Number(record.maxProcessedTickets || 0) : 0;
    if (curTickets <= maxFollowed) {
      // 目标会员没有加注！老细即便在跟单窗口手动平仓/食返，软件也坚决不补仓！
      return {
        shouldSkip: true,
        reason: "target_tickets_already_followed_no_increment",
        maxProcessedTickets: maxFollowed,
        currentTickets: curTickets,
        deltaTickets: 0,
      };
    }
    // 目标会员加注了（票数绝对值增加）：仅跟追加的增量部分
    return {
      shouldSkip: false,
      isIncrement: true,
      deltaTickets: curTickets - maxFollowed,
      previousTickets: maxFollowed,
      currentTickets: curTickets,
    };
  }

  // 3. 全新注单：首次触发跟投
  return {
    shouldSkip: false,
    isNewOrder: true,
    deltaTickets: curTickets,
    currentTickets: curTickets,
  };
}

/**
 * 记录已跟投的目标票数与金额（买完打剔）
 */
function recordPlanFollowedTickets({
  followAccount,
  targetMember,
  race,
  horse,
  play,
  tickets,
  followAmount,
  isFixedAmount = false,
  date,
}) {
  const key = getFollowTicketsTrackingKey(followAccount, targetMember, race, horse, play, date);
  const curTickets = Math.abs(Math.trunc(Number(tickets || 0)));

  const prev = planFollowedTargetTicketsMap.get(key);
  const prevMax = prev ? Number(prev.maxProcessedTickets || 0) : 0;
  const newMax = Math.max(prevMax, curTickets);

  planFollowedTargetTicketsMap.set(key, {
    maxProcessedTickets: newMax,
    lastFollowAmount: followAmount,
    updatedAt: Date.now(),
  });

  if (isFixedAmount) {
    globalAccountFixedFollowedKeySet.add(key);
  }
}

/**
 * 手动平仓接口：老细在跟单操作窗口直接手动作出平仓操作（例如吃回 1号马 -500）
 * 清零该注单的实投额，同时保留已跟投记录，确保后续轮询绝对不补仓！
 */
function manualClosePosition({ planName, horse, play, race, venue }) {
  const pName = planName || (typeof currentActivePlanName !== "undefined" ? currentActivePlanName : "方案一");
  if (typeof livePlanUnsettledData !== "undefined" && !livePlanUnsettledData[pName]) {
    livePlanUnsettledData[pName] = { wp: [], qpq: [] };
  }
  const pData = (typeof livePlanUnsettledData !== "undefined" && livePlanUnsettledData) ? livePlanUnsettledData[pName] : null;
  if (!pData) return { success: false, reason: "plan_data_not_found" };

  const horseNum = String(horse || "").replace(/号马|号/g, "").trim();
  const playType = String(play || "").toUpperCase();
  const isQPQ = playType.includes("Q") || playType.includes("QP") || playType.includes("PQ");
  let list = isQPQ ? pData.qpq : pData.wp;

  if (!Array.isArray(list)) {
    list = [];
    if (isQPQ) pData.qpq = list;
    else pData.wp = list;
  }

  let found = list.find((item) =>
    String(item.horse) === String(horseNum) &&
    (!race || String(item.race) === String(race)) &&
    (!play || String(item.play).toUpperCase() === playType)
  );

  // 如果在指定方案中没找到，尝试在当前活跃方案或者所有方案中查找匹配项
  if (!found && typeof livePlanUnsettledData !== "undefined") {
    for (const [key, d] of Object.entries(livePlanUnsettledData)) {
      if (!d) continue;
      const targetList = isQPQ ? d.qpq : d.wp;
      if (!Array.isArray(targetList)) continue;
      const match = targetList.find((item) =>
        String(item.horse) === String(horseNum) &&
        (!race || String(item.race) === String(race)) &&
        (!play || String(item.play).toUpperCase() === playType)
      );
      if (match) {
        found = match;
        break;
      }
    }
  }

  if (found) {
    found.actualBet = 0;
    found.pending = 0;
    if (typeof demoMessage === "function") {
      demoMessage(`[${pName}] 老细在跟单窗口已手动平仓（${horseNum}号 ${playType}），实投已归零，系统已锁定不补仓。`, "status-demo");
    }
    if (typeof renderPlanUnsettledTables === "function") {
      renderPlanUnsettledTables(typeof currentActivePlanName !== "undefined" ? currentActivePlanName : pName);
    }
    return { success: true, item: found };
  }
  return { success: false, reason: "order_not_found" };
}

function clearFollowedTickets() {
  planFollowedTargetTicketsMap.clear();
}

// 固定金额·单马玩法防重集合（按每个目标会员单个会员独立防重：跨目标会员各自生效累加，同一会员同一场同马只跟一注，加注不重复投）
// 升级方案 A（问题1选甲按天自动隔离 + 问题2选A仅固定金额持久化防重）
const globalAccountFixedFollowedKeySet = new Set();
const rejectedFollowRaceKeys = new Set();
const shownSubmissionDiagnosticKeys = new Set();
const globalAccountInFlightNetMap = new Map();

function shortSubmissionId(seed) {
  let hash = 5381;
  const text = String(seed || "");
  for (let i = 0; i < text.length; i += 1) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  return hash.toString(16).toUpperCase().padStart(8, "0").slice(-6);
}
function showSubmissionDiagnostic(event) {
  const labels = { race_started: "赛事已开始，投注失败", race_closed: "赛事已结束，投注失败", insufficient_balance: "网站提示余额不足",
    account_restricted: "网站提示帐号受限制", site_rejected: "网站拒绝这笔请求",
    limit_exceeded: "网站提示超出限额", quota_insufficient: "网站提示额度不足",
    invalid_horse: "网站提示无此马号", invalid_combination: "网站提示无此组合",
    invalid_parameters: "网站提示参数无效", session_expired: "网站提示登录会话失效",
    network_error: "发送后连接发生异常，是否收单不明", timeout: "发送后网络超时，是否收单不明",
    response_incomplete: "网站返回中断，是否收单不明", empty_response: "网站返回为空，是否收单不明",
    response_too_large: "网站返回超出读取范围，是否收单不明",
    http_status_unconfirmed: "网站返回异常状态，是否收单不明",
    receipt_unconfirmed: "网站返回格式未识别，不能据此判断失败",
    receipt_callback_missing: "网站返回没有可核对的提交回执，受理结果待核对",
    receipt_script_incomplete: "网站回执脚本不完整，受理结果待核对",
    receipt_callback_structure: "网站回执脚本结构不符，受理结果待核对",
    receipt_multiple_callbacks: "网站返回多个提交回执，受理结果待核对",
    receipt_channel_mismatch: "网站回执与本次赌／吃通道不符，受理结果待核对",
    receipt_error_unrecognized: "网站返回了未识别的错误提示，受理结果待核对",
    receipt_notice_unrecognized: "网站返回了未识别的通知，受理结果待核对",
    receipt_text_unrecognized: "网站回执文字未识别，受理结果待核对",
    reply_unclassified: "网站返回情况未识别，不能据此判断失败", build_error: "发送请求发生异常",
    submission_storage_unavailable: "发送记录保存异常", diagnostic_storage_unavailable: "发送结果记录保存失败",
    business_receipt_unavailable: "本地业务回执保存失败，这一注保持锁定、不重发，其他注单继续",
    account_reconciled: "已在本账号记录中核对到这一注",
    retry_scheduled: "已确认这一注没投出去，正在让下一轮扫描自动补跟一次（只补一次）" };
  const reason = event.diagnostic?.reason;
  if (!labels[reason] || !event.operationKey || !Array.isArray(event.horses)) return;
  const key = JSON.stringify([event.planName, event.operationKey, reason]);
  if (shownSubmissionDiagnosticKeys.has(key)) return;
  shownSubmissionDiagnosticKeys.add(key);
  const market = FollowRules.isOverseasMarket(event.raceType) ? "香港海外赔率" : event.raceType === "3S" ? "新加坡赔率" : event.raceType === "3H" ? "香港赔率" : "";
  const eventText = [event.raceDate, event.venue, market].filter(Boolean).join(" ");
  // 已按要求隐藏“请求后续提示”刷屏文案，保留后台核对逻辑；
  // 但确认没挂单也没成交需要立刻重投时，显示提示并立刻触发一次本方案跟投重算。
  if (reason === "retry_scheduled") {
    const raceLabel = normalizeRaceKey(event.race) ? `R${normalizeRaceKey(event.race)} ` : "";
    demoMessage(`[${event.planName}] ${raceLabel}${event.play || ""} ${event.horses.join("-")} 核对无挂单且无未结算成交，正在自动重新投注。`, "status-blue");
    // 解除三重锁：1) 清掉内存台账里该笔未成交的占位记录；2) 清掉 planSubmittedOrderKeys 旧去重键；3) 用真实存在的 activePlanMonitors 触发重算
    try {
      if (event.operationKey && typeof globalConfirmedFollowOrdersMap !== "undefined" && globalConfirmedFollowOrdersMap instanceof Map) {
        for (const [k, rec] of [...globalConfirmedFollowOrdersMap.entries()]) {
          if (rec && rec.operationKey === event.operationKey && (!rec.planName || rec.planName === event.planName)) {
            globalConfirmedFollowOrdersMap.delete(k);
          }
        }
      }
      if (typeof planSubmittedOrderKeys !== "undefined" && planSubmittedOrderKeys instanceof Set) {
        const prefix = `${event.planName}_`;
        for (const ok of [...planSubmittedOrderKeys]) {
          if (typeof ok === "string" && ok.startsWith(prefix)) planSubmittedOrderKeys.delete(ok);
        }
      }
      if (typeof planUncertainOrderKeys !== "undefined" && planUncertainOrderKeys instanceof Set) {
        const prefix = `${event.planName}_`;
        for (const uk of [...planUncertainOrderKeys]) {
          if (typeof uk === "string" && uk.startsWith(prefix)) planUncertainOrderKeys.delete(uk);
        }
      }
    } catch (_) {}
    const snap = typeof lastMemberHistorySnapshotByPlan !== "undefined" ? lastMemberHistorySnapshotByPlan[event.planName] : null;
    if (snap && typeof syncTargetMemberUnsettledToTables === "function") {
      setTimeout(() => {
        try {
          if (typeof activePlanMonitors !== "undefined" && activePlanMonitors[event.planName] && lastMemberHistorySnapshotByPlan[event.planName]) {
            syncTargetMemberUnsettledToTables(lastMemberHistorySnapshotByPlan[event.planName], event.planName);
          }
        } catch (_) {}
      }, 150);
    }
  }
}

function getRejectedFollowRaceKey(order) {
  return JSON.stringify([order.planName, order.runToken, new URL(order.url).origin, order.username, order.targetMember,
    confirmedDateKey(order.raceDate), order.raceType, confirmedVenueKey(order.venue), normalizeRaceKey(order.race),
    ...(FollowRules.isInRunningPlay(order.play) ? ["inrunning"] : [])]);
}

function showRejectedFollowRace(order) {
  const labels = { race_started: "赛事已开跑投注失败", race_closed: "赛事已开跑投注失败", insufficient_balance: "余额不足",
    account_restricted: "帐号受限制，请联系上线" };
  if (!labels[order.reason] || typeof planFollowRunTokens === "undefined" || planFollowRunTokens[order.planName] !== order.runToken) return;
  const key = getRejectedFollowRaceKey(order);
  if (rejectedFollowRaceKeys.has(key)) return;
  rejectedFollowRaceKeys.add(key);
  const raceNum = normalizeRaceKey(order.race);
  if (order.reason === "race_started" || order.reason === "race_closed") {
    const horseText = Array.isArray(order.horses) && order.horses.length ? order.horses.join("-") : String(order.horse || "").trim();
    const eatTag = order.reverse ? "(吃)" : "(赌)";
    const comboPrefix = (order.play && horseText && order.amount)
      ? `第${raceNum}场${order.play}${horseText}${eatTag}应投${order.amount}，`
      : `第${raceNum}场`;
    demoMessage(`[${order.planName}] ${comboPrefix}赛事已开跑投注失败`, "status-orange");
    return;
  }
  demoMessage(`[${order.planName}] 网站提示：${labels[order.reason]}，R${raceNum}投注已暂停。`, "status-orange");
}
const globalConfirmedFollowOrdersMap = new Map();

function normalizeHorseKey(horseStr) {
  if (!horseStr) return "";
  const raw = String(horseStr).trim();
  const digits = (raw.match(/\d+/g) || []).map(Number);
  if (digits.length >= 2) {
    return digits.slice(0, 2).sort((a, b) => a - b).join("-");
  }
  if (digits.length === 1) {
    return String(digits[0]);
  }
  return raw.replace(/号马|号/g, "").trim();
}

function normalizePlayKey(playStr) {
  const p = String(playStr || "W").toUpperCase();
  if (p === "PQ") return "QP";
  return p;
}

function normalizeRaceKey(raceStr) {
  return String(raceStr || "1").replace(/\D/g, "") || "1";
}

function normalizeEventScopeKey(event, venue, raceType) {
  const market = FollowRules.marketScope(raceType || event);
  if (market) return market;
  const combined = `${event || ""} ${venue || ""}`;
  if (/新加坡|克兰芝|克蘭芝|香港\s*[（(]新[）)]|\bSG\b/i.test(combined)) {
    return "SG";
  }
  return "HK";
}

function confirmedDateKey(value) {
  if (!value) return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });
  const text = String(value).trim();
  const parts = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  return parts ? `${parts[3]}-${parts[2].padStart(2, "0")}-${parts[1].padStart(2, "0")}` : text;
}

function confirmedVenueKey(value) {
  if (/跑马地|跑馬地|快活谷|Happy Valley|\bHV\b/i.test(value || "")) return "HV";
  if (/沙田|Sha Tin|\bST\b/i.test(value || "")) return "ST";
  if (/克兰芝|克蘭芝|Kranji/i.test(value || "")) return "KR";
  return String(value || "").trim();
}

function getConfirmedFollowOrderLookupKeys(account, planName, race, play, horse, eventOrScope, venue, options = {}) {
  if (!account) return [];
  return [JSON.stringify([confirmedDateKey(options.date), options.origin || "", String(account).trim(),
    String(planName || "").trim(), normalizeEventScopeKey(eventOrScope, venue, options.raceType), confirmedVenueKey(venue),
    normalizeRaceKey(race), normalizePlayKey(play), normalizeHorseKey(horse)])];
}

// Normal stored rows contain only scalar fields. An exact, same-order match
// needs no serialization; unusual values retain the original JSON comparison.
function sameFlatConfirmedRecord(left, right) {
  const keys = Object.keys(left), other = Object.keys(right);
  if (keys.length !== other.length) return false;
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] !== other[i]) return false;
    const a = left[keys[i]], b = right[keys[i]];
    if (a !== b || !(a === null || typeof a === "string" || typeof a === "boolean"
      || typeof a === "number" && Number.isFinite(a))) return false;
  }
  return true;
}

const globalConfirmedFollowOrderTimestamps = new Map();

function recordConfirmedFollowOrder({ account, planName = "", planIdentity = "", race, play, horse, amount, receiptId,
  isEat, event, venue, raceType, date, origin = "", targetMember = "", confirmationKind = "", operationKey = "", submittedAmount, waitingAmount, liveAt = 0 }) {
  const amt = Number(amount);
  const byAmount = confirmationKind === "unsettled_amount";
  const submitted = submittedAmount === undefined ? undefined : Number(submittedAmount);
  const waiting = waitingAmount === undefined ? undefined : Number(waitingAmount);
  if (waiting !== undefined && (isEat !== true || submitted === undefined || !Number.isFinite(waiting)
    || waiting < 0 || waiting > submitted || !/^\d+(?:\.\d{1,2})?$/.test(String(waiting)))) return { recorded: false };
  if (submitted !== undefined && (!Number.isFinite(submitted) || submitted <= 0 || submitted < amt
    || !/^\d+(?:\.\d{1,2})?$/.test(String(submitted)))) return { recorded: false };
  if (!account || (!byAmount && !receiptId) || !Number.isFinite(amt) || amt < 0
      || amt === 0 && (!byAmount || submitted === undefined)) return { recorded: false };
  if (byAmount) {
    if (!planName || !date || !venue || !targetMember || typeof isEat !== "boolean"
        || typeof operationKey !== "string" || !operationKey.trim() || receiptId
        || !/^\d+(?:\.\d{1,2})?$/.test(String(amt))) return { recorded: false };
    try { if (new URL(origin).origin !== origin) return { recorded: false }; }
    catch (_) { return { recorded: false }; }
  } else if (confirmationKind) return { recorded: false };
  const record = { account: String(account).trim(), planName: String(planName).trim(),
    race: normalizeRaceKey(race), play: normalizePlayKey(play), horse: normalizeHorseKey(horse),
    amount: amt, isEat: Boolean(isEat), directionKnown: typeof isEat === "boolean",
    scope: normalizeEventScopeKey(event, venue, raceType), venue: confirmedVenueKey(venue),
    date: confirmedDateKey(date), origin, targetMember, receiptId: byAmount ? "" : String(receiptId) };
  const identity = planIdentity || (typeof planConfigs !== "undefined" && planConfigs[planName]?.planId) || "";
  if (identity) record.planIdentity = identity;
  if (byAmount) { record.confirmationKind = confirmationKind; record.operationKey = operationKey; }
  if (submitted !== undefined) record.submittedAmount = submitted;
  if (waiting !== undefined) record.waitingAmount = Math.min(waiting, Math.max(0, submitted - amt));
  const key = byAmount ? JSON.stringify([origin, record.account, "unsettled_amount", record.planName, operationKey])
    : JSON.stringify([origin, record.account, record.receiptId]);
  const prior = globalConfirmedFollowOrdersMap.get(key);
  if (prior) {
    if (prior.waitingAmount === 0 && record.waitingAmount !== undefined) record.waitingAmount = 0;
    if (sameFlatConfirmedRecord(prior, record) || JSON.stringify(prior) === JSON.stringify(record)) return { recorded: false, reason: "duplicate" };
    if (!byAmount) return { recorded: false, reason: "receipt_conflict" };
    const updated = { ...prior, amount: amt };
    if (submitted !== undefined) updated.submittedAmount = submitted;
    if (record.waitingAmount !== undefined) updated.waitingAmount = record.waitingAmount;
    if (JSON.stringify(updated) !== JSON.stringify(record)
      || prior.submittedAmount !== undefined && submitted !== prior.submittedAmount) return { recorded: false, reason: "matched_identity_conflict" };
    if (amt < prior.amount) return { recorded: false, reason: "matched_amount_regression" };
  }
  globalConfirmedFollowOrdersMap.set(key, record);
  if (Number.isFinite(liveAt) && liveAt > 0) {
    globalConfirmedFollowOrderTimestamps.set(key, liveAt);
  }
  return { recorded: true };
}

function queryConfirmedFollowAmount(account, planName, race, play, horse, eventOrScope, venue, options = {}) {
  if (!account) return null; // Never borrow another account through a plan/CORE fallback.
  const scope = normalizeEventScopeKey(eventOrScope, venue, options.raceType), wanted = normalizePlayKey(play);
  const base = FollowRules.basePlay(wanted);
  const components = base === "WP" ? ["W", "P"].map(leg => FollowRules.phasePlay(wanted, leg)) : [wanted];
  const compatibleWp = ["W", "P", "WP"].includes(base) ? FollowRules.phasePlay(wanted, "WP") : null;
  const totals = Object.fromEntries(components.map((component) => [component, { bet: 0, eat: 0 }]));
  const waitingTotals = Object.fromEntries(components.map((component) => [component, 0]));
  let count = 0;
  let latestRecordedAt = 0;
  const identity = (typeof planConfigs !== "undefined" && planConfigs[planName]?.planId) || "";
  const cleanAccount = String(account).trim(), date = confirmedDateKey(options.date);
  const cleanRace = normalizeRaceKey(race), cleanHorse = normalizeHorseKey(horse);
  const cleanVenue = venue ? confirmedVenueKey(venue) : "";
  const sinceAt = Number(options.sinceAt || 0);
  for (const [recKey, record] of globalConfirmedFollowOrdersMap.entries()) {
    if (sinceAt > 0 && (globalConfirmedFollowOrderTimestamps.get(recKey) || 0) <= sinceAt) continue;
    if (record.account !== cleanAccount || (planName && (identity ? record.planIdentity !== identity : record.planName !== planName))
      || record.date !== date || record.scope !== scope
      || record.race !== cleanRace || record.horse !== cleanHorse
      || (venue && record.venue !== cleanVenue)
      || (options.origin !== undefined && record.origin !== options.origin)
      || (options.targetMember && record.targetMember !== options.targetMember)
      || (planName && !record.directionKnown)) continue;
    let matched = false;
    for (const component of components) {
      if (record.play === component || (compatibleWp !== null && record.play === compatibleWp)) {
        const amount = options.useSubmitted === true && record.submittedAmount !== undefined ? record.submittedAmount : record.amount;
        totals[component][record.isEat ? "eat" : "bet"] += amount; matched = true;
        if (record.isEat && record.waitingAmount !== undefined) {
          waitingTotals[component] += Math.min(record.waitingAmount, Math.max(0, record.submittedAmount - record.amount));
        }
      }
    }
    if (matched) {
      count++;
      const ts = globalConfirmedFollowOrderTimestamps.get(recKey) || 0;
      if (ts > latestRecordedAt) latestRecordedAt = ts;
    }
  }
  if (!count) return null;
  for (const total of Object.values(totals)) {
    total.bet = Math.round(total.bet * 100) / 100;
    total.eat = Math.round(total.eat * 100) / 100;
  }
  const nets = components.map((component) => Math.round((totals[component].bet - totals[component].eat) * 100) / 100);
  const signedAmount = nets.length === 1 ? nets[0] : nets.every((value) => value >= 0) ? Math.min(...nets)
    : nets.every((value) => value <= 0) ? Math.max(...nets) : 0;
  return { amount: Math.abs(signedAmount), signedAmount, isEat: signedAmount < 0, count, components: totals,
    pendingEat: Math.round(Math.min(...Object.values(waitingTotals)) * 100) / 100, latestRecordedAt };
}

function getFollowDeduplicationKey(followAccount, targetMember, race, horse, play, date) {
  const orderDate = (date && String(date).trim()) || new Date().toISOString().slice(0, 10);
  const memberKey = String(targetMember || "").trim();
  return `${orderDate}::${String(followAccount || "").trim()}::${memberKey}::${String(race || "").trim()}::${String(horse || "").trim()}::${String(play || "").trim()}`;
}

function shouldSkipDuplicateFixedOrder(followAccount, targetOrder, isFixedAmount, date) {
  if (!isFixedAmount) return false;
  if (!followAccount || !targetOrder) return false;
  const orderDate = date || (targetOrder && targetOrder.date);
  const targetMember = targetOrder.targetMember || targetOrder.member || targetOrder.memberCode || targetOrder.planName || "";
  const key = getFollowDeduplicationKey(followAccount, targetMember, targetOrder.race, targetOrder.horse, targetOrder.play, orderDate);
  return globalAccountFixedFollowedKeySet.has(key);
}

async function recordFixedFollowOrder(followAccount, targetOrder, isFixedAmount, receipt, date) {
  if (!isFixedAmount || !followAccount || !targetOrder) return { recorded: false, reason: "invalid_order" };
  if (!receipt || receipt.status !== "accepted" || !String(receipt.id || "").trim()) {
    return { recorded: false, reason: "confirmed_receipt_required" };
  }
  const orderDate = (date && String(date).trim()) || (targetOrder.date && String(targetOrder.date).trim()) || new Date().toISOString().slice(0, 10);
  const targetMember = targetOrder.targetMember || targetOrder.member || targetOrder.memberCode || targetOrder.planName || "";
  const key = getFollowDeduplicationKey(followAccount, targetMember, targetOrder.race, targetOrder.horse, targetOrder.play, orderDate);
  if (typeof window === "undefined" || !window.ctb988 || typeof window.ctb988.recordFollowOrder !== "function") {
    return { recorded: false, reason: "storage_unavailable" };
  }
  try {
    const result = await window.ctb988.recordFollowOrder({
        date: orderDate,
        followAccount,
        targetMember,
        race: targetOrder.race,
        horse: targetOrder.horse,
        play: targetOrder.play,
        amount: targetOrder.amount || targetOrder.targetAmt || 0,
        receiptId: String(receipt.id).trim(),
        receiptStatus: receipt.status,
    });
    if (!result || result.recorded !== true) return { recorded: false, reason: "storage_failed" };
    globalAccountFixedFollowedKeySet.add(key);

    recordConfirmedFollowOrder({
      account: followAccount,
      race: targetOrder.race,
      play: targetOrder.play,
      horse: targetOrder.horse,
      amount: targetOrder.amount || targetOrder.targetAmt || 0,
      receiptId: String(receipt.id).trim(),
    });

    return { recorded: true };
  } catch (_) {
    return { recorded: false, reason: "storage_failed" };
  }
}

async function initFollowDeduplicationFromDb(date, { render = true } = {}) {
  if (typeof window === "undefined" || !window.ctb988 || typeof window.ctb988.loadTodayFollowOrders !== "function") {
    return null;
  }
  try {
    const todayDate = date || confirmedDateKey();
    const orders = await window.ctb988.loadTodayFollowOrders({ date: todayDate });
    if (Array.isArray(orders)) {
      orders.forEach((o) => {
        if (o && o.follow_account && o.race && o.horse && o.play) {
          const targetMember = o.target_member || o.targetMember || "";
          const key = getFollowDeduplicationKey(o.follow_account, targetMember, o.race, o.horse, o.play, o.date);
          globalAccountFixedFollowedKeySet.add(key);

          // 核心修复：同步载入全局已成交实投映射表
          recordConfirmedFollowOrder({
            account: o.follow_account,
            planName: o.plan_id || "",
            planIdentity: o.plan_identity || "",
            targetMember: o.target_member || "",
            date: o.date,
            origin: o.origin || "",
            race: o.race,
            play: o.play,
            horse: o.horse,
            amount: ((o.direction === "bet" || (o.direction === "eat" && typeof FollowRules !== "undefined" && typeof FollowRules.isInRunningPlay === "function" && FollowRules.isInRunningPlay(o.play)))
              && o.submission_status === "submitted" && Number(o.submitted_amount) > 0 && !(Number(o.amount) > 0))
              ? Number(o.submitted_amount)
              : o.amount,
            submittedAmount: o.submission_status === "submitted" ? o.submitted_amount : undefined,
            waitingAmount: o.waiting_status === "confirmed" ? o.waiting_amount : undefined,
            receiptId: o.receipt_id,
            confirmationKind: o.confirmation_kind || "",
            operationKey: o.operation_key || "",
            isEat: o.direction === "eat" ? true : o.direction === "bet" ? false : undefined,
            event: o.event_scope || o.event || "HK",
            venue: o.venue,
          });
        }
      });
      // A fill refresh must update plan rows as well as the shared ledger.
      // Rendering alone otherwise leaves plan-view actual amounts at zero.
      if (typeof livePlanUnsettledData !== "undefined") {
        Object.entries(livePlanUnsettledData).forEach(([planName, data]) => {
          const creds = typeof getPlanCredentials === "function" ? getPlanCredentials(planName) : null;
          if (!creds?.followAccount) return;
          let origin;
          try { origin = new URL(creds.followUrl || "https://www.ctb288.net").origin; } catch (_) { return; }
          [...(data.wp || []), ...(data.qpq || [])].forEach((item) => {
            if (confirmedDateKey(item.raceDate || item.date) !== todayDate) return;
            const actual = queryConfirmedFollowAmount(creds.followAccount, planName, item.race, item.play, item.horse,
              item.event, item.venue, { origin, date: todayDate, raceType:item.raceType, targetMember: creds.memberCode });
            if (!actual) return;
            item.actualBet = actual.signedAmount;
            item.pending = actual.pendingEat;
          });
        });
      }
      if (render && typeof renderPlanUnsettledTables === "function") {
        renderPlanUnsettledTables(typeof currentActivePlanName !== "undefined" ? currentActivePlanName : undefined);
      }
      return orders;
    }
  } catch (_) {}
  return null;
}
const followLedgerDateLoads = new Map();
const followLedgerRefreshes = new Map();
function refreshFollowLedgerSoon(date) {
  const key = confirmedDateKey(date);
  const active = followLedgerRefreshes.get(key);
  if (active) { active.dirty = true; return; }
  const request = { dirty: false };
  followLedgerRefreshes.set(key, request);
  setTimeout(async () => {
    if (followLedgerRefreshes.get(key) !== request) return;
    request.dirty = false;
    try { await initFollowDeduplicationFromDb(key); }
    finally {
      if (followLedgerRefreshes.get(key) === request) {
        followLedgerRefreshes.delete(key);
        if (request.dirty) refreshFollowLedgerSoon(key);
      }
    }
  }, 20);
}
async function restorePlanEventLedgers(planName, { render = true } = {}) {
  const data = livePlanUnsettledData[planName];
  if (!data) throw new Error("ledger_unavailable");
  const items = [...(data.wp || []), ...(data.qpq || [])];
  const dates = [...new Set(items.map((item) => item.raceDate || item.date ? confirmedDateKey(item.raceDate || item.date) : ""))];
  // Keep a restored amount visible during later scans and local checks.
  items.forEach(item => {
    item._ledgerReady = followLedgerDateLoads.get(confirmedDateKey(item.raceDate || item.date))?.ledgerReady === true;
  });
  if (dates.some((date) => !/^\d{4}-\d{2}-\d{2}$/.test(date))) throw new Error("ledger_unavailable");
  const recovering = dates.some(date => !followLedgerDateLoads.has(date));
  await Promise.all(dates.map((date) => {
    if (!followLedgerDateLoads.has(date)) {
      const load = initFollowDeduplicationFromDb(date, { render: false }).then((rows) => {
        if (!Array.isArray(rows)) throw new Error("ledger_unavailable");
        load.ledgerReady = true;
      }).catch((error) => { followLedgerDateLoads.delete(date); throw error; });
      followLedgerDateLoads.set(date, load);
    }
    return followLedgerDateLoads.get(date);
  }));
  const creds = typeof getPlanCredentials === "function" ? getPlanCredentials(planName) : planConfigs[planName];
  const origin = new URL(creds?.followUrl || "https://www.ctb288.net").origin;
  items.forEach((item) => {
    const confirmed = queryConfirmedFollowAmount(creds?.followAccount, planName, item.race, item.play, item.horse,
      item.event, item.venue, { origin, date: item.raceDate || item.date, raceType:item.raceType, targetMember: creds?.memberCode });
    item.actualBet = confirmed ? confirmed.signedAmount : 0;
    item.pending = confirmed ? confirmed.pendingEat : 0;
    item._ledgerReady = true;
  });
  // A first recovery must replace the visible waiting state once rows are ready.
  if ((render || recovering) && typeof renderPlanUnsettledTables === "function") renderPlanUnsettledTables(planName);
}
// 演示界面不得读入历史模拟注单作为真实已提交订单。

function clearFollowDeduplication() {
  globalAccountFixedFollowedKeySet.clear();
  globalConfirmedFollowOrdersMap.clear();
  followLedgerDateLoads.clear();
  followLedgerRefreshes.clear();
}

function collectPlanCardRules() {
  const rules = { major: {}, minor: {} };
  const chkHk = document.getElementById("chk-scope-hk");
  const chkOverseas = document.getElementById("chk-scope-hk-overseas");
  const chkMinorSg = document.getElementById("chk-scope-minor-sg");
  let existingPlanRules = null;
  try {
    if (typeof currentEditingPlan === "string" && currentEditingPlan && typeof planConfigs === "object" && planConfigs[currentEditingPlan]?.rules) {
      existingPlanRules = planConfigs[currentEditingPlan].rules;
    }
  } catch (_) {}
  for (const panelType of ["major", "minor"]) {
    const panel = document.getElementById(`settings-${panelType}`);
    if (!panel) continue;
    const scopeEnabled = panelType === "major"
      ? ((!chkHk && !chkOverseas) || Boolean(chkHk?.checked || chkOverseas?.checked))
      : (!chkMinorSg || Boolean(chkMinorSg.checked));
    const boxes = panel.querySelectorAll(".major-event-box");
    boxes.forEach((box) => {
      const group = box.dataset.eventGroup;
      const side = box.dataset.eventSide;
      if (!group || !side) return;
      const key = `${group}_${side}`;
      const headerCheck = box.querySelector(".major-box-header input[type='checkbox']");
      const discountInp = box.querySelector("input[data-field='discount']") || box.querySelector(".major-input-row input.apple-input");
      const multInp = box.querySelector("input[data-field='multiplier']");
      const fixedInp = box.querySelector("input[data-field='fixed-amount']");
      const maxInp = box.querySelector("input.max-amt");
      const limitRow = [...box.querySelectorAll(".major-input-row")].find((row) => (row.querySelector(".row-label")?.textContent || "").includes("极限"));
      const limitInputs = limitRow ? [...limitRow.querySelectorAll("input")] : [];
      const ignoreWInp = box.querySelector("input[data-ignore='w']");
      const ignorePInp = box.querySelector("input[data-ignore='p']");
      const reverse = box.querySelector("input[data-field='reverse']") || box.querySelector(".major-checkbox-row input[type='checkbox']");
      const zhaiW = box.querySelector("input[data-zhai='w']");
      const zhaiP = box.querySelector("input[data-zhai='p']");
      const prevCardRule = existingPlanRules?.[panelType]?.[key];

      const multVal = multInp && multInp.value.trim() !== "" ? parseFloat(multInp.value) : 0;
      const fixedVal = fixedInp && fixedInp.value.trim() !== "" ? parseFloat(fixedInp.value) : null;
      const maxVal = maxInp && maxInp.value.trim() !== "" ? parseFloat(maxInp.value) : 0;
      const fixedAmount = (fixedVal !== null && !isNaN(fixedVal) && fixedVal > 0) ? fixedVal : null;

      rules[panelType][key] = {
        enabled: scopeEnabled && (headerCheck ? headerCheck.checked : true),
        discount: discountInp ? discountInp.value.trim() : "",
        limits: limitInputs.map((input) => input.value.trim()),
        multiplier: fixedAmount !== null ? null : (!isNaN(multVal) ? multVal : 0),
        fixedAmount,
        maxAmount: (!isNaN(maxVal) && maxVal > 0) ? maxVal : 0,
        ignoreW: ignoreWInp ? Boolean(ignoreWInp.checked) : Boolean(prevCardRule?.ignoreW),
        ignoreP: ignorePInp ? Boolean(ignorePInp.checked) : Boolean(prevCardRule?.ignoreP),
        reverse: Boolean(reverse && reverse.checked),
        zhaiW: Boolean(zhaiW && zhaiW.checked),
        zhaiP: Boolean(zhaiP && zhaiP.checked),
      };
      const selected = rules[panelType][key];
      if (!scopeEnabled) {
        const remembered = headerCheck?.dataset?.enabledWhenScopeOn;
        selected.enabledWhenScopeOn = remembered !== undefined ? remembered === "true" : (headerCheck ? headerCheck.checked : true);
      }
      if (selected.zhaiW && selected.zhaiP) {
        selected.zhaiW = false;
        selected.zhaiP = false;
      }
    });
  }
  return rules;
}

function restorePlanCardRules(planCfg) {
  const scopes = planCfg ? planCfg.scopes : null;
  const rules = planCfg ? planCfg.rules : null;

  // 1. 回显赛事范围勾选框
  const chkHk = document.getElementById("chk-scope-hk");
  const chkOverseas = document.getElementById("chk-scope-hk-overseas");
  const chkMinorSg = document.getElementById("chk-scope-minor-sg");
  if (chkHk) chkHk.checked = scopes ? Boolean(scopes.hk) : true;
  if (chkOverseas) chkOverseas.checked = scopes ? Boolean(scopes.hkOverseas) : true;
  if (chkMinorSg) chkMinorSg.checked = scopes ? Boolean(scopes.minorSg) : true;

  // 2. 回显或重置卡片参数
  for (const panelType of ["major", "minor"]) {
    const panel = document.getElementById(`settings-${panelType}`);
    if (!panel) continue;
    const scopeEnabled = panelType === "major"
      ? ((!chkHk && !chkOverseas) || Boolean(chkHk?.checked || chkOverseas?.checked))
      : (!chkMinorSg || Boolean(chkMinorSg.checked));
    const boxes = panel.querySelectorAll(".major-event-box");
    boxes.forEach((box) => {
      const group = box.dataset.eventGroup;
      const side = box.dataset.eventSide;
      if (!group || !side) return;
      const key = `${group}_${side}`;
      const saved = rules && rules[panelType] ? rules[panelType][key] : null;

      const headerCheck = box.querySelector(".major-box-header input[type='checkbox']");
      const discountInp = box.querySelector("input[data-field='discount']") || box.querySelector(".major-input-row input.apple-input");
      const multInp = box.querySelector("input[data-field='multiplier']");
      const fixedInp = box.querySelector("input[data-field='fixed-amount']");
      const maxInp = box.querySelector("input.max-amt");
      const limitRow = [...box.querySelectorAll(".major-input-row")].find((row) => (row.querySelector(".row-label")?.textContent || "").includes("极限"));
      const limitInputs = limitRow ? [...limitRow.querySelectorAll("input")] : [];
      const ignoreW = box.querySelector("input[data-ignore='w']");
      const ignoreP = box.querySelector("input[data-ignore='p']");
      const reverse = box.querySelector("input[data-field='reverse']") || box.querySelector(".major-checkbox-row input[type='checkbox']");
      const zhaiW = box.querySelector("input[data-zhai='w']");
      const zhaiP = box.querySelector("input[data-zhai='p']");

      if (saved) {
        if (headerCheck) headerCheck.checked = Boolean(saved.enabled);
        if (discountInp && saved.discount !== undefined) discountInp.value = saved.discount;
        limitInputs.forEach((input, index) => {
          input.value = Array.isArray(saved.limits) && saved.limits[index] !== undefined ? String(saved.limits[index]) : input.defaultValue;
        });
        if (multInp) multInp.value = Number(saved.fixedAmount) > 0 ? "" : (saved.multiplier !== undefined && saved.multiplier !== null ? String(saved.multiplier) : "0");
        if (fixedInp) fixedInp.value = saved.fixedAmount ? String(saved.fixedAmount) : "";
        if (maxInp) maxInp.value = saved.maxAmount !== undefined ? String(saved.maxAmount) : "0";
        if (ignoreW) ignoreW.checked = Boolean(saved.ignoreW);
        if (ignoreP) ignoreP.checked = Boolean(saved.ignoreP);
        if (reverse) reverse.checked = Boolean(saved.reverse);
        if (zhaiW) zhaiW.checked = Boolean(saved.zhaiW) && !Boolean(saved.zhaiP) && !Boolean(saved.ignoreW);
        if (zhaiP) zhaiP.checked = Boolean(saved.zhaiP) && !Boolean(saved.zhaiW) && !Boolean(saved.ignoreP);
      } else {
        if (headerCheck) headerCheck.checked = true;
        if (discountInp) discountInp.value = discountInp.defaultValue;
        limitInputs.forEach((input) => { input.value = input.defaultValue; });
        if (multInp) multInp.value = "0";
        if (fixedInp) fixedInp.value = "";
        if (maxInp) maxInp.value = "0";
        if (ignoreW) ignoreW.checked = false;
        if (ignoreP) ignoreP.checked = false;
        if (reverse) reverse.checked = false;
        if (zhaiW) zhaiW.checked = false;
        if (zhaiP) zhaiP.checked = false;
      }
      if (headerCheck) {
        if (headerCheck.dataset) {
          delete headerCheck.dataset.enabledWhenScopeOn;
          if (!scopeEnabled) {
            const remembered = typeof saved?.enabledWhenScopeOn === "boolean" ? saved.enabledWhenScopeOn : headerCheck.checked;
            headerCheck.dataset.enabledWhenScopeOn = String(remembered);
          }
        }
        if (!scopeEnabled) headerCheck.checked = false;
      }
    });
  }
}

const SUBACCOUNT_STORAGE_KEY = "ctb988_subaccount_configs";
let subaccountUrlMigrationBlocked = false;

const subaccountData = {};

function loginSite(value) {
  try {
    const url = new URL(String(value || '').trim().replace(/^http:/i, 'https:'));
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.origin : '';
  } catch (_) { return ''; }
}

function normalizeSiteOrigin(value) {
  const site = loginSite(value);
  if (!site) return '';
  try {
    const u = new URL(site);
    const host = u.hostname.replace(/^www\./i, '');
    return `${u.protocol}//${host}${u.port ? `:${u.port}` : ''}`;
  } catch (_) { return site; }
}

function sourceAccountIdentity(account) {
  return JSON.stringify([String(account?.name || '').trim(), loginSite(account?.url) || String(account?.url || '').trim()]);
}

function findSubaccountKey(username, url, preferredKey) {
  const site = loginSite(url);
  if (url && !site) return null;
  const matches = Object.keys(subaccountData || {}).filter(key => key !== '__new__'
    && subaccountData[key]?.name === username && (!site || loginSite(subaccountData[key].url) === site));
  if (preferredKey && matches.includes(preferredKey)) return preferredKey;
  return matches.length === 1 ? matches[0] : null;
}

function deduplicateSubaccountData() {
  if (typeof subaccountData === "undefined" || !subaccountData) return;
  const seen = new Map();
  for (const key of Object.keys(subaccountData)) {
    if (key === "__new__") {
      delete subaccountData[key];
      continue;
    }
    const acc = subaccountData[key];
    if (!acc) {
      delete subaccountData[key];
      continue;
    }
    const name = acc.name ? acc.name.trim() : "";
    const hasData = acc.isOnline || acc.hasLoggedIn || (Array.isArray(acc.members) && acc.members.length > 0) || (acc.pwd && acc.pwd.length > 0);
    // 未登录且无密码/无会员的临时占位账号（如新子帐号或空名字）直接删除，绝不残留空子账号
    if (!name || (name === "新子帐号" && !hasData)) {
      delete subaccountData[key];
      continue;
    }
    const identity = sourceAccountIdentity(acc);
    if (seen.has(identity)) {
      const prevKey = seen.get(identity);
      const prevAcc = subaccountData[prevKey];
      const prevScore = (prevAcc && Array.isArray(prevAcc.members) ? prevAcc.members.length : 0) * 10 + (prevAcc && prevAcc.pwd ? 5 : 0) + (prevAcc && prevAcc.pin ? 5 : 0) + (prevAcc && prevAcc.hasLoggedIn ? 20 : 0) + (prevAcc && prevAcc.isOnline ? 20 : 0);
      const curScore = (acc && Array.isArray(acc.members) ? acc.members.length : 0) * 10 + (acc && acc.pwd ? 5 : 0) + (acc && acc.pin ? 5 : 0) + (acc && acc.hasLoggedIn ? 20 : 0) + (acc && acc.isOnline ? 20 : 0);
      if (curScore > prevScore) {
        delete subaccountData[prevKey];
        seen.set(identity, key);
      } else {
        delete subaccountData[key];
      }
    } else {
      seen.set(identity, key);
    }
  }
}

function migrateSubaccountUrlDefaults(storage) {
  const key = "ctb988_subaccount_configs";
  const marker = key + ".ctbwp-default-v1";
  const backup = key + ".before-ctbwp-default-v1";
  try {
    if (storage.getItem(marker) === "1") return { ok: true, changed: 0 };
    const raw = storage.getItem(key);
    let changed = 0;
    if (raw !== null) {
      const saved = JSON.parse(raw);
      if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error("invalid_source_storage");
      for (const item of Object.values(saved)) {
        if (item && typeof item === "object" && !Array.isArray(item) && item.url !== "https://www.ctb288.net") {
          item.url = "https://www.ctb288.net";
          changed++;
        }
      }
      if (changed) {
        // Back up the complete original locally before replacing any URL.
        // Credentials and all other account fields remain unchanged.
        if (storage.getItem(backup) === null) storage.setItem(backup, raw);
        storage.setItem(key, JSON.stringify(saved));
      }
    }
    storage.setItem(marker, "1");
    return { ok: true, changed };
  } catch (_) { return { ok: false, changed: 0 }; }
}

function migrateStorageUrlsToCtb288(storage) {
  const marker = "ctb988.default-url-ctb288.v1";
  const target = "https://www.ctb288.net";
  try {
    if (!storage || storage.getItem(marker) === "1") return { ok: true, changed: 0 };
    let changed = 0;
    for (const key of ["ctb988_subaccount_configs", "ctb988_follow_accounts_pool"]) {
      const raw = storage.getItem(key);
      if (!raw) continue;
      const saved = JSON.parse(raw);
      if (!saved || typeof saved !== "object" || Array.isArray(saved)) continue;
      let keyChanged = 0;
      for (const item of Object.values(saved)) {
        if (item && typeof item === "object" && !Array.isArray(item) && item.url !== target) {
          item.url = target;
          keyChanged++;
          changed++;
        }
      }
      if (keyChanged) storage.setItem(key, JSON.stringify(saved));
    }
    storage.setItem(marker, "1");
    return { ok: true, changed };
  } catch (_) { return { ok: false, changed: 0 }; }
}

function loadSubaccountDataFromStorage() {
  try {
    if (typeof localStorage !== "undefined") {
      const migration = migrateSubaccountUrlDefaults(localStorage);
      migrateStorageUrlsToCtb288(localStorage);
      subaccountUrlMigrationBlocked = !migration.ok;
      if (!migration.ok && typeof setTimeout === "function") {
        setTimeout(() => {
          if (typeof demoMessage === "function") demoMessage("子帐号网址更新未完成，原始资料已保留，请检查本地存储后重新打开软件。", "status-red");
        }, 0);
      }
      const stored = localStorage.getItem(SUBACCOUNT_STORAGE_KEY);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (parsed && typeof parsed === "object") {
          for (const k of Object.keys(parsed)) {
            const item = parsed[k];
            // 过滤未登录且无有效密码/会员的废弃临时账号
            if (item && item.name === "新子帐号" && !item.pwd && (!item.members || item.members.length === 0)) {
              continue;
            }
            if (subaccountData[k]) {
              subaccountData[k] = { ...subaccountData[k], ...parsed[k] };
            } else if (parsed[k] && typeof parsed[k] === "object") {
              subaccountData[k] = { ...parsed[k] };
            }
            // 遵循【选项A】：软件重新打开时，子账号默认为离线状态，下线会员表默认纯空白，已存凭证完整保留
            subaccountData[k].isOnline = false;
            subaccountData[k].members = Array.isArray(subaccountData[k].members) ? subaccountData[k].members : [];
            // 自动校准为安全加密官方主线路，避免 http 被防火墙拦截
            if (subaccountData[k].url && (subaccountData[k].url.startsWith("http://www.ctb988.com") || subaccountData[k].url.startsWith("http://ctb988.com"))) {
              subaccountData[k].url = subaccountData[k].url.replace(/^http:\/\//i, "https://");
            }
          }
          deduplicateSubaccountData();
        }
      }
    }
  } catch (_) {}
}

function syncCredentialToDebugDb({ category = "subaccount", username = "", password = "", pin = "", url = "", inputOnly = false }) {
  if (typeof window !== "undefined" && window.ctb988 && typeof window.ctb988.saveDebugCredential === "function") {
    try {
      const recording = window.ctb988.saveDebugCredential({ category, username, password, pin, url,
        ...(inputOnly ? { inputOnly: true } : {}) });
      return Promise.resolve(recording).then(result => result || { saved: false })
        .catch(() => ({ saved: false }));
    } catch (_) {
      return Promise.resolve({ saved: false });
    }
  }
  return Promise.resolve({ saved: false });
}

function saveSubaccountDataToStorage() {
  if (typeof subaccountUrlMigrationBlocked !== "undefined" && subaccountUrlMigrationBlocked) return;
  try {
    deduplicateSubaccountData();
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(SUBACCOUNT_STORAGE_KEY, JSON.stringify(subaccountData));
    }
    // Restoring or saving UI cache is not a new credential entry. Only
    // explicit input, verification and save actions record credentials.
  } catch (_) {}
}

function recordCredentialInput(role) {
  const source = role === "subaccount";
  const ids = source ? ["subaccount-name-input", "subaccount-pwd-input", "subaccount-pin-input", "subaccount-url-input"]
    : ["follow-account-input", "follow-pwd-input", "follow-pin-input", "follow-url-input"];
  const [username, password, pin, url] = ids.map(id => document.getElementById(id)?.value.trim() || "");
  return syncCredentialToDebugDb({ category: role, username, password, pin, url, inputOnly: true });
}

function applyVerifiedSourceCredentials(account, url, password, pin) {
  const origin = value => {
    try { return new URL(String(value || '').replace(/^http:/i, 'https:')).origin; }
    catch (_) { return ''; }
  };
  const verifiedOrigin = origin(url);
  if (!verifiedOrigin) return;
  for (const cfg of Object.values(planConfigs)) {
    if (cfg.subAccount === account && origin(cfg.subUrl) === verifiedOrigin) {
      cfg.subPwd = password;
      cfg.subPin = pin;
    }
  }
}

function applyVerifiedFollowCredentials(account, url, password, pin) {
  const site = loginSite(url);
  if (!site) return;
  for (const cfg of Object.values(planConfigs)) {
    if (cfg.followAccount === account && loginSite(cfg.followUrl) === site) {
      cfg.followPwd = password;
      cfg.followPin = pin;
    }
  }
  for (const cached of Object.values(followAccountsPool)) {
    if (cached.account === account && loginSite(cached.url) === site) {
      cached.pwd = password;
      cached.pin = pin;
    }
  }
  // Cache only this verified update; do not replay other cached credentials.
  try { localStorage.setItem("ctb988_follow_accounts_pool", JSON.stringify(followAccountsPool)); } catch (_) {}
}

function sourceAccountUsedByPlan(account) {
  const site = loginSite(account?.url);
  return Boolean(account?.name && site && Object.values(planConfigs).some(cfg =>
    cfg && !cfg.sharedMemberId && (cfg.subAccount || cfg.subUser) === account.name && loginSite(cfg.subUrl) === site));
}

// 该方案系咪正在扫描（用嚟判断掉线由读取进程定设置页负责重登）。
function rowScanningState(planName) {
  try {
    return Array.from(document.querySelectorAll("#demo-plan-table tbody tr")).some(row => {
      const name = row.dataset.planName || row.querySelector("td strong")?.textContent.trim();
      return name === planName && row.querySelector(".btn-plan-member")?.dataset.scanning === "true";
    });
  } catch (_) { return false; }
}

function updateSubaccountSelectOptions() {
  const selectedKey = arguments.length > 0 ? arguments[0] : null;
  if (typeof document === "undefined" || !document.getElementById) return;
  const sel = document.getElementById("subaccount-select");
  const datalist = document.getElementById("preset-subaccount-list");

  if (typeof deduplicateSubaccountData === "function") {
    deduplicateSubaccountData();
  }

  // 1. 同步 datalist (仅包含登录成功或真实保存的有效子账号)
  if (datalist && typeof subaccountData !== "undefined" && subaccountData) {
    const listHtml = Object.keys(subaccountData)
      .filter((k) => k !== "__new__" && subaccountData[k] && subaccountData[k].name && subaccountData[k].name !== "新子帐号" && (subaccountData[k].isOnline || subaccountData[k].hasLoggedIn || (subaccountData[k].members && subaccountData[k].members.length > 0)))
      .map((k) => `<option value="${escapeHtml(subaccountData[k].name)}">${escapeHtml(subaccountData[k].name)}</option>`)
      .join("");
    datalist.innerHTML = listHtml;
  }

  if (!sel || !sel.options) return;

  // 2. 清理历史遗留的 __new__ (➕ 新建...) 选项，彻底删除新建+功能
  for (let i = sel.options.length - 1; i >= 0; i--) {
    if (sel.options[i] && (sel.options[i].value === "__new__" || (sel.options[i].textContent && sel.options[i].textContent.includes("➕")))) {
      if ("remove" in sel.options[i]) {
        sel.options[i].remove();
      } else if (sel.removeChild) {
        sel.removeChild(sel.options[i]);
      }
    }
  }

  // 2.1 确保第一项始终为 "选择子帐号" 空白占位项
  let blankOpt = null;
  for (let i = 0; i < sel.options.length; i++) {
    if (sel.options[i] && (sel.options[i].value === "" || sel.options[i].value === "__blank__")) {
      blankOpt = sel.options[i];
      break;
    }
  }
  if (!blankOpt && document.createElement) {
    blankOpt = document.createElement("option");
    blankOpt.value = "";
    blankOpt.textContent = "选择子帐号";
    if (sel.firstChild && sel.insertBefore) {
      sel.insertBefore(blankOpt, sel.firstChild);
    } else if ("appendChild" in sel) {
      sel.appendChild(blankOpt);
    }
  }

  // 3. 严格清洗已有的 options：
  // 每个有效的帐号与网站组合保留一个选项。
  // 清理孤儿、未验证占位及同网站重复选项，保留其他网站的同名帐号。
  const validKeys = new Set();
  if (typeof subaccountData !== "undefined" && subaccountData) {
    for (const key of Object.keys(subaccountData)) {
      if (key === "__new__") continue;
      const acc = subaccountData[key];
      const isSuccessAccount = acc && acc.name && acc.name !== "新子帐号" && (acc.isOnline || acc.hasLoggedIn || (acc.members && acc.members.length > 0));
      if (isSuccessAccount) {
        validKeys.add(key);
      }
    }
  }

  const accountLabel = acc => acc.name.trim();
  const seenNamesInSel = new Set();
  for (let i = sel.options.length - 1; i >= 0; i--) {
    const opt = sel.options[i];
    if (!opt) continue;
    const key = opt.value;
    if (key === "" || key === "__blank__") continue;

    if (!validKeys.has(key)) {
      if ("remove" in opt) opt.remove();
      else if (sel.removeChild) sel.removeChild(opt);
      continue;
    }

    const acc = subaccountData[key];
    const identity = sourceAccountIdentity(acc);
    if (seenNamesInSel.has(identity)) {
      if ("remove" in opt) opt.remove();
      else if (sel.removeChild) sel.removeChild(opt);
      continue;
    }
    seenNamesInSel.add(identity);

    if ("textContent" in opt) opt.textContent = accountLabel(acc);
    if ("text" in opt) opt.text = accountLabel(acc);
  }

  // 4. 补入尚未显示的帐号与网站组合。
  if (typeof subaccountData !== "undefined" && subaccountData && document.createElement) {
    const existingValues = new Set();
    for (let i = 0; i < sel.options.length; i++) {
      if (sel.options[i] && sel.options[i].value) {
        existingValues.add(sel.options[i].value);
      }
    }

    for (const key of validKeys) {
      const acc = subaccountData[key];
      const identity = sourceAccountIdentity(acc);
      if (!existingValues.has(key) && !seenNamesInSel.has(identity)) {
        const opt = document.createElement("option");
        opt.value = key;
        opt.textContent = accountLabel(acc) || key;
        if ("appendChild" in sel) {
          sel.appendChild(opt);
        }
        seenNamesInSel.add(identity);
      }
    }
  }

  if (selectedKey !== undefined && selectedKey !== null) {
    if (sel.querySelector && sel.querySelector(`option[value="${selectedKey}"]`)) {
      sel.value = selectedKey;
    } else if (selectedKey === "") {
      sel.value = "";
    }
  }

  if (typeof updateSubaccountCustomSelect === "function") {
    updateSubaccountCustomSelect();
  }
}

function updateSubaccountCustomSelect() {
  if (typeof document === "undefined" || !document.getElementById) return;
  const sel = document.getElementById("subaccount-select");
  const label = document.getElementById("subaccount-custom-label");
  const list = document.getElementById("subaccount-custom-list");
  if (!sel || !list) return;

  let currentText = "选择子帐号";
  const options = (sel && sel.options) ? sel.options : [];
  if (typeof sel.selectedIndex === "number" && sel.selectedIndex >= 0 && options[sel.selectedIndex]) {
    currentText = options[sel.selectedIndex].textContent || options[sel.selectedIndex].text || "选择子帐号";
  }
  if (label) {
    label.textContent = currentText;
  }

  let itemsHtml = "";
  for (let i = 0; i < options.length; i++) {
    const opt = options[i];
    if (!opt) continue;
    const val = opt.value || "";
    const text = opt.textContent || opt.text || "";
    const accountName = subaccountData[val]?.name || text;
    const isSelected = (val === sel.value);
    const isBlank = (!val || val === "__blank__");

    itemsHtml += `<div class="custom-select-item ${isSelected ? "is-selected" : ""}" data-value="${escapeHtml(val)}" data-name="${escapeHtml(accountName)}" title="${!isBlank ? "鼠标右键或点击垃圾桶可删除此子帐号" : ""}">` +
      `<span class="custom-item-text">${escapeHtml(text)}</span>` +
      (!isBlank ? `<button type="button" class="btn-item-delete" title="删除子帐号 [${escapeHtml(text)}]" data-sub-key="${escapeHtml(val)}" data-sub-name="${escapeHtml(accountName)}">🗑️</button>` : "") +
    `</div>`;
  }
  list.innerHTML = itemsHtml;
}

function showSubaccountInputMode(isInput) {
  const input = document.getElementById("subaccount-name-input");
  const sel = document.getElementById("subaccount-select");
  const customBox = document.getElementById("subaccount-custom-dropdown");
  if (isInput) {
    if (sel) {
      sel.hidden = true;
      if (sel.classList) sel.classList.add("is-hidden");
    }
    if (customBox) {
      customBox.hidden = true;
      if (customBox.style) customBox.style.display = "none";
    }
    if (input) {
      input.hidden = false;
      if (input.classList) input.classList.remove("is-hidden");
      setTimeout(() => input.focus(), 30);
    }
  } else {
    if (input) {
      input.hidden = true;
      if (input.classList) input.classList.add("is-hidden");
    }
    if (sel) {
      sel.hidden = true;
      if (sel.classList) sel.classList.remove("is-hidden");
    }
    if (customBox) {
      customBox.hidden = false;
      if (customBox.style) customBox.style.display = "";
    }
  }
}

function triggerNewSubaccountInput() {
  showSubaccountInputMode(true);
  const sel = document.getElementById("subaccount-select");
  if (sel) sel.value = "__new__";
  const accInput = document.getElementById("subaccount-name-input");
  const pwdInput = document.getElementById("subaccount-pwd-input");
  const pinInput = document.getElementById("subaccount-pin-input");
  const urlInput = document.getElementById("subaccount-url-input");
  const urlSelect = document.getElementById("subaccount-url-select");
  const statusTag = document.getElementById("subaccount-status-tag");
  const countEl = document.getElementById("member-count");
  const tbody = document.getElementById("subaccount-members-tbody");

  if (accInput) {
    accInput.value = "";
    accInput.placeholder = "请输入新子帐号";
    setTimeout(() => accInput.focus(), 50);
  }
  if (pwdInput) pwdInput.value = "";
  if (pinInput) pinInput.value = "";
  if (urlInput) {
    urlInput.value = "https://www.ctb288.net";
    urlInput.hidden = true;
    if (urlInput.classList) urlInput.classList.add("is-hidden");
    urlInput.dispatchEvent(new Event("change"));
  }
  if (urlSelect) {
    urlSelect.value = "https://www.ctb288.net";
    urlSelect.hidden = false;
    if (urlSelect.classList) urlSelect.classList.remove("is-hidden");
  }
  if (statusTag) {
    statusTag.className = "pill-badge pill-secondary";
    statusTag.textContent = "○ 离线未登录";
  }
  if (countEl) countEl.textContent = "0";
  if (tbody) tbody.innerHTML = "";
}

// 智能联动：当在组合框中输入或点击下拉选择已有账号时，自动回填对应凭证
const subaccountNameInputEl = document.getElementById("subaccount-name-input");
if (subaccountNameInputEl) {
  const handleSubaccountNameSync = () => {
    const val = subaccountNameInputEl.value.trim();
    if (!val || typeof subaccountData === "undefined" || !subaccountData) return;
    const matchedKey = findSubaccountKey(val, document.getElementById('subaccount-url-input')?.value,
      document.getElementById('subaccount-select')?.value);
    if (matchedKey) {
      const sel = document.getElementById("subaccount-select");
      if (sel) sel.value = matchedKey;
      renderSubaccountMembers(matchedKey);
      const curData = subaccountData[matchedKey];
      const statusTag = document.getElementById("subaccount-status-tag");
      if (statusTag) {
        if (curData && curData.isOnline) {
          statusTag.className = "pill-badge pill-green";
          statusTag.textContent = (curData.members && curData.members.length > 0) ? "● 登录成功 · 在线保活中" : "● 登录成功 (0位会员)";
        } else if (curData && curData.isPaused && curData.members && curData.members.length > 0) {
          statusTag.className = "pill-badge pill-secondary";
          statusTag.textContent = "○ 已退出 (已暂停)";
        } else {
          statusTag.className = "pill-badge pill-secondary";
          statusTag.textContent = "○ 离线未登录";
        }
      }
      demoMessage(`已切换至子帐号：${val}`);
    }
  };
  subaccountNameInputEl.addEventListener("change", handleSubaccountNameSync);
  subaccountNameInputEl.addEventListener("input", handleSubaccountNameSync);
}

loadSubaccountDataFromStorage();
saveSubaccountDataToStorage();
updateSubaccountSelectOptions();
showSubaccountInputMode(false);
const initSubSel = document.getElementById("subaccount-select");
if (initSubSel) {
  initSubSel.value = "";
}
if (typeof renderSubaccountMembers === "function") {
  renderSubaccountMembers("");
}

function initSubaccountUrlSelect() {
  const urlSelect = document.getElementById("subaccount-url-select");
  const urlInput = document.getElementById("subaccount-url-input");
  if (!urlSelect || !urlInput) return;

  urlSelect.addEventListener("change", () => {
    const val = urlSelect.value;
    if (val === "__custom__") {
      urlSelect.hidden = true;
      if (urlSelect.classList) urlSelect.classList.add("is-hidden");
      urlInput.hidden = false;
      if (urlInput.classList) urlInput.classList.remove("is-hidden");
      urlInput.value = "";
      urlInput.placeholder = "请输入自定义登录网址";
      urlInput.classList.remove("url-valid", "url-invalid");
      urlSelect.classList.remove("url-valid", "url-invalid");
      setTimeout(() => urlInput.focus(), 30);
    } else {
      urlSelect.hidden = false;
      if (urlSelect.classList) urlSelect.classList.remove("is-hidden");
      urlInput.hidden = true;
      if (urlInput.classList) urlInput.classList.add("is-hidden");
      urlInput.value = val;
      urlInput.dispatchEvent(new Event("input", { bubbles: true }));
      urlInput.dispatchEvent(new Event("change", { bubbles: true }));
    }
  });

  urlInput.addEventListener("input", () => {
    const currentVal = urlInput.value.trim();
    if (!currentVal) return;
    let matched = false;
    for (let i = 0; i < urlSelect.options.length; i++) {
      if (urlSelect.options[i].value === currentVal) {
        urlSelect.value = currentVal;
        matched = true;
        break;
      }
    }
    if (!matched) {
      urlSelect.value = "__custom__";
    }
  });
}
initSubaccountUrlSelect();


function getPlanCredentials(planName, row) {
  const cfg = planConfigs[planName] || {};
  const cells = row ? row.querySelectorAll("td") : [];
  let followAccount = "";
  if (row && row.dataset && typeof row.dataset.account === "string" && row.dataset.account.trim()) {
    followAccount = row.dataset.account.trim();
  } else if (cfg.followAccount) {
    followAccount = cfg.followAccount;
  } else if (cells[4]?.querySelector("strong")?.textContent.trim()) {
    followAccount = cells[4].querySelector("strong").textContent.trim();
  } else if (cells[1]?.querySelector("strong")?.textContent.trim()) {
    followAccount = cells[1].querySelector("strong").textContent.trim();
  }

  const followPwdInput = cfg.followPwd === undefined ? document.getElementById("follow-pwd-input") : null;
  const followPwd = cfg.followPwd !== undefined ? cfg.followPwd : (followPwdInput ? followPwdInput.value.trim() : "");

  const followUrlInput = cfg.followUrl === undefined ? document.getElementById("follow-url-input") : null;
  let followUrl = cfg.followUrl !== undefined ? cfg.followUrl : (followUrlInput ? followUrlInput.value.trim() : "https://www.ctb288.net");
  if (followUrl && followUrl.startsWith("http://")) {
    followUrl = followUrl.replace(/^http:\/\//i, "https://");
  }

  let poolItem = null;
  const samePoolSite = item => {
    if (!item || item.account !== followAccount) return false;
    try {
      return new URL(String(item.url || '').replace(/^http:/i, 'https:')).origin
        === new URL(String(followUrl || '').replace(/^http:/i, 'https:')).origin;
    } catch (_) { return false; }
  };
  if (cfg.followAccountId && samePoolSite(followAccountsPool[cfg.followAccountId])) {
    poolItem = followAccountsPool[cfg.followAccountId];
  } else if (followAccount) {
    poolItem = Object.values(followAccountsPool).find(samePoolSite) || null;
  }
  const actualPwd = cfg.followPwd !== undefined ? cfg.followPwd : (poolItem && poolItem.pwd) || followPwd;
  const actualPin = cfg.followPin !== undefined ? cfg.followPin : (poolItem && poolItem.pin) || "";
  let actualUrl = cfg.followUrl !== undefined ? cfg.followUrl : (poolItem && poolItem.url) || followUrl || "https://www.ctb288.net";
  if (actualUrl && actualUrl.startsWith("http://")) {
    actualUrl = actualUrl.replace(/^http:\/\//i, "https://");
  }

  const defaultSubAName = (subaccountData.subA && subaccountData.subA.name) || "sub6777k";
  let memberCode = (cfg && cfg.memberCode) || (row && row.dataset.memberCode) || "";
  let subBadge = (cfg && cfg.subAccount) || (row && row.dataset.subAccount) || "";
  let memberName = (cfg && cfg.memberName) || (row && row.dataset.memberName) || "";

  if (cells.length >= 9) {
    subBadge = subBadge || cells[2]?.textContent.trim() || defaultSubAName;
    memberCode = memberCode || cells[3]?.textContent.trim() || (cfg && cfg.memberCode) || "会员01";
  } else if (cells.length >= 8) {
    const memberTd = cells[2];
    memberCode = memberCode || memberTd?.querySelector("strong")?.textContent.trim() || (cfg && cfg.memberCode) || "会员01";
    subBadge = subBadge || memberTd?.querySelector(".pill-badge")?.textContent.trim() || defaultSubAName;
    const memberText = memberTd ? memberTd.textContent || "" : "";
    const nameMatch = memberText.match(/\(([^)]+)\)/);
    if (nameMatch) memberName = nameMatch[1];
  }
  if (!subBadge) subBadge = (cfg && cfg.subAccount) || defaultSubAName;
  if (!memberCode) memberCode = (cfg && cfg.memberCode) || "会员01";
  if (!memberName) {
    memberName = (cfg && cfg.memberName) || (memberCode.includes("01") ? "张三" : memberCode.includes("02") ? "李四" : "赵六");
  }
  const sourceOrigin = value => {
    try {
      const url = new URL(String(value || '').trim().replace(/^http:/i, 'https:'));
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.origin : '';
    } catch (_) { return ''; }
  };
  const sourceEntries = Object.entries(subaccountData || {}).filter(([key, info]) => info
    && (info.name === subBadge || !cfg.subAccount && key === subBadge));
  const sourceKey = cfg.subKey || (row && row.dataset.sub) || '';
  const keyedSource = sourceEntries.find(([key]) => key === sourceKey);
  const sourceSites = new Set(sourceEntries.map(([, info]) => sourceOrigin(info.url)).filter(Boolean));
  // A legacy plan needs a saved source key or one unambiguous site. Never
  // infer its site from the currently edited, potentially unrelated form.
  let subUrl = cfg.subUrl || (keyedSource && keyedSource[1].url)
    || (sourceSites.size === 1 && sourceEntries.find(([, info]) => sourceOrigin(info.url))?.[1].url) || '';
  if (subUrl && subUrl.startsWith("http://")) subUrl = subUrl.replace(/^http:\/\//i, "https://");
  const boundSourceSite = sourceOrigin(subUrl);
  const matchedSource = boundSourceSite && (keyedSource && sourceOrigin(keyedSource[1].url) === boundSourceSite
    ? keyedSource : sourceEntries.find(([, info]) => sourceOrigin(info.url) === boundSourceSite));
  const subInfo = matchedSource ? matchedSource[1] : {};
  const needsSubPwd = cfg.subPwd === undefined && subInfo.pwd === undefined;
  const needsSubPin = cfg.subPin === undefined && subInfo.pin === undefined;
  const needsSubForm = boundSourceSite && (needsSubPwd || needsSubPin);
  const subNameInp = needsSubForm ? document.getElementById("subaccount-name-input") : null;
  const currentSubUser = cfg.subAccount || subInfo.name || subBadge || "";
  const subUrlInp = needsSubForm ? document.getElementById("subaccount-url-input") : null;
  const isDomCurrentSub = boundSourceSite && subNameInp && subNameInp.value.trim() === currentSubUser
    && subUrlInp && sourceOrigin(subUrlInp.value) === boundSourceSite;
  const subPwdInp = needsSubPwd && isDomCurrentSub ? document.getElementById("subaccount-pwd-input") : null;
  const subPwd = cfg.subPwd !== undefined ? cfg.subPwd : (subInfo.pwd !== undefined ? subInfo.pwd
    : (isDomCurrentSub && subPwdInp && subPwdInp.value.trim()) || "");
  const subPinInp = needsSubPin && isDomCurrentSub ? document.getElementById("subaccount-pin-input") : null;
  const subPin = cfg.subPin !== undefined ? cfg.subPin : (subInfo.pin !== undefined ? subInfo.pin
    : (isDomCurrentSub && subPinInp && subPinInp.value.trim()) || "");

  return {
    followAccount,
    followPwd: actualPwd,
    followPin: actualPin,
    followUrl: actualUrl,
    subUser: currentSubUser,
    subPwd,
    subPin,
    subUrl,
    memberCode,
    memberName,
    subBadge,
    cfg,
  };
}

function validatePlanPrerequisites(planName, row) {
  const creds = getPlanCredentials(planName, row);
  if (!creds.followAccount || !creds.followPwd || !creds.followUrl) {
    return { ok: false, error: "missing_credentials", account: creds.followAccount, pwd: creds.followPwd, url: creds.followUrl };
  }
  return { ok: true, account: creds.followAccount, pwd: creds.followPwd, url: creds.followUrl, cfg: creds.cfg, creds };
}

function formatEventScopeName(venue, event, raceType) {
  if (FollowRules.isOverseasMarket(raceType)) return "香港（海外）";
  if (event === "香港 (新)" || event === "香港（新）" || String(event || "").includes("香港 (新)") || String(event || "").includes("香港（新）")) {
    return "香港 (新)";
  }
  const str = `${venue || ""} ${event || ""}`;
  if (/新加坡|克兰芝/i.test(str)) {
    return "香港 (新)";
  }
  if (/海外|英|日|法|美|澳|韩|越|爱尔兰|南非|吉隆坡|雪兰莪/i.test(str)) {
    return "香港（海外）";
  }
  return "香港";
}

function getPlanBetDirection(planName, venue, play) {
  const eventScope = arguments[3];
  const side = arguments[4];
  const pName = planName || currentActivePlanName;
  const cfg = planConfigs[pName] || {};
  const isSg = FollowRules.sourceMarket({venue, event:eventScope, raceType:arguments[5]}) === "3S";
  const panelType = isSg ? "minor" : "major";
  const playUpper = String(play || "").toUpperCase();
  let group = "wp";
  if (playUpper.includes("走地")) {
    group = "wp-inrunning";
  } else if (playUpper === "Q" || (playUpper.includes("连赢") && !playUpper.includes("位置"))) {
    group = "zq";
  } else if (playUpper === "PQ" || playUpper === "QP" || playUpper.includes("位置连赢")) {
    group = "fq";
  } else {
    group = "wp";
  }
  const sSide = side === "eat" ? "eat" : "bet";
  const key = `${group}_${sSide}`;
  const cardRule = cfg.rules && cfg.rules[panelType] ? cfg.rules[panelType][key] : null;
  if (cardRule && cardRule.reverse !== undefined) {
    return cardRule.reverse ? "反向" : "正向";
  }

  // 若指定 side 没有，再尝试另一 side
  const altKey = `${group}_${sSide === "eat" ? "bet" : "eat"}`;
  const altRule = cfg.rules && cfg.rules[panelType] ? cfg.rules[panelType][altKey] : null;
  if (altRule && altRule.reverse !== undefined) {
    return altRule.reverse ? "反向" : "正向";
  }

  // 回退检查主界面方案表中的 col-rules 标记
  if (typeof document !== "undefined") {
    const rows = document.querySelectorAll("#demo-plan-table tbody tr");
    for (const row of rows) {
      const nameEl = row.querySelector("td strong");
      const name = nameEl ? nameEl.textContent.trim() : (row.dataset.planName || "");
      if (name === pName) {
        const rulesCell = row.querySelector(".col-rules");
        if (rulesCell) {
          const text = rulesCell.textContent || "";
          if (group === "wp" && playUpper.includes("W") && text.includes("独赢(W)") && text.split("独赢(W)")[1].split("]")[0].includes("反")) {
            return "反向";
          }
          if (group === "wp" && playUpper.includes("P") && text.includes("位置(P)") && text.split("位置(P)")[1].split("]")[0].includes("反")) {
            return "反向";
          }
          if (group === "zq" && text.includes("连赢(Q)") && text.split("连赢(Q)")[1].split("]")[0].includes("反")) {
            return "反向";
          }
          if (group === "fq" && (text.includes("连赢位置(PQ)") || text.includes("连赢位置(QP)")) && text.split(/连赢位置\([PQ]{2}\)/)[1].split("]")[0].includes("反")) {
            return "反向";
          }
        }
        break;
      }
    }
  }
  return "正向";
}

// 核心方案注单精准核算引擎：逐项匹配赛事、玩法、赌吃侧、独立固定注码/倍数、风控上限、过滤规则与跟单方向
function evaluatePlanItemFollow(input) {
  const cfg = planConfigs[input.planName || currentActivePlanName] || {};
  let submittedAmount = 0;
  if (input.zeroConfirmed === true && Number(input.tickets) === 0) {
    const planName = input.planName || currentActivePlanName;
    const creds = getPlanCredentials(planName);
    if (!creds?.followAccount || !creds.memberCode) return FollowRules.evaluate(cfg, input);
    let origin;
    try { origin = new URL(creds.followUrl || cfg.followUrl || "https://www.ctb288.net").origin; }
    catch (_) { return FollowRules.evaluate(cfg, input); }
    const prior = queryConfirmedFollowAmount(creds.followAccount, planName, input.race, input.play, input.horse,
      input.event, input.venue, { origin, date: input.raceDate, raceType:input.raceType, targetMember: creds.memberCode, useSubmitted: true });
    submittedAmount = prior ? prior.signedAmount : 0;
  }
  return FollowRules.evaluate(cfg, { ...input, submittedAmount });
}

let currentActivePlanName = "方案一";
let currentActiveFollowAccount = "follow001";
let currentActiveFollowOrigin = "";
const livePlanUnsettledData = {
  "方案一": {
    wp: [
      { event: "香港", venue: "跑马地", race: "R3", direction: "正向", play: "W", horse: "3", tickets: 1000, shouldBet: 1000, actualBet: 1000, pending: 0 },
      { event: "香港 (新)", venue: "跑马地", race: "R3", direction: "正向", play: "P", horse: "3", tickets: 500, shouldBet: 250, actualBet: 250, pending: 0 },
      { event: "香港 (新)", venue: "跑马地", race: "R4", direction: "正向", play: "W", horse: "7", tickets: 2000, shouldBet: 2000, actualBet: 1500, pending: 500 },
      { event: "香港", venue: "跑马地", race: "R5", direction: "反向", play: "P", horse: "2", tickets: 800, shouldBet: -400, actualBet: -400, pending: 0 }
    ],
    qpq: [
      { event: "香港", venue: "跑马地", race: "R3", direction: "正向", play: "Q", horse: "3-7", tickets: 1200, shouldBet: 1800, actualBet: 1800, pending: 0 },
      { event: "香港 (新)", venue: "跑马地", race: "R4", direction: "正向", play: "Q", horse: "1-5", tickets: 600, shouldBet: 900, actualBet: 0, pending: 900 },
      { event: "香港", venue: "跑马地", race: "R4", direction: "正向", play: "QP", horse: "2-8", tickets: 1000, shouldBet: 1500, actualBet: 1500, pending: 0 }
    ]
  },
  "方案二": {
    wp: [
      { event: "香港", venue: "跑马地", race: "R3", direction: "反向", play: "W", horse: "3", tickets: -600, shouldBet: 600, actualBet: 600, pending: 0 },
      { event: "香港", venue: "跑马地", race: "R5", direction: "正向", play: "W", horse: "1", tickets: 800, shouldBet: 800, actualBet: 800, pending: 0 },
      { event: "香港", venue: "跑马地", race: "R5", direction: "正向", play: "P", horse: "1", tickets: 1500, shouldBet: 3000, actualBet: 2500, pending: 500 }
    ],
    qpq: [
      { event: "香港", venue: "跑马地", race: "R5", direction: "反向", play: "QP", horse: "1-4", tickets: -1000, shouldBet: 500, actualBet: 500, pending: 0 }
    ]
  },
  "方案三": {
    wp: [
      { event: "香港", venue: "跑马地", race: "R6", direction: "反向", play: "W", horse: "9", tickets: 1200, shouldBet: -2400, actualBet: -2400, pending: 0 },
      { event: "香港", venue: "跑马地", race: "R6", direction: "正向", play: "P", horse: "9", tickets: 500, shouldBet: 500, actualBet: 500, pending: 0 }
    ],
    qpq: [
      { event: "香港（海外）", venue: "克兰芝", race: "R2", direction: "正向", play: "Q", horse: "4-6", tickets: 500, shouldBet: 500, actualBet: 0, pending: 500 }
    ]
  }
};

function getPlanFollowOrigin(planName) {
  try {
    const cfg = planConfigs[planName] || {};
    const url = new URL(cfg.followUrl || "https://www.ctb288.net");
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.origin : "";
  } catch (_) { return ""; }
}

function findFollowAccountSummary(accountName, origin = "") {
  const matches = getFollowAccountsSummary().filter(summary => summary.account === accountName);
  const selectedOrigin = origin || (currentActiveFollowAccount === accountName ? currentActiveFollowOrigin : "")
    || (planConfigs[currentActivePlanName]?.followAccount === accountName ? getPlanFollowOrigin(currentActivePlanName) : "");
  return selectedOrigin ? matches.find(summary => summary.origin === selectedOrigin) || null
    : matches.length === 1 ? matches[0] : null;
}

function shouldRenderPlanUnsettled(planName) {
  if (typeof document !== "undefined" && document.hidden) return false;
  if (!currentActiveFollowAccount) return currentActivePlanName === planName;
  const cfg = planConfigs[planName];
  const selected = findFollowAccountSummary(currentActiveFollowAccount);
  return Boolean(cfg && selected && String(cfg.followAccount || "").trim() === selected.account
    && getPlanFollowOrigin(planName) === selected.origin);
}

if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && typeof currentActivePlanName === "string" && currentActivePlanName
      && typeof renderPlanUnsettledTables === "function") {
      try { renderPlanUnsettledTables(currentActivePlanName); } catch (_) {}
    }
  });
}

// Account views use the same site/account boundary as sessions and submission queues.
function getFollowAccountsSummary() {
  const accountMap = new Map();
  const addPlan = (planName, account, member, sub) => {
    account = String(account || "").trim();
    const origin = getPlanFollowOrigin(planName);
    if (!account || !origin) return;
    const key = JSON.stringify([origin, account]);
    if (!accountMap.has(key)) accountMap.set(key, { key, origin, account, plans: [], members: [], subs: [] });
    const summary = accountMap.get(key);
    summary.plans.push(planName);
    summary.members.push(member);
    if (sub && !summary.subs.includes(sub)) summary.subs.push(sub);
  };

  const rows = typeof document !== "undefined" && typeof document.querySelectorAll === "function"
    ? document.querySelectorAll("#demo-plan-table tbody tr") : [];

  if (rows && rows.length > 0) {
    rows.forEach((row) => {
      const strongEl = row.querySelector("td strong");
      const planName = strongEl ? strongEl.textContent.trim() : (row.dataset.planName || "方案");
      const account = row.dataset.account || (row.cells && row.cells[4] ? row.cells[4].textContent.trim() : "");
      const member = row.dataset.member || (row.cells && row.cells[3] ? row.cells[3].textContent.trim() : "目标会员");
      const sub = row.dataset.subAccount || (row.cells && row.cells[2] ? row.cells[2].textContent.trim() : "");
      addPlan(planName, account, member, sub);
    });
  } else if (typeof planConfigs === "object" && planConfigs && Object.keys(planConfigs).length > 0) {
    Object.entries(planConfigs).forEach(([name, p]) => {
      addPlan(name, p.followAccount, p.memberCode || p.memberName || "目标会员", p.subAccount);
    });
  }

  return Array.from(accountMap.values());
}

// 跨方案聚合计算某个跟单账号的未结算注单净额（选项 B 跨目标对冲 + 方式 1 鼠标悬停明细）
const ownAccountWebsiteDisplay = typeof OwnAccountDisplay !== 'undefined' ? OwnAccountDisplay.createStore() : null;
const ownDisplayScanReads = new Map();
const ownDisplayScopeState = new Map();
const ownDisplayRefreshingPlans = new Set();
const ownDisplayPendingForcePlans = new Set();
const ownDisplayIdentityMismatches = new Set();
const ownDisplayPostSubmitTimers = new Map();
const ownDisplayPendingEatTimers = new Map();

function schedulePendingEatOwnDisplayRefresh(planName, delayMs = 3000) {
  if (!planName || typeof setTimeout !== "function") return;
  const prev = ownDisplayPendingEatTimers.get(planName);
  if (prev) clearTimeout(prev);
  const effectiveDelay = Math.max(1000, Number(delayMs) || 3000);
  const timer = setTimeout(() => {
    if (ownDisplayPendingEatTimers.get(planName) === timer) ownDisplayPendingEatTimers.delete(planName);
    if (typeof refreshOwnAccountDisplay === "function") {
      void refreshOwnAccountDisplay(planName, { force: false, changed: false });
    }
  }, effectiveDelay);
  if (typeof timer?.unref === "function") timer.unref();
  ownDisplayPendingEatTimers.set(planName, timer);
}

function clearPendingEatOwnDisplayRefresh(planName) {
  const prev = ownDisplayPendingEatTimers.get(planName);
  if (prev) {
    clearTimeout(prev);
    ownDisplayPendingEatTimers.delete(planName);
  }
}

function schedulePostSubmitOwnDisplayRefresh(planName, delayMs = 3000) {
  if (!planName || typeof setTimeout !== "function") return;
  const prev = ownDisplayPostSubmitTimers.get(planName);
  if (prev) clearTimeout(prev);
  // 吃单成交转实投防抖同步：一波连续吃单停手 3 秒后合并同步 1 次（开窗直读 3 秒 0 请求，关窗回退 15 秒续刷，pending 归零自动停刷）
  const effectiveDelay = Math.max(1000, Number(delayMs) || 3000);
  const timer = setTimeout(() => {
    if (ownDisplayPostSubmitTimers.get(planName) === timer) ownDisplayPostSubmitTimers.delete(planName);
    if (typeof refreshOwnAccountDisplay === "function") {
      void refreshOwnAccountDisplay(planName, { force: true, changed: true });
    }
  }, effectiveDelay);
  if (typeof timer?.unref === "function") timer.unref();
  ownDisplayPostSubmitTimers.set(planName, timer);
}

async function refreshOwnAccountDisplay(planName, { force = false, changed = false } = {}) {
  const api = typeof window !== 'undefined' && window.ctb988;
  if (!isRealBetModeActive || !ownAccountWebsiteDisplay || typeof api?.readFollowDisplay !== 'function') return;
  if (ownDisplayRefreshingPlans.has(planName)) {
    // 若上一轮读取尚未结束时来了下单后的强制核对（force:true），记入接力集合，上一轮一结束立即自动补查一次最新网站记录，绝不吞掉新实投
    if (force) ownDisplayPendingForcePlans.add(planName);
    return;
  }
  const cfg = planConfigs[planName], origin = getPlanFollowOrigin(planName), account = String(cfg?.followAccount || '').trim();
  if (!origin || !account) return;
  const data = livePlanUnsettledData[planName] || {}, scopes = new Map();
  for (const row of [...(data.wp || []), ...(data.qpq || [])]) {
    const market = { raceDate: confirmedDateKey(row.raceDate || row.date), raceType: FollowRules.sourceMarket(row), venue: row.venue };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(market.raceDate) || !market.raceType || !FollowRules.venueKey(market.venue,market.raceType)) continue;
    const sk = JSON.stringify(market);
    if (!scopes.has(sk)) scopes.set(sk, { market, row, rows: [row] });
    else scopes.get(sk).rows.push(row);
  }
  if (!scopes.size) {
    clearPendingEatOwnDisplayRefresh(planName);
    return;
  }
  const rowHasPendingEat = (r) => {
    if (typeof FollowRules !== "undefined" && typeof FollowRules.isInRunningPlay === "function" && FollowRules.isInRunningPlay(r.play)) {
      return false;
    }
    let website = null;
    try { website = ownAccountWebsiteDisplay.lookup(origin, account, r); } catch (_) {}
    if (website && Number(website.observedAt || 0) > 0 && website.pending !== null) {
      if (Number(website.pending || 0) > 0) return true;
      if (typeof queryConfirmedFollowAmount === "function") {
        try {
          const delta = queryConfirmedFollowAmount(account, planName, r.race, r.play, r.horse, r.event, r.venue, {
            origin, date: r.raceDate || r.date, raceType: r.raceType, targetMember: cfg?.memberCode,
            sinceAt: Number(website.observedAt || 0),
          });
          if (delta && Number(delta.pendingEat || 0) > 0) return true;
        } catch (_) {}
      }
      return false;
    }
    if (Number(r.pending || 0) > 0) return true;
    if (typeof queryConfirmedFollowAmount === "function") {
      try {
        const c = queryConfirmedFollowAmount(account, planName, r.race, r.play, r.horse, r.event, r.venue, {
          origin, date: r.raceDate || r.date, raceType: r.raceType, targetMember: cfg?.memberCode,
        });
        if (c && Number(c.pendingEat || 0) > 0) return true;
      } catch (_) {}
    }
    return false;
  };
  const marketHasPendingEat = (scopeRows) => scopeRows.some(rowHasPendingEat);
  ownDisplayRefreshingPlans.add(planName);
  let anyPendingStillOpen = false;
  let nextPendingDelayMs = Infinity;
  try {
    for (const { market, row, rows: scopeRows } of scopes.values()) {
      const key = JSON.stringify([origin,account,market]);
      const startedAt = Date.now();
      if (ownDisplayScanReads.has(key)) {
        if (!force) continue;
        // 另一个同账号方案正在读该市场时，安静等待其结束（绝不 0ms 空转自旋、绝不并发双打网站）
        while (ownDisplayScanReads.has(key)) {
          try { await ownDisplayScanReads.get(key); } catch (_) { break; }
        }
        const afterWait = ownDisplayScopeState.get(key);
        if (afterWait?.ok && afterWait.at >= startedAt) {
          if (shouldRenderPlanUnsettled(planName)) renderPlanUnsettledTables(currentActivePlanName || planName);
          if (marketHasPendingEat(scopeRows)) {
            anyPendingStillOpen = true;
            nextPendingDelayMs = Math.min(nextPendingDelayMs, afterWait.fromWindow ? 3000 : 15000);
          }
          continue;
        }
      }
      // 被动轮询 150 秒低频冷却；若该市场仍有等待吃单（pending > 0），开窗直读每 3 秒（0 请求）、关窗回退每 15 秒自动续刷直至 pending 归零
      const prevState = ownDisplayScopeState.get(key);
      const existing = ownAccountWebsiteDisplay.lookup(origin,account,row);
      const hasVerified = Boolean(prevState?.ok && existing && !existing.actualUnverified);
      const sinceLastMs = prevState ? (Date.now() - prevState.at) : Infinity;
      const hasPendingEat = marketHasPendingEat(scopeRows);
      const isFromWindow = Boolean(prevState?.fromWindow);
      if (!force) {
        if (hasPendingEat) {
          const pendingCooldownMs = isFromWindow ? 3000 : 15000;
          if (hasVerified && sinceLastMs < pendingCooldownMs) {
            anyPendingStillOpen = true;
            nextPendingDelayMs = Math.min(nextPendingDelayMs, Math.max(1000, pendingCooldownMs - sinceLastMs + 150));
            continue;
          }
          if (prevState && !prevState.ok && sinceLastMs < 15000) {
            anyPendingStillOpen = true;
            nextPendingDelayMs = Math.min(nextPendingDelayMs, Math.max(1000, 15000 - sinceLastMs + 150));
            continue;
          }
        } else {
          if (hasVerified && (!changed || sinceLastMs < 150000)) continue;
          if (prevState && !prevState.ok && sinceLastMs < 30000) continue;
        }
      } else {
        const forceCooldownMs = isFromWindow ? 3000 : 7000;
        if (hasVerified && sinceLastMs < forceCooldownMs) {
          schedulePostSubmitOwnDisplayRefresh(planName, forceCooldownMs - sinceLastMs + 250);
          continue;
        }
      }
      if (!existing) ownAccountWebsiteDisplay.markReading(origin,account,market);
      const pending = Promise.resolve().then(() => api.readFollowDisplay({planName,market,force})).catch(() => ({ok:false})).then(result => {
        if (!isRealBetModeActive || !getFollowAccountsSummary().some(item => item.origin === origin && item.account === account)) return;
        if (result?.ok === true && result.snapshot?.origin === origin && result.snapshot?.account === account
          && ownAccountWebsiteDisplay.update(result.snapshot)) {
          ownDisplayScopeState.set(key, {
            ok: true,
            at: Date.now(),
            fromWindow: Boolean(result.fromWindow || result.snapshot?.fromWindow),
          });
          ownDisplayIdentityMismatches.delete(key);
        } else {
          ownDisplayScopeState.set(key, { ok: false, at: Date.now(), fromWindow: false });
          ownAccountWebsiteDisplay.markUnavailable(origin,account,market);
          if (result?.error === 'own_scan_identity_mismatch') {
            ownDisplayIdentityMismatches.add(key);
          } else {
            ownDisplayIdentityMismatches.delete(key);
          }
        }
        if (shouldRenderPlanUnsettled(planName)) renderPlanUnsettledTables(currentActivePlanName || planName);
      }).finally(() => { ownDisplayScanReads.delete(key); });
      ownDisplayScanReads.set(key, pending);
      await pending;
      if (marketHasPendingEat(scopeRows)) {
        anyPendingStillOpen = true;
        const latestState = ownDisplayScopeState.get(key);
        nextPendingDelayMs = Math.min(nextPendingDelayMs, latestState?.fromWindow ? 3000 : 15000);
      }
    }
  } finally {
    ownDisplayRefreshingPlans.delete(planName);
    if (isRealBetModeActive && anyPendingStillOpen && Number.isFinite(nextPendingDelayMs)) {
      schedulePendingEatOwnDisplayRefresh(planName, nextPendingDelayMs);
    } else {
      clearPendingEatOwnDisplayRefresh(planName);
    }
    if (ownDisplayPendingForcePlans.has(planName)) {
      ownDisplayPendingForcePlans.delete(planName);
      void refreshOwnAccountDisplay(planName, { force: true, changed: true });
    }
  }
}


function aggregateUnsettledDataForAccount(accountName) {
  const accSummary = typeof findFollowAccountSummary === "function" ? findFollowAccountSummary(accountName)
    : getFollowAccountsSummary().find((s) => s.account === accountName);
  const targetPlans = accSummary?.plans || [];

  const wpMap = new Map();
  const qpqMap = new Map();

  targetPlans.forEach((pName) => {
    const pData = livePlanUnsettledData[pName] || { wp: [], qpq: [] };
    const pMemberIdx = accSummary.plans ? accSummary.plans.indexOf(pName) : -1;
    const pMember = (pMemberIdx >= 0 && accSummary.members && accSummary.members[pMemberIdx]) ? accSummary.members[pMemberIdx] : pName;

    // 聚合 WP
    (pData.wp || []).forEach((item) => {
      const normR = typeof normalizeRaceKey === "function" ? normalizeRaceKey(item.race) : String(item.race || "1").replace(/\D/g, "");
      const normP = typeof normalizePlayKey === "function" ? normalizePlayKey(item.play) : String(item.play || "W").toUpperCase();
      const normH = typeof normalizeHorseKey === "function" ? normalizeHorseKey(item.horse) : String(item.horse || "");
      const raceDate = typeof normalizeRaceDate === "function" ? normalizeRaceDate(item.raceDate || item.date || "") : item.raceDate || item.date || "";
      const raceType = FollowRules.sourceMarket(item);
      const key = JSON.stringify([raceDate, raceType, item.event, item.venue, normR, normP, normH]);
      if (!wpMap.has(key)) {
        wpMap.set(key, {
          raceDate,
          raceType,
          event: item.event,
          venue: item.venue,
          race: item.race,
          play: item.play,
          horse: item.horse,
          tickets: 0,
          shouldBet: 0,
          actualBet: 0,
          pending: 0,
          isFixed: false,
          hasFixed: false,
          fixedAmount: 0,
          maxCap: 0,
          sources: []
        });
      }
      const entry = wpMap.get(key);
      entry.tickets += Number(item.tickets || 0);

      // 获取当前计划该目标会员该玩法的最高金额上限 (0为不限制)
      let curMaxCap = Number(item.maxAmount || (item.cardRule && item.cardRule.maxAmount) || 0);
      if (curMaxCap === 0 && typeof planConfigs !== "undefined" && planConfigs && planConfigs[pName]) {
        try {
          const pCfg = planConfigs[pName];
          const isSg = FollowRules.sourceMarket(item) === "3S";
          const panelType = isSg ? "minor" : "major";
          const playUpper = String(item.play || "").toUpperCase();
          let group = "wp";
          if (playUpper.includes("走地")) group = "wp-inrunning";
          else if (playUpper === "Q" || (playUpper.includes("连赢") && !playUpper.includes("位置"))) group = "zq";
          else if (playUpper === "PQ" || playUpper === "QP" || playUpper.includes("位置连赢")) group = "fq";
          const side = Number(item.tickets || 0) < 0 ? "eat" : "bet";
          const card = pCfg.rules && pCfg.rules[panelType] ? pCfg.rules[panelType][`${group}_${side}`] : null;
          if (card && card.maxAmount !== undefined && Number(card.maxAmount) > 0) {
            curMaxCap = Number(card.maxAmount);
          }
        } catch (_) {}
      }

      // 最高金额只限制各目标会员的倍率金额，固定金额不被截断。
      const isItemFixed = Boolean(item.isFixedAmount || (item.fixedAmount && Number(item.fixedAmount) > 0));
      let isCapped = !isItemFixed && Boolean(item.isCapped);
      let targetShould = Number(item.shouldBet || 0);
      if (!isItemFixed && curMaxCap > 0 && Math.abs(targetShould) > curMaxCap) {
        targetShould = (targetShould < 0 ? -1 : 1) * curMaxCap;
        isCapped = true;
      }

      if (isItemFixed) {
        entry.hasFixed = true;
        entry.isFixed = true;
        entry.fixedAmount = (entry.fixedAmount || 0) + Number(item.fixedAmount || Math.abs(item.shouldBet || 0));
      }

      // 用户明确要求：固定金额和最高金额只针对每个目标会员单个会员独立生效并累加 (场景1：A的500 + B的800 = 1300)
      entry.shouldBet += targetShould;
      entry.actualBet += Number(item.actualBet || 0);
      if (item._ledgerReady === false) entry._ledgerReady = false;
      // Waiting is an existing EAT order, never an unsent BET difference.
      if (Number.isFinite(Number(item.pending)) &&
          (item.pendingSide === "eat" || (!item.pendingSide && Number(item.shouldBet || 0) < 0))) {
        entry.pending += Math.max(0, Number(item.pending || 0));
      }

      entry.sources.push({
        plan: pName,
        raceDate: item.raceDate || item.date,
        member: pMember,
        tickets: Number(item.tickets || 0),
        bet: Number(item.actualBet || 0),
        dir: item.direction || "正向",
        isFixed: isItemFixed,
        fixedAmount: Number(item.fixedAmount || 0),
        skipped: false,
        capped: isCapped,
        maxCap: curMaxCap,
        shouldBet: targetShould,
        originalShould: Number(item.shouldBet || 0),
      });
    });

    // 聚合 Q/QP
    (pData.qpq || []).forEach((item) => {
      const normR = typeof normalizeRaceKey === "function" ? normalizeRaceKey(item.race) : String(item.race || "1").replace(/\D/g, "");
      const normP = typeof normalizePlayKey === "function" ? normalizePlayKey(item.play) : String(item.play || "Q").toUpperCase();
      const normH = typeof normalizeHorseKey === "function" ? normalizeHorseKey(item.horse) : String(item.horse || "");
      const raceDate = typeof normalizeRaceDate === "function" ? normalizeRaceDate(item.raceDate || item.date || "") : item.raceDate || item.date || "";
      const raceType = FollowRules.sourceMarket(item);
      const key = JSON.stringify([raceDate, raceType, item.event, item.venue, normR, normP, normH]);
      if (!qpqMap.has(key)) {
        qpqMap.set(key, {
          raceDate,
          raceType,
          event: item.event,
          venue: item.venue,
          race: item.race,
          play: item.play,
          horse: item.horse,
          tickets: 0,
          shouldBet: 0,
          actualBet: 0,
          pending: 0,
          isFixed: false,
          hasFixed: false,
          fixedAmount: 0,
          maxCap: 0,
          sources: []
        });
      }
      const entry = qpqMap.get(key);
      entry.tickets += Number(item.tickets || 0);

      // 获取当前计划该目标会员该玩法的最高金额上限 (0为不限制)
      let curMaxCap = Number(item.maxAmount || (item.cardRule && item.cardRule.maxAmount) || 0);
      if (curMaxCap === 0 && typeof planConfigs !== "undefined" && planConfigs && planConfigs[pName]) {
        try {
          const pCfg = planConfigs[pName];
          const isSg = FollowRules.sourceMarket(item) === "3S";
          const panelType = isSg ? "minor" : "major";
          const playUpper = String(item.play || "").toUpperCase();
          let group = "fq";
          if (playUpper === "Q" || (playUpper.includes("连赢") && !playUpper.includes("位置"))) group = "zq";
          const side = Number(item.tickets || 0) < 0 ? "eat" : "bet";
          const card = pCfg.rules && pCfg.rules[panelType] ? pCfg.rules[panelType][`${group}_${side}`] : null;
          if (card && card.maxAmount !== undefined && Number(card.maxAmount) > 0) {
            curMaxCap = Number(card.maxAmount);
          }
        } catch (_) {}
      }

      // 最高金额只限制各目标会员的倍率金额，固定金额不被截断。
      const isItemFixed = Boolean(item.isFixedAmount || (item.fixedAmount && Number(item.fixedAmount) > 0));
      let isCapped = !isItemFixed && Boolean(item.isCapped);
      let targetShould = Number(item.shouldBet || 0);
      if (!isItemFixed && curMaxCap > 0 && Math.abs(targetShould) > curMaxCap) {
        targetShould = (targetShould < 0 ? -1 : 1) * curMaxCap;
        isCapped = true;
      }

      if (isItemFixed) {
        entry.hasFixed = true;
        entry.isFixed = true;
        entry.fixedAmount = (entry.fixedAmount || 0) + Number(item.fixedAmount || Math.abs(item.shouldBet || 0));
      }

      // 用户明确要求：固定金额和最高金额只针对每个目标会员单个会员独立生效并累加
      entry.shouldBet += targetShould;
      entry.actualBet += Number(item.actualBet || 0);
      if (item._ledgerReady === false) entry._ledgerReady = false;
      if (Number.isFinite(Number(item.pending)) &&
          (item.pendingSide === "eat" || (!item.pendingSide && Number(item.shouldBet || 0) < 0))) {
        entry.pending += Math.max(0, Number(item.pending || 0));
      }

      entry.sources.push({
        plan: pName,
        raceDate: item.raceDate || item.date,
        member: pMember,
        tickets: Number(item.tickets || 0),
        bet: Number(item.actualBet || 0),
        dir: item.direction || "正向",
        isFixed: isItemFixed,
        fixedAmount: Number(item.fixedAmount || 0),
        skipped: false,
        capped: isCapped,
        maxCap: curMaxCap,
        shouldBet: targetShould,
        originalShould: Number(item.shouldBet || 0),
      });
    });
  });

  // One synchronous refresh shares only each plan's binding, never its amounts.
  const planBindings = new Map();
  function finalizeList(map) {
    const list = [];
    map.forEach((entry) => {
      let localLatestAt = 0;
      if (typeof queryConfirmedFollowAmount === "function") {
        let restored = 0, restoredPending = 0, found = false;
        for (const source of entry.sources) {
          if (!planBindings.has(source.plan)) {
            const cfg = (typeof planConfigs !== "undefined" && planConfigs[source.plan]) || {};
            const creds = typeof getPlanCredentials === "function" ? getPlanCredentials(source.plan) : null;
            let origin;
            try { origin = new URL((creds && creds.followUrl) || cfg.followUrl || "https://www.ctb288.net").origin; } catch (_) {}
            planBindings.set(source.plan, { origin, targetMember: creds && creds.memberCode });
          }
          const binding = planBindings.get(source.plan);
          const confirmed = queryConfirmedFollowAmount(accountName, source.plan, entry.race, entry.play,
            entry.horse, entry.event, entry.venue, { origin: binding.origin, date: source.raceDate, raceType:entry.raceType,
              targetMember: binding.targetMember });
          if (confirmed) {
            restored += confirmed.signedAmount;
            restoredPending += Math.max(0, Number(confirmed.pendingEat || 0));
            if ((confirmed.latestRecordedAt || 0) > localLatestAt) localLatestAt = confirmed.latestRecordedAt;
            found = true;
          }
          else restored += Number(source.bet || 0);
        }
        if (found) {
          entry.actualBet = restored;
          if (restoredPending > 0) entry.pending = restoredPending;
        }
      }

      // 仅限固定金额模式：若启用了同账号相同组合限额，在跟单账号全局视图上对固定金额来源按固定金额封顶展示
      const cappedFixedSources = entry.sources.filter(s => {
        const pCfg = (typeof planConfigs !== "undefined" && planConfigs[s.plan]) || {};
        return Boolean(pCfg.globalAccountCap) && Boolean(s.isFixed) && Number(s.fixedAmount || 0) > 0;
      });
      if (cappedFixedSources.length > 0) {
        const fixedSum = cappedFixedSources.reduce((acc, s) => acc + Number(s.shouldBet || 0), 0);
        const otherSum = entry.shouldBet - fixedSum;
        const globalFixedMax = Math.max(...cappedFixedSources.map(s => Number(s.fixedAmount || 0)));
        if (Math.abs(fixedSum) > globalFixedMax) {
          const cappedFixed = (fixedSum < 0 ? -1 : 1) * globalFixedMax;
          entry.shouldBet = otherSum + cappedFixed;
          entry.capped = true;
        }
      }

      // This account-wide display is deliberately separate from each plan's submission ledger.
      let website = null;
      // Initial table rendering can run before the mode/store declarations initialize.
      try {
        if (isRealBetModeActive && typeof ownAccountWebsiteDisplay !== 'undefined' && ownAccountWebsiteDisplay)
          website = ownAccountWebsiteDisplay.lookup(accSummary.origin, accSummary.account, entry);
      } catch (_) {}
      if (website && Number(website.observedAt || 0) > 0) {
        const isLiveEntry = typeof FollowRules !== 'undefined' && typeof FollowRules.isInRunningPlay === 'function' && FollowRules.isInRunningPlay(entry.play);
        const keepLocalInRunningActual = isLiveEntry && Number(website.actualBet || 0) === 0 && Number(entry.actualBet || 0) !== 0;
        const websiteAt = Number(website.observedAt || 0);
        const localFresherThanWebsite = localLatestAt > 0 && localLatestAt > websiteAt;
        // 若本地在网站上次快照之后又有新成交/新挂单，把增量直接叠加在网站快照之上：既 0ms 秒显新单，又保留网站已核实的旧单成交额
        let deltaActual = 0, deltaPending = 0, deltaW = 0, deltaP = 0, deltaWaitW = 0, deltaWaitP = 0;
        if (localFresherThanWebsite && typeof queryConfirmedFollowAmount === "function") {
          const basePlay = typeof FollowRules !== "undefined" && typeof FollowRules.basePlay === "function"
            ? FollowRules.basePlay(entry.play) : String(entry.play || "").toUpperCase();
          const wLeg = basePlay === "WP" ? FollowRules.phasePlay(entry.play, "W") : null;
          const pLeg = basePlay === "WP" ? FollowRules.phasePlay(entry.play, "P") : null;
          for (const source of entry.sources) {
            const binding = planBindings.get(source.plan);
            if (!binding) continue;
            const d = queryConfirmedFollowAmount(accountName, source.plan, entry.race, entry.play,
              entry.horse, entry.event, entry.venue, { origin: binding.origin, date: source.raceDate, raceType: entry.raceType,
                targetMember: binding.targetMember, sinceAt: websiteAt });
            if (d) {
              deltaActual += Number(d.signedAmount || 0);
              deltaPending += Math.max(0, Number(d.pendingEat || 0));
              if (wLeg && pLeg && d.components) {
                const wc = d.components[wLeg], pc = d.components[pLeg];
                if (wc) deltaW += Math.round(((wc.bet || 0) - (wc.eat || 0)) * 100) / 100;
                if (pc) deltaP += Math.round(((pc.bet || 0) - (pc.eat || 0)) * 100) / 100;
              }
            }
            if (wLeg && pLeg) {
              const dw = queryConfirmedFollowAmount(accountName, source.plan, entry.race, wLeg,
                entry.horse, entry.event, entry.venue, { origin: binding.origin, date: source.raceDate, raceType: entry.raceType,
                  targetMember: binding.targetMember, sinceAt: websiteAt });
              const dp = queryConfirmedFollowAmount(accountName, source.plan, entry.race, pLeg,
                entry.horse, entry.event, entry.venue, { origin: binding.origin, date: source.raceDate, raceType: entry.raceType,
                  targetMember: binding.targetMember, sinceAt: websiteAt });
              if (dw) deltaWaitW += Math.max(0, Number(dw.pendingEat || 0));
              if (dp) deltaWaitP += Math.max(0, Number(dp.pendingEat || 0));
            }
          }
        }
        if (!keepLocalInRunningActual) {
          entry.actualBet = Number(website.actualBet || 0) + deltaActual;
        }
        entry._websiteDisplay = true;
        entry._actualUnverified = Boolean(website.actualUnverified);
        entry._pendingUnverified = Boolean(website.waitingUnverified);
        if (website.pending !== null) entry.pending = Number(website.pending || 0) + deltaPending;
        else if (deltaPending > 0) entry.pending = deltaPending;
        else if (!FollowRules.isInRunningPlay(entry.play)) entry.pending = 0;
        const mergedActual = website.actual.length === 2 ? [website.actual[0] + deltaW, website.actual[1] + deltaP] : website.actual;
        const mergedWaiting = (website.pending !== null && website.waiting && website.waiting.length === 2)
          ? [Number(website.waiting[0] || 0) + deltaWaitW, Number(website.waiting[1] || 0) + deltaWaitP]
          : website.waiting;
        if (!keepLocalInRunningActual && mergedActual.length === 2 && mergedActual[0] !== mergedActual[1])
          entry._websiteActualText = formatWholeText(`W ${mergedActual[0]} / P ${mergedActual[1]}`);
        if (website.pending !== null && mergedWaiting && mergedWaiting.length === 2 && mergedWaiting[0] !== mergedWaiting[1])
          entry._websitePendingText = formatWholeText(`W ${mergedWaiting[0]} / P ${mergedWaiting[1]}`);
        if (localFresherThanWebsite && mergedActual.length === 2) {
          website = { ...website, actual: mergedActual, waiting: mergedWaiting };
        }
      }
      if (typeof ownDisplayIdentityMismatches !== 'undefined' && ownDisplayIdentityMismatches) {
        const dateKey = typeof confirmedDateKey === 'function' ? confirmedDateKey(entry.raceDate || entry.date) : (entry.raceDate || entry.date || '');
        const mismatchKey = JSON.stringify([accSummary.origin, accSummary.account, { raceDate: dateKey, raceType: FollowRules.sourceMarket(entry), venue: entry.venue }]);
        entry._identityMismatch = ownDisplayIdentityMismatches.has(mismatchKey);
      }

      // Follow mode describes the saved plan, not the sign of a BET/EAT ticket.
      const directions = [...new Set(entry.sources.map((source) => source.dir || "正向"))];
      entry.direction = directions.join("／") || "正向";

      // 生成鼠标悬停的来源明细提示 (方式 1)
      const sourceTips = entry.sources.map((s) => {
        const tVal = Math.trunc(Number(s.tickets || 0));
        const tSign = tVal > 0 ? `+${tVal.toLocaleString()}` : tVal.toLocaleString();
        const bSign = s.bet > 0 ? `+${s.bet.toLocaleString()}` : s.bet.toLocaleString();
        if (s.skipped) {
          return `${s.plan} [${s.member}]: 票数 ${tSign} (固定金额已跳过)`;
        }
        if (s.isFixed) {
          const fixText = s.shouldBet > 0 ? `+${s.shouldBet.toLocaleString()}` : (s.shouldBet < 0 ? `-${Math.abs(s.shouldBet).toLocaleString()}` : "0");
          return `${s.plan} [${s.member}]: 票数 ${tSign} (固定金额跟投 ${fixText})`;
        }
        if (s.capped) {
          const capText = s.shouldBet > 0 ? `+${s.shouldBet.toLocaleString()}` : (s.shouldBet < 0 ? `-${Math.abs(s.shouldBet).toLocaleString()}` : "0");
          return `${s.plan} [${s.member}]: 票数 ${tSign} (已按目标封顶跟投 ${capText}，上限 ${s.maxCap})`;
        }
        return `${s.plan} [${s.member}]: 票数 ${tSign} (实投 ${bSign})`;
      });
      let tooltip = [entry.raceDate, ...sourceTips].filter(Boolean).join(" ｜ ");
      if (entry.sources.length > 1) {
        const netSign = entry.actualBet > 0 ? `+${entry.actualBet.toLocaleString()}` : entry.actualBet.toLocaleString();
        tooltip += ` ｜ 净对冲实投: ${netSign}`;
      }
      if (website) tooltip += ` ｜ 网站帐号实投／挂单，${website.observedAt ? "最后成功同步：" + new Date(website.observedAt).toLocaleTimeString() : "尚未核实"}${website.actualUnverified ? "，本次读取待核对" : ""}；各方案跟投独立计算`;
      entry.tooltip = tooltip;

      // 独赢/位置进度不一致智能拆行：当 W 与 P 的实投或等待吃单进度不同时，自动拆分成独立的 W 行与 P 行，杜绝文字挤压
      const isWpPlay = typeof FollowRules !== 'undefined' && typeof FollowRules.basePlay === 'function' ? FollowRules.basePlay(entry.play) === "WP" : String(entry.play || "").toUpperCase().includes("WP");
      const hasSplitProgress = isWpPlay && website && (
        (website.actual.length === 2 && website.actual[0] !== website.actual[1]) ||
        (website.pending !== null && website.waiting && website.waiting.length === 2 && website.waiting[0] !== website.waiting[1])
      );

      if (hasSplitProgress) {
        const wActual = website.actual[0];
        const pActual = website.actual[1];
        const wWaiting = website.waiting && website.waiting[0] !== null ? website.waiting[0] : (typeof FollowRules !== 'undefined' && FollowRules.isInRunningPlay(entry.play) ? null : 0);
        const pWaiting = website.waiting && website.waiting[1] !== null ? website.waiting[1] : (typeof FollowRules !== 'undefined' && FollowRules.isInRunningPlay(entry.play) ? null : 0);

        const playW = typeof FollowRules !== 'undefined' && typeof FollowRules.phasePlay === 'function' ? FollowRules.phasePlay(entry.play, "W") : "W";
        const playP = typeof FollowRules !== 'undefined' && typeof FollowRules.phasePlay === 'function' ? FollowRules.phasePlay(entry.play, "P") : "P";

        const entryW = {
          ...entry,
          play: playW,
          actualBet: wActual,
          pending: wWaiting !== null ? wWaiting : 0,
          _websiteActualText: undefined,
          _websitePendingText: undefined,
          tooltip: entry.tooltip ? entry.tooltip.replace(/\bWP\b/g, "W") : "",
        };

        const entryP = {
          ...entry,
          play: playP,
          actualBet: pActual,
          pending: pWaiting !== null ? pWaiting : 0,
          _websiteActualText: undefined,
          _websitePendingText: undefined,
          tooltip: entry.tooltip ? entry.tooltip.replace(/\bWP\b/g, "P") : "",
        };

        list.push(entryW, entryP);
        return;
      }

      list.push(entry);
    });
    if (typeof compareUnsettledItems === "function") {
      list.sort(compareUnsettledItems);
    }
    return list;
  }

  return {
    wp: finalizeList(wpMap),
    qpq: finalizeList(qpqMap)
  };
}

// 动态渲染跟单账号卡片标签切换栏
function renderFollowAccountCards() {
  if (typeof document === "undefined") return;
  const container = document.getElementById("follow-account-cards-bar");
  if (!container) return;

  const accounts = getFollowAccountsSummary();
  if (!accounts || accounts.length === 0) {
    container.innerHTML = "";
    currentActiveFollowAccount = "";
    currentActiveFollowOrigin = "";
    return;
  }

  let active = findFollowAccountSummary(currentActiveFollowAccount);
  const selectionChanged = !active;
  if (!active) {
    active = accounts[0];
    currentActiveFollowAccount = active.account;
    currentActiveFollowOrigin = active.origin;
    currentActivePlanName = active.plans[0];
  }
  currentActiveFollowOrigin = active.origin;

  container.innerHTML = accounts.map((acc) => {
    const isActive = acc.key === active.key;
    const site = accounts.some(other => other.account === acc.account && other.origin !== acc.origin)
      ? `<span class="card-account-site">${escapeHtml(acc.origin)}</span>` : "";
    return `
      <div class="follow-account-card ${isActive ? "active" : ""}" data-account="${escapeHtml(acc.account)}" data-origin="${escapeHtml(acc.origin)}" title="跟单账号: ${escapeHtml(acc.account)} ｜ ${escapeHtml(acc.origin)} (点击查看真实投注)">
        <span class="card-account-name">${escapeHtml(acc.account)}</span>
        ${site}
      </div>
    `;
  }).join("");

  if (typeof container.querySelectorAll === "function") {
    container.querySelectorAll(".follow-account-card").forEach((card) => {
      card.addEventListener("click", () => {
        const acc = card.dataset.account;
        if (!acc) return;
        selectActiveFollowAccount({ account: acc, origin: card.dataset.origin });
      });
    });
  }
  if (selectionChanged) selectActiveFollowAccount({ account: active.account, origin: active.origin });
}

function updateFollowAccountCardsState(activeAccount) {
  if (typeof document === "undefined") return;
  const container = document.getElementById("follow-account-cards-bar");
  if (!container || typeof container.querySelectorAll !== "function") return;
  container.querySelectorAll(".follow-account-card").forEach((c) => {
    c.classList.toggle("active", c.dataset.account === activeAccount && c.dataset.origin === currentActiveFollowOrigin);
  });
}

function selectActiveFollowAccount(accountName) {
  const requested = typeof accountName === "object" && accountName ? accountName : { account: accountName };
  const accSummary = findFollowAccountSummary(requested.account, requested.origin);
  if (!accSummary) return;
  accountName = accSummary.account;
  currentActiveFollowAccount = accountName;
  currentActiveFollowOrigin = accSummary.origin;
  updateFollowAccountCardsState(accountName);

  const bannerTag = document.getElementById("banner-plan-tag");
  const bannerName = document.getElementById("banner-plan-name");
  const bannerDesc = document.getElementById("banner-plan-desc");

  if (bannerTag) bannerTag.textContent = "跟单账号";
  if (bannerName) bannerName.textContent = accountName;
  if (bannerDesc && accSummary) {
    const plansStr = accSummary.plans.join("、");
    const membersStr = accSummary.members.join("、");
    bannerDesc.textContent = `聚合方案: ${plansStr} ｜ 涵盖目标: ${membersStr} ｜ 实时对冲汇总中`;
  }

  // 联动高亮上方方案列表中对应的第一项
  if (typeof document !== "undefined") {
    const planRows = document.querySelectorAll("#demo-plan-table tbody tr");
    let matchedRow = null;
    planRows.forEach((row) => {
      const rAcc = row.dataset.account || (row.cells && row.cells[4] ? row.cells[4].textContent.trim() : "");
      const name = row.querySelector("td strong")?.textContent.trim() || row.dataset.planName;
      if (rAcc === accountName && getPlanFollowOrigin(name) === accSummary.origin && !matchedRow) {
        matchedRow = row;
      }
    });
    if (matchedRow) {
      planRows.forEach((r) => r.classList.remove("selected"));
      matchedRow.classList.add("selected");
      const strongEl = matchedRow.querySelector("td strong");
      if (strongEl) {
        currentActivePlanName = strongEl.textContent.trim();
      }
    }
  }

  renderPlanUnsettledTables(currentActivePlanName);
}

function selectActivePlanForLiveTables(planName, row) {
  currentActivePlanName = planName;
  // 记住当前选中方案：开机预热只预热这一个方案的子帐号。
  try { window.ctb988?.setActivePlan?.(planName); } catch (_) {}
  const account = (row && row.dataset && row.dataset.account)
    ? row.dataset.account
    : ((row && row.cells && row.cells[4]) ? row.cells[4].textContent.trim() : (planName === "方案三" ? "follow002" : "follow001"));

  if (account) {
    currentActiveFollowAccount = account;
    currentActiveFollowOrigin = getPlanFollowOrigin(planName);
  }
  updateFollowAccountCardsState(currentActiveFollowAccount);

  const bannerTag = document.getElementById("banner-plan-tag");
  const bannerName = document.getElementById("banner-plan-name");
  const bannerDesc = document.getElementById("banner-plan-desc");
  if (bannerTag) {
    bannerTag.textContent = "跟单账号";
  }
  if (bannerName) {
    bannerName.textContent = currentActiveFollowAccount || planName;
  }
  if (bannerDesc) {
    const accSummary = findFollowAccountSummary(currentActiveFollowAccount);
    if (accSummary) {
      const plansStr = accSummary.plans.join("、");
      const membersStr = accSummary.members.join("、");
      bannerDesc.textContent = `聚合方案: ${plansStr} ｜ 涵盖目标: ${membersStr} ｜ 实时对冲汇总中`;
    } else if (row) {
      const member = row.dataset.member || "目标会员";
      const statusText = row.querySelector(".plan-status-badge")?.textContent?.trim() || "已暂停";
      bannerDesc.textContent = `跟投目标: ${member} ｜ 跟单执行: ${account} ｜ 状态: ${statusText}`;
    }
  }
  const raceSelect = document.getElementById("banner-race-select");
  const autoRaceCb = document.getElementById("banner-auto-race-checkbox");
  if (raceSelect && !raceSelect.value) {
    // 默认显示「全部」，不再因为勾了“自动转下一场”就强制跳到 01。
    raceSelect.value = "ALL";
  }
  renderPlanUnsettledTables(planName);
}

function matchesSelectedRace(itemRace, selectedRace) {
  if (!selectedRace || selectedRace === "ALL") return true;
  const numSelected = parseInt(selectedRace, 10);
  const match = String(itemRace || "").match(/\d+/);
  if (!match) return false;
  return parseInt(match[0], 10) === numSelected;
}

function parseRaceNumber(raceStr) {
  const match = String(raceStr || "").match(/\d+/);
  return match ? parseInt(match[0], 10) : 999;
}

function parseHorseCombinationNumbers(horseStr) {
  const matches = String(horseStr || "").match(/\d+/g);
  return matches ? matches.map((n) => parseInt(n, 10)) : [];
}

function compareUnsettledItems(a, b) {
  // 0. 走地单自动置顶，方便开闸后第一时间盯盘
  const isLiveA = (typeof FollowRules !== "undefined" && typeof FollowRules.isInRunningPlay === "function")
    ? FollowRules.isInRunningPlay(a && a.play)
    : String((a && a.play) || "").includes("走地");
  const isLiveB = (typeof FollowRules !== "undefined" && typeof FollowRules.isInRunningPlay === "function")
    ? FollowRules.isInRunningPlay(b && b.play)
    : String((b && b.play) || "").includes("走地");
  if (isLiveA !== isLiveB) return isLiveA ? -1 : 1;

  // 1. 场次按自然数字升序排列（R1 < R2 < ... < R9 < R10 < R11）
  const rA = parseRaceNumber(a && a.race);
  const rB = parseRaceNumber(b && b.race);
  if (rA !== rB) return rA - rB;

  // 2. 赛事范围隔离（香港归香港，新加坡归新加坡：同场内香港本地赛事先于香港(新)海外赛事）
  const isSgA = Boolean(
    (a && a.oddsRegion === "SG") ||
    /新|SG|新加坡|克兰芝/i.test(String((a && a.event) || "")) ||
    (typeof formatEventScopeName === "function" && /新|新加坡|克兰芝/i.test(formatEventScopeName(a && a.venue, a && a.event)))
  );
  const isSgB = Boolean(
    (b && b.oddsRegion === "SG") ||
    /新|SG|新加坡|克兰芝/i.test(String((b && b.event) || "")) ||
    (typeof formatEventScopeName === "function" && /新|新加坡|克兰芝/i.test(formatEventScopeName(b && b.venue, b && b.event)))
  );
  if (isSgA !== isSgB) {
    return isSgA ? 1 : -1;
  }

  // 2.5 Q（连赢）整体排在 QP/PQ（位置连赢）之前，再分别按马号组合排序。
  //     只对 Q/QP 这一对玩法生效，W/P 表原有顺序（按马号，再 WP<W<P）不受影响。
  const pairPlayRank = (value) => {
    const play = String((value && value.play) || "").toUpperCase();
    if (play === "Q") return 0;
    if (play === "QP" || play === "PQ") return 1;
    return null;
  };
  const pairA = pairPlayRank(a);
  const pairB = pairPlayRank(b);
  if (pairA !== null && pairB !== null && pairA !== pairB) return pairA - pairB;

  // 3. 马号/马组合按纯数字序列升序排列（如 1&5 < 2&5；去除括号后 ( 1 & 5 ) 与 1 & 5 视为同一组合抱团排列）
  const numsA = parseHorseCombinationNumbers(a && a.horse);
  const numsB = parseHorseCombinationNumbers(b && b.horse);
  const maxLen = Math.max(numsA.length, numsB.length);
  for (let i = 0; i < maxLen; i++) {
    const valA = numsA[i] !== undefined ? numsA[i] : 999;
    const valB = numsB[i] !== undefined ? numsB[i] : 999;
    if (valA !== valB) return valA - valB;
  }

  // 4. 玩法顺序：先 Q 后 QP（WP表：WP < W < P；Q/QP表：Q < QP/PQ）
  const playOrder = {
    WP: 1, W: 2, P: 3,
    Q: 1, QP: 2, PQ: 2
  };
  const pA = playOrder[String((a && a.play) || "").toUpperCase()] || 9;
  const pB = playOrder[String((b && b.play) || "").toUpperCase()] || 9;
  if (pA !== pB) return pA - pB;

  // 5. 完整马号字符串自然排序兜底（例如 10 与 2）
  const sA = String((a && a.horse) || "");
  const sB = String((b && b.horse) || "");
  const horseCmp = sA.localeCompare(sB, undefined, { numeric: true });
  if (horseCmp !== 0) return horseCmp;

  return 0;
}

// 场次自动转场追踪状态集合
const raceActiveSeenSet = new Set();
const raceSwitchedSettledSet = new Set();
const autoRaceContextsByPlan = new Map();

function ensureOverseasRaceOptions(items) {
  const select = document.getElementById('banner-race-select');
  if (!select?.options) return;
  const races = items.filter(item => FollowRules.isOverseasMarket(item.raceType))
    .map(item => Number(String(item.race || '').replace(/^R/i, '')))
    .filter(n => Number.isInteger(n) && n > 11 && n <= 99);
  const maximum = Math.max(11, ...races);
  for (let race = 12; race <= maximum; race++) {
    if (Array.from(select.options).some(option => option.value === String(race))) continue;
    const option = document.createElement('option');
    option.value = String(race); option.textContent = String(race); select.appendChild(option);
  }
}

function checkAndAdvanceAutoRace(snapshot, planName) {
  const visiblePlan = typeof currentActivePlanName !== "undefined" ? currentActivePlanName : "";
  const targetPlan = planName || visiblePlan;
  if (!targetPlan || (visiblePlan && targetPlan !== visiblePlan)) return false;
  const raceSelect = document.getElementById("banner-race-select");
  const autoRaceCb = document.getElementById("banner-auto-race-checkbox");
  if (!raceSelect || !autoRaceCb || !autoRaceCb.checked) return false;
  const currentVal = raceSelect.value;
  if (!currentVal || currentVal === "ALL") return false;

  const currNum = parseInt(currentVal, 10);
  const detailRows = Array.isArray(snapshot && snapshot.detailRows) ? snapshot.detailRows : [];
  if (typeof ensureOverseasRaceOptions === 'function') ensureOverseasRaceOptions(detailRows.filter(Boolean));
  const raceLimit = Math.max(11, ...detailRows.filter(row => row && /^[1-9]\d*H$/.test(row.raceType || '') && row.raceType !== '3H')
    .map(row => Number(String(row.race || '').replace(/^R/i, ''))).filter(n => Number.isInteger(n) && n <= 99));
  if (isNaN(currNum) || currNum < 1 || currNum > raceLimit) return false;
  const identity = JSON.stringify([targetPlan, snapshot?.memberCode || "", new Date().toDateString()]);
  let context = autoRaceContextsByPlan.get(targetPlan);
  if (!context || context.identity !== identity) {
    for (const key of context?.keys || []) {
      raceActiveSeenSet.delete(key);
      raceSwitchedSettledSet.delete(key);
    }
    context = { identity, scopes: [], keys: new Set() };
    autoRaceContextsByPlan.set(targetPlan, context);
  }
  const rowScope = row => {
    let date = String(row.date || row.raceDate || snapshot?.date || snapshot?.raceDate || "").trim();
    const iso = date.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
    const european = date.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    if (iso) date = `${iso[3].padStart(2, "0")}-${iso[2].padStart(2, "0")}-${iso[1]}`;
    else if (european) date = `${european[1].padStart(2, "0")}-${european[2].padStart(2, "0")}-${european[3]}`;
    return JSON.stringify([date, row.raceType || row.oddsRegion || "", row.venue || row.location || ""]);
  };
  // An empty, valid scan retains the last meeting context for disappearance-driven advance.
  if (detailRows.length) context.scopes = [...new Set(detailRows.filter(Boolean).map(rowScope))];
  else if (snapshot?.date || snapshot?.raceDate) {
    const emptyScope = JSON.parse(rowScope(snapshot));
    context.scopes = context.scopes.length ? context.scopes.map(scope => {
      const previousScope = JSON.parse(scope);
      return JSON.stringify([emptyScope[0], emptyScope[1] || previousScope[1], emptyScope[2] || previousScope[2]]);
    }) : [JSON.stringify(emptyScope)];
  }
  const raceKey = (scope, race) => JSON.stringify([identity, scope, race]);
  const remember = (set, key) => { set.add(key); context.keys.add(key); };
  const currentRows = detailRows.filter(row => row && matchesSelectedRace(row.race, String(currNum)));
  const currentScopes = currentRows.length ? [...new Set(currentRows.map(rowScope))] : context.scopes;
  const currentKeys = currentScopes.map(scope => raceKey(scope, currNum));

  // 1. 智能识别当前活跃场次并自动对准（当用户未手动强选指定场次、且当前场次落后于活跃场次时）
  const isManuallySelected = Boolean(raceSelect.dataset && raceSelect.dataset.userManuallySelected === "true");
  if (!isManuallySelected) {
    const unsettledRaces = [];
    const settledRaces = [];
    detailRows.forEach((r) => {
      if (!r) return;
      const m = String(r.race || "").match(/\d+/);
      if (!m) return;
      const rNum = parseInt(m[0], 10);
      if (rNum >= 1 && rNum <= raceLimit) {
        if (r.section === "unsettled") unsettledRaces.push(rNum);
        else if (r.section === "settled") settledRaces.push(rNum);
      }
    });

    let detectedTarget = null;
    let alignReason = "";
    if (unsettledRaces.length > 0) {
      // 细节确认一：存在未结算注单时，自动定位到最先开跑的那一场（取最小值）
      detectedTarget = unsettledRaces.reduce((a, b) => (b < a ? b : a), unsettledRaces[0]);
      alignReason = `检测到第 ${String(detectedTarget).padStart(2, "0")} 场存在进行中注单`;
    } else if (settledRaces.length > 0) {
      // 细节确认二：无未结算但有已结算时，取最新结算场次 + 1（上限11）
      const maxSettled = settledRaces.reduce((a, b) => (b > a ? b : a), settledRaces[0]);
      if (maxSettled < raceLimit) {
        detectedTarget = maxSettled + 1;
        alignReason = `检测到上一场（第 ${String(maxSettled).padStart(2, "0")} 场）已结算完成`;
      }
    }

    if (detectedTarget !== null && detectedTarget > currNum) {
      for (let i = 1; i < detectedTarget; i++) {
        for (const scope of context.scopes) remember(raceSwitchedSettledSet, raceKey(scope, i));
      }
      const targetVal = String(detectedTarget).padStart(2, "0");
      raceSelect.value = targetVal;
      if (typeof demoMessage === "function") {
        demoMessage(`[自动对齐] ${alignReason}，已自动对准第 ${targetVal} 场。`, "status-green");
      }
      if (typeof renderPlanUnsettledTables === "function") {
        renderPlanUnsettledTables(typeof currentActivePlanName !== "undefined" ? currentActivePlanName : undefined);
      }
      return targetVal;
    }
  }

  // 2. 正常场次结算自动推进（01 -> 02 -> 03 ... -> 11）
  if (currNum >= raceLimit) return false;

  const hasUnsettledInCurrentRace = detailRows.some((r) => r && r.section === "unsettled" && matchesSelectedRace(r.race, String(currNum)));
  const hasSettledInCurrentRace = detailRows.some((r) => r && r.section === "settled" && matchesSelectedRace(r.race, String(currNum)));

  if (hasUnsettledInCurrentRace) {
    for (const row of currentRows.filter(row => row.section === "unsettled")) {
      remember(raceActiveSeenSet, raceKey(rowScope(row), currNum));
    }
    return false;
  }

  // User policy: an observed race's tickets disappearing also advances the display.
  const eligibleKeys = hasSettledInCurrentRace
    ? currentRows.filter(row => row.section === "settled").map(row => raceKey(rowScope(row), currNum))
    : currentKeys.filter(key => raceActiveSeenSet.has(key));
  if (!hasUnsettledInCurrentRace && eligibleKeys.some(key => !raceSwitchedSettledSet.has(key))) {
    for (const key of eligibleKeys) remember(raceSwitchedSettledSet, key);
    const nextNum = currNum + 1;
    const nextVal = String(nextNum).padStart(2, "0");
    raceSelect.value = nextVal;
    if (typeof demoMessage === "function") {
      const reason = hasSettledInCurrentRace ? "已完成结算" : "未结算注单已消失";
      demoMessage(`[自动转场] 第 ${String(currNum).padStart(2, "0")} 场${reason}，已自动转入第 ${nextVal} 场。`, "status-green");
    }
    if (typeof renderPlanUnsettledTables === "function") {
      renderPlanUnsettledTables(typeof currentActivePlanName !== "undefined" ? currentActivePlanName : undefined);
    }
    return nextVal;
  }
  return false;
}

// 新注单与加注注单【票数】单元格边框闪烁追踪管理（底色完全不变）
const flashingTicketsMap = new Map();
const lastSeenTicketsMapByPlan = {};

function getUnsettledItemKey(item) {
  if (!item) return "";
  return `${item.event || ""}_${item.venue || ""}_${item.race || ""}_${item.play || ""}_${item.horse || ""}`;
}

function updateUnsettledTableBody(tbody, html) {
  // Parse off-screen, retaining the visible rows and cells for unchanged keys.
  const nextBody = document.createElement("tbody");
  nextBody.innerHTML = html;
  const previous = new Map(Array.from(tbody.children).map(row => [row.dataset.rowKey || "empty", row]));
  const kept = new Set();
  const updateAttributes = (current, next) => {
    for (const attr of Array.from(current.attributes)) {
      if (!next.hasAttribute(attr.name)) current.removeAttribute(attr.name);
    }
    for (const attr of Array.from(next.attributes)) {
      if (current.getAttribute(attr.name) !== attr.value) current.setAttribute(attr.name, attr.value);
    }
  };
  Array.from(nextBody.children).forEach((nextRow, index) => {
    const key = nextRow.dataset.rowKey || "empty";
    let row = previous.get(key);
    if (!row || row.cells.length !== nextRow.cells.length) {
      row = nextRow;
    } else {
      updateAttributes(row, nextRow);
      Array.from(nextRow.cells).forEach((nextCell, cellIndex) => {
        const cell = row.cells[cellIndex];
        if (nextCell.dataset.flashUntil && nextCell.dataset.flashUntil !== cell.dataset.flashUntil) {
          // Restart only a genuine new/additional source stake's border cue.
          cell.style.animation = "none";
          void cell.offsetWidth;
        }
        updateAttributes(cell, nextCell);
        if (nextCell.children.length > 0 || cell.children.length > 0) {
          if (cell.innerHTML !== nextCell.innerHTML) cell.innerHTML = nextCell.innerHTML;
        } else if (cell.textContent !== nextCell.textContent) {
          cell.textContent = nextCell.textContent;
        }
      });
    }
    if (tbody.children[index] !== row) tbody.insertBefore(row, tbody.children[index] || null);
    kept.add(row);
  });
  for (const row of Array.from(tbody.children)) {
    if (!kept.has(row)) row.remove();
  }
}

function formatTicketCell(val) {
  if (val === null || val === undefined || val === "") {
    return { color: "#94a3b8", text: "0", weight: "normal" };
  }
  const num = Math.trunc(Number(String(val).replace(/,/g, "")) || 0);
  if (num > 0) {
    return { color: "#0000ff", text: num.toLocaleString(), weight: "500" };
  } else if (num < 0) {
    return { color: "#b77903", text: `-${Math.abs(num).toLocaleString()}`, weight: "500" };
  } else {
    return { color: "#94a3b8", text: "0", weight: "normal" };
  }
}

function formatWholeText(value) {
  // 列表只显示整数：像 "W 49. 98 / P 3. 50" 这种网站文本也去掉小数部分。
  return String(value == null ? "" : value).replace(/-?\d[\d,]*(?:\.\s*\d+)?/g, (match) => {
    const number = Number(match.replace(/[,\s]/g, ""));
    return Number.isFinite(number) ? String(Math.trunc(number)) : match;
  });
}

function formatNumberCell(val) {
  const num = Math.trunc(Number(val || 0));
  if (num > 0) {
    return { color: "#0000ff", text: num.toLocaleString(), weight: "500" };
  } else if (num < 0) {
    return { color: "#b77903", text: `-${Math.abs(num).toLocaleString()}`, weight: "500" };
  } else {
    return { color: "#94a3b8", text: "0", weight: "normal" };
  }
}

function formatPendingCell(val) {
  const num = Math.trunc(Number(val || 0));
  if (num !== 0) {
    return { color: "#0f172a", text: num.toLocaleString(), weight: "500" };
  } else {
    return { color: "#94a3b8", text: "0", weight: "normal" };
  }
}

// WP 表走地筛选模式：all（全部）| normal（仅普通）| live（仅走地）
let wpLiveFilterMode = "all";

function formatPlayBadgeHtml(displayPlay, isLive) {
  if (!isLive) return escapeHtml(displayPlay);
  const upper = String(displayPlay || "").toUpperCase();
  const badgeCls = (upper.startsWith("WP") || upper.includes("独赢/位置"))
    ? "play-live-badge-wp"
    : (upper.startsWith("P") || upper.includes("位置"))
    ? "play-live-badge-p"
    : "play-live-badge-w";
  return `<span class="play-live-badge ${badgeCls}">${escapeHtml(displayPlay)}</span>`;
}

function updateWpLiveFilterUi(totalCount, normalCount, liveCount) {
  const groupEl = document.getElementById("wp-live-filter-group");
  if (!groupEl) return;
  const labels = {
    all: `全部(${totalCount})`,
    normal: `普通(${normalCount})`,
    live: `走地(${liveCount})`,
  };
  groupEl.querySelectorAll(".wp-live-filter-btn").forEach((btn) => {
    const mode = btn.dataset.wpFilter || "all";
    btn.classList.toggle("active", mode === wpLiveFilterMode);
    if (mode === "live") btn.classList.toggle("has-live", liveCount > 0);
    if (labels[mode] && btn.textContent !== labels[mode]) btn.textContent = labels[mode];
  });
}

(function initWpLiveFilterControls() {
  const groupEl = document.getElementById("wp-live-filter-group");
  if (!groupEl || groupEl.dataset.bound === "1") return;
  groupEl.dataset.bound = "1";
  groupEl.addEventListener("click", (ev) => {
    const btn = ev.target && ev.target.closest ? ev.target.closest(".wp-live-filter-btn") : null;
    if (!btn) return;
    const nextMode = btn.dataset.wpFilter || "all";
    if (nextMode === wpLiveFilterMode) return;
    wpLiveFilterMode = nextMode;
    renderPlanUnsettledTables(typeof currentActivePlanName !== "undefined" ? currentActivePlanName : undefined);
  });
})();

function renderPlanUnsettledTables(planName) {
  let data = null;
  if (currentActiveFollowAccount && typeof aggregateUnsettledDataForAccount === "function") {
    data = aggregateUnsettledDataForAccount(currentActiveFollowAccount);
  } else {
    data = livePlanUnsettledData[planName] || { wp: [], qpq: [] };
  }
  const wpTbody = document.getElementById("live-unsettled-wp-tbody");
  const qpqTbody = document.getElementById("live-unsettled-qpq-tbody");
  const wpCountEl = document.getElementById("wp-table-count");
  const qpqCountEl = document.getElementById("qpq-table-count");
  const raceSelect = document.getElementById("banner-race-select");
  if (typeof ensureOverseasRaceOptions === 'function') ensureOverseasRaceOptions([...(data.wp || []), ...(data.qpq || [])]);
  const selectedRace = raceSelect ? raceSelect.value : "ALL";

  const allWpList = (data.wp || []).filter((item) => FollowRules.isInRunningPlay(item.play) || matchesSelectedRace(item.race, selectedRace)).sort(compareUnsettledItems);
  const liveWpCount = allWpList.filter((item) => FollowRules.isInRunningPlay(item.play)).length;
  const normalWpCount = allWpList.length - liveWpCount;
  updateWpLiveFilterUi(allWpList.length, normalWpCount, liveWpCount);
  const wpList = wpLiveFilterMode === "live"
    ? allWpList.filter((item) => FollowRules.isInRunningPlay(item.play))
    : wpLiveFilterMode === "normal"
    ? allWpList.filter((item) => !FollowRules.isInRunningPlay(item.play))
    : allWpList;
  const qpqList = (data.qpq || []).filter((item) => matchesSelectedRace(item.race, selectedRace)).sort(compareUnsettledItems);

  if (wpTbody) {
    if (wpCountEl) {
      if (liveWpCount > 0) {
        wpCountEl.innerHTML = `普通 ${normalWpCount} · <span class="wp-live-count-accent">走地 ${liveWpCount}</span>`;
      } else {
        wpCountEl.textContent = `共 ${allWpList.length} 笔`;
      }
    }
    if (!wpList || wpList.length === 0) {
      const modeText = wpLiveFilterMode === "live" ? "走地" : wpLiveFilterMode === "normal" ? "普通独赢/位置" : "独赢/位置";
      const emptyMsg = selectedRace !== "ALL"
        ? `第 ${selectedRace} 场暂无${modeText}未结算注单`
        : `暂无${modeText}未结算注单`;
      updateUnsettledTableBody(wpTbody, `<tr><td colspan="11" class="live-empty-cell">${emptyMsg}</td></tr>`);
    } else {
      updateUnsettledTableBody(wpTbody, wpList.map((item, idx) => {
        const dir = item.direction || getPlanBetDirection(planName, item.venue, item.play);
        const dirColor = (dir === "反向" || dir === "反打") ? "#dc2626" : "#0f172a";

        const isLiveRow = FollowRules.isInRunningPlay(item.play);
        const ticketInfo = formatTicketCell(item.tickets);
        const shouldInfo = formatNumberCell(item.shouldBet);
        const actualInfo = item._ledgerReady === false
          ? { text: "待恢复", weight: "600", color: "#f59e0b" }
          : item._identityMismatch
          ? { text: "待核对", className: "pill-badge pill-orange text-unverified" }
          : item._websiteActualText ? { text: item._websiteActualText, weight: "normal", color: "#0f172a" } : formatNumberCell(item.actualBet || 0);
        // User-confirmed product behavior: in-running has no working EAT queue.
        const pendingInfo = isLiveRow ? { text: "不适用", weight: "normal", color: "#94a3b8" }
          : item._identityMismatch ? { text: "待核对", className: "pill-badge pill-orange text-unverified" }
          : item._websitePendingText ? { text: item._websitePendingText, weight: "normal", color: "#0f172a" } : formatPendingCell(item.pending || 0);

        const ticketText = ticketInfo.text;
        const shouldText = shouldInfo.text;
        const actualText = actualInfo.text;
        const pendingText = pendingInfo.text;

        const actualVal = Number(item.actualBet || 0);
        let rowClass = "row-actual-zero row-tickets-zero";
        if (actualVal > 0) {
          rowClass = "row-actual-positive row-tickets-positive";
        } else if (actualVal < 0) {
          rowClass = "row-actual-negative row-tickets-negative";
        }
        if (isLiveRow) {
          rowClass += " row-live-inrunning";
        }

        const rawPlay = String(item.play || "W").toUpperCase();
        const displayPlay = rawPlay === "PQ" ? "QP" : rawPlay;
        const playCellHtml = formatPlayBadgeHtml(displayPlay, isLiveRow);
        const displayRace = item.race ? String(item.race).replace(/^R/i, "") : "-";
        const tipAttr = item.tooltip ? ` title="${escapeHtml(item.tooltip)}"` : "";
        const eventName = formatEventScopeName(item.venue, item.event, item.raceType);
        const isSg = /新|新加坡|克兰芝/i.test(eventName) || /新加坡|克兰芝/i.test(String(item.venue || ""));
        const eventClass = isSg ? "col-event cell-sg-red" : "col-event";

        const itemKey = getUnsettledItemKey(item);
        const isFlashing = flashingTicketsMap.has(itemKey) && flashingTicketsMap.get(itemKey) > Date.now();
        const flashStyle = isFlashing ? " animation: ticketBorderFlash 2s cubic-bezier(0.4, 0, 0.2, 1) 4 forwards;" : "";

        return `
        <tr class="${rowClass}" data-row-key="${escapeHtml(JSON.stringify([item.raceDate || item.date || "", item.raceType || "", itemKey]))}">
          <td class="col-seq" style="text-align:center; color:#64748b;">${idx + 1}</td>
          <td class="${eventClass}" style="text-align:center;">${escapeHtml(eventName)}</td>
          <td class="col-venue" style="text-align:center;">${escapeHtml(item.venue || "-")}</td>
          <td class="col-race" style="text-align:center;">${escapeHtml(displayRace)}</td>
          <td class="col-play" style="text-align:center; font-weight:normal; color:#1e293b;">${playCellHtml}</td>
          <td class="col-horse" style="text-align:center;"${tipAttr}>${escapeHtml(String(item.horse || "-"))}</td>
          <td class="col-tickets col-num" style="text-align:center; font-weight:${ticketInfo.weight}; color:${ticketInfo.color};${flashStyle}" data-flash-until="${isFlashing ? flashingTicketsMap.get(itemKey) : ""}"${tipAttr}>${ticketText}</td>
          <td class="col-should col-num" style="text-align:center; font-weight:${shouldInfo.weight}; color:${shouldInfo.color};"${tipAttr}>${shouldText}</td>
          <td class="col-actual col-num" style="text-align:center; font-weight:${actualInfo.weight}; color:${actualInfo.color};"${tipAttr}>${actualText}</td>
          <td class="col-pending col-num" style="text-align:center; font-weight:${pendingInfo.weight}; color:${pendingInfo.color};"${tipAttr}>${pendingText}</td>
          <td class="col-direction" style="text-align:center; font-weight:normal; color:${dirColor};">${escapeHtml(dir)}</td>
        </tr>
      `;}).join(""));
    }
  }

  if (qpqTbody) {
    if (!qpqList || qpqList.length === 0) {
      const emptyMsg = selectedRace !== "ALL"
        ? `第 ${selectedRace} 场暂无连赢/位置连赢未结算注单`
        : "暂无连赢/位置连赢未结算注单";
      updateUnsettledTableBody(qpqTbody, `<tr><td colspan="11" class="live-empty-cell">${emptyMsg}</td></tr>`);
      if (qpqCountEl) qpqCountEl.textContent = "共 0 笔";
    } else {
      if (qpqCountEl) qpqCountEl.textContent = `共 ${qpqList.length} 笔`;
      updateUnsettledTableBody(qpqTbody, qpqList.map((item, idx) => {
        const dir = item.direction || getPlanBetDirection(planName, item.venue, item.play);
        const dirColor = (dir === "反向" || dir === "反打") ? "#dc2626" : "#0f172a";




        const ticketInfo = formatTicketCell(item.tickets);
        const shouldInfo = formatNumberCell(item.shouldBet);
        const actualInfo = item._ledgerReady === false
          ? { text: "待恢复", weight: "600", color: "#f59e0b" }
          : item._identityMismatch
          ? { text: "待核对", className: "pill-badge pill-orange text-unverified" }
          : item._websiteActualText ? { text: item._websiteActualText, weight: "normal", color: "#0f172a" } : formatNumberCell(item.actualBet || 0);
        const pendingInfo = item._identityMismatch
          ? { text: "待核对", className: "pill-badge pill-orange text-unverified" }
          : item._websitePendingText ? { text: item._websitePendingText, weight: "normal", color: "#0f172a" } : formatPendingCell(item.pending || 0);

        const ticketText = ticketInfo.text;
        const shouldText = shouldInfo.text;
        const actualText = actualInfo.text;
        const pendingText = pendingInfo.text;

        const actualVal = Number(item.actualBet || 0);
        let rowClass = "row-actual-zero row-tickets-zero";
        if (actualVal > 0) {
          rowClass = "row-actual-positive row-tickets-positive";
        } else if (actualVal < 0) {
          rowClass = "row-actual-negative row-tickets-negative";
        }

        const rawPlay = String(item.play || "Q").toUpperCase();
        const displayPlay = rawPlay === "PQ" ? "QP" : rawPlay;
        const displayRace = item.race ? String(item.race).replace(/^R/i, "") : "-";
        const rawHorse = String(item.horse || "-");
        let displayHorse = rawHorse;
        if (displayPlay === "QP" && rawHorse !== "-" && rawHorse.trim() !== "") {
          const trimmed = rawHorse.trim();
          displayHorse = trimmed.startsWith("(") && trimmed.endsWith(")") ? trimmed : `(${trimmed})`;
        }
        const tipAttr = item.tooltip ? ` title="${escapeHtml(item.tooltip)}"` : "";
        const eventName = formatEventScopeName(item.venue, item.event, item.raceType);
        const isSg = /新|新加坡|克兰芝/i.test(eventName) || /新加坡|克兰芝/i.test(String(item.venue || ""));
        const eventClass = isSg ? "col-event cell-sg-red" : "col-event";

        const itemKey = getUnsettledItemKey(item);
        const isFlashing = flashingTicketsMap.has(itemKey) && flashingTicketsMap.get(itemKey) > Date.now();
        const flashStyle = isFlashing ? " animation: ticketBorderFlash 2s cubic-bezier(0.4, 0, 0.2, 1) 4 forwards;" : "";

        return `
        <tr class="${rowClass}" data-row-key="${escapeHtml(JSON.stringify([item.raceDate || item.date || "", item.raceType || "", itemKey]))}">
          <td class="col-seq" style="text-align:center; color:#64748b;">${idx + 1}</td>
          <td class="${eventClass}" style="text-align:center;">${escapeHtml(eventName)}</td>
          <td class="col-venue" style="text-align:center;">${escapeHtml(item.venue || "-")}</td>
          <td class="col-race" style="text-align:center;">${escapeHtml(displayRace)}</td>
          <td class="col-play" style="text-align:center; font-weight:normal; color:#1e293b;">${escapeHtml(displayPlay)}</td>
          <td class="col-horse" style="text-align:center;"${tipAttr}>${escapeHtml(displayHorse)}</td>
          <td class="col-tickets col-num" style="text-align:center; font-weight:${ticketInfo.weight}; color:${ticketInfo.color};${flashStyle}" data-flash-until="${isFlashing ? flashingTicketsMap.get(itemKey) : ""}"${tipAttr}>${ticketText}</td>
          <td class="col-should col-num" style="text-align:center; font-weight:${shouldInfo.weight}; color:${shouldInfo.color};"${tipAttr}>${shouldText}</td>
          <td class="col-actual col-num" style="text-align:center; font-weight:${actualInfo.weight}; color:${actualInfo.color};"${tipAttr}>${actualText}</td>
          <td class="col-pending col-num" style="text-align:center; font-weight:${pendingInfo.weight}; color:${pendingInfo.color};"${tipAttr}>${pendingText}</td>
          <td class="col-direction" style="text-align:center; font-weight:normal; color:${dirColor};">${escapeHtml(dir)}</td>
        </tr>
      `;}).join(""));
    }
  }
}

function addSimulatedUnsettledOrder(planName, sim, followAmt) {
  if (!livePlanUnsettledData[planName]) {
    livePlanUnsettledData[planName] = { wp: [], qpq: [] };
  }
  const parts = (sim.race || "跑马地 R1").split(" ");
  const venue = parts[0] || "跑马地";
  const race = parts[1] || "R1";
  const isQPQ = sim.play.includes("连赢") || sim.play.includes("Q");
  let playType = "W";
  if (isQPQ) {
    playType = (sim.play.includes("位置连赢") || sim.play.includes("PQ") || sim.play.includes("QP")) ? "QP" : "Q";
  } else if (sim.play.includes("独赢/位置") || sim.play.includes("WP")) {
    playType = "WP";
  } else if (sim.play.includes("位置") || sim.play === "P") {
    playType = "P";
  } else {
    playType = "W";
  }
  const horseNum = (sim.horse || "-").replace(/号马|号/g, "").trim();
  const targetList = isQPQ ? livePlanUnsettledData[planName].qpq : livePlanUnsettledData[planName].wp;

  const eventScope = formatEventScopeName(venue, sim.race);
  const incTickets = Number(sim.targetAmt || 1000);
  const incBet = Number(followAmt || 1000);
  const baseDir = getPlanBetDirection(planName, venue, playType);
  const dir = baseDir;

  // 匹配是否已存在同一马号组合 (venue, race, play, horse)
  const existing = targetList.find((item) =>
    item.simulationOnly === true && item.venue === venue && item.race === race && item.play === playType && String(item.horse) === String(horseNum)
  );

  if (existing) {
    // 票数累计叠加更新
    const prevTickets = Number(existing.tickets || 0);
    existing.tickets = Number(existing.tickets || 0) + incTickets;
    existing.direction = baseDir;
    // 加注时（绝对值增加）触发【票数】边框闪烁
    if (typeof flashingTicketsMap !== "undefined" && flashingTicketsMap && Math.abs(existing.tickets) > Math.abs(prevTickets) && Math.abs(existing.tickets) > 0) {
      const flashKey = typeof getUnsettledItemKey === "function" ? getUnsettledItemKey(existing) : `${existing.event || ""}_${existing.venue || ""}_${existing.race || ""}_${existing.play || ""}_${existing.horse || ""}`;
      flashingTicketsMap.set(flashKey, Date.now() + 8000);
    }
    // 应投与实投同步更新下注
    existing.shouldBet = Number(existing.shouldBet || 0) + incBet;
    if (sim.success) {
      existing.actualBet = Number(existing.actualBet || 0) + incBet;
      existing.pending = Math.max(0, existing.shouldBet - existing.actualBet);
    } else {
      existing.pending = Number(existing.pending || 0) + Math.abs(incBet);
      existing.actualBet = existing.shouldBet - existing.pending;
    }
  } else {
    // 新增组合未结算注单
    const orderItem = {
      simulationOnly: true,
      event: eventScope,
      venue: venue,
      race: race,
      direction: dir,
      play: playType,
      horse: horseNum,
      tickets: incTickets,
      shouldBet: incBet,
      actualBet: sim.success ? incBet : 0,
      pending: sim.success ? 0 : Math.abs(incBet),
    };
    // 新注单触发【票数】边框闪烁
    if (typeof flashingTicketsMap !== "undefined" && flashingTicketsMap) {
      const flashKey = typeof getUnsettledItemKey === "function" ? getUnsettledItemKey(orderItem) : `${orderItem.event || ""}_${orderItem.venue || ""}_${orderItem.race || ""}_${orderItem.play || ""}_${orderItem.horse || ""}`;
      flashingTicketsMap.set(flashKey, Date.now() + 8000);
    }
    targetList.unshift(orderItem);
    if (targetList.length > 50) targetList.pop();
  }

  if (currentActivePlanName === planName) {
    renderPlanUnsettledTables(planName);
  }
}

function clearSimulationDisplay() {
  for (const data of Object.values(livePlanUnsettledData)) {
    for (const lane of ["wp", "qpq"]) {
      if (Array.isArray(data[lane])) data[lane] = data[lane].filter((item) => item.simulationOnly !== true);
    }
  }
  document.querySelectorAll("#demo-plan-table tbody tr").forEach((row) => {
    const name = row.querySelector("td strong")?.textContent.trim() || row.dataset.planName;
    const cell = row.querySelector(".col-pl");
    if (cell) paintPlanPnlCell(cell, planPnlCache(name, row));
  });
  if (currentActivePlanName) renderPlanUnsettledTables(currentActivePlanName);
}

const lastMemberHistorySnapshotByPlan = {};
const invalidRealScanTokenByPlan = new Map();
const planHistoryConsecutiveFailures = {};
const MAX_HISTORY_READ_FAILURES_BEFORE_WARNING = 3;

function isUsableHistorySnapshot(snapshot) {
  if (!snapshot || snapshot.readComplete !== true || snapshot.truncated !== false
      || !Array.isArray(snapshot.detailRows)) return false;
  if (!snapshot.detailRows.length && snapshot.emptyConfirmed !== true) return false;
  return true;
}

function reportHistoryReadFailure(planName) {
  if (typeof invalidRealScanTokenByPlan !== "undefined") {
    invalidRealScanTokenByPlan.set(planName, lastMemberHistorySnapshotByPlan[planName]?.scanToken || "");
  }
  if (typeof planHistoryConsecutiveFailures !== "undefined" && planHistoryConsecutiveFailures) {
    planHistoryConsecutiveFailures[planName] = (planHistoryConsecutiveFailures[planName] || 0) + 1;
  }
  const currentFailures = (typeof planHistoryConsecutiveFailures !== "undefined" && planHistoryConsecutiveFailures && planHistoryConsecutiveFailures[planName]) || 1;

  // 防抖缓冲优化（选项 A）：若连续失败次数未达到 3 次，视为单次网络微弱波动，后台静默重试，不变更界面绿色扫描状态
  if (typeof planHistoryConsecutiveFailures !== "undefined" && planHistoryConsecutiveFailures) {
    const maxWarnFailures = (typeof MAX_HISTORY_READ_FAILURES_BEFORE_WARNING !== "undefined") ? MAX_HISTORY_READ_FAILURES_BEFORE_WARNING : 3;
    if (currentFailures < maxWarnFailures) {
      console.log(`[${planName}] 交易记录读取偶发卡顿 (${currentFailures}/${maxWarnFailures})，后台静默缓冲重试中...`);
      return;
    }
  }

  // 连续失败达到 3 次及以上，正式亮起橙色告警并提醒用户，依然严格保留旧记录防亏损
  document.querySelectorAll("#demo-plan-table tbody tr").forEach((row) => {
    const name = row.querySelector("td strong");
    if ((name ? name.textContent.trim() : row.dataset.planName) !== planName) return;
    const btn = row.querySelector(".btn-plan-member");
    const badge = row.querySelector(".plan-status-badge");
    if (badge && btn && btn.dataset.scanning === "true") {
      badge.className = "pill-badge pill-orange plan-status-badge";
      badge.textContent = "读取失败 · 保留旧记录";
    }
  });
  if (currentMemberHistory && currentMemberHistory.planName === planName) {
    showMemberHistoryFailure("invalid_snapshot");
  }
  if (currentFailures >= 3) demoMessage(`[${planName}] 网络波动，连续 ${currentFailures} 次未读到记录，正在自动重读`, "status-orange");
}

function normalizeRaceDate(rawDate) {
  if (!rawDate || typeof rawDate !== "string") return "";
  const clean = rawDate.trim();
  if (/^\d{2}-\d{2}-\d{4}$/.test(clean)) return clean;
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(clean)) return clean.replace(/\//g, "-");
  const mYmd = clean.match(/^(\d{4})[-/](\d{2})[-/](\d{2})$/);
  if (mYmd) return `${mYmd[3]}-${mYmd[2]}-${mYmd[1]}`;
  const mParts = clean.match(/\d+/g);
  if (mParts && mParts.length === 3) {
    if (mParts[0].length === 4) {
      return `${mParts[2].padStart(2, "0")}-${mParts[1].padStart(2, "0")}-${mParts[0]}`;
    }
    return `${mParts[0].padStart(2, "0")}-${mParts[1].padStart(2, "0")}-${mParts[2]}`;
  }
  return clean;
}

const newBetSoundState = new Map();
const NEW_BET_SOUND_KEY = "ctb988_new_bet_sound";
const NEW_BET_SOUND_DEFAULT_HK_KEY = "ctb988_new_bet_sound_default_hk_v1";

function newBetSoundChoice() {
  try {
    const select = typeof document !== "undefined" ? document.getElementById("new-bet-sound-select") : null;
    if (select && select.dataset && select.dataset.soundReady === "1") {
      const v = String(select.value || "off");
      return ["double", "triple", "long", "low", "voice", "voice_hk", "oldqq", "custom"].includes(v) ? v : "off";
    }
    const saved = localStorage.getItem(NEW_BET_SOUND_KEY);
    const migrated = localStorage.getItem(NEW_BET_SOUND_DEFAULT_HK_KEY) === "1";
    if (!migrated) {
      try { localStorage.setItem(NEW_BET_SOUND_DEFAULT_HK_KEY, "1"); } catch (_) {}
      if (!saved || saved === "off" || saved === "0") return "voice_hk";
    }
    if (saved === "1") return "double";
    if (saved === "0" || saved === "off") return "off";
    return ["double", "triple", "long", "low", "voice", "voice_hk", "oldqq", "custom"].includes(saved) ? saved : "voice_hk";
  } catch (_) { return "voice_hk"; }
}

function newBetSoundEnabled() { return newBetSoundChoice() !== "off"; }

function playToneSequence(notes) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const context = playToneSequence.context || (playToneSequence.context = new AudioCtx());
    if (context.state === "suspended") { try { context.resume(); } catch (_) {} }
    const now = context.currentTime;
    for (const note of notes) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = note.type || "sine";
      oscillator.frequency.value = note.freq;
      const start = now + note.offset;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(note.gain || 0.25, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + note.duration);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(start);
      oscillator.stop(start + note.duration + 0.02);
    }
  } catch (_) {}
}

function speakNewBetAlert(lang = "zh-CN") {
  try {
    const cantonese = String(lang).toLowerCase().startsWith("zh-hk");
    const fallbackSpeak = () => {
      // Electron 在 Windows 上没有可用的 speechSynthesis：优先走主进程的系统 SAPI 语音。
      if (window.ctb988 && typeof window.ctb988.speakText === "function") {
        window.ctb988.speakText({ text: cantonese ? "有新注單" : "有新注单", lang: cantonese ? "zh-HK" : "zh-CN", repeat: 2 }).catch(() => {});
        return;
      }
      if (!("speechSynthesis" in window)) return;
      const speak = () => {
        const utterance = new SpeechSynthesisUtterance(cantonese ? "有新注單" : "有新注单");
        utterance.lang = cantonese ? "zh-HK" : "zh-CN";
        utterance.rate = 1.02;
        utterance.volume = 0.9;
        const voices = window.speechSynthesis.getVoices() || [];
        const wanted = cantonese ? ["zh-hk", "yue"] : ["zh-cn"];
        const voice = voices.find((item) => wanted.some((prefix) => String(item.lang || "").toLowerCase().replace("_", "-").startsWith(prefix)));
        if (voice) utterance.voice = voice;
        try { window.speechSynthesis.cancel(); } catch (_) {}
        for (let index = 0; index < 2; index += 1) window.speechSynthesis.speak(utterance);
      };
      if (!(window.speechSynthesis.getVoices() || []).length) {
        let spoke = false;
        const once = () => { if (spoke) return; spoke = true; try { window.speechSynthesis.onvoiceschanged = null; } catch (_) {} speak(); };
        window.speechSynthesis.onvoiceschanged = once;
        setTimeout(once, 300);
        return;
      }
      speak();
    };
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      const key = cantonese ? "zhHk" : "zhCn";
      speakNewBetAlert.cache = speakNewBetAlert.cache || {};
      let audio = speakNewBetAlert.cache[key];
      if (!audio) {
        audio = document.createElement("audio");
        audio.src = cantonese ? "../assets/voice-new-bet-zh-hk.wav" : "../assets/voice-new-bet-zh-cn.wav";
        audio.preload = "auto";
        speakNewBetAlert.cache[key] = audio;
      }
      audio.volume = 0.95;
      audio.currentTime = 0;
      const playPromise = audio.play();
      if (playPromise && typeof playPromise.catch === "function") {
        playPromise.catch(() => fallbackSpeak());
      }
      return;
    }
    fallbackSpeak();
  } catch (_) {}
}

function playCustomNewBetSound() {
  try {
    if (!playCustomNewBetSound.audio) {
      const audio = document.createElement("audio");
      audio.src = "../assets/new-bet-sound.wav";
      audio.preload = "auto";
      audio.volume = 0.9;
      playCustomNewBetSound.audio = audio;
      playCustomNewBetSound.available = false;
      audio.addEventListener("canplaythrough", () => { playCustomNewBetSound.available = true; });
      audio.addEventListener("error", () => {
        if (!playCustomNewBetSound.available) {
          const fallback = document.createElement("audio");
          fallback.src = "../assets/new-bet-sound.mp3";
          fallback.preload = "auto";
          fallback.volume = 0.9;
          fallback.addEventListener("canplaythrough", () => {
            playCustomNewBetSound.audio = fallback;
            playCustomNewBetSound.available = true;
            try { fallback.currentTime = 0; fallback.play().catch(() => {}); } catch (_) {}
          });
          playCustomNewBetSound.audio = fallback;
        }
      });
    }
    const audio = playCustomNewBetSound.audio;
    if (!playCustomNewBetSound.available) return false;
    try { audio.currentTime = 0; } catch (_) {}
    audio.play().catch(() => {});
    return true;
  } catch (_) { return false; }
}
function playNewBetSound(choice = newBetSoundChoice()) {
  if (!choice || choice === "off") return;
  if (choice === "double") {
    playToneSequence([{ freq: 880, offset: 0, duration: 0.13 }, { freq: 1180, offset: 0.18, duration: 0.15 }]);
  } else if (choice === "triple") {
    playToneSequence([{ freq: 1046, offset: 0, duration: 0.09 }, { freq: 1046, offset: 0.12, duration: 0.09 },
      { freq: 1318, offset: 0.24, duration: 0.12 }]);
  } else if (choice === "long") {
    playToneSequence([{ freq: 800, offset: 0, duration: 0.6, gain: 0.28 }]);
  } else if (choice === "low") {
    playToneSequence([{ freq: 392, offset: 0, duration: 0.22 }, { freq: 330, offset: 0.26, duration: 0.28 }]);
  } else if (choice === "oldqq") {
    playToneSequence([{ freq: 1046, type: "square", offset: 0, duration: 0.07, gain: 0.16 },
      { freq: 1046, type: "square", offset: 0.11, duration: 0.07, gain: 0.16 },
      { freq: 1046, type: "square", offset: 0.22, duration: 0.07, gain: 0.16 }]);
  } else if (choice === "custom") {
    if (!playCustomNewBetSound()) {
      playToneSequence([{ freq: 880, offset: 0, duration: 0.13 }, { freq: 1180, offset: 0.18, duration: 0.15 }]);
    }
  } else if (choice === "voice") {
    speakNewBetAlert("zh-CN");
  } else if (choice === "voice_hk") {
    speakNewBetAlert("zh-HK");
  }
}

// 新注单或同一注单追加金额时提示；首次读到快照不响（避免开软件就响）。
function observeNewBetsForSound(plan, rows) {
  const signatures = new Map();
  for (const row of rows) {
    const horses = (String(row.horse || row.combination || row.horses || "").match(/\d+/g) || []).join("-");
    const signature = [row.race, row.play, horses].join("|");
    const amount = Number(row.winAmount || 0) + Number(row.placeAmount || 0)
      + Number(row.stake || row.ticketAmount || row.total || 0);
    signatures.set(signature, (signatures.get(signature) || 0) + (Number.isFinite(amount) ? amount : 0));
  }
  const previous = newBetSoundState.get(plan);
  newBetSoundState.set(plan, signatures);
  if (!previous || !newBetSoundEnabled()) return;
  for (const signature of signatures.keys()) {
    // 只有“新出现的注单”才响；同一注单加注（金额变大）不再提示。
    if (!previous.has(signature)) { playNewBetSound(); return; }
  }
}

function initNewBetSoundToggle() {
  const select = document.getElementById("new-bet-sound-select");
  if (!select) return;
  const choice = newBetSoundChoice();
  select.value = choice;
  if (select.dataset) select.dataset.soundReady = "1";
  try { localStorage.setItem(NEW_BET_SOUND_KEY, choice); } catch (_) {}
  select.addEventListener("change", () => {
    const val = String(select.value || "off");
    try { localStorage.setItem(NEW_BET_SOUND_KEY, val); } catch (_) {}
    if (val === "off") {
      try {
        Object.values(speakNewBetAlert.cache || {}).forEach((a) => { try { a.pause(); a.currentTime = 0; } catch (_) {} });
        if (playCustomNewBetSound.audio) { playCustomNewBetSound.audio.pause(); playCustomNewBetSound.audio.currentTime = 0; }
        if (typeof window !== "undefined" && "speechSynthesis" in window) window.speechSynthesis.cancel();
      } catch (_) {}
      return;
    }
    playNewBetSound(val);
  });
}
function syncTargetMemberUnsettledToTables(snapshot, planName) {
  const targetPlan = planName || (currentMemberHistory && currentMemberHistory.planName) || currentActivePlanName;
  if (!targetPlan) return false;
  if (!isUsableHistorySnapshot(snapshot)) {
    reportHistoryReadFailure(targetPlan);
    return false;
  }
  const previousSnapshot = typeof lastMemberHistorySnapshotByPlan !== "undefined" && lastMemberHistorySnapshotByPlan[targetPlan];
  if (snapshot.scanToken && previousSnapshot?.scanToken && snapshot.receivedAt < previousSnapshot.receivedAt) return false;
  if (typeof planHistoryConsecutiveFailures !== "undefined" && planHistoryConsecutiveFailures) {
    planHistoryConsecutiveFailures[targetPlan] = 0;
  }
  if (typeof lastMemberHistorySnapshotByPlan !== "undefined" && lastMemberHistorySnapshotByPlan && snapshot) {
    lastMemberHistorySnapshotByPlan[targetPlan] = snapshot;
  }
  if (!livePlanUnsettledData[targetPlan]) {
    livePlanUnsettledData[targetPlan] = { wp: [], qpq: [] };
  }
  const rawRows = Array.isArray(snapshot && snapshot.detailRows)
    ? snapshot.detailRows.filter((row) => row && row.section === "unsettled") : [];
  if (typeof observeNewBetsForSound === "function") observeNewBetsForSound(targetPlan, rawRows);
  if (!rawRows.length) {
    if (snapshot && Array.isArray(snapshot.detailRows)) {
      livePlanUnsettledData[targetPlan].wp = [];
      livePlanUnsettledData[targetPlan].qpq = [];
      if (typeof checkAndAdvanceAutoRace === "function") {
        checkAndAdvanceAutoRace(snapshot, targetPlan);
      }
      if (typeof shouldRenderPlanUnsettled === "function" ? shouldRenderPlanUnsettled(targetPlan) : currentActivePlanName === targetPlan) {
        renderPlanUnsettledTables(targetPlan);
      }
    }
    return true;
  }
  // Q/PQ pairs are unordered: scan grouping and submission must use the same key.
  const canonicalRows = [];
  for (const row of rawRows) {
    if (!String(row.play || "").toUpperCase().includes("Q")) { canonicalRows.push(row); continue; }
    const horses = (String(row.horse || row.combination || "").match(/\d+/g) || []).map(Number);
    if (horses.length !== 2 || horses.some(horse => !Number.isSafeInteger(horse) || horse <= 0)
      || horses[0] === horses[1]) {
      reportHistoryReadFailure(targetPlan);
      return false;
    }
    const pair = horses.sort((a, b) => a - b).join("-");
    canonicalRows.push({ ...row, horse: pair, combination: pair });
  }
  const mergedRows = mergeMemberHistoryRows(canonicalRows);
  const cfg = planConfigs[targetPlan] || {};

  const newWp = [];
  const newQpq = [];
  const qpqGroups = new Map();
  const wpHorses = new Map();

  // 遍历未结算注单：Q/PQ 保持组合对冲，WP/W/P 按马匹归集独赢与位置净额
  mergedRows.forEach((row) => {
    const isSg = FollowRules.sourceMarket(row) === "3S";
    const isOverseas = FollowRules.isOverseasMarket(row.raceType);
    const eventScope = isOverseas ? "香港（海外）" : isSg ? "香港（新）" : "香港";
    const sourceDate = typeof normalizeRaceDate === "function" ? normalizeRaceDate(row.date) : (row.date || "");
    const sourceType = row.raceType || (isSg ? "3S" : "3H");
    const isHappyValley = /跑马地|快活谷|Happy Valley|HV/i.test(`${row.venue || ""} ${row.location || ""} ${row.event || ""} ${row.market || ""} ${row.raw || ""}`);
    const isShaTin = /沙田|Sha Tin|ST/i.test(`${row.venue || ""} ${row.location || ""} ${row.event || ""} ${row.market || ""} ${row.raw || ""}`);
    let venue = "跑马地";
    if (isOverseas) {
      venue = String(row.venue || row.location || "").trim();
    } else if (isHappyValley) {
      venue = "跑马地";
    } else if (isShaTin) {
      venue = "沙田";
    } else if (/克兰芝|克蘭芝|Kranji/i.test(`${row.venue || ""} ${row.location || ""}`)) {
      venue = "克兰芝";
    } else if (isSg) {
      venue = "沙田";
    } else {
      venue = "跑马地";
    }
    const race = row.race ? (String(row.race).startsWith("R") ? String(row.race) : `R${row.race}`) : "R1";
    const rawPlay = String(row.play || "").toUpperCase().trim();
    if (!["W", "P", "WP", "Q", "QP", "PQ"].includes(rawPlay) && !FollowRules.isInRunningPlay(rawPlay)
        && !/独赢|位置|连赢/.test(rawPlay)) return;
    const isQPQ = rawPlay.includes("Q") || (rawPlay.includes("连赢"));
    const horseNum = String(row.horse || row.combination || "-").replace(/号马|号/g, "").trim();
    if (!horseNum || horseNum === "-") return; // 杜绝没有马号的空壳假数据

    const isEat = String(row.direction || "").toLowerCase() === "eat" ||
                  String(row.directionRaw || "").includes("吃") ||
                  Number(row.winAmount || 0) < 0 ||
                  Number(row.placeAmount || 0) < 0 ||
                  Number(row.stake || 0) < 0;

    if (isQPQ) {
      const playType = (rawPlay.includes("PQ") || rawPlay.includes("QP")) ? "QP" : "Q";
      let primaryAmount = Number(row.ticketAmount || row.stake || row.total || 0);
      const rawTickets = Number.isFinite(primaryAmount) && primaryAmount !== 0 ? Math.abs(primaryAmount) : 0;
      const signedTickets = isEat ? -rawTickets : rawTickets;

      const groupKey = JSON.stringify([eventScope, venue, race, playType, sourceDate, sourceType, horseNum]);
      const existing = qpqGroups.get(groupKey);
      if (existing) {
        existing.tickets = Math.round((Number(existing.tickets || 0) + signedTickets) * 100) / 100;
      } else {
        const rDate = (typeof normalizeRaceDate === "function" ? normalizeRaceDate(row.date) : (row.date || "")) || "";
        const rType = row.raceType || (isSg ? "3S" : "3H");
        const item = {
          event: eventScope,
          venue,
          race,
          play: playType,
          horse: horseNum,
          tickets: signedTickets,
          direction: "正向",
          shouldBet: 0,
          actualBet: 0,
          pending: 0,
          raceDate: rDate,
          raceType: rType,
        };
        newQpq.push(item);
        qpqGroups.set(groupKey, item);
      }
    } else {
      // WP/W/P 归集：按同一赛事+地点+场次+马号汇总该马匹全部独赢与位置净额
      const isExplicitWP = rawPlay === "WP" || rawPlay.includes("WP") || rawPlay.includes("独赢/位置");
      const isExplicitP = !isExplicitWP && (FollowRules.basePlay(rawPlay) === "P" || rawPlay.includes("位置"));
      const isExplicitW = !isExplicitWP && !isExplicitP;

      let wAmt = 0;
      let pAmt = 0;

      if (isExplicitW) {
        wAmt = Math.abs(Number(row.winAmount || row.stake || row.ticketAmount || row.placeAmount || row.total || 0) || 0);
        pAmt = 0;
      } else if (isExplicitP) {
        wAmt = 0;
        pAmt = Math.abs(Number(row.placeAmount || row.stake || row.ticketAmount || row.winAmount || row.total || 0) || 0);
      } else {
        wAmt = Math.abs(Number(row.winAmount || row.stake || row.ticketAmount || row.total || 0) || 0);
        pAmt = Math.abs(Number(row.placeAmount || row.stake || row.ticketAmount || row.total || 0) || 0);
      }

      const signedWin = isEat ? -wAmt : wAmt;
      const signedPlace = isEat ? -pAmt : pAmt;

      const horseKey = JSON.stringify([sourceDate, sourceType, eventScope, venue, race, horseNum, FollowRules.isInRunningPlay(rawPlay)]);
      let entry = wpHorses.get(horseKey);
      if (!entry) {
        entry = {
          event: eventScope,
          venue,
          race,
          horse: horseNum,
          winNet: 0,
          placeNet: 0,
          seenWin: false,
          seenPlace: false,
          phasePlay: rawPlay,
          actualBet: 0,
          pending: 0,
          raceDate: (typeof normalizeRaceDate === "function" ? normalizeRaceDate(row.date) : (row.date || "")) || "",
          raceType: row.raceType || (isSg ? "3S" : "3H"),
        };
        wpHorses.set(horseKey, entry);
      }
      entry.winNet += signedWin;
      entry.placeNet += signedPlace;
      if (!isExplicitP) entry.seenWin = true;
      if (!isExplicitW) entry.seenPlace = true;
      // These rows belong to the TARGET member. They cannot seed our actual or working orders.
    }
  });

  // 独赢/位置同等注码按 WP 合并显示；若卡片开启了只打斋W/只打斋P（单边跟投），则直接拆分成独立的 W/P 行以便准确显示实投和忽略状态
  wpHorses.forEach((entry) => {
    const netWin = Math.round(entry.winNet * 100) / 100;
    const netPlace = Math.round(entry.placeNet * 100) / 100;
    const sourcePair = { win: netWin, place: netPlace };
    const hasWin = Math.abs(netWin) > 0.001;
    const hasPlace = Math.abs(netPlace) > 0.001;

    const isInRunningEntry = FollowRules.isInRunningPlay(entry.phasePlay);
    const entryPanel = FollowRules.sourceMarket({ raceType: entry.raceType, venue: entry.venue, event: entry.event }) === "3S" ? "minor" : "major";
    const entrySide = netWin < 0 ? "eat" : "bet";
    const entryCardRule = !isInRunningEntry ? cfg?.rules?.[entryPanel]?.[`wp_${entrySide}`] : null;
    const splitSingleLeg = Boolean(entryCardRule && (entryCardRule.zhaiW || entryCardRule.zhaiP));

    // 独赢与位置同等注码（符号相同且数值一致，如独赢10000+位置10000，或吃单-10000+-10000）
    if (!splitSingleLeg && hasWin && hasPlace && Math.abs(netWin - netPlace) < 0.001) {
      newWp.push({
        event: entry.event,
        venue: entry.venue,
        race: entry.race,
        play: FollowRules.phasePlay(entry.phasePlay, "WP"),
        horse: entry.horse,
        tickets: netWin,
        sourcePair,
        direction: "正向",
        shouldBet: 0,
        actualBet: entry.actualBet || 0,
        pending: entry.pending || 0,
        raceDate: entry.raceDate || "",
        raceType: entry.raceType || (entry.event.includes("新") ? "3S" : "3H"),
      });
    } else {
      if (hasWin || entry.seenWin) {
        newWp.push({
          event: entry.event,
          venue: entry.venue,
          race: entry.race,
          play: FollowRules.phasePlay(entry.phasePlay, "W"),
          horse: entry.horse,
          tickets: netWin,
          sourcePair,
          direction: "正向",
          shouldBet: 0,
          actualBet: entry.actualBet || 0,
          pending: entry.pending || 0,
          raceDate: entry.raceDate || "",
          raceType: entry.raceType || (entry.event.includes("新") ? "3S" : "3H"),
        });
      }

      if (hasPlace || entry.seenPlace) {
        newWp.push({
          event: entry.event,
          venue: entry.venue,
          race: entry.race,
          play: FollowRules.phasePlay(entry.phasePlay, "P"),
          horse: entry.horse,
          tickets: netPlace,
          sourcePair,
          direction: "正向",
          shouldBet: 0,
          actualBet: entry.actualBet || 0,
          pending: entry.pending || 0,
          raceDate: entry.raceDate || "",
          raceType: entry.raceType || (entry.event.includes("新") ? "3S" : "3H"),
        });
      }
    }

  });

  // 对冲合并后统一核算净额对应的跟单方向、应投与实投（严格按赛事、玩法、赌吃侧对应卡片规则）
  const creds = typeof getPlanCredentials === "function" ? getPlanCredentials(targetPlan) : null;
  const planFollowAcc = (creds && creds.followAccount) || (cfg && cfg.followAccount) || "";
  let origin;
  try { origin = new URL((creds && creds.followUrl) || cfg.followUrl || "https://www.ctb288.net").origin; } catch (_) {}
  [newWp, newQpq].forEach((list) => {
    list.forEach((item) => {
      if (typeof evaluatePlanItemFollow === "function") {
        const evalRes = evaluatePlanItemFollow({
          planName: targetPlan,
          event: item.event,
          venue: item.venue,
          raceType: item.raceType,
          race: item.race,
          play: item.play,
          horse: item.horse,
          tickets: Number(item.tickets || 0),
          sourcePair: item.sourcePair,
          raceDate: item.raceDate,
          zeroConfirmed: true,
        });

        item.enabled = evalRes.enabled;
        item.allowW = evalRes.allowW;
        item.allowP = evalRes.allowP;
        item.direction = evalRes.direction;
        item.shouldBet = evalRes.shouldBet;
        item.followSide = evalRes.followSide;
        item.isEat = evalRes.isEat;
        item.isBet = evalRes.isBet;
        item.discount = evalRes.discount;
        item.isFixedAmount = evalRes.isFixedAmount;
        item.fixedAmount = evalRes.fixedAmount;
        item.cardRule = evalRes.cardRule;
        item.zeroConfirmed = true;
        item.zeroTarget = evalRes.zeroTarget === true;
        item.maxAmount = evalRes.cardRule ? Number(evalRes.cardRule.maxAmount || 0) : 0;
        item.isCapped = Boolean(evalRes.isCapped);
      } else {
        const tickets = Number(item.tickets || 0);
        const baseDir = typeof getPlanBetDirection === "function" ? getPlanBetDirection(targetPlan, item.venue, item.play, item.event, undefined, item.raceType) : "正向";
        const isReversePlan = (baseDir === "反向" || baseDir === "反打");
        const targetSign = tickets < 0 ? -1 : (tickets > 0 ? 1 : 0);
        const sign = isReversePlan ? -targetSign : targetSign;
        const mult = Number((cfg && Number(cfg.multiplier) > 0) ? cfg.multiplier : 1.0);
        const rawFollow = Math.abs(tickets) * mult;
        const absFollow = Math.round(rawFollow / 10) * 10;
        let followAmt = sign * absFollow;
        if (tickets === 0) followAmt = 0;
        item.direction = baseDir;
        item.shouldBet = followAmt;
        item.followSide = sign < 0 ? "eat" : "bet";
        item.isEat = sign < 0;
        item.isBet = sign > 0;
      }

      // Restore only this scheme's actual ledger. A target scan cannot prove our working EAT amount.
      const cleanR = typeof normalizeRaceKey === "function" ? normalizeRaceKey(item.race) : String(item.race || "1").replace(/\D/g, "");
      const cleanP = typeof normalizePlayKey === "function" ? normalizePlayKey(item.play) : String(item.play || "W").toUpperCase();
      const normH = typeof normalizeHorseKey === "function" ? normalizeHorseKey(item.horse) : String(item.horse || "");
      const isItemEat = Boolean(item.followSide === "eat" || item.isEat || Number(item.shouldBet || 0) < 0);

      // Only this plan/account/member/race may seed its actual amount.
      const itemScope = typeof normalizeEventScopeKey === "function" ? normalizeEventScopeKey(item.event, item.venue, item.raceType) : "HK";
      const confirmed = typeof queryConfirmedFollowAmount === "function"
        ? queryConfirmedFollowAmount(planFollowAcc, targetPlan, cleanR, cleanP, normH, itemScope, item.venue,
          { origin, date: item.raceDate, raceType:item.raceType, targetMember: creds && creds.memberCode }) : null;
      item.actualBet = confirmed ? confirmed.signedAmount : 0;
      item.pending = confirmed ? confirmed.pendingEat : 0;
    });
  });

  // 检查新注单与加注注单，触发【票数】边框闪烁提示（底色完全不变）
  if (typeof lastSeenTicketsMapByPlan !== "undefined" && lastSeenTicketsMapByPlan && typeof flashingTicketsMap !== "undefined" && flashingTicketsMap) {
    if (!lastSeenTicketsMapByPlan[targetPlan]) {
      lastSeenTicketsMapByPlan[targetPlan] = new Map();
      [...newWp, ...newQpq].forEach((item) => {
        const key = typeof getUnsettledItemKey === "function" ? getUnsettledItemKey(item) : `${item.event || ""}_${item.venue || ""}_${item.race || ""}_${item.play || ""}_${item.horse || ""}`;
        lastSeenTicketsMapByPlan[targetPlan].set(key, Number(item.tickets || 0));
      });
    } else {
      const prevMap = lastSeenTicketsMapByPlan[targetPlan];
      const newMap = new Map();
      let hasTicketChange = false;
      [...newWp, ...newQpq].forEach((item) => {
        const key = typeof getUnsettledItemKey === "function" ? getUnsettledItemKey(item) : `${item.event || ""}_${item.venue || ""}_${item.race || ""}_${item.play || ""}_${item.horse || ""}`;
        const curTickets = Number(item.tickets || 0);
        newMap.set(key, curTickets);
        if (!prevMap.has(key)) {
          // 新注单
          flashingTicketsMap.set(key, Date.now() + 8000);
          hasTicketChange = true;
        } else {
          const prevTickets = Number(prevMap.get(key) || 0);
          // 加注注单 (绝对值增加)
          if (Math.abs(curTickets) > Math.abs(prevTickets) && Math.abs(curTickets) > 0) {
            flashingTicketsMap.set(key, Date.now() + 8000);
            hasTicketChange = true;
          }
        }
      });
      lastSeenTicketsMapByPlan[targetPlan] = newMap;
      livePlanUnsettledData[targetPlan]._hasTicketChange = hasTicketChange;
    }
  }

  if (typeof compareUnsettledItems === "function") {
    newWp.sort(compareUnsettledItems);
    newQpq.sort(compareUnsettledItems);
  }

  livePlanUnsettledData[targetPlan].wp = newWp;
  livePlanUnsettledData[targetPlan].qpq = newQpq;
  for (const item of [...newWp, ...newQpq]) item._scanToken = snapshot.scanToken || "";
  // 计算当前方案注单指纹：若本轮共享快照与上一轮完全一致（无新单/加注/实投/等待吃单变化），
  // 跳过重复查 SQLite 与全量重画大表格 DOM，大幅降低云服务器 Electron CPU 占用（任何变化仍毫秒级即时刷新）。
  const _sigOf = (list) => list.map((it) => `${it.recordId || ""}:${it.raceDate || it.date || ""}:${it.race || ""}:${it.event || ""}:${it.play || ""}:${it.horse || ""}:${it.tickets || 0}:${it.shouldBet || 0}:${it.actualBet || 0}:${it.pending || 0}:${it.status || ""}`).join("|");
  const _curRenderSig = `${newWp.length}#${newQpq.length}#${_sigOf(newWp)}##${_sigOf(newQpq)}`;
  const _prevRenderSig = livePlanUnsettledData[targetPlan]._lastRenderSig || "";
  const _nowTs = Date.now();
  const _lastLedgerSyncAt = livePlanUnsettledData[targetPlan]._lastLedgerSyncAt || 0;
  const _sigChanged = _curRenderSig !== _prevRenderSig;
  if (_sigChanged) livePlanUnsettledData[targetPlan]._lastRenderSig = _curRenderSig;

  // Own-account display is read-only and must also work before any follow run.
  // 目标票数变动时（跟投尚未发出）走正常 30 秒冷却，绝不传 force:true 绕过冷却抢爬网站或堵死跟投后 0.5 秒的真实实投核对。
  const forceDisplayRefresh = Boolean(livePlanUnsettledData[targetPlan]._hasTicketChange);
  livePlanUnsettledData[targetPlan]._hasTicketChange = false;
  void refreshOwnAccountDisplay(targetPlan, { force: false, changed: _sigChanged });
  if ((_sigChanged || forceDisplayRefresh || (_nowTs - _lastLedgerSyncAt) >= 15000)
    && typeof window !== "undefined" && window.ctb988 && typeof window.ctb988.loadTodayFollowOrders === "function") {
    livePlanUnsettledData[targetPlan]._lastLedgerSyncAt = _nowTs;
    // The startup recovery promise is a gate, not a permanent actual snapshot.
    // On each later successful target scan refresh the local confirmed ledger,
    // even when source stakes and backend fill notifications have not changed.
    const dates = new Set([...newWp, ...newQpq].map(item => confirmedDateKey(item.raceDate || item.date)));
    for (const date of dates) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(date) && followLedgerDateLoads.has(date)) refreshFollowLedgerSoon(date);
    }
    void restorePlanEventLedgers(targetPlan, { render: false }).catch(() => {
      demoMessage(`[${targetPlan}] 实投记录尚未恢复，暂不发单，等待读取恢复。`, "status-orange");
    });
  }

  if (typeof checkAndAdvanceAutoRace === "function") {
    checkAndAdvanceAutoRace(snapshot, targetPlan);
  }

  if (typeof activePlanMonitors !== "undefined" && activePlanMonitors[targetPlan] && typeof dispatchRealFollowOrders === "function") {
    dispatchRealFollowOrders(targetPlan);
  }
  if ((_sigChanged || forceDisplayRefresh) && (typeof shouldRenderPlanUnsettled === "function" ? shouldRenderPlanUnsettled(targetPlan) : currentActivePlanName === targetPlan)) {
    renderPlanUnsettledTables(targetPlan);
  }
  return true;
}

// 重新核算指定方案的所有注单并即时刷新
function recalculatePlanUnsettled(planName) {
  const targetPlan = planName || currentActivePlanName;
  if (!targetPlan) return;
  if (livePlanUnsettledData[targetPlan]) livePlanUnsettledData[targetPlan]._lastRenderSig = "";
  if (lastMemberHistorySnapshotByPlan[targetPlan]) {
    syncTargetMemberUnsettledToTables(lastMemberHistorySnapshotByPlan[targetPlan], targetPlan);
  } else if (livePlanUnsettledData[targetPlan]) {
    const pData = livePlanUnsettledData[targetPlan];
    [pData.wp || [], pData.qpq || []].forEach((list) => {
      list.forEach((item) => {
        if (typeof evaluatePlanItemFollow === "function") {
          const evalRes = evaluatePlanItemFollow({
            planName: targetPlan,
            event: item.event,
            venue: item.venue,
            raceType: item.raceType,
            race: item.race,
            play: item.play,
            horse: item.horse,
            tickets: Number(item.tickets || 0),
            sourcePair: item.sourcePair,
            raceDate: item.raceDate,
            zeroConfirmed: item.zeroConfirmed === true,
          });
          item.enabled = evalRes.enabled;
          item.allowW = evalRes.allowW;
          item.allowP = evalRes.allowP;
          item.direction = evalRes.direction;
          item.shouldBet = evalRes.shouldBet;
          item.followSide = evalRes.followSide;
          item.isEat = evalRes.isEat;
          item.isBet = evalRes.isBet;
          item.discount = evalRes.discount;
          item.isFixedAmount = evalRes.isFixedAmount;
          item.fixedAmount = evalRes.fixedAmount;
          item.cardRule = evalRes.cardRule;
          item.zeroTarget = evalRes.zeroTarget === true;
          item.maxAmount = evalRes.cardRule ? Number(evalRes.cardRule.maxAmount || 0) : 0;
          item.isCapped = Boolean(evalRes.isCapped);
        }
      });
    });
  }
  if (typeof shouldRenderPlanUnsettled === "function" ? shouldRenderPlanUnsettled(targetPlan) : currentActivePlanName === targetPlan) {
    renderPlanUnsettledTables(targetPlan);
  }
}

// ==========================================
// 真实跟投调度引擎（组合排他锁+固定注码单次防重+折头核对）
// ==========================================
const planInFlightOrderKeys = new Set();
const planSubmittedOrderKeys = new Set();
const planComboInFlightKeys = new Set();
const planComboSubmittedAmounts = new Map();
const planUncertainOrderKeys = new Map();
const planRejectedCooldownMap = new Map();
// 「重连后核对中」属正常过程：同一方案 60 秒内只提示一次，避免刷屏。
const planTransientNoticeAt = new Map();
// 网站讲「超出限额」之后，停止呢只马（同场同马）后续所有投注；其他马照跟。
// 每次重新开始扫描会清空，方便用户调低金额后再试。
const planLimitStoppedHorseKeys = new Map();
// 这些原因只是“暂时不能提交”，下一轮扫描必须重试；不能像确定性跳过那样记成已提交。
const TRANSIENT_FOLLOW_SKIP_REASONS = new Set([
  "submission_still_pending", "plan_not_running", "plan_paused", "confirmation_pending",
  "network_offline", "scan_unavailable", "submission_storage_unavailable", "recovery_unavailable", "session_expired",
]);

function pausePlanForConfirmation(planName) {
  let planRow = null;
  document.querySelectorAll("#demo-plan-table tbody tr").forEach((row) => {
    const name = row.querySelector("td strong");
    if ((name ? name.textContent.trim() : row.dataset.planName) === planName) planRow = row;
  });
  stopPlanFollowing(planName, planRow);
  const badge = planRow && planRow.querySelector(".plan-status-badge");
  if (badge) {
    badge.className = "pill-badge pill-orange plan-status-badge";
    badge.textContent = "结果待确认 · 跟投已暂停";
  }
}

function getRealScanToken(planName) {
  const snapshot = typeof lastMemberHistorySnapshotByPlan !== "undefined" && lastMemberHistorySnapshotByPlan[planName];
  if (!snapshot || !isUsableHistorySnapshot(snapshot) || !snapshot.scanToken
      || !Number.isFinite(snapshot.receivedAt) || Date.now() - snapshot.receivedAt > 120000
      || Date.now() < snapshot.receivedAt) return "";
  if (invalidRealScanTokenByPlan.get(planName) === snapshot.scanToken) return "";
  const creds = getPlanCredentials(planName);
  return creds && snapshot.memberCode === creds.memberCode ? snapshot.scanToken : "";
}

async function dispatchRealFollowOrders(planName) {
  if (!planName) return;
  if (typeof realBetModeSwitchPending !== "undefined" && realBetModeSwitchPending) return;
  if (typeof isRealBetModeActive !== "undefined" && !isRealBetModeActive) return;
  if (typeof activePlanMonitors !== "undefined" && !activePlanMonitors[planName]) return;
  const runToken = typeof planFollowRunTokens !== "undefined" && planFollowRunTokens[planName];
  if (!runToken) return;
  const scanToken = getRealScanToken(planName);
  if (!scanToken) return;
  if (!livePlanUnsettledData || !livePlanUnsettledData[planName]) return;

  const creds = typeof getPlanCredentials === "function" ? getPlanCredentials(planName) : null;
  const followAccount = creds ? creds.followAccount : "";
  if (!followAccount) return;

  const ledgerApi = typeof window !== "undefined" && (window.ctb988 || window.ctb988Api);
  if (ledgerApi && typeof ledgerApi.loadTodayFollowOrders === "function") {
    // 仅在首次尚未加载当天账本时尝试恢复一次，不因偶发读取慢或令牌刷新而拦停本轮发单；持久化防重由主进程 SQLite 账本死守
    const pDataInit = livePlanUnsettledData[planName];
    const sampleDate = [...(pDataInit.wp || []), ...(pDataInit.qpq || [])]
      .map((it) => confirmedDateKey(it.raceDate || it.date))
      .find((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
    if (sampleDate && typeof followLedgerDateLoads !== "undefined" && !followLedgerDateLoads.has(sampleDate)) {
      try { await restorePlanEventLedgers(planName, { render: false }); } catch (_) {}
    }
    if (!activePlanMonitors[planName] || planFollowRunTokens[planName] !== runToken || !isRealBetModeActive) return;
  }

  // Submission amounts come only from the saved plan, never the profile page.
  for (const item of [...livePlanUnsettledData[planName].wp, ...livePlanUnsettledData[planName].qpq]) {
    delete item.accountMaxAmount;
    delete item.isAccountCapped;
  }

  const pData = livePlanUnsettledData[planName];
  const allItems = [...(pData.wp || []), ...(pData.qpq || [])].flatMap((item) =>
    FollowRules.basePlay(item.play) === "WP" ? ["W", "P"].map((leg) => ({ ...item, play: FollowRules.phasePlay(item.play, leg) })) : [item]);

  for (const item of allItems) {
    if (item.zeroConfirmed === true && Number(item.tickets) === 0 && typeof evaluatePlanItemFollow === "function") {
      const quote = evaluatePlanItemFollow({ ...item, planName });
      Object.assign(item, quote, { zeroTarget: quote.zeroTarget === true });
    }
    if (item.enabled === false || (item.play === "W" && item.allowW === false) || (item.play === "P" && item.allowP === false)) continue;
    if (item._scanToken !== scanToken) continue;
    const cleanRace = String(item.race || "R1").replace(/^R/i, "");
    const cleanPlay = String(item.play || "W").toUpperCase();
    let horses = [];
    const rawHorseStr = String(item.horse || "").trim();
    const matchedDigits = rawHorseStr.match(/\d+/g);
    if (matchedDigits && matchedDigits.length >= 2) {
      const sortedNums = matchedDigits.slice(0, 2).map(Number).sort((a, b) => a - b);
      horses = sortedNums.map(String);
    } else if (matchedDigits && matchedDigits.length === 1) {
      horses = matchedDigits;
    } else {
      const hClean = rawHorseStr.replace(/号马|号/g, "").trim();
      if (hClean) horses = [hClean];
    }
    if (!horses.length) continue;

    if ((cleanPlay === "Q" || cleanPlay === "QP") && (horses.length < 2 || horses[0] === horses[1])) {
      demoMessage(`[${planName}] 连赢(Q/QP)马号不足或重复: ${item.horse}，跳过跟投`, "status-orange");
      continue;
    }

    const normHorseStr = typeof normalizeHorseKey === "function" ? normalizeHorseKey(horses.join("-")) : horses.join("-");
    const should = Number(item.shouldBet || 0);
    let origin;
    try { origin = new URL((creds && (creds.followUrl || creds.url)) || "https://www.ctb288.net").origin; } catch (_) { continue; }
    const racePauseKey = getRejectedFollowRaceKey({ planName, runToken, url: origin, username: followAccount,
      targetMember: creds.memberCode, raceDate: item.raceDate || item.date,
      raceType: item.raceType || (normalizeEventScopeKey(item.event, item.venue, item.raceType) === "SG" ? "3S" : "3H"),
      venue: item.venue, race: cleanRace, play: cleanPlay });
    if (rejectedFollowRaceKeys.has(racePauseKey)) continue;
    const confirmed = typeof queryConfirmedFollowAmount === "function"
      ? queryConfirmedFollowAmount(followAccount, planName, cleanRace, cleanPlay, normHorseStr, item.event, item.venue,
        { origin, date: item.raceDate || item.date, raceType:item.raceType, targetMember: creds.memberCode, useSubmitted: true }) : null;
    const alreadySubmitted = confirmed ? confirmed.signedAmount : Number(item.actualBet || 0);
    let signedDiff = Math.round(should - alreadySubmitted);

    const cfg = (typeof planConfigs !== "undefined" && planConfigs[planName]) || {};
    const isSg = FollowRules.sourceMarket(item) === "3S";
    const panelType = isSg ? "minor" : "major";
    let group = "wp";
    if (cleanPlay === "Q") group = "zq";
    else if (cleanPlay === "QP" || cleanPlay === "PQ") group = "fq";
    else if (cleanPlay.includes("走地")) group = "wp-inrunning";
    else group = "wp";

    const ruleKey = `${group}_${Number(item.tickets) < 0 ? "eat" : "bet"}`;
    const cardRule = item.cardRule || cfg.rules?.[panelType]?.[ruleKey];

    // 仅限固定金额模式：同账号相同组合限额按固定金额全局封顶（倍数模式不受此勾选限制）
    const thisFixedCap = Number(cardRule?.fixedAmount || 0);
    if (cfg.globalAccountCap && signedDiff !== 0 && thisFixedCap > 0) {
      const globalMaxCap = thisFixedCap;

      if (globalMaxCap > 0) {
        // 4B: 吃和赌抵消合并算净额！
        const totalAccountConfirmed = typeof queryConfirmedFollowAmount === "function"
          ? queryConfirmedFollowAmount(followAccount, null, cleanRace, cleanPlay, normHorseStr, item.event, item.venue,
            { origin, date: item.raceDate || item.date, raceType: item.raceType, useSubmitted: true }) : null;
        const currentAccountNet = totalAccountConfirmed ? Number(totalAccountConfirmed.signedAmount || 0) : 0;
        const accountPendingEat = totalAccountConfirmed ? Number(totalAccountConfirmed.pendingEat || 0) : 0;

        const normalizedInFlightDate = typeof confirmedDateKey === "function"
          ? confirmedDateKey(item.raceDate || item.date)
          : (item.raceDate || item.date || "");
        const inFlightAccountKey = JSON.stringify([origin, followAccount, normalizedInFlightDate, item.raceType || "", item.venue || "", cleanRace, cleanPlay, normHorseStr]);
        const inFlightSigned = globalAccountInFlightNetMap.get(inFlightAccountKey) || 0;
        const effectiveAccountNet = currentAccountNet + inFlightSigned;

        if (signedDiff < 0) {
          // 意图吃单 (4B 净额抵消，吃为负向；effectiveAccountNet 来自 useSubmitted 已包含等待吃单，不再重复扣 accountPendingEat)
          const maxAllowedEat = Math.max(0, globalMaxCap + effectiveAccountNet);
          // 3A: 补满凑整封顶
          let allowedEat = Math.min(Math.abs(signedDiff), maxAllowedEat);
          allowedEat = Math.floor(allowedEat / 10) * 10;
          signedDiff = allowedEat === 0 ? 0 : -allowedEat;
        } else if (signedDiff > 0) {
          // 意图赌单 (4B 净额抵消，赌为正向)
          const maxAllowedBet = Math.max(0, globalMaxCap - effectiveAccountNet);
          // 3A: 补满凑整封顶
          let allowedBet = Math.min(signedDiff, maxAllowedBet);
          allowedBet = Math.floor(allowedBet / 10) * 10;
          signedDiff = allowedBet;
        }
      }
    }

    const isFollowEat = signedDiff < 0;
    const sideTag = isFollowEat ? "eat" : "bet";
    const comboKey = `${planName}_${JSON.stringify([origin, followAccount, creds.memberCode || "", item.raceDate || item.date || "",
      item.raceType || (typeof normalizeEventScopeKey === "function" ? normalizeEventScopeKey(item.event, item.venue, item.raceType) : "HK"),
      item.venue || "", cleanRace, cleanPlay, normHorseStr])}_${sideTag}`;
    if (planComboInFlightKeys.has(comboKey)) {
      continue;
    }
    // 网站讲过「超出限额」嘅马：停止该马同玩法同方向后续投注（其他马与其他玩法/方向照跟）。
    const stoppedHorses = typeof planLimitStoppedHorseKeys !== "undefined" && planLimitStoppedHorseKeys
      ? planLimitStoppedHorseKeys.get(planName) : null;
    const horseStopKey = JSON.stringify([item.raceDate || item.date || "", item.raceType || "",
      item.venue || "", cleanRace, cleanPlay, sideTag, normHorseStr]);
    if (stoppedHorses && stoppedHorses.has(horseStopKey)) {
      continue;
    }

    const now = Date.now();
    // 检查结果待确认短暂锁定（防瞬态重复发单；3秒后交由最新扫描未结算/挂单判断）
    if (typeof planUncertainOrderKeys !== "undefined" && planUncertainOrderKeys && planUncertainOrderKeys.has(comboKey)) {
      continue;
    }

    // 检查被网站拒绝冷却（3秒，与3秒扫描周期同步，避免单轮死循环高频轰炸；3秒后若未结算未扫到且无挂单等吃则允许重试补发）
    if (typeof planRejectedCooldownMap !== "undefined" && planRejectedCooldownMap && planRejectedCooldownMap.has(comboKey)) {
      const exp = planRejectedCooldownMap.get(comboKey);
      if (now < exp) {
        continue;
      }
      planRejectedCooldownMap.delete(comboKey);
    }

    // Fixed stakes follow the current net target; the signed ledger prevents duplicates.
    const isFixed = Boolean(item.isFixedAmount || (item.fixedAmount && Number(item.fixedAmount) > 0));

    let diff = Math.abs(signedDiff);
    // 核心判定：若为吃单方向，且跟单账号已有等待吃单（未成交挂单等吃），扣除等待吃单金额，有等待吃单则不用补发
    if (isFollowEat) {
      const waitingEat = Math.max(0, Number(confirmed?.pendingEat || item.pending || 0));
      if (waitingEat > 0 && (!confirmed || Math.abs(confirmed.signedAmount) === Math.abs(Number(item.actualBet || 0)))) {
        diff = Math.max(0, diff - waitingEat);
      }
    }
    if (diff < 10) continue;

    const ledgerRevision = confirmed ? confirmed.count : 0;
    const orderKey = `${comboKey}_${ledgerRevision}_${diff}_${should}`;
    if (planInFlightOrderKeys.has(orderKey) || planSubmittedOrderKeys.has(orderKey)) {
      continue;
    }

    planInFlightOrderKeys.add(orderKey);
    planComboInFlightKeys.add(comboKey);

    // Use the saved effective discount and the actual BET/EAT box limits.
    let transport;
    try {
      transport = FollowRules.parameters(cfg, { panelType, group, cardRule,
        isEat: item.zeroTarget ? alreadySubmitted < 0 : Number(item.shouldBet) < 0,
        discount: item.discount ?? cardRule?.discount }, isFollowEat);
    } catch (_) {
      planInFlightOrderKeys.delete(orderKey);
      planComboInFlightKeys.delete(comboKey);
      demoMessage(`[${planName}] 该注折头、极限或每注上限无效，未发单 (R${cleanRace} ${cleanPlay} ${horses.join("-")})，方案继续跟投其他注单。`, "status-orange");
      continue;
    }
    const discount = transport.discount;

    const payload = {
      planName,
      runToken,
      scanToken,
      url: (creds && (creds.followUrl || creds.url)) || "https://www.ctb288.net",
      username: followAccount,
      targetMember: (creds && creds.memberCode) || "演示会员",
      race: cleanRace,
      play: cleanPlay,
      horses,
      amount: diff,
      reverse: isFollowEat,
      discount,
      limits: transport.limits,
      raceType: item.raceType || (isSg ? "3S" : "3H"),
      raceDate: item.raceDate || (typeof normalizeRaceDate === "function" ? normalizeRaceDate(item.date) : (item.date || "")) || "",
      venue: item.venue || "跑马地",
    };

    // 拆单计算：若单笔超过 50,000 (或卡片/方案配置的 singleMaxBet，如 80,000)，自动拆单分笔连续发包
    const singleMax = transport.singleMaxBet;
    const flipFirst = isFixed && alreadySubmitted * should < 0 ? Math.min(Math.abs(alreadySubmitted), diff) : 0;
    const flipSecond = flipFirst > 0 ? Math.max(0, diff - flipFirst) : 0;
    const splitAmounts = (flipFirst > 0 && flipSecond > 0) ? [flipFirst, flipSecond] : [diff];
    const splits = splitAmounts.flatMap(amount => typeof getOrderSplits === "function" ? getOrderSplits(amount, singleMax)
      : (amount > 50000 ? [50000, amount - 50000] : [amount]));
    const splitsToRun = splits.length > 0 ? splits : [diff];

    const api = typeof window !== "undefined" && (window.ctb988 || window.ctb988Api);
    if (api && typeof api.submitFollowOrder === "function") {
      let chunkIdx = 0;
      let successfulDiff = 0;
      let limitReducedRetried = false;
      const normalizedChunkDate = typeof confirmedDateKey === "function"
        ? confirmedDateKey(payload.raceDate || item.raceDate || item.date)
        : (payload.raceDate || item.raceDate || item.date || "");
      const inFlightAccountKey = JSON.stringify([origin, followAccount, normalizedChunkDate, item.raceType || "", item.venue || "", cleanRace, cleanPlay, normHorseStr]);
      const totalReservedAmt = splitsToRun.reduce((sum, amt) => sum + Number(amt || 0), 0);
      let remainingInFlightSigned = isFollowEat ? -totalReservedAmt : totalReservedAmt;
      const adjustAccountInFlight = (delta) => {
        if (!delta) return;
        const cur = (globalAccountInFlightNetMap.get(inFlightAccountKey) || 0) + delta;
        if (cur === 0) globalAccountInFlightNetMap.delete(inFlightAccountKey);
        else globalAccountInFlightNetMap.set(inFlightAccountKey, cur);
      };
      const releaseInFlightDelta = (delta) => {
        if (!delta || remainingInFlightSigned === 0) return;
        const actualDelta = Math.sign(delta) === Math.sign(remainingInFlightSigned)
          ? (Math.abs(delta) > Math.abs(remainingInFlightSigned) ? remainingInFlightSigned : delta)
          : 0;
        if (!actualDelta) return;
        remainingInFlightSigned -= actualDelta;
        adjustAccountInFlight(-actualDelta);
      };
      const releaseAllRemainingInFlight = () => {
        if (remainingInFlightSigned === 0) return;
        const rest = remainingInFlightSigned;
        remainingInFlightSigned = 0;
        adjustAccountInFlight(-rest);
      };
      adjustAccountInFlight(remainingInFlightSigned);
      const sendNextChunk = () => {
        // A pause/restart invalidates the captured token, including successful late callbacks.
        if (!activePlanMonitors[planName] || planFollowRunTokens[planName] !== runToken || !isRealBetModeActive
            || getRealScanToken(planName) !== scanToken) {
          releaseAllRemainingInFlight();
          planInFlightOrderKeys.delete(orderKey);
          planComboInFlightKeys.delete(comboKey);
          return;
        }
        if (chunkIdx >= splitsToRun.length) {
          releaseAllRemainingInFlight();
          planInFlightOrderKeys.delete(orderKey);
          planComboInFlightKeys.delete(comboKey);
          if (successfulDiff > 0) {
            planSubmittedOrderKeys.add(orderKey);
          }
          return;
        }
        const chunkAmt = splitsToRun[chunkIdx];
        const chunkSigned = isFollowEat ? -chunkAmt : chunkAmt;
        payload.amount = chunkAmt;
        payload.operationKey = JSON.stringify([
          payload.raceDate || new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" }), payload.raceType,
          cleanRace, cleanPlay, horses, sideTag, payload.targetMember,
          origin, followAccount, item.venue, alreadySubmitted + (isFollowEat ? -successfulDiff : successfulDiff), should, chunkAmt,
          "net-target-v2", ledgerRevision + chunkIdx,
        ]);
        const handleSubmissionError = (err) => {
          releaseAllRemainingInFlight();
          planInFlightOrderKeys.delete(orderKey);
          planComboInFlightKeys.delete(comboKey);
          if (successfulDiff > 0) {
            planSubmittedOrderKeys.add(orderKey);
          }
          const sameRun = planFollowRunTokens[planName] === runToken;
          if (sameRun && /session_expired|会话.*失效|未登录/i.test(String(err && err.message))) {
            if (typeof isAutoReconnectEnabled === "function" && isAutoReconnectEnabled() && typeof triggerFollowAccountReconnect === "function") {
              triggerFollowAccountReconnect(followAccount, planName);
            }
          }
          if (typeof planUncertainOrderKeys !== "undefined" && planUncertainOrderKeys) {
            planUncertainOrderKeys.set(comboKey, planName);
            if (typeof setTimeout === "function") {
              setTimeout(() => {
                if (planUncertainOrderKeys.get(comboKey) === planName) {
                  planUncertainOrderKeys.delete(comboKey);
                }
              }, 3000);
            }
          }
          demoMessage(`[${planName}] 单笔提交超时或网络异常 (R${cleanRace} ${cleanPlay} ${horses.join("-")})，方案保持跟投，交由3秒扫描核对未结算/挂单。`, "status-orange");
        };
        const sentAt = Date.now();
        let submission;
        try { submission = api.submitFollowOrder(payload); }
        catch (err) { handleSubmissionError(err); return; }
        if (submission === null || submission === undefined) { handleSubmissionError(); return; }
        Promise.resolve(submission).then((res) => {
          if (res && res.ok) {
            releaseInFlightDelta(chunkSigned);
            successfulDiff += chunkAmt;
            const newSubmitted = alreadySubmitted + (isFollowEat ? -successfulDiff : successfulDiff);
            planComboSubmittedAmounts.set(comboKey, Math.abs(newSubmitted));

            // 核心持久化同步至全局实投映射表：
            // - 网站已确认的赌单（!isFollowEat）：无挂单队列，100% 当场已成交，amount 直接记 chunkAmt 实现 0ms 秒显实投（且无需额外刷历史页）
            // - 网站已确认的吃单（isFollowEat）：未核实成交前先记入 waitingAmount 实现 0ms 秒显等待吃单，随后 3 秒防抖自动同步转实投
            const siteConfirmed = Boolean(
              res.siteAccepted === true
              || (typeof res.receiptId === "string" && res.receiptId.trim().length > 0)
              || res.confirmationKind !== "unsettled_amount"
            );
            const isInRunning = typeof FollowRules !== "undefined" && typeof FollowRules.isInRunningPlay === "function"
              && FollowRules.isInRunningPlay(cleanPlay);
            const immediateMatchedAmount = res.confirmationKind === "unsettled_amount"
              ? (Number(res.matchedCents) > 0 ? Number(res.matchedCents) / 100 : ((!isFollowEat || isInRunning) && siteConfirmed ? chunkAmt : 0))
              : chunkAmt;
            const immediateWaitingAmount = isFollowEat && isInRunning && siteConfirmed
              ? 0
              : (res.waitingCents !== undefined
                ? Number(res.waitingCents) / 100
                : (isFollowEat && res.confirmationKind === "unsettled_amount" && !(Number(res.matchedCents) > 0) && siteConfirmed ? chunkAmt : undefined));
            const prevActualBeforeChunk = queryConfirmedFollowAmount(followAccount, planName, cleanRace, cleanPlay, normHorseStr,
              item.event, item.venue, { origin, date: payload.raceDate, raceType: payload.raceType, targetMember: payload.targetMember });
            const hadPriorStake = Boolean(
              prevActualBeforeChunk && (Math.abs(Number(prevActualBeforeChunk.amount || 0)) > 0 || Number(prevActualBeforeChunk.pendingEat || 0) > 0)
            );
            if (typeof recordConfirmedFollowOrder === "function") {
              recordConfirmedFollowOrder({
                account: followAccount,
                planName,
                origin,
                date: payload.raceDate,
                targetMember: payload.targetMember,
                race: cleanRace,
                play: cleanPlay,
                horse: horses.join("-"),
                amount: immediateMatchedAmount,
                submittedAmount: chunkAmt,
                waitingAmount: immediateWaitingAmount,
                receiptId: res.receiptId,
                confirmationKind: res.confirmationKind || "",
                operationKey: res.operationKey || payload.operationKey,
                isEat: isFollowEat,
                event: item.event, raceType:payload.raceType,
                venue: item.venue,
                liveAt: sentAt,
              });
            }

            const actual = queryConfirmedFollowAmount(followAccount, planName, cleanRace, cleanPlay, normHorseStr,
              item.event, item.venue, { origin, date: payload.raceDate, raceType:payload.raceType, targetMember: payload.targetMember });
            item.actualBet = actual ? actual.signedAmount : Number(item.actualBet || 0);
            // Remaining chunks have not been sent; they are not website working EAT orders.
            item.pending = actual ? actual.pendingEat : 0;
            const sideName = isFollowEat ? "吃" : "赌";
            if (res.deliveryStatus === "uncertain") {
              demoMessage(`[${planName}] 发送情况不明：R${cleanRace} ${cleanPlay} (${sideName}) ${horses.join("-")} 金额:${chunkAmt}；这笔不重发，其他注单继续。`, "status-orange");
            } else {
              const raceNum = String(cleanRace || "").replace(/^R/i, "");
              const eatTag = isFollowEat ? "(吃)" : "(赌)";
              const splitTag = "";
              const amtVerb = hadPriorStake ? "加注" : "应投";
              const orderMessage = `[${planName}] 第${raceNum}场${cleanPlay}${horses.join("-")}${eatTag}${amtVerb}${chunkAmt}，下注成功${splitTag}`;
              const discountText = Number(discount) === 100 ? "" : ` (折头:${discount}%)`;
              demoMessage(orderMessage + discountText, "status-green", false, orderMessage);
            }
            if (typeof renderPlanUnsettledTables === "function") {
              renderPlanUnsettledTables(typeof currentActivePlanName !== "undefined" ? currentActivePlanName : planName);
            }
            // 赌单回执成功已 0ms 精确秒显实投，无需刷历史页；仅吃单或情况不明单在停手 3 秒后同步一次挂单/成交状态
            if ((isFollowEat || !siteConfirmed) && typeof schedulePostSubmitOwnDisplayRefresh === "function") {
              schedulePostSubmitOwnDisplayRefresh(planName, 3000);
            }

            chunkIdx++;
            sendNextChunk();
          } else {
            planInFlightOrderKeys.delete(orderKey);
            planComboInFlightKeys.delete(comboKey);
            if (successfulDiff > 0) {
              planSubmittedOrderKeys.add(orderKey);
            }
            const failureLabels = {
              scan_unavailable: "真实数据暂不可用，等待完整扫描恢复",
              rule_disabled: "玩法、倍率、固定金额或最大金额未通过检查", rule_violation: "方案规则核对未通过",
              rule_data_unavailable: "规则或成交记录读取失败", invalid_source_direction: "目标注单赌／吃方向不明",
              unsupported_play: "该玩法的HTTP协议尚未核实", fixed_order_already_followed: "该组合已按固定金额跟投",
              unsupported_confirmation_play: "该玩法的我方成交读取尚未核实，暂不发单",
              order_direction_mismatch: "下注方向与最新应投差额不符", order_amount_mismatch: "金额超过最新差额或每注上限",
              order_parameters_mismatch: "折头或极限与保存的方案不符", invalid_rule_parameters: "折头、极限或每注上限无效",
              account_limits_unavailable: "跟单帐号最高金额暂不可读取，未发单",
              account_limit_reached: "已达到跟单帐号最高金额，不再补投",
              plan_not_running: "跟投已暂停或停止", plan_identity_mismatch: "账号或会员与保存的方案不一致",
              confirmation_pending: "注单结果待确认", submission_storage_unavailable: "本地提交记录保存失败",
              business_receipt_unavailable: "本地业务回执保存失败，请先核对网站记录",
              matched_ledger_unavailable: "已成交金额入账失败，须先核对再跟投",
              own_amount_confirmation_required: "等待扫描本次对应注单或等待吃单",
              legacy_orders_require_review: "旧成交记录缺少方案或赌／吃方向，须先核对再跟投",
              receipt_unconfirmed: "平台是否接收尚未核实", receipt_missing: "平台接收结果待确认",
              http_status_unconfirmed: "网站返回错误，注单结果待确认", response_incomplete: "网站响应不完整",
              session_expired: "跟单账号会话失效，须先核对已发出的注单", submission_timeout: "提交超时，结果待确认",
              recovery_unavailable: "重连后正在核对网站成交或挂单",
              network_error: "连接中断，结果待确认", empty_response: "网站未返回结果", site_rejected: "网站明确拒绝本笔注单",
              race_started: "赛事已开跑投注失败", race_closed: "赛事已开跑投注失败", insufficient_balance: "余额不足", account_restricted: "帐号受限制，请联系上线",
            };
            const rawSiteMsg = String(res?.siteMessage || res?.rawSnippet || "").trim();
            const baseErrMsg = (res && (failureLabels[res.reason] || res.error)) || "未能呈交";
            const errMsg = rawSiteMsg && !baseErrMsg.includes(rawSiteMsg) ? `${baseErrMsg}（网站反馈：${rawSiteMsg}）` : baseErrMsg;
            const sameRun = planFollowRunTokens[planName] === runToken;
            if (!sameRun && res && res.status !== "unknown") {
              releaseAllRemainingInFlight();
              demoMessage(`[${planName}] 旧轮跟投任务已结束：${errMsg} (R${cleanRace} ${cleanPlay} ${horses.join("-")})，不影响重新启动的跟投。`, "status-orange");
              return;
            }
            const isSessionExpired = res && (res.reason === "session_expired" || res.error === "session_expired" || res.reason === "session_not_found" || res.error === "session_not_found" || res.reason === "cookie_not_found" || res.error === "cookie_not_found" || /会话.*失效|session.*expired|未登录/i.test(String(errMsg)));
            if (sameRun && isSessionExpired) {
              if (typeof isAutoReconnectEnabled === "function" && isAutoReconnectEnabled() && typeof triggerFollowAccountReconnect === "function") {
                triggerFollowAccountReconnect(followAccount, planName);
              }
            }
            const isUncertain = !res || res.status === "unknown";
            if (res?.reason === "race_closed" || res?.reason === "race_started" || (res?.racePaused === true && ["race_started", "race_closed", "insufficient_balance", "account_restricted"].includes(res.reason))) {
              showRejectedFollowRace({ ...payload, reason: res.reason, runToken });
              if (typeof planSubmittedOrderKeys !== "undefined") {
                planSubmittedOrderKeys.add(orderKey);
              }
              if (res.reason === "race_closed" || res.reason === "race_started") {
                releaseAllRemainingInFlight();
                return;
              }
            } else if (isUncertain) {
              if (typeof planUncertainOrderKeys !== "undefined" && planUncertainOrderKeys) {
                planUncertainOrderKeys.set(comboKey, planName);
                if (typeof setTimeout === "function") {
                  setTimeout(() => {
                    if (planUncertainOrderKeys.get(comboKey) === planName) {
                      planUncertainOrderKeys.delete(comboKey);
                    }
                  }, 3000);
                }
              }
              if (rawSiteMsg) {
                demoMessage(`[${planName}] 网站反馈：${rawSiteMsg} (R${cleanRace} ${cleanPlay} ${horses.join("-")})`, "status-orange");
              }
            } else if (res.status === "cancelled" || res.status === "skipped") {
              // 暂时性拒绝（例如同一跟单账号的另一方案正在提交、方案刚重启、扫描暂不可用）不能记成
              // “已提交”，否则这一注永远不会再试，同账号的其他目标会被连累漏单。
              const transientSkip = typeof TRANSIENT_FOLLOW_SKIP_REASONS !== "undefined"
                && TRANSIENT_FOLLOW_SKIP_REASONS.has(String(res.reason || ""));
              if (typeof planRejectedCooldownMap !== "undefined" && planRejectedCooldownMap) {
                planRejectedCooldownMap.set(comboKey, Date.now() + 5000);
              }
              if (typeof planSubmittedOrderKeys !== "undefined" && !transientSkip) {
                planSubmittedOrderKeys.add(orderKey);
              }
              const noticeKey = `${planName}|${res.reason || ""}`;
              const noticeMap = typeof planTransientNoticeAt !== "undefined" ? planTransientNoticeAt : null;
              const lastNotice = noticeMap ? (noticeMap.get(noticeKey) || 0) : 0;
              if (transientSkip && (!noticeMap || Date.now() - lastNotice >= 60000)) {
                if (noticeMap) noticeMap.set(noticeKey, Date.now());
              }
            } else if (res.diagnosticReason === "invalid_horse" || res.diagnosticReason === "invalid_combination") {
              // 网站明确提示“割马/无此号马/无此组合”：直接放弃该马号，不再每 3 秒死循环重发撞网站
              if (typeof planRejectedCooldownMap !== "undefined" && planRejectedCooldownMap) {
                planRejectedCooldownMap.set(comboKey, Date.now() + 3600000);
              }
              if (typeof planSubmittedOrderKeys !== "undefined") {
                planSubmittedOrderKeys.add(orderKey);
              }
              demoMessage(`[${planName}] 网站提示割马或无此号马，已放弃 ${normHorseStr} 号 (R${cleanRace} ${cleanPlay})${rawSiteMsg ? `（网站反馈：${rawSiteMsg}）` : ""}；其他马照常跟。`, "status-orange");
            } else if (res.reason === "limit_exceeded" || res.diagnosticReason === "limit_exceeded") {
              const rawRem = Number(res.limitRemaining);
              const reducedAmt = Number.isFinite(rawRem) && rawRem >= 10 ? Math.floor(rawRem / 10) * 10 : 0;
              if (!limitReducedRetried && reducedAmt >= 10 && reducedAmt < chunkAmt) {
                limitReducedRetried = true;
                const reducedSigned = isFollowEat ? -reducedAmt : reducedAmt;
                releaseInFlightDelta(remainingInFlightSigned - reducedSigned);
                splitsToRun[chunkIdx] = reducedAmt;
                splitsToRun.length = chunkIdx + 1;
                planInFlightOrderKeys.add(orderKey);
                planComboInFlightKeys.add(comboKey);
                demoMessage(`[${planName}] 网站提示限额只剩 ${reducedAmt} 元，正在自动降额重投 (R${cleanRace} ${cleanPlay} ${horses.join("-")})...`, "status-orange");
                sendNextChunk();
                return;
              }
              releaseAllRemainingInFlight();
              // 网站明确回「超出限额」：停止呢只马同玩法同方向嘅后续投注，唔再自动重试；其他马及其他玩法/方向照跟。
              // 注意：不写入 planSubmittedOrderKeys，这样用户在网站调高限额后暂停再点跟投即可立即补跟。
              if (typeof planRejectedCooldownMap !== "undefined" && planRejectedCooldownMap) {
                planRejectedCooldownMap.set(comboKey, Date.now() + 3600000);
              }
              if (typeof planLimitStoppedHorseKeys !== "undefined" && planLimitStoppedHorseKeys) {
                if (!planLimitStoppedHorseKeys.has(planName)) planLimitStoppedHorseKeys.set(planName, new Set());
                planLimitStoppedHorseKeys.get(planName).add(horseStopKey);
              }
              demoMessage(`[${planName}] 网站回覆超出限额，已停止 ${normHorseStr} 号投注 (R${cleanRace} ${cleanPlay})${rawSiteMsg ? `（网站反馈：${rawSiteMsg}）` : ""}；其他马照常跟。`, "status-red");
            } else {
              releaseAllRemainingInFlight();
              const isAccountBlock = res?.reason === "account_restricted" || res?.reason === "insufficient_balance";
              const retryCooldownMs = isAccountBlock ? 30000 : 3000;
              const retryCooldownSec = Math.round(retryCooldownMs / 1000);
              if (typeof planRejectedCooldownMap !== "undefined" && planRejectedCooldownMap) {
                planRejectedCooldownMap.set(comboKey, Date.now() + retryCooldownMs);
              }
              if (splitsToRun.length > 1 && successfulDiff > 0) {
                demoMessage(`[${planName}] 拆单在第 ${chunkIdx + 1}/${splitsToRun.length} 笔终止：已提交 ${successfulDiff} 元，后续未能呈交: ${errMsg}`, "status-orange");
              } else {
                demoMessage(`[${planName}] 真实注单未能呈交: ${errMsg} (R${cleanRace} ${cleanPlay} ${horses.join("-")})，${retryCooldownSec}秒后自动重试${isAccountBlock ? "（解限后点开始跟投可立即补投）" : ""}`, "status-orange");
              }
            }
            releaseAllRemainingInFlight();
          }
        }).catch(handleSubmissionError);
      };
      sendNextChunk();
    } else {
      planInFlightOrderKeys.delete(orderKey);
      planComboInFlightKeys.delete(comboKey);
    }
  }
}

function startPlanFollowing(planName, row) {
  if (!row) return;
  if (typeof realBetModeSwitchPending !== "undefined" && realBetModeSwitchPending) {
    demoMessage("模式正在切换，暂不能启动跟投，请等待后台确认。", "status-orange");
    return;
  }
  const badge = row.querySelector(".plan-status-badge");
  if (!badge) return;
  if (activePlanMonitors[planName] || activePlanActivators[planName]) return;

  const creds = getPlanCredentials(planName, row);
  const followAccount = creds.followAccount;
  const memberCode = creds.memberCode || "演示会员";
  const cfg = creds.cfg || planConfigs[planName] || {};
  if (!followAccount || !creds.followPwd || !/^\d+$/.test(String(creds.followPin || "").trim())) {
    demoMessage(`[${planName}] 未配置跟单账号`, "status-orange");
    if (typeof showAppDialog === "function") showAppDialog({ message: "未配置跟单账号" });
    return;
  }

  const activatePlanOrderMonitor = () => {
    badge.className = "pill-badge pill-green plan-status-badge";
    badge.textContent = "● 跟单中";
    badge.innerHTML = `<span class="live-dot-indicator">●</span>跟单中`;
    const toggleBtn = row.querySelector(".btn-plan-toggle");
    if (toggleBtn) {
      toggleBtn.textContent = "暂停跟投";
    }

    if (typeof clearInterval === "function" && activePlanMonitors[planName]) {
      clearInterval(activePlanMonitors[planName]);
    }

    const api = typeof window !== "undefined" && (window.ctb988 || window.ctb988Api);
    if (typeof isRealBetModeActive !== "undefined" && isRealBetModeActive && api && typeof api.submitFollowOrder === "function") {
      demoMessage(`[${planName}] 跟投中...`, "status-green");
      const realInterval = typeof setInterval === "function" ? setInterval(() => {
        if (activePlanMonitors[planName] !== realInterval) return;
        if (!planFollowRunTokens[planName] || !isRealBetModeActive) {
          if (typeof clearInterval === "function") clearInterval(activePlanMonitors[planName]);
          delete activePlanMonitors[planName];
          return;
        }
        if (!getRealScanToken(planName)) {
          if (badge) {
            if (badge.className !== "pill-badge pill-orange plan-status-badge") badge.className = "pill-badge pill-orange plan-status-badge";
            if (badge.textContent !== "● 等待数据") badge.textContent = "● 等待数据";
          }
          return;
        }
        if (badge) {
          if (badge.className !== "pill-badge pill-green plan-status-badge") badge.className = "pill-badge pill-green plan-status-badge";
          if (badge.textContent !== "● 跟单中") badge.textContent = "● 跟单中";
        }
        if (typeof dispatchRealFollowOrders === "function") {
          dispatchRealFollowOrders(planName);
        }
      }, 1000) : 1;
      if (realInterval && typeof realInterval.unref === "function") {
        realInterval.unref();
      }
      activePlanMonitors[planName] = realInterval;
      if (typeof dispatchRealFollowOrders === "function") {
        dispatchRealFollowOrders(planName);
      }
      return;
    }

    badge.textContent = "● 演示中";
    demoMessage(`[${planName}] 模拟跟投已启动（不会登录、扫描或提交注单）。`, "status-demo", true);

    if (activePlanMonitors[planName]) {
      clearInterval(activePlanMonitors[planName]);
    }

    // 本地样例数据只用于展示规则计算，绝不写入真实订单记录。
    const simulatedEvents = [
      { race: "跑马地 R3", horse: "3号马", play: "独赢(W)", targetAmt: 1000, success: true },
      { race: "跑马地 R4", horse: "7号马", play: "位置(P)", targetAmt: 500, success: true },
      { race: "跑马地 R2", horse: "5-8号", play: "连赢(Q)", targetAmt: 800, success: true },
      { race: "快活谷 R5", horse: "2号马", play: "独赢/位置(WP)", targetAmt: 2000, success: true },
      { race: "跑马地 R7", horse: "1-4号", play: "连赢位置(PQ)", targetAmt: 1500, success: false, failReason: "账户余额不足" },
      { race: "跑马地 R8", horse: "9号马", play: "独赢(W)", targetAmt: 1200, success: true },
      { race: "跑马地 R6", horse: "6号马", play: "位置(P)", targetAmt: 1000, success: true },
      { race: "新加坡 R1", horse: "4号马", play: "独赢(W)", targetAmt: 800, success: true },
      { race: "跑马地 R9", horse: "8号马", play: "独赢(W)", targetAmt: 30000, multOverride: 2.0, success: true },
    ].map((event) => ({ ...event, side: "bet" }));
    let eventIndex = Math.abs(String(planName).split("").reduce((acc, c) => acc + c.charCodeAt(0), 0)) % simulatedEvents.length;

    const simInterval = setInterval(() => {
      if (activePlanMonitors[planName] !== simInterval || isRealBetModeActive
        || (typeof realBetModeSwitchPending !== "undefined" && realBetModeSwitchPending)) return;
      if (!badge.textContent.includes("跟单中") && !badge.textContent.includes("演示中")) {
        clearInterval(activePlanMonitors[planName]);
        delete activePlanMonitors[planName];
        return;
      }

      const sim = simulatedEvents[eventIndex % simulatedEvents.length];
      eventIndex++;

      // 引用主要/次要赛事设置好的卡片数据跟投计算 (问题1选A，问题2选B)
      const followResult = evaluateFollowRule(cfg, sim);
      if (!followResult || followResult.total <= 0) {
        // 未勾选赛事、卡片未开启、卡片勾选忽略或金额不足时：静默跳过不输出日志 (问题2选B)
        return;
      }

      const followAmt = followResult.total;

      let statusText = "";
      let statusClass = "status-green";
      if (sim.success) {
        statusText = "【模拟命中 · 未提交】";
        statusClass = "status-demo";
      } else {
        statusText = `【模拟失败: ${sim.failReason} · 未提交】`;
        statusClass = "status-demo";
      }

      const logText = `[离线模拟] ${sim.race} 目标[${memberCode}] ${sim.horse} ${sim.play} 样例金额: ${sim.targetAmt} 跟投帐号[${followAccount}] 规则计算: ${followAmt} ${statusText}`;

      demoMessage(logText, statusClass, true);
      addSimulatedUnsettledOrder(planName, sim, followAmt);

    }, 3000);
    if (typeof simInterval.unref === "function") {
      simInterval.unref();
    }
    activePlanMonitors[planName] = simInterval;
  };

  const api = typeof window !== "undefined" && (window.ctb988 || window.ctb988Api);
  if (typeof isRealBetModeActive !== "undefined" && isRealBetModeActive) {
    if (!api || typeof api.submitFollowOrder !== "function" || typeof api.startRealFollowing !== "function"
      || typeof api.pauseRealFollowing !== "function") {
      demoMessage(`[${planName}] 后台跟投保护未就绪，请重新打开更新后的客户端。`, "status-red");
      return;
    }
    const activation = {};
    activePlanActivators[planName] = activation;
    // 用户重新点击「跟投」时，清空该方案之前的「超限额停投/冷却/内存去重锁」，
    // 让软件按最新实投账本重新核对所有未达到应投的注单并补投到应投（已投够的因差额为0绝不重投）。
    if (typeof planLimitStoppedHorseKeys !== "undefined" && planLimitStoppedHorseKeys) planLimitStoppedHorseKeys.delete(planName);
    if (typeof planRejectedCooldownMap !== "undefined" && planRejectedCooldownMap) {
      const prefix = `${planName}_`;
      for (const k of planRejectedCooldownMap.keys()) {
        if (String(k).startsWith(prefix)) planRejectedCooldownMap.delete(k);
      }
    }
    if (typeof planSubmittedOrderKeys !== "undefined" && planSubmittedOrderKeys instanceof Set) {
      const prefix = `${planName}_`;
      for (const ok of [...planSubmittedOrderKeys]) {
        if (typeof ok === "string" && ok.startsWith(prefix)) planSubmittedOrderKeys.delete(ok);
      }
    }
    // 点击跟投后状态栏直接显示“● 跟单中”，登录核对静默交由后台完成（若失败再回退红字提示）。
    badge.className = "pill-badge pill-green plan-status-badge";
    badge.textContent = "● 跟单中";
    badge.innerHTML = `<span class="live-dot-indicator">●</span>跟单中`;
    const toggleBtn = row.querySelector(".btn-plan-toggle");
    if (toggleBtn) {
      toggleBtn.textContent = "暂停跟投";
    }
    Promise.resolve().then(async () => {
      await restorePlanEventLedgers(planName);
      if (activePlanActivators[planName] !== activation || !isRealBetModeActive) return null;
      const isFatalLoginError = (res) => {
        if (!res || res.ok === true) return false;
        const code = String(res.error || res.reason || "").toLowerCase();
        const msg = String(res.message || res.detail || "");
        if ([
          "auth_failed",
          "invalid_credentials",
          "wrong_password",
          "wrong_pin",
          "password_incorrect",
          "pin_rejected",
          "auth_rejected",
          "site_shield",
          "captcha_rejected",
          "credentials_not_verified",
          "account_locked",
          "invalid_params",
          "app_closing",
        ].includes(code)) return true;
        return /密码错误|安全码错误|帐号错误|账号错误|密码不正确|安全码不正确|已停用|已冻结|被锁定/.test(msg);
      };
      const waitCancelable = async (ms) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          if (activePlanActivators[planName] !== activation || !isRealBetModeActive) return false;
          await new Promise((r) => setTimeout(r, 250));
        }
        return activePlanActivators[planName] === activation && isRealBetModeActive;
      };
      let startRes = await api.startRealFollowing({ planName, username: followAccount, targetMember: creds.memberCode, url: creds.followUrl });
      if (startRes && startRes.reason === "follow_login_unconfirmed") {
        const pwd = creds.followPwd;
        const pin = creds.followPin;
        const followUrl = creds.followUrl || "https://www.ctb288.net";
        if (followAccount && pwd && pin && typeof api.verifyFollowLogin === "function") {
          badge.className = "pill-badge pill-orange plan-status-badge";
          badge.textContent = "等待登录…";
          demoMessage(`[${planName}] 跟单帐号正在登录中，登录完成后将自动开始跟投…`, "status-orange");
          while (activePlanActivators[planName] === activation && isRealBetModeActive
            && startRes && startRes.reason === "follow_login_unconfirmed") {
            let loginRes = null;
            try {
              loginRes = await api.verifyFollowLogin({
                username: followAccount,
                password: pwd,
                pin: pin,
                url: followUrl,
                planName,
                forceRefresh: false
              });
            } catch (_) {}
            if (activePlanActivators[planName] !== activation || !isRealBetModeActive) return null;
            if (isFatalLoginError(loginRes)) {
              return {
                ok: false,
                reason: "follow_login_fatal",
                message: loginRes?.message || loginRes?.error || "请核对跟单帐号密码或安全码"
              };
            }
            if (loginRes?.ok === true) {
              startRes = await api.startRealFollowing({ planName, username: followAccount, targetMember: creds.memberCode, url: creds.followUrl });
              if (!startRes || startRes.ok === true || startRes.reason !== "follow_login_unconfirmed") break;
            }
            const keepWaiting = await waitCancelable(3000);
            if (!keepWaiting) return null;
          }
        }
      }
      return startRes;
    })
      .then((res) => {
        const validToken = typeof res?.runToken === "string" && res.runToken.trim().length > 0;
        if (activePlanActivators[planName] !== activation || !isRealBetModeActive) {
          if (res?.ok === true) {
            if (validToken) requestPlanFollowPause(planName, res.runToken, api);
            else demoMessage(`[${planName}] 后台暂停未确认：旧启动回复缺少有效标记，请核对后台状态。`, "status-red");
          }
          return;
        }
        delete activePlanActivators[planName];
        if (!res || !res.ok || !validToken) {
          if (res?.ok === true) requestPlanFollowPause(planName, undefined, api);
          if (res && res.reason === "confirmation_pending") pausePlanForConfirmation(planName);
          else {
            stopPlanFollowing(planName, row);
            if (res && res.reason === "follow_login_fatal") {
              badge.className = "pill-badge pill-red plan-status-badge";
              badge.textContent = "登录失败";
              demoMessage(`[${planName}] 跟单帐号登录失败（${res.message || "请核对帐号资料"}），已停止等待。`, "status-red");
            } else if (res && res.reason === "follow_login_unconfirmed") {
              badge.className = "pill-badge pill-red plan-status-badge";
              badge.textContent = "跟投未启动";
              demoMessage(`[${planName}] 无法确认跟单帐号已登录，请先验证跟单帐号登录后再启动跟投。`, "status-red");
            } else {
              badge.textContent = "已暂停";
            }
          }
          return;
        }
        planFollowRunTokens[planName] = res.runToken;
        badge.className = "pill-badge pill-green plan-status-badge";
        badge.textContent = "● 跟单中";
        badge.innerHTML = `<span class="live-dot-indicator">●</span>跟单中`;
        for (const [key, owner] of planUncertainOrderKeys) {
          if (owner === planName) planUncertainOrderKeys.delete(key);
        }
        activatePlanOrderMonitor();
      }).catch(() => {
        if (activePlanActivators[planName] !== activation) return;
        stopPlanFollowing(planName, row);
        badge.textContent = "已暂停";
      });
  } else {
    activatePlanOrderMonitor();
  }
}

function requestPlanFollowPause(planName, runToken, api) {
  const unconfirmed = () => demoMessage(`[${planName}] 后台暂停未确认，请切换模拟模式并核对网站注单。`, "status-red");
  try {
    if (!api || typeof api.pauseRealFollowing !== "function") { unconfirmed(); return; }
    Promise.resolve(api.pauseRealFollowing({ planName, runToken }))
      .then(result => { if (result?.ok !== true) unconfirmed(); }, unconfirmed);
  } catch (_) { unconfirmed(); }
}

function stopPlanFollowing(planName, row, { silent = true } = {}) {
  if (typeof plansAutoResumeFollowAfterSharedOnline !== "undefined") {
    plansAutoResumeFollowAfterSharedOnline.delete(planName);
  }
  const runToken = planFollowRunTokens[planName];
  const wasStarting = Boolean(activePlanActivators[planName]);
  delete planFollowRunTokens[planName];
  const api = typeof window !== "undefined" && (window.ctb988 || window.ctb988Api);
  if (runToken || wasStarting) requestPlanFollowPause(planName, runToken, api);
  if (typeof activePlanActivators !== "undefined" && activePlanActivators[planName]) {
    delete activePlanActivators[planName];
  }
  if (activePlanMonitors[planName]) {
    clearInterval(activePlanMonitors[planName]);
    delete activePlanMonitors[planName];
  }
  delete activePlanConnecting[planName];

  if (row) {
    const badge = row.querySelector(".plan-status-badge");
    const btnMember = row.querySelector(".btn-plan-member");
    const isScanning = btnMember && btnMember.dataset.scanning === "true";

    if (badge) {
      if ((badge.textContent || "").includes("结果待确认")) {
        badge.className = "pill-badge pill-orange plan-status-badge";
        badge.textContent = "结果待确认 · 跟投已暂停";
      } else if (isScanning) {
        badge.className = "pill-badge pill-green plan-status-badge";
        badge.textContent = "● 扫描中";
        badge.innerHTML = `<span class="live-dot-indicator">●</span>扫描中`;
      } else {
        badge.className = "pill-badge pill-red plan-status-badge";
        badge.textContent = "已暂停";
      }
    }
    const toggleBtn = row.querySelector(".btn-plan-toggle");
    if (toggleBtn) {
      toggleBtn.textContent = "跟投";
      if (isScanning) {
        toggleBtn.disabled = false;
        toggleBtn.title = "点击启动或暂停跟投";
      } else {
        toggleBtn.disabled = true;
        toggleBtn.title = "请先点击【开始扫描】";
      }
    }
  }
  syncPlanPnlIdleState(planName, row);
  if (!silent) {
    const nowMs = Date.now();
    const prevPauseTs = stopPlanFollowing._lastMsgAt?.get?.(planName) || 0;
    if (!stopPlanFollowing._lastMsgAt) stopPlanFollowing._lastMsgAt = new Map();
    if (nowMs - prevPauseTs > 1500) {
      stopPlanFollowing._lastMsgAt.set(planName, nowMs);
      demoMessage(`[${planName}] 暂停跟投`, "status-demo");
    }
  }
}

// ==========================================
// 跟单方案实时盈亏（读取跟单帐号真实输赢 My P/L）
// 规则：正数普通黑字、负数普通红字、0为灰字，全都不加粗
// 每个方案本次手动开始扫描后才读取盈亏；与 20 秒保活合二为一，停止扫描与跟投 2 分钟后自动停读。
// ==========================================
const PNL_REFRESH_INTERVAL_MS = 10000;
const PNL_IDLE_STOP_DELAY_MS = 2 * 60 * 1000;
const planFollowPnlCache = {};
const accountFollowPnlCache = new Map();
const loggedInFollowAccounts = new Set();
const planPnlScanAccess = new Map();
const pnlReadVersions = new Map();

function isPlanScanningOrFollowing(planName, row) {
  const scanning = row?.querySelector?.(".btn-plan-member")?.dataset?.scanning === "true";
  const following = Boolean(
    (typeof planFollowRunTokens !== "undefined" && planFollowRunTokens?.[planName])
    || (typeof activePlanActivators !== "undefined" && activePlanActivators?.[planName])
    || (typeof activePlanMonitors !== "undefined" && activePlanMonitors?.[planName])
    || (typeof activePlanConnecting !== "undefined" && activePlanConnecting?.[planName])
  );
  return Boolean(scanning || following);
}

function syncPlanPnlIdleState(planName, row, now = Date.now()) {
  const access = planPnlScanAccess.get(planName);
  if (!access) return;
  if (isPlanScanningOrFollowing(planName, row)) {
    access.stoppedAt = null;
  } else if (access.stoppedAt == null) {
    access.stoppedAt = now;
  }
}

function shouldPollPlanPnl(planName, row, access, now = Date.now()) {
  if (!access) return false;
  if (isPlanScanningOrFollowing(planName, row)) {
    access.stoppedAt = null;
    return true;
  }
  if (access.stoppedAt == null) {
    access.stoppedAt = now;
  }
  return now - access.stoppedAt < PNL_IDLE_STOP_DELAY_MS;
}

function beginPnlRead(sourceKey) {
  const version = {};
  pnlReadVersions.set(sourceKey, version);
  return version;
}

function pnlAccountKey(creds) {
  const account = String(creds?.followAccount || "").trim();
  if (!account) return "";
  const site = normalizeSiteOrigin(creds?.followUrl || "https://www.ctb288.net");
  return site ? `${site}\n${account}` : "";
}

function planPnlAccess(planName, sourceKey) {
  const access = planPnlScanAccess.get(planName);
  if (!access) return null;
  const currentConfig = planConfigs[planName];
  if (!currentConfig || access.sourceKey !== sourceKey) {
    planPnlScanAccess.delete(planName);
    delete planFollowPnlCache[planName];
    return null;
  }
  // 编辑保存同一跟单账号的方案倍率/金额时，仅更新 config 引用，不清空盈亏刷新权限
  if (access.config !== currentConfig) {
    access.config = currentConfig;
  }
  return access;
}

function allowPlanPnlAfterScan(planName, creds) {
  const sourceKey = pnlAccountKey(creds);
  const config = planConfigs[planName];
  if (!sourceKey || !config) return;
  const existing = planPnlAccess(planName, sourceKey);
  if (existing) {
    existing.stoppedAt = null;
    return;
  }
  planPnlScanAccess.set(planName, { config, sourceKey, stoppedAt: null });
  // 同一个跟单账号如果已有另一个方案读到实时盈亏，直接互通复用，不再清空成「未登录/登录中」
  const shared = accountFollowPnlCache.get(sourceKey);
  if (shared && shared.state === "current") {
    planFollowPnlCache[planName] = shared;
  } else {
    delete planFollowPnlCache[planName];
  }
}

function planPnlCache(planName, row, sourceKey) {
  const key = sourceKey !== undefined ? sourceKey
    : typeof getPlanCredentials === "function" ? pnlAccountKey(getPlanCredentials(planName, row)) : "";
  const shared = key && accountFollowPnlCache.get(key);
  if (shared && shared.state === "current") {
    planFollowPnlCache[planName] = shared;
    return shared;
  }
  if (!planPnlAccess(planName, key)) return null;
  const cached = planFollowPnlCache[planName];
  if (cached?.sourceKey === key) return cached;
  return null;
}

function planPnlTitle(cached) {
  if (cached?.available) return `最后成功更新：${new Date(cached.updatedAt).toLocaleTimeString("zh-CN", { hour12: false })}`;
  return cached?.errorText || "尚未核实跟单帐号的登录状态";
}

function paintPlanPnlCell(cell, cached) {
  const text = cached?.text || "未登录";
  if (cell.textContent !== text) cell.textContent = text;
  cell.className = cached?.className || "pl-amount-zero col-pl";
  cell.style.color = cached?.color || "var(--text-secondary)";
  cell.style.fontWeight = "normal";
  if (cell.dataset) cell.dataset.pnlState = cached?.state || "logged-out";
  cell.title = planPnlTitle(cached);
}

function planPnlCellHtml(planName, row) {
  const cached = planPnlCache(planName, row);
  return `<td class="${cached?.className || 'pl-amount-zero col-pl'}" data-pnl-state="${cached?.state || 'logged-out'}" title="${planPnlTitle(cached)}" style="text-align:center;color:${cached?.color || 'var(--text-secondary)'};font-weight:normal;font-size:11px;">${cached?.text || '未登录'}</td>`;
}

function setPlanPnlUnavailable(planName, reason, sourceKey, currentRows) {
  const labels = { no_session: "请登录跟单帐号", no_cookies: "请登录跟单帐号", session_expired: "登录已失效",
    account_mismatch: "帐号未核对通过", plan_unavailable: "方案暂不可读取", pnl_not_found: "未读到网站盈亏",
    pnl_ambiguous: "网站盈亏字段不明确", incomplete_response: "网页读取不完整", timeout: "网站读取超时" };
  const loggedOut = ["no_session", "no_cookies", "session_expired"].includes(reason);
  const cached = { sourceKey, available: false, state: loggedOut ? "logged-out" : "failed",
    text: loggedOut ? "未登录" : "读取中", errorText: labels[reason] || "盈亏读取失败" };
  storePlanPnlDisplay(planName, cached, currentRows);
}

function storePlanPnlDisplay(planName, cached, currentRows) {
  planFollowPnlCache[planName] = cached;
  const sourceKey = cached && cached.sourceKey;
  if (sourceKey) {
    if (cached.state === "current") {
      accountFollowPnlCache.set(sourceKey, cached);
      loggedInFollowAccounts.add(sourceKey);
      if (typeof rememberVerifiedFollowAccount === "function") rememberVerifiedFollowAccount(sourceKey);
    } else if (cached.state === "logged-out") {
      accountFollowPnlCache.delete(sourceKey);
      loggedInFollowAccounts.delete(sourceKey);
    }
  }
  const rows = ((cached?.state === "current" || cached?.state === "logged-out") && sourceKey)
    ? document.querySelectorAll("#demo-plan-table tbody tr")
    : (currentRows || document.querySelectorAll("#demo-plan-table tbody tr"));
  rows.forEach(row => {
    const name = row.querySelector("td strong")?.textContent.trim() || row.dataset.planName;
    if (name === planName) {
      const cell = row.querySelector(".col-pl");
      if (cell) paintPlanPnlCell(cell, cached);
    } else if ((cached?.state === "current" || cached?.state === "logged-out") && sourceKey) {
      // 同一个跟单账号多方案完全共用一份实时盈亏与掉线状态，避免某个方案仍停在旧数字导致看门狗漏触发重连
      const rowKey = typeof getPlanCredentials === "function" ? pnlAccountKey(getPlanCredentials(name, row)) : "";
      if (rowKey === sourceKey) {
        planFollowPnlCache[name] = cached;
        const cell = row.querySelector(".col-pl");
        if (cell) paintPlanPnlCell(cell, cached);
      }
    }
  });
}

function setAccountPnlLoggingInState(sourceKey, mode) {
  if (!sourceKey || typeof document === "undefined") return;
  const isCurrent = accountFollowPnlCache.get(sourceKey)?.state === "current";
  if (mode === "logging-in" && isCurrent) return;
  const rows = document.querySelectorAll("#demo-plan-table tbody tr");
  rows.forEach((row) => {
    const name = row.querySelector("td strong")?.textContent.trim() || row.dataset.planName || "";
    if (!name) return;
    const rowKey = typeof getPlanCredentials === "function" ? pnlAccountKey(getPlanCredentials(name, row)) : "";
    if (rowKey !== sourceKey) return;
    const cell = row.querySelector(".col-pl");
    if (!cell) return;
    const currentState = cell.dataset?.pnlState || "logged-out";
    if (mode === "logging-in") {
      if (currentState !== "logged-out" && currentState !== "") return;
      const next = { sourceKey, available: false, state: "logging-in", text: "登录中", errorText: "正在登录跟单帐号" };
      if (!planFollowPnlCache[name] || planFollowPnlCache[name].state === "logged-out") {
        planFollowPnlCache[name] = next;
      }
      paintPlanPnlCell(cell, next);
    } else if (mode === "reading") {
      if (currentState !== "logging-in" || isCurrent) return;
      const next = { sourceKey, available: false, state: "reading", text: "读取中", errorText: "正在读取盈亏" };
      if (planFollowPnlCache[name]?.state === "logging-in") planFollowPnlCache[name] = next;
      paintPlanPnlCell(cell, next);
    } else if (mode === "logged-out") {
      if (currentState !== "logging-in") return;
      const next = { sourceKey, available: false, state: "logged-out", text: "未登录", errorText: "尚未核实跟单帐号的登录状态" };
      if (planFollowPnlCache[name]?.state === "logging-in") planFollowPnlCache[name] = next;
      paintPlanPnlCell(cell, next);
    }
  });
}

function finishPlanPnlLogin(planName, success = false, row) {
  const cached = planPnlCache(planName, row);
  if (cached?.state !== "logging-in") return;
  const rows = row ? [row] : undefined;
  if (success) {
    storePlanPnlDisplay(planName, { sourceKey: cached.sourceKey, state: "reading",
      text: "读取中", errorText: "正在读取盈亏" }, rows);
    if (typeof triggerGlobalPnlPoll === "function") void triggerGlobalPnlPoll();
  } else {
    setPlanPnlUnavailable(planName, "no_session", cached.sourceKey, rows);
  }
}

function formatPnlAmount(val) {
  const num = Number(val);
  const absFormatted = Math.abs(num).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return num < 0 ? `-${absFormatted}` : absFormatted;
}

function updatePlanPnlCell(planName, pnlVal, sourceKey, currentRows) {
  if (typeof pnlVal !== "number" && (typeof pnlVal !== "string" || !/^[+-]?\d+(?:\.\d{1,2})?$/.test(pnlVal))) return false;
  const num = Number(pnlVal);
  if (!Number.isFinite(num)) return false;

  const formatted = formatPnlAmount(num);
  let className = "pl-amount-zero col-pl";
  let color = "var(--text-secondary)";

  if (num > 0) {
    className = "pl-amount-positive col-pl";
    color = "#1c1c1e"; // 普通黑色
  } else if (num < 0) {
    className = "pl-amount-negative col-pl";
    color = "#d70015"; // 普通红色
  }

  storePlanPnlDisplay(planName, {
    text: formatted,
    className,
    color,
    updatedAt: Date.now(),
    available: true,
    state: "current",
    sourceKey: sourceKey || (typeof getPlanCredentials === "function" ? pnlAccountKey(getPlanCredentials(planName)) : ""),
  }, currentRows);
  return true;
}

function applyPlanPnlResult(planName, result, sourceKey, currentRows) {
  const simulated = result?.dryRun || result?.testMode;
  if (!simulated && result?.ok === true && updatePlanPnlCell(planName, result.pnl, sourceKey, currentRows)) return;
  if (planPnlCache(planName, null, sourceKey)?.state === "logging-in") return;
  const errCode = simulated ? "no_session" : result?.error || "fetch_failed";
  setPlanPnlUnavailable(planName, errCode, sourceKey, currentRows);
  // 真掉线（session_expired）立刻触发自动重连并同步拉回桌面窗口，不等看门狗白等 10 秒
  if (!simulated && errCode === "session_expired"
    && typeof isAutoReconnectEnabled === "function" && isAutoReconnectEnabled()
    && typeof triggerFollowAccountReconnect === "function") {
    let row = Array.isArray(currentRows) ? currentRows[0] : null;
    if (!row && typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
      row = Array.from(document.querySelectorAll("#demo-plan-table tbody tr")).find(
        (r) => (r.querySelector("td strong")?.textContent.trim() || r.dataset.planName || "") === planName
      ) || null;
    }
    if (isPlanScanningOrFollowing(planName, row)) {
      const cfg = planConfigs[planName];
      if (cfg?.followAccount) {
        triggerFollowAccountReconnect(cfg.followAccount, planName, cfg.followUrl || "https://www.ctb288.net");
      }
    }
  }
}

let pnlRefresherTimer = null;
let triggerGlobalPnlPoll = null;
const pendingPlanPnlReads = new Map();
function startGlobalPnlRefresher() {
  if (pnlRefresherTimer) return;
  const poll = async () => {
    if (!window.ctb988 || typeof window.ctb988.fetchFollowPnl !== "function") return;
    const rows = document.querySelectorAll("#demo-plan-table tbody tr");
    if (!rows || rows.length === 0) return;

    const now = Date.now();
    const groups = new Map();
    for (const row of rows) {
      const strongEl = row.querySelector("td strong");
      const planName = strongEl ? strongEl.textContent.trim() : (row.dataset.planName || "");
      if (!planName) continue;
      const creds = getPlanCredentials(planName, row);
      const key = pnlAccountKey(creds);
      const access = planPnlAccess(planName, key);
      const cached = planPnlCache(planName, row, key);
      const cell = row.querySelector(".col-pl");
      if (cell) paintPlanPnlCell(cell, cached);
      if (cached?.state === "logging-in") continue;
      if (!shouldPollPlanPnl(planName, row, access, now)) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ planName, access, pendingLogin: cached?.state === "logging-in" ? cached : null,
        followUrl: creds.followUrl || "https://www.ctb288.net", followAccount: creds.followAccount });
    }
    for (const [key, plans] of groups) {
      if (pendingPlanPnlReads.has(key)) continue;
      const first = plans[0];
      const version = beginPnlRead(key);
      const task = Promise.resolve().then(() => window.ctb988.fetchFollowPnl({
        planName: first.planName, url: first.followUrl, username: first.followAccount,
      })).catch(() => ({ ok: false, error: "fetch_failed" })).then(res => {
        if (pnlReadVersions.get(key) !== version) return;
        // Resolve current rows after the reply, once for all plans sharing this account.
        const currentRows = new Map();
        for (const row of document.querySelectorAll("#demo-plan-table tbody tr")) {
          const name = row.querySelector("td strong")?.textContent.trim() || row.dataset.planName;
          if (!currentRows.has(name)) currentRows.set(name, []);
          currentRows.get(name).push(row);
        }
        for (const item of plans) {
          const planRows = currentRows.get(item.planName);
          const row = planRows && planRows[0];
          if (!row || planPnlAccess(item.planName, pnlAccountKey(getPlanCredentials(item.planName, row))) !== item.access) continue;
          if (item.pendingLogin && planPnlCache(item.planName, row, key) !== item.pendingLogin) continue;
          applyPlanPnlResult(item.planName, res, key, planRows);
        }
      }).finally(() => { if (pendingPlanPnlReads.get(key) === task) pendingPlanPnlReads.delete(key); });
      pendingPlanPnlReads.set(key, task);
    }
  };

  triggerGlobalPnlPoll = poll;
  const safeInterval = typeof setInterval === "function" ? setInterval : (typeof window !== "undefined" && typeof window.setInterval === "function" ? window.setInterval : null);
  const safeTimeout = typeof setTimeout === "function" ? setTimeout : (typeof window !== "undefined" && typeof window.setTimeout === "function" ? window.setTimeout : null);

  if (safeInterval) {
    pnlRefresherTimer = safeInterval(poll, PNL_REFRESH_INTERVAL_MS);
    if (typeof pnlRefresherTimer.unref === "function") {
      pnlRefresherTimer.unref();
    }
  }
  if (safeTimeout) {
    safeTimeout(poll, 500);
  }
}

const pendingAutoFollowPlans = new Set();
document.getElementById("demo-start").addEventListener("click", () => {
  const rows = [...document.querySelectorAll("#demo-plan-table tbody tr")];
  if (!rows.length) return;

  const findRowByPlan = (name) => [...document.querySelectorAll("#demo-plan-table tbody tr")]
    .find((r) => (((r.querySelector("td strong") || {}).textContent || r.dataset.planName || "").trim()) === name) || null;

  const isPlanReady = (planName, r) => {
    if (!r) return false;
    const scanBtn = r.querySelector(".btn-plan-member");
    const followBtn = r.querySelector(".btn-plan-toggle");
    if (!scanBtn || scanBtn.dataset.scanning !== "true") return false;
    if (!followBtn || followBtn.disabled) return false;
    if (typeof getRealScanToken !== "function") return true;
    return Boolean(getRealScanToken(planName));
  };

  // 第一下：若有尚未开始扫描的方案，先全部触发开始扫描，不直接启动跟投
  let triggeredScanCount = 0;
  for (const row of rows) {
    const scanBtn = row.querySelector(".btn-plan-member");
    if (scanBtn && scanBtn.dataset.scanning !== "true" && !scanBtn.disabled) {
      try {
        scanBtn.click();
        triggeredScanCount++;
      } catch (_) {}
    }
  }
  if (triggeredScanCount > 0) {
    demoMessage(`已触发 ${triggeredScanCount} 个方案开始扫描，登录就绪后再点一次「全部跟投」即可启动跟投。`, "status-orange");
    return;
  }

  // 第二下：所有方案均已在扫描中，已就绪的立刻跟投，登录/取数中的就绪后自动跟投
  let startedNow = 0;
  let queuedCount = 0;

  for (const row of rows) {
    const planName = ((row.querySelector("td strong") || {}).textContent || row.dataset.planName || "方案").trim();
    const badge = row.querySelector(".plan-status-badge");
    if (badge && (badge.textContent.includes("跟单中") || badge.textContent.includes("演示中"))) continue;

    if (isPlanReady(planName, row)) {
      pendingAutoFollowPlans.delete(planName);
      startPlanFollowing(planName, row);
      startedNow++;
      continue;
    }

    if (!pendingAutoFollowPlans.has(planName)) {
      pendingAutoFollowPlans.add(planName);
      const deadline = Date.now() + 180000;
      const tick = () => {
        if (!pendingAutoFollowPlans.has(planName)) return;
        const curRow = findRowByPlan(planName);
        if (!curRow || Date.now() >= deadline) {
          pendingAutoFollowPlans.delete(planName);
          return;
        }
        const curScanBtn = curRow.querySelector(".btn-plan-member");
        if (!curScanBtn || curScanBtn.dataset.scanning !== "true") {
          pendingAutoFollowPlans.delete(planName);
          return;
        }
        const curBadge = curRow.querySelector(".plan-status-badge");
        if (curBadge && (curBadge.textContent.includes("跟单中") || curBadge.textContent.includes("演示中"))) {
          pendingAutoFollowPlans.delete(planName);
          return;
        }
        if (isPlanReady(planName, curRow)) {
          pendingAutoFollowPlans.delete(planName);
          startPlanFollowing(planName, curRow);
          demoMessage(`[${planName}] 登录与扫描数据已就绪，已自动启动跟投。`, "status-green");
          return;
        }
        setTimeout(tick, 500);
      };
      setTimeout(tick, 500);
    }
    queuedCount++;
  }

  if (startedNow > 0 && queuedCount === 0) {
    demoMessage(isRealBetModeActive
      ? `已启动 ${startedNow} 个方案的真实跟投。`
      : `已启动 ${startedNow} 个方案的模拟跟投（未提交真实注单）。`, "status-green", !isRealBetModeActive);
  } else if (queuedCount > 0) {
    const head = startedNow > 0 ? `已先启动 ${startedNow} 个就绪方案；` : "";
    demoMessage(`${head}其余 ${queuedCount} 个方案登录与数据就绪后将自动启动跟投。`, "status-orange");
  } else {
    demoMessage("所有方案均已处于跟单中。", "status-green");
  }
});

document.getElementById("demo-pause").addEventListener("click", () => {
  pendingAutoFollowPlans.clear();
  if (window.ctb988 && typeof window.ctb988.pauseAllFollowing === "function") {
    const unconfirmed = () => demoMessage("后台全部暂停未确认。", "status-red");
    try {
      Promise.resolve(window.ctb988.pauseAllFollowing())
        .then(result => { if (result?.ok !== true) unconfirmed(); }, unconfirmed);
    } catch (_) { unconfirmed(); }
  }
  const rows = document.querySelectorAll("#demo-plan-table tbody tr");
  rows.forEach((row) => {
    const strongEl = row.querySelector("td strong");
    const planName = strongEl ? strongEl.textContent.trim() : (row.dataset.planName || "方案");
    const btnMember = row.querySelector(".btn-plan-member");
    const toggleBtn = row.querySelector(".btn-plan-toggle");
    const badge = row.querySelector(".plan-status-badge");

    const wasScanning = Boolean(btnMember && btnMember.dataset.scanning === "true");
    const wasFollowing = Boolean(
      (badge && (badge.textContent || "").includes("跟单中"))
      || activePlanActivators[planName]
      || activePlanMonitors[planName]
    );
    planScanStartAttempts.delete(planName);
    finishPlanPnlLogin(planName, false, row);
    if (typeof planScanReconnectCooldown !== "undefined") {
      planScanReconnectCooldown.set(planName, Date.now() + 86400000);
    }
    if (wasScanning) {
      btnMember.dataset.scanning = "false";
      btnMember.textContent = "开始扫描";
      btnMember.classList.remove("btn-ready-green", "btn-scanning");
      if (window.ctb988 && typeof window.ctb988.pausePlanSession === "function") {
        const unconfirmed = () => demoMessage(`[${planName}] 后台停止扫描未确认。`, "status-red");
        try {
          Promise.resolve(window.ctb988.pausePlanSession({ planName, stopScan: true, disconnect: true }))
            .then(result => { if (result?.ok !== true) unconfirmed(); }, unconfirmed);
        } catch (_) { unconfirmed(); }
      }
    }
    stopPlanFollowing(planName, row, { silent: true });
    if (wasFollowing) {
      demoMessage(`[${planName}] 暂停跟投`, "status-demo");
    } else if (wasScanning) {
      demoMessage(`[${planName}] 暂停扫描`, "status-demo");
    }
    if (badge && !(badge.textContent || "").includes("结果待确认")) {
      badge.className = "pill-badge pill-red plan-status-badge";
      badge.textContent = "已暂停";
    }
    if (toggleBtn) {
      toggleBtn.disabled = true;
      toggleBtn.textContent = "跟投";
      toggleBtn.title = "请先点击【开始扫描】";
    }
  });
  demoMessage("本地跟投与扫描已停止；后台暂停状态以确认结果为准。", "status-demo");
});


function setPlanActionButtonsReady(planName, mode, isReady) {
  const rows = document.querySelectorAll("#demo-plan-table tbody tr");
  rows.forEach((row) => {
    const strongEl = row.querySelector("td strong");
    const pName = strongEl ? strongEl.textContent.trim() : (row.dataset.planName || "");
    if (pName === planName) {
      if (!mode || mode === "member") {
        const btnMember = row.querySelector(".btn-plan-member");
        if (btnMember) {
          if (btnMember.dataset.scanning === "true") {
            // 扫描中保持【● 停止扫描】状态，不覆盖文案
          } else {
            // 取消自动变绿与篡改文字：未启动扫描时，严格保持普通灰色的【开始扫描】
            btnMember.classList.remove("btn-ready-green", "btn-scanning");
            btnMember.textContent = "开始扫描";
          }
        }
      }
      if (!mode || mode === "subhistory") {
        const btnSub = row.querySelector(".btn-plan-subhistory");
        if (btnSub) {
          if (isReady) {
            btnSub.classList.add("btn-ready-green");
            btnSub.textContent = "● 子帐交易记录";
          } else {
            btnSub.classList.remove("btn-ready-green");
            btnSub.textContent = "子帐交易记录";
          }
        }
      }
    }
  });
}

const openingWindowLocks = new Set();

async function openPlanMemberWindow(plan, row) {
  const lockKey = `${plan}_member`;
  if (openingWindowLocks.has(lockKey)) return;
  openingWindowLocks.add(lockKey);
  try {
    const creds = getPlanCredentials(plan, row);
    const cfg = planConfigs[plan] || {};
    const followAccount = cfg.followAccount || creds.followAccount;
    const followPwd = cfg.followPwd || creds.followPwd;
    const followPin = cfg.followPin || creds.followPin;

    if (!followAccount) {
      demoMessage(`[${plan}] 未配置跟单账号，请先在方案设置中填写账号密码`, "status-red");
      return;
    }


  if (window.ctb988 && typeof window.ctb988.openChromeWorkflow === "function") {
    try {
      demoMessage(`[${plan}] 正在打开跟单帐号网页...`, "status-orange");
      const res = await window.ctb988.openChromeWorkflow({
        mode: "member",
        planName: plan,
        url: creds.followUrl,
        username: followAccount,
        password: followPwd,
        pin: followPin,
        openActiveSession: true,
        raceType: "3H",
      });
      if (res && res.alreadyOpen) {
        demoMessage(`[${plan}] 【提示】跟单帐号（${creds.followAccount}）操作窗口已在打开状态，已自动为您置顶到前台！`, "status-green");
      } else if (res && res.windowOpened) {
        const hints = { login_required: "请在打开的网页中手动登录", site_shield: "网页要求安全校验，请查看浏览器提示",
          navigation_failed: "网页加载失败，窗口已保留，请检查网络后手动刷新", view_ready: "网页已打开" };
        demoMessage(`[${plan}] 跟单帐号窗口已打开；${hints[res.reason] || "请查看网页"}`, res.reason === "view_ready" ? "status-green" : "status-orange");
      } else if (res && res.status === "pending") {
        pendingOpenWindowRequests[`${plan}_member`] = {
          mode: "member",
          planName: plan,
          url: creds.followUrl,
          username: followAccount,
          password: followPwd,
          pin: followPin,
          raceType: "3H",
        };
        demoMessage(`[${plan}] 跟单帐号正在后台静默登录中，登好后将自动为您打开窗口...`, "status-orange");
      } else if (res && (res.notReady || res.reason === "not_logged_in")) {
        demoMessage(`[${plan}] 请先点本方案的「开始扫描」连接跟单帐号。`, "status-orange");
      } else if (res && res.ok) {
        demoMessage(`[${plan}] 已发送开窗请求，尚未确认窗口打开`, "status-orange");
      } else {
        const failures = { spawn_error: "开窗程序启动失败", page_unavailable: "浏览器未能打开网页",
          window_open_timeout: "等待浏览器打开超时，请检查是否已有窗口" };
        demoMessage(`[${plan}] ${failures[res?.error] || "开窗失败，请检查软件连接及网址"}`, "status-red");
      }
    } catch (err) {
      demoMessage(`[${plan}] 开窗失败，请检查软件连接后重试`, "status-red");
    }
  } else {
    demoMessage(`[${plan}] 当前环境不能打开会员网页`, "status-red");
  }
  } finally {
    setTimeout(() => {
      openingWindowLocks.delete(lockKey);
    }, 1500);
  }
}

async function openPlanSubhistoryWindow(plan, row, options = {}) {
  const downlineOnly = options.downlineOnly === true;
  if (window.ctb988?.clientRole === "shared") {
    const sharedTarget = planConfigs[plan]?.sharedMemberId || planConfigs[plan]?.memberCode || row?.dataset?.memberCode || "";
    demoMessage(`[${plan}] 正在打开目标会员交易记录网页...`, "status-orange");
    const res = await window.ctb988.sharingViewRecords(sharedTarget);
    if (res && res.alreadyOpen) {
      demoMessage(`[${plan}] 【提示】跟投目标交易记录窗口已在打开状态，已自动为您置顶到前台！`, "status-green");
    } else if (res && res.ok) {
      demoMessage(`[${plan}] 目标会员交易记录窗口已打开`, "status-green");
    } else if (res && res.ok === false) {
      demoMessage(`[${plan}] 无法打开交易记录窗口：${res.error || "请先在方案设置中选择共享会员并保存方案"}`, "status-red");
    }
    return res;
  }
  const creds = getPlanCredentials(plan, row);
  if (!creds.subUser) {
    demoMessage(`[${plan}] 未配置子账号，请先在方案设置中选择或填写子账号凭证`, "status-red");
    return;
  }


  if (window.ctb988 && typeof window.ctb988.openChromeWorkflow === "function") {
    try {
      demoMessage(`[${plan}] 正在打开子帐号网页...`, "status-orange");
      const res = await window.ctb988.openChromeWorkflow({
        mode: "subhistory",
        planName: plan,
        url: creds.subUrl,
        username: creds.subUser,
        password: creds.subPwd,
        pin: creds.subPin,
        ...(downlineOnly ? { downline: true } : { targetMemberCode: creds.memberCode, targetMemberName: creds.memberName }),
        openActiveSession: true,
      });
      if (res && res.alreadyOpen) {
        demoMessage(`[${plan}] 【提示】跟投目标（${creds.memberCode}）交易记录窗口已在打开状态，已自动为您置顶到前台！`, "status-green");
      } else if (res && res.windowOpened) {
        const hints = { login_required: "请在打开的网页中手动登录", site_shield: "网页要求安全校验，请查看浏览器提示",
          navigation_failed: "网页加载失败，窗口已保留，请检查网络后手动刷新", view_ready: "网页已打开" };
        demoMessage(`[${plan}] 子帐号窗口已打开；${hints[res.reason] || "请查看网页"}`, res.reason === "view_ready" ? "status-green" : "status-orange");
      } else if (res && res.status === "pending") {
        pendingOpenWindowRequests[`${plan}_subhistory`] = {
          mode: "subhistory",
          planName: plan,
          url: creds.subUrl,
          username: creds.subUser,
          password: creds.subPwd,
          pin: creds.subPin,
          ...(downlineOnly ? { downline: true } : { targetMemberCode: creds.memberCode, targetMemberName: creds.memberName }),
        };
        demoMessage(`[${plan}] 子帐号正在后台静默登录中，登好后将自动为您打开窗口...`, "status-orange");
      } else if (res && (res.notReady || res.reason === "not_logged_in")) {
        demoMessage(`[${plan}] 请先点本方案的「开始扫描」连接子帐号。`, "status-orange");
      } else if (res && res.ok) {
        demoMessage(`[${plan}] 已发送子帐号开窗请求，尚未确认窗口打开`, "status-orange");
      } else {
        demoMessage(`[${plan}] 子帐号开窗失败，请检查浏览器或软件连接后重试`, "status-red");
      }
    } catch (err) {
      demoMessage(`[${plan}] 子帐号开窗失败，请检查软件连接后重试`, "status-red");
    }
  } else {
    demoMessage(`[${plan}] 当前环境不能打开子帐号网页`, "status-red");
  }
}

if (typeof window !== "undefined") {
  window.openPlanMemberWindow = openPlanMemberWindow;
  window.openPlanSubhistoryWindow = openPlanSubhistoryWindow;
}

const plansWaitingSharedOnline = new Set();
const plansAutoResumeFollowAfterSharedOnline = new Set();
function stopPlanScanLocally(planName, row) {
  plansWaitingSharedOnline.delete(planName);
  plansAutoResumeFollowAfterSharedOnline.delete(planName);
  planScanStartAttempts.delete(planName);
  finishPlanPnlLogin(planName, false, row);
  invalidRealScanTokenByPlan.set(planName, lastMemberHistorySnapshotByPlan[planName]?.scanToken || "");
  const btn = row?.querySelector(".btn-plan-member");
  if (btn) {
    btn.dataset.scanning = "false";
    btn.textContent = "开始扫描";
    btn.classList.remove("btn-ready-green", "btn-scanning");
  }
  stopPlanFollowing(planName, row);
}

function bindDemoPlanTableEvents() {
  document.querySelectorAll(".btn-plan-toggle").forEach((btn) => {
    btn.onclick = () => {
      const row = btn.closest("tr");
      const strongEl = row ? row.querySelector("td strong") : null;
      const plan = btn.dataset.plan || (strongEl ? strongEl.textContent.trim() : "方案");
      const btnMember = row ? row.querySelector(".btn-plan-member") : null;
      const isScanning = btnMember && btnMember.dataset.scanning === "true";

      // 选项 A 防呆拦截：必须先点开始扫描才能点跟投
      if (!isScanning) {
        btn.disabled = true;
        btn.title = "请先点击【开始扫描】";
        demoMessage(`[${plan}] 请先点击【开始扫描】开启实时扫描后再点击【跟投】！`, "status-red");
        return;
      }

      const badge = row ? row.querySelector(".plan-status-badge") : null;
      if (badge) {
        const isRunning = badge.textContent.includes("跟单中") || badge.textContent.includes("演示中")
          || activePlanActivators[plan] || activePlanMonitors[plan];
        if (isRunning) {
          stopPlanFollowing(plan, row, { silent: false });
        } else {
          startPlanFollowing(plan, row);
        }
      } else {
        demoMessage(`[${plan}] 切换跟投/暂停状态`);
      }
    };
  });

  document.querySelectorAll(".btn-plan-member").forEach((btn) => {
    btn.onclick = async (e, { reconnect = false } = {}) => {
      if (e && typeof e.stopPropagation === "function") e.stopPropagation();
      const row = btn.closest("tr");
      const strongEl = row ? row.querySelector("td strong") : null;
      const plan = btn.dataset.plan || (strongEl ? strongEl.textContent.trim() : "方案");
      const isScanning = btn.dataset.scanning === "true";
      const toggleBtn = row ? row.querySelector(".btn-plan-toggle") : null;

      if (reconnect && !isScanning) return;
      if (isScanning && !reconnect) {
        plansWaitingSharedOnline.delete(plan);
        plansAutoResumeFollowAfterSharedOnline.delete(plan);
        planScanStartAttempts.delete(plan);
        finishPlanPnlLogin(plan, false, row);
        // 选项 1：停止扫描联动停止跟投，变回灰色禁用未扫描状态
        if (typeof planHistoryConsecutiveFailures !== "undefined" && planHistoryConsecutiveFailures) {
          planHistoryConsecutiveFailures[plan] = 0;
        }
        if (typeof planScanReconnectCooldown !== "undefined") {
          planScanReconnectCooldown.set(plan, Date.now() + 86400000);
        }
        btn.dataset.scanning = "false";
        btn.textContent = "开始扫描";
        btn.classList.remove("btn-ready-green", "btn-scanning");

        // 联动停止该方案跟投
        stopPlanFollowing(plan, row, { silent: true });

        const badge = row ? row.querySelector(".plan-status-badge") : null;
        if (badge && !badge.textContent.includes("结果待确认")) {
          badge.className = "pill-badge pill-red plan-status-badge";
          badge.textContent = "已暂停";
        }
        if (toggleBtn) {
          toggleBtn.disabled = true;
          toggleBtn.textContent = "跟投";
          toggleBtn.title = "请先点击【开始扫描】";
        }

        const unconfirmed = () => demoMessage(`[${plan}] 后台停止扫描未确认。`, "status-red");
        if (window.ctb988 && typeof window.ctb988.pausePlanSession === "function") {
          try {
            Promise.resolve(window.ctb988.pausePlanSession({ planName: plan, stopScan: true, disconnect: true }))
              .then(result => { if (result?.ok !== true) unconfirmed(); }, unconfirmed);
          } catch (_) { unconfirmed(); }
        } else { unconfirmed(); }
        demoMessage(`[${plan}] 暂停扫描`, "status-demo");
        return;
      }

      // 开始并发登录与 3 秒未结算注单实时扫描
      if (typeof planHistoryConsecutiveFailures !== "undefined" && planHistoryConsecutiveFailures) {
        planHistoryConsecutiveFailures[plan] = 0;
      }
      if (typeof planScanReconnectCooldown !== "undefined") {
        planScanReconnectCooldown.delete(plan);
        planScanReconnectAttempts.delete(plan);
        plansRequiringLogin.delete(plan);
      }
      const creds = getPlanCredentials(plan, row);
      const followAcc = creds.followAccount;
      const followPwd = creds.followPwd;
      const subUser = creds.subUser;
      const subPwd = creds.subPwd;
      const memberCode = creds.memberCode;
      const memberName = creds.memberName;

      const shared = window.ctb988?.clientRole === "shared";
      if (!creds.cfg.memberCode || memberCode !== creds.cfg.memberCode
        || (shared ? !creds.cfg.sharedMemberId : (!creds.cfg.subAccount || !subUser || !subPwd || !creds.subUrl))) {
        demoMessage(`[${plan}] 【提示】请先在方案设置中配置完整的目标会员${shared ? "（共享会员）" : "与子账号凭证（含密码）"}`, "status-red");
        return;
      }
      if (!shared && !/^\d+$/.test(String(creds.subPin || "").trim())) {
        demoMessage(`[${plan}] 子帐号PIN未填写或格式不正确，请补填后再开始扫描。`, "status-red");
        return;
      }
      const hasFollowAccount = Boolean(creds.cfg.followAccount && followAcc === creds.cfg.followAccount && followPwd
        && /^\d+$/.test(String(creds.followPin || "").trim()));

      const scanAttempt = {};
      planScanStartAttempts.set(plan, scanAttempt);
      const fingerprint = JSON.stringify(creds);
      const isCurrentAttempt = () => planScanStartAttempts.get(plan) === scanAttempt
        && btn.isConnected && btn.dataset.scanning === "true" && planConfigs[plan] === creds.cfg
        && JSON.stringify(getPlanCredentials(plan, row)) === fingerprint;
      const failStart = (reason) => {
        if (!isCurrentAttempt()) return;
        if (reason === "shared_member_invalid") {
          const shouldResumeFollow = plansAutoResumeFollowAfterSharedOnline.has(plan)
            || Boolean(planFollowRunTokens[plan] || activePlanActivators[plan] || activePlanMonitors[plan]);
          finishPlanPnlLogin(plan, false, row);
          stopPlanFollowing(plan, row, { silent: true });
          plansWaitingSharedOnline.add(plan);
          if (shouldResumeFollow) plansAutoResumeFollowAfterSharedOnline.add(plan);
          if (btn) { btn.dataset.scanning = "true"; btn.textContent = "停止扫描"; btn.classList.remove("btn-ready-green"); btn.classList.add("btn-scanning"); }
          if (toggleBtn) toggleBtn.disabled = true;
          const badge = row?.querySelector(".plan-status-badge");
          if (badge) { badge.textContent = "共享会员非在线"; badge.className = "pill-badge pill-orange plan-status-badge"; }
          if (!reconnect) demoMessage(`[${plan}] 共享会员非在线，等待重新上线后自动恢复连接。`, "status-orange");
          return;
        }
        if (canRetryPlanScan(reason) && triggerPlanScanReconnect(plan)) return;
        if (planFollowRunTokens[plan]) {
          reportHistoryReadFailure(plan);
          demoMessage(`[${plan}] 扫描连接待恢复：${loginFailureMessage(reason)}。`, "status-orange");
          return;
        }
        stopPlanScanLocally(plan, row);
        demoMessage(`[${plan}] 启动扫描未成功，已暂停本方案，请重新开始扫描。`, "status-red");
        const unconfirmed = () => demoMessage(`[${plan}] 后台停止扫描未确认。`, "status-red");
        try {
          if (typeof window.ctb988?.pausePlanSession !== "function") { unconfirmed(); return; }
          Promise.resolve(window.ctb988.pausePlanSession({ planName: plan, stopScan: true }))
            .then(result => { if (result?.ok !== true) unconfirmed(); }, unconfirmed);
        } catch (_) { unconfirmed(); }
      };

      btn.dataset.scanning = "true";
      if (hasFollowAccount && typeof window.ctb988?.startMemberHistory === "function") allowPlanPnlAfterScan(plan, creds);
      btn.classList.add("btn-ready-green", "btn-scanning");
      btn.textContent = "● 停止扫描";
      btn.innerHTML = `<span class="live-dot-indicator">●</span> 停止扫描`;
      // 重新开始扫描 = 用户有机会调低金额或在网站调高限额，清空「超限额停投」与 1 小时冷却锁。
      if (typeof planLimitStoppedHorseKeys !== "undefined" && planLimitStoppedHorseKeys) planLimitStoppedHorseKeys.delete(plan);
      if (typeof planRejectedCooldownMap !== "undefined" && planRejectedCooldownMap) {
        const prefix = `${plan}_`;
        for (const k of planRejectedCooldownMap.keys()) {
          if (String(k).startsWith(prefix)) planRejectedCooldownMap.delete(k);
        }
      }

      // 选项 A：开始扫描后解锁跟投按键
      if (toggleBtn) {
        toggleBtn.disabled = false;
        toggleBtn.title = "点击启动或暂停跟投";
      }

      const badge = row ? row.querySelector(".plan-status-badge") : null;
      if (badge && !badge.textContent.includes("结果待确认") && !planFollowRunTokens[plan]) {
        badge.className = "pill-badge pill-green plan-status-badge";
        badge.textContent = "● 扫描中";
        badge.innerHTML = `<span class="live-dot-indicator">●</span>扫描中`;
      }

      selectActivePlanForLiveTables(plan, row);
      const sourceKey = hasFollowAccount ? pnlAccountKey(creds) : "";
      const followAlreadyOnline = Boolean(hasFollowAccount && sourceKey && !reconnect
        && (loggedInFollowAccounts.has(sourceKey) || accountFollowPnlCache.get(sourceKey)?.state === "current"));
      demoMessage(hasFollowAccount
        ? (followAlreadyOnline ? `[${plan}] 目标扫描中...` : `[${plan}] 正在连接帐号并扫描注单...`)
        : `[${plan}] 未配置跟单账号，正在扫描目标会员未结算记录…`, "status-green");

      // Source login first probes the saved session; only an expired session relogs.
      // 同一个跟单账号只要已经在线（不论开机预登录还是前一个方案刚登好），直接互通复用，不再重复发起跟单登录！
      if (hasFollowAccount && window.ctb988 && typeof window.ctb988.startBackgroundLogin === "function") {
        if (followAlreadyOnline) {
          const sharedPnl = accountFollowPnlCache.get(sourceKey);
          storePlanPnlDisplay(plan, sharedPnl?.state === "current"
            ? sharedPnl
            : { sourceKey, state: "reading", text: "读取中", errorText: "正在读取盈亏" }, [row]);
          if (sharedPnl?.state !== "current" && typeof triggerGlobalPnlPoll === "function") void triggerGlobalPnlPoll();
          setPlanActionButtonsReady(plan, "member", true);
        } else {
          const cachedPnl = planPnlCache(plan, row, sourceKey);
          if (!reconnect && planPnlAccess(plan, sourceKey) && (!cachedPnl || cachedPnl.state === "logged-out")) {
            storePlanPnlDisplay(plan, { sourceKey, state: "logging-in", text: "登录中",
              errorText: "正在连接跟单帐号" }, [row]);
          }
          const loginWarning = () => {
            if (!isCurrentAttempt()) return;
            finishPlanPnlLogin(plan, false, row);
            demoMessage(`[${plan}] 后台登录请求未完成，请核对帐号登录状态。`, "status-orange");
          };
          try {
            Promise.resolve(window.ctb988.startBackgroundLogin({
              planName: plan,
              preferSavedSession: true,
              followParams: {
                url: creds.followUrl,
                username: followAcc,
                password: followPwd,
                pin: creds.followPin,
              },
            })).then(result => { if (result?.ok !== true) loginWarning(); }, loginWarning);
          } catch (_) { loginWarning(); }
        }
      }

      // 并发 2：目标会员 3 秒轮询抓取
      if (window.ctb988 && typeof window.ctb988.startMemberHistory === "function") {
        try {
          Promise.resolve(window.ctb988.startMemberHistory({
            planName: plan,
            url: creds.subUrl,
            username: subUser,
            password: subPwd,
            pin: creds.subPin,
            targetMemberCode: memberCode,
            targetMemberName: memberName || "",
          })).then((res) => {
            if (!isCurrentAttempt()) return;
            if (res?.ok === true && res.snapshot) {
              syncTargetMemberUnsettledToTables(res.snapshot, plan);
              if (plansAutoResumeFollowAfterSharedOnline.has(plan)) {
                plansAutoResumeFollowAfterSharedOnline.delete(plan);
                const isAlreadyRunning = Boolean(planFollowRunTokens[plan] || activePlanActivators[plan] || activePlanMonitors[plan]);
                if (!isAlreadyRunning && typeof startPlanFollowing === "function") {
                  demoMessage(`[${plan}] 共享会员已恢复上线，正在自动恢复真实跟投...`, "status-green");
                  startPlanFollowing(plan, row);
                }
              }
            } else if (res?.ok === false && res.scanRunning === true) {
              // 自动重登/重读进行中：不提示失败，等重读结果。
              if (res?.retrying !== true) demoMessage(`[${plan}] 本次交易记录读取失败，保留旧记录，等待下一次读取。`, "status-orange");
            } else if (res?.ok !== true) {
              failStart(res?.error);
            }
          }).catch(() => failStart("process_exit"));
        } catch (_) { failStart(); }
      } else { failStart(); }
    };
  });

  document.querySelectorAll(".btn-plan-subhistory").forEach((btn) => {
    btn.onclick = async () => {
      // 没登录成功点击完全没反应（只有真正检测后台登录成功亮绿后才允许秒开，选项 A）
      if (!btn.classList.contains("btn-ready-green") && window.ctb988?.clientRole !== "shared") {
        return;
      }
      const row = btn.closest("tr");
      const strongEl = row ? row.querySelector("td strong") : null;
      const plan = btn.dataset.plan || (strongEl ? strongEl.textContent.trim() : "方案");
      await openPlanSubhistoryWindow(plan, row);
    };
  });

  document.querySelectorAll("#demo-plan-table tbody tr").forEach((row) => {
    row.onclick = (e) => {
      if (e.target.closest("button")) return;
      document.querySelectorAll("#demo-plan-table tbody tr").forEach((r) => r.classList.remove("selected"));
      row.classList.add("selected");
      const strongEl = row.querySelector("td strong");
      const planName = strongEl ? strongEl.textContent.trim() : (row.dataset.planName || "方案一");
      selectActivePlanForLiveTables(planName, row);
    };
  });
  if (typeof renderFollowAccountCards === "function") {
    renderFollowAccountCards();
  }
}
bindDemoPlanTableEvents();

function bindBannerRaceFilter() {
  const raceSelect = document.getElementById("banner-race-select");
  const autoRaceCb = document.getElementById("banner-auto-race-checkbox");
  if (!raceSelect) return;
  if (!raceSelect.dataset) {
    raceSelect.dataset = {};
  }
  if (!raceSelect.dataset.bound) {
    raceSelect.dataset.bound = "true";
    if (typeof raceSelect.addEventListener === "function") {
      raceSelect.addEventListener("change", () => {
        raceSelect.dataset.userManuallySelected = "true";
        if (raceSelect.value === "ALL") {
          if (autoRaceCb && autoRaceCb.checked) {
            autoRaceCb.checked = false;
          }
        }
        if (typeof renderPlanUnsettledTables === "function") {
          renderPlanUnsettledTables(typeof currentActivePlanName !== "undefined" ? currentActivePlanName : undefined);
        }
      });
    }
  }

  if (autoRaceCb) {
    if (!autoRaceCb.dataset) {
      autoRaceCb.dataset = {};
    }
    if (!autoRaceCb.dataset.bound) {
      autoRaceCb.dataset.bound = "true";
      if (autoRaceCb.checked && raceSelect.value === "ALL") {
        raceSelect.value = "01";
        raceSelect.dataset.userManuallySelected = "false";
      }
      if (typeof autoRaceCb.addEventListener === "function") {
        autoRaceCb.addEventListener("change", () => {
          if (autoRaceCb.checked) {
            raceSelect.value = "01";
            raceSelect.dataset.userManuallySelected = "false";
          } else {
            raceSelect.value = "ALL";
          }
          if (typeof renderPlanUnsettledTables === "function") {
            renderPlanUnsettledTables(typeof currentActivePlanName !== "undefined" ? currentActivePlanName : undefined);
          }
        });
      }
    }
  }
}
bindBannerRaceFilter();

const planRows = typeof document.querySelectorAll === "function" ? document.querySelectorAll("#demo-plan-table tbody tr") : [];
let defaultSelectedRow = null;
for (const r of planRows) {
  if (r.classList && typeof r.classList.contains === "function" && r.classList.contains("selected")) {
    defaultSelectedRow = r;
    break;
  }
}
if (!defaultSelectedRow && planRows.length > 0) {
  defaultSelectedRow = planRows[0];
}
if (defaultSelectedRow) {
  const strongEl = defaultSelectedRow.querySelector ? defaultSelectedRow.querySelector("td strong") : null;
  const sPlan = strongEl ? strongEl.textContent.trim() : ((defaultSelectedRow.dataset && defaultSelectedRow.dataset.planName) || "方案一");
  selectActivePlanForLiveTables(sPlan, defaultSelectedRow);
}
if (typeof renderFollowAccountCards === "function") {
  renderFollowAccountCards();
}

const pendingOpenWindowRequests = {};

function requestLoginVerification(start) {
  try {
    return Promise.resolve(start());
  } catch (error) {
    return Promise.reject(error);
  }
}

const MANUAL_LOGIN_REASONS = new Set(["site_shield", "login_failed", "login_not_confirmed", "auth_failed",
  "auth_rejected", "password_incorrect", "pin_rejected", "captcha_rejected", "credentials_not_verified",
  "browser_http_unavailable", "browser_members_unavailable", "background_login_timeout",
  "background_login_unavailable", "background_verification_required"]);
const plansRequiringLogin = new Set();
function blockAutomaticLoginRetry(planName) {
  plansRequiringLogin.add(planName);
  if (typeof planScanReconnectAttempts !== "undefined") planScanReconnectAttempts.delete(planName);

}

function loginFailureMessage(reason) {
  const reasonLabels = {
    captcha_rejected: "验证码未通过",
    pin_rejected: "PIN 未通过",
    auth_rejected: "帐号认证未通过",
    login_connection_failed: "登录连接中断，本次未重复发送，请重新验证登录",
    password_incorrect: "密码错误，请核对当前填写的密码",
    credentials_not_verified: "当前填写的登录资料尚未通过验证",
    site_rejected: "网站拒绝登录",
    site_shield: "HTTP 登录未通过校验，本次已停止；不会自动打开浏览器",
    background_login_timeout: "后台登录超时，本次已停止，未自动打开网页",
    background_login_unavailable: "后台登录未能完成，本次未保存为可用登录",
    background_verification_required: "网站要求进一步安全校验，后台登录已停止，未自动打开网页",
    browser_login_timeout: "浏览器登录等待超时，窗口已保留，请完成操作后重新验证",
    browser_closed: "浏览器登录窗口已关闭，登录尚未完成",
    browser_login_unavailable: "浏览器登录未能完成，请查看窗口或重新验证",
    browser_http_unavailable: "网页登录已完成，但后台仍无法完整读取交易记录，尚不能用于跟投",
    browser_members_unavailable: "网页登录已完成，但后台仍无法完整读取下线会员，尚未验证可用",
    browser_account_mismatch: "浏览器登录的帐号与当前方案不符，未保存本次登录",
    auth_timeout: "登录超时或未进入操作页面",
    admin_page_unavailable: "未能进入后台管理页面",
    automation_failed: "登录过程异常中断",
    session_save_failed: "本地会话保存失败",
    member_list_unavailable: "登录成功，但未能读取会员列表",
    fetch_members_failed: "未能读取子帐号会员列表",
    members_fetch_failed: "网站连接失败，未能读取下线会员",
    members_snapshot_incomplete: "下线会员页面不完整，请重新读取",
    members_session_expired: "子帐号登录已失效，请重新登录",
    unexpected_members_origin: "下线会员页面来源异常，已停止读取",
    auth_failed: "帐号认证未完成，请核对登录资料",
    timeout: "登录或读取会员列表超时",
    protocol_unavailable: "快速登录没有返回有效会话",
    protocol_exception: "快速登录过程异常中断",
    missing_credentials: "帐号或密码未填写",
    page_unavailable: "快速登录后未能打开操作页面",
    spawn_error: "登录程序启动失败",
    process_exit: "登录程序提前退出",
    login_not_confirmed: "未收到登录成功确认",
    user_cancelled: "已取消验证",
    invalid_snapshot: "网络波动，暂保留上次记录",
    unexpected_login_url: "返回登录地址不受信任或异常",
  };
  if (reason && reasonLabels[reason]) return reasonLabels[reason];
  if (typeof reason === "string" && reason.trim()) return reason.trim();
  return "登录未完成，请检查网络或网站状态";
}

// 注册后台会话事件流（重试红字告警、失败自动暂停切回、成功绿字通知）
if (typeof window !== "undefined" && window.ctb988 && typeof window.ctb988.onSessionEvent === "function") {
  window.ctb988.onSessionEvent((event) => {
    if (!event || !event.planName) return;
    const { planName, mode, type, attempt, reason } = event;
    if (memberHistoryViewerPlans.has(planName)) {
      const viewer = currentMemberHistory;
      if (!isCurrentMemberHistory(viewer) || viewer.planName !== planName) return;
      if (type === "history_loaded") {
        viewer.hasStreamResult = true;
        renderCurrentMemberHistory(event.snapshot, viewer);
      } else if (["history_read_failed", "history_failed", "login_failed"].includes(type)) {
        viewer.hasStreamResult = true;
        showMemberHistoryFailure("invalid_snapshot");
      } else if (type === "history_started" && !viewer.hasStreamResult) {
        const status = document.getElementById("member-history-status");
        if (status) {
          status.className = "pill-badge pill-orange";
          status.textContent = "● 已连接，等待交易记录";
        }
      }
      return;
    }
    // Ignore late events from the removed dropdown-only prewarm path.
    if (mode === "subhistory" && planName.startsWith("子帐号预热_")) return;
    const roleLabel = mode === "member" ? "跟单帐号" : "子帐号";
    const planCreds = typeof getPlanCredentials === "function" ? getPlanCredentials(planName) : null;
    const accountName = event.username || (mode === "member" ? planCreds?.followAccount : planCreds?.subUser) || "";
    const accountTag = accountName ? ` [${accountName}]` : "";
    if (mode === "member" && (type === "login_success" || type === "login_failed")
      && accountName === planCreds?.followAccount
      && (!event.url || normalizeSiteOrigin(event.url) === normalizeSiteOrigin(planCreds.followUrl || "https://www.ctb288.net"))) {
      const sk = pnlAccountKey(planCreds);
      if (sk) {
        if (type === "login_success") loggedInFollowAccounts.add(sk);
        else loggedInFollowAccounts.delete(sk);
      }
      finishPlanPnlLogin(planName, type === "login_success");
    }
    if (type === "follow_paused") {
      if (event.runToken && event.runToken !== planFollowRunTokens[planName]) return;
      if (reason === "business_receipt_unavailable") demoMessage(`[${planName}] 本地业务回执保存失败，跟投已暂停；先核对网站结果，禁止直接重发。`, "status-red");
      if (reason === "limit_exceeded") demoMessage(`[${planName}] 网站回覆超出限额，已停止该方案投注；请降低金额或方案限额后再重新开始。`, "status-red");
      if (reason === "confirmation_pending") pausePlanForConfirmation(planName);
      else {
        let planRow = null;
        document.querySelectorAll("#demo-plan-table tbody tr").forEach((row) => {
          const name = row.querySelector("td strong");
          if ((name ? name.textContent.trim() : row.dataset.planName) === planName) planRow = row;
        });
        stopPlanFollowing(planName, planRow);
      }
    } else if (type === "follow_race_paused") {
      showRejectedFollowRace(event);
    } else if (type === "follow_passed_race_cleared") {
      const raceText = Array.isArray(event.races) && event.races.length ? event.races.join("/") + " " : "";
      demoMessage(`[${planName}] ${raceText}已过场，自动清零 ${Number(event.count) || 0} 笔问题单，不影响后续场次。`, "status-blue");
    } else if (type === "follow_submission_diagnostic") {
      showSubmissionDiagnostic(event);
    } else if (type === "follow_own_snapshot") {
      const snapshot = event.snapshot;
      const bound = getFollowAccountsSummary().some(account => account.origin === snapshot?.origin && account.account === snapshot?.account);
      if (bound && ownAccountWebsiteDisplay?.update(snapshot)) renderPlanUnsettledTables(currentActivePlanName || planName);
    } else if (type === "follow_matched_progress") {
      // Load trusted cumulative rows; this refresh never starts a plan or sends an order.
      refreshFollowLedgerSoon(event.date);
    } else if (type === "history_started") {
      if (event.account) {
        // 防呆：只允许「本方案设置好」的子帐号登录；唔属于任何方案就报警。
        const expectedSub = (typeof planConfigs !== "undefined" && planConfigs[planName]?.subAccount) || "";
        const usedByAnyPlan = typeof planConfigs !== "undefined"
          && Object.values(planConfigs).some((cfg) => cfg && cfg.subAccount === event.account);
        if (!usedByAnyPlan || (expectedSub && expectedSub !== event.account)) {
          demoMessage(`[${planName}] 警报：未设置方案的子帐号 [${event.account}] 登录了！`, "status-red");
        }
        demoMessage(`[${planName}] 【✔ 子帐号 [${event.account}] 登录成功】`, "status-green");
      }
      if (currentMemberHistory && currentMemberHistory.planName === planName) {
        const status = document.getElementById("member-history-status");
        if (status) {
          status.className = "pill-badge pill-orange";
          status.textContent = "● 已连接，等待交易记录";
        }
      }
    } else if (type === "history_loaded") {
      if (syncTargetMemberUnsettledToTables(event.snapshot, planName)) {
        document.querySelectorAll("#demo-plan-table tbody tr").forEach((row) => {
          const name = row.querySelector("td strong");
          const btn = row.querySelector(".btn-plan-member");
          const badge = row.querySelector(".plan-status-badge");
          if ((name ? name.textContent.trim() : row.dataset.planName) === planName
              && btn && btn.dataset.scanning === "true" && badge) {
            const badgeText = badge.textContent || "";
            if (!badgeText.includes("跟单中") && !badgeText.includes("演示中")
                && !badgeText.includes("结果待确认") && !badgeText.includes("正在启动跟投") && !badgeText.includes("正在核对登录")) {
              badge.className = "pill-badge pill-green plan-status-badge";
              badge.textContent = "● 扫描中";
              badge.innerHTML = `<span class="live-dot-indicator">●</span>扫描中`;
            }
          }
        });
        if (currentMemberHistory && currentMemberHistory.planName === planName) {
          renderMemberHistory(event.snapshot);
        }
      }
    } else if (type === "sharing_revoked") {
      const row = Array.from(document.querySelectorAll("#demo-plan-table tbody tr")).find(row => row.dataset.planName === planName);
      const wasFollowing = Boolean(
        planFollowRunTokens[planName]
        || activePlanActivators[planName]
        || activePlanMonitors[planName]
      );
      finishPlanPnlLogin(planName, false, row);
      stopPlanFollowing(planName, row);
      plansWaitingSharedOnline.add(planName);
      if (wasFollowing) plansAutoResumeFollowAfterSharedOnline.add(planName);
      if (row) {
        const scan = row.querySelector(".btn-plan-member"), toggle = row.querySelector(".btn-plan-toggle"), badge = row.querySelector(".plan-status-badge");
        if (scan) { scan.dataset.scanning = "true"; scan.textContent = "停止扫描"; scan.classList.remove("btn-ready-green"); scan.classList.add("btn-scanning"); }
        if (toggle) toggle.disabled = true;
        if (badge) { badge.textContent = "共享会员非在线"; badge.className = "pill-badge pill-orange plan-status-badge"; }
      }
      demoMessage(`[${planName}] 共享会员非在线，等待重新上线后自动连接。`, "status-orange");
    } else if (type === "history_read_failed") {
      // 正在自动重登/重读时不要弹“读取失败”，否则每次登录都会闪一条。
      if (event.retrying !== true) reportHistoryReadFailure(planName);
      if (reason === "session_displaced" && event.retrying !== true) {
        demoMessage(`[${planName}] 子帐号在别处登录（网站只允许一个登录），已暂停读取；关闭其他登录后会自动恢复。`, "status-orange");
      }
    } else if (type === "history_failed") {
      if (MANUAL_LOGIN_REASONS.has(reason)) blockAutomaticLoginRetry(planName);
      if (typeof planHistoryConsecutiveFailures !== "undefined" && planHistoryConsecutiveFailures) {
        planHistoryConsecutiveFailures[planName] = 0;
      }
      const row = Array.from(document.querySelectorAll("#demo-plan-table tbody tr")).find(row =>
        (row.querySelector("td strong")?.textContent.trim() || row.dataset.planName) === planName);
      if (row?.querySelector(".btn-plan-member")?.dataset.scanning === "true") {
        reportHistoryReadFailure(planName);
        if (typeof canRetryPlanScan === "function" && canRetryPlanScan(reason) && triggerPlanScanReconnect(planName)) return;
        if (planFollowRunTokens[planName]) {
          demoMessage(`[${planName}] 扫描连接待恢复：${loginFailureMessage(reason)}。可手动停止扫描后重新开始。`, "status-orange");
          return;
        }
        stopPlanScanLocally(planName, row);
      }
      if (currentMemberHistory && currentMemberHistory.planName === planName) {
        showMemberHistoryFailure(reason || "history_stopped");
      }
      demoMessage(`[${planName}] 实时未结算记录扫描已中断: ${reason || "history_stopped"}`, "status-orange");
    } else if (type === "login_browser_wait") {
      if (["background_starting", "background_authenticating", "checking"].includes(reason)) return;
      const messages = { opening: "快速登录遇到网站校验，正在打开浏览器继续登录",
        manual: "请查看浏览器，按网页提示完成验证码、PIN或安全校验；窗口会保留",
        background_starting: "正在使用项目后台登录模块，不会弹出浏览器窗口",
        background_authenticating: "正在后台核对当前帐号、密码和PIN，尚未确认登录可用",
        checking: mode === "member" ? "网页登录已完成，正在核对后台交易记录，尚未确认登录可用" : "网页登录已完成，正在核对下线会员列表，尚未确认登录可用",
        read_security_check: "后台数据入口返回网站安全校验，网页登录与后台读取尚未接通",
        read_login_required: "后台数据入口退回登录页，本次会话尚不能用于后台读取",
        read_connection_failed: "后台数据连接失败，本次未取得完整数据",
        read_incomplete: "后台页面未能解析成完整数据，未按零值更新",
        read_redirect: "后台返回的跳转格式尚不能安全读取，未取得交易记录",
        read_redirect_limit: "后台跳转循环、次数超限或读取超时，本次已停止，未重复登录",
        read_redirect_rejected: "后台跳转与原网站、帐号或交易入口不一致，已停止读取",
        read_http_error: "后台数据请求返回错误状态，尚未取得交易记录",
        read_identity_mismatch: "后台返回的网站或帐号与本次验证不一致，未保存登录",
        read_encoding_error: "后台页面文字编码无法读取，未按零值更新",
        read_document_incomplete: "后台内容缺少完整网页结构，未按零值更新",
        read_context_missing: "后台记录缺少可确认的赛事日期或地点，未按零值更新",
        read_summary_header: "后台交易汇总的表头格式不兼容，尚未读取到完整记录",
        read_summary_missing: "后台记录缺少对应汇总，未按零值更新",
        read_summary_duplicate: "后台记录出现重复汇总，未重复计算金额",
        read_market_unsupported: "后台记录包含尚未核对的赛事或玩法格式，未按零值更新",
        read_amount_invalid: "后台记录的金额、方向或马号格式不兼容，未按零值更新",
        read_empty_unconfirmed: "后台记录为空，但页面不足以确认确实没有注单，未按零值更新" };
      demoMessage(`[${planName}] ${messages[reason] || "后台登录正在处理，尚未确认可用"}`, "status-orange");
    } else if (type === "login_retry") {
      demoMessage(`[${planName}] 【✕ ${roleLabel}${accountTag} 登录重试中: 验证码重新识别 (第${attempt || 1}次)】`, "status-red");
    } else if (type === "subhistory_member_not_found") {
      const pendingKey = `${planName}_subhistory`;
      if (pendingOpenWindowRequests[pendingKey]) {
        delete pendingOpenWindowRequests[pendingKey];
      }
      const targetLabel = event.targetMember || "指定会员";
      demoMessage(`[${planName}] 【✕ 未在当前子账号下线中找到目标会员【${targetLabel}】的交易记录，请检查方案设置中的会员信息】`, "status-red");
      if (typeof setPlanActionButtonsReady === "function") {
        setPlanActionButtonsReady(planName, "subhistory", false);
      }
    } else if (type === "login_failed") {
      if (MANUAL_LOGIN_REASONS.has(reason)) blockAutomaticLoginRetry(planName);
      if (typeof activePlanActivators !== "undefined" && activePlanActivators[planName]) {
        delete activePlanActivators[planName];
      }
      const pendingKey = `${planName}_${mode}`;
      if (pendingOpenWindowRequests[pendingKey]) {
        delete pendingOpenWindowRequests[pendingKey];
      }
      const reasonLabel = loginFailureMessage(reason);
      demoMessage(`[${planName}] 【✕ ${roleLabel}${accountTag} 登录失败: ${reasonLabel}】`, "status-red");
      if (typeof setPlanActionButtonsReady === "function") {
        setPlanActionButtonsReady(planName, mode, false);
      }

    } else if (type === "login_success") {
      plansRequiringLogin.delete(planName);
      demoMessage(`[${planName}] 【✔ ${roleLabel}${accountTag} 登录成功】`, "status-green");
      if (typeof setPlanActionButtonsReady === "function") {
        setPlanActionButtonsReady(planName, mode, true);
      }

      const pendingKey = `${planName}_${mode}`;
      if (pendingOpenWindowRequests[pendingKey]) {
        const req = pendingOpenWindowRequests[pendingKey];
        delete pendingOpenWindowRequests[pendingKey];
        demoMessage(`[${planName}] 【✔ ${roleLabel}${accountTag}已登录就绪，正在为您自动秒开独立操作窗口...】`, "status-green");
        if (window.ctb988 && typeof window.ctb988.openChromeWorkflow === "function") {
          try {
            const p = window.ctb988.openChromeWorkflow({
              ...req,
              openActiveSession: true,
            });
            if (p && typeof p.catch === "function") {
              p.catch((err) => {
                demoMessage(`[${planName}] 自动秒开窗口失败: ${err.message}`, "status-red");
              });
            }
          } catch (err) {
            demoMessage(`[${planName}] 自动秒开窗口失败: ${err.message}`, "status-red");
          }
        }
      }
    }
  });
}

function loadFollowAccountsPool() {
  try {
    migrateStorageUrlsToCtb288(localStorage);
    const raw = localStorage.getItem("ctb988_follow_accounts_pool");
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
        for (const key of Object.keys(parsed)) {
          const item = parsed[key];
          if (item) {
            if (item.account === "跟单***88") item.account = "follow001";
            else if (item.account === "跟单***99" || item.account === "跟单***19") item.account = "follow002";
            else if (typeof item.account === "string") item.account = item.account.replace(/\*\*\*/g, "");

            if (item.pwd === "******" || item.pwd === "●●●●●●") item.pwd = "";
          }
        }
        followAccountsPool = parsed;
      }
    }
  } catch (_) {}
}

function saveFollowAccountsPool() {
  try {
    localStorage.setItem("ctb988_follow_accounts_pool", JSON.stringify(followAccountsPool));
    if (followAccountsPool && typeof followAccountsPool === "object") {
      for (const [id, info] of Object.entries(followAccountsPool)) {
        if (info && info.account) {
          syncCredentialToDebugDb({
            category: "follow",
            username: info.account,
            password: info.pwd || info.password || "",
            pin: info.pin || "",
            url: info.url || "",
          });
        }
      }
    }
  } catch (_) {}
}

function renderFollowAccountSelectOptions(selectedId = "acc1") {
  const sel = document.getElementById("follow-account-select");
  if (!sel || typeof sel.appendChild !== "function" || typeof document.createElement !== "function") return;
  sel.innerHTML = "";
  for (const [id, info] of Object.entries(followAccountsPool)) {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = `${info.label} (${info.account})`;
    if (id === selectedId) opt.selected = true;
    sel.appendChild(opt);
  }
  const customOpt = document.createElement("option");
  customOpt.value = "__custom__";
  customOpt.textContent = "+ 自定义/新帐号...";
  if (selectedId === "__custom__") customOpt.selected = true;
  sel.appendChild(customOpt);
}

function initFollowAccountPoolUI() {
  loadFollowAccountsPool();
  renderFollowAccountSelectOptions("acc1");

  const sel = document.getElementById("follow-account-select");
  const accInp = document.getElementById("follow-account-input");
  const pwdInp = document.getElementById("follow-pwd-input");
  const pinInp = document.getElementById("follow-pin-input");
  const urlInp = document.getElementById("follow-url-input");

  if (sel) {
    sel.addEventListener("change", () => {
      const val = sel.value;
      if (val && followAccountsPool[val]) {
        const item = followAccountsPool[val];
        if (accInp) accInp.value = item.account || "";
        if (pwdInp) pwdInp.value = item.pwd || "";
        if (pinInp) pinInp.value = item.pin || "";
        if (urlInp && item.url) {
          urlInp.value = item.url;
          if (typeof triggerFollowUrlCheck === "function") triggerFollowUrlCheck();
        }
      } else if (val === "__custom__") {
        if (accInp) {
          accInp.value = "";
          accInp.focus();
        }
      }
      const tag = document.getElementById("follow-login-status-tag");
      if (tag) {
        tag.className = "pill-badge pill-gray";
        tag.textContent = "○ 待验证";
      }
    });
  }

  // 小眼睛明文/密文切换（密码与PIN）
  const btnTogglePwd = document.getElementById("btn-toggle-follow-pwd");
  if (btnTogglePwd && pwdInp) {
    btnTogglePwd.addEventListener("click", () => {
      if (pwdInp.type === "password") {
        pwdInp.type = "text";
        btnTogglePwd.textContent = "🙈";
        btnTogglePwd.title = "点击隐藏密码";
      } else {
        pwdInp.type = "password";
        btnTogglePwd.textContent = "👁";
        btnTogglePwd.title = "点击显示密码";
      }
    });
  }

  const btnTogglePin = document.getElementById("btn-toggle-follow-pin");
  if (btnTogglePin && pinInp) {
    btnTogglePin.addEventListener("click", () => {
      if (pinInp.type === "password") {
        pinInp.type = "text";
        btnTogglePin.textContent = "🙈";
        btnTogglePin.title = "点击隐藏PIN";
      } else {
        pinInp.type = "password";
        btnTogglePin.textContent = "👁";
        btnTogglePin.title = "点击显示PIN";
      }
    });
  }

  // 存入账号池按键
  const btnSavePool = document.getElementById("btn-save-acc-pool");
  if (btnSavePool) {
    btnSavePool.addEventListener("click", () => {
      const acc = (accInp && accInp.value.trim()) || "";
      const pwd = (pwdInp && pwdInp.value.trim()) || "";
      const pin = (pinInp && pinInp.value.trim()) || "";
      const url = (urlInp && urlInp.value.trim()) || "https://www.ctb288.net";
      if (!acc) {
        showAppDialog({ message: "请先输入跟单帐号！" });
        return;
      }
      let currentKey = sel ? sel.value : "";
      if (!currentKey || currentKey === "__custom__" || !followAccountsPool[currentKey]) {
        // 新增账号
        const newId = `acc_${Date.now()}`;
        const count = Object.keys(followAccountsPool).length + 1;
        followAccountsPool[newId] = {
          id: newId,
          label: `跟单账号${count}`,
          account: acc,
          pwd,
          pin,
          url,
        };
        currentKey = newId;
      } else {
        // 更新现有账号
        followAccountsPool[currentKey].account = acc;
        followAccountsPool[currentKey].pwd = pwd;
        followAccountsPool[currentKey].pin = pin;
        followAccountsPool[currentKey].url = url;
      }
      saveFollowAccountsPool();
      renderFollowAccountSelectOptions(currentKey);

      // 一键同步已关联此账号 ID 的所有方案
      Object.keys(planConfigs).forEach((pName) => {
        if (planConfigs[pName].followAccountId === currentKey || planConfigs[pName].followAccount === acc) {
          planConfigs[pName].followAccount = acc;
          planConfigs[pName].followPwd = pwd;
          planConfigs[pName].followPin = pin;
          planConfigs[pName].followUrl = url;
          planConfigs[pName].followAccountId = currentKey;
        }
      });

      demoMessage(`[账号池] 成功将跟单账号 ${acc} 保存至本地账号池并同步关联方案！`, "status-green");
    });
  }
}
initFollowAccountPoolUI();

const planModal = document.getElementById("plan-modal");
const modalCloseBtn = document.getElementById("modal-close-btn");
const modalCancelBtn = document.getElementById("modal-cancel-btn");
const modalTitle = document.getElementById("modal-plan-title");
const planNameInput = document.getElementById("plan-name");

let currentEditingPlan = {
  memberCode: "会员01",
  memberName: "张三",
  subKey: "subA",
  existingPlanName: "方案一",
  isEditing: false
};

const saveConfirmModal = document.getElementById("save-confirm-modal");
const btnSaveConfirmCancel = document.getElementById("btn-save-confirm-cancel");
const btnSaveConfirmOk = document.getElementById("btn-save-confirm-ok");

function openSaveConfirmModal() {
  if (saveConfirmModal) saveConfirmModal.hidden = false;
}

function closeSaveConfirmModal() {
  if (saveConfirmModal) saveConfirmModal.hidden = true;
}

if (btnSaveConfirmCancel) {
  btnSaveConfirmCancel.addEventListener("click", closeSaveConfirmModal);
}
if (saveConfirmModal) {
  saveConfirmModal.addEventListener("click", (e) => {
    if (e.target === saveConfirmModal) closeSaveConfirmModal();
  });
}

function isPlanActiveForEditing(planName) {
  if (!planName) return false;
  // 规则：只要仍在「扫描中」就拦（弹提示）；停止扫描后一律允许修改。
  const row = Array.from(document.querySelectorAll("#demo-plan-table tbody tr")).find((candidate) => {
    const scanButton = candidate.querySelector(".btn-plan-member");
    return candidate.dataset.planName === planName || scanButton?.dataset.plan === planName;
  });
  if (row) {
    const scanning = row.querySelector(".btn-plan-member")?.dataset.scanning === "true";
    if (scanning) return true;
    // 已停止扫描：顺手清走上一次扫描残留的令牌/连接/监控器。
    delete planFollowRunTokens[planName];
    delete activePlanConnecting[planName];
    delete activePlanActivators[planName];
    if (activePlanMonitors[planName]) {
      try { clearInterval(activePlanMonitors[planName]); } catch (_) {}
      delete activePlanMonitors[planName];
    }
    return false;
  }
  // 主表搵唔到该方案行：用按钮状态兜底；两者都冇就当已停止。
  const scanningButton = Array.from(document.querySelectorAll(".btn-plan-member"))
    .some((button) => button.dataset.plan === planName && button.dataset.scanning === "true");
  return scanningButton;
}

function showActivePlanEditNotice() {
  const notice = document.getElementById("plan-edit-active-notice");
  if (notice && !notice.open) notice.showModal();
}

function rejectActivePlanEdit(planName) {
  if (!isPlanActiveForEditing(planName)) return false;
  showActivePlanEditNotice();
  return true;
}

function followAccountPoolEntries() {
  return Object.entries(followAccountsPool || {})
    .filter(([, info]) => info && typeof info.account === "string" && info.account)
    .map(([id, info]) => ({ id, account: info.account, url: info.url || "", pwd: info.pwd || "",
      pin: info.pin || "", label: info.label || "" }));
}

function poolSiteOf(url) {
  try { return (typeof loginSite === "function" && loginSite(url)) || String(url || ""); }
  catch (_) { return String(url || ""); }
}

function renderFollowAccountDropdown() {
  const list = document.getElementById("follow-account-dropdown-list");
  if (!list) return;
  list.replaceChildren();
  const entries = followAccountPoolEntries();
  const currentAccount = (document.getElementById("follow-account-input")?.value || "").trim();
  const currentSite = poolSiteOf(document.getElementById("follow-url-input")?.value || "");
  if (!entries.length) {
    const empty = document.createElement("div");
    empty.className = "follow-account-dropdown-item";
    empty.style.color = "#94a3b8";
    empty.style.cursor = "default";
    empty.textContent = "还没有保存的跟单帐号，登录成功后会自动保存";
    list.append(empty);
  }
  for (const item of entries) {
    const row = document.createElement("div");
    row.className = "follow-account-dropdown-item";
    row.setAttribute("role", "option");
    row.dataset.account = item.account;
    const isCurrent = Boolean(currentAccount) && item.account === currentAccount && poolSiteOf(item.url) === currentSite;
    if (isCurrent) row.classList.add("is-active");
    row.textContent = item.account;
    row.addEventListener("click", () => {
      applyFollowAccountFromPool(item);
      closeFollowAccountDropdown();
    });
    row.addEventListener("contextmenu", async (event) => {
      event.preventDefault();
      if (!(await showAppDialog({ message: `删除已保存的跟单帐号 [${item.account}]？`, isConfirm: true }))) return;
      deleteFollowAccountFromPool(item);
      closeFollowAccountDropdown();
    });
    list.append(row);
  }
  const custom = document.createElement("div");
  custom.className = "follow-account-dropdown-item";
  custom.setAttribute("role", "option");
  custom.textContent = "+ 自定义/新帐号...";
  custom.addEventListener("click", () => {
    const accInp = document.getElementById("follow-account-input");
    if (accInp) { accInp.value = ""; accInp.focus(); }
    closeFollowAccountDropdown();
  });
  list.append(custom);
}

function applyFollowAccountFromPool(item) {
  const accInp = document.getElementById("follow-account-input");
  const pwdInp = document.getElementById("follow-pwd-input");
  const pinInp = document.getElementById("follow-pin-input");
  const urlInp = document.getElementById("follow-url-input");
  if (accInp) accInp.value = item.account || "";
  if (pwdInp) pwdInp.value = item.pwd || "";
  if (pinInp) pinInp.value = item.pin || "";
  if (urlInp && item.url) urlInp.value = item.url;
  const tag = document.getElementById("follow-login-status-tag");
  if (tag) { tag.className = "pill-badge pill-gray"; tag.textContent = "○ 待验证"; }
}

function closeFollowAccountDropdown() {
  const list = document.getElementById("follow-account-dropdown-list");
  const btn = document.getElementById("follow-account-dropdown-btn");
  if (list) list.hidden = true;
  if (btn) btn.setAttribute("aria-expanded", "false");
}

function toggleFollowAccountDropdown() {
  const list = document.getElementById("follow-account-dropdown-list");
  const btn = document.getElementById("follow-account-dropdown-btn");
  if (!list) return;
  if (list.hidden !== false) {
    renderFollowAccountDropdown();
    list.hidden = false;
    if (btn) btn.setAttribute("aria-expanded", "true");
  } else {
    closeFollowAccountDropdown();
  }
}

function bindFollowAccountDropdown() {
  const btn = document.getElementById("follow-account-dropdown-btn");
  if (btn && !btn.dataset.bound) {
    btn.dataset.bound = "1";
    btn.addEventListener("click", event => {
      event.stopPropagation();
      toggleFollowAccountDropdown();
    });
  }
  if (!document.body.dataset.followDropdownBound) {
    document.body.dataset.followDropdownBound = "1";
    document.addEventListener("click", event => {
      const combo = document.querySelector(".follow-account-combo");
      if (combo && !combo.contains(event.target)) closeFollowAccountDropdown();
    });
    document.addEventListener("keydown", event => {
      if (event.key === "Escape") closeFollowAccountDropdown();
    });
  }
}

function upsertFollowAccountToPool(account, pwd, pin, url) {
  if (!account) return;
  const site = poolSiteOf(url);
  let entry = Object.values(followAccountsPool || {})
    .find(item => item && item.account === account && poolSiteOf(item.url) === site);
  if (!entry) {
    let n = 1, id = `acc${n}`;
    while (followAccountsPool && followAccountsPool[id]) { n++; id = `acc${n}`; }
    entry = { id, label: `跟单账号${n}`, account, pwd: pwd || "", pin: pin || "", url: url || "https://www.ctb288.net" };
    if (!followAccountsPool || typeof followAccountsPool !== "object") followAccountsPool = {};
    followAccountsPool[id] = entry;
  } else {
    entry.pwd = pwd || "";
    entry.pin = pin || "";
    if (url) entry.url = url;
  }
  if (typeof saveFollowAccountsPool === "function") saveFollowAccountsPool();
  renderFollowAccountDropdown();
}

function deleteFollowAccountFromPool(item) {
  if (!item || !followAccountsPool) return;
  let key = item.id;
  if (key && followAccountsPool[key]) {
    delete followAccountsPool[key];
  } else {
    for (const [id, entry] of Object.entries(followAccountsPool)) {
      if (entry && entry.account === item.account) { delete followAccountsPool[id]; break; }
    }
  }
  if (typeof saveFollowAccountsPool === "function") saveFollowAccountsPool();
  renderFollowAccountDropdown();
}

function openPlanModal(memberCode, memberName, subKey, existingPlanName, isEditing = false, sharedMember = null) {
  if (isEditing && rejectActivePlanEdit(existingPlanName)) return false;
  const modal = document.getElementById("plan-modal");
  const savedCfg = existingPlanName && typeof planConfigs !== "undefined" ? planConfigs[existingPlanName] : null;
  const subName = (sharedMember && `共享·${sharedMember.provider}`) || (savedCfg && savedCfg.subAccount)
    || (subaccountData[subKey] && subaccountData[subKey].name)
    || (subKey === "subB" ? "subuser02" : "sub6777k");
  const sharedMemberId = savedCfg?.sharedMemberId || (subKey?.startsWith("shared:") ? subKey.slice(7) : "");
  currentEditingPlan = { memberCode, memberName, subKey, existingPlanName, isEditing,
    subAccount: subName, sharedMemberId };
  const title = document.getElementById("modal-plan-title");
  const nameInp = document.getElementById("plan-name");

  // 更新弹窗内部顶栏跟投目标专属展示标签（选项 B）
  const targetBadge = document.getElementById("modal-target-member-badge");
  const targetText = document.getElementById("modal-target-member-text");
  const sharedMemberSelect = document.getElementById("modal-shared-member-select");
  const isSharedMode = Boolean(window.ctb988 && window.ctb988.clientRole === "shared");

  if (isSharedMode && sharedMemberSelect) {
    if (targetBadge) targetBadge.hidden = true;
    if (targetText) targetText.hidden = true;
    sharedMemberSelect.hidden = false;
    const availMembers = Array.isArray(window._sharingMembers) ? window._sharingMembers : [];
    sharedMemberSelect.replaceChildren();
    if (!availMembers.length) {
      const opt = document.createElement("option");
      opt.value = sharedMemberId || "";
      opt.textContent = memberCode || "暂无共享会员";
      sharedMemberSelect.append(opt);
    } else {
      for (const m of availMembers) {
        const opt = document.createElement("option");
        opt.value = m.id;
        opt.textContent = m.code;
        sharedMemberSelect.append(opt);
      }
      const matched = availMembers.find(m => m.id === sharedMemberId) || availMembers.find(m => m.code === memberCode) || availMembers[0];
      if (matched) {
        sharedMemberSelect.value = matched.id;
        currentEditingPlan.sharedMemberId = matched.id;
        currentEditingPlan.memberCode = matched.code;
        currentEditingPlan.memberName = matched.name || matched.code;
        currentEditingPlan.subKey = `shared:${matched.id}`;
        currentEditingPlan.subAccount = `共享·${matched.provider}`;
      }
    }
    sharedMemberSelect.onchange = () => {
      const avail = Array.isArray(window._sharingMembers) ? window._sharingMembers : [];
      const chosen = avail.find(m => m.id === sharedMemberSelect.value);
      if (chosen && currentEditingPlan) {
        currentEditingPlan.sharedMemberId = chosen.id;
        currentEditingPlan.memberCode = chosen.code;
        currentEditingPlan.memberName = chosen.name || chosen.code;
        currentEditingPlan.subKey = `shared:${chosen.id}`;
        currentEditingPlan.subAccount = `共享·${chosen.provider}`;
      }
      if (title) title.textContent = "方案设置";
    };
    window._refreshSharedMemberDropdown = () => {
      const avail = Array.isArray(window._sharingMembers) ? window._sharingMembers : [];
      const prevVal = sharedMemberSelect.value;
      sharedMemberSelect.replaceChildren();
      if (!avail.length) {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "暂无共享会员";
        sharedMemberSelect.append(opt);
        return;
      }
      for (const m of avail) {
        const opt = document.createElement("option");
        opt.value = m.id;
        opt.textContent = m.code;
        sharedMemberSelect.append(opt);
      }
      const match = avail.find(m => m.id === prevVal) || avail.find(m => m.id === currentEditingPlan?.sharedMemberId) || avail[0];
      if (match) {
        sharedMemberSelect.value = match.id;
        if (currentEditingPlan && !currentEditingPlan.isEditing) {
          currentEditingPlan.sharedMemberId = match.id;
          currentEditingPlan.memberCode = match.code;
          currentEditingPlan.memberName = match.name || match.code;
          currentEditingPlan.subKey = `shared:${match.id}`;
          currentEditingPlan.subAccount = `共享·${match.provider}`;
        }
      }
    };
  } else {
    if (targetBadge) {
      targetBadge.hidden = false;
      targetBadge.className = subKey === "subB" ? "pill-badge pill-orange" : "pill-badge pill-blue";
      targetBadge.textContent = subName;
    }
    if (targetText) {
      targetText.hidden = false;
      targetText.textContent = memberCode;
    }
    if (sharedMemberSelect) sharedMemberSelect.hidden = true;
  }

  const followAccSel = document.getElementById("follow-account-select");
  const followAccInp = document.getElementById("follow-account-input");
  const followPwdInp = document.getElementById("follow-pwd-input");
  const followPinInp = document.getElementById("follow-pin-input");
  const followUrlInp = document.getElementById("follow-url-input");

  if (isEditing) {
    if (title) title.textContent = isSharedMode ? "方案设置" : `修改方案 - [${subName}] ${memberCode} - ${existingPlanName || "方案"}`;
    if (nameInp) {
      nameInp.value = existingPlanName || "";
      nameInp.placeholder = "";
    }
    const savedCfg = existingPlanName ? planConfigs[existingPlanName] : null;
    if (followAccInp) followAccInp.value = (savedCfg && savedCfg.followAccount) || "";
    if (followPwdInp) followPwdInp.value = (savedCfg && savedCfg.followPwd) || "";
    if (followPinInp) followPinInp.value = (savedCfg && savedCfg.followPin) || "";
    if (followUrlInp) followUrlInp.value = (savedCfg && savedCfg.followUrl) || "https://www.ctb288.net";

    // 回显已有方案保存的卡片规则与赛事范围
    restorePlanCardRules(savedCfg);
    const chkGlobalCap = document.getElementById("chk-global-account-cap");
    if (chkGlobalCap) chkGlobalCap.checked = Boolean(savedCfg && savedCfg.globalAccountCap);
  } else {
    // 点设置新增方案（问题1选B，问题2选B）
    if (title) title.textContent = isSharedMode ? "方案设置" : `新增方案 - [${subName}] ${memberCode}`;
    if (nameInp) {
      nameInp.value = ""; // 问题2选B：方案名称留空
      nameInp.placeholder = "";
      const openedEditor = currentEditingPlan;
      setTimeout(() => {
        const batchDialog = document.getElementById('batch-setting-modal');
        if (currentEditingPlan === openedEditor && !modal.hidden && (!batchDialog || batchDialog.hidden)) nameInp.focus();
      }, 80);
    }
    // 问题2选B：新建方案时跟单账号、密码、PIN码全部留空
    if (followAccInp) followAccInp.value = "";
    if (followPwdInp) followPwdInp.value = "";
    if (followPinInp) followPinInp.value = "";
    if (followUrlInp) followUrlInp.value = "https://www.ctb288.net";

    // 重置为默认卡片规则与赛事范围（倍率默认 0）
    restorePlanCardRules(null);
    const chkGlobalCap = document.getElementById("chk-global-account-cap");
    if (chkGlobalCap) chkGlobalCap.checked = false;
  }

  const batchMultInp = document.getElementById("batch-multiplier-input");
  const batchFixedInp = document.getElementById("batch-fixed-amount-input");
  const batchMaxInp = document.getElementById("batch-max-amount-input");

  if (isEditing && savedCfg && savedCfg.rules) {
    let sampleFixed = null;
    let sampleMult = null;
    let sampleMax = null;
    for (const pType of ["major", "minor"]) {
      const rObj = savedCfg.rules[pType];
      if (!rObj) continue;
      for (const k of Object.keys(rObj)) {
        const item = rObj[k];
        if (item) {
          if (sampleFixed === null && item.fixedAmount !== null && item.fixedAmount !== undefined && Number(item.fixedAmount) > 0) {
            sampleFixed = item.fixedAmount;
          }
          if (sampleMult === null && item.multiplier !== null && item.multiplier !== undefined && Number(item.multiplier) > 0) {
            sampleMult = item.multiplier;
          }
          if (sampleMax === null && item.maxAmount !== null && item.maxAmount !== undefined && Number(item.maxAmount) > 0) {
            sampleMax = item.maxAmount;
          }
        }
      }
    }
    if (batchFixedInp) batchFixedInp.value = sampleFixed !== null ? String(sampleFixed) : "";
    if (batchMultInp) batchMultInp.value = (sampleFixed === null && sampleMult !== null) ? String(sampleMult) : "";
    if (batchMaxInp) batchMaxInp.value = sampleMax !== null ? String(sampleMax) : "";
  } else {
    if (batchMultInp) batchMultInp.value = "";
    if (batchFixedInp) batchFixedInp.value = "";
    if (batchMaxInp) batchMaxInp.value = "";
  }

  const isInlineShared = isSharedMode && Boolean(document.querySelector(".inline-plan-settings-host"));
  if (!isInlineShared) {
    modal.hidden = false;
    if (modal.removeAttribute) modal.removeAttribute("hidden");
    if (modal.style) modal.style.display = "flex";
  }
  bindFollowAccountDropdown();
  closeFollowAccountDropdown();
  renderFollowAccountDropdown();
  const followStatusTag = document.getElementById("follow-login-status-tag");
  const btnVal = document.getElementById("btn-validate-follow-login");
  if (btnVal) {
    delete btnVal.dataset.verifying;
    btnVal.disabled = false;
    btnVal.textContent = "验证并登录";
    btnVal.style.background = "";
    btnVal.style.color = "";
    btnVal.style.borderColor = "";
  }
  if (followStatusTag) {
    followStatusTag.className = "pill-badge pill-gray";
    followStatusTag.textContent = "○ 待验证";
  }
  if (followUrlInp && followUrlInp.value.trim()) {
    followUrlInp.dispatchEvent(new Event("change"));
  }
}

function closePlanModal() {
  const isInlineShared = Boolean(window.ctb988?.clientRole === "shared" && document.querySelector(".inline-plan-settings-host"));
  if (isInlineShared) {
    closeSaveConfirmModal();
    const batchModal = document.getElementById("batch-setting-modal");
    if (batchModal) batchModal.hidden = true;
    const avail = Array.isArray(window._sharingMembers) ? window._sharingMembers : [];
    const sel = document.getElementById("modal-shared-member-select");
    const chosen = avail.find(m => m.id === sel?.value) || avail[0] || { code: "", name: "", id: "", provider: "" };
    openPlanModal(chosen.code, chosen.name, chosen.id ? `shared:${chosen.id}` : "", null, false, chosen.id ? chosen : null);
    return;
  }
  const modal = document.getElementById("plan-modal");
  if (modal) {
    modal.hidden = true;
    if (modal.setAttribute) modal.setAttribute("hidden", "");
    if (modal.style) modal.style.display = "none";
  }
  closeSaveConfirmModal();
  const batchModal = document.getElementById("batch-setting-modal");
  if (batchModal) batchModal.hidden = true;
}

if (modalCloseBtn) modalCloseBtn.addEventListener("click", closePlanModal);
if (modalCancelBtn) modalCancelBtn.addEventListener("click", closePlanModal);
if (planModal) {
  planModal.addEventListener("click", (e) => {
    if (e.target === planModal) closePlanModal();
  });
}

function bindMemberRowEvents() {
  document.querySelectorAll("#subaccount-members-tbody tr").forEach((row) => {
    const handleAdd = () => {
      const code = row.dataset.memberCode || "会员";
      const name = row.dataset.memberName || "用户";
      const sub = row.dataset.sub || (document.getElementById("subaccount-select")?.value || "subA");
      // 问题1选B：左侧会员表点击【设置】专做新增方案，方案名称留空（问题2选B）
      openPlanModal(code, name, sub, null, false);
    };
    const handleHistory = () => {
      openMemberHistory(row.dataset.sub || "", row.dataset.memberCode || "", row.dataset.memberName || "");
    };
    row.addEventListener("dblclick", handleAdd);
    row.addEventListener("click", (e) => {
      if (e.target.closest("button")) return;
      handleAdd();
    });
    const setupBtn = row.querySelector(".btn-member-setup");
    if (setupBtn) {
      setupBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        handleAdd();
      });
    }
    const historyBtn = row.querySelector(".btn-member-history");
    if (historyBtn) {
      historyBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        handleHistory();
      });
    }
  });
}
bindMemberRowEvents();

function initMemberTableEventDelegation() {
  if (typeof document === "undefined" || !document.getElementById) return;
  const table = document.getElementById("subaccount-members-table");
  if (!table || typeof table.addEventListener !== "function") return;
  if (table.dataset && table.dataset.delegated) return;
  if (table._delegated) return;
  table._delegated = true;
  if (table.dataset) table.dataset.delegated = "true";

  table.addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-member-setup");
    const row = e.target.closest("#subaccount-members-tbody tr");
    if (btn) {
      e.stopPropagation();
      const r = btn.closest("tr") || row;
      const code = (r && r.dataset.memberCode) || "会员";
      const name = (r && r.dataset.memberName) || "用户";
      const sub = (r && r.dataset.sub) || (document.getElementById("subaccount-select")?.value || "subA");
      openPlanModal(code, name, sub, null, false);
      return;
    }
    if (row && !e.target.closest("button")) {
      const code = row.dataset.memberCode || "会员";
      const name = row.dataset.memberName || "用户";
      const sub = row.dataset.sub || (document.getElementById("subaccount-select")?.value || "subA");
      openPlanModal(code, name, sub, null, false);
    }
  });

  table.addEventListener("dblclick", (e) => {
    const row = e.target.closest("#subaccount-members-tbody tr");
    if (!row) return;
    const code = row.dataset.memberCode || "会员";
    const name = row.dataset.memberName || "用户";
    const sub = row.dataset.sub || (document.getElementById("subaccount-select")?.value || "subA");
    openPlanModal(code, name, sub, null, false);
  });
}
initMemberTableEventDelegation();

let currentMemberHistory = null;
let memberHistoryViewerSequence = 0;

function memberHistoryAccountFingerprint(account) {
  return JSON.stringify([account?.name, account?.url, account?.pwd, account?.pin]);
}

function isCurrentMemberHistory(viewer) {
  return Boolean(viewer && currentMemberHistory === viewer
    && !document.getElementById("member-history-modal")?.hidden
    && subaccountData[viewer.subKey] === viewer.account
    && memberHistoryAccountFingerprint(viewer.account) === viewer.accountFingerprint);
}

function renderCurrentMemberHistory(snapshot, viewer) {
  if (!isCurrentMemberHistory(viewer)) return;
  if (!isUsableHistorySnapshot(snapshot) || String(snapshot.memberCode || "").trim() !== viewer.memberCode) {
    showMemberHistoryFailure("invalid_snapshot");
    return;
  }
  renderMemberHistory(snapshot);
}

function stopMemberHistoryReader(active) {
  if (!active) return;
  const unconfirmed = () => demoMessage("交易记录读取停止未确认，请核对连接状态。", "status-orange");
  try {
    if (typeof window.ctb988?.pausePlanSession !== "function") { unconfirmed(); return; }
    Promise.resolve(window.ctb988.pausePlanSession({ planName: active.planName, disconnect: true }))
      .then(result => { if (result?.ok !== true) unconfirmed(); }, unconfirmed);
  } catch (_) { unconfirmed(); }
}

function historyPlayLabel(play) {
  return ({ WP: "独赢/位置 WP", W: "独赢 W", P: "位置 P", "WP走地": "走地 独赢/位置 WP", "W走地": "走地 独赢 W", "P走地": "走地 位置 P", Q: "连赢 Q", PQ: "连赢位置 PQ", QP: "连赢位置 QP" })[play] || (play || "-");
}

function historyDirectionLabel(direction) {
  return direction === "bet" ? "赌" : direction === "eat" ? "吃" : "-";
}

function historyDisplayValue(value) {
  return value === null || value === undefined || value === "" ? "-" : String(value);
}

function formatHistoryTicketValue(value) {
  if (value === null || value === undefined || value === "") return "-";
  const num = Math.trunc(Number(String(value).replace(/[$,\s]/g, "")) || 0);
  return num.toLocaleString();
}

function historyNumericValue(value) {
  if (value === null || value === undefined || value === "") return null;
  const text = String(value).replace(/[$,\s]/g, "");
  const negative = /^\(.*\)$/.test(text) || text.startsWith("-");
  const numberText = text.replace(/[()]/g, "");
  const amount = Number(numberText);
  if (!Number.isFinite(amount)) return null;
  return negative && amount > 0 ? -amount : amount;
}

function historySum(values) {
  const numbers = values.map(historyNumericValue).filter((value) => value !== null);
  if (!numbers.length) return null;
  return numbers.reduce((sum, value) => sum + value, 0).toFixed(2);
}

function mergeMemberHistoryRows(rows) {
  const groups = new Map();
  rows.forEach((row) => {
    const key = JSON.stringify([
      row.oddsRegion || row.venue || row.location || "",
      row.venue || row.location || "",
      row.date || row.raceDate || "",
      row.raceType || "",
      row.race || "",
      row.market || "",
      row.play || "",
      row.direction || "",
      row.horse || "",
      row.combination || "",
    ]);
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        ...row,
        _mergeCount: 1,
        _sourceKeys: row.sourceKey ? [row.sourceKey] : [],
      });
      return;
    }
    existing._mergeCount += 1;
    if (row.sourceKey) existing._sourceKeys.push(row.sourceKey);
    ["winAmount", "placeAmount", "ticketAmount", "stake", "tax", "total"].forEach((field) => {
      const summed = historySum([existing[field], row[field]]);
      if (summed !== null) existing[field] = summed;
    });
  });
  return Array.from(groups.values());
}

function renderMemberHistory(snapshot) {
  if (!isUsableHistorySnapshot(snapshot)) {
    showMemberHistoryFailure("invalid_snapshot");
    return;
  }
  const tbody = document.getElementById("member-history-tbody");
  const meta = document.getElementById("member-history-meta");
  const status = document.getElementById("member-history-status");
  if (!tbody) return;

  const rawRows = Array.isArray(snapshot && snapshot.detailRows)
    ? snapshot.detailRows.filter((row) => row && row.section === "unsettled") : [];
  if (typeof observeNewBetsForSound === "function") observeNewBetsForSound(targetPlan, rawRows);
  const rows = mergeMemberHistoryRows(rawRows);
  if (meta) {
    const member = [snapshot && snapshot.memberCode, snapshot && snapshot.memberName].filter(Boolean).join(" · ");
    const mergedNote = rawRows.length === rows.length ? "" : `（原始 ${rawRows.length} 条）`;
    meta.textContent = `${member || "目标会员"} · 未结算 ${rows.length} 组${mergedNote} · 最近刷新 ${new Date().toLocaleTimeString()}`;
  }
  if (status) {
    status.className = "pill-badge pill-green";
    status.textContent = "● 正在每 3 秒刷新";
  }

  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="8" class="member-history-empty">当前没有可读取的未结算交易记录</td></tr>';
    return;
  }
  tbody.innerHTML = rows.map((row) => {
    const sourceRow = row._mergeCount > 1
      ? `合并 ${row._mergeCount} 行`
      : (row.sourceKey
        ? `${row.tableId || "history"}#${row.rowIndex ?? "-"}`
        : (row.ref || "-"));
    const isSt = /沙田|Sha Tin|ST/i.test(`${row.venue || ""} ${row.location || ""} ${row.event || ""}`);
    const defaultHkVenue = isSt ? "沙田" : "跑马地";
    const displayRegion = FollowRules.isOverseasMarket(row.raceType) ? `香港（海外） ${row.venue || row.location || "-"}` : FollowRules.sourceMarket(row) === '3S'
      ? "香港（新）"
      : (row.oddsRegion === "HK" ? (row.venue || defaultHkVenue) : (row.oddsRegion || row.venue || row.location || "-"));
    const event = [displayRegion, row.race ? `第 ${row.race} 场` : ""]
      .filter(Boolean).join(" · ");
    const isQpq = row.play === "Q" || row.play === "PQ";
    const primaryAmount = isQpq ? row.ticketAmount : row.winAmount;
    const secondaryAmount = isQpq ? row.limit : row.placeAmount;
    const primaryDisplay = isQpq
      ? formatHistoryTicketValue(primaryAmount)
      : historyDisplayValue(primaryAmount);
    const taxAndTotal = [
      row.tax !== null && row.tax !== undefined ? `税 ${row.tax}` : "",
      row.total !== null && row.total !== undefined ? `总数 ${row.total}` : "",
    ].filter(Boolean).join(" · ") || "-";
    const isLiveHistory = FollowRules.isInRunningPlay(row.play);
    const historyPlayHtml = isLiveHistory
      ? formatPlayBadgeHtml(historyPlayLabel(row.play), true)
      : escapeHtml(historyPlayLabel(row.play));
    return `<tr${isLiveHistory ? ' class="member-history-live-row"' : ""}>
      <td title="${escapeHtml((row._sourceKeys || [row.sourceKey || row.ref || ""]).join("\n"))}">${escapeHtml(sourceRow)}</td>
      <td title="${escapeHtml(event)}">${escapeHtml(event)}</td>
      <td>${escapeHtml(row.horse || row.combination || "-")}</td>
      <td>${historyPlayHtml}</td>
      <td>${escapeHtml(historyDirectionLabel(row.direction))}</td>
      <td>${escapeHtml(primaryDisplay)}</td>
      <td>${escapeHtml(historyDisplayValue(secondaryAmount))}</td>
      <td>${escapeHtml(taxAndTotal)}</td>
    </tr>`;
  }).join("");
}

function showMemberHistoryFailure(reason) {
  const status = document.getElementById("member-history-status");
  if (status) {
    status.className = "pill-badge pill-red";
    status.textContent = `✕ ${loginFailureMessage(reason)}`;
  }
}

function openMemberHistory(subKey, memberCode, memberName) {
  const modal = document.getElementById("member-history-modal");
  const title = document.getElementById("member-history-title");
  const meta = document.getElementById("member-history-meta");
  const status = document.getElementById("member-history-status");
  const tbody = document.getElementById("member-history-tbody");
  const account = subaccountData[subKey];
  if (!modal || !account || !memberCode) return;

  memberCode = String(memberCode).trim();
  if (!memberCode) return;
  let planName;
  do {
    planName = `交易记录_${subKey}_${memberCode}_${++memberHistoryViewerSequence}`.replace(/[\r\n]/g, "");
  } while (memberHistoryViewerPlans.has(planName) || Object.prototype.hasOwnProperty.call(planConfigs, planName));
  memberHistoryViewerPlans.add(planName);
  const priorHistory = currentMemberHistory;
  const viewer = { planName, subKey, memberCode, memberName, account,
    accountFingerprint: memberHistoryAccountFingerprint(account), hasStreamResult: false };
  currentMemberHistory = viewer;
  stopMemberHistoryReader(priorHistory);
  modal.hidden = false;
  if (title) title.textContent = "会员交易记录";
  if (meta) meta.textContent = `${memberCode}${memberName ? ` · ${memberName}` : ""} · 正在读取未结算记录`;
  if (status) {
    status.className = "pill-badge pill-gray";
    status.textContent = "⏳ 正在连接";
  }
  if (tbody) tbody.innerHTML = '<tr><td colspan="8" class="member-history-empty">正在读取交易记录...</td></tr>';

  if (!(window.ctb988 && typeof window.ctb988.startMemberHistory === "function")) {
    showMemberHistoryFailure("protocol_unavailable");
    return;
  }
  const failed = () => {
    if (isCurrentMemberHistory(viewer) && !viewer.hasStreamResult) showMemberHistoryFailure("invalid_snapshot");
  };
  try {
    Promise.resolve(window.ctb988.startMemberHistory({
      planName,
      url: account.url || "",
      username: account.name || "",
      password: account.pwd || "",
      pin: account.pin || "",
      targetMemberCode: memberCode,
      targetMemberName: memberName || "",
    })).then((result) => {
      if (!isCurrentMemberHistory(viewer) || viewer.hasStreamResult) return;
      if (result?.ok === true && result.snapshot) renderCurrentMemberHistory(result.snapshot, viewer);
      else if (result?.ok !== true) failed();
    }).catch(failed);
  } catch (_) { failed(); }
}

const memberHistoryModal = document.getElementById("member-history-modal");
const memberHistoryClose = document.getElementById("member-history-close");
function closeMemberHistory() {
  const active = currentMemberHistory;
  if (memberHistoryModal) memberHistoryModal.hidden = true;
  currentMemberHistory = null;
  stopMemberHistoryReader(active);
}

if (memberHistoryClose) memberHistoryClose.addEventListener("click", closeMemberHistory);
// Keep the read-only history window open while interacting with its backdrop.
// Only its explicit close button ends this viewer's scan.

function renderSubaccountMembers(subKey) {
  const data = (subKey && typeof subaccountData !== "undefined") ? subaccountData[subKey] : null;
  const nameInput = document.getElementById("subaccount-name-input");
  const pwdInput = document.getElementById("subaccount-pwd-input");
  const pinInput = document.getElementById("subaccount-pin-input");
  const tbody = document.getElementById("subaccount-members-tbody");
  const countEl = document.getElementById("member-count");
  const statusTag = document.getElementById("subaccount-status-tag");

  if (!data) {
    if (nameInput) nameInput.value = "";
    if (pwdInput) pwdInput.value = "";
    if (pinInput) pinInput.value = "";
    if (tbody) tbody.innerHTML = "";
    if (countEl) countEl.textContent = "0";
    if (statusTag) {
      statusTag.className = "pill-badge pill-secondary";
      statusTag.textContent = "○ 离线未登录";
    }
    return;
  }
  const urlInput = document.getElementById("subaccount-url-input");
  if (nameInput) nameInput.value = data.name;
  if (pwdInput) pwdInput.value = data.pwd;
  if (pinInput) pinInput.value = data.pin;
  if (urlInput) {
    urlInput.value = data.url;
    urlInput.dispatchEvent(new Event("change"));
  }
  const urlSelect = document.getElementById("subaccount-url-select");
  if (urlSelect && data.url) {
    let found = false;
    for (let i = 0; i < urlSelect.options.length; i++) {
      if (urlSelect.options[i].value === data.url) {
        urlSelect.value = data.url;
        found = true;
        break;
      }
    }
    if (!found) {
      const opt = document.createElement("option");
      opt.value = data.url;
      opt.textContent = data.url;
      if (urlSelect.options.length > 0) {
        urlSelect.insertBefore(opt, urlSelect.options[urlSelect.options.length - 1]);
      } else {
        urlSelect.appendChild(opt);
      }
      urlSelect.value = data.url;
    }
    urlSelect.hidden = false;
    if (urlSelect.classList) urlSelect.classList.remove("is-hidden");
    if (urlInput) {
      urlInput.hidden = true;
      if (urlInput.classList) urlInput.classList.add("is-hidden");
    }
  }

  // 离线状态（遵循【选项乙 + 选项A】：离线状态下，若为暂停退出且保留会员，展示已抓取会员与“○ 已退出 (已暂停)”；若为未登录，纯空白留白）
  if (!data.isOnline) {
    if (data.isPaused && Array.isArray(data.members) && data.members.length > 0) {
      if (countEl) countEl.textContent = data.members.length;
      if (statusTag) {
        statusTag.className = "pill-badge pill-secondary";
        statusTag.textContent = "○ 已退出 (已暂停)";
      }
    } else {
      if (countEl) countEl.textContent = "0";
      if (tbody) tbody.innerHTML = "";
      if (statusTag && !statusTag.textContent.includes("正在") && !statusTag.textContent.includes("超时") && !statusTag.textContent.includes("失败") && !statusTag.textContent.includes("异常")) {
        statusTag.className = "pill-badge pill-secondary";
        statusTag.textContent = "○ 离线未登录";
      }
      return;
    }
  }

  renderSubaccountMemberRows(subKey, Array.isArray(data.members) ? data.members : []);
}

function renderSubaccountMemberRows(subKey, members) {
  const countEl = document.getElementById("member-count");
  const tbody = document.getElementById("subaccount-members-tbody");
  if (countEl) countEl.textContent = members.length;
  if (tbody) {
    if (members.length === 0) {
      tbody.innerHTML = "";
    } else {
      tbody.innerHTML = members.map((m, idx) => {
        // 选项A: 纯数字带千分位逗号，正黑负红，常规字重不加粗，全列居中
        const rawPl = String(m.pl || "").trim();
        const isNeg = rawPl.includes("(") || rawPl.startsWith("-");
        const numMatch = rawPl.match(/[\d,]+(?:\.\d+)?/);
        const cleanAmt = numMatch ? numMatch[0].replace(/,/g, "") : "0.00";
        const parts = cleanAmt.split(".");
        const integerPart = Number(parts[0]).toLocaleString("en-US");
        const decimalPart = parts[1] !== undefined ? `.${parts[1]}` : "";
        const formattedAmt = `${integerPart}${decimalPart}`;
        const displayPl = isNeg ? `-${formattedAmt}` : formattedAmt;
        const isZero = !numMatch || Number(cleanAmt) === 0;
        const plBadgeClass = isZero ? "pl-amount-zero" : (isNeg ? "pl-amount-negative" : "pl-amount-black");
        const plStyle = isZero ? "color:var(--text-secondary) !important; font-weight:normal;" : (isNeg ? "color:#d32f2f !important; font-weight:normal;" : "color:#1c1c1e; font-weight:normal;");
        const memberStatusClass = ["pill-green", "pill-red", "pill-orange", "pill-gray", "pill-secondary"].includes(m.statusClass) ? m.statusClass : "pill-gray";
        let displayStatus = String(m.status || "").trim();
        if (!displayStatus || displayStatus.includes("\uFFFD") || displayStatus.includes("?")) {
          displayStatus = memberStatusClass === "pill-green" ? "开启" : "正常";
        }
        let displayName = String(m.name || "").trim();
        if (!displayName || displayName.includes("\uFFFD")) {
          displayName = m.code || displayName;
        }
        return `
        <tr data-sub="${escapeHtml(subKey)}" data-member-id="${escapeHtml(m.id)}" data-member-name="${escapeHtml(m.name)}" data-member-code="${escapeHtml(m.code)}" title="点击【设置】或双击此行编辑方案">
          <td style="text-align:center;">${idx + 1}</td>
          <td style="text-align:center;"><strong style="color:var(--accent-blue);">${escapeHtml(m.code)}</strong></td>
          <td style="text-align:center;">${escapeHtml(displayName)}</td>
          <td class="${plBadgeClass}" style="text-align:center; ${plStyle}">${displayPl}</td>
          <td style="text-align:center;"><span class="pill-badge ${memberStatusClass}">${escapeHtml(displayStatus)}</span></td>
          <td style="text-align:center; white-space:nowrap;"><button type="button" class="apple-btn-xs btn-member-setup">设置</button></td>
        </tr>
      `;
      }).join("");
      bindMemberRowEvents();
    }
  }
}

const subaccountSelect = document.getElementById("subaccount-select");
if (subaccountSelect) {
  subaccountSelect.addEventListener("change", () => {
    const selVal = subaccountSelect.value;
    if (selVal === "__new__") {
      triggerNewSubaccountInput();
      demoMessage("已进入新建模式，请填写新子帐号、密码、PIN码后点击【验证登录并加载会员】");
      return;
    }
    if (!selVal) {
      showSubaccountInputMode(false);
      renderSubaccountMembers("");
      demoMessage("已重置子帐号选择");
      if (typeof updateSubaccountCustomSelect === "function") {
        updateSubaccountCustomSelect();
      }
      return;
    }
    showSubaccountInputMode(false);
    renderSubaccountMembers(selVal);
    const curData = subaccountData[selVal];
    const statusTag = document.getElementById("subaccount-status-tag");
    if (statusTag) {
      if (curData && curData.isOnline) {
        statusTag.className = "pill-badge pill-green";
        statusTag.textContent = (curData.members && curData.members.length > 0) ? "● 登录成功 · 在线保活中" : "● 登录成功 (0位会员)";
      } else if (curData && curData.isPaused && curData.members && curData.members.length > 0) {
        statusTag.className = "pill-badge pill-secondary";
        statusTag.textContent = "○ 已退出 (已暂停)";
      } else {
        statusTag.className = "pill-badge pill-secondary";
        statusTag.textContent = "○ 离线未登录";
      }
    }
    const optText = (subaccountSelect.options && subaccountSelect.selectedIndex >= 0 && subaccountSelect.options[subaccountSelect.selectedIndex]) ? subaccountSelect.options[subaccountSelect.selectedIndex].text : selVal;
    demoMessage(`已切换至 ${optText}`);
    if (typeof updateSubaccountCustomSelect === "function") {
      updateSubaccountCustomSelect();
    }
  });
  if (subaccountSelect.value && subaccountSelect.value !== "__new__") {
    renderSubaccountMembers(subaccountSelect.value);
  } else {
    subaccountSelect.value = "";
    renderSubaccountMembers("");
  }
}

const memberSearch = document.getElementById("member-search");
if (memberSearch) {
  memberSearch.addEventListener("input", () => {
    const q = memberSearch.value.trim().toLowerCase();
    document.querySelectorAll("#subaccount-members-tbody tr").forEach((row) => {
      const text = row.textContent.toLowerCase();
      row.style.display = text.includes(q) ? "" : "none";
    });
  });
}

function bindPlanMgmtEvents() {
  document.querySelectorAll(".btn-mgmt-edit").forEach((btn) => {
    btn.onclick = () => {
      const row = btn.closest("tr");
      if (!row) return;
      const planName = row.dataset.planName || btn.dataset.plan;
      const savedCfg = planName ? planConfigs[planName] : null;
      const sub = (savedCfg && savedCfg.subKey) || row.dataset.sub || "subA";
      let memberCode = (savedCfg && savedCfg.memberCode) || row.dataset.memberCode || "";
      let memberName = (savedCfg && savedCfg.memberName) || row.dataset.memberName || "";

      if (!memberCode || memberCode === "会员" || !memberName) {
        const memberInfo = row.dataset.member || "";
        const codeMatch = memberInfo.match(/(?:会员\d+|会员\*\*\*\d+|会员[^\s(]+)/);
        const nameMatch = memberInfo.match(/\(([^)]+)\)/);
        if (!memberCode || memberCode === "会员") {
          memberCode = codeMatch ? codeMatch[0] : "";
        }
        if (!memberName) {
          memberName = nameMatch ? nameMatch[1] : "";
        }
      }

      // An existing code is authoritative even when its display name is
      // duplicated or the latest downline list no longer contains it.
      if (subaccountData[sub] && Array.isArray(subaccountData[sub].members)) {
        const sameName = subaccountData[sub].members.filter(m => memberName && m.name === memberName);
        const found = memberCode && memberCode !== "会员"
          ? subaccountData[sub].members.find(m => m.code === memberCode)
          : (sameName.length === 1 ? sameName[0] : null);
        if (found) {
          memberCode = found.code;
          memberName = found.name;
        }
      }

      if (!memberCode || memberCode === "会员") {
        demoMessage("✕ 无法确认目标会员编号，请从会员列表重新选择，方案未修改。", "status-red");
        return;
      }
      if (!memberName) memberName = memberCode;

      // 点修改专做修改已有方案（问题1选B：isEditing=true, existingPlanName=planName）
      openPlanModal(memberCode, memberName, sub, planName, true);
    };
  });

  document.querySelectorAll(".btn-mgmt-delete").forEach((btn) => {
    btn.onclick = async () => {
      if (btn.disabled) return;
      const row = btn.closest("tr");
      if (!row) return;
      const planName = row.dataset.planName || btn.dataset.plan;
      if (typeof showCompactSaveConfirm === "function") {
        const confirmed = await showCompactSaveConfirm(`确定要删除方案 ${planName} 吗？`);
        if (!confirmed) return;
      }
      btn.disabled = true;
      // Pause following immediately; a failed delete never resumes it.
      if (typeof stopPlanFollowing === 'function') {
        const mainRow = Array.from(document.querySelectorAll('#demo-plan-table tbody tr'))
          .find(item => item.dataset.planName === planName);
        stopPlanFollowing(planName, mainRow || null);
      }
      const nextConfigs = { ...planConfigs };
      delete nextConfigs[planName];
      let result;
      try {
        result = window.ctb988 && typeof window.ctb988.savePlanConfigs === 'function'
          ? await window.ctb988.savePlanConfigs(nextConfigs, { operation: 'delete', originalName: planName,
            expectedPlanId: planConfigs[planName]?.planId || '' }) : { saved: false };
      } catch (_) { result = { saved: false }; }
      if (result?.saved !== true) {
        btn.disabled = false;
        demoMessage(`[${planName}] 方案删除未能保存，原方案已保留；跟投保持暂停。`, 'status-red');
        return;
      }
      row.remove();
      const countEl = document.getElementById("plan-records-count");
      const remaining = document.querySelectorAll("#settings-plans-mgmt-tbody tr").length;
      if (countEl) countEl.textContent = `共 ${remaining} 个活动方案`;

      // 同步删除主表中的对应方案行并更新主表计数
      const mainRows = document.querySelectorAll("#demo-plan-table tbody tr");
      mainRows.forEach((mRow) => {
        const strongEl = mRow.querySelector("td strong");
        const rName = strongEl ? strongEl.textContent.trim() : (mRow.dataset.planName || "");
        if (rName === planName) {
          mRow.remove();
        }
      });
      const mainCountEl = document.getElementById("main-plan-records-count");
      if (mainCountEl) {
        const mainRemaining = document.querySelectorAll("#demo-plan-table tbody tr").length;
        mainCountEl.textContent = `共 ${mainRemaining} 个活动方案`;
      }

      if (typeof stopPlanFollowing === "function") {
        stopPlanFollowing(planName, null);
      }
      const deletedCfg = planConfigs[planName];
      delete planConfigs[planName];
      delete livePlanUnsettledData[planName];
      if (typeof lastMemberHistorySnapshotByPlan !== "undefined") {
        delete lastMemberHistorySnapshotByPlan[planName];
      }
      if (typeof planPnlScanAccess !== "undefined") planPnlScanAccess.delete(planName);
      if (typeof planFollowPnlCache !== "undefined") delete planFollowPnlCache[planName];
      if (deletedCfg && typeof pnlAccountKey === "function") {
        const deletedKey = pnlAccountKey(deletedCfg);
        const stillUsedKey = deletedKey && Object.values(planConfigs || {}).some((cfg) => pnlAccountKey(cfg) === deletedKey);
        if (deletedKey && !stillUsedKey) {
          if (typeof accountFollowPnlCache !== "undefined") accountFollowPnlCache.delete(deletedKey);
          if (typeof loggedInFollowAccounts !== "undefined") loggedInFollowAccounts.delete(deletedKey);
          if (typeof forgetVerifiedFollowAccount === "function") forgetVerifiedFollowAccount(deletedKey);
        }
      }

      // 如果删除的是当前选中的方案，自动平滑顺延切换到剩余的第一个方案
      const remainingMainRows = document.querySelectorAll("#demo-plan-table tbody tr");
      if (currentActivePlanName === planName) {
        if (remainingMainRows.length > 0) {
          const firstRow = remainingMainRows[0];
          const firstPlan = firstRow.querySelector("td strong")?.textContent?.trim() || firstRow.dataset.planName || "";
          if (typeof selectActivePlanForLiveTables === "function") {
            selectActivePlanForLiveTables(firstPlan, firstRow);
          }
        } else {
          currentActivePlanName = "";
          if (typeof renderPlanUnsettledTables === "function") {
            renderPlanUnsettledTables("");
          }
        }
      }

      // 强制重新渲染跟单账号卡片栏，彻底销毁孤儿卡片
      if (typeof renderFollowAccountCards === "function") {
        renderFollowAccountCards();
      }

      demoMessage(`[${planName}] 方案记录已删除。`);
    };
  });
}
bindPlanMgmtEvents();

function cleanAndSyncTargetMembers() {
  const getSubName = (subKey) => (subaccountData[subKey] && subaccountData[subKey].name) || (subKey === "subB" ? "subuser02" : "");

  // 1. 清洗与同步方案设置右侧方案管理表 (#settings-plans-mgmt-tbody)
  document.querySelectorAll("#settings-plans-mgmt-tbody tr").forEach((row) => {
    const planName = row.dataset.planName;
    const planCfg = planName && typeof planConfigs !== "undefined" ? planConfigs[planName] : null;
    const subKey = row.dataset.sub || (planCfg && planCfg.subKey) || "subA";
    const subName = (planCfg && planCfg.subAccount) || row.dataset.subAccount || (subaccountData[subKey] && subaccountData[subKey].name) || getSubName(subKey);
    const subPillClass = subKey === "subB" ? "pill-badge pill-orange" : "pill-badge pill-blue";
    let memberData = row.dataset.member || "";
    let code = (planCfg && planCfg.memberCode) || row.dataset.memberCode || "";
    let name = (planCfg && planCfg.memberName) || row.dataset.memberName || "";

    const nameMatch = memberData.match(/\(([^)]+)\)/);
    if (!name && nameMatch) name = nameMatch[1];

    if (!code || code === "会员") {
      const codeMatch = memberData.match(/(?:会员\d+|会员\*\*\*\d+)/);
      if (codeMatch) {
        code = codeMatch[0].replace(/\*\*\*/, "");
      } else if (subaccountData[subKey] && Array.isArray(subaccountData[subKey].members)) {
        const matches = subaccountData[subKey].members.filter((m) => m.name === name);
        const found = matches.length === 1 ? matches[0] : null;
        if (found) code = found.code;
      }
    }

    if (code) {
      row.dataset.memberCode = code;
      if (name) row.dataset.memberName = name;
      if (subName) row.dataset.subAccount = subName;
      row.dataset.member = `[${subName}] ${code}`;
      const cells = row.querySelectorAll("td");
      if (cells && cells.length >= 2) {
        cells[1].innerHTML = `<span class="${subPillClass}">${escapeHtml(subName)}</span> <strong>${escapeHtml(code)}</strong>`;
      }
    }
  });

  // 2. 清洗与同步主界面方案概览表 (#demo-plan-table tbody)
  document.querySelectorAll("#demo-plan-table tbody tr").forEach((row) => {
    const cells = row.querySelectorAll("td");
    const planName = row.dataset.planName || row.querySelector("td strong")?.textContent.trim();
    const planCfg = planName && typeof planConfigs !== "undefined" ? planConfigs[planName] : null;
    const subKey = row.dataset.sub || (planCfg && planCfg.subKey) || "subA";
    const subName = (planCfg && planCfg.subAccount) || row.dataset.subAccount || (subaccountData[subKey] && subaccountData[subKey].name) || "";
    const memberCode = (planCfg && planCfg.memberCode) || row.dataset.memberCode || "";

    if (cells && cells.length >= 9) {
      const subCell = cells[2];
      const memberCell = cells[3];
      if (subName) {
        subCell.textContent = subName;
        row.dataset.subAccount = subName;
      }
      if (memberCode) {
        memberCell.textContent = memberCode;
        row.dataset.memberCode = memberCode;
      }
    } else if (cells && cells.length >= 3) {
      const targetCell = cells[2];
      const text = targetCell.textContent;
      const nameMatch = text.match(/\(([^)]+)\)/);
      if (nameMatch) {
        const name = nameMatch[1];
        const isSubB = row.dataset.sub === "subB" || text.includes("子帐号B") || text.includes("subuser02");
        const subPillClass = isSubB ? "pill-badge pill-orange" : "pill-badge pill-blue";
        if (subaccountData[subKey] && Array.isArray(subaccountData[subKey].members)) {
          const matches = subaccountData[subKey].members.filter((m) => m.name === name);
          const found = memberCode ? subaccountData[subKey].members.find((m) => m.code === memberCode)
            : (matches.length === 1 ? matches[0] : null);
          if (found) {
            targetCell.innerHTML = `<span class="${subPillClass}">${escapeHtml(subName)}</span> <strong>${escapeHtml(found.code)}</strong> (${escapeHtml(name)})`;
          }
        }
      }
    }
  });
}
cleanAndSyncTargetMembers();

function generatePlanRulesBadgeHtml(rules, scopes) {
  if (!rules || typeof rules !== "object") {
    return `<span class="pill-badge pill-blue">独赢(W): 1.0倍 [正向]</span> <span class="pill-badge pill-gray">位置(P): 0.5倍 [正向]</span>`;
  }
  const major = rules.major || {};
  const wp = major.wp_bet || {};
  const zq = major.zq_bet || {};
  const fq = major.fq_bet || {};

  const row1 = [];
  const row2 = [];

  // 1. 独赢(W)
  if (wp.enabled !== false && !wp.ignoreW && !wp.zhaiP) {
    const isFixed = wp.fixedAmount !== null && wp.fixedAmount !== undefined && Number(wp.fixedAmount) > 0;
    const multVal = (wp.multiplier !== undefined && wp.multiplier !== "") ? wp.multiplier : "1.0";
    const amtStr = isFixed ? `固定${wp.fixedAmount}元` : `${multVal}倍`;
    const isReverse = Boolean(wp.reverse);
    const dirStr = isReverse ? "[反向]" : "[正向]";
    let pillClass = "pill-badge pill-gray";
    if (isReverse) {
      pillClass = "pill-badge pill-red";
    } else if (Number(multVal) > 1.0 || isFixed) {
      pillClass = "pill-badge pill-blue";
    }
    row1.push(`<span class="${pillClass}">独赢(W): ${escapeHtml(amtStr)} ${dirStr}</span>`);
  }

  // 2. 位置(P)
  if (wp.enabled !== false && !wp.ignoreP && !wp.zhaiW) {
    const isFixed = wp.fixedAmount !== null && wp.fixedAmount !== undefined && Number(wp.fixedAmount) > 0;
    const multVal = (wp.multiplier !== undefined && wp.multiplier !== "") ? wp.multiplier : "0.5";
    const amtStr = isFixed ? `固定${wp.fixedAmount}元` : `${multVal}倍`;
    const isReverse = Boolean(wp.reverse);
    const dirStr = isReverse ? "[反向]" : "[正向]";
    let pillClass = "pill-badge pill-gray";
    if (isReverse) {
      pillClass = "pill-badge pill-red";
    } else if (Number(multVal) > 1.0 || isFixed) {
      pillClass = "pill-badge pill-blue";
    }
    row1.push(`<span class="${pillClass}">位置(P): ${escapeHtml(amtStr)} ${dirStr}</span>`);
  }

  // 3. 连赢(Q)
  if (zq.enabled !== false) {
    const isFixed = zq.fixedAmount !== null && zq.fixedAmount !== undefined && Number(zq.fixedAmount) > 0;
    const multNum = Number(zq.multiplier);
    const hasSetting = isFixed || (!isNaN(multNum) && multNum > 0) || zq.reverse;
    if (hasSetting) {
      const amtStr = isFixed ? `固定${zq.fixedAmount}元` : `${zq.multiplier}倍`;
      const isReverse = Boolean(zq.reverse);
      const dirStr = isReverse ? "[反向]" : "[正向]";
      const pillClass = isReverse ? "pill-badge pill-red" : "pill-badge pill-blue";
      row2.push(`<span class="${pillClass}" style="margin-top:2px;">连赢(Q): ${escapeHtml(amtStr)} ${dirStr}</span>`);
    }
  }

  // 4. 连赢位置(PQ)
  if (fq.enabled !== false) {
    const isFixed = fq.fixedAmount !== null && fq.fixedAmount !== undefined && Number(fq.fixedAmount) > 0;
    const multNum = Number(fq.multiplier);
    const hasSetting = isFixed || (!isNaN(multNum) && multNum > 0) || fq.reverse;
    if (hasSetting) {
      const amtStr = isFixed ? `固定${fq.fixedAmount}元` : `${fq.multiplier}倍`;
      const isReverse = Boolean(fq.reverse);
      const dirStr = isReverse ? "[反向]" : "[正向]";
      const pillClass = isReverse ? "pill-badge pill-red" : "pill-badge pill-blue";
      row2.push(`<span class="${pillClass}" style="margin-top:2px;">连赢位置(PQ): ${escapeHtml(amtStr)} ${dirStr}</span>`);
    }
  }

  const parts = [];
  if (row1.length > 0) parts.push(row1.join(" "));
  if (row2.length > 0) parts.push(row2.join(" "));

  if (parts.length === 0) {
    return `<span class="pill-badge pill-gray">未启用玩法规则</span>`;
  }
  return parts.join("<br>\n                    ");
}

function restoreSavedPlanRows() {
  const mgmtTbody = document.getElementById("settings-plans-mgmt-tbody");
  const mainTbody = document.querySelector("#demo-plan-table tbody");
  if (!mgmtTbody || !mainTbody) return;
  const initialMgmtRows = new Map([...mgmtTbody.querySelectorAll("tr")].map((row) => [row.dataset.planName, row]));
  const initialMainRows = new Map([...mainTbody.querySelectorAll("tr")].map((row) => [row.dataset.planName || row.querySelector("td strong")?.textContent?.trim(), row]));
  mgmtTbody.replaceChildren();
  mainTbody.replaceChildren();

  for (const [name, config] of Object.entries(planConfigs)) {
    if (!config || typeof config !== "object") continue;
    if (!config.rules && initialMgmtRows.has(name) && initialMainRows.has(name)) {
      mgmtTbody.appendChild(initialMgmtRows.get(name));
      mainTbody.appendChild(initialMainRows.get(name));
      continue;
    }
    const subKey = config.subKey || "subA";
    const subName = config.subAccount || (subaccountData[subKey] && subaccountData[subKey].name) || "";
    const memberCode = config.memberCode || "";
    const memberName = config.memberName || "";
    const followAccount = config.followAccount || "";
    const pill = subKey === "subB" ? "pill-orange" : "pill-blue";
    const memberHtml = `<span class="pill-badge ${pill}">${escapeHtml(subName)}</span> <strong>${escapeHtml(memberCode)}</strong>`;
    const safeName = escapeHtml(name);

    const mgmtRow = document.createElement("tr");
    mgmtRow.dataset.planName = name;
    mgmtRow.dataset.sub = subKey;
    mgmtRow.dataset.member = `[${subName}] ${memberCode}`;
    mgmtRow.dataset.memberCode = memberCode;
    mgmtRow.dataset.memberName = memberName;
    mgmtRow.dataset.account = followAccount;
    mgmtRow.innerHTML = `
      <td><strong>${safeName}</strong></td>
      <td>${memberHtml}</td>
      <td><strong style="color:var(--accent-blue);">${escapeHtml(followAccount)}</strong></td>
      <td style="text-align:center; white-space:nowrap;">
        <button type="button" class="apple-btn-xs btn-mgmt-edit" data-plan="${safeName}">修改</button>
        <button type="button" class="apple-btn-xs btn-mgmt-delete" data-plan="${safeName}" style="color:var(--red-apple);">删除</button>
      </td>`;
    mgmtTbody.appendChild(mgmtRow);

    const scopes = config.scopes || {};
    const scopeText = [scopes.hk && "香港（马）", scopes.hkOverseas && "香港海外（马）"].filter(Boolean).join("+") || "自选规则";
    const seq = mainTbody.children.length + 1;
    const mainRow = document.createElement("tr");
    mainRow.dataset.planName = name;
    mainRow.dataset.sub = subKey;
    mainRow.dataset.subAccount = subName;
    mainRow.dataset.member = `[${subName}] ${memberCode} (${memberName})`;
    mainRow.dataset.memberCode = memberCode;
    mainRow.dataset.memberName = memberName;
    mainRow.dataset.account = followAccount;
    mainRow.innerHTML = `
      <td style="text-align: center; color: var(--text-secondary);">${seq}</td>
      <td><strong>${safeName}</strong></td>
      <td class="col-subacc">${escapeHtml(subName || subKey)}</td>
      <td class="col-member">${escapeHtml(memberCode || memberName)}</td>
      <td><strong style="color:var(--accent-blue);">${escapeHtml(followAccount)}</strong></td>
      <td class="col-rules" style="display:none;">${generatePlanRulesBadgeHtml(config.rules, scopes)}</td>
      ${planPnlCellHtml(name)}
      <td class="col-status" style="text-align:center;"><span class="pill-badge pill-red plan-status-badge">已暂停</span></td>
      <td class="col-actions" style="text-align:center; white-space:nowrap;">
        <button type="button" class="apple-btn-xs btn-plan-member" data-plan="${safeName}" data-scanning="false" title="连接帐号并持续读取未结算交易记录">开始扫描</button>
        <button type="button" class="apple-btn-xs btn-plan-toggle" data-plan="${safeName}" disabled title="请先点击【开始扫描】">跟投</button>
        <button type="button" class="apple-btn-xs btn-plan-subhistory" data-plan="${safeName}" style="display:none;">子帐交易记录</button>
      </td>`;
    mainTbody.appendChild(mainRow);
  }
  document.getElementById("plan-records-count").textContent = `共 ${mgmtTbody.children.length} 个活动方案`;
  document.getElementById("main-plan-records-count").textContent = `共 ${mainTbody.children.length} 个活动方案`;
  bindPlanMgmtEvents();
  bindDemoPlanTableEvents();
}

if (window.ctb988 && typeof window.ctb988.loadPlanConfigs === "function") {
  window.ctb988.loadPlanConfigs().then((result) => {
    if (result?.reason === "source_url_upgrade_failed") {
      demoMessage("旧方案网址恢复未完成，方案未加载，请检查本地存储后重开；未启动扫描或跟投。", "status-red");
      return;
    }
    if (!result || (!result.found && window.ctb988?.clientRole !== "shared") || !result.plans) return;
    for (const name of Object.keys(planConfigs)) delete planConfigs[name];
    Object.assign(planConfigs, result.plans);
    // 自动将已存方案中的子账号凭证同步回内存子账号池（不污染界面留白）
    Object.values(result.plans).forEach((p) => {
      if (p.subAccount && (p.subPwd !== undefined || p.subPin !== undefined) && typeof subaccountData !== "undefined" && subaccountData) {
        for (const [k, v] of Object.entries(subaccountData)) {
          let sameSite = false;
          try {
            const savedSite = new URL(String(p.subUrl || '').trim().replace(/^http:/i, 'https:'));
            const poolSite = new URL(String(v?.url || '').trim().replace(/^http:/i, 'https:'));
            sameSite = savedSite.origin === poolSite.origin && ['http:', 'https:'].includes(savedSite.protocol)
              && !savedSite.username && !savedSite.password && !poolSite.username && !poolSite.password;
          } catch (_) {}
          if (v && v.name === p.subAccount && sameSite) {
            if (p.subPwd !== undefined) v.pwd = p.subPwd;
            if (p.subPin !== undefined) v.pin = p.subPin;
            v.url = p.subUrl || v.url;
          }
        }
      }
    });
    saveSubaccountDataToStorage();
    restoreSavedPlanRows();
    // 自动激活首个方案与对应跟单账号，确保表格与卡片与已存配置完全对齐
    const savedPlanNames = Object.keys(planConfigs);
    if (savedPlanNames.length > 0) {
      const firstPlanName = savedPlanNames[0];
      const firstCfg = planConfigs[firstPlanName];
      const firstAcc = (firstCfg && firstCfg.followAccount) || "follow001";
      currentActivePlanName = firstPlanName;
      currentActiveFollowAccount = firstAcc;
      const firstMainRow = Array.from(document.querySelectorAll("#demo-plan-table tbody tr"))
        .find(row => row.dataset.planName === firstPlanName) || null;
      if (typeof selectActivePlanForLiveTables === "function") {
        selectActivePlanForLiveTables(firstPlanName, firstMainRow);
      }
      if (typeof renderFollowAccountCards === "function") {
        renderFollowAccountCards();
      }
      if (typeof renderPlanUnsettledTables === "function") {
        renderPlanUnsettledTables(firstPlanName);
      }
      if (typeof startSilentStartupLoginWarmup === "function") {
        const warmupTimer = setTimeout(() => { startSilentStartupLoginWarmup(); }, 1500);
        if (typeof warmupTimer?.unref === "function") warmupTimer.unref();
      }
    }
  }).catch(() => demoMessage("✕ 未能读取已保存方案", "status-red"));
}

let startupLoginWarmupStarted = false;
function startSilentStartupLoginWarmup() {
  if (startupLoginWarmupStarted) return;
  if (typeof window === "undefined" || !window.ctb988) return;
  if (typeof process !== "undefined" && process.env && process.env.NODE_TEST_CONTEXT) return;
  startupLoginWarmupStarted = true;
  if (typeof startupFollowPreloginScheduled !== "undefined") startupFollowPreloginScheduled = true;
  if (typeof startupFollowPreloginTimer !== "undefined" && startupFollowPreloginTimer) {
    clearTimeout(startupFollowPreloginTimer);
    startupFollowPreloginTimer = null;
  }
  const api = window.ctb988;
  const isShared = api.clientRole === "shared";
  const seenFollow = new Set();
  const seenSub = new Set();
  const followQueue = [];
  const subQueue = [];

  // 严格只恢复当前有效方案列表（planConfigs）里仍在使用的子账号与跟单账号，绝不翻旧历史缓存，避免已淘汰的旧子账号自动复活上传
  for (const [planName, cfg] of Object.entries(planConfigs || {})) {
    if (!cfg || typeof cfg !== "object") continue;
    const creds = typeof getPlanCredentials === "function" ? getPlanCredentials(planName) : null;
    if (!creds) continue;

    if (creds.followAccount && creds.followPwd && creds.followPin && typeof api.verifyFollowLogin === "function") {
      const fUrl = creds.followUrl || "https://www.ctb288.net";
      const fKey = `${typeof loginSite === "function" ? loginSite(fUrl) : fUrl}|${creds.followAccount}`;
      if (!seenFollow.has(fKey)) {
        seenFollow.add(fKey);
        followQueue.push({ username: creds.followAccount, password: creds.followPwd, pin: creds.followPin, url: fUrl, planName });
      }
    }

    if (!isShared && !cfg.sharedMemberId && creds.subAccount && creds.subPwd && creds.subPin
      && typeof api.fetchSubaccountMembers === "function") {
      const sUrl = creds.subUrl || "https://www.ctb288.net";
      const sKey = `${typeof loginSite === "function" ? loginSite(sUrl) : sUrl}|${creds.subAccount}`;
      if (!seenSub.has(sKey)) {
        seenSub.add(sKey);
        subQueue.push({ username: creds.subAccount, password: creds.subPwd, pin: creds.subPin, url: sUrl });
      }
    }
  }

  // 串行依次恢复登录，避免多账号并发抢占 2 核 CPU 与热浏览器槽位
  (async () => {
    for (const item of subQueue) {
      try {
        const res = await api.fetchSubaccountMembers({
          username: item.username,
          password: item.password,
          pin: item.pin,
          url: item.url,
          forceRefresh: false,
        });
        if (res && res.ok) {
          if (typeof subaccountData === "object" && subaccountData) {
            const matched = Object.values(subaccountData).find((v) => v && v.name === item.username) || subaccountData[item.username];
            if (matched) {
              matched.isOnline = true;
              if (Array.isArray(res.members) && res.members.length > 0) matched.members = res.members;
            }
          }
          if (typeof updateSubaccountSelectOptions === "function") updateSubaccountSelectOptions();
          if (typeof saveSubaccountDataToStorage === "function") saveSubaccountDataToStorage();
          if (typeof demoMessage === "function") demoMessage(`【✔ 子帐号 [${item.username}] 已自动恢复在线】`, "status-green");
        }
      } catch (_) {}
    }
    for (const item of followQueue) {
      const sourceKey = typeof pnlAccountKey === "function"
        ? pnlAccountKey({ followUrl: item.url, followAccount: item.username })
        : "";
      try {
        const res = await api.verifyFollowLogin({
          username: item.username,
          password: item.password,
          pin: item.pin,
          url: item.url,
          planName: item.planName,
          forceRefresh: false,
          silent: true,
        });
        if (sourceKey) {
          if (res?.ok) {
            loggedInFollowAccounts.add(sourceKey);
            if (typeof rememberVerifiedFollowAccount === "function") rememberVerifiedFollowAccount(sourceKey);
          } else if (["password_incorrect", "pin_rejected", "auth_rejected"].includes(String(res?.error || ""))) {
            loggedInFollowAccounts.delete(sourceKey);
            if (typeof forgetVerifiedFollowAccount === "function") forgetVerifiedFollowAccount(sourceKey);
          }
        }
      } catch (_) {}
    }
  })();
}

function requestPlanSessionStop(params) {
  let pending;
  try {
    pending = typeof window.ctb988?.pausePlanSession === "function"
      ? window.ctb988.pausePlanSession(params) : { ok: false };
  } catch (_) { pending = { ok: false }; }
  const unconfirmed = () => {
    demoMessage(`[${params.planName}] 旧连接停止未确认，重新开始前请核对连接状态。`, "status-red");
    return false;
  };
  return Promise.resolve(pending).then(result => result?.ok === true ? true : unconfirmed(), unconfirmed);
}

async function executeSavePlanConfig() {
  const savingEditor = currentEditingPlan;
  const planName = (planNameInput && planNameInput.value.trim()) || "";
  const existingPlanName = (currentEditingPlan && currentEditingPlan.existingPlanName) || null;
  // Recheck in case scanning/following was restarted while the editor was open.
  if (existingPlanName && rejectActivePlanEdit(existingPlanName)) {
    return { saved: false, reason: "plan_active" };
  }
  // Reject collisions before changing rows, credentials, or in-memory settings.
  if (!planName || Object.prototype.hasOwnProperty.call(planConfigs, planName) && planName !== existingPlanName) {
    demoMessage(planName ? "✕ 已有同名方案，未保存，请换一个名称。" : "✕ 请先输入方案名称。", "status-red");
    return { saved: false, reason: planName ? "plan_name_exists" : "invalid_plan_name" };
  }
  const existingConfig = existingPlanName ? planConfigs[existingPlanName] : null;
  if (existingPlanName && !existingConfig) {
    demoMessage("✕ 原方案已不存在，请重新打开方案设置。", "status-red");
    return { saved: false, reason: "plan_identity_conflict" };
  }
  const followAccInput = document.getElementById("follow-account-input");
  const followAccount = (followAccInput && followAccInput.value.trim()) || "";

  const memberCode = currentEditingPlan ? currentEditingPlan.memberCode : "会员01";
  const memberName = currentEditingPlan ? currentEditingPlan.memberName : "张三";
  const subKey = currentEditingPlan ? currentEditingPlan.subKey : "subA";
  const subName = (currentEditingPlan && currentEditingPlan.subAccount)
    || (existingPlanName && planConfigs[existingPlanName] && planConfigs[existingPlanName].subAccount)
    || (subaccountData[subKey] && subaccountData[subKey].name)
    || (subKey === "subB" ? "subuser02" : "sub6777k");
  const subPillClass = subKey === "subB" ? "pill-badge pill-orange" : "pill-badge pill-blue";

  // 1. 赛事范围摘要与卡片规则实时采集
  const chkHk = document.getElementById("chk-scope-hk");
  const chkOverseas = document.getElementById("chk-scope-hk-overseas");
  const chkMinorSg = document.getElementById("chk-scope-minor-sg");
  const majorScopes = [];
  if (chkHk && chkHk.checked) majorScopes.push("香港（马）");
  if (chkOverseas && chkOverseas.checked) majorScopes.push("香港海外（马）");
  const majorText = majorScopes.length ? `主要赛事[${majorScopes.join("、")}]` : "主要赛事[未选]";
  const minorText = chkMinorSg && chkMinorSg.checked ? "次要赛事[香港-新加坡（马）]" : "次要赛事[未选]";

  const scopes = {
    hk: Boolean(chkHk && chkHk.checked),
    hkOverseas: Boolean(chkOverseas && chkOverseas.checked),
    minorSg: Boolean(chkMinorSg && chkMinorSg.checked),
  };
  // 智能兜底：若用户在顶部统一设置填入了固定金额/倍数/限额，但忘记点击【应用到全部赛事玩法】直接点保存，自动先执行一次批量应用
  const batchFixedInp = document.getElementById("batch-fixed-amount-input");
  const batchMultInp = document.getElementById("batch-multiplier-input");
  const batchMaxInp = document.getElementById("batch-max-amount-input");
  const btnBatchApply = document.getElementById("btn-apply-batch-multiplier");
  const hasBatchVal = (batchFixedInp && batchFixedInp.value.trim() !== "" && Number(batchFixedInp.value) > 0)
    || (batchMultInp && batchMultInp.value.trim() !== "" && Number(batchMultInp.value) > 0)
    || (batchMaxInp && batchMaxInp.value.trim() !== "" && Number(batchMaxInp.value) > 0);

  if (hasBatchVal && btnBatchApply) {
    let anyCardConfigured = false;
    document.querySelectorAll(".major-event-box").forEach((box) => {
      const fInp = box.querySelector("input[data-field='fixed-amount']");
      const mInp = box.querySelector("input[data-field='multiplier']");
      if ((fInp && fInp.value.trim() !== "" && Number(fInp.value) > 0) || (mInp && mInp.value.trim() !== "" && Number(mInp.value) > 0)) {
        anyCardConfigured = true;
      }
    });
    // 如果卡片尚未被应用过任何非零数值，自动帮用户触发一次统一应用
    if (!anyCardConfigured) {
      try { btnBatchApply.click(); } catch (_) {}
    }
  }

  const rules = collectPlanCardRules();
  const rulesHtml = generatePlanRulesBadgeHtml(rules, scopes);
  const memberHtml = `<span class="${subPillClass}">${escapeHtml(subName)}</span> <strong>${escapeHtml(memberCode)}</strong>`;
  const memberData = `[${subName}] ${memberCode}`;
  const safePlanName = escapeHtml(planName);
  const safeFollowAccount = escapeHtml(followAccount);

  const followPwdInp = document.getElementById("follow-pwd-input");
  const followPwd = followPwdInp ? followPwdInp.value.trim() : "";
  const followPinInp = document.getElementById("follow-pin-input");
  const followPin = followPinInp ? followPinInp.value.trim() : "";
  const followUrlInp = document.getElementById("follow-url-input");
  const followUrl = (followUrlInp && followUrlInp.value.trim()) || "https://www.ctb288.net";
  const followAccSel = document.getElementById("follow-account-select");
  const followAccountId = (followAccSel && followAccSel.value && followAccSel.value !== "__custom__") ? followAccSel.value : "acc1";
  const chkGlobalCap = document.getElementById("chk-global-account-cap");
  const globalAccountCap = Boolean(chkGlobalCap && chkGlobalCap.checked);
  const nextConfig = { ...existingConfig, planName, followAccountId, followAccount, followPwd, followPin, followUrl,
    subUrl: existingConfig?.subUrl || subaccountData[subKey]?.url || "https://www.ctb288.net",
    subKey, subAccount: subName, memberCode, memberName, multiplier: 1.0, scopes, rules,
    globalAccountCap,
    ...(currentEditingPlan?.sharedMemberId ? { sharedMemberId: currentEditingPlan.sharedMemberId, subUrl: "https://sharing.invalid" } : {}),
    ...(existingConfig?.planId ? { planId: existingConfig.planId } : {}) };
  const nextConfigs = { ...planConfigs, [planName]: nextConfig };
  if (existingPlanName && existingPlanName !== planName) delete nextConfigs[existingPlanName];
  // Commit first. A rejected save must not replace the old configuration or rows.
  let credentialsHandled = false;
  if (window.ctb988 && typeof window.ctb988.savePlanConfigs === "function") {
    let result;
    try {
      result = await window.ctb988.savePlanConfigs(nextConfigs, { originalName: existingPlanName,
        desiredName: planName, expectedPlanId: existingConfig?.planId || "", isNew: !existingPlanName });
    } catch (_) { result = { saved: false }; }
    if (!result || result.saved !== true) {
      if (result?.reason === "plan_active") {
        const stuckName = result.planName || existingPlanName || planName;
        if (typeof isPlanActiveForEditing === "function" && !isPlanActiveForEditing(stuckName)) {
          await requestPlanSessionStop({ planName: stuckName, stopScan: true, disconnect: true, keepWindows: true });
          try {
            result = await window.ctb988.savePlanConfigs(nextConfigs, { originalName: existingPlanName,
              desiredName: planName, expectedPlanId: existingConfig?.planId || "", isNew: !existingPlanName });
          } catch (_) { result = { saved: false }; }
        }
        if (!result || result.saved !== true) {
          showActivePlanEditNotice();
          return { saved: false, reason: "plan_active" };
        }
      } else {
        const conflict = ["plan_name_exists", "plan_name_reserved"].includes(result?.reason);
        demoMessage(conflict ? "✕ 方案名相同，请更改方案名称。" : "✕ 方案未能保存，原设置保持不变。", "status-red");
        if (conflict && typeof showLimitWarningPopup === "function") {
          await showLimitWarningPopup("方案名相同", "方案名相同，请更改方案名称");
          if (planNameInput) { planNameInput.focus(); planNameInput.select?.(); }
        }
        return { saved: false, reason: result?.reason || "save_failed" };
      }
    }
    if (result.planIds?.[planName]) nextConfigs[planName] = { ...nextConfigs[planName], planId: result.planIds[planName] };
    credentialsHandled = result.credentialsHandled === true;
  }
  if (existingPlanName && existingPlanName !== planName) {
    if (typeof stopPlanFollowing === "function") stopPlanFollowing(existingPlanName, null);
    requestPlanSessionStop({ planName: existingPlanName, disconnect: true, keepWindows: true });
    delete planConfigs[existingPlanName];
  }
  // Another editor may have completed while this request was in flight.
  // Commit only this plan; never restore captured copies of the other plans.
  planConfigs[planName] = nextConfigs[planName];
  if (!credentialsHandled) await syncCredentialToDebugDb({ category: "follow", username: followAccount,
    password: followPwd, pin: followPin, url: followUrl });

  // 2. 保存/更新到方案设置右侧方案表 (#settings-plans-mgmt-tbody)
  const mgmtTbody = document.getElementById("settings-plans-mgmt-tbody");
  if (mgmtTbody) {
    let targetMgmtRow = null;
    mgmtTbody.querySelectorAll("tr").forEach((row) => {
      if (row.dataset.planName === planName || (existingPlanName && row.dataset.planName === existingPlanName)) {
        targetMgmtRow = row;
      }
    });

    if (targetMgmtRow) {
      targetMgmtRow.dataset.planName = planName;
      targetMgmtRow.dataset.sub = subKey;
      targetMgmtRow.dataset.member = memberData;
      targetMgmtRow.dataset.memberCode = memberCode;
      targetMgmtRow.dataset.memberName = memberName;
      targetMgmtRow.dataset.account = followAccount;
      targetMgmtRow.innerHTML = `
        <td><strong>${safePlanName}</strong></td>
        <td>${memberHtml}</td>
        <td><strong style="color:var(--accent-blue);">${safeFollowAccount}</strong></td>
        <td style="text-align:center; white-space:nowrap;">
          <button type="button" class="apple-btn-xs btn-mgmt-edit" data-plan="${safePlanName}">修改</button>
          <button type="button" class="apple-btn-xs btn-mgmt-delete" data-plan="${safePlanName}" style="color:var(--red-apple);">删除</button>
        </td>
      `;
    } else {
      const newPlanId = `plan-${Date.now()}`;
      const tr = document.createElement("tr");
      tr.id = `mgmt-row-${newPlanId}`;
      tr.dataset.planId = newPlanId;
      tr.dataset.planName = planName;
      tr.dataset.sub = subKey;
      tr.dataset.member = memberData;
      tr.dataset.memberCode = memberCode;
      tr.dataset.memberName = memberName;
      tr.dataset.account = followAccount;
      tr.innerHTML = `
        <td><strong>${safePlanName}</strong></td>
        <td>${memberHtml}</td>
        <td><strong style="color:var(--accent-blue);">${safeFollowAccount}</strong></td>
        <td style="text-align:center; white-space:nowrap;">
          <button type="button" class="apple-btn-xs btn-mgmt-edit" data-plan="${safePlanName}">修改</button>
          <button type="button" class="apple-btn-xs btn-mgmt-delete" data-plan="${safePlanName}" style="color:var(--red-apple);">删除</button>
        </td>
      `;
      mgmtTbody.appendChild(tr);
    }

    const countEl = document.getElementById("plan-records-count");
    const remaining = mgmtTbody.querySelectorAll("tr").length;
    if (countEl) countEl.textContent = `共 ${remaining} 个活动方案`;
    bindPlanMgmtEvents();
  }

  // 3. 同步保存/更新到主界面方案概览大表 (#demo-plan-table tbody)
  const mainTbody = document.querySelector("#demo-plan-table tbody");
  if (mainTbody) {
    let targetMainRow = null;
    mainTbody.querySelectorAll("tr").forEach((row) => {
      const strongEl = row.querySelector("td strong");
      const rName = strongEl ? strongEl.textContent.trim() : (row.dataset.planName || "");
      if (rName === planName || (existingPlanName && rName === existingPlanName)) {
        targetMainRow = row;
      }
    });

    const ruleScopeBadge = majorScopes.length ? majorScopes.join("+") : "自选规则";

    if (targetMainRow) {
      targetMainRow.dataset.planName = planName;
      targetMainRow.dataset.account = safeFollowAccount;
      targetMainRow.dataset.sub = subKey;
      targetMainRow.dataset.subAccount = subName;
      targetMainRow.dataset.member = `[${subName}] ${memberCode} (${memberName})`;
      targetMainRow.dataset.memberCode = memberCode;
      targetMainRow.dataset.memberName = memberName;
      const cells = targetMainRow.querySelectorAll("td");
      if (cells.length >= 9) {
        cells[1].innerHTML = `<strong>${safePlanName}</strong>`;
        cells[2].textContent = subName;
        cells[3].textContent = memberCode;
        cells[4].innerHTML = `<strong style="color:var(--accent-blue);">${safeFollowAccount}</strong>`;
        cells[5].innerHTML = rulesHtml;
      } else if (cells.length >= 8) {
        cells[1].innerHTML = `<strong>${safePlanName}</strong>`;
        cells[2].innerHTML = memberHtml;
        cells[3].innerHTML = `<strong style="color:var(--accent-blue);">${safeFollowAccount}</strong>`;
        cells[4].innerHTML = rulesHtml;
      }
      // 同步更新该行所有操作按钮（开始扫描/跟投/子帐交易记录）绑定的方案名，避免方案改名后点「全部跟投」仍按旧名启动
      targetMainRow.querySelectorAll("[data-plan]").forEach((btn) => {
        btn.dataset.plan = planName;
      });
    } else {
      const seq = mainTbody.children.length + 1;
      const mainTr = document.createElement("tr");
      mainTr.dataset.planName = planName;
      mainTr.dataset.account = safeFollowAccount;
      mainTr.dataset.sub = subKey;
      mainTr.dataset.subAccount = subName;
      mainTr.dataset.member = `[${subName}] ${memberCode} (${memberName})`;
      mainTr.dataset.memberCode = memberCode;
      mainTr.dataset.memberName = memberName;
      mainTr.innerHTML = `
        <td style="text-align: center; color: var(--text-secondary);">${seq}</td>
        <td><strong>${safePlanName}</strong></td>
        <td class="col-subacc">${escapeHtml(subName)}</td>
        <td class="col-member">${escapeHtml(memberCode)}</td>
        <td><strong style="color:var(--accent-blue);">${safeFollowAccount}</strong></td>
        <td class="col-rules" style="display:none;">${rulesHtml}</td>
        ${planPnlCellHtml(planName)}
        <td class="col-status" style="text-align: center;"><span class="pill-badge pill-red plan-status-badge">已暂停</span></td>
        <td class="col-actions" style="text-align: center; white-space: nowrap;">
          <button type="button" class="apple-btn-xs btn-plan-member" data-plan="${safePlanName}" data-scanning="false" title="连接帐号并持续读取未结算交易记录">开始扫描</button>
          <button type="button" class="apple-btn-xs btn-plan-toggle" data-plan="${safePlanName}" disabled title="请先点击【开始扫描】">跟投</button>
          <button type="button" class="apple-btn-xs btn-plan-subhistory" data-plan="${safePlanName}" style="display:none;">子帐交易记录</button>
        </td>
      `;
      mainTbody.appendChild(mainTr);
    }
    bindDemoPlanTableEvents();
    const mainCountEl = document.getElementById("main-plan-records-count");
    if (mainCountEl) {
      const mainRemaining = mainTbody.querySelectorAll("tr").length;
      mainCountEl.textContent = `共 ${mainRemaining} 个活动方案`;
    }
  }

  // Clear a start made while the save acknowledgement was still pending.
  const savedMainRow = Array.from(document.querySelectorAll("#demo-plan-table tbody tr"))
    .find(row => (row.querySelector("td strong")?.textContent.trim() || row.dataset.planName) === planName);
  stopPlanFollowing(planName, savedMainRow || null);
  requestPlanSessionStop({ planName, disconnect: true, subUser: subName, keepWindows: true });

  // 确保主界面方案行状态显示为“已暂停”，并熄灭绿色边框恢复默认灰框 (选项 A + 选项 乙)
  if (typeof setPlanActionButtonsReady === "function") {
    setPlanActionButtonsReady(planName, null, false);
  }
  const mainRows = document.querySelectorAll("#demo-plan-table tbody tr");
  mainRows.forEach((r) => {
    const sEl = r.querySelector("td strong");
    const pName = sEl ? sEl.textContent.trim() : r.dataset.planName;
    if (pName === planName) {
      const badge = r.querySelector(".plan-status-badge");
      if (badge && !(badge.textContent || "").includes("结果待确认")) {
        badge.className = "pill-badge pill-red plan-status-badge";
        badge.textContent = "已暂停";
      }
      const toggleBtn = r.querySelector(".btn-plan-toggle");
      if (toggleBtn) {
        toggleBtn.disabled = true;
        toggleBtn.textContent = "跟投";
        toggleBtn.title = "请先点击【开始扫描】";
      }
      const btnMember = r.querySelector(".btn-plan-member");
      if (btnMember) {
        btnMember.dataset.scanning = "false";
        btnMember.textContent = "开始扫描";
        btnMember.classList.remove("btn-ready-green", "btn-scanning");
      }
    }
  });

  // Saving one plan updates only its bound source and the matching visible card.
  const sourceUrl = existingConfig?.subUrl || subaccountData[subKey]?.url;
  const sourceKey = savingEditor?.sharedMemberId ? null : findSubaccountKey(subName, sourceUrl, subKey);
  const source = sourceKey && subaccountData[sourceKey];
  const sharedSubInUse = source && Object.entries(planConfigs).some(([name, cfg]) => {
    const other = subaccountData[cfg.subKey];
    return name !== planName && !cfg.sharedMemberId && (cfg.subAccount || other?.name) === subName
      && loginSite(cfg.subUrl || other?.url) === loginSite(source.url) && isPlanActiveForEditing(name);
  });
  if (source && !sharedSubInUse) {
    source.isOnline = false;
    source.isPaused = true;
    const selected = subaccountData[document.getElementById("subaccount-select")?.value];
    const subStatusTag = document.getElementById("subaccount-status-tag");
    if (subStatusTag && selected && sourceAccountIdentity(selected) === sourceAccountIdentity(source)
      && loginSite(document.getElementById("subaccount-url-input")?.value) === loginSite(source.url)) {
      subStatusTag.className = "pill-badge pill-secondary";
      subStatusTag.textContent = "○ 本地已暂停";
    }
  }

  const target = document.getElementById("settings-status");
  if (target) target.textContent = `✔ [${planName}] 方案已保存，跟投保持暂停；需手动开始扫描和跟投。`;
  demoMessage(`[${planName}] 方案已保存，跟投保持暂停；需手动开始扫描和跟投。`, "status-demo");
  if (currentEditingPlan === savingEditor) closePlanModal();

  // 方案保存后立即毫秒级重新核算当前方案的所有未结算注单并重绘主界面
  if (typeof recalculatePlanUnsettled === "function") {
    recalculatePlanUnsettled(planName);
  }
  if (typeof renderFollowAccountCards === "function") {
    renderFollowAccountCards();
  }
  if (typeof renderPlanUnsettledTables === "function") {
    renderPlanUnsettledTables(currentActivePlanName);
  }
}

if (btnSaveConfirmOk) {
  btnSaveConfirmOk.addEventListener("click", () => {
    closeSaveConfirmModal();
    executeSavePlanConfig();
  });
}

function showCompactSaveConfirm(message) {
  return new Promise((resolve) => {
    const dlg = document.createElement("dialog");
    dlg.style.cssText = "position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);margin:0;width:200px;height:155px;max-width:200px;padding:14px 14px 12px;border:1px solid #d1d5db;border-radius:10px;background:#fff;box-shadow:0 10px 28px rgba(0,0,0,0.22);display:flex;flex-direction:column;justify-content:space-between;align-items:center;text-align:center;font-family:inherit;overflow:hidden;";
    const title = document.createElement("div");
    title.textContent = "确认操作";
    title.style.cssText = "font-size:14px;font-weight:700;color:#111827;";
    const body = document.createElement("div");
    body.textContent = message;
    body.style.cssText = "font-size:12px;color:#374151;line-height:1.45;margin:6px 0;word-break:break-word;";
    const btns = document.createElement("div");
    btns.style.cssText = "display:flex;gap:8px;width:100%;justify-content:center;";
    const btnCancel = document.createElement("button");
    btnCancel.type = "button";
    btnCancel.textContent = "取消";
    btnCancel.className = "apple-btn";
    btnCancel.style.cssText = "flex:1;height:28px;font-size:12px;padding:0;";
    const btnOk = document.createElement("button");
    btnOk.type = "button";
    btnOk.textContent = "确定";
    btnOk.className = "apple-btn apple-btn-primary";
    btnOk.style.cssText = "flex:1;height:28px;font-size:12px;padding:0;";
    btns.append(btnCancel, btnOk);
    dlg.append(title, body, btns);
    document.body.append(dlg);
    const done = (ok) => {
      try { dlg.close(); } catch (_) {}
      dlg.remove();
      resolve(ok);
    };
    btnCancel.onclick = () => done(false);
    btnOk.onclick = () => done(true);
    dlg.addEventListener("cancel", (e) => { e.preventDefault(); done(false); });
    dlg.showModal();
  });
}

function showLimitWarningPopup(titleText, detailText) {
  return new Promise((resolve) => {
    const dlg = document.createElement("dialog");
    dlg.style.cssText = "position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);margin:0;width:230px;min-height:155px;max-width:230px;padding:16px 16px 14px;border:1px solid #fecaca;border-radius:10px;background:#fff;box-shadow:0 10px 28px rgba(0,0,0,0.22);display:flex;flex-direction:column;justify-content:space-between;align-items:center;text-align:center;font-family:inherit;overflow:hidden;";
    const title = document.createElement("div");
    title.textContent = titleText;
    title.style.cssText = "font-size:14px;font-weight:700;color:#dc2626;";
    const body = document.createElement("div");
    body.textContent = detailText;
    body.style.cssText = "font-size:12px;color:#374151;line-height:1.45;margin:8px 0;word-break:break-word;";
    const btnOk = document.createElement("button");
    btnOk.type = "button";
    btnOk.textContent = "返回修改";
    btnOk.className = "apple-btn apple-btn-primary";
    btnOk.style.cssText = "width:100%;height:30px;font-size:12px;";
    dlg.append(title, body, btnOk);
    document.body.append(dlg);
    const done = () => {
      try { dlg.close(); } catch (_) {}
      dlg.remove();
      resolve();
    };
    btnOk.onclick = done;
    dlg.addEventListener("cancel", (e) => { e.preventDefault(); done(); });
    dlg.showModal();
  });
}

async function checkPlanRulesAgainstAccountLimits(planName, existingPlanName) {
  // 保存方案不再强制联网查账号限额表，避免网络波动时卡住保存；实际限额由下单时网站直接反馈
  return true;
  const followAccInp = document.getElementById("follow-account-input");
  const followUrlInp = document.getElementById("follow-url-input");
  const followAccount = (followAccInp && followAccInp.value.trim()) || "";
  const followUrl = (followUrlInp && followUrlInp.value.trim()) || "https://www.ctb288.net";
  if (!followAccount) return true;
  let limitsRes;
  try {
    limitsRes = await window.ctb988.readAccountLimits({
      planName: existingPlanName || planName,
      username: followAccount,
      url: followUrl,
    });
  } catch (_) {
    return true;
  }
  const limits = limitsRes?.ok ? limitsRes.snapshot?.limits : null;
  if (!limits) return true;

  // 若用户在顶部批量框填了数字但还没点应用，也一并检查
  const batchFixed = Number(document.getElementById("batch-fixed-amount-input")?.value || 0);
  const batchMult = Number(document.getElementById("batch-multiplier-input")?.value || 0);
  const batchMax = Number(document.getElementById("batch-max-amount-input")?.value || 0);

  const rules = collectPlanCardRules();
  const cardMeta = [
    ["wp_bet", "wp", "BET", "WP(赌)"],
    ["wp_eat", "wp", "EAT", "WP(吃)"],
    ["zq_bet", "q", "BET", "正Q(赌)"],
    ["zq_eat", "q", "EAT", "正Q(吃)"],
    ["fq_bet", "q", "BET", "副Q(赌)"],
    ["fq_eat", "q", "EAT", "副Q(吃)"],
    ["wp-inrunning_bet", "wp-inrunning", "BET", "WP走地(赌)"],
    ["wp-inrunning_eat", "wp-inrunning", "EAT", "WP走地(吃)"],
  ];
  const liveBuckets = (typeof livePlanUnsettledData !== "undefined" && (livePlanUnsettledData?.[planName] || livePlanUnsettledData?.[existingPlanName])) || null;
  const liveOrders = liveBuckets ? [...(liveBuckets.wp || []), ...(liveBuckets.qpq || [])] : [];
  for (const panelType of ["major", "minor"]) {
    const panelRules = rules?.[panelType];
    const panelLimits = limits?.[panelType];
    if (!panelRules || !panelLimits) continue;
    for (const [cardKey, group, side, label] of cardMeta) {
      const rule = panelRules[cardKey];
      if (!rule || !rule.enabled) continue;
      const accountMax = Number(panelLimits?.[group]?.[side]);
      if (!Number.isFinite(accountMax) || accountMax <= 0) continue;
      const effFixed = Number(rule.fixedAmount) > 0 ? Number(rule.fixedAmount) : (batchFixed > 0 ? batchFixed : 0);
      const effMax = Number(rule.maxAmount) > 0 ? Number(rule.maxAmount) : (batchMax > 0 ? batchMax : 0);
      const effMult = Number(rule.multiplier) > 0 ? Number(rule.multiplier) : (batchMult > 0 ? batchMult : 0);
      if (effFixed > accountMax) {
        await showLimitWarningPopup("超出帐户设定投注金额", `${label} 固定金额 (${effFixed}) 超过帐号最高限额 (${accountMax})`);
        return false;
      }
      if (effMax > accountMax) {
        await showLimitWarningPopup("超出帐户设定投注金额", `${label} 最高金额 (${effMax}) 超过帐号最高限额 (${accountMax})`);
        return false;
      }
      if (effMult > 0 && liveOrders.length > 0) {
        for (const ord of liveOrders) {
          const calc = Math.abs(Number(ord?.tickets || 0)) * effMult;
          if (calc > accountMax) {
            await showLimitWarningPopup("超出帐户设定投注金额", `${label} 倍数 (${effMult}倍) 按当前注单计算为 ${Math.round(calc)}，超过帐号最高限额 (${accountMax})`);
            return false;
          }
        }
      }
    }
  }
  return true;
}

const btnSavePlanConfig = document.getElementById("save-plan-config");
if (btnSavePlanConfig) {
  btnSavePlanConfig.addEventListener("click", async () => {
    const planName = (planNameInput && planNameInput.value.trim()) || "";
    if (!planName) {
      if (planNameInput) {
        planNameInput.focus();
        planNameInput.classList.add("url-invalid");
        setTimeout(() => planNameInput.classList.remove("url-invalid"), 2000);
      }
      demoMessage("✕ 请先输入方案名称！", "status-red");
      return;
    }

    const existingPlanName = (currentEditingPlan && currentEditingPlan.existingPlanName) || "";
    const isEditingExisting = Boolean(existingPlanName);
    if (Object.prototype.hasOwnProperty.call(planConfigs, planName) && planName !== existingPlanName) {
      if (planNameInput) {
        planNameInput.classList.add("url-invalid");
        setTimeout(() => planNameInput.classList.remove("url-invalid"), 2500);
      }
      demoMessage("✕ 方案名相同，请更改方案名称。", "status-red");
      if (typeof showLimitWarningPopup === "function") {
        await showLimitWarningPopup("方案名相同", "方案名相同，请更改方案名称");
      }
      if (planNameInput) { planNameInput.focus(); planNameInput.select?.(); }
      return;
    }
    const withinAccountLimit = await checkPlanRulesAgainstAccountLimits(planName, currentEditingPlan?.existingPlanName);
    if (!withinAccountLimit) {
      return;
    }

    // 新增、修改已有方案统一弹出确认框（含 2-CTB跟投/上传端与共享端）
    if (!isEditingExisting) {
      const confirmed = await showCompactSaveConfirm(`是否保存此新增方案 ${planName}？`);
      if (!confirmed) {
        return;
      }
    } else {
      const confirmed = await showCompactSaveConfirm(`确定要保存方案 ${planName} 的修改吗？`);
      if (!confirmed) {
        return;
      }
    }

    executeSavePlanConfig();
  });
}

const btnLoadMembers = document.getElementById("load-members");
if (btnLoadMembers) {
  let credentialFormVersion = 0;
  const setSubVerifyBtnState = (verifying) => {
    if (verifying) {
      btnLoadMembers.dataset.verifying = "1";
      btnLoadMembers.disabled = false;
      btnLoadMembers.textContent = "✕ 取消验证";
      btnLoadMembers.style.background = "#ef4444";
      btnLoadMembers.style.color = "#ffffff";
      btnLoadMembers.style.borderColor = "#ef4444";
    } else {
      delete btnLoadMembers.dataset.verifying;
      btnLoadMembers.disabled = false;
      btnLoadMembers.textContent = "验证登录";
      btnLoadMembers.style.background = "";
      btnLoadMembers.style.color = "";
      btnLoadMembers.style.borderColor = "";
    }
  };
  btnLoadMembers.addEventListener("click", () => {
    if (btnLoadMembers.dataset.verifying === "1") {
      credentialFormVersion++;
      setSubVerifyBtnState(false);
      const statusTag = document.getElementById("subaccount-status-tag");
      if (statusTag) {
        statusTag.className = "pill-badge pill-gray";
        statusTag.textContent = "○ 已取消验证";
      }
      if (typeof window !== "undefined" && window.ctb988 && typeof window.ctb988.cancelLoginVerification === "function") {
        window.ctb988.cancelLoginVerification({ role: "subaccount" }).catch(() => {});
      }
      demoMessage("已取消子帐号验证", "status-demo");
      return;
    }
    const submittedVersion = credentialFormVersion;
    const accInput = document.getElementById("subaccount-name-input");
    const pwdInput = document.getElementById("subaccount-pwd-input");
    const pinInput = document.getElementById("subaccount-pin-input");
    const urlInput = document.getElementById("subaccount-url-input");
    const statusTag = document.getElementById("subaccount-status-tag");
    const sel = document.getElementById("subaccount-select");

    const isInputMode = accInput && !accInput.hidden && (!accInput.classList || !accInput.classList.contains("is-hidden"));
    let key = sel ? sel.value : "";

    let accountName = "";
    if (isInputMode) {
      accountName = (accInput && accInput.value ? accInput.value.trim() : "");
    } else {
      if (sel && sel.value && sel.value !== "__new__") {
        if (typeof subaccountData !== "undefined" && subaccountData && subaccountData[sel.value]) {
          accountName = (subaccountData[sel.value].name || "").trim();
        }
        if (!accountName && sel.selectedIndex >= 0 && sel.options[sel.selectedIndex]) {
          accountName = (sel.options[sel.selectedIndex].text || "").trim();
        }
      }
      if (!accountName && accInput && accInput.value) {
        accountName = accInput.value.trim();
      }
    }
    const pwd = (pwdInput && pwdInput.value.trim()) || "";
    const pin = (pinInput && pinInput.value.trim()) || "";
    let url = (urlInput && urlInput.value.trim()) || "";
    if (!url) {
      const urlSel = document.getElementById("subaccount-url-select");
      if (urlSel && urlSel.value && urlSel.value !== "__custom__") {
        url = urlSel.value.trim();
      }
    }

    // 1. 检查子帐号
    if (!accountName || accountName.length < 2) {
      if (statusTag) {
        statusTag.className = "pill-badge pill-red";
        statusTag.textContent = "✕ 帐号错误";
      }
      if (isInputMode && accInput) {
        accInput.focus();
      } else {
        if (typeof showSubaccountInputMode === "function") showSubaccountInputMode(true);
        if (accInput) accInput.focus();
      }
      demoMessage("子帐号验证失败：帐号错误（未填写或少于2位）", "status-red");
      return;
    }

    // 2. 检查密码
    if (!pwd || pwd.length < 4) {
      if (statusTag) {
        statusTag.className = "pill-badge pill-red";
        statusTag.textContent = "✕ 密码错误";
      }
      if (pwdInput) pwdInput.focus();
      demoMessage("子帐号验证失败：密码错误（未填写或少于4位）", "status-red");
      return;
    }

    // 3. 检查PIN码（取消4位数字限制，支持任意长度纯数字PIN码）
    if (!pin || !/^\d+$/.test(pin)) {
      if (statusTag) {
        statusTag.className = "pill-badge pill-red";
        statusTag.textContent = "✕ PIN错误";
      }
      if (pinInput) pinInput.focus();
      demoMessage("子帐号验证失败：PIN错误（须为纯数字PIN码）", "status-red");
      return;
    }

    // 4. 检查登录网址
    if (!url) {
      if (statusTag) {
        statusTag.className = "pill-badge pill-red";
        statusTag.textContent = "✕ 登录网址未填";
      }
      if (urlInput) urlInput.focus();
      demoMessage("子帐号验证失败：登录网址未填", "status-red");
      return;
    }

    // 自动校准安全线路：若为 http://www.ctb988.com 自动升级为 https:// 避免被防火墙拦截
    if (url.startsWith("http://www.ctb988.com") || url.startsWith("http://ctb988.com")) {
      url = url.replace(/^http:\/\//i, "https://");
      if (urlInput) urlInput.value = url;
    }

    // 真实后台静默登录并抓取下线会员 (1-A + 2-B)
    const currentFields = () => JSON.stringify(["subaccount-name-input", "subaccount-pwd-input", "subaccount-pin-input", "subaccount-url-input", "subaccount-select"].map(id => document.getElementById(id)?.value || ""));
    const submittedFields = currentFields();
    const isCurrentVerification = () => credentialFormVersion === submittedVersion && submittedFields === currentFields();
    // 先秒显上次读到的下线会员（缓存），再后台刷新；避免每次都要等登录+读取。
    const cachedKey = typeof findSubaccountKey === "function" ? findSubaccountKey(accountName, url, key) : null;
    const cachedMembers = cachedKey && subaccountData[cachedKey] && Array.isArray(subaccountData[cachedKey].members)
      ? subaccountData[cachedKey].members : null;
    if (cachedMembers && cachedMembers.length) {
      // Show the previous rows without replacing the form being verified.
      try { renderSubaccountMemberRows(cachedKey, cachedMembers); } catch (_) {}
      if (statusTag) {
        statusTag.className = "pill-badge pill-gray";
        statusTag.textContent = "⏳ 已显示上次列表，正在刷新…";
      }
    }
    if (typeof window !== "undefined" && window.ctb988 && typeof window.ctb988.fetchSubaccountMembers === "function") {
      if (statusTag) {
        statusTag.className = "pill-badge pill-gray";
        statusTag.textContent = "⏳ 正在登录抓取...";
      }
      setSubVerifyBtnState(true);

      requestLoginVerification(() => window.ctb988.fetchSubaccountMembers({
        verifyCredentials: true,
        username: accountName,
        password: pwd,
        pin: pin,
        url: url,
        key: key,
      })).then((res) => {
        if (!isCurrentVerification()) {
          setSubVerifyBtnState(false);
          return;
        }
        setSubVerifyBtnState(false);
        if (res && res.ok && res.credentialsVerified === true) {
          let members = Array.isArray(res.members) ? res.members : [];
          members = members.map((m) => {
            let s = String(m.status || "").trim();
            if (!s || s.includes("\uFFFD") || s.includes("?")) {
              s = m.statusClass === "pill-green" ? "开启" : "正常";
            }
            let n = String(m.name || "").trim();
            if (!n || n.includes("\uFFFD")) {
              n = m.code || n;
            }
            return { ...m, status: s, name: n };
          });
          // Reuse only the same account at the same login site.
          const matchedExistingKey = findSubaccountKey(accountName, url, key);
          if (matchedExistingKey) {
            if (key && key !== matchedExistingKey && key.startsWith("sub_") && subaccountData[key]
              && sourceAccountIdentity(subaccountData[key]) === sourceAccountIdentity({name:accountName,url})) {
              delete subaccountData[key];
            }
            key = matchedExistingKey;
          } else if (key === "__new__" || !key || !subaccountData[key]
            || sourceAccountIdentity(subaccountData[key]) !== sourceAccountIdentity({name:accountName,url})) {
            key = "sub_" + Date.now();
            while (subaccountData[key]) key += "_new";
          }

          if (!subaccountData[key]) {
            subaccountData[key] = {};
          }
          subaccountData[key].name = accountName;
          subaccountData[key].pwd = pwd;
          subaccountData[key].pin = pin;
          subaccountData[key].url = url;
          subaccountData[key].isOnline = true;
          subaccountData[key].isPaused = false;
          subaccountData[key].hasLoggedIn = true;
          subaccountData[key].members = members;
          applyVerifiedSourceCredentials(accountName, url, pwd, pin);
          if (typeof deduplicateSubaccountData === "function") deduplicateSubaccountData();

          // 成功登录后保存至本地存储与 SQLite 调试数据库
          if (typeof saveSubaccountDataToStorage === "function") saveSubaccountDataToStorage();
          if (typeof syncCredentialToDebugDb === "function") {
            syncCredentialToDebugDb({
              category: "subaccount",
              username: accountName,
              password: pwd,
              pin: pin,
              url: url,
            });
          }
          if (typeof updateSubaccountSelectOptions === "function") updateSubaccountSelectOptions();
          if (key && sel) sel.value = key;
          if (typeof showSubaccountInputMode === "function") showSubaccountInputMode(false);
          if (typeof cleanAndSyncTargetMembers === "function") cleanAndSyncTargetMembers();

          if (statusTag) {
            statusTag.className = "pill-badge pill-green";
            statusTag.textContent = members.length > 0 ? "● 登录成功 · 在线保活中" : "● 登录成功 (0位会员)";
          }
          renderSubaccountMembers(key);
          const target = document.getElementById("settings-status");
          if (target) {
            target.textContent = `子帐号 [${accountName}] 登录成功，已加载 ${members.length} 位下线会员。`;
          }
          demoMessage(`【✔ 子帐号 [${accountName}] 登录成功】`, "status-green");
        } else {
          // 只要验证失败，绝不保存新账号！清空下线会员列表
          const keepCachedOnFailure = Boolean(cachedMembers && cachedMembers.length);
          if (!keepCachedOnFailure && subaccountData[key] && sourceAccountIdentity(subaccountData[key]) === sourceAccountIdentity({name:accountName,url})) {
            subaccountData[key].isOnline = false;
            subaccountData[key].members = [];
            // 若为临时未登录账号，清理掉防止污染下拉菜单
            if (key.startsWith("sub_") && !subaccountData[key].isOnline && (isInputMode || key === "__new__")) {
              delete subaccountData[key];
              if (typeof updateSubaccountSelectOptions === "function") updateSubaccountSelectOptions();
            }
          }
          if (typeof saveSubaccountDataToStorage === "function") saveSubaccountDataToStorage();
          const countEl = document.getElementById("member-count");
          if (countEl && !keepCachedOnFailure) countEl.textContent = "0";
          const tbody = document.getElementById("subaccount-members-tbody");
          let failReason = loginFailureMessage((res?.ok ? "credentials_not_verified" : (res && (res.error || res.reason))) || "");
          if (failReason.includes("防火墙拦截盾")) {
            const urlInp = document.getElementById("subaccount-url-input");
            if (urlInp) urlInp.value = "https://www.ctb288.net";
            failReason = "检测到防火墙盾，已为您切换为默认主线路 https://www.ctb288.net，请重新点击验证";
          }
          if (!keepCachedOnFailure && tbody) {
            tbody.innerHTML = "";
          }
          if (statusTag) {
            statusTag.className = "pill-badge pill-red";
            statusTag.textContent = keepCachedOnFailure ? "⚠ 刷新失败（显示上次列表）" : "✕ 登录失败";
          }
          const target = document.getElementById("settings-status");
          if (target) {
            target.textContent = `子帐号 [${accountName}] ✕ 登录验证失败：${failReason}，${keepCachedOnFailure ? "显示上次名单" : "未取得新名单"}。`;
          }
          demoMessage(`子帐号 [${accountName}] ✕ 登录验证失败：${failReason}，未保存此账号`, "status-red");
        }
      }).catch((err) => {
        if (!isCurrentVerification()) {
          setSubVerifyBtnState(false);
          return;
        }
        setSubVerifyBtnState(false);
        if (subaccountData[key] && sourceAccountIdentity(subaccountData[key]) === sourceAccountIdentity({name:accountName,url})) {
          subaccountData[key].isOnline = false;
          subaccountData[key].members = [];
          if (key.startsWith("sub_") && (isInputMode || key === "__new__")) {
            delete subaccountData[key];
            if (typeof updateSubaccountSelectOptions === "function") updateSubaccountSelectOptions();
          }
        }
        if (typeof saveSubaccountDataToStorage === "function") saveSubaccountDataToStorage();
        const countEl = document.getElementById("member-count");
        if (countEl) countEl.textContent = "0";
        const tbody = document.getElementById("subaccount-members-tbody");
        if (tbody) {
          tbody.innerHTML = "";
        }
        if (statusTag) {
          statusTag.className = "pill-badge pill-red";
          statusTag.textContent = "✕ 登录异常";
        }
        demoMessage(`子帐号 [${accountName}] 验证异常：${loginFailureMessage("login_connection_failed")}，未保存此账号`, "status-red");
      });
      return;
    }

    if (statusTag) {
      statusTag.className = "pill-badge pill-red";
      statusTag.textContent = "✕ 无法验证";
    }
    demoMessage("验证服务不可用，未核对帐号密码。", "status-red");
  });

  // 输入框改动时重置为待验证状态与离线纯空白
  ["subaccount-name-input", "subaccount-pwd-input", "subaccount-pin-input", "subaccount-url-input"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener("input", () => {
        credentialFormVersion++;
        recordCredentialInput("subaccount");
        const sel = document.getElementById("subaccount-select");
        const k = sel ? sel.value : "subA";
        if (typeof subaccountData !== "undefined" && subaccountData && subaccountData[k]
          && sourceAccountIdentity(subaccountData[k]) === sourceAccountIdentity({
            name:document.getElementById('subaccount-name-input')?.value,
            url:document.getElementById('subaccount-url-input')?.value})) {
          subaccountData[k].isOnline = false;
        }
        const statusTag = document.getElementById("subaccount-status-tag");
        if (statusTag && statusTag.textContent !== "○ 待验证") {
          statusTag.className = "pill-badge pill-gray";
          statusTag.textContent = "○ 待验证";
        }
        const countEl = document.getElementById("member-count");
        if (countEl) countEl.textContent = "0";
        const tbody = document.getElementById("subaccount-members-tbody");
        if (tbody) tbody.innerHTML = "";
      });
    }
  });
}

const btnAddSubaccount = document.getElementById("btn-add-subaccount");
if (btnAddSubaccount) {
  btnAddSubaccount.addEventListener("click", () => {
    const sel = document.getElementById("subaccount-select");
    const newKey = "sub_" + Date.now();
    const defaultName = "新子帐号";
    if (typeof subaccountData !== "undefined" && subaccountData) {
      subaccountData[newKey] = {
        name: defaultName,
        pwd: "",
        pin: "",
        url: "https://www.ctb288.net",
        isOnline: false,
        members: []
      };
    }
    if (sel && document.createElement) {
      const opt = document.createElement("option");
      opt.value = newKey;
      opt.textContent = defaultName;
      if ("appendChild" in sel) {
        sel.appendChild(opt);
      }
      sel.value = newKey;
    }
    if (typeof showSubaccountInputMode === "function") {
      showSubaccountInputMode(true);
    }
    const accInput = document.getElementById("subaccount-name-input");
    const pwdInput = document.getElementById("subaccount-pwd-input");
    const pinInput = document.getElementById("subaccount-pin-input");
    const urlInput = document.getElementById("subaccount-url-input");
    const statusTag = document.getElementById("subaccount-status-tag");
    const countEl = document.getElementById("member-count");
    const tbody = document.getElementById("subaccount-members-tbody");

    if (accInput) {
      accInput.value = "";
      accInput.placeholder = "请输入新子帐号";
      setTimeout(() => accInput.focus(), 50);
    }
    if (pwdInput) pwdInput.value = "";
    if (pinInput) pinInput.value = "";
    if (urlInput) {
      urlInput.value = "https://www.ctb288.net";
      urlInput.hidden = true;
      if (urlInput.classList) urlInput.classList.add("is-hidden");
      urlInput.dispatchEvent(new Event("change"));
    }
    const urlSelect = document.getElementById("subaccount-url-select");
    if (urlSelect) {
      urlSelect.value = "https://www.ctb288.net";
      urlSelect.hidden = false;
      if (urlSelect.classList) urlSelect.classList.remove("is-hidden");
    }
    if (statusTag) {
      statusTag.className = "pill-badge pill-secondary";
      statusTag.textContent = "○ 离线未登录";
    }
    if (countEl) countEl.textContent = "0";
    if (tbody) {
      tbody.innerHTML = "";
    }
    demoMessage("已新建子账号卡片，请填写账号、密码、PIN码后点击【验证登录并加载会员】");
  });
}

const btnCancelSubaccount = document.getElementById("btn-cancel-subaccount");
if (btnCancelSubaccount) {
  btnCancelSubaccount.addEventListener("click", () => {
    // 1. 如果此前处于输入模式，退出输入模式切回下拉框
    if (typeof showSubaccountInputMode === "function") {
      showSubaccountInputMode(false);
    }
    // 2. 清理临时新建未保存的子账号条目
    const sel = document.getElementById("subaccount-select");
    if (sel) {
      for (let i = sel.options.length - 1; i >= 0; i--) {
        const opt = sel.options[i];
        if (opt && opt.value && opt.value.startsWith("sub_")) {
          const acc = (typeof subaccountData !== "undefined" && subaccountData) ? subaccountData[opt.value] : null;
          if (!acc || (!acc.hasLoggedIn && !acc.isOnline && (!acc.members || acc.members.length === 0))) {
            if (acc) delete subaccountData[opt.value];
            if ("remove" in opt) opt.remove();
            else if (sel.removeChild) sel.removeChild(opt);
          }
        }
      }
      sel.value = "";
      if (typeof deduplicateSubaccountData === "function") deduplicateSubaccountData();
      if (typeof saveSubaccountDataToStorage === "function") saveSubaccountDataToStorage();
      if (typeof updateSubaccountSelectOptions === "function") updateSubaccountSelectOptions("");
    }
    // 3. 彻底重置凭证与下线会员列表为纯白
    if (typeof renderSubaccountMembers === "function") {
      renderSubaccountMembers("");
    }
    // 4. 重置网址为官方线路
    const urlInput = document.getElementById("subaccount-url-input");
    const urlSelect = document.getElementById("subaccount-url-select");
    if (urlSelect) {
      urlSelect.value = "https://www.ctb288.net";
      urlSelect.hidden = false;
      if (urlSelect.classList) urlSelect.classList.remove("is-hidden");
    }
    if (urlInput) {
      urlInput.value = "https://www.ctb288.net";
      urlInput.hidden = true;
      if (urlInput.classList) urlInput.classList.add("is-hidden");
    }
    const statusTag = document.getElementById("subaccount-status-tag");
    if (statusTag) {
      statusTag.className = "pill-badge pill-secondary";
      statusTag.textContent = "○ 离线未登录";
    }
    demoMessage("已取消并清空子帐号设置");
  });
}

const btnValidateFollow = document.getElementById("btn-validate-follow-login");
if (btnValidateFollow) {
  let credentialFormVersion = 0;
  const setFollowVerifyBtnState = (verifying) => {
    if (verifying) {
      btnValidateFollow.dataset.verifying = "1";
      btnValidateFollow.disabled = false;
      btnValidateFollow.textContent = "✕ 取消验证";
      btnValidateFollow.style.background = "#ef4444";
      btnValidateFollow.style.color = "#ffffff";
      btnValidateFollow.style.borderColor = "#ef4444";
    } else {
      delete btnValidateFollow.dataset.verifying;
      btnValidateFollow.disabled = false;
      btnValidateFollow.textContent = "验证并登录";
      btnValidateFollow.style.background = "";
      btnValidateFollow.style.color = "";
      btnValidateFollow.style.borderColor = "";
    }
  };
  btnValidateFollow.addEventListener("click", () => {
    if (btnValidateFollow.dataset.verifying === "1") {
      credentialFormVersion++;
      setFollowVerifyBtnState(false);
      const statusTag = document.getElementById("follow-login-status-tag");
      if (statusTag) {
        statusTag.className = "pill-badge pill-gray";
        statusTag.textContent = "○ 已取消验证";
      }
      if (typeof window !== "undefined" && window.ctb988 && typeof window.ctb988.cancelLoginVerification === "function") {
        window.ctb988.cancelLoginVerification({ role: "member" }).catch(() => {});
      }
      demoMessage("已取消跟单账号验证", "status-demo");
      return;
    }
    const submittedVersion = credentialFormVersion;
    const submittedFields = JSON.stringify(["follow-account-input", "follow-pwd-input", "follow-pin-input", "follow-url-input", "plan-name"].map(id => document.getElementById(id)?.value || ""));
    const isCurrentVerification = () => credentialFormVersion === submittedVersion && submittedFields === JSON.stringify(["follow-account-input", "follow-pwd-input", "follow-pin-input", "follow-url-input", "plan-name"].map(id => document.getElementById(id)?.value || ""));
    const accInput = document.getElementById("follow-account-input");
    const pwdInput = document.getElementById("follow-pwd-input");
    const pinInput = document.getElementById("follow-pin-input");
    const urlInput = document.getElementById("follow-url-input");
    const statusTag = document.getElementById("follow-login-status-tag");
    const accountName = (accInput && accInput.value.trim()) || "";
    const pwd = (pwdInput && pwdInput.value.trim()) || "";
    const pin = (pinInput && pinInput.value.trim()) || "";
    const url = (urlInput && urlInput.value.trim()) || "";

    // 1. 检查跟单帐号
    if (!accountName || accountName.length < 2) {
      if (statusTag) {
        statusTag.className = "pill-badge pill-red";
        statusTag.textContent = "✕ 帐号错误";
      }
      if (accInput) accInput.focus();
      demoMessage("跟单验证失败：帐号错误（请输入有效跟单账号）", "status-red");
      return;
    }

    // 2. 检查密码
    if (!pwd || pwd.length < 4) {
      if (statusTag) {
        statusTag.className = "pill-badge pill-red";
        statusTag.textContent = "✕ 密码错误";
      }
      if (pwdInput) pwdInput.focus();
      demoMessage("跟单验证失败：密码错误（密码不得少于4位）", "status-red");
      return;
    }

    // 3. 检查 PIN（取消限4位数字限制，只要非空即可）
    if (!pin) {
      if (statusTag) {
        statusTag.className = "pill-badge pill-red";
        statusTag.textContent = "✕ PIN错误";
      }
      if (pinInput) pinInput.focus();
      demoMessage("跟单验证失败：PIN错误（未填写PIN码）", "status-red");
      return;
    }

    // 4. 检查登录网址
    if (!url) {
      if (statusTag) {
        statusTag.className = "pill-badge pill-red";
        statusTag.textContent = "✕ 登录网址未填";
      }
      if (urlInput) urlInput.focus();
      demoMessage("跟单验证失败：登录网址未填（请输入登录网址）", "status-red");
      return;
    }

    // 手动验证必须核对本次填写的资料，不能以旧会话代替。
    if (statusTag) {
      statusTag.className = "pill-badge pill-gray";
      statusTag.textContent = "⏳ 正在后台登录...";
    }
    setFollowVerifyBtnState(true);

    const planNameInput = document.getElementById("plan-name");
    const planName = (planNameInput && planNameInput.value.trim()) || "方案";

    if (typeof window !== "undefined" && window.ctb988 && typeof window.ctb988.verifyFollowLogin === "function") {
      requestLoginVerification(() => window.ctb988.verifyFollowLogin({
        verifyCredentials: true,
        username: accountName,
        password: pwd,
        pin: pin,
        url: url,
        planName: planName,
      })).then((res) => {
        if (!isCurrentVerification()) {
          setFollowVerifyBtnState(false);
          return;
        }
        setFollowVerifyBtnState(false);
        if (res && res.ok && res.credentialsVerified === true) {
          applyVerifiedFollowCredentials(accountName, url, pwd, pin);
          if (statusTag) {
            statusTag.className = "pill-badge pill-green";
            statusTag.textContent = res.reused ? "● 登录成功 · 会话复用" : "● 登录成功 · 在线保活中";
          }
          if (typeof syncCredentialToDebugDb === "function") {
            syncCredentialToDebugDb({
              category: "follow",
              username: accountName,
              password: pwd,
              pin: pin,
              url: url,
            });
          }
          upsertFollowAccountToPool(accountName, pwd, pin, url);
          if (statusTag) {
            statusTag.className = "pill-badge pill-green";
            statusTag.textContent = "● 已登录并保存";
          }
          demoMessage(`【✔ 跟单帐号 [${accountName}] 登录成功，已保存帐号与密码、PIN】`, "status-green");
          const sourceKey = pnlAccountKey({ followUrl: url, followAccount: accountName });
          if (sourceKey) {
            loggedInFollowAccounts.add(sourceKey);
            if (typeof rememberVerifiedFollowAccount === "function") rememberVerifiedFollowAccount(sourceKey);
          }
          const reconnectKey = JSON.stringify([normalizeSiteOrigin(url), accountName]);
          if (typeof followWatchdogBlocked !== "undefined" && followWatchdogBlocked) followWatchdogBlocked.delete(reconnectKey);
          if (typeof followReconnectFailStreak !== "undefined" && followReconnectFailStreak) followReconnectFailStreak.delete(reconnectKey);
          const access = planPnlAccess(planName, pnlAccountKey(planConfigs[planName]));
          if (access?.sourceKey === sourceKey && typeof window.ctb988?.fetchFollowPnl === "function") {
            const version = beginPnlRead(sourceKey);
            Promise.resolve().then(() => window.ctb988.fetchFollowPnl({ planName, url, username: accountName }))
              .catch(() => ({ ok: false, error: "fetch_failed" })).then((pnlRes) => {
              if (pnlReadVersions.get(sourceKey) !== version) return;
              if (planPnlAccess(planName, pnlAccountKey(planConfigs[planName])) !== access) return;
              applyPlanPnlResult(planName, pnlRes, sourceKey);
            }).catch(() => {});
          }
        } else {
          const failReason = loginFailureMessage((res?.ok ? "credentials_not_verified" : (res && (res.error || res.reason))) || "");
          if (statusTag) {
            statusTag.className = "pill-badge pill-red";
            statusTag.textContent = "✕ 登录失败";
          }
          demoMessage(`跟单账号 [${accountName}] ✕ 登录验证失败：${failReason}`, "status-red");
        }
      }).catch((err) => {
        if (!isCurrentVerification()) {
          setFollowVerifyBtnState(false);
          return;
        }
        setFollowVerifyBtnState(false);
        if (statusTag) {
          statusTag.className = "pill-badge pill-red";
          statusTag.textContent = "✕ 登录异常";
        }
        demoMessage(`跟单账号 [${accountName}] ✕ 登录异常：${loginFailureMessage("login_connection_failed")}`, "status-red");
      });
    } else {
      // 离线降级或单元测试环境
      setFollowVerifyBtnState(false);
      if (statusTag) {
        statusTag.className = "pill-badge pill-red";
        statusTag.textContent = "✕ 无法验证";
      }
      demoMessage("验证服务不可用，未核对帐号密码。", "status-red");
    }
  });

  // 输入框改动时重置为待验证状态
  ["follow-account-input", "follow-pwd-input", "follow-pin-input", "follow-url-input"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener("input", () => {
        credentialFormVersion++;
        recordCredentialInput("follow");
        const statusTag = document.getElementById("follow-login-status-tag");
        if (statusTag && statusTag.textContent !== "○ 待验证") {
          statusTag.className = "pill-badge pill-gray";
          statusTag.textContent = "○ 待验证";
        }
      });
    }
  });

  const followPinInpEl = document.getElementById("follow-pin-input");
  if (followPinInpEl) {
    followPinInpEl.addEventListener("input", () => {
      followPinInpEl.value = followPinInpEl.value.replace(/[^0-9]/g, "").slice(0, 6);
    });
  }

  const subPinInpEl = document.getElementById("subaccount-pin-input");
  if (subPinInpEl) {
    subPinInpEl.addEventListener("input", () => {
      subPinInpEl.value = subPinInpEl.value.replace(/[^0-9]/g, "").slice(0, 6);
    });
  }
}

document.querySelectorAll("[data-settings-tab]").forEach((tab) => {
  tab.addEventListener("click", () => {
    const selected = tab.dataset.settingsTab;
    document.querySelectorAll("[data-settings-tab]").forEach((item) => item.classList.toggle("active", item === tab));
    document.querySelectorAll("[data-settings-panel]").forEach((panel) => { panel.hidden = panel.dataset.settingsPanel !== selected; });
  });
});

function bindUrlValidityChecker(inputId) {
  const input = document.getElementById(inputId);
  if (!input) return;

  const linkedSelect = (inputId === "subaccount-url-input") ? document.getElementById("subaccount-url-select") : null;
  let debounceTimer = null;

  const applyClasses = (state) => {
    const targets = [input, linkedSelect].filter(Boolean);
    targets.forEach((el) => {
      if (state === "valid") {
        el.classList.remove("url-invalid");
        el.classList.add("url-valid");
      } else if (state === "invalid") {
        el.classList.remove("url-valid");
        el.classList.add("url-invalid");
      } else {
        el.classList.remove("url-valid", "url-invalid");
      }
    });
  };

  async function checkAndUpdate() {
    let rawVal = input.value ? input.value.trim() : "";
    if (linkedSelect && !linkedSelect.hidden && linkedSelect.value && linkedSelect.value !== "__custom__") {
      rawVal = linkedSelect.value.trim();
    }
    if (!rawVal) {
      applyClasses("none");
      return;
    }

    let isValidFormat = false;
    try {
      const u = new URL(rawVal);
      isValidFormat = (u.protocol === "http:" || u.protocol === "https:") && Boolean(u.hostname && u.hostname.length >= 3);
    } catch (_) {
      isValidFormat = false;
    }

    if (!isValidFormat) {
      applyClasses("invalid");
      return;
    }

    if (window.ctb988 && typeof window.ctb988.checkUrlValidity === "function") {
      try {
        const res = await window.ctb988.checkUrlValidity(rawVal);
        const currentVal = (linkedSelect && !linkedSelect.hidden && linkedSelect.value && linkedSelect.value !== "__custom__")
          ? linkedSelect.value.trim()
          : (input.value ? input.value.trim() : "");
        if (currentVal !== rawVal) return;
        if (res && res.ok) {
          applyClasses("valid");
        } else {
          applyClasses("invalid");
        }
      } catch (_) {
        const currentVal = (linkedSelect && !linkedSelect.hidden && linkedSelect.value && linkedSelect.value !== "__custom__")
          ? linkedSelect.value.trim()
          : (input.value ? input.value.trim() : "");
        if (currentVal !== rawVal) return;
        applyClasses("invalid");
      }
    } else {
      applyClasses("valid");
    }
  }

  input.addEventListener("input", () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(checkAndUpdate, 350);
  });

  input.addEventListener("change", () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    checkAndUpdate();
  });

  if (linkedSelect) {
    linkedSelect.addEventListener("change", () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      checkAndUpdate();
    });
  }

  if ((input.value && input.value.trim()) || (linkedSelect && linkedSelect.value && linkedSelect.value !== "__custom__")) {
    checkAndUpdate();
  }
}

bindUrlValidityChecker("subaccount-url-input");
bindUrlValidityChecker("follow-url-input");


const demoContextMenu = document.createElement("div");
demoContextMenu.id = "demo-context-menu";
demoContextMenu.hidden = true;
demoContextMenu.innerHTML = `<button type="button" data-action="member" data-demo-menu="member" class="context-menu-item">🌐 跟单帐号主界面</button><button type="button" data-action="subhistory" data-demo-menu="subhistory" class="context-menu-item">📋 目标会员交易记录</button>`;
document.body.append(demoContextMenu);

let currentContextMenuRow = null;

const planTableEl = document.getElementById("demo-plan-table");
if (planTableEl) {
  planTableEl.addEventListener("contextmenu", (event) => {
    const row = event.target.closest("tbody tr");
    if (!row) return;
    event.preventDefault();
    currentContextMenuRow = row;
    demoContextMenu.hidden = false;

    // 防止右键菜单超出屏幕边界
    const menuWidth = 175;
    const menuHeight = 84;
    let x = event.clientX;
    let y = event.clientY;
    if (typeof window !== "undefined") {
      if (window.innerWidth && x + menuWidth > window.innerWidth) {
        x = Math.max(4, window.innerWidth - menuWidth - 8);
      }
      if (window.innerHeight && y + menuHeight > window.innerHeight) {
        y = Math.max(4, window.innerHeight - menuHeight - 8);
      }
    }
    demoContextMenu.style.left = `${Math.max(4, x)}px`;
    demoContextMenu.style.top = `${Math.max(4, y)}px`;
  });
}

document.addEventListener("click", () => {
  if (typeof demoContextMenu !== "undefined" && demoContextMenu) demoContextMenu.hidden = true;
  if (typeof subaccountContextMenu !== "undefined" && subaccountContextMenu) subaccountContextMenu.hidden = true;
  currentContextMenuRow = null;
});

function deleteSubaccount(subKey) {
  if (!subKey || typeof subaccountData === "undefined" || !subaccountData[subKey]) {
    return { ok: false, reason: "子帐号不存在" };
  }
  const subName = subaccountData[subKey].name;

  // 1. 安全防呆：检查右侧方案表中是否有方案正在使用此子账号
  const usingPlans = [];
  if (typeof planConfigs !== 'undefined') for (const [name,cfg] of Object.entries(planConfigs)) {
    if (!cfg || cfg.sharedMemberId) continue;
    const sameLogin = cfg.subAccount === subName && (cfg.subUrl
      ? loginSite(cfg.subUrl) === loginSite(subaccountData[subKey].url)
      : !cfg.subKey || !subaccountData[cfg.subKey]);
    if (cfg.subKey === subKey || sameLogin) usingPlans.push(name);
  }
  const mgmtRows = document.querySelectorAll ? document.querySelectorAll("#settings-plans-mgmt-tbody tr") : [];
  mgmtRows.forEach((row) => {
    const planName = row.dataset.planName || (row.querySelector && row.querySelector("td strong")?.textContent.trim());
    const rowSub = row.dataset.sub;
    const subCellText = (row.querySelector && row.querySelector("td:nth-child(2)")?.textContent) || "";
    if (rowSub === subKey || (subaccountData[rowSub]?.name === subName
      && loginSite(subaccountData[rowSub].url) === loginSite(subaccountData[subKey].url))
      || (!rowSub && subName && subCellText.includes(subName))) {
      if (planName && !usingPlans.includes(planName)) {
        usingPlans.push(planName);
      }
    }
  });

  if (usingPlans.length > 0) {
    return {
      ok: false,
      reason: `无法删除：子帐号 [${subName}] 仍有方案（${usingPlans.join(", ")}）正在使用中，请先修改或删除对应方案后再尝试删除。`,
      usingPlans
    };
  }

  // 2. 执行彻底删除
  delete subaccountData[subKey];
  if (typeof deduplicateSubaccountData === "function") deduplicateSubaccountData();
  if (typeof saveSubaccountDataToStorage === "function") saveSubaccountDataToStorage();

  if (typeof showSubaccountInputMode === "function") {
    showSubaccountInputMode(false);
  }
  if (typeof updateSubaccountSelectOptions === "function") {
    updateSubaccountSelectOptions("");
  }
  if (typeof renderSubaccountMembers === "function") {
    renderSubaccountMembers("");
  }

  const sel = document.getElementById("subaccount-select");
  if (sel) sel.value = "";
  const nameInp = document.getElementById("subaccount-name-input");
  if (nameInp) nameInp.value = "";
  const pwdInp = document.getElementById("subaccount-pwd-input");
  if (pwdInp) pwdInp.value = "";
  const pinInp = document.getElementById("subaccount-pin-input");
  if (pinInp) pinInp.value = "";
  const countEl = document.getElementById("member-count");
  if (countEl) countEl.textContent = "0";
  const tbody = document.getElementById("subaccount-members-tbody");
  if (tbody) tbody.innerHTML = "";
  const statusTag = document.getElementById("subaccount-status-tag");
  if (statusTag) {
    statusTag.className = "pill-badge pill-secondary";
    statusTag.textContent = "○ 离线未登录";
  }

  demoMessage(`已彻底删除子帐号 [${subName}]`);
  return { ok: true, subName };
}

const subaccountContextMenu = document.createElement("div");
subaccountContextMenu.id = "subaccount-context-menu";
subaccountContextMenu.hidden = true;
document.body.append(subaccountContextMenu);

function showSubaccountContextMenuAt(targetKey, targetName, clientX, clientY) {
  if (typeof demoContextMenu !== "undefined" && demoContextMenu) demoContextMenu.hidden = true;

  if (!targetKey || !targetName || targetKey === "__blank__" || targetName === "新子帐号" || targetName === "选择子帐号" || targetName === "-- 请选择子帐号 --") {
    subaccountContextMenu.innerHTML = `<button type="button" class="context-menu-item" disabled style="opacity:0.5; cursor:not-allowed;">⚠️ 请先选择要删除的子帐号</button>`;
  } else {
    subaccountContextMenu.innerHTML = `<button type="button" class="context-menu-item danger" data-action="delete-subaccount" data-sub-key="${escapeHtml(targetKey)}" data-sub-name="${escapeHtml(targetName)}">🗑️ 删除子帐号 [${escapeHtml(targetName)}]</button>`;
  }

  subaccountContextMenu.hidden = false;

  const menuWidth = 190;
  const menuHeight = 44;
  let x = clientX;
  let y = clientY;
  if (typeof window !== "undefined") {
    if (window.innerWidth && x + menuWidth > window.innerWidth) {
      x = Math.max(4, window.innerWidth - menuWidth - 8);
    }
    if (window.innerHeight && y + menuHeight > window.innerHeight) {
      y = Math.max(4, window.innerHeight - menuHeight - 8);
    }
  }
  subaccountContextMenu.style.left = `${Math.max(4, x)}px`;
  subaccountContextMenu.style.top = `${Math.max(4, y)}px`;
}

function showAppDialog({ message, isConfirm = false } = {}) {
  if (typeof document === "undefined" || !document.body) return Promise.resolve(true);
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.style.cssText = "position:fixed;inset:0;z-index:99999;background:rgba(15,23,42,.45);display:flex;align-items:center;justify-content:center;";
    const box = document.createElement("div");
    box.style.cssText = "width:360px;max-width:90vw;background:#fff;color:#1e293b;border-radius:10px;padding:18px 20px;box-shadow:0 12px 32px rgba(0,0,0,.25);font-size:14px;line-height:1.6;";
    const msgEl = document.createElement("div");
    msgEl.style.cssText = "white-space:pre-wrap;margin-bottom:16px;";
    msgEl.textContent = String(message || "");
    const btns = document.createElement("div");
    btns.style.cssText = "display:flex;justify-content:flex-end;gap:10px;";
    const close = (val) => {
      document.removeEventListener("keydown", onKey, true);
      overlay.remove();
      resolve(val);
    };
    const onKey = (ev) => {
      if (ev.key === "Escape") { ev.preventDefault(); close(false); }
      else if (ev.key === "Enter") { ev.preventDefault(); close(true); }
    };
    if (isConfirm) {
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.textContent = "取消";
      cancelBtn.style.cssText = "padding:6px 14px;border-radius:6px;border:1px solid #cbd5e1;background:#f8fafc;color:#334155;cursor:pointer;font-size:13px;";
      cancelBtn.onclick = () => close(false);
      btns.appendChild(cancelBtn);
    }
    const okBtn = document.createElement("button");
    okBtn.type = "button";
    okBtn.textContent = "确定";
    okBtn.style.cssText = "padding:6px 16px;border-radius:6px;border:none;background:#2563eb;color:#fff;cursor:pointer;font-size:13px;font-weight:600;";
    okBtn.onclick = () => close(true);
    btns.appendChild(okBtn);
    box.appendChild(msgEl);
    box.appendChild(btns);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    document.addEventListener("keydown", onKey, true);
    okBtn.focus();
  });
}

async function triggerSubaccountDeleteFlow(subKey, subName) {
  if (!subKey || !subName || subKey === "__blank__" || subName === "新子帐号" || subName === "选择子帐号" || subName === "-- 请选择子帐号 --") return;

  // 1. 安全防呆：先检查是否有方案正在使用
  const usingPlans = [];
  const mgmtRows = document.querySelectorAll ? document.querySelectorAll("#settings-plans-mgmt-tbody tr") : [];
  mgmtRows.forEach((row) => {
    const planName = row.dataset.planName || (row.querySelector && row.querySelector("td strong")?.textContent.trim());
    const rowSub = row.dataset.sub;
    const subCellText = (row.querySelector && row.querySelector("td:nth-child(2)")?.textContent) || "";
    if (rowSub === subKey || (!rowSub && subName && subCellText.includes(subName))) {
      if (planName && !usingPlans.includes(planName)) {
        usingPlans.push(planName);
      }
    }
  });

  if (usingPlans.length > 0) {
    await showAppDialog({ message: `无法删除：子帐号 [${subName}] 仍有方案（${usingPlans.join(", ")}）正在使用中，请先修改或删除对应方案后再尝试删除。` });
    return;
  }

  // 2. 确认删除弹窗（使用内置 HTML 弹窗，避免 Windows Electron 原生 confirm 导致输入框失焦）
  const confirmed = await showAppDialog({ message: `确定要彻底删除子帐号 [${subName}] 吗？\n删除后将从下拉列表与本地存储彻底清除。`, isConfirm: true });
  if (!confirmed) return;

  // 3. 执行删除
  const result = deleteSubaccount(subKey);
  if (result && !result.ok) await showAppDialog({ message: result.reason });
}

function bindSubaccountContextMenu() {
  const subSelect = document.getElementById("subaccount-select");
  const subNameInp = document.getElementById("subaccount-name-input");
  const customTrigger = document.getElementById("subaccount-custom-trigger");
  const targets = [subSelect, subNameInp, customTrigger].filter(Boolean);

  const handleContextMenu = (event) => {
    event.preventDefault();
    event.stopPropagation();

    const sel = document.getElementById("subaccount-select");
    const nameInp = document.getElementById("subaccount-name-input");
    const isInputMode = nameInp && !nameInp.hidden && (!nameInp.classList || !nameInp.classList.contains("is-hidden"));

    let targetKey = sel ? sel.value : "";
    let targetName = "";

    if (!isInputMode && targetKey && typeof subaccountData !== "undefined" && subaccountData[targetKey]) {
      targetName = subaccountData[targetKey].name || "";
    } else if (isInputMode && nameInp && nameInp.value.trim()) {
      targetKey = "";
      const val = nameInp.value.trim();
      const matchedKey = findSubaccountKey(val, document.getElementById('subaccount-url-input')?.value);
      if (matchedKey) {
        targetKey = matchedKey;
        targetName = val;
      } else {
        targetName = val;
      }
    }

    showSubaccountContextMenuAt(targetKey, targetName, event.clientX, event.clientY);
  };

  targets.forEach((el) => {
    el.addEventListener("contextmenu", handleContextMenu);
  });
}
bindSubaccountContextMenu();

function initSubaccountCustomDropdown() {
  if (typeof document === "undefined" || !document.getElementById) return;
  const trigger = document.getElementById("subaccount-custom-trigger");
  const customBox = document.getElementById("subaccount-custom-dropdown");
  const customList = document.getElementById("subaccount-custom-list");
  const sel = document.getElementById("subaccount-select");

  if (!trigger || !customBox || !customList) return;
  if (!trigger.addEventListener || !customList.addEventListener) return;

  // 点击触发器展开/收起下拉菜单
  trigger.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (customList.hidden) {
      if (typeof updateSubaccountCustomSelect === "function") updateSubaccountCustomSelect();
      customList.hidden = false;
      if (customBox.classList) customBox.classList.add("is-open");
    } else {
      customList.hidden = true;
      if (customBox.classList) customBox.classList.remove("is-open");
    }
  });

  // 下拉列表内点击：支持选择或点击右侧垃圾桶按键
  customList.addEventListener("click", (e) => {
    const delBtn = e.target && e.target.closest ? e.target.closest(".btn-item-delete") : null;
    if (delBtn) {
      e.preventDefault();
      e.stopPropagation();
      const subKey = delBtn.dataset.subKey;
      const subName = delBtn.dataset.subName;
      customList.hidden = true;
      if (customBox.classList) customBox.classList.remove("is-open");
      triggerSubaccountDeleteFlow(subKey, subName);
      return;
    }

    const item = e.target && e.target.closest ? e.target.closest(".custom-select-item") : null;
    if (!item) return;
    e.preventDefault();
    e.stopPropagation();

    const val = item.dataset.value || "";
    const name = item.dataset.name || "";
    if (sel) {
      sel.value = val;
      if (typeof Event !== "undefined") {
        sel.dispatchEvent(new Event("change", { bubbles: true }));
      } else if (sel.onchange) {
        sel.onchange();
      }
    }
    const label = document.getElementById("subaccount-custom-label");
    if (label) label.textContent = name || "选择子帐号";
    customList.hidden = true;
    if (customBox.classList) customBox.classList.remove("is-open");
  });

  // 在展开的子帐号选项上【右键】：直接弹出对应子帐号删除菜单（用户核心要求）
  customList.addEventListener("contextmenu", (e) => {
    const item = e.target && e.target.closest ? e.target.closest(".custom-select-item") : null;
    if (!item) return;
    e.preventDefault();
    e.stopPropagation();

    const subKey = item.dataset.value;
    const subName = item.dataset.name;
    showSubaccountContextMenuAt(subKey, subName, e.clientX, e.clientY);
  });

  // 点击页面其他区域自动收起自定义下拉菜单和右键菜单
  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("click", (e) => {
      if (customBox && !customBox.contains(e.target)) {
        customList.hidden = true;
        if (customBox.classList) customBox.classList.remove("is-open");
      }
      if (subaccountContextMenu && !subaccountContextMenu.contains(e.target)) {
        subaccountContextMenu.hidden = true;
      }
    });
  }

  if (typeof updateSubaccountCustomSelect === "function") {
    updateSubaccountCustomSelect();
  }
}
initSubaccountCustomDropdown();

subaccountContextMenu.addEventListener("click", (event) => {
  event.stopPropagation();
  const btn = event.target.closest("button");
  if (!btn || btn.disabled) return;
  subaccountContextMenu.hidden = true;

  const action = btn.dataset.action;
  const subKey = btn.dataset.subKey;
  const subName = btn.dataset.subName;

  if (action === "delete-subaccount" && subKey && subName) {
    triggerSubaccountDeleteFlow(subKey, subName);
  }
});

demoContextMenu.addEventListener("click", async (event) => {
  event.stopPropagation();
  const btn = event.target.closest("button");
  if (!btn) return;
  const action = btn.dataset.action || btn.dataset.demoMenu;
  const row = currentContextMenuRow;
  demoContextMenu.hidden = true;
  currentContextMenuRow = null;

  if (!row) return;
  const strongEl = row.querySelector("td strong");
  const plan = row.dataset.planName || (strongEl ? strongEl.textContent.trim() : "方案");

  if (action === "member") {
    await openPlanMemberWindow(plan, row);
  } else if (action === "subhistory") {
    // 菜单名保持“目标会员交易记录”，实际打开的是子账号的会员下线表界面。
    await openPlanSubhistoryWindow(plan, row, { downlineOnly: true });
  }
});

function bindIgnoreExclusion() {
  const boxes = document.querySelectorAll(".major-event-box");
  if (!boxes || !boxes.forEach) return;
  boxes.forEach((box) => {
    const ignoreW = box.querySelector ? box.querySelector("input[data-ignore='w']") : null;
    const ignoreP = box.querySelector ? box.querySelector("input[data-ignore='p']") : null;
    const zhaiW = box.querySelector ? box.querySelector("input[data-zhai='w']") : null;
    const zhaiP = box.querySelector ? box.querySelector("input[data-zhai='p']") : null;

    if (ignoreW) ignoreW.addEventListener("change", () => {
      if (ignoreW.checked && zhaiW) zhaiW.checked = false;
    });

    if (ignoreP) ignoreP.addEventListener("change", () => {
      if (ignoreP.checked && zhaiP) zhaiP.checked = false;
    });
  });
}
bindIgnoreExclusion();

function bindZhaiExclusion() {
  const boxes = document.querySelectorAll(".major-event-box");
  if (!boxes || !boxes.forEach) return;
  boxes.forEach((box) => {
    const zhaiW = box.querySelector ? box.querySelector("input[data-zhai='w']") : null;
    const zhaiP = box.querySelector ? box.querySelector("input[data-zhai='p']") : null;
    const ignoreW = box.querySelector ? box.querySelector("input[data-ignore='w']") : null;
    const ignoreP = box.querySelector ? box.querySelector("input[data-ignore='p']") : null;
    if (!zhaiW && !zhaiP) return;

    if (zhaiW) {
      zhaiW.addEventListener("change", () => {
        if (zhaiW.checked) {
          if (zhaiP) zhaiP.checked = false;
          if (ignoreW) ignoreW.checked = false;
        }
      });
    }

    if (zhaiP) {
      zhaiP.addEventListener("change", () => {
        if (zhaiP.checked) {
          if (zhaiW) zhaiW.checked = false;
          if (ignoreP) ignoreP.checked = false;
        }
      });
    }

    if (ignoreW) {
      ignoreW.addEventListener("change", () => {
        if (ignoreW.checked && zhaiW) zhaiW.checked = false;
      });
    }

    if (ignoreP) {
      ignoreP.addEventListener("change", () => {
        if (ignoreP.checked && zhaiP) zhaiP.checked = false;
      });
    }
  });
}
bindZhaiExclusion();

function bindEventScopePlaySwitches() {
  for (const [panelType, scopeIds] of [["major", ["chk-scope-hk", "chk-scope-hk-overseas"]], ["minor", ["chk-scope-minor-sg"]]]) {
    const scopes = scopeIds.map((id) => document.getElementById(id)).filter(Boolean);
    const panel = document.getElementById(`settings-${panelType}`);
    if (!scopes.length || !panel) continue;
    const isAnyScopeChecked = () => scopes.some((s) => s.checked);
    const headers = [...panel.querySelectorAll(".major-box-header input[type='checkbox']")];
    const onScopeChange = () => {
      const anyOn = isAnyScopeChecked();
      for (const header of headers) {
        if (anyOn) {
          if (header.dataset.enabledWhenScopeOn !== undefined) {
            header.checked = header.dataset.enabledWhenScopeOn === "true";
            delete header.dataset.enabledWhenScopeOn;
          }
        } else {
          if (header.dataset.enabledWhenScopeOn === undefined) header.dataset.enabledWhenScopeOn = String(header.checked);
          header.checked = false;
        }
      }
    };
    for (const scope of scopes) {
      scope.addEventListener("change", onScopeChange);
    }
    for (const header of headers) {
      header.addEventListener("change", () => {
        if (!header.checked || isAnyScopeChecked()) return;
        // A single selected play opens its master without reviving other plays.
        scopes[0].checked = true;
        for (const item of headers) delete item.dataset.enabledWhenScopeOn;
      });
    }
  }
}
bindEventScopePlaySwitches();

function bindReverseDiscountSwap() {
  const panels = document.querySelectorAll ? document.querySelectorAll("#settings-major, #settings-minor") : [];
  const targetPanels = (panels && panels.length > 0) ? panels : [document];
  const groups = ["wp", "zq", "fq", "wp-inrunning"];

  targetPanels.forEach((panel) => {
    groups.forEach((group) => {
      const betBox = panel.querySelector ? panel.querySelector(`.major-event-box[data-event-group="${group}"][data-event-side="bet"]`) : null;
      const eatBox = panel.querySelector ? panel.querySelector(`.major-event-box[data-event-group="${group}"][data-event-side="eat"]`) : null;
      if (!betBox || !eatBox) return;

      const betDiscountInput = betBox.querySelector ? betBox.querySelector("input[data-field='discount']") : null;
      const betReverseCheck = betBox.querySelector ? betBox.querySelector("input[data-field='reverse']") : null;
      const eatDiscountInput = eatBox.querySelector ? eatBox.querySelector("input[data-field='discount']") : null;
      const eatReverseCheck = eatBox.querySelector ? eatBox.querySelector("input[data-field='reverse']") : null;

      if (!betDiscountInput || !betReverseCheck || !eatDiscountInput || !eatReverseCheck) return;

      const betDefault = group === "wp-inrunning" ? (betDiscountInput.defaultValue || "120") : "100";
      const eatDefault = group === "wp-inrunning" ? (eatDiscountInput.defaultValue || "120") : (group === "wp" ? "78" : "81");

      betReverseCheck.addEventListener("change", () => {
        if (betReverseCheck.checked) {
          const targetVal = eatReverseCheck.checked ? eatDefault : eatDiscountInput.value;
          betDiscountInput.value = targetVal;
        } else {
          betDiscountInput.value = betDefault;
        }
      });

      eatReverseCheck.addEventListener("change", () => {
        if (eatReverseCheck.checked) {
          const targetVal = betReverseCheck.checked ? betDefault : betDiscountInput.value;
          eatDiscountInput.value = targetVal;
        } else {
          eatDiscountInput.value = eatDefault;
        }
      });
    });
  });
}
bindReverseDiscountSwap();

function bindMultiplierFixedAmountExclusion() {
  const boxes = document.querySelectorAll ? document.querySelectorAll(".major-event-box") : [];
  if (!boxes || !boxes.forEach) return;

  boxes.forEach((box) => {
    const multInput = box.querySelector ? box.querySelector("input[data-field='multiplier']") : null;
    const fixedInput = box.querySelector ? box.querySelector("input[data-field='fixed-amount']") : null;
    if (!multInput || !fixedInput) return;

    const onFixed = () => {
      if (fixedInput.value.trim() !== "" && Number(fixedInput.value) > 0) {
        multInput.value = "";
      }
    };
    fixedInput.addEventListener("input", onFixed);
    fixedInput.addEventListener("change", onFixed);

    const onMult = () => {
      if (multInput.value.trim() !== "") {
        fixedInput.value = "";
      }
    };
    multInput.addEventListener("input", onMult);
    multInput.addEventListener("change", onMult);
  });
}
bindMultiplierFixedAmountExclusion();

function bindNumericLimitFilter() {
  const boxes = document.querySelectorAll ? document.querySelectorAll(".major-event-box") : [];
  if (!boxes || !boxes.forEach) return;

  boxes.forEach((box) => {
    const fixedInput = box.querySelector ? box.querySelector("input[data-field='fixed-amount']") : null;
    const maxInput = box.querySelector ? box.querySelector("input.max-amt") : null;

    const setupFilter = (input, maxLen) => {
      if (!input) return;
      if (input.setAttribute) {
        input.setAttribute("maxlength", String(maxLen));
      }
      const sanitize = () => {
        const cleaned = input.value.replace(/\D/g, "").slice(0, maxLen);
        if (input.value !== cleaned) {
          input.value = cleaned;
        }
      };
      input.addEventListener("input", sanitize);
      input.addEventListener("change", sanitize);
    };

    setupFilter(fixedInput, 5);
    setupFilter(maxInput, 6);
  });
}
bindNumericLimitFilter();

function bindBatchMultiplier() {
  const input = document.getElementById ? document.getElementById("batch-multiplier-input") : null;
  const fixedInp = document.getElementById ? document.getElementById("batch-fixed-amount-input") : null;
  const maxInp = document.getElementById ? document.getElementById("batch-max-amount-input") : null;
  const btn = document.getElementById ? document.getElementById("btn-apply-batch-multiplier") : null;
  if (!input || !btn) return;

  const sanitize = () => {
    let val = input.value.replace(/[^\d.]/g, "");
    const parts = val.split(".");
    if (parts.length > 2) {
      val = parts[0] + "." + parts.slice(1).join("");
    }
    if (val.length > 6) {
      val = val.slice(0, 6);
    }
    if (input.value !== val) {
      input.value = val;
    }
    // 倍率与固定金额二选一互斥：输入倍率（包括0）时，固定金额清空。
    if (input.value.trim() !== "" && fixedInp) {
      fixedInp.value = "";
    }
  };
  input.addEventListener("input", sanitize);
  input.addEventListener("change", sanitize);

  if (fixedInp) {
    const sanitizeFixed = () => {
      let val = fixedInp.value.replace(/\D/g, "");
      if (val.length > 6) val = val.slice(0, 6);
      if (fixedInp.value !== val) fixedInp.value = val;
      // 倍率与固定金额二选一互斥：输入固定金额时，倍率清空
      if (Number(fixedInp.value) > 0 && input) {
        input.value = "";
      }
    };
    fixedInp.addEventListener("input", sanitizeFixed);
    fixedInp.addEventListener("change", sanitizeFixed);
  }

  if (maxInp) {
    const sanitizeMax = () => {
      let val = maxInp.value.replace(/\D/g, "");
      if (val.length > 6) val = val.slice(0, 6);
      if (maxInp.value !== val) maxInp.value = val;
    };
    maxInp.addEventListener("input", sanitizeMax);
    maxInp.addEventListener("change", sanitizeMax);
  }

  const onKeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      btn.click();
    }
  };
  input.addEventListener("keydown", onKeydown);
  if (fixedInp) fixedInp.addEventListener("keydown", onKeydown);
  if (maxInp) maxInp.addEventListener("keydown", onKeydown);

  btn.addEventListener("click", () => {
    const multVal = input.value.trim();
    const fixedVal = fixedInp ? fixedInp.value.trim() : "";
    const maxVal = maxInp ? maxInp.value.trim() : "";

    // 默认空白保护：如果三个输入框全部留空，给出明确提示，不冲掉已有设置
    if (multVal === "" && fixedVal === "") {
      if (maxVal === "") {
        if (typeof demoMessage === "function") {
          demoMessage("请输入倍数或固定金额！", "status-red");
        }
        return;
      }
    }

    const fixedNum = Number(fixedVal || 0);
    const multNum = Number(multVal || 0);
    const maxNum = Number(maxVal || 0);

    const hasFixed = fixedVal !== "" && fixedNum > 0;
    const hasMult = multVal !== "";
    const hasMax = maxVal !== "";

    if (hasFixed) {
      if (isNaN(fixedNum) || fixedNum < 0) {
        if (typeof demoMessage === "function") {
          demoMessage("请输入有效的统一固定金额！", "status-red");
        }
        return;
      }
    } else if (hasMult) {
      if (isNaN(multNum) || multNum < 0) {
        if (typeof demoMessage === "function") {
          demoMessage("请输入有效的统一倍数（大于或等于 0 的数字）！", "status-red");
        }
        return;
      }
    }

    if (hasMax) {
      if (isNaN(maxNum) || maxNum < 0) {
        if (typeof demoMessage === "function") {
          demoMessage("请输入有效的统一最高金额！", "status-red");
        }
        return;
      }
    }

    const boxes = document.querySelectorAll ? document.querySelectorAll(".major-event-box") : [];
    let count = 0;
    const triggerEvent = (el, type) => {
      if (!el) return;
      try {
        if (typeof Event === "function") {
          el.dispatchEvent(new Event(type, { bubbles: true }));
        } else if (typeof el.trigger === "function") {
          el.trigger(type);
        }
      } catch (_) {}
    };

    if (boxes && boxes.forEach) {
      boxes.forEach((box) => {
        const multInput = box.querySelector ? box.querySelector("input[data-field='multiplier']") : null;
        const fixedInput = box.querySelector ? box.querySelector("input[data-field='fixed-amount']") : null;
        const maxInput = box.querySelector ? box.querySelector(".max-amt") : null;

        if (hasFixed) {
          // 固定注码模式：固定金额设为 fixedNum，下注倍数清零归 0
          if (multInput) {
            multInput.value = "0";
          }
          if (fixedInput) {
            fixedInput.value = String(fixedNum);
            triggerEvent(fixedInput, "input");
            triggerEvent(fixedInput, "change");
          }
        } else if (hasMult) {
          // 倍数模式：下注倍数设为 multVal，固定金额清空
          if (fixedInput) {
            fixedInput.value = "";
          }
          if (multInput) {
            multInput.value = multVal;
            triggerEvent(multInput, "input");
            triggerEvent(multInput, "change");
          }
        }

        // 统一最高金额设置 (0为不限制)
        if (hasMax && maxInput) {
          maxInput.value = String(maxNum);
          triggerEvent(maxInput, "input");
          triggerEvent(maxInput, "change");
        }

        count++;
      });
    }

    if (typeof demoMessage === "function") {
      if (hasFixed) {
        demoMessage(`已统一将全部 ${count} 个玩法设置为固定金额 ${fixedNum} 元，倍数归 0，最高金额: ${hasMax ? (maxNum > 0 ? maxNum + ' 元' : '不限') : '保持不变'}！`, "status-green");
      } else if (hasMult) {
        demoMessage(`已统一将全部 ${count} 个玩法的下注倍数设置为 ${multVal}，并清空固定金额！最高金额: ${hasMax ? (maxNum > 0 ? maxNum + ' 元' : '不限') : '保持不变'}`, "status-green");
      } else if (hasMax) {
        demoMessage(`已统一将全部 ${count} 个玩法的最高金额设置为 ${maxNum > 0 ? maxNum + ' 元' : '不限'}！`, "status-green");
      }
    }

    closeBatchModal();
  });

  const openBtn = document.getElementById ? document.getElementById("btn-open-batch-modal") : null;
  const batchModal = document.getElementById ? document.getElementById("batch-setting-modal") : null;
  const closeBtn = document.getElementById ? document.getElementById("btn-close-batch-modal") : null;
  const cancelBtn = document.getElementById ? document.getElementById("btn-cancel-batch-modal") : null;
  let batchOpening = null;

  const openBatchModal = () => {
    if (!batchModal) return;

    const modalTitleEl = document.getElementById ? document.getElementById("batch-setting-modal-title") : null;
    const planNameEl = document.getElementById ? document.getElementById("plan-name") : null;
    const isEditing = typeof currentEditingPlan !== "undefined" && currentEditingPlan && Boolean(currentEditingPlan.isEditing);
    const planName = (typeof currentEditingPlan !== "undefined" && currentEditingPlan && currentEditingPlan.existingPlanName) || (planNameEl && planNameEl.value ? planNameEl.value.trim() : "") || "";

    if (isEditing && planName) {
      if (modalTitleEl) {
        modalTitleEl.textContent = `一键设置（方案: ${planName}）`;
      }
      // 回显当前方案的数值
      const firstFixedInp = document.querySelector ? document.querySelector("#settings-major input[data-field='fixed-amount']") : null;
      const firstMultInp = document.querySelector ? document.querySelector("#settings-major input[data-field='multiplier']") : null;
      const firstMaxInp = document.querySelector ? document.querySelector("#settings-major input.max-amt") : null;

      const curFixed = firstFixedInp ? firstFixedInp.value.trim() : "";
      const curMult = firstMultInp ? firstMultInp.value.trim() : "";
      const curMax = firstMaxInp ? firstMaxInp.value.trim() : "";

      if (Number(curFixed) > 0) {
        if (fixedInp) fixedInp.value = curFixed;
        if (input) input.value = "";
      } else if (curMult !== "" && !isNaN(Number(curMult))) {
        if (input) input.value = curMult;
        if (fixedInp) fixedInp.value = "";
      } else {
        if (input) input.value = "0";
        if (fixedInp) fixedInp.value = "";
      }

      if (maxInp) {
        maxInp.value = curMax !== "" ? curMax : "0";
      }
    } else {
      // 新增方案：3 个输入框统一空白
      if (modalTitleEl) {
        modalTitleEl.textContent = "一键设置";
      }
      if (input) input.value = "";
      if (fixedInp) fixedInp.value = "";
      if (maxInp) maxInp.value = "";
    }

    batchModal.hidden = false;
    const opening = { editor: typeof currentEditingPlan !== "undefined" ? currentEditingPlan : null };
    batchOpening = opening;
    const focusBatchTarget = () => {
      const editor = typeof currentEditingPlan !== "undefined" ? currentEditingPlan : null;
      if (batchOpening !== opening || batchModal.hidden || editor !== opening.editor) return;
      if (typeof batchModal.contains === "function" && batchModal.contains(document.activeElement)) return;
      if (fixedInp && fixedInp.value) {
        fixedInp.focus();
      } else if (input && input.value) {
        input.focus();
      } else if (maxInp) {
        maxInp.focus();
      }
    };
    focusBatchTarget();
  };

  const closeBatchModal = () => {
    if (!batchModal) return;
    batchOpening = null;
    batchModal.hidden = true;
  };

  if (openBtn) openBtn.addEventListener("click", openBatchModal);
  if (closeBtn) closeBtn.addEventListener("click", closeBatchModal);
  if (cancelBtn) cancelBtn.addEventListener("click", closeBatchModal);
  if (batchModal) {
    batchModal.addEventListener("click", (e) => {
      if (e.target === batchModal) closeBatchModal();
    });
  }
  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && batchModal && !batchModal.hidden) {
        closeBatchModal();
      }
    });
  }
}
bindBatchMultiplier();

if (typeof window !== "undefined") {
  window._followPlanEngine = {
    activePlanMonitors,
    activePlanConnecting,
    activePlanActivators,
    planConfigs,
    getOrderSplits,
    calculatePlanFollowOrder,
    evaluateFollowRule,
    collectPlanCardRules,
    restorePlanCardRules,
    bindZhaiExclusion,
    shouldSkipDuplicateFixedOrder,
    recordFixedFollowOrder,
    clearFollowDeduplication,
    initFollowDeduplicationFromDb,
    restorePlanEventLedgers,
    globalAccountFixedFollowedKeySet,
    globalConfirmedFollowOrdersMap,
    normalizeHorseKey,
    normalizePlayKey,
    normalizeRaceKey,
    normalizeEventScopeKey,
    recordConfirmedFollowOrder,
    queryConfirmedFollowAmount,
    validatePlanPrerequisites,
    startPlanFollowing,
    stopPlanFollowing,
    followAccountsPool,
    loadFollowAccountsPool,
    saveFollowAccountsPool,
    renderFollowAccountSelectOptions,
    initFollowAccountPoolUI,
    initDebugModeToggle,
    syncCredentialToDebugDb,
    cleanAndSyncTargetMembers,
    initPasswordMaskToggles,
    checkAndAdvanceAutoRace,
    bindBannerRaceFilter,
    raceActiveSeenSet,
    raceSwitchedSettledSet,
    planFollowedTargetTicketsMap,
    getFollowTicketsTrackingKey,
    shouldSkipFollowDueToManualOverrideOrDedup,
    recordPlanFollowedTickets,
    manualClosePosition,
    clearFollowedTickets,
    livePlanUnsettledData,
    renderPlanUnsettledTables,
    openPlanModal,
    executeSavePlanConfig,
  };
}

function initPasswordMaskToggles() {
  if (typeof document === "undefined" || !document.addEventListener) return;
  const SVG_EYE = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`;
  const SVG_EYE_OFF = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`;

  document.addEventListener("click", (evt) => {
    const btn = evt.target && evt.target.closest && evt.target.closest(".btn-toggle-mask");
    if (!btn) return;
    if (typeof evt.preventDefault === "function") evt.preventDefault();
    const targetId = btn.dataset ? btn.dataset.target : btn.getAttribute("data-target");
    const input = targetId && document.getElementById ? document.getElementById(targetId) : (btn.parentElement?.querySelector ? btn.parentElement.querySelector("input") : null);
    if (!input) return;
    if (input.type === "password") {
      input.type = "text";
      btn.innerHTML = SVG_EYE_OFF;
      btn.title = "点击隐藏内容";
    } else {
      input.type = "password";
      btn.innerHTML = SVG_EYE;
      btn.title = "点击显示内容";
    }
  });
}
initPasswordMaskToggles();

function initDebugModeToggle() {
  const checkbox = document.getElementById("debug-mode-checkbox");
  const label = document.getElementById("debug-mode-label");
  const wrap = document.getElementById("debug-mode-wrap");
  if (!checkbox) return;

  checkbox.checked = true;
  if (label) label.textContent = "调试模式：开";
  if (wrap && wrap.classList && typeof wrap.classList.remove === "function") wrap.classList.remove("disabled");

  if (typeof window !== "undefined" && window.ctb988 && typeof window.ctb988.getDebugMode === "function") {
    window.ctb988.getDebugMode().then((res) => {
      if (res && typeof res.enabled === "boolean") {
        checkbox.checked = res.enabled;
        if (label) label.textContent = res.enabled ? "调试模式：开" : "调试模式：关";
        if (wrap && wrap.classList && typeof wrap.classList.toggle === "function") wrap.classList.toggle("disabled", !res.enabled);
      }
    }).catch(() => {});
  }

  checkbox.addEventListener("change", () => {
    const isEnabled = checkbox.checked;
    if (label) label.textContent = isEnabled ? "调试模式：开" : "调试模式：关";
    if (wrap && wrap.classList && typeof wrap.classList.toggle === "function") wrap.classList.toggle("disabled", !isEnabled);

    if (typeof window !== "undefined" && window.ctb988 && typeof window.ctb988.setDebugMode === "function") {
      window.ctb988.setDebugMode(isEnabled).catch(() => {});
    }

    if (typeof addConsoleLog === "function") {
      addConsoleLog(
        isEnabled
          ? "● [调试模式已开启]：任何用户名、密码、PIN码、网址将以明文保存至本地 SQLite 数据库"
          : "○ [调试模式已关闭]：停止向本地 SQLite 数据库写入新明文数据（历史记录已保留）",
        isEnabled ? "success" : "warning"
      );
    }
  });
}
initDebugModeToggle();

function initAutoReconnectToggle() {
  const checkbox = document.getElementById("chk-auto-reconnect");
  if (!checkbox) return;
  let saved = null;
  try {
    if (typeof localStorage !== "undefined") {
      saved = localStorage.getItem("ctb988_auto_reconnect");
    }
  } catch (_) {}
  checkbox.checked = saved !== null ? saved === "true" : true;

  checkbox.addEventListener("change", () => {
    const isEnabled = checkbox.checked;
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem("ctb988_auto_reconnect", isEnabled ? "true" : "false");
      }
    } catch (_) {}
    demoMessage(
      isEnabled
        ? "● [自动重接已开启]：跟单帐号与目标会员掉线时立刻自动重连"
        : "○ [自动重接已关闭]：掉线后暂停自动连接",
      isEnabled ? "status-green" : "status-demo"
    );
  });
}
initAutoReconnectToggle();

function isAutoReconnectEnabled() {
  const checkbox = document.getElementById("chk-auto-reconnect");
  if (checkbox) return checkbox.checked;
  try {
    if (typeof localStorage !== "undefined") {
      const saved = localStorage.getItem("ctb988_auto_reconnect");
      return saved !== null ? saved === "true" : true;
    }
  } catch (_) {}
  return true;
}

initNewBetSoundToggle();

const planScanReconnectCooldown = new Map();
const planScanReconnectAttempts = new Map();
function canRetryPlanScan(reason) {
  return isAutoReconnectEnabled() && !MANUAL_LOGIN_REASONS.has(reason)
    && !["missing_credentials", "missing_target_member", "auth_rejected", "scan_cancelled", "shared_member_invalid"].includes(reason);
}

function triggerPlanScanReconnect(planName) {
  if (plansRequiringLogin.has(planName)) return false;
  const cfg = planConfigs[planName];
  if (!planName || !cfg) return false;
  if (planScanReconnectAttempts.has(planName)) return true;
  const now = Date.now();
  if (planScanReconnectCooldown.get(planName) > now) return false;
  const findRow = () => Array.from(document.querySelectorAll("#demo-plan-table tbody tr")).find(row =>
    (row.querySelector("td strong")?.textContent.trim() || row.dataset.planName) === planName);
  const row = findRow();
  if (row?.querySelector(".btn-plan-member")?.dataset.scanning !== "true") return false;
  planScanReconnectCooldown.set(planName, now);
  const attempt = {};
  planScanReconnectAttempts.set(planName, attempt);
  const fingerprint = JSON.stringify(getPlanCredentials(planName, row));

  demoMessage(`[${planName}] 扫描意外中断，已开启自动断线重连，5 秒后自动重新恢复扫描...`, "status-orange");

  setTimeout(() => {
    if (plansRequiringLogin.has(planName) || planScanReconnectAttempts.get(planName) !== attempt) return;
    planScanReconnectAttempts.delete(planName);
    if (typeof isAutoReconnectEnabled === "function" && !isAutoReconnectEnabled()) return;
    const cooldownTime = planScanReconnectCooldown.get(planName);
    // 若用户在此期间手动停止了扫描，cooldownTime 会被设为极大值，此时跳过自动重连
    if (cooldownTime !== now || cooldownTime > Date.now() || planConfigs[planName] !== cfg) return;
    const currentRow = findRow();
    if (!currentRow || JSON.stringify(getPlanCredentials(planName, currentRow)) !== fingerprint) return;
    const btn = currentRow.querySelector(".btn-plan-member");
    if (btn?.dataset.scanning === "true" && typeof btn.onclick === "function") {
      demoMessage(`[${planName}] 【自动重接】正在自动重新启动 3 秒实时未结算扫描...`, "status-green");
      void btn.onclick(null, { reconnect: true });
    }
  }, 5000);
  return true;
}

window._tryReconnectOfflineSharedPlans = function (state) {
  if (!state?.connected || !Array.isArray(state.members) || plansWaitingSharedOnline.size === 0) return;
  for (const planName of [...plansWaitingSharedOnline]) {
    const cfg = planConfigs[planName];
    if (!cfg || !cfg.sharedMemberId) {
      plansWaitingSharedOnline.delete(planName);
      plansAutoResumeFollowAfterSharedOnline.delete(planName);
      continue;
    }
    const onlineMember = state.members.find(m => m && m.id === cfg.sharedMemberId && m.code === cfg.memberCode);
    if (!onlineMember) continue;
    plansWaitingSharedOnline.delete(planName);
    planScanReconnectCooldown.delete(planName);
    const row = Array.from(document.querySelectorAll("#demo-plan-table tbody tr")).find(r =>
      (r.querySelector("td strong")?.textContent.trim() || r.dataset.planName) === planName);
    const btn = row?.querySelector(".btn-plan-member");
    if (btn && btn.dataset.scanning === "true" && typeof btn.onclick === "function") {
      demoMessage(`[${planName}] 共享会员已上线，正在自动重新连接...`, "status-green");
      void btn.onclick(null, { reconnect: true });
    }
  }
};

// Use saved identities only. An unfinished form is never a reconnect source.
function savedFollowLogin(accountName, planName, site = '') {
  const origin = loginSite(site);
  if (site && !origin) return null;
  const plans = Object.entries(planConfigs).filter(([name,cfg]) => (!planName || name === planName)
    && cfg?.followAccount === accountName && (!origin || loginSite(cfg.followUrl) === origin));
  if (planName && !plans.length) return null;
  let candidates = plans.map(([name,cfg]) => {
    const url = cfg.followUrl || 'https://www.ctb288.net';
    const pool = Object.values(followAccountsPool).find(item => item?.account === accountName
      && loginSite(item.url) === loginSite(url));
    return {planName:name,url,password:cfg.followPwd !== undefined ? cfg.followPwd : pool?.pwd,
      pin:cfg.followPin !== undefined ? cfg.followPin : pool?.pin};
  });
  if (!candidates.length) candidates = Object.values(followAccountsPool).filter(item => item?.account === accountName
    && (!origin || loginSite(item.url) === origin)).map(item => ({url:item.url,password:item.pwd,pin:item.pin,planName:''}));
  const identities = new Set(candidates.map(item => JSON.stringify([loginSite(item.url),item.password,item.pin])));
  if (identities.size !== 1) return null;
  const value = candidates[0];
  return value && loginSite(value.url) && value.password && /^\d+$/.test(String(value.pin || '')) ? value : null;
}

const subReconnectCooldown = new Map();
const subReconnectAttempts = new Map();
function triggerSubaccountReconnect(subKey, username, site = '') {
  if (!username) return;
  const targetKey = findSubaccountKey(username, site, subKey);
  const account = targetKey && subaccountData[targetKey];
  if (account && !sourceAccountUsedByPlan(account)) return;
  if (!account || !loginSite(account.url) || !account.pwd || !/^\d+$/.test(String(account.pin || ''))) {
    demoMessage('子帐号自动重连未启动：已保存资料不完整或网站不明确，请重新验证。', 'status-red');
    return;
  }
  const identity = sourceAccountIdentity(account), key = identity;
  const now = Date.now();
  if (subReconnectCooldown.has(key) && now - subReconnectCooldown.get(key) < 8000) return;
  subReconnectCooldown.set(key, now);
  const attempt = {};
  subReconnectAttempts.set(key, attempt);
  const {pwd, pin, url} = account;
  const current = () => subReconnectAttempts.get(key) === attempt && subaccountData[targetKey] === account
    && sourceAccountIdentity(account) === identity && account.pwd === pwd && account.pin === pin
    && sourceAccountUsedByPlan(account);
  const visible = () => document.getElementById('subaccount-select')?.value === targetKey
    && loginSite(document.getElementById('subaccount-url-input')?.value) === loginSite(url);
  const statusTag = document.getElementById('subaccount-status-tag');
  if (visible() && statusTag) { statusTag.className = 'pill-badge pill-orange'; statusTag.textContent = '⏳ 正在自动重连...'; }
  const fail = () => {
    if (!current()) return;
    if (visible() && statusTag) { statusTag.className = 'pill-badge pill-red'; statusTag.textContent = '○ 会话超时请重验'; }
    demoMessage(`[自动重接] 子帐号 [${username}] 重连失败，请核对已保存的登录资料。`, 'status-red');
  };
  if (typeof window.ctb988?.fetchSubaccountMembers !== 'function') { fail(); return; }
  let pending;
  try { pending = window.ctb988.fetchSubaccountMembers({username,password:pwd,pin,url,key:targetKey}); }
  catch (_) { fail(); return; }
  Promise.resolve(pending).then(res => {
    if (!current()) return;
    if (!res?.ok || !Array.isArray(res.members)) { fail(); return; }
    account.isOnline = true;
    account.members = res.members;
    saveSubaccountDataToStorage();
    if (visible()) {
      if (statusTag) { statusTag.className = 'pill-badge pill-green'; statusTag.textContent = '● 在线保活中'; }
      renderSubaccountMembers(targetKey);
    }
    demoMessage(`[自动重接] 【✔ 子帐号 [${username}] 自动连接成功】`, 'status-green');
  }).catch(fail);
}

const followReconnectCooldown = new Map();
const followReconnectAttempts = new Map();
const followReconnectInFlight = new Set();
const followWatchdogBlocked = new Map();
const followReconnectFailStreak = new Map();
const HARD_STOP_RECONNECT_REASONS = new Set([
  "password_incorrect", "pin_rejected", "auth_rejected", "site_shield",
  "credentials_not_verified", "cancelled", "captcha_rejected"
]);

function triggerFollowAccountReconnect(accountName, planName, site = '') {
  const login = savedFollowLogin(accountName, planName, site);
  if (!login) {
    demoMessage('跟单帐号自动重连未启动：已保存资料不完整或网站不明确，请重新验证。', 'status-red');
    return;
  }
  const origin = loginSite(login.url), key = JSON.stringify([normalizeSiteOrigin(login.url), accountName]);
  const now = Date.now();
  if (followReconnectInFlight.has(key)) return;
  if (followReconnectCooldown.has(key) && now - followReconnectCooldown.get(key) < 8000) return;
  followReconnectCooldown.set(key, now);
  followReconnectInFlight.add(key);
  const attempt = {};
  followReconnectAttempts.set(key, attempt);
  const fingerprint = JSON.stringify(login);
  const boundPlan = login.planName && planConfigs[login.planName];
  const current = () => followReconnectAttempts.get(key) === attempt
    && (!login.planName || planConfigs[login.planName] === boundPlan)
    && JSON.stringify(savedFollowLogin(accountName, planName, site)) === fingerprint;
  const visible = () => document.getElementById('follow-account-input')?.value.trim() === accountName
    && normalizeSiteOrigin(document.getElementById('follow-url-input')?.value) === normalizeSiteOrigin(origin);
  const sourceKey = pnlAccountKey({ followUrl: login.url, followAccount: accountName }) || `${origin}\n${accountName}`;
  setAccountPnlLoggingInState(sourceKey, "logging-in");
  const statusTag = document.getElementById('follow-login-status-tag');
  if (visible() && statusTag) { statusTag.className = 'pill-badge pill-orange'; statusTag.textContent = '⏳ 正在自动重连...'; }
  const fail = (reason) => {
    followReconnectInFlight.delete(key);
    if (!current()) return;
    setAccountPnlLoggingInState(sourceKey, "logged-out");
    if (visible() && statusTag) { statusTag.className = 'pill-badge pill-red'; statusTag.textContent = '○ 会话超时'; }
    const streak = (followReconnectFailStreak.get(key) || 0) + 1;
    followReconnectFailStreak.set(key, streak);
    demoMessage(`[自动重接] 跟单帐号 [${accountName}] 重连失败，请核对已保存的登录资料。`, 'status-red');
    if (HARD_STOP_RECONNECT_REASONS.has(String(reason || ""))) {
      followWatchdogBlocked.set(key, fingerprint);
      return;
    }
    const quickRetry = ["timeout", "network_error", "session_stopping", "process_exit", "spawn_error", "http_status_0"].includes(reason);
    const baseDelayMs = quickRetry ? 8000 : 15000;
    const delayMs = Math.min(30000, baseDelayMs + Math.max(0, streak - 1) * 5000);
    if (!planName) return;
    setTimeout(() => {
      if (!current() || !isAutoReconnectEnabled()) return;
      const scanning = Array.from(document.querySelectorAll(".btn-plan-member")).some(button =>
        button.dataset.plan === planName && button.dataset.scanning === "true");
      if (scanning) triggerFollowAccountReconnect(accountName, planName, site);
    }, delayMs);
  };
  if (typeof window.ctb988?.verifyFollowLogin !== 'function') { fail(); return; }
  let pending;
  try {
    pending = window.ctb988.verifyFollowLogin({username:accountName,password:login.password,pin:login.pin,url:login.url,
      planName:login.planName || '自动重连',forceRefresh:false,silent:true});
  } catch (_) { fail("network_error"); return; }
  Promise.resolve(pending).then(res => {
    followReconnectInFlight.delete(key);
    if (!current()) return;
    if (!res?.ok) { fail(res?.error || res?.reason); return; }
    followWatchdogBlocked.delete(key);
    followReconnectFailStreak.delete(key);
    if (sourceKey) {
      loggedInFollowAccounts.add(sourceKey);
      if (typeof rememberVerifiedFollowAccount === "function") rememberVerifiedFollowAccount(sourceKey);
    }
    setAccountPnlLoggingInState(sourceKey, "reading");
    if (visible() && statusTag) { statusTag.className = 'pill-badge pill-green'; statusTag.textContent = '● 在线保活中'; }
    for (const [name,cfg] of Object.entries(planConfigs)) {
      if (cfg.followAccount === accountName && normalizeSiteOrigin(cfg.followUrl) === normalizeSiteOrigin(origin)) {
        setPlanActionButtonsReady(name,'member',true);
        const row = [...document.querySelectorAll('#demo-plan-table tbody tr')].find(
          r => (r.querySelector('td strong')?.textContent.trim() || r.dataset.planName || '') === name
        );
        const plCell = row?.querySelector('.col-pl');
        if (plCell && plCell.dataset.pnlState === 'logged-out') {
          plCell.dataset.pnlState = 'reconnected';
        }
      }
    }
    if (typeof triggerGlobalPnlPoll === "function") void triggerGlobalPnlPoll();
    demoMessage(`[自动重接] 【✔ 跟单帐号 [${accountName}] 自动连接成功】`, 'status-green');
  }).catch(() => fail("network_error"));
}

// 8 分钟无感提前续签：在 CTB988 ~9.5-10 分钟会话硬超时前，后台静默获取新 Cookie 原子顶替，全程 0 秒断线
// 赛马日跟单掉线守护：仅在会话真正过期掉线时兜底重连（平时由后台 keep_alive 用同一张通行证长活续命，绝不定时重登顶窗）
let followOfflineWatchdogTimer = null;
function startFollowOfflineWatchdog() {
  if (followOfflineWatchdogTimer || typeof setInterval !== "function") return;
  followOfflineWatchdogTimer = setInterval(() => {
    if (typeof document === "undefined" || !isAutoReconnectEnabled()) return;
    const rows = document.querySelectorAll("#demo-plan-table tbody tr");
    const triggered = new Set();
    const now = Date.now();
    for (const row of rows) {
      const scanBtn = row.querySelector(".btn-plan-member");
      if (!scanBtn || scanBtn.dataset.scanning !== "true") continue;
      const plCell = row.querySelector(".col-pl");
      const planName = row.querySelector("td strong")?.textContent.trim() || row.dataset.planName || "";
      const cfg = planName && planConfigs[planName];
      if (!cfg || !cfg.followAccount) continue;
      const site = loginSite(cfg.followUrl || "https://www.ctb288.net");
      const key = JSON.stringify([normalizeSiteOrigin(cfg.followUrl || "https://www.ctb288.net"), cfg.followAccount]);
      if (triggered.has(key) || followReconnectInFlight.has(key)) continue;
      const login = savedFollowLogin(cfg.followAccount, planName, site);
      if (!login) continue;
      if (followWatchdogBlocked.get(key) === JSON.stringify(login)) continue;
      if (plCell && plCell.dataset.pnlState === "logged-out") {
        const lastTry = followReconnectCooldown.get(key) || 0;
        if (now - lastTry < 15000) continue;
        triggered.add(key);
        triggerFollowAccountReconnect(cfg.followAccount, planName, site);
        continue;
      }
      // 已停用“满 8 分钟后台强制重登换新 Cookie”：现在由 keep_alive 每分钟正常访问续期保持同一张通行证长活，
      // 避免后台定时重登把桌面上开着的会员窗口和多方案共享会话顶下线；真掉线仍由上方 logged-out 自动重连兜底。
    }
  }, 10000);
  if (typeof followOfflineWatchdogTimer?.unref === "function") followOfflineWatchdogTimer.unref();
}
startFollowOfflineWatchdog();

// A legacy event without a site is usable only when all saved entries agree.
function keepAliveEventSite(event) {
  if (typeof event.key === 'string' && event.key.includes('\n')) {
    const [site,...user] = event.key.split('\n');
    return user.join('\n') === event.username ? loginSite(site) : '';
  }
  const sites = new Set([
    ...Object.values(subaccountData).filter(item => item?.name === event.username).map(item => loginSite(item.url)),
    ...Object.values(planConfigs).filter(cfg => cfg?.followAccount === event.username).map(cfg => loginSite(cfg.followUrl)),
    ...Object.values(followAccountsPool).filter(item => item?.account === event.username).map(item => loginSite(item.url)),
  ].filter(Boolean));
  return sites.size === 1 ? [...sites][0] : '';
}

if (typeof window.ctb988?.onFlowEvent === 'function') {
  window.ctb988.onFlowEvent(event => {
    if (event?.type !== 'subaccount:keepalive' || !event.username) return;
    const site = keepAliveEventSite(event);
    if (!site) return;
    const {username,status} = event;
    const subKey = findSubaccountKey(username, site, document.getElementById('subaccount-select')?.value);
    const source = subKey && subaccountData[subKey];
    const sourceVisible = source && document.getElementById('subaccount-select')?.value === subKey
      && loginSite(document.getElementById('subaccount-url-input')?.value) === site;
    const subTag = document.getElementById('subaccount-status-tag');
    if (source) {
      if (status === 'alive' && sourceVisible && subTag) {
        subTag.className = 'pill-badge pill-green'; subTag.textContent = '● 在线保活中';
      } else if (status === 'expired') {
        source.isOnline = false; source.members = [];
        if (sourceVisible) {
          if (subTag) { subTag.className = 'pill-badge pill-red'; subTag.textContent = '○ 会话超时请重验'; }
          const count = document.getElementById('member-count'), rows = document.getElementById('subaccount-members-tbody');
          if (count) count.textContent = '0';
          if (rows) rows.innerHTML = '';
        }
        // 掉线自动重连：只限「方案正在用」的子帐号。
        // 扫描进行中由读取进程自己重登，呢度唔重复登录，避免同一帐号两次登录互踢。
        const usedByPlan = source && typeof sourceAccountUsedByPlan === "function"
          && sourceAccountUsedByPlan(source);
        const planScanning = usedByPlan && Object.entries(planConfigs).some(([name, cfg]) => cfg
          && !cfg.sharedMemberId && (cfg.subKey === subKey || (cfg.subAccount || cfg.subUser) === username)
          && rowScanningState(name));
        if (usedByPlan && !planScanning && isAutoReconnectEnabled()) {
          triggerSubaccountReconnect(subKey, username, site);
        } else if (sourceVisible) {
          demoMessage(`[${username}] 子帐号会话已过期，请手动点「验证并登录」重新登录。`, 'status-orange');
        }
      }
    }
    const matches = Object.values(planConfigs).some(cfg => cfg?.followAccount === username && loginSite(cfg.followUrl) === site)
      || Object.values(followAccountsPool).some(item => item?.account === username && loginSite(item.url) === site);
    const followVisible = document.getElementById('follow-account-input')?.value.trim() === username
      && loginSite(document.getElementById('follow-url-input')?.value) === site;
    const followTag = document.getElementById('follow-login-status-tag');
    if (matches) {
      if (status === 'alive' && followVisible && followTag) {
        followTag.className = 'pill-badge pill-green'; followTag.textContent = '● 在线保活中';
      } else if (status === 'expired') {
        if (followVisible && followTag) { followTag.className = 'pill-badge pill-red'; followTag.textContent = '○ 会话超时'; }
        if (isAutoReconnectEnabled()) {
          const row = Array.from(document.querySelectorAll("#demo-plan-table tbody tr")).find(row => {
            const name = row.querySelector("td strong")?.textContent.trim() || row.dataset.planName;
            const cfg = planConfigs[name];
            return row.querySelector(".btn-plan-member")?.dataset.scanning === "true"
              && cfg?.followAccount === username && loginSite(cfg.followUrl) === site;
          });
          if (row) triggerFollowAccountReconnect(username, row.querySelector("td strong")?.textContent.trim() || row.dataset.planName, site);
        }
      }
    }
  });
}

// 每 3 秒刷新已手动开始扫描过的方案。
startGlobalPnlRefresher();

// ==========================================
// 顶栏真实跟投开关与状态同步
// ==========================================
let isRealBetModeActive = true;
let realBetModeSwitchPending = false;

async function initRealBetModeToggle() {
  const radioReal = document.getElementById("mode-real-radio");
  const radioSim = document.getElementById("mode-sim-radio");
  const labelReal = document.getElementById("mode-real-label");
  const labelSim = document.getElementById("mode-sim-label");
  const textReal = document.getElementById("mode-real-text");
  const textSim = document.getElementById("mode-sim-text");

  const checkbox = document.getElementById("real-bet-mode-checkbox");
  const statusText = document.getElementById("real-bet-mode-label") || document.getElementById("real-bet-mode-status-text");

  const updateUI = (enabled) => {
    isRealBetModeActive = Boolean(enabled);
    if (radioReal) radioReal.checked = isRealBetModeActive;
    if (radioSim) radioSim.checked = !isRealBetModeActive;
    syncSimulationMessages();

    if (labelReal) {
      if (isRealBetModeActive) {
        labelReal.style.border = "1px solid rgba(52, 199, 89, 0.6)";
        labelReal.style.background = "rgba(52, 199, 89, 0.15)";
      } else {
        labelReal.style.border = "1px solid rgba(142, 142, 147, 0.3)";
        labelReal.style.background = "transparent";
      }
    }
    if (textReal) {
      textReal.style.color = isRealBetModeActive ? "#34c759" : "#888888";
    }

    if (labelSim) {
      if (!isRealBetModeActive) {
        labelSim.style.border = "1px solid rgba(255, 149, 0, 0.6)";
        labelSim.style.background = "rgba(255, 149, 0, 0.15)";
      } else {
        labelSim.style.border = "1px solid rgba(142, 142, 147, 0.3)";
        labelSim.style.background = "transparent";
      }
    }
    if (textSim) {
      textSim.style.color = !isRealBetModeActive ? "#ff9500" : "#888888";
    }

    if (checkbox) checkbox.checked = isRealBetModeActive;
    if (statusText) {
      if (isRealBetModeActive) {
        statusText.textContent = "● 真实跟投 (开)";
        statusText.style.color = "#34c759";
      } else {
        statusText.textContent = "⚪ 模拟模式 (关)";
        statusText.style.color = "#888888";
      }
    }
  };

  const api = typeof window !== "undefined" && (window.ctb988 || window.ctb988Api);
  if (api && typeof api.getRealBetMode === "function") {
    try {
      const res = await api.getRealBetMode();
      if (res && typeof res.enabled === "boolean") {
        updateUI(res.enabled);
      }
    } catch (_) {}
  }

  const handleModeSwitch = async (isReal) => {
    if (realBetModeSwitchPending) return;
    const previous = isRealBetModeActive;
    realBetModeSwitchPending = true;
    updateUI(previous);
    for (const control of [radioReal, radioSim, checkbox]) {
      if (control) control.disabled = true;
    }
    try {
      const rows = new Map();
      document.querySelectorAll("#demo-plan-table tbody tr").forEach((row) => {
        const name = row.querySelector("td strong");
        rows.set(name ? name.textContent.trim() : row.dataset.planName, row);
      });
      const names = new Set([...rows.keys(), ...Object.keys(activePlanMonitors),
        ...Object.keys(activePlanActivators), ...Object.keys(planFollowRunTokens)]);
      for (const name of names) stopPlanFollowing(name, rows.get(name) || null);
      if (isReal) clearSimulationDisplay();
      demoMessage("正在切换跟投模式，所有方案已暂停，等待后台确认。", "status-orange");
      if (!api || typeof api.setRealBetMode !== "function") throw new Error("mode_unavailable");
      const result = await api.setRealBetMode(isReal);
      if (!result || result.enabled !== isReal) throw new Error("mode_unconfirmed");
      updateUI(isReal);
      if (isReal) {
        demoMessage("已切换为【真实跟投模式】：各方案需手动启动，启动后将向真实账号提交注单扣款！", "status-green");
      } else {
        demoMessage("已切换为【模拟跟投试验模式】：注单仅在界面试算，绝不产生真实扣款！", "status-demo", true);
      }
    } catch (_) {
      updateUI(previous);
      demoMessage("模式切换未确认，所有方案保持暂停，请重试。", "status-red");
    } finally {
      realBetModeSwitchPending = false;
      for (const control of [radioReal, radioSim, checkbox]) {
        if (control) control.disabled = false;
      }
    }
  };

  if (radioReal) {
    radioReal.addEventListener("change", () => {
      if (radioReal.checked) handleModeSwitch(true);
    });
  }
  if (radioSim) {
    radioSim.addEventListener("change", () => {
      if (radioSim.checked) handleModeSwitch(false);
    });
  }
  if (checkbox) {
    checkbox.addEventListener("change", (e) => {
      handleModeSwitch(Boolean(e.target.checked));
    });
  }
}

function initFaultLogUploadControls() {
  const btn = document.getElementById("btn-upload-fault-logs");
  const verEl = document.getElementById("app-version-label");
  const titleEl = document.querySelector(".titlebar-app-title");
  const stEl = document.getElementById("fault-log-upload-status");
  if ((verEl || titleEl) && window.ctb988 && typeof window.ctb988.getUpdateInfo === "function") {
    window.ctb988.getUpdateInfo().then((info) => {
      if (!info || !info.ok || !info.version) return;
      if (verEl) verEl.textContent = `版本: v${info.version} (${info.channel})`;
      if (titleEl) {
        const baseTitle = (titleEl.dataset.baseTitle || titleEl.textContent || "CTB988 跟单软件").replace(/\s+v\S+$/, "").trim();
        titleEl.dataset.baseTitle = baseTitle;
        titleEl.textContent = `${baseTitle} v${info.version}`;
        titleEl.title = `${baseTitle} v${info.version}${info.channel ? ` (${info.channel})` : ""}`;
      }
      if (typeof document !== "undefined") {
        document.title = `CTB988 跟单软件 v${info.version}`;
      }
    }).catch(() => {});
  }
  if (btn && window.ctb988 && typeof window.ctb988.uploadFaultLogs === "function") {
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      if (stEl) { stEl.style.color = "#64748b"; stEl.textContent = "正在上报..."; }
      try {
        const res = await window.ctb988.uploadFaultLogs({ eventType: "manual", summary: "用户手动点击上报故障日志" });
        if (res && res.ok) {
          if (stEl) {
            stEl.style.color = "#16a34a";
            stEl.textContent = `✔ 已上报 (#${res.logId})`;
            setTimeout(() => { if (stEl.textContent === `✔ 已上报 (#${res.logId})`) stEl.textContent = ""; }, 6000);
          }
        } else {
          if (stEl) { stEl.style.color = "#dc2626"; stEl.textContent = `✕ 上报失败：${(res && res.error) || "无法连接服务器"}`; }
        }
      } catch (err) {
        if (stEl) { stEl.style.color = "#dc2626"; stEl.textContent = `✕ 上报异常：${err?.message || "未知错误"}`; }
      } finally {
        btn.disabled = false;
      }
    });
  }
}

const VERIFIED_FOLLOW_ACCOUNTS_KEY = "ctb988_verified_follow_accounts";
function loadVerifiedFollowAccounts() {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(VERIFIED_FOLLOW_ACCOUNTS_KEY) : null;
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr.filter(x => typeof x === "string" && x.includes("\n")) : []);
  } catch (_) {
    return new Set();
  }
}
function rememberVerifiedFollowAccount(sourceKey) {
  if (!sourceKey || !sourceKey.includes("\n")) return;
  try {
    const set = loadVerifiedFollowAccounts();
    if (set.has(sourceKey)) return;
    set.add(sourceKey);
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(VERIFIED_FOLLOW_ACCOUNTS_KEY, JSON.stringify([...set]));
    }
  } catch (_) {}
}
function forgetVerifiedFollowAccount(sourceKey) {
  if (!sourceKey) return;
  try {
    const set = loadVerifiedFollowAccounts();
    if (!set.delete(sourceKey)) return;
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(VERIFIED_FOLLOW_ACCOUNTS_KEY, JSON.stringify([...set]));
    }
  } catch (_) {}
}

let startupFollowPreloginScheduled = false;
let startupFollowPreloginTimer = null;
function scheduleStartupFollowPrelogin() {
  if (startupFollowPreloginScheduled || startupLoginWarmupStarted) return;
  startupFollowPreloginScheduled = true;
  startupFollowPreloginTimer = setTimeout(async () => {
    startupFollowPreloginTimer = null;
    if (startupLoginWarmupStarted) return;
    if (!window.ctb988 || typeof window.ctb988.verifyFollowLogin !== "function") return;
    const verified = loadVerifiedFollowAccounts();
    if (verified.size === 0) return;
    startupLoginWarmupStarted = true;
    const seen = new Set();
    const entries = Object.entries(planConfigs || {});
    for (const [planName, cfg] of entries) {
      if (!cfg || !cfg.followAccount) continue;
      const username = String(cfg.followAccount).trim();
      const url = String(cfg.followUrl || "https://www.ctb288.net").trim();
      const sourceKey = pnlAccountKey({ followUrl: url, followAccount: username });
      let legacyKey = "";
      try { legacyKey = `${new URL(url).origin}\n${username}`; } catch (_) {}
      if (!sourceKey || (!verified.has(sourceKey) && (!legacyKey || !verified.has(legacyKey))) || seen.has(sourceKey)) continue;
      if (accountFollowPnlCache.get(sourceKey)?.state === "current") continue;
      const login = typeof savedFollowLogin === "function" ? savedFollowLogin(username, planName, url) : null;
      const password = login?.password || String(cfg.followPwd || "").trim();
      const pin = login?.pin || String(cfg.followPin || "").trim();
      if (!password) continue;
      seen.add(sourceKey);
      try {
        Promise.resolve(window.ctb988.verifyFollowLogin({
          planName,
          url,
          username,
          password,
          pin,
          forceRefresh: false,
          silent: true,
        })).then((res) => {
          if (res?.ok) {
            loggedInFollowAccounts.add(sourceKey);
            rememberVerifiedFollowAccount(sourceKey);
          } else if (["password_incorrect", "pin_rejected", "auth_rejected"].includes(String(res?.error || ""))) {
            loggedInFollowAccounts.delete(sourceKey);
            forgetVerifiedFollowAccount(sourceKey);
          }
        }).catch(() => {});
      } catch (_) {}
    }
  }, 2500);
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      initRealBetModeToggle();
      initFaultLogUploadControls();
      if (typeof initFollowDeduplicationFromDb === "function") {
        initFollowDeduplicationFromDb();
      }
      scheduleStartupFollowPrelogin();
    });
  } else {
    initRealBetModeToggle();
    initFaultLogUploadControls();
    if (typeof initFollowDeduplicationFromDb === "function") {
      initFollowDeduplicationFromDb();
    }
    scheduleStartupFollowPrelogin();
  }
}
