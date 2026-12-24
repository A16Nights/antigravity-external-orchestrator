import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkTmp, rmTmp, sleep } from "./helpers.mjs";
import { OrchestratorStore } from "../lib/store.mjs";
import { BackgroundRunManager, readUncollectedRuns } from "../lib/background-runs.mjs";
import {
  dispatchWorkerTaskBackground,
  dispatchGenerateBackground
} from "../lib/executor.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_PATH = path.resolve(__dirname, "..", "mcp-server.mjs");

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch {}
      await handler(req, res, body);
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

function setupStoreWithMock(dir, mockUrl) {
  const store = new OrchestratorStore(dir);
  store.upsertProvider({
    id: "mock",
    name: "Mock",
    protocol: "openai",
    baseUrl: `${mockUrl}/v1`,
    apiKey: "k",
    enabled: true,
    models: ["m-test"],
    defaultModel: "m-test"
  });
  store.upsertRoutingProfile({
    key: "default",
    label: "默认",
    primary: "mock:m-test",
    fallbacks: []
  });
  return store;
}

test("background dispatch: fails fast on invalid args, paused master switch, and maxConcurrent cap without orphan runs", async () => {
  const dir = mkTmp("eo-bg-guard-");
  const mock = await startMockServer(async (req, res) => {
    await sleep(250);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }
    }));
  });

  try {
    const store = setupStoreWithMock(dir, mock.url);
    const bg = new BackgroundRunManager({ maxConcurrent: 1 });

    // 1. Missing / nonexistent cwd fails synchronously with no run created
    assert.throws(
      () => dispatchWorkerTaskBackground(store, bg, { task: "hi", cwd: path.join(dir, "nope"), ignoreMasterSwitch: true }),
      /工作目录不存在/
    );
    assert.equal(store.listRuns(10).length, 0);

    // 2. Dangerous verifyCommand rejected synchronously
    assert.throws(
      () => dispatchWorkerTaskBackground(store, bg, { task: "hi", cwd: dir, verifyCommand: "rm -rf /", ignoreMasterSwitch: true }),
      /高危|拦截|禁止/
    );
    assert.equal(store.listRuns(10).length, 0);

    // 3. Paused master switch returns paused result without starting background job
    store.setMasterEnabled(false);
    const paused = dispatchWorkerTaskBackground(store, bg, { task: "hi", cwd: dir, ignoreMasterSwitch: false });
    assert.equal(paused.status, "paused");
    assert.equal(bg.getActiveCount(), 0);
    store.setMasterEnabled(true);

    // 4. maxConcurrent=1 blocks second concurrent dispatch without creating orphan run
    const d1 = dispatchWorkerTaskBackground(store, bg, { task: "job1", cwd: dir, mode: "readonly", ignoreMasterSwitch: true });
    assert.equal(d1.background, true);
    assert.equal(d1.status, "running");
    assert.throws(
      () => dispatchWorkerTaskBackground(store, bg, { task: "job2", cwd: dir, mode: "readonly", ignoreMasterSwitch: true }),
      /后台并发任务已达上限/
    );
    assert.equal(store.listRuns(10).length, 1);

    const w = await bg.wait(store, { runIds: [d1.runId], mode: "all", timeoutSec: 5 });
    assert.equal(w.done, true);
    assert.equal(w.completedCount, 1);
    assert.equal(w.results[0].status, "completed");
  } finally {
    await mock.close();
    rmTmp(dir);
  }
});

