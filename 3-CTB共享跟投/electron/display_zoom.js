"use strict";

const fs = require("node:fs");
const path = require("node:path");

const MIN_ZOOM = 0.75;
const MAX_ZOOM = 1.75;
const ZOOM_STEP = 0.05;

function clampZoom(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 1.0;
  return Math.round(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, num)) * 100) / 100;
}

function computeAutoZoomFactor(display) {
  const work = display && display.workAreaSize ? display.workAreaSize : null;
  if (!work) return 1.0;
  const width = Number(work.width) || 0;
  const height = Number(work.height) || 0;
  const scaleFactor = Number(display.scaleFactor) || 1;
  if (width >= 3000 || height >= 1800) return 1.4;
  if (width >= 2400 || height >= 1350) return 1.25;
  if (width >= 1800 || height >= 1000) return 1.12;
  if (scaleFactor <= 1 && (width <= 1366 || height <= 768)) return 0.95;
  return 1.05;
}

function loadSavedZoom(storageFile) {
  if (!storageFile) return null;
  try {
    if (!fs.existsSync(storageFile)) return null;
    const raw = JSON.parse(fs.readFileSync(storageFile, "utf8"));
    if (raw && raw.mode === "manual" && Number.isFinite(Number(raw.factor))) {
      return clampZoom(raw.factor);
    }
  } catch (_) {}
  return null;
}

function saveZoomPreference(storageFile, factor) {
  if (!storageFile) return;
  try {
    fs.mkdirSync(path.dirname(storageFile), { recursive: true });
    const payload = factor === null
      ? { mode: "auto", factor: null }
      : { mode: "manual", factor: clampZoom(factor) };
    fs.writeFileSync(storageFile, JSON.stringify(payload, null, 2), "utf8");
  } catch (_) {}
}

function getWindowDisplay(win, screen) {
  if (!screen) return null;
  try {
    if (win && !win.isDestroyed() && typeof win.getBounds === "function" && typeof screen.getDisplayMatching === "function") {
      return screen.getDisplayMatching(win.getBounds());
    }
  } catch (_) {}
  try {
    if (typeof screen.getPrimaryDisplay === "function") {
      return screen.getPrimaryDisplay();
    }
  } catch (_) {}
  return null;
}

function attachAdaptiveZoom(win, { screen, storageFile } = {}) {
  if (!win || !win.webContents || typeof win.webContents.setZoomFactor !== "function") return null;
  let manualZoom = loadSavedZoom(storageFile);
  let lastDisplayId = null;

  const applyZoom = (factor) => {
    if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed?.()) return 1.0;
    const next = clampZoom(factor);
    try { win.webContents.setZoomFactor(next); } catch (_) {}
    return next;
  };

  const applyCurrent = () => {
    const display = getWindowDisplay(win, screen);
    if (display && display.id !== undefined) lastDisplayId = display.id;
    const factor = manualZoom !== null ? manualZoom : computeAutoZoomFactor(display);
    return applyZoom(factor);
  };

  win.webContents.on("dom-ready", applyCurrent);
  win.webContents.on("did-finish-load", applyCurrent);
  win.on("moved", () => {
    if (manualZoom !== null) return;
    const display = getWindowDisplay(win, screen);
    if (display && display.id !== undefined && display.id !== lastDisplayId) {
      applyCurrent();
    }
  });

  win.webContents.on("before-input-event", (event, input) => {
    if (!input || input.type !== "keyDown") return;
    if (!(input.control || input.meta) || input.alt) return;
    const key = String(input.key || "");
    const code = String(input.code || "");
    const isZoomIn = key === "+" || key === "=" || code === "Equal" || code === "NumpadAdd";
    const isZoomOut = key === "-" || key === "_" || code === "Minus" || code === "NumpadSubtract";
    const isZoomReset = key === "0" || code === "Digit0" || code === "Numpad0";
    if (!isZoomIn && !isZoomOut && !isZoomReset) return;
    event.preventDefault();
    if (isZoomReset) {
      manualZoom = null;
      saveZoomPreference(storageFile, null);
      applyCurrent();
      return;
    }
    const base = manualZoom !== null ? manualZoom : computeAutoZoomFactor(getWindowDisplay(win, screen));
    manualZoom = clampZoom(base + (isZoomIn ? ZOOM_STEP : -ZOOM_STEP));
    saveZoomPreference(storageFile, manualZoom);
    applyZoom(manualZoom);
  });

  return { applyCurrent, getManualZoom: () => manualZoom };
}

module.exports = {
  MIN_ZOOM,
  MAX_ZOOM,
  ZOOM_STEP,
  clampZoom,
  computeAutoZoomFactor,
  loadSavedZoom,
  saveZoomPreference,
  attachAdaptiveZoom,
};
