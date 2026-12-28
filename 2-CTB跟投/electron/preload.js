const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("ctb988", {
  clientRole: process.argv.includes("--ctb988-shared-client") ? "shared" : "full",
  sharingStatus: () => ipcRenderer.invoke("sharing:status"),
  sharingSavedLogin: () => ipcRenderer.invoke("sharing:saved-login"),
  sharingConnect: params => ipcRenderer.invoke("sharing:connect", params),
  sharingChangePassword: params => ipcRenderer.invoke("sharing:change-password", params),
  sharingDisconnect: () => ipcRenderer.invoke("sharing:disconnect"),
  sharingViewRecords: id => ipcRenderer.invoke("sharing:view-records", id),
  onSharingState: callback => { const fn = (_event, state) => callback(state); ipcRenderer.on("sharing:state", fn); return () => ipcRenderer.removeListener("sharing:state", fn); },
  loadCredentials: () => ipcRenderer.invoke("credentials:load"),
  runFlow: (request) => ipcRenderer.invoke("flow:run", request),
  stopFlow: () => ipcRenderer.invoke("flow:stop"),
  checkUrlValidity: (url) => ipcRenderer.invoke("network:check-url", url),
  openChromeWorkflow: (params) => ipcRenderer.invoke("chrome:open-workflow", params),
  startBackgroundLogin: (params) => ipcRenderer.invoke("follow:start-background-login", params),
  pausePlanSession: (params) => ipcRenderer.invoke("follow:pause-session", params),
  getDebugMode: () => ipcRenderer.invoke("debug:get-mode"),
  setDebugMode: (enabled) => ipcRenderer.invoke("debug:set-mode", enabled),
  saveDebugCredential: (credential) => ipcRenderer.invoke("debug:save-credential", credential),
  getDebugCredentials: () => ipcRenderer.invoke("debug:get-credentials"),
  savePlanConfigs: (plans, mutation) => ipcRenderer.invoke("plans:save", plans, mutation),
  loadPlanConfigs: () => ipcRenderer.invoke("plans:load"),
  fetchSubaccountMembers: (params) => ipcRenderer.invoke("subaccount:fetch-members", params),
  startMemberHistory: (params) => ipcRenderer.invoke("subaccount:start-member-history", params),
  verifyFollowLogin: (params) => ipcRenderer.invoke("follow:verify-login", params),
  cancelLoginVerification: (params) => ipcRenderer.invoke("auth:cancel-verification", params),
  fetchFollowPnl: (params) => ipcRenderer.invoke("follow:fetch-pnl", params),
  readAccountLimits: (params) => ipcRenderer.invoke("follow:read-account-limits", params),
  readFollowDisplay: (params) => ipcRenderer.invoke("follow:read-display", params),
  submitFollowOrder: (params) => ipcRenderer.invoke("follow:submit-order", params),
  startRealFollowing: (params) => ipcRenderer.invoke("follow:start-plan", params),
  pauseRealFollowing: (params) => ipcRenderer.invoke("follow:pause-plan", params),
  pauseAllFollowing: () => ipcRenderer.invoke("follow:pause-all"),
  getRealBetMode: () => ipcRenderer.invoke("settings:get-real-bet-mode"),
  setRealBetMode: (enabled) => ipcRenderer.invoke("settings:set-real-bet-mode", enabled),
  recordFollowOrder: (params) => ipcRenderer.invoke("db:record-follow-order", params),
  loadTodayFollowOrders: (params) => ipcRenderer.invoke("db:load-today-follow-orders", params),
  speakText: (payload) => ipcRenderer.invoke("follow:speak-text", payload),
  appendUiLog: (payload) => ipcRenderer.invoke("app:ui-log", payload),
  setActivePlan: (planName) => ipcRenderer.invoke("app:set-active-plan", { planName }),
  getAutoPrewarm: () => ipcRenderer.invoke("app:get-auto-prewarm"),
  setAutoPrewarm: (enabled) => ipcRenderer.invoke("app:set-auto-prewarm", enabled),
  getPrewarmStatus: () => ipcRenderer.invoke("app:get-prewarm-status"),
  getUpdateInfo: () => ipcRenderer.invoke("app:get-update-info"),
  checkUpdateNow: () => ipcRenderer.invoke("app:check-update"),
  uploadFaultLogs: (payload) => ipcRenderer.invoke("app:upload-logs", payload),
  windowControls: {
    minimize: () => ipcRenderer.invoke("window:minimize"),
    toggleMaximize: () => ipcRenderer.invoke("window:toggle-maximize"),
    close: () => ipcRenderer.invoke("window:close"),
  },
  onFlowEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("flow:event", listener);
    return () => ipcRenderer.removeListener("flow:event", listener);
  },
  onSessionEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("follow:session-event", listener);
    return () => ipcRenderer.removeListener("follow:session-event", listener);
  },
});
