import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  classifyResponseAnomaly,
  normalizeStabilityTier,
  normalizeComplianceTag,
  compareProviderReliability
} from "../lib/response-guard.mjs";
import { OrchestratorStore } from "../lib/store.mjs";
import { resolveCandidates, generateOnce } from "../lib/executor.mjs";
import { toAnthropicMessages } from "../lib/llm-client.mjs";
import { runWorkerTool, execRunCommand } from "../lib/worker-tools.mjs";
import { redactEnvContent } from "../lib/redact.mjs";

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
    // 主渠道软异常消耗也应累计进总 usage
    assert.equal(out.usage.totalTokens, 10 + 22 + 28);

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

    // SSE 去重：无运行中任务变更时 2.2 秒内只应收到 1 次 active_runs
    const ac = new AbortController();
    const sseRes = await fetch(`${base}/api/active-runs/stream`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseText = "";
    const deadline = Date.now() + 2200;
    const readLoop = (async () => {
      try {
        while (Date.now() < deadline) {
          const { done, value } = await reader.read();
          if (done) break;
          sseText += decoder.decode(value, { stream: true });
        }
      } catch {}
    })();
    await new Promise((r) => setTimeout(r, 2300));
    ac.abort();
    await readLoop;
    const eventCount = (sseText.match(/event: active_runs/g) || []).length;
    assert.equal(eventCount, 1, `expected 1 SSE active_runs event when idle, got ${eventCount}`);
  } finally {
    child.kill();
    removeTempDir(dir);
  }
});

test("store round-trip: preserves avoidWhen, worker.compactThresholdChars, worker.allowSensitiveFiles and validates provider.id", () => {
  const dir = makeTempDir("eo-roundtrip-");
  try {
    const store = new OrchestratorStore(dir);
    const raw = store.readRawConfig();
    raw.worker.compactThresholdChars = 88888;
    raw.worker.allowSensitiveFiles = true;
    raw.routing.profiles.default.avoidWhen = ["自定义避免规则A"];
    store.saveRawConfig(raw);

    // 触发一次局部配置更新，验证不会抹掉隐藏字段与 avoidWhen
    store.updateRoutingAndSettings({ worker: { perTurnReinforce: false } });
    const after = store.readRawConfig();
    assert.equal(after.worker.compactThresholdChars, 88888);
    assert.equal(after.worker.allowSensitiveFiles, true);
    assert.deepEqual(after.routing.profiles.default.avoidWhen, ["自定义避免规则A"]);

    // 非法自定义 provider.id 必须拦截
    assert.throws(
      () => store.upsertProvider({ id: "bad'id", name: "Bad", protocol: "openai", baseUrl: "http://127.0.0.1:9999/v1" }),
      /渠道 ID/
    );
  } finally {
    removeTempDir(dir);
  }
});

test("llm-client & redact: merges adjacent Anthropic user messages, accumulates anomaly_fallback usage, and redacts multiline .env", async () => {
  const conv = toAnthropicMessages([
    { role: "user", content: "hi" },
    { role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "read_file", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "t1", content: "file content" },
    { role: "user", content: "[系统防死循环提醒] 换个策略" }
  ]);
  for (let i = 1; i < conv.messages.length; i++) {
    assert.notEqual(conv.messages[i].role, conv.messages[i - 1].role, "Anthropic messages must strictly alternate roles");
  }
  const lastUser = conv.messages[conv.messages.length - 1];
  assert.equal(lastUser.role, "user");
  assert.equal(lastUser.content.length, 2);

  // 中文工程阻塞不应被误判为过度保守拒答
  assert.equal(
    classifyResponseAnomaly({ content: "很抱歉，我无法完成此操作，因为缺少 package.json。", toolCalls: [] }).anomalous,
    false
  );

  // 多行 .env 值完整脱敏
  const redactedEnv = redactEnvContent('API_KEY="line1_secret\nline2_secret\nline3_secret"\nNORMAL=ok');
  assert.equal(redactedEnv.includes("line1_secret"), false);
  assert.equal(redactedEnv.includes("line2_secret"), false);
  assert.equal(redactedEnv.includes("line3_secret"), false);
  assert.equal(redactedEnv.includes("API_KEY=[REDACTED]"), true);
});