test("background dispatch: 3 disjoint tasks run in true parallel and worker_wait(any/all/timeout) works cleanly", async () => {
  const dir = mkTmp("eo-bg-parallel-");
  let inFlight = 0;
  let maxInFlight = 0;
  const mock = await startMockServer(async (req, res, body) => {
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    try {
      const userMsg = body.messages?.find((m) => m.role === "user")?.content || "";
      const delayMs = userMsg.includes("SLOW") ? 450 : 160;
      await sleep(delayMs);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: `done:${delayMs}` } }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
      }));
    } finally {
      inFlight--;
    }
  });

  try {
    const store = setupStoreWithMock(dir, mock.url);
    const bg = new BackgroundRunManager({ maxConcurrent: 5 });

    const a = dispatchWorkerTaskBackground(store, bg, { task: "FAST-A", cwd: dir, mode: "readonly", ignoreMasterSwitch: true });
    const b = dispatchWorkerTaskBackground(store, bg, { task: "FAST-B", cwd: dir, mode: "readonly", ignoreMasterSwitch: true });
    const c = dispatchWorkerTaskBackground(store, bg, { task: "SLOW-C", cwd: dir, mode: "readonly", ignoreMasterSwitch: true });

    // Non-blocking immediate dispatch: all 3 runs are still active when dispatch returns
    assert.equal(a.background, true);
    assert.equal(b.background, true);
    assert.equal(c.background, true);
    assert.equal(bg.getActiveCount(), 3);

    // Non-blocking snapshot (timeoutSec: 0) returns timedOut:true without throwing
    const snap0 = await bg.wait(store, { runIds: [a.runId, b.runId, c.runId], mode: "all", timeoutSec: 0 });
    assert.equal(snap0.done, false);
    assert.equal(snap0.timedOut, true);
    assert.equal(snap0.runningCount, 3);

    // mode: "any" returns as soon as fast job(s) finish while SLOW-C is still running
    const anyRes = await bg.wait(store, { runIds: [a.runId, b.runId, c.runId], mode: "any", timeoutSec: 5 });
    assert.equal(anyRes.timedOut, false);
    assert.ok(anyRes.completedCount >= 1);
    assert.ok(anyRes.running.some((r) => r.runId === c.runId), "SLOW-C should still be running when mode=any wakes up");

    // mode: "all" waits for remaining SLOW-C
    const allRes = await bg.wait(store, { runIds: [a.runId, b.runId, c.runId], mode: "all", timeoutSec: 5 });
    assert.equal(allRes.done, true);
    assert.equal(allRes.timedOut, false);
    assert.equal(allRes.completedCount, 3);
    assert.equal(allRes.runningCount, 0);
    // Deterministic concurrency proof: multiple tasks were in flight simultaneously
    assert.ok(maxInFlight >= 2, `expected concurrent in-flight requests >= 2, got ${maxInFlight}`);
  } finally {
    await mock.close();
    rmTmp(dir);
  }
});

test("background dispatch: overlapping write scopes serialize safely via globalWriteLocks and generateOnce background works", async () => {
  const dir = mkTmp("eo-bg-lock-");
  fs.writeFileSync(path.join(dir, "shared.txt"), "init\n", "utf8");

  let stepCounter = 0;
  const mock = await startMockServer(async (req, res, body) => {
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    const hasToolResult = (body.messages || []).some((m) => m.role === "tool");
    if (!hasTools) {
      await sleep(60);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "gen-bg-ok" } }],
        usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 }
      }));
      return;
    }
    if (!hasToolResult) {
      const userMsg = body.messages.find((m) => m.role === "user")?.content || "";
      const tag = userMsg.includes("JOB1") ? "from-job1" : "from-job2";
      await sleep(80);
      stepCounter++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        choices: [{
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: "",
            tool_calls: [{
              id: `tc_${stepCounter}`,
              type: "function",
              function: { name: "write_file", arguments: JSON.stringify({ path: "shared.txt", content: `${tag}\n` }) }
            }]
          }
        }],
        usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 }
      }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "edit-done" } }],
      usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }
    }));
  });

  try {
    const store = setupStoreWithMock(dir, mock.url);
    const bg = new BackgroundRunManager({ maxConcurrent: 5 });

    const j1 = dispatchWorkerTaskBackground(store, bg, {
      task: "JOB1",
      cwd: dir,
      mode: "edit",
      allowedPaths: ["shared.txt"],
      ignoreMasterSwitch: true
    });
    const j2 = dispatchWorkerTaskBackground(store, bg, {
      task: "JOB2",
      cwd: dir,
      mode: "edit",
      allowedPaths: ["shared.txt"],
      ignoreMasterSwitch: true
    });
    const g1 = dispatchGenerateBackground(store, bg, {
      prompt: "say hi",
      ignoreMasterSwitch: true
    });

    const res = await bg.wait(store, { runIds: [j1.runId, j2.runId, g1.runId], mode: "all", timeoutSec: 10 });
    assert.equal(res.done, true);
    assert.equal(res.completedCount, 3);
    assert.equal(res.failedCount, 0);
    const genResult = res.results.find((r) => r.runId === g1.runId);
    assert.equal(genResult.kind, "generate");
    assert.equal(genResult.text, "gen-bg-ok");
    const finalContent = fs.readFileSync(path.join(dir, "shared.txt"), "utf8");
    assert.ok(finalContent === "from-job1\n" || finalContent === "from-job2\n");
  } finally {
    await mock.close();
    rmTmp(dir);
  }
});

