import { sanitizeMessagesForProvider, isReasoningModel } from "./session-cache.mjs";
import { classifyResponseAnomaly } from "./response-guard.mjs";
import { applyModelAdapterToMessages } from "./model-adapter.mjs";
import {
  resolveEffectiveReasoningEffort,
  applyOpenAIReasoningEffort,
  applyAnthropicReasoningEffort,
  isUnsupportedReasoningParamError,
  isUnsupportedTemperatureWithReasoningError
} from "./reasoning-effort.mjs";

function isLocalUrl(baseUrl) {
  try {
    const u = new URL(baseUrl);
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
  } catch {
    return false;
  }
}

export function normalizeOpenAIEndpoint(baseUrl, suffix) {
  const clean = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!clean) throw new Error("Base URL 不能为空");
  if (clean.endsWith("/chat/completions")) {
    if (suffix === "/chat/completions") return clean;
    return clean.slice(0, -"/chat/completions".length) + suffix;
  }
  if (clean.endsWith("/models")) {
    if (suffix === "/models") return clean;
    return clean.slice(0, -"/models".length) + suffix;
  }
  if (/\/(v\d+(?:beta\d*)?|compatible-mode\/v\d+|api\/v\d+)$/i.test(clean)) {
    return `${clean}${suffix}`;
  }
  return `${clean}/v1${suffix}`;
}

export function normalizeAnthropicEndpoint(baseUrl, suffix = "/messages") {
  const clean = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!clean) throw new Error("Base URL 不能为空");
  if (clean.endsWith("/messages")) {
    if (suffix === "/messages") return clean;
    return clean.slice(0, -"/messages".length) + suffix;
  }
  if (/\/v\d+$/i.test(clean)) {
    return `${clean}${suffix}`;
  }
  return `${clean}/v1${suffix}`;
}

function safeJsonParse(str, fallback = {}) {
  if (str && typeof str === "object") return str;
  try {
    return JSON.parse(String(str || "{}"));
  } catch {
    return fallback;
  }
}

async function readHttpError(res) {
  let bodyText = "";
  try {
    bodyText = await res.text();
  } catch {}
  let detail = bodyText;
  try {
    const j = JSON.parse(bodyText);
    detail = j?.error?.message || j?.message || j?.error || bodyText;
  } catch {}
  return `HTTP ${res.status}: ${String(detail || res.statusText || "Request failed").slice(0, 320)}`;
}

function resolveIsReasoningFlag(provider, model) {
  if (typeof provider?.isReasoningModel === "boolean") return provider.isReasoningModel;
  if (Array.isArray(provider?.reasoningModels) && provider.reasoningModels.length > 0) {
    return provider.reasoningModels.includes(model);
  }
  return undefined;
}

const STREAM_TOOL_MODELS = new Set();

export function parseOpenAISseText(sseText) {
  const lines = String(sseText || "").split(/\r?\n/);
  let content = "";
  let reasoningContent = "";
  let finishReason = "";
  let usageRaw = {};
  const toolMap = new Map();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      continue;
    }
    if (chunk?.error) {
      const msg = chunk.error?.message || JSON.stringify(chunk.error);
      throw new Error(`上游流式错误: ${String(msg).slice(0, 320)}`);
    }
    if (chunk?.usage && typeof chunk.usage === "object") {
      usageRaw = { ...usageRaw, ...chunk.usage };
    }
    const choice = chunk?.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta || choice.message || {};
    if (typeof delta.content === "string") content += delta.content;
    else if (Array.isArray(delta.content)) {
      content += delta.content.map((p) => p?.text || "").join("");
    }
    if (typeof delta.reasoning_content === "string") reasoningContent += delta.reasoning_content;
    else if (typeof delta.reasoning === "string") reasoningContent += delta.reasoning;

    const rawCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    for (let i = 0; i < rawCalls.length; i++) {
      const tc = rawCalls[i];
      const idx = Number.isInteger(tc?.index) ? tc.index : i;
      if (!toolMap.has(idx)) {
        toolMap.set(idx, {
          id: "",
          type: "function",
          function: { name: "", arguments: "" }
        });
      }
      const acc = toolMap.get(idx);
      if (tc.id) acc.id = tc.id;
      if (tc.type) acc.type = tc.type;
      if (tc.function?.name) acc.function.name += String(tc.function.name);
      if (typeof tc.function?.arguments === "string") {
        acc.function.arguments += tc.function.arguments;
      } else if (tc.function?.arguments && typeof tc.function.arguments === "object") {
        acc.function.arguments = JSON.stringify(tc.function.arguments);
      }
    }
  }

  const toolCalls = Array.from(toolMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, tc], idx) => ({
      id: tc.id || `call_${Date.now()}_${idx}`,
      type: tc.type || "function",
      function: {
        name: tc.function.name || "",
        arguments: tc.function.arguments || "{}"
      }
    }))
    .filter((tc) => Boolean(tc.function.name));

  return {
    content,
    reasoningContent,
    toolCalls,
    finishReason,
    usage: {
      promptTokens: Number(usageRaw.prompt_tokens || 0),
      completionTokens: Number(usageRaw.completion_tokens || 0),
      totalTokens: Number(
        usageRaw.total_tokens ||
          Number(usageRaw.prompt_tokens || 0) + Number(usageRaw.completion_tokens || 0)
      ),
      cachedTokens: Number(
        usageRaw.prompt_tokens_details?.cached_tokens || usageRaw.prompt_cache_hit_tokens || 0
      )
    }
  };
}

