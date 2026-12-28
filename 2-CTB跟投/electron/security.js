const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const SECRET_KEYS = Object.freeze([
  "CTB988_USERNAME",
  "CTB988_PASSWORD",
  "CTB988_PIN",
]);
const SAFE_LOG_FIELDS = new Set([
  "stage",
  "page",
  "exception",
  "status",
  "state",
  "phase",
  "pid",
  "duration_ms",
  "events",
  "stdout_bytes",
  "stderr_bytes",
  "frames",
  "ocr_lines",
  "visible_tables",
  "visible_form_fields",
  "scrolled_frames",
  "scroll_captures",
  "attempt",
  "bytes",
  "width",
  "height",
  "direct_targets",
  "red_regions",
  "confirmed_targets",
]);

function parseEnvValue(raw) {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(["\\n])/g, (_match, character) => {
      if (character === "n") return "\n";
      return character;
    });
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1);
  }
  return value.replace(/\s+#.*$/, "").trim();
}

function loadCredentials(envPath, fsModule = fs) {
  const values = Object.fromEntries(SECRET_KEYS.map((key) => [key, ""]));
  if (!fsModule.existsSync(envPath)) return values;
  const content = fsModule.readFileSync(envPath, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(
      /^\s*(CTB988_USERNAME|CTB988_PASSWORD|CTB988_PIN)\s*=\s*(.*)$/,
    );
    if (match) values[match[1]] = parseEnvValue(match[2]);
  }
  return values;
}

function validateCredentials(values) {
  const username = typeof values.username === "string" ? values.username.trim() : "";
  const password = typeof values.password === "string" ? values.password : "";
  const pin = typeof values.pin === "string" ? values.pin.trim() : "";
  if (!username || !password || !pin) throw new Error("missing_credentials");
  if (!/^\d+$/.test(pin) || new Set(pin).size !== 1) {
    throw new Error("invalid_pin");
  }
  return { username, password, pin };
}

function buildCredentialValues(request) {
  return {
    username: request.username,
    password: request.password,
    pin: request.pin,
  };
}

function encodeEnvValue(value) {
  return `"${String(value)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")}"`;
}

function saveCredentials(envPath, values, fsModule = fs) {
  const normalized = validateCredentials(values);
  const existing = fsModule.existsSync(envPath)
    ? fsModule.readFileSync(envPath, "utf8")
    : "";
  const lines = existing ? existing.split(/\r?\n/) : [];
  const seen = new Set();
  const envValues = {
    CTB988_USERNAME: normalized.username,
    CTB988_PASSWORD: normalized.password,
    CTB988_PIN: normalized.pin,
  };
  const updated = lines.map((line) => {
    const match = line.match(/^(\s*)(CTB988_USERNAME|CTB988_PASSWORD|CTB988_PIN)(\s*=).*$/);
    if (!match) return line;
    const key = match[2];
    seen.add(key);
    return `${match[1]}${key}${match[3]}${encodeEnvValue(envValues[key])}`;
  });
  for (const key of SECRET_KEYS) {
    if (!seen.has(key)) updated.push(`${key}=${encodeEnvValue(envValues[key])}`);
  }

  const temporaryPath = path.join(
    path.dirname(envPath),
    `.${path.basename(envPath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  const content = updated.join("\n").replace(/\n+$/, "\n");
  try {
    fsModule.writeFileSync(temporaryPath, content, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    fsModule.chmodSync(temporaryPath, 0o600);
    fsModule.renameSync(temporaryPath, envPath);
    fsModule.chmodSync(envPath, 0o600);
  } catch (error) {
    try {
      if (fsModule.existsSync(temporaryPath)) fsModule.unlinkSync(temporaryPath);
    } catch (_) {
      // Preserve the original failure without exposing filesystem details.
    }
    throw error;
  }
}

function createDeveloperLogger({ enabled = false, directory, fsModule = fs, clock = () => new Date() }) {
  let logPath = null;

  function setEnabled(nextEnabled) {
    if (!nextEnabled) {
      logPath = null;
      return;
    }
    if (logPath) return;
    fsModule.mkdirSync(directory, { recursive: true });
    const stamp = clock().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
    logPath = path.join(
      directory,
      `gui-${stamp}-${crypto.randomBytes(4).toString("hex")}.log`,
    );
    fsModule.writeFileSync(logPath, "", { encoding: "utf8", mode: 0o600, flag: "wx" });
    fsModule.chmodSync(logPath, 0o600);
  }

  function log(event, fields = {}) {
    if (!logPath) return;
    const suffix = Object.entries(fields)
      .filter(([key, value]) => SAFE_LOG_FIELDS.has(key) && value !== undefined)
      .map(([key, value]) => `${key}=${String(value).replace(/\s+/g, "_")}`)
      .join(" ");
    fsModule.appendFileSync(
      logPath,
      `${clock().toISOString()} event=${event}${suffix ? ` ${suffix}` : ""}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  }

  setEnabled(enabled);
  return {
    setEnabled,
    log,
    getLogPath: () => logPath,
  };
}

module.exports = {
  buildCredentialValues,
  SECRET_KEYS,
  createDeveloperLogger,
  loadCredentials,
  parseEnvValue,
  saveCredentials,
  validateCredentials,
};
