import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { writeJsonAtomic, readJsonSafe, withFileLock } from "./fs-atomic.mjs";
import { normalizeStabilityTier, normalizeComplianceTag } from "./response-guard.mjs";
import {
  normalizeReasoningEffort,
  normalizeModelReasoningEffortMap,
  normalizeUpstreamModelReasoningMap
} from "./reasoning-effort.mjs";

export const PROVIDER_PRESETS = [
  {
    preset: "deepseek",
    name: "DeepSeek",
    tag: "官方",
    protocol: "openai",
    baseUrl: "https://api.deepseek.com/v1",
    models: ["deepseek-chat", "deepseek-reasoner"],
    defaultModel: "deepseek-chat"
  },
  {
    preset: "local-gateway",
    name: "本地聚合网关",
    tag: "本地聚合",
    protocol: "openai",
    baseUrl: "http://127.0.0.1:18899/v1",
    models: [],
    defaultModel: ""
  },
  {
    preset: "openai-compat",
    name: "OpenAI 兼容渠道",
    tag: "自定义",
    protocol: "openai",
    baseUrl: "https://api.openai.com/v1",
    models: [],
    defaultModel: ""
  },
  {
    preset: "kimi",
    name: "Kimi / Moonshot",
    tag: "自定义",
    protocol: "openai",
    baseUrl: "https://api.moonshot.cn/v1",
    models: ["moonshot-v1-8k", "moonshot-v1-32k"],
    defaultModel: "moonshot-v1-32k"
  },
  {
    preset: "openrouter",
    name: "OpenRouter",
    tag: "自定义",
    protocol: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    models: [],
    defaultModel: ""
  },
  {
    preset: "anthropic",
    name: "Anthropic 兼容",
    tag: "自定义",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com",
    models: ["claude-sonnet-4-20250514"],
    defaultModel: "claude-sonnet-4-20250514"
  },
  {
    preset: "ollama",
    name: "Ollama 本地",
    tag: "本地",
    protocol: "openai",
    baseUrl: "http://127.0.0.1:11434/v1",
    models: [],
    defaultModel: ""
  }
];

export function resolveDataDir(overrideDir) {
  return (
    overrideDir ||
    process.env.EXTERNAL_ORCHESTRATOR_DATA_DIR ||
    path.join(os.homedir(), ".gemini", "external-orchestrator")
  );
}

export function maskApiKey(key) {
  const s = typeof key === "string" ? key.trim() : "";
  if (!s) return "";
  if (s.length > 10) {
    return `${s.slice(0, 4)}****${s.slice(-4)}`;
  }
  return "****";
}

export const BUILTIN_PROFILE_KEYS = ["default", "coder", "fast", "reasoner"];

const BUILTIN_PROFILE_DEFAULTS = {
  default: {
    label: "默认执行手",
    description: "通用均衡调度，适用于常规任务委派",
    defaultMode: "",
    reasoningEffort: "",
    systemPrompt: "",
    avoidWhen: [
      "单文件 15 行以内的局部微调",
      "强依赖当前主脑对话隐式上下文的快速确认",
      "一步即可直接回答的简短闲聊或事实问答"
    ],
    primary: "deepseek:deepseek-chat",
    fallbacks: []
  },
  coder: {
    label: "代码与文件修改",
    description: "代码编写、文件修改与多步工程任务",
    defaultMode: "",
    reasoningEffort: "",
    systemPrompt: "",
    avoidWhen: [
      "单处三五行以内的极小改字或改常量",
      "涉及删库、系统级关键配置或公开发布等不可逆高危操作"
    ],
    primary: "deepseek:deepseek-chat",
    fallbacks: []
  },
  fast: {
    label: "轻量快速处理",
    description: "快速阅读、摘要、翻译与轻量问答",
    defaultMode: "",
    reasoningEffort: "",
    systemPrompt: "",
    avoidWhen: [
      "只需要一句简短回复的普通对话",
      "需要多文件深度修改与复杂验证的工程任务"
    ],
    primary: "deepseek:deepseek-chat",
    fallbacks: []
  },
  reasoner: {
    label: "深度分析辅助",
    description: "复杂架构分析、深度排错与推理辅助",
    defaultMode: "",
    reasoningEffort: "",
    systemPrompt: "",
    avoidWhen: [
      "简单机械的批量文本替换或格式化",
      "一步就能看清的常规小改动"
    ],
    primary: "deepseek:deepseek-reasoner",
    fallbacks: ["deepseek:deepseek-chat"]
  }
};