async function executeOpenAIRequest({ endpoint, headers, body, signal }) {
  const res = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal
  });
  if (!res.ok) {
    throw new Error(await readHttpError(res));
  }
  const ct = String(res.headers?.get?.("content-type") || "").toLowerCase();
  if (body.stream || ct.includes("text/event-stream")) {
    const rawText = await res.text();
    if (!rawText.includes("data:") && rawText.trim().startsWith("{")) {
      const data = JSON.parse(rawText);
      const choice = data?.choices?.[0];
      if (!choice || !choice.message) {
        throw new Error("上游未返回有效 choices[0].message");
      }
      return parseOpenAINonStreamData(data);
    }
    return parseOpenAISseText(rawText);
  }
  const data = await res.json();
  return parseOpenAINonStreamData(data);
}

function parseOpenAINonStreamData(data) {
  const choice = data?.choices?.[0];
  if (!choice || !choice.message) {
    throw new Error("上游未返回有效 choices[0].message");
  }
  const msg = choice.message;
  const rawCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  const toolCalls = rawCalls.map((tc, idx) => ({
    id: tc.id || `call_${Date.now()}_${idx}`,
    type: "function",
    function: {
      name: tc.function?.name || "",
      arguments: typeof tc.function?.arguments === "string"
        ? tc.function.arguments
        : JSON.stringify(tc.function?.arguments || {})
    }
  }));

  const usageRaw = data.usage || {};
  return {
    content: typeof msg.content === "string" ? msg.content : (Array.isArray(msg.content) ? msg.content.map((p) => p?.text || "").join("") : ""),
    reasoningContent: typeof msg.reasoning_content === "string" ? msg.reasoning_content : (typeof msg.reasoning === "string" ? msg.reasoning : ""),
    toolCalls,
    finishReason: choice.finish_reason || "",
    usage: {
      promptTokens: Number(usageRaw.prompt_tokens || 0),
      completionTokens: Number(usageRaw.completion_tokens || 0),
      totalTokens: Number(usageRaw.total_tokens || (Number(usageRaw.prompt_tokens || 0) + Number(usageRaw.completion_tokens || 0))),
      // OpenAI: prompt_tokens_details.cached_tokens；DeepSeek: prompt_cache_hit_tokens
      cachedTokens: Number(usageRaw.prompt_tokens_details?.cached_tokens || usageRaw.prompt_cache_hit_tokens || 0)
    }
  };
}

