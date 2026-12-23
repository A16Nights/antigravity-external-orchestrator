import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkTmp as makeTempDir, rmTmp as removeTempDir } from "./helpers.mjs";
import { OrchestratorStore } from "../lib/store.mjs";
import {
  normalizeReasoningEffort,
  normalizeModelReasoningEffortMap,
  extractUpstreamModelReasoning,
  normalizeUpstreamModelReasoningMap,
  fetchProviderModelsWithMeta,
  resolveEffectiveReasoningEffort,
  applyOpenAIReasoningEffort,
  applyAnthropicReasoningEffort,
  isUnsupportedReasoningParamError
} from "../lib/reasoning-effort.mjs";
import { callOpenAI, callAnthropic, callWithFallback } from "../lib/llm-client.mjs";
import { generateOnce, executeWorkerTask } from "../lib/executor.mjs";

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch {}
      handler(req, res, body);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

test("reasoning-effort: normalization defaults to empty string and enforces valid levels", () => {
  assert.equal(normalizeReasoningEffort(undefined), "");
  assert.equal(normalizeReasoningEffort(null), "");
  assert.equal(normalizeReasoningEffort(""), "");
  assert.equal(normalizeReasoningEffort("default"), "");
  assert.equal(normalizeReasoningEffort("DEFAULT"), "");
  assert.equal(normalizeReasoningEffort("auto"), "");
  assert.equal(normalizeReasoningEffort("invalid_tier"), "");

  assert.equal(normalizeReasoningEffort("none"), "none");
  assert.equal(normalizeReasoningEffort(" Minimal "), "minimal");
  assert.equal(normalizeReasoningEffort("LOW"), "low");
  assert.equal(normalizeReasoningEffort("medium"), "medium");
  assert.equal(normalizeReasoningEffort("high"), "high");
  assert.equal(normalizeReasoningEffort("XHIGH"), "xhigh");

  const cleaned = normalizeModelReasoningEffortMap(
    {
      "model-a": "high",
      "model-b": "default",
      "model-c": "",
      "model-d": "LOW",
      "model-removed": "xhigh"
    },
    ["model-a", "model-b", "model-c", "model-d"]
  );
  assert.deepEqual(cleaned, { "model-a": "high", "model-d": "low" });
});

test("reasoning-effort: precedence is override > profile > per-model > provider-default > default('')", () => {
  const provider = {
    defaultReasoningEffort: "low",
    modelReasoningEffort: { "m-pro": "medium" }
  };

  assert.equal(
    resolveEffectiveReasoningEffort({ overrideEffort: "xhigh", profileEffort: "high", provider, model: "m-pro" }),
    "xhigh"
  );
  assert.equal(
    resolveEffectiveReasoningEffort({ overrideEffort: "default", profileEffort: "high", provider, model: "m-pro" }),
    "high"
  );
  assert.equal(
    resolveEffectiveReasoningEffort({ overrideEffort: "", profileEffort: "", provider, model: "m-pro" }),
    "medium"
  );
  assert.equal(
    resolveEffectiveReasoningEffort({ overrideEffort: "", profileEffort: "", provider, model: "m-other" }),
    "low"
  );
  assert.equal(
    resolveEffectiveReasoningEffort({ provider: {}, model: "m-other" }),
    ""
  );
});

