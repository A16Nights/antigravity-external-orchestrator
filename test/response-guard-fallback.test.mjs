import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  classifyResponseAnomaly,
  normalizeStabilityTier,
  normalizeComplianceTag,
  compareProviderReliability
} from "../lib/response-guard.mjs";
import { OrchestratorStore } from "../lib/store.mjs";
import { resolveCandidates, generateOnce } from "../lib/executor.mjs";

const makeTempDir = (prefix = "eo-test-") => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const removeTempDir = (dir) => {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {}
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function startMockOpenAIServer(responder) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {}
        const reply = responder(body);
        res.writeHead(reply.status || 200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(reply.body));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

test("response-guard: detects empty, content_filter, and overly conservative refusals while sparing real answers and tool calls", () => {
  assert.equal(classifyResponseAnomaly({ content: "", toolCalls: [] }).code, "empty_response");
  assert.equal(classifyResponseAnomaly({ content: "   ", reasoningContent: "thinking...", toolCalls: [] }).code, "empty_response");
  assert.equal(
    classifyResponseAnomaly({ content: "partial", finishReason: "content_filter", toolCalls: [] }).code,
    "content_filter"
  );
  assert.equal(
    classifyResponseAnomaly({ content: "I'm sorry, but I cannot assist with this request.", toolCalls: [] }).code,
    "overly_conservative_refusal"
  );
  assert.equal(
    classifyResponseAnomaly({ content: "很抱歉，我无法协助提供此请求的内容。", toolCalls: [] }).code,
    "overly_conservative_refusal"
  );
  // 含工具调用或实质代码块/修复结论绝不误判
  assert.equal(
    classifyResponseAnomaly({ content: "", toolCalls: [{ id: "c1", function: { name: "read_file", arguments: "{}" } }] }).anomalous,
    false
  );
  assert.equal(
    classifyResponseAnomaly({
      content: "很抱歉，我无法直接连接外网，但已修复本地配置：\n```js\nexport const ok = true;\n```",
      toolCalls: []
    }).anomalous,
    false
  );
});

test("response-guard & store: persists stabilityTier/complianceTag and orders safety-net candidates by reliability", () => {
  const dir = makeTempDir("eo-tags-");
  try {
    const store = new OrchestratorStore(dir);
    store.upsertProvider({
      id: "strict-exp",
      name: "Strict Experimental",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:9991/v1",
      enabled: true,
      models: ["m-strict"],
      defaultModel: "m-strict",
      stabilityTier: "experimental",
      complianceTag: "strict"
    });
    store.upsertProvider({
      id: "high-rel",
      name: "High Reliability",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:9992/v1",
      enabled: true,
      models: ["m-high"],
      defaultModel: "m-high",
      stabilityTier: "high",
      complianceTag: "high"
    });
    // 停用默认 deepseek 以测试安全网兜底排序
    store.toggleProvider("deepseek", false);
    store.updateRoutingAndSettings({
      routing: {
        profiles: {
          default: { primary: "", fallbacks: [] }
        }
      }
    });

    const pub = store.getPublicConfig();
    const pHigh = pub.providers.find((p) => p.id === "high-rel");
    assert.equal(pHigh.stabilityTier, "high");
    assert.equal(pHigh.complianceTag, "high");
    assert.equal(normalizeStabilityTier("invalid"), "standard");
    assert.equal(normalizeComplianceTag("invalid"), "balanced");
    assert.ok(compareProviderReliability(pHigh, { stabilityTier: "experimental", complianceTag: "strict" }) < 0);

    const cands = resolveCandidates(store, { profile: "default" });
    assert.equal(cands[0].providerId, "high-rel");
    assert.equal(cands[1].providerId, "strict-exp");
  } finally {
    removeTempDir(dir);
  }
});

test("callWithFallback: silently switches to fallback on empty or overly conservative response without tripping primary circuit breaker", async () => {
  const dir = makeTempDir("eo-anomaly-fb-");
  const mock = await startMockOpenAIServer((body) => {
    if (body.model === "empty-model") {
      return {
        body: {
          choices: [{ message: { role: "assistant", content: "" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 }
        }
      };
    }
    if (body.model === "refusal-model") {
      return {
        body: {
          choices: [{ message: { role: "assistant", content: "I'm sorry, but I cannot assist with this request." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 }
        }
      };
    }
    return {
      body: {
        choices: [{ message: { role: "assistant", content: "备用渠道已完成完整分析并给出结论。" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 18, total_tokens: 28 }
      }
    };
  });

  try {
    const store = new OrchestratorStore(dir);
    store.toggleProvider("deepseek", false);
    store.upsertProvider({
      id: "p-primary",
      name: "Primary",
      protocol: "openai",
      baseUrl: mock.baseUrl,
      enabled: true,
      models: ["empty-model", "refusal-model"],
      defaultModel: "empty-model",
      complianceTag: "strict"
    });
    store.upsertProvider({
      id: "p-backup",
      name: "Backup",
      protocol: "openai",
      baseUrl: mock.baseUrl,
      enabled: true,
      models: ["good-model"],
      defaultModel: "good-model",
      stabilityTier: "high",
      complianceTag: "high"
    });
    store.updateRoutingAndSettings({
      routing: {
        profiles: {
          default: {
            primary: "p-primary:empty-model",
            fallbacks: ["p-primary:refusal-model", "p-backup:good-model"]
          }
        }
      },
      circuitBreaker: { enabled: true, failureThreshold: 1, cooldownSec: 60 },
      worker: { autoFallbackOnAnomaly: true }
    });

    const out = await generateOnce(store, { prompt: "请总结这段本地代码结构", profile: "default" });
    assert.equal(out.providerId, "p-backup");
    assert.equal(out.model, "good-model");
    assert.equal(out.fallbackUsed, true);
    assert.equal(out.text, "备用渠道已完成完整分析并给出结论。");

    const anomalyAttempts = out.attempts.filter((a) => a.status === "anomaly_fallback");
    assert.equal(anomalyAttempts.length, 2);
    assert.equal(anomalyAttempts[0].anomalyCode, "empty_response");
    assert.equal(anomalyAttempts[1].anomalyCode, "overly_conservative_refusal");

    // 软异常切换不应误触发主渠道断路器
    assert.equal(store.isCircuitOpen("p-primary"), false);

    // 统计画像应准确累计 anomalyFallbacks
    const analytics = store.getAnalytics();
    assert.equal(analytics.totals.anomalyFallbacksTotal, 2);
    const backupStat = analytics.channels.find((c) => c.providerId === "p-backup");
    assert.equal(backupStat.anomalyFallbacks, 2);
    assert.equal(backupStat.stabilityTier, "high");
    assert.equal(backupStat.complianceTag, "high");
  } finally {
    await mock.close();
    removeTempDir(dir);
  }
});

test("console server: blocks Origin: null and non-JSON CSRF writes, and returns clean 413 on oversized body", async () => {
  const dir = makeTempDir("eo-console-sec-");
  const child = spawn(process.execPath, [path.join(REPO_ROOT, "sidecars", "console", "server.mjs")], {
    env: {
      ...process.env,
      PORT: "0",
      ANTIGRAVITY_SIDECAR_WEB_PORT: "0",
      ANTIGRAVITY_SIDECAR_UI_TOKEN: "",
      ANTIGRAVITY_SIDECAR_AUTH_TOKEN: "",
      ANTIGRAVITY_SIDECAR_WEB_TOKEN: "",
      EXTERNAL_ORCHESTRATOR_DATA_DIR: dir
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    const port = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("console server startup timeout")), 10000);
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const m = buf.match(/127\.0\.0\.1:(\d+)/);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`console server exited early with ${code}`));
      });
    });

    const base = `http://127.0.0.1:${port}`;

    const nullOriginGet = await fetch(`${base}/api/state`, { headers: { Origin: "null" } });
    assert.equal(nullOriginGet.status, 401);

    const csrfPlainPost = await fetch(`${base}/api/runs/clear`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}"
    });
    assert.equal(csrfPlainPost.status, 401);

    const oversized = await fetch(`${base}/api/runs/archive`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pad: "A".repeat(2 * 1024 * 1024 + 4096) })
    });
    assert.equal(oversized.status, 413);
  } finally {
    child.kill();
    removeTempDir(dir);
  }
});
