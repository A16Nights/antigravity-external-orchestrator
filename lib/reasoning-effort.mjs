export const REASONING_EFFORT_VALUES = [
  "default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh"
];

export const NON_DEFAULT_EFFORT_VALUES = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh"
];

const NON_DEFAULT_SET = new Set(NON_DEFAULT_EFFORT_VALUES);
const FORBIDDEN_MAP_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const ANTHROPIC_MIN_OUTPUT_TOKENS = 256;

export const REASONING_EFFORT_OPTIONS = [
  { value: "", label: "默认思考档位", shortLabel: "默认" },
  { value: "none", label: "关闭思考 (none)", shortLabel: "关闭" },
  { value: "minimal", label: "极简思考 (minimal)", shortLabel: "极简" },
  { value: "low", label: "低档思考 (low)", shortLabel: "低" },
  { value: "medium", label: "中档思考 (medium)", shortLabel: "中" },
  { value: "high", label: "高档思考 (high)", shortLabel: "高" },
  { value: "xhigh", label: "超高思考 (xhigh)", shortLabel: "超高" }
];

export const ANTHROPIC_THINKING_BUDGETS = {
  minimal: 1024,
  low: 2048,
  medium: 4096,
  high: 8192,
  xhigh: 16384
};

/**
 * 归一化思考档位：
 * - "" / "default" / null / undefined / 非法值 -> ""（表示默认思考档位，不额外注入上游思考参数）
 * - 合法档位 -> "none" | "minimal" | "low" | "medium" | "high" | "xhigh"
 */
export function normalizeReasoningEffort(value) {
  const s = String(value ?? "").trim().toLowerCase();
  if (!s || s === "default" || s === "auto") return "";
  return NON_DEFAULT_SET.has(s) ? s : "";
}

/**
 * 归一化渠道下的「模型 -> 思考档位」映射表：
 * 仅保留非默认的合法档位；若传入 allowedModels，则过滤掉已不在模型列表中的孤立项。
 */
export function normalizeModelReasoningEffortMap(input, allowedModels = null) {
  const out = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return out;
  }
  const allowSet = Array.isArray(allowedModels)
    ? new Set(allowedModels.map((m) => String(m || "").trim()).filter(Boolean))
    : null;
  for (const [rawModel, rawEffort] of Object.entries(input)) {
    const model = String(rawModel || "").trim();
    if (!model || FORBIDDEN_MAP_KEYS.has(model)) continue;
    if (allowSet && !allowSet.has(model)) continue;
    const effort = normalizeReasoningEffort(rawEffort);
    if (effort) {
      out[model] = effort;
    }
  }
  return out;
}

function normalizeEffortList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of rawList) {
    const candidate =
      typeof entry === "string"
        ? entry
        : (entry && typeof entry === "object" ? (entry.effort ?? entry.level ?? entry.value ?? entry.id ?? "") : "");
    const eff = normalizeReasoningEffort(candidate);
    if (eff && !seen.has(eff)) {
      seen.add(eff);
      out.push(eff);
    }
  }
  return out;
}

/**
 * 从上游 `/v1/models` 单条模型对象中解析其声明的思考档位元数据：
 * - 若上游提供了支持的档位列表或默认档位，返回 `{ efforts, ...(defaultEffort ? { defaultEffort } : {}) }`；
 * - 若上游未提供任何思考档位信息，返回 `null`（前端自动回退通用档位列表）。
 */
export function extractUpstreamModelReasoning(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const effortSources = [
    item.supported_reasoning_efforts,
    item.reasoning_efforts,
    item.reasoning_effort_levels,
    item.thinking_levels,
    item.reasoning?.supported_efforts,
    item.reasoning?.efforts,
    item.reasoning?.levels,
    item.thinking?.levels,
    item.thinking?.efforts,
    item.capabilities?.reasoning_efforts,
    item.capabilities?.thinking_levels
  ];
  let efforts = [];
  for (const src of effortSources) {
    const parsed = normalizeEffortList(src);
    if (parsed.length > 0) {
      efforts = parsed;
      break;
    }
  }

  const defaultSources = [
    item.default_reasoning_effort,
    item.reasoning_effort,
    item.reasoning?.default_effort,
    item.reasoning?.effort,
    item.thinking?.default_level,
    item.thinking?.default_effort,
    item.capabilities?.default_reasoning_effort
  ];
  let defaultEffort = "";
  for (const src of defaultSources) {
    const eff = normalizeReasoningEffort(src);
    if (eff) {
      defaultEffort = eff;
      break;
    }
  }

  if (efforts.length === 0 && !defaultEffort) return null;
  return {
    efforts,
    ...(defaultEffort ? { defaultEffort } : {})
  };
}

/**
 * 归一化渠道下的「模型 -> 上游声明的思考档位元数据」映射表（防御原型污染）。
 */