export async function callOpenAI({ provider, model, messages, tools, temperature, maxTokens, reasoningEffort, signal }) {
  const endpoint = normalizeOpenAIEndpoint(provider.baseUrl, "/chat/completions");
  const headers = {
    "Content-Type": "application/json",
    ...(provider.headers && typeof provider.headers === "object" ? provider.headers : {})
  };
  if (provider.apiKey && String(provider.apiKey).trim()) {
    headers.Authorization = `Bearer ${String(provider.apiKey).trim()}`;
  }

  const hasTools = Array.isArray(tools) && tools.length > 0;
  const streamCacheKey = `${provider.id || provider.baseUrl || ""}:${model || ""}`;
  const preferStream = Boolean(hasTools && (provider.streamTools === true || STREAM_TOOL_MODELS.has(streamCacheKey)));

  const body = {
    model,
    messages,
    stream: preferStream
  };
  const isReasoner = isReasoningModel(model, resolveIsReasoningFlag(provider, model));
  if (temperature !== undefined && temperature !== null && !isReasoner) {
    body.temperature = temperature;
  }
  if (maxTokens !== undefined && maxTokens !== null) {
    body.max_tokens = maxTokens;
  }
  if (hasTools) {
    body.tools = tools;
    body.tool_choice = "auto";
  }

  const effortState = applyOpenAIReasoningEffort(body, { provider, effort: reasoningEffort });
  let reasoningEffortDropped = false;

  let result;
  try {
    result = await executeOpenAIRequest({ endpoint, headers, body, signal });
  } catch (err) {
    if (
      effortState.applied &&
      effortState.effort !== "none" &&
      body.temperature !== undefined &&
      isUnsupportedTemperatureWithReasoningError(err?.message)
    ) {
      delete body.temperature;
      try {
        result = await executeOpenAIRequest({ endpoint, headers, body, signal });
      } catch (err2) {
        if (isUnsupportedReasoningParamError(err2?.message)) {
          delete body[effortState.field];
          if (temperature !== undefined && temperature !== null && !isReasoner) {
            body.temperature = temperature;
          }
          effortState.applied = false;
          effortState.effort = "";
          reasoningEffortDropped = true;
          result = await executeOpenAIRequest({ endpoint, headers, body, signal });
        } else {
          throw err2;
        }
      }
    } else if (effortState.applied && isUnsupportedReasoningParamError(err?.message)) {
      delete body[effortState.field];
      effortState.applied = false;
      effortState.effort = "";
      reasoningEffortDropped = true;
      result = await executeOpenAIRequest({ endpoint, headers, body, signal });
    } else {
      throw err;
    }
  }

  // 某些聚合网关（如 workbuddy/glm-5.4）在 stream:false 下会丢失 tool_calls（仅留 finish_reason:"tool_calls" 或空内容）
  // 检测到此现象时自动改用 stream:true 补拉一次并记住该模型，后续步骤零额外开销直走流式
  const lostToolCalls =
    hasTools &&
    !body.stream &&
    result.toolCalls.length === 0 &&
    (result.finishReason === "tool_calls" || !String(result.content || "").trim());

  if (lostToolCalls) {
    const streamed = await executeOpenAIRequest({
      endpoint,
      headers,
      body: { ...body, stream: true },
      signal
    });
    if (streamed.toolCalls.length > 0 || String(streamed.content || "").trim()) {
      STREAM_TOOL_MODELS.add(streamCacheKey);
      return {
        ...streamed,
        reasoningEffort: effortState.applied ? effortState.effort : "",
        ...(reasoningEffortDropped ? { reasoningEffortDropped: true } : {})
      };
    }
  }

  return {
    ...result,
    reasoningEffort: effortState.applied ? effortState.effort : "",
    ...(reasoningEffortDropped ? { reasoningEffortDropped: true } : {})
  };
}

export function toAnthropicMessages(messages) {
  const systemParts = [];
  const out = [];

  for (const m of messages || []) {
    if (!m) continue;
    if (m.role === "system") {
      if (m.content) systemParts.push(String(m.content));
      continue;
    }
    if (m.role === "user") {
      const textBlock = { type: "text", text: String(m.content || "") };
      const prev = out[out.length - 1];
      if (prev && prev.role === "user" && Array.isArray(prev.content)) {
        prev.content.push(textBlock);
      } else {
        out.push({
          role: "user",
          content: [textBlock]
        });
      }
      continue;
    }
    if (m.role === "assistant") {
      const blocks = [];
      if (m.content) {
        blocks.push({ type: "text", text: String(m.content) });
      }
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          blocks.push({
            type: "tool_use",
            id: tc.id || `tool_${Date.now()}`,
            name: tc.function?.name || "",
            input: safeJsonParse(tc.function?.arguments, {})
          });
        }
      }
      if (blocks.length > 0) {
        out.push({ role: "assistant", content: blocks });
      }
      continue;
    }
    if (m.role === "tool") {
      const toolBlock = {
        type: "tool_result",
        tool_use_id: m.tool_call_id || "",
        content: String(m.content || "")
      };
      const prev = out[out.length - 1];
      if (prev && prev.role === "user" && Array.isArray(prev.content) && prev.content.some((b) => b.type === "tool_result")) {
        prev.content.push(toolBlock);
      } else {
        out.push({ role: "user", content: [toolBlock] });
      }
    }
  }

  return {
    system: systemParts.join("\n\n").trim(),
    messages: out
  };
}