test("MCP server e2e: worker_execute(background:true) + worker_wait works over stdio JSON-RPC", async () => {
  const dir = mkTmp("eo-bg-mcp-");
  const mock = await startMockServer(async (req, res) => {
    await sleep(80);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "mcp-bg-finished" } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    }));
  });

  const store = setupStoreWithMock(dir, mock.url);
  assert.ok(store.configPath);

  const child = spawn(process.execPath, [MCP_SERVER_PATH], {
    env: { ...process.env, EXTERNAL_ORCHESTRATOR_DATA_DIR: dir },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });

  const pending = new Map();
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const resolve = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg);
        }
      } catch {}
    }
  });

  const rpc = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 10000);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });

  try {
    const toolsRes = await rpc(1, "tools/list", {});
    const toolsList = toolsRes.result?.tools || [];
    const toolNames = toolsList.map((t) => t.name);
    assert.ok(toolNames.includes("worker_cancel"));
    assert.ok(toolNames.includes("worker_wait"), "tools/list should expose worker_wait");
    const execSchema = toolsList.find((t) => t.name === "worker_execute")?.inputSchema?.properties || {};
    const genSchema = toolsList.find((t) => t.name === "worker_generate")?.inputSchema?.properties || {};
    assert.equal("background" in execSchema, false, "worker_execute should no longer expose legacy sync background switch");
    assert.equal("background" in genSchema, false, "worker_generate should no longer expose legacy sync background switch");

    // 不传 background 时默认且始终走后台异步
    const d1 = await rpc(2, "tools/call", {
      name: "worker_execute",
      arguments: { task: "task 1", cwd: dir, mode: "readonly" }
    });
    assert.equal(d1.result?.isError, false);
    const p1 = d1.result.structuredContent;
    assert.equal(p1.background, true);
    assert.equal(p1.status, "running");
    assert.ok(p1.runId);

    // 即使旧调用方显式传 background: false，也强制走后台异步不阻塞
    const d2 = await rpc(3, "tools/call", {
      name: "worker_execute",
      arguments: { task: "task 2", cwd: dir, mode: "readonly", background: false }
    });
    const p2 = d2.result.structuredContent;
    assert.equal(p2.background, true);
    assert.equal(p2.status, "running");

    // worker_generate 同样默认且始终走后台异步
    const d3 = await rpc(4, "tools/call", {
      name: "worker_generate",
      arguments: { prompt: "hello async generate", background: false }
    });
    assert.equal(d3.result?.isError, false);
    const p3 = d3.result.structuredContent;
    assert.equal(p3.background, true);
    assert.equal(p3.status, "running");
    assert.ok(p3.runId);

    const waited = await rpc(5, "tools/call", {
      name: "worker_wait",
      arguments: { runIds: [p1.runId, p2.runId, p3.runId], mode: "all", timeoutSec: 10 }
    });
    assert.equal(waited.result?.isError, false);
    const wData = waited.result.structuredContent;
    assert.equal(wData.done, true);
    assert.equal(wData.completedCount, 3);
    assert.equal(wData.results[0].summary, "mcp-bg-finished");
    assert.equal(wData.results[1].summary, "mcp-bg-finished");
    assert.equal(wData.results[2].text, "mcp-bg-finished");
  } finally {
    try { child.kill(); } catch {}
    await mock.close();
    rmTmp(dir);
  }
});