export function normalizeUpstreamModelReasoningMap(input, allowedModels = null) {
  const out = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return out;
  }
  const allowSet = Array.isArray(allowedModels)
    ? new Set(allowedModels.map((m) => String(m || "").trim()).filter(Boolean))
    : null;
  for (const [rawModel, rawMeta] of Object.entries(input)) {
    const model = String(rawModel || "").trim();
    if (!model || FORBIDDEN_MAP_KEYS.has(model)) continue;
    if (allowSet && !allowSet.has(model)) continue;
    if (!rawMeta || typeof rawMeta !== "object" || Array.isArray(rawMeta)) continue;
    const efforts = normalizeEffortList(rawMeta.efforts);
    const defaultEffort = normalizeReasoningEffort(rawMeta.defaultEffort);
    if (efforts.length === 0 && !defaultEffort) continue;
    out[model] = {
      efforts,
      ...(defaultEffort ? { defaultEffort } : {})
    };
  }
  return out;
}

function normalizeModelsEndpoint(protocol, baseUrl) {
  const clean = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!clean) throw new Error("Base URL 不能为空");
  if (protocol === "anthropic") {
    if (clean.endsWith("/v1/messages")) return `${clean.slice(0, -"/v1/messages".length)}/v1/models`;
    if (clean.endsWith("/messages")) return `${clean.slice(0, -"/messages".length)}/models`;
    if (/\/v\d+$/.test(clean)) return `${clean}/models`;
    return `${clean}/v1/models`;
  }
  if (clean.endsWith("/chat/completions")) {
    return `${clean.slice(0, -"/chat/completions".length)}/models`;
  }
  if (clean.endsWith("/responses")) {
    return `${clean.slice(0, -"/responses".length)}/models`;
  }
  return `${clean}/models`;
}

/**
 * 拉取渠道 `/models` 列表并同时解析上游声明的模型思考档位元数据。
 */
export async function fetchProviderModelsWithMeta(provider) {
  const signal = AbortSignal.timeout(Math.min(30000, provider.timeoutMs || 20000));
  const protocol = provider.protocol === "anthropic" ? "anthropic" : "openai";
  const endpoint = normalizeModelsEndpoint(protocol, provider.baseUrl);
  const headers = {
    ...(protocol === "anthropic" ? { "anthropic-version": "2023-06-01" } : {}),
    ...(provider.headers && typeof provider.headers === "object" ? provider.headers : {})
  };
  if (provider.apiKey && String(provider.apiKey).trim()) {
    if (protocol === "anthropic") {
      headers["x-api-key"] = String(provider.apiKey).trim();
    } else {
      headers.Authorization = `Bearer ${String(provider.apiKey).trim()}`;
    }
  }
  const res = await fetch(endpoint, { method: "GET", headers, signal });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(
      protocol === "anthropic"
        ? `该 Anthropic 渠道不支持自动拉取模型列表 (HTTP ${res.status} ${text.slice(0, 200)})，请手动填写模型名`
        : `HTTP ${res.status}: ${text.slice(0, 200)}`
    );
  }
  const data = await res.json();
  const list = Array.isArray(data?.data)
    ? data.data
    : (Array.isArray(data?.models) ? data.models : (Array.isArray(data) ? data : []));

  const ids = [];
  const seen = new Set();
  const rawReasoning = {};
  for (const item of list) {
    const id = typeof item === "string" ? item : (item?.id || item?.name || "");
    if (!id) continue;
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
    if (item && typeof item === "object") {
      const meta = extractUpstreamModelReasoning(item);
      if (meta) rawReasoning[id] = meta;
    }
  }
  return {
    models: ids,
    upstreamModelReasoning: normalizeUpstreamModelReasoningMap(rawReasoning, ids)
  };
}

/**
 * 解析最终生效的思考档位（优先级从高到低）：
 * 1. 单次调用显式指定（overrideEffort）
 * 2. 调度角色配置（profileEffort）
 * 3. 渠道内该模型的单独思考档位（provider.modelReasoningEffort[model]）
 * 4. 渠道默认思考档位（provider.defaultReasoningEffort）
 * 5. ""（默认思考档位：不向上游注入思考参数）
 */
export function resolveEffectiveReasoningEffort({
  overrideEffort,
  profileEffort,
  provider,
  model
} = {}) {
  const fromOverride = normalizeReasoningEffort(overrideEffort);
  if (fromOverride) return fromOverride;

  const fromProfile = normalizeReasoningEffort(profileEffort);
  if (fromProfile) return fromProfile;

  const modelKey = String(model || "").trim();
  if (
    modelKey &&
    !FORBIDDEN_MAP_KEYS.has(modelKey) &&
    provider?.modelReasoningEffort &&
    typeof provider.modelReasoningEffort === "object" &&
    Object.hasOwn(provider.modelReasoningEffort, modelKey)
  ) {
    const fromModel = normalizeReasoningEffort(provider.modelReasoningEffort[modelKey]);
    if (fromModel) return fromModel;
  }

  const fromProvider = normalizeReasoningEffort(provider?.defaultReasoningEffort);
  if (fromProvider) return fromProvider;

  return "";
}