test("reasoning-effort: OpenAI / OpenRouter / Anthropic payload mapping and default no-op", () => {
  // Default -> no mutation
  const defBody = { model: "gpt-test", messages: [] };
  const defRes = applyOpenAIReasoningEffort(defBody, { provider: { baseUrl: "https://api.openai.com/v1" }, effort: "default" });
  assert.equal(defRes.applied, false);
  assert.equal("reasoning_effort" in defBody, false);
  assert.equal("reasoning" in defBody, false);

  // Standard OpenAI-compat -> reasoning_effort
  const oaBody = { model: "gpt-test", messages: [] };
  const oaRes = applyOpenAIReasoningEffort(oaBody, { provider: { baseUrl: "http://127.0.0.1:8317/v1" }, effort: "high" });
  assert.equal(oaRes.applied, true);
  assert.equal(oaBody.reasoning_effort, "high");

  // OpenRouter -> unified reasoning object
  const orBody = { model: "anthropic/claude", messages: [] };
  applyOpenAIReasoningEffort(orBody, { provider: { preset: "openrouter", baseUrl: "https://openrouter.ai/api/v1" }, effort: "low" });
  assert.deepEqual(orBody.reasoning, { effort: "low", enabled: true });

  const orOffBody = { model: "anthropic/claude", messages: [] };
  applyOpenAIReasoningEffort(orOffBody, { provider: { baseUrl: "https://openrouter.ai/api/v1" }, effort: "none" });
  assert.deepEqual(orOffBody.reasoning, { effort: "none", enabled: false });

  // Anthropic -> thinking config + auto max_tokens raise + temperature strip
  const antDef = { model: "claude", max_tokens: 4096, temperature: 0.5, messages: [] };
  assert.equal(applyAnthropicReasoningEffort(antDef, { effort: "", explicitMaxTokens: false }).applied, false);
  assert.equal("thinking" in antDef, false);
  assert.equal(antDef.temperature, 0.5);

  const antOff = { model: "claude", max_tokens: 4096, messages: [] };
  assert.equal(applyAnthropicReasoningEffort(antOff, { effort: "none", explicitMaxTokens: false }).applied, true);
  assert.deepEqual(antOff.thinking, { type: "disabled" });

  const antHigh = { model: "claude", max_tokens: 4096, temperature: 0.7, messages: [] };
  const antHighRes = applyAnthropicReasoningEffort(antHigh, { effort: "high", explicitMaxTokens: false });
  assert.equal(antHighRes.applied, true);
  assert.deepEqual(antHigh.thinking, { type: "enabled", budget_tokens: 8192 });
  assert.ok(antHigh.max_tokens > 8192);
  assert.equal("temperature" in antHigh, false);

  const antTiny = { model: "claude", max_tokens: 512, messages: [] };
  const antTinyRes = applyAnthropicReasoningEffort(antTiny, { effort: "xhigh", explicitMaxTokens: true });
  assert.equal(antTinyRes.applied, false);
  assert.equal("thinking" in antTiny, false);

  assert.equal(isUnsupportedReasoningParamError("HTTP 400: Unknown parameter: 'reasoning_effort'"), true);
  assert.equal(isUnsupportedReasoningParamError("HTTP 422: Extra inputs are not permitted: reasoning"), true);
  assert.equal(isUnsupportedReasoningParamError("HTTP 500: internal server error"), false);
});

test("store: persists default('') and per-model / provider / profile reasoningEffort cleanly", () => {
  const dir = makeTempDir("eo-effort-store-");
  try {
    const store = new OrchestratorStore(dir);
    // Builtin profiles default to "" (default reasoning effort)
    const initCfg = store.getPublicConfig();
    assert.equal(initCfg.routing.profiles.default.reasoningEffort, "");
    assert.equal(initCfg.routing.profiles.reasoner.reasoningEffort, "");

    const saved = store.upsertProvider({
      id: "hub",
      name: "Hub",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:8317/v1",
      models: ["m-fast", "m-pro", "m-default"],
      defaultModel: "m-fast",
      defaultReasoningEffort: "low",
      modelReasoningEffort: {
        "m-pro": "high",
        "m-default": "default",
        "m-ghost": "xhigh"
      }
    });
    assert.equal(saved.defaultReasoningEffort, "low");
    assert.deepEqual(saved.modelReasoningEffort, { "m-pro": "high" });

    store.upsertRoutingProfile({
      key: "architect",
      label: "架构师",
      primary: "hub:m-pro",
      reasoningEffort: "xhigh"
    });
    const afterProfile = store.getPublicConfig();
    assert.equal(afterProfile.routing.profiles.architect.reasoningEffort, "xhigh");

    // Removing a model cleans up its orphaned effort entry
    const updated = store.upsertProvider({
      id: "hub",
      name: "Hub",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:8317/v1",
      models: ["m-fast"],
      defaultModel: "m-fast",
      defaultReasoningEffort: "default"
    });
    assert.equal(updated.defaultReasoningEffort, "");
    assert.deepEqual(updated.modelReasoningEffort, {});
  } finally {
    removeTempDir(dir);
  }
});