for (const kind of ["execute", "generate"]) {
  test(`worker_cancel interrupts in-flight ${kind} HTTP without breaker failure`, { timeout: 10000 }, async () => {
    const dir = mkTmp("eo-bg-abort-");
    let onRequest, onClose;
    const started = new Promise(resolve => { onRequest = resolve; });
    const closed = new Promise(resolve => { onClose = resolve; });
    const mock = await startMockServer((req, res) => {
      const timer = setTimeout(() => res.end("too late"), 5000);
      res.once("close", () => {
        clearTimeout(timer);
        onClose(res.writableEnded);
      });
      onRequest();
    });
    try {
      const store = setupStoreWithMock(dir, mock.url);
      let failures = 0;
      store.recordFailure = () => { failures++; };
      const bg = new BackgroundRunManager({ maxConcurrent: 1 });
      const { runId } = kind === "generate"
        ? dispatchGenerateBackground(store, bg, { prompt: "slow" })
        : dispatchWorkerTaskBackground(store, bg, { task: "slow", cwd: dir, mode: "edit", allowedPaths: ["a.txt"] });
      await started;
      const start = Date.now();
      const cancelled = await bg.cancel(store, { runIds: [runId] });
      assert.ok(["aborted", "cancelling"].includes(cancelled.items[0].state));
      const result = await bg.wait(store, { runId, timeoutSec: 1 });
      assert.equal(result.results[0]?.status, "aborted");
      assert.equal(await closed, false);
      assert.ok(Date.now() - start < 1000);
      assert.equal(store.getRun(runId).status, "aborted");
      assert.notEqual(store.getProgressRunDetail(runId)?.status, "running");
      assert.equal(store.isRunAborted(runId), false);
      assert.equal(bg.getActiveCount(), 0);
      assert.equal(failures, 0);
    } finally {
      await mock.close();
      rmTmp(dir);
    }
  });
}

test("pending results survive restart, wait reports others and cancel clears finished reminders", async () => {
  const dir = mkTmp("eo-bg-pending-");
  try {
    const pendingFile = path.join(dir, "bg-uncollected.json");
    const bg = new BackgroundRunManager({ pendingFile });
    await bg.register({ runId: "first", runner: () => ({ status: "completed" }) }).donePromise;
    await bg.register({ runId: "second", runner: () => { throw new Error("failed"); } }).donePromise;
    assert.equal(readUncollectedRuns(pendingFile).length, 2);
    const waited = await bg.wait(null, { runId: "first" });
    const other = readUncollectedRuns(pendingFile);
    assert.deepEqual(other.map(r => r.runId), ["second"]);
    assert.deepEqual(waited.uncollectedCompletedRuns, other);
    const restarted = new BackgroundRunManager({ pendingFile });
    assert.deepEqual(restarted.listUncollected(), other);
    const disk = { getRun: id => id === "second" ? { status: "failed" } : null };
    const cancelled = await restarted.cancel(disk, { runIds: ["second", "unknown"] });
    assert.equal(cancelled.alreadyFinishedCount, 1);
    assert.equal(cancelled.missingCount, 1);
    assert.deepEqual(readUncollectedRuns(pendingFile), []);
    assert.deepEqual(bg.listUncollected(), []);
  } finally {
    rmTmp(dir);
  }
});

test("PreInvocation reminds native models only while completed runs are uncollected", async () => {
  const dir = mkTmp("eo-bg-hook-");
  try {
    const bg = new BackgroundRunManager({ pendingFile: path.join(dir, "bg-uncollected.json") });
    const runId = "hook-pending-job";
    await bg.register({ runId, runner: () => ({ status: "completed" }) }).donePromise;
    const invoke = () => {
      const child = spawnSync(process.execPath, [path.resolve(__dirname, "../hooks/pre-invocation.mjs")], {
        env: { ...process.env, EXTERNAL_ORCHESTRATOR_DATA_DIR: dir },
        input: JSON.stringify({ modelName: "auto" }), encoding: "utf8", timeout: 5000
      });
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.stdout);
    };
    const { injectSteps } = invoke();
    assert.equal(injectSteps.length, 1);
    assert.ok(injectSteps[0].systemMessage.systemMessage.includes(runId));
    assert.equal((await bg.cancel(null, { runId })).alreadyFinishedCount, 1);
    assert.deepEqual(invoke(), {});
  } finally {
    rmTmp(dir);
  }
});