export function isOpenRouterProvider(provider) {
  if (!provider || typeof provider !== "object") return false;
  if (String(provider.preset || "").toLowerCase() === "openrouter") return true;
  return /^https?:\/\/(?:[^/]+\.)?openrouter\.ai(?:\/|$)/i.test(String(provider.baseUrl || "").trim());
}

/**
 * 将思考档位应用到 OpenAI 兼容请求体（原地修改 body）。
 * 默认思考档位（""）不做任何修改，保持与上游原生默认行为 100% 一致。
 */
export function applyOpenAIReasoningEffort(body, { provider, effort } = {}) {
  const normalized = normalizeReasoningEffort(effort);
  if (!normalized || !body || typeof body !== "object") {
    return { applied: false, effort: "", field: "" };
  }
  if (isOpenRouterProvider(provider)) {
    body.reasoning = normalized === "none"
      ? { effort: "none", enabled: false }
      : { effort: normalized, enabled: true };
    return { applied: true, effort: normalized, field: "reasoning" };
  }
  body.reasoning_effort = normalized;
  return { applied: true, effort: normalized, field: "reasoning_effort" };
}

/**
 * 将思考档位应用到 Anthropic Messages API 请求体（原地修改 body）。
 * - "" -> 不修改
 * - "none" -> thinking: { type: "disabled" }
 * - minimal..xhigh -> thinking: { type: "enabled", budget_tokens }，同时自动保证 max_tokens > budget_tokens 并移除 temperature
 */
export function applyAnthropicReasoningEffort(body, { effort, explicitMaxTokens = false } = {}) {
  const normalized = normalizeReasoningEffort(effort);
  if (!normalized || !body || typeof body !== "object") {
    return { applied: false, effort: "", field: "" };
  }
  if (normalized === "none") {
    body.thinking = { type: "disabled" };
    return { applied: true, effort: normalized, field: "thinking" };
  }
  const desiredBudget = ANTHROPIC_THINKING_BUDGETS[normalized] || 4096;
  const currentMax = Number(body.max_tokens) || 4096;
  let budgetTokens = desiredBudget;
  if (!explicitMaxTokens) {
    if (currentMax <= desiredBudget) {
      body.max_tokens = desiredBudget + 4096;
    }
  } else {
    if (currentMax < 1024 + ANTHROPIC_MIN_OUTPUT_TOKENS) {
      // 用户显式限制了过小的 max_tokens（不足 1024 思考预算 + 256 正文余量），跳过注入避免 400 或空正文
      return { applied: false, effort: "", field: "", skippedReason: "max_tokens_too_small" };
    }
    budgetTokens = Math.min(desiredBudget, currentMax - ANTHROPIC_MIN_OUTPUT_TOKENS);
  }
  body.thinking = {
    type: "enabled",
    budget_tokens: budgetTokens
  };
  delete body.temperature;
  return { applied: true, effort: normalized, field: "thinking", budgetTokens };
}

/**
 * 判断 HTTP 400/422 错误是否由上游不支持思考档位参数导致，用于无痛剥离重试。
 */
export function isUnsupportedReasoningParamError(errMessage) {
  const msg = String(errMessage || "");
  if (!/HTTP\s+(?:400|422)\b/i.test(msg)) return false;
  if (/thinking\s+block/i.test(msg)) return false;
  const mentionsParam = /\b(?:reasoning_effort|reasoning|thinking|budget_tokens)\b/i.test(msg);
  if (!mentionsParam) return false;
  return /(?:unknown|unrecognized|unsupported|not[\s_]+supported|extra_forbidden|extra\s+inputs?|not\s+permitted|invalid|unexpected|not\s+allowed|does\s+not\s+support|cannot\s+be\s+used|must\s+not|不支持|无法识别)/i.test(msg);
}

/**
 * 判断 HTTP 400/422 错误是否由开启思考档位时同时携带 temperature 引起，优先剥离 temperature 重试以保留思考档位。
 */
export function isUnsupportedTemperatureWithReasoningError(errMessage) {
  const msg = String(errMessage || "");
  if (!/HTTP\s+(?:400|422)\b/i.test(msg)) return false;
  if (!/\btemperature\b/i.test(msg)) return false;
  return /(?:unsupported|not[\s_]+supported|invalid|not\s+allowed|does\s+not\s+support|cannot\s+be\s+used|must\s+not|only\s+the\s+default|不支持)/i.test(msg);
}