export async function callAnthropic({ provider, model, messages, tools, temperature, maxTokens, reasoningEffort, signal }) {
  const endpoint = normalizeAnthropicEndpoint(provider.baseUrl, "/messages");
  const headers = {
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
    ...(provider.headers && typeof provider.headers === "object" ? provider.headers : {})
  };
  if (provider.apiKey && String(provider.apiKey).trim()) {
    headers["x-api-key"] = String(provider.apiKey).trim();
  }

  const converted = toAnthropicMessages(messages);
  const explicitMaxTokens = maxTokens !== undefined && maxTokens !== null;
  const body = {
    model,
    max_tokens: explicitMaxTokens ? maxTokens : 4096,
    messages: converted.messages
  };
  if (converted.system) {
    body.system = converted.system;
  }
  if (temperature !== undefined && temperature !== null) {
    body.temperature = temperature;
  }
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools.map((t) => ({
      name: t.function?.name || "",
      description: t.function?.description || "",
      input_schema: t.function?.parameters || { type: "object", properties: {} }
    }));
  }

  const effortState = applyAnthropicReasoningEffort(body, {
    effort: reasoningEffort,
    explicitMaxTokens
  });
  let reasoningEffortDropped = false;

  let res = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal
  });
  if (!res.ok) {
    const errMsg = await readHttpError(res);
    if (effortState.applied && isUnsupportedReasoningParamError(errMsg)) {
      delete body.thinking;
      if (!explicitMaxTokens) body.max_tokens = 4096;
      if (temperature !== undefined && temperature !== null) {
        body.temperature = temperature;
      }
      effortState.applied = false;
      effortState.effort = "";
      reasoningEffortDropped = true;
      res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal
      });
      if (!res.ok) {
        throw new Error(await readHttpError(res));
      }
    } else {
      throw new Error(errMsg);
    }
  }
  const data = await res.json();
  const blocks = Array.isArray(data.content) ? data.content : [];
  const textParts = [];
  const thinkingParts = [];
  const toolCalls = [];

  for (const b of blocks) {
    if (!b) continue;
    if (b.type === "text" && b.text) textParts.push(b.text);
    else if (b.type === "thinking" && b.thinking) thinkingParts.push(b.thinking);
    else if (b.type === "tool_use") {
      toolCalls.push({
        id: b.id || `call_${Date.now()}`,
        type: "function",
        function: {
          name: b.name || "",
          arguments: JSON.stringify(b.input || {})
        }
      });
    }
  }

  const usageRaw = data.usage || {};
  // Anthropic 的 input_tokens 不含缓存部分，这里合并为完整输入量，缓存命中单独记账
  const cachedTokens = Number(usageRaw.cache_read_input_tokens || 0);
  const promptTokens = Number(usageRaw.input_tokens || 0) + cachedTokens + Number(usageRaw.cache_creation_input_tokens || 0);
  const completionTokens = Number(usageRaw.output_tokens || 0);
  return {
    content: textParts.join(""),
    reasoningContent: thinkingParts.join("\n"),
    toolCalls,
    finishReason: data.stop_reason || "",
    reasoningEffort: effortState.applied ? effortState.effort : "",
    ...(reasoningEffortDropped ? { reasoningEffortDropped: true } : {}),
    usage: {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      cachedTokens
    }
  };
}

export async function callSingleProvider({ provider, model, messages, tools, temperature, maxTokens, reasoningEffort, signal }) {
  if (provider.protocol === "anthropic") {
    return callAnthropic({ provider, model, messages, tools, temperature, maxTokens, reasoningEffort, signal });
  }
  return callOpenAI({ provider, model, messages, tools, temperature, maxTokens, reasoningEffort, signal });
}