test("callOpenAI & callAnthropic: auto-strip reasoning param on HTTP 400 unsupported error and retry", async () => {
  const seenOpenAI = [];
  const oaMock = await startMockServer((req, res, body) => {
    seenOpenAI.push(body);
    if ("reasoning_effort" in body) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Unknown parameter: 'reasoning_effort'" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok-after-strip" } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    }));
  });

  const seenAnthropic = [];
  const antMock = await startMockServer((req, res, body) => {
    seenAnthropic.push(body);
    if ("thinking" in body) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid field: thinking is not supported for this model" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      content: [{ type: "text", text: "ant-ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 4 }
    }));
  });

  try {
    const oaRes = await callOpenAI({
      provider: { id: "oa", protocol: "openai", baseUrl: `${oaMock.url}/v1`, apiKey: "k" },
      model: "legacy-chat",
      messages: [{ role: "user", content: "hi" }],
      reasoningEffort: "high"
    });
    assert.equal(oaRes.content, "ok-after-strip");
    assert.equal(oaRes.reasoningEffort, "");
    assert.equal(oaRes.reasoningEffortDropped, true);
    assert.equal(seenOpenAI.length, 2);
    assert.equal(seenOpenAI[0].reasoning_effort, "high");
    assert.equal("reasoning_effort" in seenOpenAI[1], false);

    const antRes = await callAnthropic({
      provider: { id: "ant", protocol: "anthropic", baseUrl: antMock.url, apiKey: "k" },
      model: "claude-legacy",
      messages: [{ role: "user", content: "hi" }],
      temperature: 0.3,
      reasoningEffort: "medium"
    });
    assert.equal(antRes.content, "ant-ok");
    assert.equal(antRes.reasoningEffort, "");
    assert.equal(antRes.reasoningEffortDropped, true);
    assert.equal(seenAnthropic.length, 2);
    assert.deepEqual(seenAnthropic[0].thinking, { type: "enabled", budget_tokens: 4096 });
    assert.equal("thinking" in seenAnthropic[1], false);
    assert.equal(seenAnthropic[1].temperature, 0.3);
  } finally {
    await oaMock.close();
    await antMock.close();
  }
});