function defaultConfig() {
  return {
    version: 1,
    providers: [
      {
        id: "deepseek",
        name: "DeepSeek",
        preset: "deepseek",
        tag: "官方",
        protocol: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "",
        enabled: true,
        models: ["deepseek-chat", "deepseek-reasoner"],
        defaultModel: "deepseek-chat",
        timeoutMs: 120000,
        headers: {},
        lastTest: null
      },
      {
        id: "local-gateway",
        name: "本地聚合网关",
        preset: "local-gateway",
        tag: "本地聚合",
        protocol: "openai",
        baseUrl: "http://127.0.0.1:18899/v1",
        apiKey: "",
        enabled: false,
        models: [],
        defaultModel: "",
        timeoutMs: 120000,
        headers: {},
        lastTest: null
      }
    ],
    routing: {
      defaultProfile: "default",
      profiles: JSON.parse(JSON.stringify(BUILTIN_PROFILE_DEFAULTS))
    },
    circuitBreaker: {
      enabled: true,
      failureThreshold: 3,
      cooldownSec: 60
    },
    worker: {
      enabled: true,
      defaultMode: "edit",
      defaultMaxSteps: 28,
      maxStepsLimit: 60,
      commandTimeoutMs: 60000,
      allowOutsideWorkspace: false,
      perTurnReinforce: true,
      resumeTtlSec: 900,
      enableSnapshots: true,
      loopDetectThreshold: 3,
      maxTokensPerRun: 0,
      maxWallSec: 0,
      autoFallbackOnAnomaly: true
    }
  };
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

const atomicWriteJson = (filePath, data) => writeJsonAtomic(filePath, data);

export const ACTIVE_RUN_LIMIT = 20;
export const ACTIVE_RUN_STEPS_LIMIT = 40;
export const STALE_RUNNING_IDLE_MS = 10 * 60 * 1000;

export function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
  } catch (err) {
    return err?.code === "EPERM";
  }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${n}/stat`, "utf8");
      const rp = stat.lastIndexOf(")");
      if (rp > 0) {
        const state = stat.slice(rp + 2, rp + 3);
        if (state === "Z" || state === "X") return false;
      }
    } catch {}
  }
  return true;
}

const ACTIVE_RUN_STATUSES = new Set(["running", "completed", "error", "max_steps_reached"]);
const HISTORY_STATUS_ALIASES = new Map([
  ["failed", "error"],
  ["loop_stopped", "max_steps_reached"],
  ["budget_stopped", "max_steps_reached"]
]);

function normalizePricing(raw, fallback = null) {
  const src = raw && typeof raw === "object" ? raw : (fallback && typeof fallback === "object" ? fallback : {});
  const inputPer1M = Number.isFinite(Number(src.inputPer1M)) ? Math.max(0, Number(src.inputPer1M)) : 0;
  const outputPer1M = Number.isFinite(Number(src.outputPer1M)) ? Math.max(0, Number(src.outputPer1M)) : 0;
  // 缓存命中输入单价（可选）：未填写时为 null，计价回退到 inputPer1M
  const cachedRaw = src.cachedInputPer1M;
  const cachedInputPer1M = cachedRaw !== undefined && cachedRaw !== null && cachedRaw !== "" && Number.isFinite(Number(cachedRaw))
    ? Math.max(0, Number(cachedRaw))
    : null;
  const currency = ["CNY", "USD"].includes(String(src.currency || "").toUpperCase())
    ? String(src.currency).toUpperCase()
    : "CNY";
  return { inputPer1M, outputPer1M, cachedInputPer1M, currency };
}

function normalizeAvoidWhen(raw, fallback = []) {
  const src = raw !== undefined ? raw : fallback;
  if (typeof src === "string") {
    return src.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 12);
  }
  if (Array.isArray(src)) {
    return src.map((s) => String(s || "").trim()).filter(Boolean).slice(0, 12);
  }
  return [];
}

function normalizeStringArray(list, limit = 80) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const s = String(item == null ? "" : item).trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= limit) break;
  }
  return out;
}

function normalizeStepsLog(list, limit = ACTIVE_RUN_STEPS_LIMIT) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const entry of list.slice(-limit)) {
    if (!entry || typeof entry !== "object") continue;
    out.push({
      step: Math.max(0, Number(entry.step) || 0),
      action: String(entry.action || "").slice(0, 200),
      tool: String(entry.tool || "").slice(0, 60),
      phase: String(entry.phase || "").slice(0, 20),
      ok: entry.ok === undefined || entry.ok === null ? null : Boolean(entry.ok),
      detail: String(entry.detail || "").slice(0, 400),
      at: Number(entry.at) || Date.now()
    });
  }
  return out;
}

function normalizeActiveStatus(status, fallback = "running") {
  const s = String(status || "").trim();
  if (ACTIVE_RUN_STATUSES.has(s)) return s;
  if (HISTORY_STATUS_ALIASES.has(s)) return HISTORY_STATUS_ALIASES.get(s);
  return fallback;
}

function normalizeActiveRun(input) {
  if (!input || typeof input !== "object") return null;
  const runId = String(input.runId || input.id || "").trim();
  if (!runId) return null;
  const startedAt = Number(input.startedAt) || Date.now();
  const updatedAt = Number(input.updatedAt) || Date.now();
  const finishedAt = input.finishedAt === null || input.finishedAt === undefined
    ? null
    : (Number(input.finishedAt) || null);
  const step = Math.max(0, Number(input.step) || 0);
  const maxSteps = Math.max(0, Number(input.maxSteps) || 0);
  const kind = input.kind === "generate" ? "generate" : "execute";
  const rawPid = Number(input.ownerPid);
  const ownerPid = Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null;
  return {
    runId,
    kind,
    status: normalizeActiveStatus(input.status),
    ownerPid,
    profile: String(input.profile || ""),
    profileLabel: String(input.profileLabel || ""),
    model: String(input.model || "").slice(0, 200),
    providerId: String(input.providerId || ""),
    providerName: String(input.providerName || ""),
    cwd: String(input.cwd || ""),
    mode: String(input.mode || ""),
    taskPreview: String(input.taskPreview || input.task || "").slice(0, 240),
    step,
    maxSteps,
    currentAction: String(input.currentAction || "").slice(0, 200),
    stepsLog: normalizeStepsLog(input.stepsLog),
    startedAt,
    updatedAt,
    finishedAt,
    durationMs: finishedAt ? Math.max(0, finishedAt - startedAt) : Math.max(0, updatedAt - startedAt),
    summary: String(input.summary || "").slice(0, 4000),
    modifiedFiles: normalizeStringArray(input.modifiedFiles),
    createdFiles: normalizeStringArray(input.createdFiles),
    error: String(input.error || "").slice(0, 1000)
  };
}

function slugifyId(name, existingIds) {
  const base = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || `provider-${crypto.randomBytes(3).toString("hex")}`;
  let candidate = base;
  let i = 2;
  while (existingIds.has(candidate)) {
    candidate = `${base}-${i++}`;
  }
  return candidate;
}

function normalizeModels(models) {
  if (!Array.isArray(models)) {
    if (typeof models === "string") {
      models = models.split(/[\n,]+/);
    } else {
      return [];
    }
  }
  const seen = new Set();
  const out = [];
  for (const item of models) {
    const id = String(item || "").trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export class OrchestratorStore {
  constructor(dataDir) {
    this.dataDir = resolveDataDir(dataDir);
    this.configPath = path.join(this.dataDir, "config.json");
    this.breakerPath = path.join(this.dataDir, "breaker-state.json");
    this.runsDir = path.join(this.dataDir, "runs");
    this.runsIndexPath = path.join(this.runsDir, "index.json");
    this.runsIndexLockPath = path.join(this.runsDir, "index.json.lock");
    this.activeRunsPath = path.join(this.dataDir, "active-runs.json");
    this.activeRunsLockPath = path.join(this.dataDir, "active-runs.json.lock");
    this.ensureInitialized();
  }

  ensureInitialized() {
    ensureDir(this.dataDir);
    ensureDir(this.runsDir);
    if (!fs.existsSync(this.configPath)) {
      atomicWriteJson(this.configPath, defaultConfig());
    }
    if (!fs.existsSync(this.runsIndexPath)) {
      atomicWriteJson(this.runsIndexPath, []);
    }
    if (!fs.existsSync(this.activeRunsPath)) {
      atomicWriteJson(this.activeRunsPath, []);
    }
  }

  readRawConfig() {
    const base = defaultConfig();
    const loaded = readJsonSafe(this.configPath, null);
    if (!loaded || typeof loaded !== "object") {
      // 仅在文件确实不存在（首次启动或损坏文件已被备份为 .corrupt.*.bak）时才落盘默认配置；
      // 暂时读不到（被占用）时直接返回默认值，绝不覆盖用户已有的渠道与密钥
      if (!fs.existsSync(this.configPath)) atomicWriteJson(this.configPath, base);
      return base;
    }
    const mergedProfiles = {};
    const rawProfiles = { ...base.routing.profiles, ...(loaded.routing?.profiles || {}) };
    for (const [k, v] of Object.entries(rawProfiles)) {
      if (!v || typeof v !== "object") continue;
      const b = BUILTIN_PROFILE_DEFAULTS[k] || {};
      mergedProfiles[k] = {
        label: String(v.label || b.label || k),
        description: String(v.description !== undefined ? v.description : (b.description || "")),
        defaultMode: ["readonly", "edit", "full"].includes(v.defaultMode) ? v.defaultMode : "",
        reasoningEffort: normalizeReasoningEffort(v.reasoningEffort !== undefined ? v.reasoningEffort : b.reasoningEffort),
        systemPrompt: String(v.systemPrompt || ""),
        avoidWhen: normalizeAvoidWhen(v.avoidWhen, b.avoidWhen || []),
        primary: String(v.primary !== undefined ? v.primary : (b.primary || "")).trim(),
        fallbacks: Array.isArray(v.fallbacks)
          ? v.fallbacks.map((x) => String(x || "").trim()).filter(Boolean)
          : (Array.isArray(b.fallbacks) ? [...b.fallbacks] : []),
        builtin: BUILTIN_PROFILE_KEYS.includes(k)
      };
    }
    const defProf = loaded.routing?.defaultProfile && mergedProfiles[loaded.routing.defaultProfile]
      ? loaded.routing.defaultProfile
      : base.routing.defaultProfile;
    const rawProviders = Array.isArray(loaded.providers) ? loaded.providers : base.providers;
    const providers = rawProviders.map((p) => {
      if (!p || typeof p !== "object") return p;
      return {
        ...p,
        defaultReasoningEffort: normalizeReasoningEffort(p.defaultReasoningEffort),
        modelReasoningEffort: normalizeModelReasoningEffortMap(p.modelReasoningEffort, p.models),
        upstreamModelReasoning: normalizeUpstreamModelReasoningMap(p.upstreamModelReasoning, p.models),
        stabilityTier: normalizeStabilityTier(p.stabilityTier, "standard"),
        complianceTag: normalizeComplianceTag(p.complianceTag, "balanced")
      };
    });
    return {
      version: loaded.version || 1,
      providers,
      routing: {
        defaultProfile: defProf,
        profiles: mergedProfiles
      },
      circuitBreaker: { ...base.circuitBreaker, ...(loaded.circuitBreaker || {}) },
      worker: { ...base.worker, ...(loaded.worker || {}) }
    };
  }

  getProfileLabel(profileKey, cfgOpt) {
    const key = String(profileKey || "").trim();
    if (!key) return "";
    const cfg = cfgOpt || this.readRawConfig();
    const prof = cfg?.routing?.profiles?.[key];
    if (prof && prof.label) return String(prof.label);
    if (BUILTIN_PROFILE_DEFAULTS[key]?.label) return BUILTIN_PROFILE_DEFAULTS[key].label;
    return key;
  }

  saveRawConfig(cfg) {
    atomicWriteJson(this.configPath, cfg);
  }

  getSanitizedProvider(p) {
    const { apiKey, headers, ...rest } = p;
    const safeHeaders = {};
    if (headers && typeof headers === "object") {
      for (const [k, v] of Object.entries(headers)) {
        if (/authorization|api[-_]?key|token|secret|cookie|password|x-key/i.test(k)) {
          safeHeaders[k] = maskApiKey(String(v || ""));
        } else {
          safeHeaders[k] = v;
        }
      }
    }
    return {
      ...rest,
      headers: safeHeaders,
      hasApiKey: Boolean(apiKey && String(apiKey).trim()),
      apiKeyMasked: maskApiKey(apiKey)
    };
  }

  getPublicConfig() {
    const cfg = this.readRawConfig();
    return {
      ...cfg,
      providers: cfg.providers.map((p) => this.getSanitizedProvider(p))
    };
  }

  getProviderWithSecret(providerId) {
    const cfg = this.readRawConfig();
    return cfg.providers.find((p) => p.id === providerId) || null;
  }

  upsertProvider(input) {
    if (!input || typeof input !== "object") {
      throw new Error("无效的渠道配置对象");
    }
    const name = String(input.name || "").trim();
    const protocol = input.protocol === "anthropic" ? "anthropic" : input.protocol === "openai" ? "openai" : null;
    const baseUrl = String(input.baseUrl || "").trim();
    if (!name) throw new Error("渠道名称不能为空");
    if (!protocol) throw new Error("协议类型必须为 openai 或 anthropic");
    if (!baseUrl) throw new Error("Base URL 不能为空");

    const cfg = this.readRawConfig();
    const existingIdx = input.id ? cfg.providers.findIndex((p) => p.id === input.id) : -1;
    const existing = existingIdx >= 0 ? cfg.providers[existingIdx] : null;

    const existingIds = new Set(cfg.providers.map((p) => p.id));
    let id;
    if (existing) {
      id = existing.id;
    } else if (input.id) {
      const customId = String(input.id).trim();
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(customId)) {
        throw new Error("渠道 ID 仅允许 1~64 位英文字母、数字、连字符(-)或下划线(_)");
      }
      id = customId;
    } else {
      id = slugifyId(name, existingIds);
    }

    let nextApiKey = existing ? existing.apiKey || "" : "";
    if (input.clearApiKey === true) {
      nextApiKey = "";
    } else if (typeof input.apiKey === "string") {
      const trimmed = input.apiKey.trim();
      if (trimmed && !trimmed.includes("****")) {
        nextApiKey = trimmed;
      }
    }

    const models = input.models !== undefined ? normalizeModels(input.models) : (existing?.models || []);
    let defaultModel = input.defaultModel !== undefined ? String(input.defaultModel || "").trim() : (existing?.defaultModel || "");
    if (models.length > 0 && (!defaultModel || !models.includes(defaultModel))) {
      defaultModel = models[0];
    }

    let headers = existing?.headers || {};
    if (input.headers !== undefined) {
      if (typeof input.headers === "string") {
        const raw = input.headers.trim();
        headers = raw ? JSON.parse(raw) : {};
      } else if (input.headers && typeof input.headers === "object" && !Array.isArray(input.headers)) {
        headers = input.headers;
      }
    }

    const timeoutMs = Number.isFinite(Number(input.timeoutMs))
      ? Math.max(5000, Math.min(600000, Number(input.timeoutMs)))
      : (existing?.timeoutMs || 120000);

    const record = {
      id,
      name,
      preset: String(input.preset ?? existing?.preset ?? "custom"),
      tag: String(input.tag ?? existing?.tag ?? "自定义").trim() || "自定义",
      protocol,
      baseUrl,
      apiKey: nextApiKey,
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing ? existing.enabled : true),
      models,
      defaultModel,
      defaultReasoningEffort: input.defaultReasoningEffort !== undefined
        ? normalizeReasoningEffort(input.defaultReasoningEffort)
        : normalizeReasoningEffort(existing?.defaultReasoningEffort),
      modelReasoningEffort: normalizeModelReasoningEffortMap(
        input.modelReasoningEffort !== undefined ? input.modelReasoningEffort : existing?.modelReasoningEffort,
        models
      ),
      upstreamModelReasoning: normalizeUpstreamModelReasoningMap(
        input.upstreamModelReasoning !== undefined ? input.upstreamModelReasoning : existing?.upstreamModelReasoning,
        models
      ),
      timeoutMs,
      headers,
      pricing: normalizePricing(input.pricing, existing?.pricing),
      stabilityTier: normalizeStabilityTier(input.stabilityTier, existing?.stabilityTier || "standard"),
      complianceTag: normalizeComplianceTag(input.complianceTag, existing?.complianceTag || "balanced"),
      lastTest: existing?.lastTest || null
    };
    // 可选的推理模型显式标记（续聊时是否保留 reasoning_content），编辑渠道时不丢失
    const reasoningFlag = typeof input.isReasoningModel === "boolean" ? input.isReasoningModel : existing?.isReasoningModel;
    if (typeof reasoningFlag === "boolean") record.isReasoningModel = reasoningFlag;
    const reasoningModels = Array.isArray(input.reasoningModels) ? input.reasoningModels : existing?.reasoningModels;
    if (Array.isArray(reasoningModels)) record.reasoningModels = normalizeStringArray(reasoningModels);

    if (existingIdx >= 0) {
      cfg.providers[existingIdx] = record;
    } else {
      cfg.providers.push(record);
    }
    this.saveRawConfig(cfg);
    return this.getSanitizedProvider(record);
  }

  deleteProvider(providerId) {
    const cfg = this.readRawConfig();
    const before = cfg.providers.length;
    cfg.providers = cfg.providers.filter((p) => p.id !== providerId);
    if (cfg.providers.length === before) {
      throw new Error(`未找到渠道：${providerId}`);
    }
    this.saveRawConfig(cfg);
    this.resetCircuit(providerId);
    return { deleted: true, id: providerId };
  }

  toggleProvider(providerId, enabled) {
    const cfg = this.readRawConfig();
    const p = cfg.providers.find((item) => item.id === providerId);
    if (!p) throw new Error(`未找到渠道：${providerId}`);
    p.enabled = enabled === undefined ? !p.enabled : Boolean(enabled);
    this.saveRawConfig(cfg);
    return this.getSanitizedProvider(p);
  }

  updateProviderTestResult(providerId, lastTest) {
    const cfg = this.readRawConfig();
    const p = cfg.providers.find((item) => item.id === providerId);
    if (!p) return null;
    p.lastTest = lastTest;
    this.saveRawConfig(cfg);
    return this.getSanitizedProvider(p);
  }

  updateRoutingAndSettings(payload) {
    const cfg = this.readRawConfig();
    if (payload.routing && typeof payload.routing === "object") {
      if (typeof payload.routing.defaultProfile === "string" && payload.routing.defaultProfile.trim()) {
        cfg.routing.defaultProfile = payload.routing.defaultProfile.trim();
      }
      if (payload.routing.profiles && typeof payload.routing.profiles === "object") {
        const nextProfiles = {};
        for (const [k, v] of Object.entries(payload.routing.profiles)) {
          if (!v || typeof v !== "object") continue;
          const prev = cfg.routing.profiles?.[k] || BUILTIN_PROFILE_DEFAULTS[k] || {};
          nextProfiles[k] = {
            label: String(v.label !== undefined ? v.label : (prev.label || k)).trim() || k,
            description: String(v.description !== undefined ? v.description : (prev.description || "")).trim(),
            defaultMode: v.defaultMode !== undefined
              ? (["readonly", "edit", "full"].includes(v.defaultMode) ? v.defaultMode : "")
              : (prev.defaultMode || ""),
            reasoningEffort: v.reasoningEffort !== undefined
              ? normalizeReasoningEffort(v.reasoningEffort)
              : normalizeReasoningEffort(prev.reasoningEffort),
            systemPrompt: String(v.systemPrompt !== undefined ? v.systemPrompt : (prev.systemPrompt || "")).trim(),
            avoidWhen: normalizeAvoidWhen(v.avoidWhen, prev.avoidWhen || []),
            primary: String(v.primary !== undefined ? v.primary : (prev.primary || "")).trim(),
            fallbacks: Array.isArray(v.fallbacks)
              ? v.fallbacks.map((x) => String(x || "").trim()).filter(Boolean)
              : (Array.isArray(prev.fallbacks) ? prev.fallbacks : []),
            builtin: BUILTIN_PROFILE_KEYS.includes(k)
          };
        }
        // 确保内置角色不会因局部提交而丢失
        for (const bk of BUILTIN_PROFILE_KEYS) {
          if (!nextProfiles[bk]) {
            nextProfiles[bk] = cfg.routing.profiles?.[bk] || { ...BUILTIN_PROFILE_DEFAULTS[bk], builtin: true };
          }
        }
        if (Object.keys(nextProfiles).length > 0) {
          cfg.routing.profiles = nextProfiles;
        }
        if (!cfg.routing.profiles[cfg.routing.defaultProfile]) {
          cfg.routing.defaultProfile = "default";
        }
      }
    }
    if (payload.circuitBreaker && typeof payload.circuitBreaker === "object") {
      const cb = payload.circuitBreaker;
      cfg.circuitBreaker = {
        enabled: cb.enabled !== undefined ? Boolean(cb.enabled) : cfg.circuitBreaker.enabled,
        failureThreshold: Number.isFinite(Number(cb.failureThreshold))
          ? Math.max(1, Math.min(20, Math.round(Number(cb.failureThreshold))))
          : cfg.circuitBreaker.failureThreshold,
        cooldownSec: Number.isFinite(Number(cb.cooldownSec))
          ? Math.max(5, Math.min(3600, Math.round(Number(cb.cooldownSec))))
          : cfg.circuitBreaker.cooldownSec
      };
    }
    if (payload.worker && typeof payload.worker === "object") {
      const w = payload.worker;
      const validModes = new Set(["readonly", "edit", "full"]);
      const maxStepsLimit = Number.isFinite(Number(w.maxStepsLimit))
        ? Math.max(5, Math.min(100, Math.round(Number(w.maxStepsLimit))))
        : cfg.worker.maxStepsLimit;
      const defaultMaxSteps = Number.isFinite(Number(w.defaultMaxSteps))
        ? Math.max(1, Math.min(maxStepsLimit, Math.round(Number(w.defaultMaxSteps))))
        : Math.min(cfg.worker.defaultMaxSteps, maxStepsLimit);
      cfg.worker = {
        ...cfg.worker,
        enabled: w.enabled !== undefined
          ? Boolean(w.enabled)
          : cfg.worker.enabled !== false,
        defaultMode: validModes.has(w.defaultMode) ? w.defaultMode : cfg.worker.defaultMode,
        defaultMaxSteps,
        maxStepsLimit,
        commandTimeoutMs: Number.isFinite(Number(w.commandTimeoutMs))
          ? Math.max(3000, Math.min(300000, Math.round(Number(w.commandTimeoutMs))))
          : cfg.worker.commandTimeoutMs,
        allowOutsideWorkspace: w.allowOutsideWorkspace !== undefined
          ? Boolean(w.allowOutsideWorkspace)
          : cfg.worker.allowOutsideWorkspace,
        perTurnReinforce: w.perTurnReinforce !== undefined
          ? Boolean(w.perTurnReinforce)
          : cfg.worker.perTurnReinforce !== false,
        resumeTtlSec: Number.isFinite(Number(w.resumeTtlSec))
          ? Math.max(60, Math.min(7200, Math.round(Number(w.resumeTtlSec))))
          : (cfg.worker.resumeTtlSec || 900),
        enableSnapshots: w.enableSnapshots !== undefined
          ? Boolean(w.enableSnapshots)
          : cfg.worker.enableSnapshots !== false,
        loopDetectThreshold: Number.isFinite(Number(w.loopDetectThreshold))
          ? Math.max(2, Math.min(8, Math.round(Number(w.loopDetectThreshold))))
          : (cfg.worker.loopDetectThreshold || 3),
        maxTokensPerRun: Number.isFinite(Number(w.maxTokensPerRun))
          ? Math.max(0, Math.round(Number(w.maxTokensPerRun)))
          : (cfg.worker.maxTokensPerRun || 0),
        maxWallSec: Number.isFinite(Number(w.maxWallSec))
          ? Math.max(0, Math.round(Number(w.maxWallSec)))
          : (cfg.worker.maxWallSec || 0),
        autoFallbackOnAnomaly: w.autoFallbackOnAnomaly !== undefined
          ? Boolean(w.autoFallbackOnAnomaly)
          : cfg.worker.autoFallbackOnAnomaly !== false
      };
    }
    this.saveRawConfig(cfg);
    return this.getPublicConfig();
  }

  isMasterEnabled() {
    const cfg = this.readRawConfig();
    return cfg.worker?.enabled !== false;
  }

  setMasterEnabled(enabled) {
    return this.updateRoutingAndSettings({
      worker: { enabled: Boolean(enabled) }
    });
  }

  upsertRoutingProfile(payload = {}) {
    const cfg = this.readRawConfig();
    const rawKey = String(payload.key || payload.id || "").trim();
    if (!rawKey) throw new Error("角色 ID 不能为空");
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(rawKey)) {
      throw new Error("角色 ID 仅允许 1~32 位英文字母、数字、连字符(-)或下划线(_)");
    }
    const prev = cfg.routing.profiles?.[rawKey] || BUILTIN_PROFILE_DEFAULTS[rawKey] || {};
    const label = String(payload.label !== undefined ? payload.label : (prev.label || rawKey)).trim() || rawKey;
    const description = String(payload.description !== undefined ? payload.description : (prev.description || "")).trim();
    const defaultMode = payload.defaultMode !== undefined
      ? (["readonly", "edit", "full"].includes(payload.defaultMode) ? payload.defaultMode : "")
      : (prev.defaultMode || "");
    const reasoningEffort = payload.reasoningEffort !== undefined
      ? normalizeReasoningEffort(payload.reasoningEffort)
      : normalizeReasoningEffort(prev.reasoningEffort);
    const systemPrompt = String(payload.systemPrompt !== undefined ? payload.systemPrompt : (prev.systemPrompt || "")).trim();
    const avoidWhen = normalizeAvoidWhen(payload.avoidWhen, prev.avoidWhen || []);
    const primary = String(payload.primary !== undefined ? payload.primary : (prev.primary || "")).trim();
    const fallbacks = Array.isArray(payload.fallbacks)
      ? payload.fallbacks.map((x) => String(x || "").trim()).filter(Boolean)
      : (Array.isArray(prev.fallbacks) ? prev.fallbacks : []);

    cfg.routing.profiles[rawKey] = {
      label,
      description,
      defaultMode,
      reasoningEffort,
      systemPrompt,
      avoidWhen,
      primary,
      fallbacks,
      builtin: BUILTIN_PROFILE_KEYS.includes(rawKey)
    };
    if (payload.setAsDefault === true) {
      cfg.routing.defaultProfile = rawKey;
    }
    this.saveRawConfig(cfg);
    return this.getPublicConfig();
  }

  deleteRoutingProfile(profileKey) {
    const key = String(profileKey || "").trim();
    if (!key) throw new Error("缺少角色 ID");
    if (BUILTIN_PROFILE_KEYS.includes(key)) {
      throw new Error(`内置角色 "${key}" 不可删除（可编辑其名称、模型与设定）`);
    }
    const cfg = this.readRawConfig();
    if (!cfg.routing.profiles?.[key]) {
      throw new Error(`未找到调度角色：${key}`);
    }
    delete cfg.routing.profiles[key];
    if (cfg.routing.defaultProfile === key) {
      cfg.routing.defaultProfile = "default";
    }
    this.saveRawConfig(cfg);
    return this.getPublicConfig();
  }

  getBreakerStates() {
    const raw = readJsonSafe(this.breakerPath, {});
    const now = Date.now();
    const out = {};
    for (const [providerId, entry] of Object.entries(raw || {})) {
      if (!entry || typeof entry !== "object") continue;
      const openUntil = Number(entry.openUntil || 0);
      out[providerId] = {
        consecutiveFailures: Number(entry.consecutiveFailures || 0),
        lastFailureAt: entry.lastFailureAt || null,
        openUntil: openUntil || null,
        isOpen: openUntil > now,
        remainingSec: openUntil > now ? Math.ceil((openUntil - now) / 1000) : 0,
        lastError: entry.lastError || ""
      };
    }
    return out;
  }

  isCircuitOpen(providerId) {
    const cfg = this.readRawConfig();
    if (!cfg.circuitBreaker.enabled) return false;
    const raw = readJsonSafe(this.breakerPath, {});
    const entry = raw?.[providerId];
    if (!entry) return false;
    return Number(entry.openUntil || 0) > Date.now();
  }

  recordSuccess(providerId) {
    const raw = readJsonSafe(this.breakerPath, {});
    if (raw[providerId]) {
      delete raw[providerId];
      atomicWriteJson(this.breakerPath, raw);
    }
  }

  recordFailure(providerId, errorMsg) {
    const cfg = this.readRawConfig();
    const raw = readJsonSafe(this.breakerPath, {});
    const prev = raw[providerId] || { consecutiveFailures: 0 };
    const consecutiveFailures = Number(prev.consecutiveFailures || 0) + 1;
    const threshold = cfg.circuitBreaker.failureThreshold || 3;
    const cooldownMs = (cfg.circuitBreaker.cooldownSec || 60) * 1000;
    const now = Date.now();
    const shouldTrip = cfg.circuitBreaker.enabled && consecutiveFailures >= threshold;
    raw[providerId] = {
      consecutiveFailures,
      lastFailureAt: now,
      openUntil: shouldTrip ? now + cooldownMs : (prev.openUntil && prev.openUntil > now ? prev.openUntil : 0),
      lastError: String(errorMsg || "Unknown error").slice(0, 400)
    };
    atomicWriteJson(this.breakerPath, raw);
    return raw[providerId];
  }

  resetCircuit(providerId) {
    const raw = readJsonSafe(this.breakerPath, {});
    if (!providerId) {
      atomicWriteJson(this.breakerPath, {});
      return {};
    }
    delete raw[providerId];
    atomicWriteJson(this.breakerPath, raw);
    return this.getBreakerStates();
  }

  // ---------------------------------------------------------------------------
  // 实时运行进度（active-runs.json）：为 MCP App 进度卡片 / aux_pane 提供数据源
  // ---------------------------------------------------------------------------

  _readActiveRunsRaw() {
    const raw = readJsonSafe(this.activeRunsPath, []);
    if (!Array.isArray(raw)) return [];
    return raw.map((item) => normalizeActiveRun(item)).filter(Boolean);
  }

  _writeActiveRuns(list) {
    const trimmed = (Array.isArray(list) ? list : [])
      .map((item) => normalizeActiveRun(item))
      .filter(Boolean)
      .sort((a, b) => (b.updatedAt || b.startedAt || 0) - (a.updatedAt || a.startedAt || 0))
      .slice(0, ACTIVE_RUN_LIMIT);
    atomicWriteJson(this.activeRunsPath, trimmed);
    return trimmed;
  }

  /**
   * 记录 / 更新一条正在执行（或刚结束）的任务进度。
   * 采用读-合并-原子写，绝不抛错给主执行流程（调用方仍建议 try/catch）。
   * @param {object} run 至少需要 runId；其余字段增量合并。
   * @returns {object|null} 合并后的完整进度记录
   */
  upsertActiveRun(run) {
    if (!run || typeof run !== "object") return null;
    const patch = normalizeActiveRun(run);
    if (!patch) return null;
    return withFileLock(this.activeRunsLockPath, () => {
      const list = this._readActiveRunsRaw();
      const idx = list.findIndex((item) => item.runId === patch.runId);
      let merged;
      if (idx >= 0) {
        const prev = list[idx];
        const nextStatus = patch.status || prev.status;
        const resolvedOwnerPid = run.ownerPid !== undefined
          ? patch.ownerPid
          : (prev.ownerPid || (nextStatus === "running" ? process.pid : null));
        merged = normalizeActiveRun({
          ...prev,
          ...patch,
          ownerPid: resolvedOwnerPid,
          stepsLog: Array.isArray(run.stepsLog) ? patch.stepsLog : prev.stepsLog,
          modifiedFiles: Array.isArray(run.modifiedFiles) ? patch.modifiedFiles : prev.modifiedFiles,
          createdFiles: Array.isArray(run.createdFiles) ? patch.createdFiles : prev.createdFiles,
          summary: run.summary !== undefined ? patch.summary : prev.summary,
          error: run.error !== undefined ? patch.error : prev.error,
          finishedAt: run.finishedAt !== undefined ? patch.finishedAt : prev.finishedAt,
          currentAction: run.currentAction !== undefined ? patch.currentAction : prev.currentAction,
          step: run.step !== undefined ? patch.step : prev.step,
          maxSteps: run.maxSteps !== undefined ? patch.maxSteps : prev.maxSteps,
          startedAt: prev.startedAt || patch.startedAt,
          updatedAt: patch.updatedAt || Date.now()
        });
        list[idx] = merged;
      } else {
        merged = normalizeActiveRun({
          ...patch,
          ownerPid: patch.ownerPid || (patch.status === "running" ? process.pid : null)
        });
        list.push(merged);
      }
      const written = this._writeActiveRuns(list);
      return written.find((item) => item.runId === merged.runId) || merged;
    });
  }

  /**
   * 追加一条步骤日志（自动裁剪到最近 ACTIVE_RUN_STEPS_LIMIT 条）。
   */
  appendActiveRunStep(runId, entry) {
    if (!runId) return null;
    return withFileLock(this.activeRunsLockPath, () => {
      const list = this._readActiveRunsRaw();
      const idx = list.findIndex((item) => item.runId === runId);
      if (idx < 0) return null;
      const prev = list[idx];
      const stepsLog = normalizeStepsLog([
        ...prev.stepsLog,
        { ...entry, at: Number(entry?.at) || Date.now() }
      ]);
      const last = stepsLog[stepsLog.length - 1];
      list[idx] = normalizeActiveRun({
        ...prev,
        stepsLog,
        step: last?.step || prev.step,
        currentAction: last?.action || prev.currentAction,
        updatedAt: Date.now()
      });
      this._writeActiveRuns(list);
      return list[idx];
    });
  }

  /**
   * 自动检测并回收僵尸 running 任务：
   * 1) 记录了 ownerPid 且该进程已退出 → 立即标记为 error（进程异常中断）
   * 2) 未记录 ownerPid 或长时间无任何步骤/心跳更新（>= idleMs，默认 10 分钟）→ 标记为 error（无响应超时）
   * 同步更新 active-runs.json、runs/<id>.json 与 runs/index.json。
   */
  reapStaleRunningRuns({
    now = Date.now(),
    idleMs = STALE_RUNNING_IDLE_MS,
    pidAliveCheck = isProcessAlive
  } = {}) {
    const active = this._readActiveRunsRaw();
    const index = readJsonSafe(this.runsIndexPath, []);
    const indexArr = Array.isArray(index) ? index : [];

    const hasRunningActive = active.some((item) => item && item.status === "running");
    const hasRunningIndex = indexArr.some((item) => item && item.status === "running");
    if (!hasRunningActive && !hasRunningIndex) {
      return { reapedIds: [], count: 0 };
    }

    const activeById = new Map(active.map((item) => [item.runId, item]));
    const staleMap = new Map(); // runId -> { reason, finishedAt }

    const inspectCandidate = (runId, ownerPid, startedAt, lastActivityAt) => {
      if (!runId || staleMap.has(runId)) return;
      const refAt = Number(lastActivityAt) || Number(startedAt) || now;
      const idleDuration = Math.max(0, now - refAt);
      if (ownerPid && typeof pidAliveCheck === "function" && !pidAliveCheck(ownerPid)) {
        staleMap.set(runId, {
          reason: `执行进程 (PID ${ownerPid}) 已退出，任务异常中断（系统自动回收）`,
          finishedAt: refAt
        });
        return;
      }
      if (idleMs > 0 && idleDuration >= idleMs) {
        const mins = Math.max(1, Math.round(idleMs / 60000));
        staleMap.set(runId, {
          reason: `任务已超过 ${mins} 分钟无响应，已自动标记为中断`,
          finishedAt: refAt
        });
      }
    };

    for (const item of active) {
      if (item && item.status === "running") {
        inspectCandidate(item.runId, item.ownerPid, item.startedAt, item.updatedAt || item.startedAt);
      }
    }
    for (const item of indexArr) {
      if (item && item.status === "running" && !staleMap.has(item.id)) {
        const act = activeById.get(item.id);
        const ownerPid = act?.ownerPid || item.ownerPid || null;
        const lastAt = act?.updatedAt || item.updatedAt || item.startedAt;
        inspectCandidate(item.id, ownerPid, item.startedAt, lastAt);
      }
    }

    if (staleMap.size === 0) {
      return { reapedIds: [], count: 0 };
    }

    withFileLock(this.activeRunsLockPath, () => {
      const latestActive = this._readActiveRunsRaw();
      let activeChanged = false;
      for (let i = 0; i < latestActive.length; i++) {
        const item = latestActive[i];
        if (!item || !staleMap.has(item.runId) || item.status !== "running") continue;
        const info = staleMap.get(item.runId);
        latestActive[i] = normalizeActiveRun({
          ...item,
          status: "error",
          finishedAt: info.finishedAt,
          updatedAt: info.finishedAt,
          error: item.error || info.reason,
          currentAction: "已中断"
        });
        activeChanged = true;
      }
      if (activeChanged) {
        this._writeActiveRuns(latestActive);
      }
    });

    withFileLock(this.runsIndexLockPath, () => {
      const latestIndex = readJsonSafe(this.runsIndexPath, []);
      if (!Array.isArray(latestIndex)) return;
      let indexChanged = false;
      for (const item of latestIndex) {
        if (!item || !staleMap.has(item.id)) continue;
        const info = staleMap.get(item.id);
        if (item.status === "running") {
          item.status = "error";
          item.finishedAt = info.finishedAt;
          item.durationMs = Math.max(0, info.finishedAt - (Number(item.startedAt) || info.finishedAt));
          item.error = item.error || info.reason;
          indexChanged = true;
        }
      }
      if (indexChanged) {
        atomicWriteJson(this.runsIndexPath, latestIndex);
      }
    });

    for (const [runId, info] of staleMap.entries()) {
      const runPath = path.join(this.runsDir, `${runId}.json`);
      const full = readJsonSafe(runPath, null);
      if (full && full.status === "running") {
        full.status = "error";
        full.finishedAt = info.finishedAt;
        full.durationMs = Math.max(0, info.finishedAt - (Number(full.startedAt) || info.finishedAt));
        full.error = full.error || info.reason;
        atomicWriteJson(runPath, full);
      }
    }

    const reapedIds = Array.from(staleMap.keys());
    return { reapedIds, count: reapedIds.length };
  }

  getAbortFlagPath(runId) {
    const id = String(runId || "").trim();
    if (!id || /[\\/]/.test(id)) return "";
    return path.join(this.runsDir, `${id}.abort`);
  }

  isRunAborted(runId) {
    const p = this.getAbortFlagPath(runId);
    return Boolean(p && fs.existsSync(p));
  }

  clearRunAbortFlag(runId) {
    const p = this.getAbortFlagPath(runId);
    if (p) {
      try { fs.unlinkSync(p); } catch {}
    }
  }

  /**
   * 手动强制终止/回收一条处于 running 状态的任务记录。
   * 同步更新 active-runs.json、runs/<id>.json 与 runs/index.json，并写入 .abort 标记通知运行中循环停止。
   */
  abortRun(runId, { reason = "用户手动终止并回收运行状态" } = {}) {
    const id = String(runId || "").trim();
    if (!id || /[\\/]/.test(id)) {
      throw new Error("无效的 runId");
    }
    const now = Date.now();
    const errMsg = String(reason || "用户手动终止并回收运行状态").slice(0, 400);
    let updated = false;

    const flagPath = this.getAbortFlagPath(id);
    if (flagPath) {
      try {
        fs.mkdirSync(this.runsDir, { recursive: true });
        fs.writeFileSync(flagPath, JSON.stringify({ abortedAt: now, reason: errMsg }), "utf8");
      } catch {}
    }

    withFileLock(this.activeRunsLockPath, () => {
      const active = this._readActiveRunsRaw();
      const aIdx = active.findIndex((item) => item && item.runId === id);
      if (aIdx >= 0 && active[aIdx].status === "running") {
        active[aIdx] = normalizeActiveRun({
          ...active[aIdx],
          status: "error",
          finishedAt: now,
          updatedAt: now,
          error: errMsg,
          currentAction: "已手动终止"
        });
        this._writeActiveRuns(active);
        updated = true;
      }
    });

    const runPath = path.join(this.runsDir, `${id}.json`);
    const full = readJsonSafe(runPath, null);
    if (full && full.status === "running") {
      full.status = "error";
      full.finishedAt = now;
      full.durationMs = Math.max(0, now - (Number(full.startedAt) || now));
      full.error = errMsg;
      atomicWriteJson(runPath, full);
      updated = true;
    }

    withFileLock(this.runsIndexLockPath, () => {
      const index = readJsonSafe(this.runsIndexPath, []);
      if (Array.isArray(index)) {
        let indexChanged = false;
        for (const item of index) {
          if (item && item.id === id && item.status === "running") {
            item.status = "error";
            item.finishedAt = now;
            item.durationMs = Math.max(0, now - (Number(item.startedAt) || now));
            item.error = errMsg;
            indexChanged = true;
            updated = true;
          }
        }
        if (indexChanged) {
          atomicWriteJson(this.runsIndexPath, index);
        }
      }
    });

    return { ok: true, runId: id, updated, finishedAt: now };
  }

  /**
   * 合并 active-runs 与最近 history，按时间降序返回摘要列表。
   */
  listProgressRuns(limit = ACTIVE_RUN_LIMIT) {
    this.reapStaleRunningRuns();
    const n = Math.max(1, Math.min(100, Number(limit) || ACTIVE_RUN_LIMIT));
    const active = this._readActiveRunsRaw();
    const activeIds = new Set(active.map((item) => item.runId));

    const cfg = this.readRawConfig();
    const history = this.listRuns(200).filter((item) => item && item.id && !activeIds.has(item.id));
    const fromHistory = history.map((item) => ({
      runId: item.id,
      kind: item.kind === "generate" ? "generate" : "execute",
      status: normalizeActiveStatus(item.status, "completed"),
      profile: item.profile || "",
      profileLabel: item.profileLabel || this.getProfileLabel(item.profile, cfg),
      model: item.model || "",
      providerId: item.providerId || "",
      providerName: item.providerName || "",
      cwd: item.cwd || "",
      mode: item.mode || "",
      taskPreview: item.taskPreview || "",
      step: item.steps || 0,
      maxSteps: 0,
      currentAction: "",
      startedAt: item.startedAt || 0,
      updatedAt: item.finishedAt || item.startedAt || 0,
      finishedAt: item.finishedAt || null,
      durationMs: item.durationMs || 0,
      summary: "",
      error: item.error || "",
      modifiedCount: item.modifiedCount || 0,
      createdCount: item.createdCount || 0,
      stepsCount: 0,
      source: "history"
    }));

    const merged = [
      ...active.map((item) => ({
        ...item,
        profileLabel: item.profileLabel || this.getProfileLabel(item.profile, cfg),
        modifiedCount: item.modifiedFiles.length,
        createdCount: item.createdFiles.length,
        stepsCount: item.stepsLog.length,
        source: "active"
      })),
      ...fromHistory
    ];

    // 运行中任务置顶，其余按 updatedAt / startedAt 降序
    merged.sort((a, b) => {
      const aRunning = a.status === "running" ? 1 : 0;
      const bRunning = b.status === "running" ? 1 : 0;
      if (aRunning !== bRunning) return bRunning - aRunning;
      const ta = a.updatedAt || a.startedAt || 0;
      const tb = b.updatedAt || b.startedAt || 0;
      return tb - ta;
    });

    return merged.slice(0, n);
  }

  /**
   * 返回单条任务的完整进度详情（优先 active-runs，其次 history 全量记录）。
   */
  getProgressRunDetail(runId) {
    const id = String(runId || "").trim();
    if (!id || /[\\/]/.test(id)) return null;
    const active = this._readActiveRunsRaw().find((item) => item.runId === id);
    const full = this.getRun(id);
    if (!active && !full) return null;
    if (!full) {
      return {
        ...active,
        modifiedCount: active.modifiedFiles.length,
        createdCount: active.createdFiles.length,
        source: "active"
      };
    }
    const base = active || normalizeActiveRun({
      runId: id,
      kind: full.kind,
      status: normalizeActiveStatus(full.status, "completed"),
      profile: full.profile,
      model: full.model,
      providerId: full.providerId,
      providerName: full.providerName,
      cwd: full.cwd,
      mode: full.mode,
      taskPreview: full.task,
      step: full.steps || 0,
      maxSteps: 0,
      currentAction: "",
      stepsLog: [],
      startedAt: full.startedAt,
      updatedAt: full.finishedAt || full.startedAt,
      finishedAt: full.finishedAt,
      summary: full.summary,
      modifiedFiles: full.modifiedFiles,
      createdFiles: full.createdFiles,
      error: full.error
    });
    return {
      ...base,
      stepsLog: base.stepsLog.length > 0 ? base.stepsLog : (Array.isArray(full.trace) ? full.trace.map((t) => ({
        step: t.step || 0,
        action: (t.tools || []).map((x) => `${x.tool || ""}`).filter(Boolean).join(", ") || "模型思考",
        tool: (t.tools || []).map((x) => x.tool).filter(Boolean).join(","),
        phase: "done",
        ok: (t.tools || []).every((x) => x.ok !== false),
        detail: String(t.thoughtPreview || "").slice(0, 400),
        at: full.startedAt || Date.now()
      })) : []),
      summary: base.summary || full.summary || "",
      modifiedFiles: base.modifiedFiles.length > 0 ? base.modifiedFiles : (full.modifiedFiles || []),
      createdFiles: base.createdFiles.length > 0 ? base.createdFiles : (full.createdFiles || []),
      error: base.error || full.error || "",
      trace: Array.isArray(full.trace) ? full.trace : [],
      usage: full.usage || null,
      modifiedCount: (base.modifiedFiles.length > 0 ? base.modifiedFiles : (full.modifiedFiles || [])).length,
      createdCount: (base.createdFiles.length > 0 ? base.createdFiles : (full.createdFiles || [])).length,
      source: active ? "active" : "history"
    };
  }

  createRun(meta) {
    const runId = `run_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const now = Date.now();
    const profileKey = meta.profile || "";
    const profileLabel = meta.profileLabel || (profileKey ? this.getProfileLabel(profileKey) : "");
    const resumedFrom = String(meta.resumedFrom || "").trim();
    let threadId = String(meta.threadId || "").trim();
    if (!threadId && resumedFrom) {
      const parentRun = this.getRun(resumedFrom);
      threadId = String(parentRun?.threadId || resumedFrom);
    }
    if (!threadId) threadId = runId;
    const full = {
      id: runId,
      threadId,
      kind: meta.kind || "execute",
      status: "running",
      ownerPid: Number.isInteger(Number(meta.ownerPid)) && Number(meta.ownerPid) > 0 ? Number(meta.ownerPid) : process.pid,
      task: String(meta.task || ""),
      cwd: meta.cwd || "",
      mode: meta.mode || "",
      profile: profileKey,
      profileLabel,
      providerId: meta.providerId || "",
      providerName: meta.providerName || "",
      model: meta.model || "",
      fallbackUsed: false,
      attempts: [],
      steps: 0,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      contextTokens: Number(meta.contextTokens || 0),
      contextWindow: Number(meta.contextWindow || 0),
      contextPercent: Number(meta.contextPercent || 0),
      createdFiles: [],
      modifiedFiles: [],
      blockedWrites: [],
      resumedFrom,
      allowedPaths: Array.isArray(meta.allowedPaths) ? meta.allowedPaths : [],
      verifyCommand: meta.verifyCommand || "",
      verifyResult: null,
      snapshotAvailable: false,
      rolledBackAt: null,
      overDelegatedHint: null,
      trace: [],
      summary: "",
      reasoningContent: "",
      error: "",
      startedAt: now,
      finishedAt: null,
      durationMs: 0
    };
    atomicWriteJson(path.join(this.runsDir, `${runId}.json`), full);
    this._upsertRunIndex(full);
    return full;
  }

  updateRun(runId, patch) {
    const runPath = path.join(this.runsDir, `${runId}.json`);
    const cur = readJsonSafe(runPath, null);
    if (!cur) return null;
    const next = { ...cur, ...patch };
    if (next.finishedAt && next.startedAt && !patch.durationMs) {
      next.durationMs = Math.max(0, next.finishedAt - next.startedAt);
    }
    atomicWriteJson(runPath, next);
    this._upsertRunIndex(next);
    return next;
  }

  _upsertRunIndex(run) {
    let dropped = [];
    withFileLock(this.runsIndexLockPath, () => {
      const index = readJsonSafe(this.runsIndexPath, []);
      const existingEntry = Array.isArray(index) ? index.find((item) => item && item.id === run.id) : null;
      const summaryEntry = {
        id: run.id,
        threadId: run.threadId || existingEntry?.threadId || run.resumedFrom || run.id,
        kind: run.kind,
        status: run.status,
        ownerPid: run.ownerPid ?? existingEntry?.ownerPid ?? null,
        taskPreview: String(run.task || "").slice(0, 140),
        cwd: run.cwd || "",
        mode: run.mode || "",
        profile: run.profile || "",
        profileLabel: run.profileLabel || existingEntry?.profileLabel || (run.profile ? this.getProfileLabel(run.profile) : ""),
        providerId: run.providerId || "",
        providerName: run.providerName || "",
        model: run.model || "",
        reasoningEffort: run.reasoningEffort || existingEntry?.reasoningEffort || "",
        fallbackUsed: Boolean(run.fallbackUsed),
        anomalyFallbackCount: Array.isArray(run.attempts)
          ? run.attempts.filter((a) => a && a.status === "anomaly_fallback").length
          : Number(run.anomalyFallbackCount || existingEntry?.anomalyFallbackCount || 0),
        steps: run.steps || 0,
        usage: run.usage || { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        contextTokens: Number(run.contextTokens ?? existingEntry?.contextTokens ?? 0),
        contextWindow: Number(run.contextWindow ?? existingEntry?.contextWindow ?? 0),
        contextPercent: Number(run.contextPercent ?? existingEntry?.contextPercent ?? 0),
        createdCount: Array.isArray(run.createdFiles) ? run.createdFiles.length : 0,
        modifiedCount: Array.isArray(run.modifiedFiles) ? run.modifiedFiles.length : 0,
        blockedWritesCount: Array.isArray(run.blockedWrites) ? run.blockedWrites.length : 0,
        resumedFrom: run.resumedFrom || "",
        snapshotAvailable: Boolean(run.snapshotAvailable),
        rolledBackAt: run.rolledBackAt || null,
        verifyOk: run.verifyResult ? Boolean(run.verifyResult.ok) : null,
        overDelegated: Boolean(run.overDelegatedHint),
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        durationMs: run.durationMs || 0,
        error: run.error || "",
        archived: Boolean(run.archived ?? existingEntry?.archived ?? false),
        archivedAt: run.archivedAt ?? existingEntry?.archivedAt ?? null
      };
      const filtered = Array.isArray(index) ? index.filter((item) => item && item.id !== run.id) : [];
      filtered.unshift(summaryEntry);
      const kept = filtered.slice(0, 200);
      dropped = filtered.slice(200);
      atomicWriteJson(this.runsIndexPath, kept);
    });
    for (const old of dropped) {
      if (old?.id) {
        try {
          const oldPath = path.join(this.runsDir, `${old.id}.json`);
          if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
        } catch {}
      }
    }
  }

  listRuns(limit = 30, options = {}) {
    const index = readJsonSafe(this.runsIndexPath, []);
    if (!Array.isArray(index)) return [];
    const wantArchived = Boolean(options?.archived);
    const filtered = index.filter((item) => item && Boolean(item.archived) === wantArchived);
    const n = Math.max(1, Math.min(200, Number(limit) || 30));
    return filtered.slice(0, n);
  }

  getRunThread(runId) {
    const target = this.getRun(runId) || this.getProgressRunDetail(runId);
    if (!target) return null;
    const index = readJsonSafe(this.runsIndexPath, []);
    const byId = new Map();
    if (Array.isArray(index)) {
      for (const item of index) {
        if (item?.id) byId.set(item.id, item);
      }
    }
    const resolveRoot = (id) => {
      let cur = id;
      const seen = new Set();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const entry = byId.get(cur);
        if (entry?.threadId && entry.threadId !== cur) {
          cur = entry.threadId;
          continue;
        }
        if (entry?.resumedFrom) {
          cur = entry.resumedFrom;
          continue;
        }
        break;
      }
      return cur || id;
    };
    const rootId = target.threadId || resolveRoot(target.id || runId);
    const memberIds = [];
    const seen = new Set();
    if (Array.isArray(index)) {
      for (const item of index) {
        if (!item?.id) continue;
        const r = item.threadId || resolveRoot(item.id);
        if (r === rootId && !seen.has(item.id)) {
          seen.add(item.id);
          memberIds.push(item.id);
        }
      }
    }
    const tid = target.id || runId;
    if (!seen.has(tid)) memberIds.push(tid);
    const turns = memberIds
      .map((id) => this.getRun(id) || this.getProgressRunDetail(id))
      .filter(Boolean)
      .sort((a, b) => (Number(a.startedAt) || 0) - (Number(b.startedAt) || 0));
    return {
      threadId: rootId,
      turnCount: turns.length,
      turns
    };
  }

  archiveRuns(ids = []) {
    const idSet = new Set((Array.isArray(ids) ? ids : [ids]).filter(Boolean));
    if (idSet.size === 0) return { count: 0 };
    return withFileLock(this.runsIndexLockPath, () => {
      const index = readJsonSafe(this.runsIndexPath, []);
      if (!Array.isArray(index)) return { count: 0 };
      const now = Date.now();
      let count = 0;
      for (const item of index) {
        if (item && idSet.has(item.id) && !item.archived) {
          item.archived = true;
          item.archivedAt = now;
          count++;
          const runPath = path.join(this.runsDir, `${item.id}.json`);
          const full = readJsonSafe(runPath, null);
          if (full) {
            full.archived = true;
            full.archivedAt = now;
            atomicWriteJson(runPath, full);
          }
        }
      }
      atomicWriteJson(this.runsIndexPath, index);
      return { count };
    });
  }

  archiveAllRuns() {
    const index = readJsonSafe(this.runsIndexPath, []);
    if (!Array.isArray(index)) return { count: 0 };
    const activeIds = index.filter((item) => item && !item.archived).map((item) => item.id);
    return this.archiveRuns(activeIds);
  }

  unarchiveRuns(ids = []) {
    const idSet = new Set((Array.isArray(ids) ? ids : [ids]).filter(Boolean));
    if (idSet.size === 0) return { count: 0 };
    return withFileLock(this.runsIndexLockPath, () => {
      const index = readJsonSafe(this.runsIndexPath, []);
      if (!Array.isArray(index)) return { count: 0 };
      let count = 0;
      for (const item of index) {
        if (item && idSet.has(item.id) && item.archived) {
          item.archived = false;
          item.archivedAt = null;
          count++;
          const runPath = path.join(this.runsDir, `${item.id}.json`);
          const full = readJsonSafe(runPath, null);
          if (full) {
            full.archived = false;
            full.archivedAt = null;
            atomicWriteJson(runPath, full);
          }
        }
      }
      atomicWriteJson(this.runsIndexPath, index);
      return { count };
    });
  }

  deleteRuns(ids = []) {
    const idSet = new Set((Array.isArray(ids) ? ids : [ids]).filter(Boolean));
    if (idSet.size === 0) return { count: 0 };
    return withFileLock(this.runsIndexLockPath, () => {
      const index = readJsonSafe(this.runsIndexPath, []);
      if (!Array.isArray(index)) return { count: 0 };
      let count = 0;
      const kept = [];
      for (const item of index) {
        if (item && idSet.has(item.id)) {
          count++;
          try {
            fs.unlinkSync(path.join(this.runsDir, `${item.id}.json`));
          } catch {}
        } else if (item) {
          kept.push(item);
        }
      }
      atomicWriteJson(this.runsIndexPath, kept);
      return { count };
    });
  }

  clearArchivedRuns() {
    const index = readJsonSafe(this.runsIndexPath, []);
    if (!Array.isArray(index)) return { count: 0 };
    const archivedIds = index.filter((item) => item && item.archived).map((item) => item.id);
    return this.deleteRuns(archivedIds);
  }

  getRun(runId) {
    if (!runId || /[\\/]/.test(runId)) return null;
    return readJsonSafe(path.join(this.runsDir, `${runId}.json`), null);
  }

  clearRuns() {
    ensureDir(this.runsDir);
    return withFileLock(this.runsIndexLockPath, () => {
      for (const file of fs.readdirSync(this.runsDir)) {
        if ((file.endsWith(".json") && file !== "index.json") || file.endsWith(".abort")) {
          try {
            fs.unlinkSync(path.join(this.runsDir, file));
          } catch {}
        }
      }
      atomicWriteJson(this.runsIndexPath, []);
      return { cleared: true };
    });
  }

  updateProviderPricing(providerId, pricing) {
    const cfg = this.readRawConfig();
    const p = cfg.providers.find((item) => item.id === providerId);
    if (!p) throw new Error(`未找到渠道：${providerId}`);
    p.pricing = normalizePricing(pricing, p.pricing);
    this.saveRawConfig(cfg);
    return this.getSanitizedProvider(p);
  }

  getAnalytics() {
    const cfg = this.readRawConfig();
    const index = readJsonSafe(this.runsIndexPath, []);
    const runs = Array.isArray(index) ? index.filter(Boolean) : [];
    const providerMap = new Map(cfg.providers.map((p) => [p.id, p]));

    const totals = {
      totalRuns: runs.length,
      completedRuns: 0,
      failedRuns: 0,
      loopStoppedRuns: 0,
      budgetStoppedRuns: 0,
      resumedRuns: 0,
      rolledBackRuns: 0,
      overDelegatedRuns: 0,
      anomalyFallbacksTotal: 0,
      blockedWritesTotal: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cachedTokensTotal: 0,
      cacheHitRate: 0,
      estimatedCostCNY: 0,
      estimatedCostUSD: 0,
      estimatedSavedMainTokens: 0
    };

    const byChannel = new Map();

    for (const r of runs) {
      const status = String(r.status || "");
      if (status === "completed") totals.completedRuns++;
      else if (status === "failed" || status === "error") totals.failedRuns++;
      else if (status === "loop_stopped") totals.loopStoppedRuns++;
      else if (status === "budget_stopped") totals.budgetStoppedRuns++;
      if (r.resumedFrom) totals.resumedRuns++;
      if (r.rolledBackAt) totals.rolledBackRuns++;
      if (r.overDelegated) totals.overDelegatedRuns++;
      totals.anomalyFallbacksTotal += Number(r.anomalyFallbackCount || 0);
      totals.blockedWritesTotal += Number(r.blockedWritesCount || 0);

      const pTok = Number(r.usage?.promptTokens || 0);
      const cTok = Number(r.usage?.completionTokens || 0);
      const tTok = Number(r.usage?.totalTokens || (pTok + cTok));
      const cachedTok = Math.min(pTok, Math.max(0, Number(r.usage?.cachedTokens || r.usage?.cache_read_input_tokens || 0)));
      totals.promptTokens += pTok;
      totals.completionTokens += cTok;
      totals.totalTokens += tTok;
      totals.cachedTokensTotal += cachedTok;
      // 外部模型帮主脑卸载的输入/工具输出上下文估算（保守按总 Token 的 75% 折算主脑节省上下文）
      totals.estimatedSavedMainTokens += Math.round(tTok * 0.75);

      const pid = String(r.providerId || "unknown");
      const model = String(r.model || "unknown");
      const key = `${pid}::${model}`;
      const prov = providerMap.get(pid);
      const pricing = normalizePricing(prov?.pricing);
      const cachedPrice = pricing.cachedInputPer1M ?? pricing.inputPer1M;
      const runCost = ((pTok - cachedTok) / 1e6) * pricing.inputPer1M
        + (cachedTok / 1e6) * cachedPrice
        + (cTok / 1e6) * pricing.outputPer1M;
      if (pricing.currency === "USD") {
        totals.estimatedCostUSD += runCost;
      } else {
        totals.estimatedCostCNY += runCost;
      }

      if (!byChannel.has(key)) {
        byChannel.set(key, {
          providerId: pid,
          providerName: r.providerName || prov?.name || pid,
          model,
          currency: pricing.currency,
          pricing,
          stabilityTier: normalizeStabilityTier(prov?.stabilityTier, "standard"),
          complianceTag: normalizeComplianceTag(prov?.complianceTag, "balanced"),
          runs: 0,
          completed: 0,
          failed: 0,
          loopStopped: 0,
          fallbackUsed: 0,
          anomalyFallbacks: 0,
          rolledBack: 0,
          overDelegated: 0,
          totalSteps: 0,
          totalDurationMs: 0,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          cachedTokens: 0,
          estimatedCost: 0
        });
      }
      const stat = byChannel.get(key);
      stat.runs++;
      if (status === "completed") stat.completed++;
      else if (status === "failed" || status === "error") stat.failed++;
      else if (status === "loop_stopped") stat.loopStopped++;
      if (r.fallbackUsed) stat.fallbackUsed++;
      stat.anomalyFallbacks += Number(r.anomalyFallbackCount || 0);
      if (r.rolledBackAt) stat.rolledBack++;
      if (r.overDelegated) stat.overDelegated++;
      stat.totalSteps += Number(r.steps || 0);
      stat.totalDurationMs += Number(r.durationMs || 0);
      stat.promptTokens += pTok;
      stat.completionTokens += cTok;
      stat.totalTokens += tTok;
      stat.cachedTokens += cachedTok;
      stat.estimatedCost += runCost;
    }

    const channels = Array.from(byChannel.values())
      .map((s) => ({
        ...s,
        successRate: s.runs > 0 ? Math.round((s.completed / s.runs) * 1000) / 10 : 0,
        avgSteps: s.runs > 0 ? Math.round((s.totalSteps / s.runs) * 10) / 10 : 0,
        avgDurationMs: s.runs > 0 ? Math.round(s.totalDurationMs / s.runs) : 0,
        cacheHitRate: s.promptTokens > 0 ? Math.round((s.cachedTokens / s.promptTokens) * 1000) / 10 : 0,
        estimatedCost: Math.round(s.estimatedCost * 10000) / 10000
      }))
      .sort((a, b) => b.runs - a.runs);

    totals.estimatedCostCNY = Math.round(totals.estimatedCostCNY * 10000) / 10000;
    totals.estimatedCostUSD = Math.round(totals.estimatedCostUSD * 10000) / 10000;
    totals.cacheHitRate = totals.promptTokens > 0
      ? Math.round((totals.cachedTokensTotal / totals.promptTokens) * 1000) / 10
      : 0;

    return {
      totals,
      channels,
      generatedAt: Date.now()
    };
  }
}
