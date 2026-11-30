import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { OrchestratorStore } from "../lib/store.mjs";
import { executeWorkerTask } from "../lib/executor.mjs";
import { loadProjectConfig } from "../lib/project-config.mjs";
import { mkTmp, rmTmp, sleep } from "./helpers.mjs";

// ---------------------------------------------------------------------------
// 本地 Mock OpenAI 兼容服务：按首条 user 消息里的指令决定返回什么工具调用
//   DIRECTIVE {"tool":"write_file","raw":"<arguments 原文>","delay":0}
// 收到工具结果后返回最终文本；记录每次请求顺序供并发写域锁断言
// ---------------------------------------------------------------------------
let server;
let baseUrl;
const requestLog = [];

function parseDirective(messages) {
  const user = messages.find((m) => m.role === "user");
  const m = String(user?.content || "").match(/DIRECTIVE (\{.*\})/);
  return m ? JSON.parse(m[1]) : {};
}

before(async () => {
  server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body || "{}");
    const messages = payload.messages || [];
    const d = parseDirective(messages);
    const hasTool = messages.some((m) => m.role === "tool");
    requestLog.push(`${d.tag || "?"}:${hasTool ? "final" : "tool"}`);
    if (d.delay) await sleep(d.delay);
    const message = hasTool
      ? { role: "assistant", content: `done ${d.tag || ""}`.trim() }
      : {
        role: "assistant",
        content: "",
        tool_calls: [{ id: `call_${requestLog.length}`, type: "function", function: { name: d.tool, arguments: d.raw } }]
      };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ index: 0, message, finish_reason: hasTool ? "stop" : "tool_calls" }],
      usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 600 } }
    }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
});

after(() => new Promise((r) => server.close(r)));

function makeStore() {
  const dataDir = mkTmp("eo-data-");
  const store = new OrchestratorStore(dataDir);
  const provider = store.upsertProvider({
    name: "Mock",
    protocol: "openai",
    baseUrl,
    apiKey: "",
    models: ["mock-model"],
    defaultModel: "mock-model",
    pricing: { currency: "CNY", inputPer1M: 2, outputPer1M: 8, cachedInputPer1M: 0.5 }
  });
  return { store, dataDir, providerId: provider.id };
}

function directive(obj) {
  return `DIRECTIVE ${JSON.stringify(obj)}`;
}

test("e2e: 畸形工具参数自动修复后正常落盘，账本按缓存单价计费", async () => {
  const { store, dataDir, providerId } = makeStore();
  const cwd = mkTmp();
  try {
    const raw = '```json\n{"path":"out/hello.txt","content":"hi",}\n```';
    const res = await executeWorkerTask(store, {
      task: directive({ tag: "fix", tool: "write_file", raw }),
      cwd,
      mode: "edit",
      provider: providerId
    });
    assert.equal(res.status, "completed");
    assert.equal(fs.readFileSync(path.join(cwd, "out/hello.txt"), "utf8"), "hi");
    assert.deepEqual(res.createdFiles, ["out/hello.txt"]);
    assert.equal(res.usage.cachedTokens, 1200);

    const a = store.getAnalytics();
    assert.equal(a.totals.cachedTokensTotal, 1200);
    assert.equal(a.totals.cacheHitRate, 60);
    // 2000 输入（其中 1200 命中缓存）+ 100 输出
    const expected = (800 / 1e6) * 2 + (1200 / 1e6) * 0.5 + (100 / 1e6) * 8;
    assert.ok(Math.abs(a.totals.estimatedCostCNY - Math.round(expected * 10000) / 10000) < 1e-9);
  } finally {
    rmTmp(cwd);
    rmTmp(dataDir);
  }
});

test("e2e: 无法修复的参数转为 INVALID_TOOL_ARGS 反馈，不中断 Run", async () => {
  const { store, dataDir, providerId } = makeStore();
  const cwd = mkTmp();
  try {
    const res = await executeWorkerTask(store, {
      task: directive({ tag: "bad", tool: "write_file", raw: '{"path": "x.txt", "content": "oops' }),
      cwd,
      mode: "edit",
      provider: providerId
    });
    assert.equal(res.status, "completed");
    assert.equal(res.trace[0].tools[0].ok, false);
    assert.match(res.trace[0].tools[0].preview, /INVALID_TOOL_ARGS/);
    assert.equal(fs.existsSync(path.join(cwd, "x.txt")), false);
  } finally {
    rmTmp(cwd);
    rmTmp(dataDir);
  }
});

test("e2e: 项目级 readonlyPaths 优先于 allowedPaths=**", async () => {
  const { store, dataDir, providerId } = makeStore();
  const cwd = mkTmp();
  try {
    fs.writeFileSync(path.join(cwd, ".external-orchestrator.json"), JSON.stringify({ readonlyPaths: ["migrations/**"] }));
    const cfg = loadProjectConfig(cwd);
    assert.deepEqual(cfg.readonlyPaths, ["migrations/**"]);
    const res = await executeWorkerTask(store, {
      task: directive({ tag: "ro", tool: "write_file", raw: JSON.stringify({ path: "migrations/001.sql", content: "drop table x;" }) }),
      cwd,
      mode: "edit",
      allowedPaths: ["**"],
      provider: providerId
    });
    assert.equal(fs.existsSync(path.join(cwd, "migrations/001.sql")), false);
    assert.equal(res.blockedWrites.length, 1);
    assert.match(res.trace[0].tools[0].preview, /WRITE_BLOCKED/);
    assert.equal(res.projectConfig, path.join(cwd, ".external-orchestrator.json"));
  } finally {
    rmTmp(cwd);
    rmTmp(dataDir);
  }
});

test("e2e: 无项目配置时行为与 v1.5 一致", () => {
  const cwd = mkTmp();
  try {
    assert.equal(loadProjectConfig(cwd), null);
  } finally {
    rmTmp(cwd);
  }
});

test("e2e: 并发派单写域重叠时自动串行，不重叠时并行", async () => {
  const { store, dataDir, providerId } = makeStore();
  const cwd = mkTmp();
  try {
    const run = (tag, file, allowedPaths) => executeWorkerTask(store, {
      task: directive({ tag, tool: "write_file", raw: JSON.stringify({ path: file, content: tag }), delay: 150 }),
      cwd,
      mode: "edit",
      allowedPaths,
      provider: providerId
    });

    requestLog.length = 0;
    await Promise.all([run("A", "src/a/1.txt", ["src/a/**"]), run("B", "src/b/1.txt", ["src/b/**"])]);
    assert.deepEqual(requestLog.slice(0, 2).sort(), ["A:tool", "B:tool"]);

    requestLog.length = 0;
    const p1 = run("C", "src/a/2.txt", ["src/a/**"]);
    await sleep(20);
    const p2 = run("D", "src/a/3.txt", ["src/**"]);
    await Promise.all([p1, p2]);
    assert.deepEqual(requestLog, ["C:tool", "C:final", "D:tool", "D:final"]);
  } finally {
    rmTmp(cwd);
    rmTmp(dataDir);
  }
});
