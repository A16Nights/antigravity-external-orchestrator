import test from "node:test";
import assert from "node:assert/strict";
import { mkTmp, rmTmp } from "./helpers.mjs";
import { OrchestratorStore } from "../lib/store.mjs";
import { estimateModelContextWindow, computeContextMetrics } from "../lib/context-window.mjs";
import { execRunCommand } from "../lib/worker-tools.mjs";

test("context-window: estimates known model windows and computes context percentage", () => {
  assert.equal(estimateModelContextWindow("gemini-3-pro"), 1000000);
  assert.equal(estimateModelContextWindow("claude-sonnet-4"), 200000);
  assert.equal(estimateModelContextWindow("gpt-6.3-astra"), 272000);
  assert.equal(estimateModelContextWindow("buddy/glm-5.4"), 200000);
  assert.equal(estimateModelContextWindow("deepseek-chat"), 128000);
  assert.equal(estimateModelContextWindow("unknown-model"), 128000);

  const m = computeContextMetrics({ promptTokens: 32000, completionTokens: 8000, model: "buddy/glm-5.4" });
  assert.equal(m.contextTokens, 40000);
  assert.equal(m.contextWindow, 200000);
  assert.equal(m.contextPercent, 20);
});

test("store thread grouping: resumed runs share root threadId and getRunThread returns ordered turns", () => {
  const dir = mkTmp("eo-thread-");
  try {
    const store = new OrchestratorStore(dir);
    const r1 = store.createRun({ kind: "execute", task: "turn 1", cwd: dir, mode: "readonly", model: "buddy/glm-5.4" });
    store.updateRun(r1.id, { status: "completed", contextTokens: 12000, contextWindow: 200000, contextPercent: 6 });

    const r2 = store.createRun({ kind: "execute", task: "turn 2", cwd: dir, mode: "readonly", model: "buddy/glm-5.4", resumedFrom: r1.id });
    store.updateRun(r2.id, { status: "completed", contextTokens: 28000, contextWindow: 200000, contextPercent: 14 });

    const r3 = store.createRun({ kind: "execute", task: "turn 3", cwd: dir, mode: "readonly", model: "buddy/glm-5.4", resumedFrom: r2.id });
    store.updateRun(r3.id, { status: "completed", contextTokens: 42000, contextWindow: 200000, contextPercent: 21 });

    assert.equal(r1.threadId, r1.id);
    assert.equal(r2.threadId, r1.id);
    assert.equal(r3.threadId, r1.id);

    const thread = store.getRunThread(r3.id);
    assert.equal(thread.threadId, r1.id);
    assert.equal(thread.turnCount, 3);
    assert.deepEqual(thread.turns.map((t) => t.id), [r1.id, r2.id, r3.id]);
    assert.equal(thread.turns[2].contextPercent, 21);
  } finally {
    rmTmp(dir);
  }
});

test("execRunCommand: aborts running command immediately when AbortSignal fires", { timeout: 10000 }, async () => {
  const dir = mkTmp("eo-cmd-abort-");
  const controller = new AbortController();
  const cmd = process.platform === "win32" ? "Start-Sleep -Seconds 15" : "sleep 15";
  const started = Date.now();
  setTimeout(() => controller.abort(new Error("cancelled")), 250);
  try {
    const res = await execRunCommand(dir, { command: cmd, timeout_ms: 15000 }, 15000, { signal: controller.signal });
    const elapsed = Date.now() - started;
    assert.equal(res.aborted, true);
    assert.equal(res.exitCode, -1);
    assert.ok(elapsed < 4000, `command should abort quickly, took ${elapsed}ms`);
  } finally {
    rmTmp(dir);
  }
});
