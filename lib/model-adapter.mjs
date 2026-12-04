import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ADAPTER_MARKER_PREFIX = "[model-adapter:";

const BUILTIN_FAMILY_RULES = [
  { family: "deepseek", re: /deepseek|(?:^|[/:_-])ds[-_.]?\d/i },
  { family: "claude", re: /claude|sonnet|opus|haiku/i },
  { family: "openai", re: /(?:^|[/:_-])(?:gpt[-_.]?|o1(?:[-_.]|$)|o3(?:[-_.]|$)|o4(?:[-_.]|$)|chatgpt)/i },
  { family: "glm", re: /(?:^|[/:_-])glm[-_.]?\d|chatglm/i },
  { family: "kimi", re: /kimi|moonshot/i },
  { family: "qwen", re: /qwen|qwq|(?:^|[/:_-])q(?:f|g)?model/i },
  { family: "minimax", re: /minimax|abab/i },
  { family: "hunyuan", re: /hunyuan|(?:^|[/:_-])hy\d|sensenova/i }
];

const fileCache = new Map();
const configCache = new Map();

export function defaultAdaptersDir() {
  if (process.env.AZURE_MODEL_ADAPTERS_DIR) {
    return path.resolve(process.env.AZURE_MODEL_ADAPTERS_DIR);
  }
  const preferred = "D:\\AI\\Azure Dock\\Model Adapters";
  if (fs.existsSync(preferred)) return preferred;
  return path.join(process.env.USERPROFILE || os.homedir(), ".gemini", "model-adapters");
}

function readCachedText(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const cached = fileCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.text;
    }
    const text = fs.readFileSync(filePath, "utf8").trim();
    fileCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, text });
    return text;
  } catch {
    return "";
  }
}

export function readAdapterConfig(dir = defaultAdaptersDir()) {
  const cfgPath = path.join(dir, "config.json");
  const fallback = { enabled: true, disabledFamilies: [], extraRules: [] };
  try {
    const stat = fs.statSync(cfgPath);
    const cached = configCache.get(cfgPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.data;
    }
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const data = {
      enabled: parsed?.enabled !== false,
      disabledFamilies: Array.isArray(parsed?.disabledFamilies)
        ? parsed.disabledFamilies.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean)
        : [],
      extraRules: Array.isArray(parsed?.extraRules) ? parsed.extraRules : []
    };
    configCache.set(cfgPath, { mtimeMs: stat.mtimeMs, size: stat.size, data });
    return data;
  } catch {
    return configCache.get(cfgPath)?.data || fallback;
  }
}

function matchExtraRule(modelLower, rule) {
  if (!rule || typeof rule !== "object") return "";
  const family = String(rule.family || "").trim().toLowerCase();
  const match = String(rule.match || "").trim();
  if (!family || !match) return "";
  if (match.startsWith("/") && match.lastIndexOf("/") > 0) {
    const last = match.lastIndexOf("/");
    const body = match.slice(1, last);
    const flags = match.slice(last + 1) || "i";
    try {
      if (new RegExp(body, flags).test(modelLower)) return family;
    } catch {
      return "";
    }
    return "";
  }
  return modelLower.includes(match.toLowerCase()) ? family : "";
}

export function resolveModelFamily(modelName, extraRules = []) {
  const m = String(modelName || "").trim();
  if (!m) return "";
  const lower = m.toLowerCase();
  if (Array.isArray(extraRules)) {
    for (const rule of extraRules) {
      const hit = matchExtraRule(lower, rule);
      if (hit) return hit;
    }
  }
  for (const item of BUILTIN_FAMILY_RULES) {
    if (item.re.test(lower)) return item.family;
  }
  return "";
}

export function loadModelAdapter(modelName, options = {}) {
  const dir = options.dir ? path.resolve(options.dir) : defaultAdaptersDir();
  const cfg = readAdapterConfig(dir);
  if (!cfg.enabled) {
    return { family: "", marker: "", text: "", filePath: "" };
  }
  const family = resolveModelFamily(modelName, cfg.extraRules);
  if (!family || cfg.disabledFamilies.includes(family)) {
    return { family: "", marker: "", text: "", filePath: "" };
  }
  const safeFamily = family.replace(/[^a-z0-9._-]/gi, "");
  if (!safeFamily) {
    return { family: "", marker: "", text: "", filePath: "" };
  }
  const filePath = path.join(dir, `${safeFamily}.md`);
  const text = readCachedText(filePath);
  if (!text) {
    return { family: safeFamily, marker: "", text: "", filePath };
  }
  return {
    family: safeFamily,
    marker: `${ADAPTER_MARKER_PREFIX}${safeFamily}]`,
    text,
    filePath
  };
}

export function applyModelAdapterToSystem(systemText, modelName, options = {}) {
  const base = String(systemText || "");
  if (base.includes(ADAPTER_MARKER_PREFIX)) return base;
  const loaded = loadModelAdapter(modelName, options);
  if (!loaded.text) return base;
  const block = `${loaded.marker}\n${loaded.text}`;
  return base.trim() ? `${base.trimEnd()}\n\n${block}` : block;
}

export function applyModelAdapterToMessages(messages, modelName, options = {}) {
  if (!Array.isArray(messages)) return messages;
  const loaded = loadModelAdapter(modelName, options);
  if (!loaded.text) return messages;
  const block = `${loaded.marker}\n${loaded.text}`;

  const sysIdx = messages.findIndex((m) => m && m.role === "system");
  if (sysIdx === -1) {
    return [{ role: "system", content: block }, ...messages];
  }

  const target = messages[sysIdx];
  if (typeof target.content === "string") {
    if (target.content.includes(ADAPTER_MARKER_PREFIX)) return messages;
    const next = messages.slice();
    next[sysIdx] = {
      ...target,
      content: target.content.trim() ? `${target.content.trimEnd()}\n\n${block}` : block
    };
    return next;
  }

  if (Array.isArray(target.content)) {
    const already = target.content.some(
      (part) => part && typeof part.text === "string" && part.text.includes(ADAPTER_MARKER_PREFIX)
    );
    if (already) return messages;
    const next = messages.slice();
    next[sysIdx] = {
      ...target,
      content: [...target.content, { type: "text", text: `\n\n${block}` }]
    };
    return next;
  }

  return messages;
}

export function clearModelAdapterCache() {
  fileCache.clear();
  configCache.clear();
}