test("e2e: default omits reasoning_effort, per-model & profile & override apply cleanly and respect fallback", async () => {
  const dir = makeTempDir("eo-effort-e2e-");
  const seen = [];
  const mock = await startMockServer((req, res, body) => {
    seen.push({ model: body.model, reasoning_effort: body.reasoning_effort });
    if (body.model === "m-fail") {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "upstream busy" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: `done:${body.model}` } }],
      usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 }
    }));
  });

  try {
    const store = new OrchestratorStore(dir);
    store.upsertProvider({
      id: "hub",
      name: "Hub",
      protocol: "openai",
      baseUrl: `${mock.url}/v1`,
      apiKey: "k",
      enabled: true,
      models: ["m-default", "m-high", "m-fail"],
      defaultModel: "m-default",
      modelReasoningEffort: {
        "m-high": "high",
        "m-fail": "xhigh"
      }
    });
    store.upsertRoutingProfile({
      key: "default",
      label: "默认",
      primary: "hub:m-default",
      fallbacks: []
    });
    store.upsertRoutingProfile({
      key: "fallback_test",
      label: "容灾测试",
      primary: "hub:m-fail",
      fallbacks: ["hub:m-default"]
    });
    store.upsertRoutingProfile({
      key: "low_role",
      label: "低档角色",
      primary: "hub:m-high",
      reasoningEffort: "low"
    });

    // 1. Default model with default profile -> no reasoning_effort sent
    const r1 = await generateOnce(store, { prompt: "hello", profile: "default", ignoreMasterSwitch: true });
    assert.equal(r1.reasoningEffort, "");
    assert.equal(seen[0].reasoning_effort, undefined);

    // 2. Direct call to m-high -> inherits per-model 'high'
    const r2 = await generateOnce(store, { prompt: "hello", provider: "hub", model: "m-high", ignoreMasterSwitch: true });
    assert.equal(r2.reasoningEffort, "high");
    assert.equal(seen[1].reasoning_effort, "high");

    // 3. Profile 'low_role' overrides m-high's 'high' -> 'low'
    const r3 = await generateOnce(store, { prompt: "hello", profile: "low_role", ignoreMasterSwitch: true });
    assert.equal(r3.reasoningEffort, "low");
    assert.equal(seen[2].reasoning_effort, "low");

    // 4. Explicit override 'minimal' overrides profile 'low'
    const r4 = await generateOnce(store, { prompt: "hello", profile: "low_role", reasoningEffort: "minimal", ignoreMasterSwitch: true });
    assert.equal(r4.reasoningEffort, "minimal");
    assert.equal(seen[3].reasoning_effort, "minimal");

    // 5. Fallback switches from m-fail (xhigh) to m-default (default -> undefined)
    const r5 = await generateOnce(store, { prompt: "hello", profile: "fallback_test", ignoreMasterSwitch: true });
    assert.equal(r5.model, "m-default");
    assert.equal(r5.reasoningEffort, "");
    assert.equal(seen[4].model, "m-fail");
    assert.equal(seen[4].reasoning_effort, "xhigh");
    assert.equal(seen[5].model, "m-default");
    assert.equal(seen[5].reasoning_effort, undefined);

    // 6. executeWorkerTask + resumeRunId preserves override reasoningEffort
    const w1 = await executeWorkerTask(store, {
      task: "brief check",
      cwd: dir,
      mode: "readonly",
      profile: "default",
      reasoningEffort: "medium",
      ignoreMasterSwitch: true
    });
    assert.equal(w1.reasoningEffort, "medium");
    assert.equal(seen[6].reasoning_effort, "medium");

    const w2 = await executeWorkerTask(store, {
      task: "follow up",
      cwd: dir,
      resumeRunId: w1.runId,
      ignoreMasterSwitch: true
    });
    assert.equal(w2.reasoningEffort, "medium");
    assert.equal(seen[7].reasoning_effort, "medium");

    // 7. resumeRunId with explicit reasoningEffort: "default" clears inherited effort
    const w3 = await executeWorkerTask(store, {
      task: "reset to default effort",
      cwd: dir,
      resumeRunId: w2.runId,
      reasoningEffort: "default",
      ignoreMasterSwitch: true
    });
    assert.equal(w3.reasoningEffort || "", "");
    assert.equal(seen[8].reasoning_effort, undefined);
  } finally {
    await mock.close();
    removeTempDir(dir);
  }
});