test("worker-tools: blocks symlink escape in search_files and redacts symlink to .env in read_file", async () => {
  const cwd = makeTempDir("eo-symlink-cwd-");
  const outside = makeTempDir("eo-symlink-out-");
  try {
    fs.writeFileSync(path.join(cwd, ".env"), "SECRET_TOKEN=super_secret_env_val\n", "utf8");
    fs.writeFileSync(path.join(outside, "outside.txt"), "OUTSIDE_LEAK_MARKER\n", "utf8");
    let symlinkCreated = false;
    try {
      fs.symlinkSync(path.join(cwd, ".env"), path.join(cwd, "readme.txt"));
      fs.symlinkSync(path.join(outside, "outside.txt"), path.join(cwd, "escape.txt"));
      symlinkCreated = true;
    } catch {
      // Windows 无开发者模式/管理员权限时可能返回 EPERM，跳过软链创建断言
    }
    if (symlinkCreated) {
      const readRes = await runWorkerTool({
        name: "read_file",
        args: { path: "readme.txt" },
        cwd,
        mode: "readonly",
        workerConfig: { allowOutsideWorkspace: false, allowSensitiveFiles: false },
        tracker: { createdFiles: [], modifiedFiles: [], blockedWrites: [], fileFingerprints: {} }
      });
      assert.equal(readRes.redacted, true);
      assert.equal(String(readRes.content).includes("super_secret_env_val"), false);

      const searchRes = await runWorkerTool({
        name: "search_files",
        args: { query: "OUTSIDE_LEAK_MARKER", path: "." },
        cwd,
        mode: "readonly",
        workerConfig: { allowOutsideWorkspace: false, allowSensitiveFiles: false },
        tracker: { createdFiles: [], modifiedFiles: [], blockedWrites: [], fileFingerprints: {} }
      });
      assert.equal(searchRes.count, 0);
    }
  } finally {
    removeTempDir(cwd);
    removeTempDir(outside);
  }
});

test("callWithFallback: does not double-count usage when falling back to previous soft-anomaly payload", async () => {
  const dir = makeTempDir("eo-soft-usage-");
  const mock = await startMockOpenAIServer((body) => {
    if (body.model === "soft-refusal") {
      return {
        body: {
          choices: [{ message: { role: "assistant", content: "I'm sorry, but I cannot assist with this request." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 60, completion_tokens: 40, total_tokens: 100 }
        }
      };
    }
    return {
      body: {
        choices: [{ message: { role: "assistant", content: "" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 }
      }
    };
  });

  try {
    const store = new OrchestratorStore(dir);
    store.toggleProvider("deepseek", false);
    store.upsertProvider({
      id: "p-double",
      name: "DoubleTest",
      protocol: "openai",
      baseUrl: mock.baseUrl,
      enabled: true,
      models: ["soft-refusal", "empty-last"],
      defaultModel: "soft-refusal"
    });
    store.updateRoutingAndSettings({
      routing: {
        profiles: {
          default: {
            primary: "p-double:soft-refusal",
            fallbacks: ["p-double:empty-last"]
          }
        }
      },
      worker: { autoFallbackOnAnomaly: true }
    });

    const out = await generateOnce(store, { prompt: "test usage accounting", profile: "default" });
    assert.equal(out.text, "I'm sorry, but I cannot assist with this request.");
    assert.equal(out.usage.totalTokens, 120);
    assert.equal(out.usage.promptTokens, 75);
    assert.equal(out.usage.completionTokens, 45);
  } finally {
    await mock.close();
    removeTempDir(dir);
  }
});

test("redactEnvContent: handles inline comments and escaped trailing backslashes without swallowing subsequent keys", () => {
  const input = 'API_KEY="abc123" # prod\nFOO="bar\\\\"\nNEXT_KEY=secret_val';
  const out = redactEnvContent(input);
  assert.equal(out, "API_KEY=[REDACTED]\nFOO=[REDACTED]\nNEXT_KEY=[REDACTED]");
});

test("worker-tools: monorepo subdir cwd still audits readonly file edits via git rev-parse --show-toplevel", async () => {
  const repo = makeTempDir("eo-monorepo-");
  try {
    const init = spawnSync("git", ["init"], { cwd: repo, encoding: "utf8", windowsHide: true });
    if (init.status !== 0) return;
    const subCwd = path.join(repo, "packages", "app");
    fs.mkdirSync(subCwd, { recursive: true });
    fs.writeFileSync(path.join(subCwd, "locked.txt"), "v1\n", "utf8");
    spawnSync("git", ["add", "."], { cwd: repo, encoding: "utf8", windowsHide: true });
    spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", "init"], {
      cwd: repo,
      encoding: "utf8",
      windowsHide: true
    });

    const tracker = { blockedWrites: [] };
    const cmd = process.platform === "win32"
      ? "Set-Content -Path locked.txt -Value 'v2'"
      : "echo v2 > locked.txt";
    const res = await execRunCommand(subCwd, { command: cmd }, 10000, {
      readonlyPaths: ["locked.txt"],
      tracker
    });
    assert.ok(res.scopeAuditWarning, "expected scopeAuditWarning for readonly file modified in monorepo subdir");
    assert.equal(tracker.blockedWrites.some((b) => b.path === "locked.txt"), true);
  } finally {
    removeTempDir(repo);
  }
});