export async function fetchProviderModels(provider) {
  const signal = AbortSignal.timeout(Math.min(30000, provider.timeoutMs || 20000));
  if (provider.protocol === "anthropic") {
    const endpoint = normalizeAnthropicEndpoint(provider.baseUrl, "/models");
    const headers = {
      "anthropic-version": "2023-06-01",
      ...(provider.headers && typeof provider.headers === "object" ? provider.headers : {})
    };
    if (provider.apiKey && String(provider.apiKey).trim()) {
      headers["x-api-key"] = String(provider.apiKey).trim();
    }
    const res = await fetch(endpoint, { method: "GET", headers, signal });
    if (!res.ok) {
      throw new Error(`该 Anthropic 渠道不支持自动拉取模型列表 (${await readHttpError(res)})，请手动填写模型名`);
    }
    const data = await res.json();
    const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
    return list.map((m) => (typeof m === "string" ? m : m?.id)).filter(Boolean);
  }

  const endpoint = normalizeOpenAIEndpoint(provider.baseUrl, "/models");
  const headers = {
    ...(provider.headers && typeof provider.headers === "object" ? provider.headers : {})
  };
  if (provider.apiKey && String(provider.apiKey).trim()) {
    headers.Authorization = `Bearer ${String(provider.apiKey).trim()}`;
  }
  const res = await fetch(endpoint, { method: "GET", headers, signal });
  if (!res.ok) {
    throw new Error(await readHttpError(res));
  }
  const data = await res.json();
  const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : (Array.isArray(data) ? data : []));
  const ids = [];
  const seen = new Set();
  for (const item of list) {
    const id = typeof item === "string" ? item : (item?.id || item?.name || "");
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

export async function testProvider(store, providerId, modelOverride) {
  const provider = store.getProviderWithSecret(providerId);
  if (!provider) {
    throw new Error(`未找到渠道：${providerId}`);
  }
  if (!provider.apiKey && !isLocalUrl(provider.baseUrl)) {
    throw new Error(`渠道「${provider.name}」尚未填入 API Key`);
  }

  let model = String(modelOverride || provider.defaultModel || provider.models?.[0] || "").trim();
  if (!model) {
    try {
      const fetched = await fetchProviderModels(provider);
      if (fetched.length > 0) {
        model = fetched[0];
      }
    } catch {}
  }
  if (!model) {
    throw new Error(`渠道「${provider.name}」未配置可用模型，请先拉取模型或手动添加一个模型名`);
  }

  const started = Date.now();
  try {
    const res = await callSingleProvider({
      provider,
      model,
      messages: [{ role: "user", content: "Reply with OK" }],
      maxTokens: 16,
      signal: AbortSignal.timeout(Math.min(30000, provider.timeoutMs || 30000))
    });
    const latencyMs = Date.now() - started;
    store.recordSuccess(providerId);
    const lastTest = {
      ok: true,
      latencyMs,
      model,
      message: `连接正常 (${String(res.content || "OK").trim().slice(0, 40)})`,
      at: Date.now()
    };
    store.updateProviderTestResult(providerId, lastTest);
    return { ...lastTest, providerId, providerName: provider.name };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const msg = err?.message || String(err);
    store.recordFailure(providerId, msg);
    const lastTest = {
      ok: false,
      latencyMs,
      model,
      message: msg,
      at: Date.now()
    };
    store.updateProviderTestResult(providerId, lastTest);
    return { ...lastTest, providerId, providerName: provider.name };
  }
}

function checkCancelled(signal) {
  if (signal?.aborted) {
    throw Object.assign(new Error("用户手动终止任务"), { code: "RUN_ABORTED", abortedByUser: true });
  }
}

async function requestWithTimeout(options, signal) {
  const timeout = AbortSignal.timeout(options.provider.timeoutMs || 120000);
  if (!signal) return callSingleProvider({ ...options, signal: timeout });
  if (typeof AbortSignal.any === "function") {
    return callSingleProvider({ ...options, signal: AbortSignal.any([timeout, signal]) });
  }
  const controller = new AbortController();
  const forward = ({ target }) => controller.abort(target.reason);
  timeout.addEventListener("abort", forward);
  signal.addEventListener("abort", forward);
  try {
    checkCancelled(signal);
    return await callSingleProvider({ ...options, signal: controller.signal });
  } finally {
    timeout.removeEventListener("abort", forward);
    signal.removeEventListener("abort", forward);
  }
}

export async function callWithFallback({
  signal,
  store,
  candidates,
  messages,
  tools,
  temperature,
  maxTokens,
  reasoningEffort,
  profileReasoningEffort,
  disableReasoningEffort = false,
  lastProviderId = "",
  lastModel = "",
  autoFallbackOnAnomaly
} = {}) {
  checkCancelled(signal);
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new Error("未配置任何可用的候选模型，请先在控制台中启用渠道并绑定模型");
  }

  const shouldGuardAnomaly =
    typeof autoFallbackOnAnomaly === "boolean"
      ? autoFallbackOnAnomaly
      : (store?.readRawConfig?.()?.worker?.autoFallbackOnAnomaly !== false);

  const attempts = [];
  const validCandidates = [];
  const halfOpenSkipped = [];

  for (const cand of candidates) {
    const provider = store.getProviderWithSecret(cand.providerId);
    if (!provider) {
      attempts.push({ providerId: cand.providerId, model: cand.model || "", status: "skipped", reason: "渠道不存在" });
      continue;
    }
    if (!provider.enabled) {
      attempts.push({ providerId: provider.id, model: cand.model || "", status: "skipped", reason: "渠道已停用" });
      continue;
    }
    if (!provider.apiKey && !isLocalUrl(provider.baseUrl)) {
      attempts.push({ providerId: provider.id, model: cand.model || "", status: "skipped", reason: "未配置 API Key" });
      continue;
    }
    const model = String(cand.model || provider.defaultModel || provider.models?.[0] || "").trim();
    if (!model) {
      attempts.push({ providerId: provider.id, model: "", status: "skipped", reason: "渠道未配置模型名" });
      continue;
    }
    if (store.isCircuitOpen(provider.id)) {
      halfOpenSkipped.push({ provider, model });
      continue;
    }
    validCandidates.push({ provider, model });
  }

  // If every otherwise-valid candidate is currently circuit-open, probe the one closest to cooldown expiry.
  if (validCandidates.length === 0 && halfOpenSkipped.length > 0) {
    const breakerStates = store.getBreakerStates();
    halfOpenSkipped.sort((a, b) => {
      const remA = breakerStates[a.provider.id]?.remainingSec ?? 0;
      const remB = breakerStates[b.provider.id]?.remainingSec ?? 0;
      return remA - remB;
    });
    const probe = halfOpenSkipped.shift();
    validCandidates.push({ ...probe, halfOpenProbe: true });
    for (const item of halfOpenSkipped) {
      attempts.push({ providerId: item.provider.id, model: item.model, status: "circuit_open", reason: "断路器冷却中" });
    }
  } else {
    for (const item of halfOpenSkipped) {
      attempts.push({ providerId: item.provider.id, model: item.model, status: "circuit_open", reason: "断路器冷却中" });
    }
  }

  if (validCandidates.length === 0) {
    const summary = attempts.map((a) => `${a.providerId}${a.model ? ":" + a.model : ""} (${a.reason})`).join("; ");
    throw new Error(`没有可执行的有效模型候选：${summary || "请先配置渠道 API Key 并启用"}`);
  }

  let lastSoftAnomalyPayload = null;
  const wastedUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0 };
  const addUsage = (target, src) => {
    if (!src) return;
    target.promptTokens += Number(src.promptTokens || 0);
    target.completionTokens += Number(src.completionTokens || 0);
    target.totalTokens += Number(src.totalTokens || 0);
    target.cachedTokens += Number(src.cachedTokens || 0);
  };
  const mergeWithWastedUsage = (baseUsage) => ({
    promptTokens: Number(baseUsage?.promptTokens || 0) + wastedUsage.promptTokens,
    completionTokens: Number(baseUsage?.completionTokens || 0) + wastedUsage.completionTokens,
    totalTokens: Number(baseUsage?.totalTokens || 0) + wastedUsage.totalTokens,
    cachedTokens: Number(baseUsage?.cachedTokens || 0) + wastedUsage.cachedTokens
  });

  for (let i = 0; i < validCandidates.length; i++) {
    checkCancelled(signal);
    const { provider, model, halfOpenProbe } = validCandidates[i];
    const started = Date.now();
    const effectiveEffort = disableReasoningEffort
      ? ""
      : resolveEffectiveReasoningEffort({
          overrideEffort: reasoningEffort,
          profileEffort: profileReasoningEffort,
          provider,
          model
        });
    try {
      const preparedMessages = applyModelAdapterToMessages(
        sanitizeMessagesForProvider(
          messages,
          provider.id,
          model,
          lastProviderId,
          lastModel,
          {
            isReasoningModel: resolveIsReasoningFlag(provider, model)
          }
        ),
        model
      );
      const result = await requestWithTimeout({
        provider,
        model,
        messages: preparedMessages,
        tools,
        temperature,
        maxTokens,
        reasoningEffort: effectiveEffort
      }, signal);
      checkCancelled(signal);

      const anomaly = shouldGuardAnomaly ? classifyResponseAnomaly(result) : { anomalous: false };
      if (anomaly.anomalous) {
        const hasMoreCandidates = i < validCandidates.length - 1;
        if (hasMoreCandidates) {
          addUsage(wastedUsage, result.usage);
          attempts.push({
            providerId: provider.id,
            providerName: provider.name,
            model,
            ...(result.reasoningEffort ? { reasoningEffort: result.reasoningEffort } : {}),
            ...(result.reasoningEffortDropped ? { reasoningEffortDropped: true } : {}),
            status: "anomaly_fallback",
            anomalyCode: anomaly.code,
            halfOpenProbe: Boolean(halfOpenProbe),
            latencyMs: Date.now() - started,
            reason: anomaly.reason
          });
          if (anomaly.code !== "empty_response" && String(result.content || "").trim()) {
            lastSoftAnomalyPayload = {
              ...result,
              providerId: provider.id,
              providerName: provider.name,
              model,
              anomalyDetected: anomaly
            };
          }
          continue;
        }
        // 已是最后一个候选：若此前保留过可读的软异常回复且本次为空响应，优先退回可读回复；否则返回本次结果并附带 anomalyDetected
        store.recordSuccess(provider.id);
        attempts.push({
          providerId: provider.id,
          providerName: provider.name,
          model,
          ...(result.reasoningEffort ? { reasoningEffort: result.reasoningEffort } : {}),
          ...(result.reasoningEffortDropped ? { reasoningEffortDropped: true } : {}),
          status: "ok",
          anomalyCode: anomaly.code,
          halfOpenProbe: Boolean(halfOpenProbe),
          latencyMs: Date.now() - started,
          reason: anomaly.reason
        });
        const usePrevSoft = anomaly.code === "empty_response" && Boolean(lastSoftAnomalyPayload);
        if (usePrevSoft) {
          addUsage(wastedUsage, result.usage);
        }
        const chosen = usePrevSoft
          ? lastSoftAnomalyPayload
          : {
              ...result,
              providerId: provider.id,
              providerName: provider.name,
              model,
              anomalyDetected: anomaly
            };
        return {
          ...chosen,
          usage: mergeWithWastedUsage(usePrevSoft ? null : chosen.usage),
          ...(wastedUsage.totalTokens > 0 ? { wastedUsage } : {}),
          attempts,
          fallbackUsed: attempts.some((a) => a.status === "failed" || a.status === "circuit_open" || a.status === "anomaly_fallback")
        };
      }

      store.recordSuccess(provider.id);
      attempts.push({
        providerId: provider.id,
        providerName: provider.name,
        model,
        ...(result.reasoningEffort ? { reasoningEffort: result.reasoningEffort } : {}),
        ...(result.reasoningEffortDropped ? { reasoningEffortDropped: true } : {}),
        status: "ok",
        halfOpenProbe: Boolean(halfOpenProbe),
        latencyMs: Date.now() - started
      });
      return {
        ...result,
        usage: mergeWithWastedUsage(result.usage),
        ...(wastedUsage.totalTokens > 0 ? { wastedUsage } : {}),
        providerId: provider.id,
        providerName: provider.name,
        model,
        attempts,
        fallbackUsed: attempts.some((a) => a.status === "failed" || a.status === "circuit_open" || a.status === "anomaly_fallback")
      };
    } catch (err) {
      checkCancelled(signal);
      const msg = err?.message || String(err);
      store.recordFailure(provider.id, msg);
      attempts.push({
        providerId: provider.id,
        providerName: provider.name,
        model,
        ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
        status: "failed",
        latencyMs: Date.now() - started,
        reason: msg
      });
    }
  }

  if (lastSoftAnomalyPayload) {
    return {
      ...lastSoftAnomalyPayload,
      usage: mergeWithWastedUsage(null),
      ...(wastedUsage.totalTokens > 0 ? { wastedUsage } : {}),
      attempts,
      fallbackUsed: true
    };
  }

  const detail = attempts
    .map((a) => `[${a.providerId}${a.model ? ":" + a.model : ""}] ${a.status}: ${a.reason || ""}`)
    .join(" | ");
  throw new Error(`全部候选模型均执行失败：${detail}`);
}