test("reasoning-effort: P1/P2 boundaries (Anthropic margin, prototype keys, empty allowedModels, error regex)", () => {
  // Anthropic explicitMaxTokens keeps >= 256 output margin
  const ant1100 = { model: "claude", max_tokens: 1100, messages: [] };
  const r1100 = applyAnthropicReasoningEffort(ant1100, { effort: "low", explicitMaxTokens: true });
  assert.equal(r1100.applied, false);
  assert.equal("thinking" in ant1100, false);

  const ant2048 = { model: "claude", max_tokens: 2048, temperature: 0.5, messages: [] };
  const r2048 = applyAnthropicReasoningEffort(ant2048, { effort: "high", explicitMaxTokens: true });
  assert.equal(r2048.applied, true);
  assert.equal(ant2048.thinking.budget_tokens, 2048 - 256);
  assert.equal("temperature" in ant2048, false);

  // Prototype pollution / forbidden keys & empty allowedModels
  const dirty = JSON.parse('{"__proto__":"high","constructor":"low","prototype":"medium","safe":"high"}');
  const cleaned = normalizeModelReasoningEffortMap(dirty);
  assert.deepEqual(cleaned, { safe: "high" });
  assert.equal(Object.hasOwn(cleaned, "__proto__"), false);
  assert.equal(Object.hasOwn(cleaned, "constructor"), false);

  const clearedOnEmpty = normalizeModelReasoningEffortMap({ safe: "high" }, []);
  assert.deepEqual(clearedOnEmpty, {});

  assert.equal(
    resolveEffectiveReasoningEffort({
      provider: { modelReasoningEffort: { safe: "high" } },
      model: "toString"
    }),
    ""
  );

  // Error classifier: underscore, Chinese, and thinking block exclusion
  assert.equal(isUnsupportedReasoningParamError("HTTP 400: reasoning_effort not_supported"), true);
  assert.equal(isUnsupportedReasoningParamError("HTTP 400: 该模型不支持 reasoning_effort 参数"), true);
  assert.equal(isUnsupportedReasoningParamError("HTTP 400: Invalid thinking block in messages[1]"), false);
});

test("e2e: wrap-up call omits reasoning_effort even when model/profile is xhigh; temperature-with-reasoning retries preserving effort", async () => {
  const dir = makeTempDir("eo-effort-wrap-");
  const seen = [];
  let callIndex = 0;
  const mock = await startMockServer((req, res, body) => {
    seen.push({
      model: body.model,
      max_tokens: body.max_tokens,
      temperature: body.temperature,
      reasoning_effort: body.reasoning_effort,
      hasTools: Array.isArray(body.tools) && body.tools.length > 0
    });
    callIndex++;
    if (body.model === "gpt-5-alias" && body.temperature !== undefined && body.reasoning_effort) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "temperature is not supported with reasoning_effort" } }));
      return;
    }
    if (body.model === "m-loop" && Array.isArray(body.tools) && body.tools.length > 0) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        choices: [{
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: "",
            tool_calls: [{ id: `tc_${callIndex}`, type: "function", function: { name: "list_dir", arguments: "{}" } }]
          }
        }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
      }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "wrapped-ok" } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    }));
  });

  try {
    const store = new OrchestratorStore(dir);
    store.upsertProvider({
      id: "hub",
      name: "Hub",
      protocol: "openai",
      baseUrl: `${mock.url}/v1`,
      apiKey: "k",
      enabled: true,
      models: ["m-loop", "gpt-5-alias"],
      defaultModel: "m-loop",
      defaultReasoningEffort: "low",
      modelReasoningEffort: { "m-loop": "xhigh", "gpt-5-alias": "high" }
    });
    store.upsertRoutingProfile({
      key: "default",
      label: "默认",
      primary: "hub:m-loop",
      reasoningEffort: "xhigh"
    });

    // 1. maxSteps: 1 -> step 1 runs with xhigh, wrap-up (max_tokens: 512) must omit reasoning_effort
    const w = await executeWorkerTask(store, {
      task: "inspect",
      cwd: dir,
      mode: "readonly",
      maxSteps: 1,
      ignoreMasterSwitch: true
    });
    assert.equal(w.status, "max_steps_reached");
    assert.equal(seen[0].hasTools, true);
    assert.equal(seen[0].reasoning_effort, "xhigh");
    assert.equal(seen[1].hasTools, false);
    assert.equal(seen[1].max_tokens, 512);
    assert.equal(seen[1].reasoning_effort, undefined);

    // 2. OpenAI non-regex alias model rejects temperature + reasoning_effort -> strips temperature and keeps effort
    const g = await generateOnce(store, {
      prompt: "hi",
      provider: "hub",
      model: "gpt-5-alias",
      temperature: 0.7,
      ignoreMasterSwitch: true
    });
    assert.equal(g.text, "wrapped-ok");
    assert.equal(g.reasoningEffort, "high");
    assert.equal(seen[2].temperature, 0.7);
    assert.equal(seen[2].reasoning_effort, "high");
    assert.equal(seen[3].temperature, undefined);
    assert.equal(seen[3].reasoning_effort, "high");

    // 3. Merging newly fetched models via upsertProvider preserves existing modelReasoningEffort & defaultReasoningEffort
    const existing = store.getProviderWithSecret("hub");
    const merged = Array.from(new Set([...(existing.models || []), "new-fetched-model"]));
    const saved = store.upsertProvider({
      id: existing.id,
      name: existing.name,
      protocol: existing.protocol,
      baseUrl: existing.baseUrl,
      models: merged
    });
    assert.equal(saved.defaultReasoningEffort, "low");
    assert.deepEqual(saved.modelReasoningEffort, { "m-loop": "xhigh", "gpt-5-alias": "high" });
  } finally {
    await mock.close();
    removeTempDir(dir);
  }
});

