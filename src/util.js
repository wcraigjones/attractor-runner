import fs from "node:fs";
import path from "node:path";

export const STATUS = {
  SUCCESS: "success",
  PARTIAL_SUCCESS: "partial_success",
  RETRY: "retry",
  FAIL: "fail",
  SKIPPED: "skipped",
};

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function writeText(filePath, text) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, text, "utf8");
}

export function readText(filePath) {
  return fs.readFileSync(filePath, "utf8");
}

export function writeJson(filePath, value) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function readJson(filePath) {
  return JSON.parse(readText(filePath));
}

export function fileExists(filePath) {
  return fs.existsSync(filePath);
}

export function nowIso() {
  return new Date().toISOString();
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseDurationMs(value, fallbackMs = undefined) {
  if (value === undefined || value === null || value === "") {
    return fallbackMs;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.trunc(value));
  }

  const raw = String(value).trim();
  if (/^-?\d+$/.test(raw)) {
    return Math.max(0, Number.parseInt(raw, 10));
  }

  const match = raw.match(/^(-?\d+)(ms|s|m|h|d)$/i);
  if (!match) {
    return fallbackMs;
  }

  const amount = Number.parseInt(match[1], 10);
  const unit = match[2].toLowerCase();

  const multiplier = unit === "ms"
    ? 1
    : unit === "s"
      ? 1000
      : unit === "m"
        ? 60_000
        : unit === "h"
          ? 3_600_000
          : 86_400_000;

  return Math.max(0, amount * multiplier);
}

export function toInt(value, fallback = 0) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (value === undefined || value === null) return fallback;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function toBool(value, fallback = false) {
  if (typeof value === "boolean") return value;
  if (value === undefined || value === null) return fallback;
  const lower = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "y", "on"].includes(lower)) return true;
  if (["0", "false", "no", "n", "off"].includes(lower)) return false;
  return fallback;
}

export function normalizeStatus(value, fallback = STATUS.FAIL) {
  if (!value) return fallback;
  const v = String(value).trim().toLowerCase();
  if (Object.values(STATUS).includes(v)) {
    return v;
  }
  if (v === "partial") return STATUS.PARTIAL_SUCCESS;
  return fallback;
}

export function truncateText(text, maxLength) {
  const s = String(text ?? "");
  if (s.length <= maxLength) return s;
  return s.slice(0, maxLength);
}

export function cloneObject(input) {
  return JSON.parse(JSON.stringify(input ?? {}));
}

export function setContextValue(context, key, value) {
  context[key] = value;
}

export function getContextValue(context, key) {
  if (Object.prototype.hasOwnProperty.call(context, key)) {
    return context[key];
  }
  return undefined;
}

export function mergeContextUpdates(context, updates = {}) {
  for (const [key, value] of Object.entries(updates)) {
    context[key] = value;
  }
}

export function expandGoal(prompt, graphGoal) {
  const base = String(prompt ?? "");
  if (!base.includes("$goal")) {
    return base;
  }
  return base.split("$goal").join(String(graphGoal ?? ""));
}

export function normalizeLabelForRouting(label) {
  const raw = String(label ?? "").trim().toLowerCase();
  if (!raw) return "";

  return raw
    .replace(/^\[[^\]]+\]\s*/, "")
    .replace(/^[a-z0-9]\)\s*/, "")
    .replace(/^[a-z0-9]\s*-\s*/, "")
    .trim();
}

export function projectContextForFidelity(context, fidelity) {
  const mode = String(fidelity ?? "").trim().toLowerCase();
  if (mode !== "truncate") {
    return cloneObject(context);
  }

  const projected = {};
  for (const [key, value] of Object.entries(context)) {
    if (typeof value === "string") {
      projected[key] = truncateText(value, 500);
    } else {
      projected[key] = value;
    }
  }
  return projected;
}

export function inferProviderFromModelId(modelId) {
  const id = String(modelId ?? "").toLowerCase();
  if (!id) return undefined;
  if (id.startsWith("claude")) return "anthropic";
  if (id.startsWith("gemini")) return "google";
  if (id.startsWith("gpt") || id.includes("codex") || id.startsWith("o1") || id.startsWith("o3")) return "openai";
  return undefined;
}

export function providerApiKeyPresent(provider, env) {
  switch (provider) {
    case "openai":
      return Boolean(env.OPENAI_API_KEY);
    case "anthropic":
      return Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_OAUTH_TOKEN);
    case "google":
      return Boolean(env.GEMINI_API_KEY);
    case "openrouter":
      return Boolean(env.OPENROUTER_API_KEY);
    default:
      return false;
  }
}
