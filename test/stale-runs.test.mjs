import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { OrchestratorStore, STALE_RUNNING_IDLE_MS } from "../lib/store.mjs";

function makeTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eo-stale-test-"));
  const store = new OrchestratorStore(dir);
  store.ensureInitialized();
  return { dir, store };
}

test("upsertActiveRun: running 任务默认记录 ownerPid", () => {
  const { dir, store } = makeTempStore();
  try {
    const rec = store.upsertActiveRun({
      runId: "run_pid_test_1",
      status: "running",
      taskPreview: "check pid"
    });
    assert.equal(rec.ownerPid, process.pid);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reapStaleRunningRuns: 进程已退出时立即回收 active-runs 与 runs 三处状态", () => {
  const { dir, store } = makeTempStore();
  try {
    const run = store.createRun({
      task: "dead process task",
      cwd: dir,
      mode: "readonly",
      profile: "coder",
      ownerPid: 999991
    });
    store.upsertActiveRun({
      runId: run.id,
      status: "running",
      ownerPid: 999991,
      taskPreview: "dead process task",
      startedAt: Date.now() - 5000,
      updatedAt: Date.now() - 2000
    });

    const res = store.reapStaleRunningRuns({
      now: Date.now(),
      idleMs: STALE_RUNNING_IDLE_MS,
      pidAliveCheck: () => false
    });
    assert.equal(res.count, 1);
    assert.deepEqual(res.reapedIds, [run.id]);

    const active = store._readActiveRunsRaw().find((r) => r.runId === run.id);
    assert.equal(active.status, "error");
    assert.match(active.error, /999991/);

    const full = store.getRun(run.id);
    assert.equal(full.status, "error");
    assert.match(full.error, /999991/);

    const idx = store.listRuns(20).find((r) => r.id === run.id);
    assert.equal(idx.status, "error");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reapStaleRunningRuns: 存活进程且心跳正常不被误回收，超时无心跳则自动回收", () => {
  const { dir, store } = makeTempStore();
  try {
    const now = Date.now();
    const aliveRun = store.createRun({
      task: "healthy running task",
      cwd: dir,
      mode: "readonly",
      ownerPid: process.pid
    });
    store.upsertActiveRun({
      runId: aliveRun.id,
      status: "running",
      ownerPid: process.pid,
      startedAt: now - 30000,
      updatedAt: now - 5000
    });

    // 无 ownerPid 的旧版记录，且 15 分钟无更新
    const legacyId = "run_legacy_stale_1";
    store.upsertActiveRun({
      runId: legacyId,
      status: "running",
      ownerPid: null,
      startedAt: now - 20 * 60 * 1000,
      updatedAt: now - 15 * 60 * 1000
    });
    // 强制清除自动填充的 ownerPid 以模拟旧版文件
    const raw = JSON.parse(fs.readFileSync(store.activeRunsPath, "utf8"));
    for (const item of raw) {
      if (item.runId === legacyId) item.ownerPid = null;
    }
    fs.writeFileSync(store.activeRunsPath, JSON.stringify(raw, null, 2), "utf8");

    const res = store.reapStaleRunningRuns({
      now,
      idleMs: 10 * 60 * 1000,
      pidAliveCheck: (pid) => pid === process.pid
    });
    assert.deepEqual(res.reapedIds, [legacyId]);

    const progress = store.listProgressRuns(20);
    const stillRunning = progress.filter((r) => r.status === "running");
    assert.equal(stillRunning.length, 1);
    assert.equal(stillRunning[0].runId, aliveRun.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("abortRun: 手动强制回收同步更新三处记录", () => {
  const { dir, store } = makeTempStore();
  try {
    const run = store.createRun({
      task: "manual abort task",
      cwd: dir,
      mode: "edit",
      ownerPid: process.pid
    });
    store.upsertActiveRun({
      runId: run.id,
      status: "running",
      ownerPid: process.pid,
      taskPreview: "manual abort task"
    });

    const out = store.abortRun(run.id, { reason: "测试手动回收" });
    assert.equal(out.ok, true);
    assert.equal(out.updated, true);

    assert.equal(store._readActiveRunsRaw().find((r) => r.runId === run.id).status, "error");
    assert.equal(store.getRun(run.id).status, "error");
    assert.equal(store.getRun(run.id).error, "测试手动回收");
    assert.equal(store.listRuns(10).find((r) => r.id === run.id).status, "error");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
