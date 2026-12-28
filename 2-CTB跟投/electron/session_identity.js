"use strict";
const fs = require("node:fs");
const KNOWN_CTB_APEXES = new Set(["ctbwp.com", "ctb988.com", "ctb288.net"]);
const DEFAULT_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36";
function validUserAgent(value) {
  return typeof value === "string" && value.length >= 20 && value.length <= 512 && !/[^\x20-\x7e]/.test(value);
}
function sameSiteOrigin(originA, originB) {
  if (!originA || !originB) return false;
  if (originA === originB) return true;
  try {
    const a = new URL(originA);
    const b = new URL(originB);
    if (a.protocol !== b.protocol || (a.port || "") !== (b.port || "")) return false;
    const bareA = a.hostname.toLowerCase().replace(/^www\./, "");
    const bareB = b.hostname.toLowerCase().replace(/^www\./, "");
    return Boolean(bareA && bareA === bareB && KNOWN_CTB_APEXES.has(bareA));
  } catch (_) {
    return false;
  }
}
function readSessionUserAgent(file, targetUrl) {
  try {
    const origin = new URL(targetUrl).origin;
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const profile = data.ctb988Transport;
    return sameSiteOrigin(profile?.origin, origin) && validUserAgent(profile.userAgent) ? profile.userAgent : undefined;
  } catch (_) { return undefined; }
}
module.exports = { readSessionUserAgent, validUserAgent, DEFAULT_USER_AGENT };