test("upstream reasoning metadata: extraction, normalization, store persistence, and /models fetch", async () => {
  assert.deepEqual(
    extractUpstreamModelReasoning({
      id: "m-a",
      supported_reasoning_efforts: ["low", "medium", "high", "invalid", "low"],
      default_reasoning_effort: "medium"
    }),
    { efforts: ["low", "medium", "high"], defaultEffort: "medium" }
  );
  assert.deepEqual(
    extractUpstreamModelReasoning({
      id: "m-b",
      reasoning: { efforts: [{ effort: "minimal" }, { effort: "xhigh" }], default_effort: "xhigh" }
    }),
    { efforts: ["minimal", "xhigh"], defaultEffort: "xhigh" }
  );
  assert.equal(extractUpstreamModelReasoning({ id: "m-plain", object: "model", owned_by: "openai" }), null);

  const dirtyUpstream = JSON.parse('{"__proto__":{"efforts":["high"]},"m-a":{"efforts":["low","high"],"defaultEffort":"low"}}');
  const cleaned = normalizeUpstreamModelReasoningMap(dirtyUpstream, ["m-a"]);
  assert.deepEqual(cleaned, { "m-a": { efforts: ["low", "high"], defaultEffort: "low" } });
  assert.equal(Object.hasOwn(cleaned, "__proto__"), false);

  const dir = makeTempDir("eo-upstream-effort-");
  const mock = await startMockServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      data: [
        { id: "m-up", supported_reasoning_efforts: ["low", "high"], default_reasoning_effort: "high" },
        { id: "m-plain", object: "model" }
      ]
    }));
  });
  try {
    const fetched = await fetchProviderModelsWithMeta({ protocol: "openai", baseUrl: mock.url, apiKey: "sk-test" });
    assert.deepEqual(fetched.models, ["m-up", "m-plain"]);
    assert.deepEqual(fetched.upstreamModelReasoning, {
      "m-up": { efforts: ["low", "high"], defaultEffort: "high" }
    });

    const store = new OrchestratorStore(dir);
    store.upsertProvider({
      id: "up-hub",
      name: "UpHub",
      protocol: "openai",
      baseUrl: mock.url,
      apiKey: "sk-test",
      models: fetched.models,
      upstreamModelReasoning: fetched.upstreamModelReasoning
    });
    const reloaded = new OrchestratorStore(dir).getPublicConfig().providers.find((p) => p.id === "up-hub");
    assert.deepEqual(reloaded.upstreamModelReasoning, {
      "m-up": { efforts: ["low", "high"], defaultEffort: "high" }
    });
  } finally {
    await mock.close();
    removeTempDir(dir);
  }
});
