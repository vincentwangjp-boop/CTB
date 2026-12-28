"use strict";
const { StringDecoder } = require("node:string_decoder");

// Parse only fixed window outcomes. Never forward raw child output to the UI.
function waitForForegroundWindow(child, { mode, planName, timeoutMs = 55000, onReady = () => {} }) {
  return new Promise((resolve) => {
    const decoder = new StringDecoder("utf8");
    let buffer = "", finished = false;
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.removeListener("data", read);
      child.removeListener("error", failed);
      child.removeListener("close", closed);
    };
    const finish = (result) => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve(result);
    };
    const failed = () => finish({ ok: false, error: "spawn_error" });
    const closed = () => {
      read(Buffer.from("\n"));
      finish({ ok: false, error: "page_unavailable" });
    };
    const reasons = new Set(["view_ready", "login_required", "site_shield", "navigation_failed"]);
    const read = (chunk) => {
      buffer += decoder.write(chunk);
      let boundary;
      while ((boundary = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, boundary).replace(/\r$/, "");
        buffer = buffer.slice(boundary + 1);
        const prefix = `SESSION_EVENT:window_opened:${mode}:${planName}:`;
        if (line.startsWith(prefix)) {
          const reason = line.slice(prefix.length);
          if (!reasons.has(reason)) continue;
          onReady();
          finish({ ok: true, windowOpened: true, reason });
          return;
        }
      }
      if (buffer.length > 8192) buffer = "";
    };
    const timer = setTimeout(() => finish({ ok: false, error: "window_open_timeout" }), timeoutMs);
    child.stdout?.on("data", read);
    child.stdout?.on("error", failed);
    child.once("error", failed);
    child.once("close", closed);
  });
}
module.exports = { waitForForegroundWindow };
