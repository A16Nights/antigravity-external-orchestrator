#!/usr/bin/env node
/**
 * 苍蓝协奏台 · 原生零延迟后台守望脚本（watch-runs.mjs）
 *
 * 用法：
 *   node scripts/watch-runs.mjs --run-ids run_a,run_b [--mode all|any] [--timeout 600] [--data-dir <dir>] [--no-clear-pending]
 *
 * 原理：
 *   通过 fs.watch + 轻量轮询监听 runs/<id>.json 与 active-runs.json，
 *   一旦目标后台派单落盘终态便毫秒级退出并输出精简 JSON 摘要。
 *   配合宿主原生 run_command(WaitMsBeforeAsync: 500) 自动转后台后，
 *   退出瞬间宿主即推送完成通知唤醒主脑，实现真正的零延迟自动回收。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJsonSafe, writeJsonAtomic, withFileLock } from "../lib/fs-atomic.mjs";

const TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "error",
  "aborted",
  "cancelled",
  "max_steps_reached",
  "loop_stopped",
  "budget_stopped"
]);

const FAILED_STATUSES = new Set(["failed", "error", "aborted", "cancelled"]);
const POLL_INTERVAL_MS = 300;
const DEFAULT_TIMEOUT_SEC = 600;
const MAX_TIMEOUT_SEC = 3600;

function isTerminal(status) {
  return TERMINAL_STATUSES.has(String(status || "").trim().toLowerCase());
}

function resolveDataDir(overrideDir) {
  if (overrideDir) return path.resolve(overrideDir);
  if (process.env.EXTERNAL_ORCHESTRATOR_DATA_DIR) {
    return path.resolve(process.env.EXTERNAL_ORCHESTRATOR_DATA_DIR);
  }
  return path.join(process.env.USERPROFILE || os.homedir(), ".gemini", "external-orchestrator");
}

function parseArgs(argv) {
  const runIds = [];
  let mode = "all";
  let timeoutSec = DEFAULT_TIMEOUT_SEC;
  let dataDir = "";
  let clearPending = true;
  let includeTrace = false;

  const pushIds = (raw) => {
    for (const part of String(raw || "").split(",")) {
      const id = part.trim();
      if (id && !runIds.includes(id)) runIds.push(id);
    }
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--run-ids" || arg === "--run-id" || arg === "-r") {
      pushIds(argv[++i]);
    } else if (arg.startsWith("--run-ids=")) {
      pushIds(arg.slice("--run-ids=".length));
    } else if (arg.startsWith("--run-id=")) {
      pushIds(arg.slice("--run-id=".length));
    } else if (arg === "--mode" || arg === "-m") {
      mode = String(argv[++i] || "all").trim().toLowerCase() === "any" ? "any" : "all";
    } else if (arg.startsWith("--mode=")) {
      mode = arg.slice("--mode=".length).trim().toLowerCase() === "any" ? "any" : "all";
    } else if (arg === "--timeout" || arg === "-t") {
      const n = Number(argv[++i]);
      if (Number.isFinite(n)) timeoutSec = Math.max(0, Math.min(MAX_TIMEOUT_SEC, n));
    } else if (arg.startsWith("--timeout=")) {
      const n = Number(arg.slice("--timeout=".length));
      if (Number.isFinite(n)) timeoutSec = Math.max(0, Math.min(MAX_TIMEOUT_SEC, n));
    } else if (arg === "--data-dir") {
      dataDir = String(argv[++i] || "").trim();
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length).trim();
    } else if (arg === "--no-clear-pending") {
      clearPending = false;
    } else if (arg === "--clear-pending") {
      clearPending = true;
    } else if (arg === "--include-trace") {
      includeTrace = true;
    } else if (!arg.startsWith("-")) {
      pushIds(arg);
    }
  }

  return { runIds, mode, timeoutSec, dataDir: resolveDataDir(dataDir), clearPending, includeTrace };
}

function readActiveMap(dataDir) {
  const arr = readJsonSafe(path.join(dataDir, "active-runs.json"), []);
  const map = new Map();
  if (Array.isArray(arr)) {
    for (const item of arr) {
      const id = String(item?.runId || item?.id || "").trim();
      if (id) map.set(id, item);
    }
  }
  return map;
}

function readDiskRun(dataDir, runId) {
  const safeId = path.basename(String(runId || "").trim());
  if (!safeId) return null;
  const filePath = path.join(dataDir, "runs", `${safeId}.json`);
  if (!fs.existsSync(filePath)) return null;
  return readJsonSafe(filePath, null);
}

function projectCompleted(runId, src, { includeTrace = false } = {}) {
  const status = String(src?.status || (src?.error ? "failed" : "completed"));
  const kind = src?.kind || (src?.text !== undefined ? "generate" : "execute");
  if (kind === "generate") {
    return {
      runId,
      kind: "generate",
      status,
      providerId: src?.providerId || "",
      providerName: src?.providerName || "",
      model: src?.model || "",
      ...(src?.reasoningEffort ? { reasoningEffort: src.reasoningEffort } : {}),
      ...(src?.usage ? { usage: src.usage } : {}),
      ...(src?.durationMs !== undefined ? { durationMs: src.durationMs } : {}),
      ...(src?.text !== undefined ? { text: src.text } : (src?.summary !== undefined ? { text: src.summary } : {})),
      ...(src?.error ? { error: src.error } : {})
    };
  }
  return {
    runId,
    kind: "execute",
    status,
    providerId: src?.providerId || "",
    providerName: src?.providerName || "",
    model: src?.model || "",
    ...(src?.reasoningEffort ? { reasoningEffort: src.reasoningEffort } : {}),
    steps: Number(src?.steps || 0),
    ...(src?.usage ? { usage: src.usage } : {}),
    ...(src?.durationMs !== undefined ? { durationMs: src.durationMs } : {}),
    createdFiles: Array.isArray(src?.createdFiles) ? src.createdFiles : [],
    modifiedFiles: Array.isArray(src?.modifiedFiles) ? src.modifiedFiles : [],
    blockedWrites: Array.isArray(src?.blockedWrites) ? src.blockedWrites : [],
    snapshotAvailable: Boolean(src?.snapshotAvailable),
    ...(src?.verifyResult ? { verifyResult: src.verifyResult } : {}),
    ...(src?.stopReason ? { stopReason: src.stopReason } : {}),
    ...(src?.summary !== undefined ? { summary: src.summary } : {}),
    ...(src?.error ? { error: src.error } : {}),
    ...(includeTrace && Array.isArray(src?.trace) ? { trace: src.trace } : {})
  };
}

function projectRunning(runId, diskRun, active) {
  const startedAt = Number(active?.startedAt || diskRun?.startedAt || Date.now());
  return {
    runId,
    kind: active?.kind || diskRun?.kind || "execute",
    status: "running",
    profile: active?.profile || diskRun?.profile || "",
    profileLabel: active?.profileLabel || diskRun?.profileLabel || "",
    mode: active?.mode || diskRun?.mode || "",
    step: Number(active?.step || diskRun?.steps || 0),
    maxSteps: Number(active?.maxSteps || 0),
    currentAction: String(active?.currentAction || "后台执行中"),
    elapsedMs: Math.max(0, Date.now() - startedAt)
  };
}

function clearCollectedPending(dataDir, collectedIds) {
  if (!collectedIds.length) return;
  const pendingFile = path.join(dataDir, "bg-uncollected.json");
  if (!fs.existsSync(pendingFile)) return;
  try {
    withFileLock(`${pendingFile}.lock`, () => {
      const current = readJsonSafe(pendingFile, null);
      if (!current || !Array.isArray(current.runs)) return;
      const drop = new Set(collectedIds);
      const next = current.runs.filter((r) => r?.runId && !drop.has(r.runId));
      if (next.length !== current.runs.length) {
        writeJsonAtomic(pendingFile, { updatedAt: Date.now(), runs: next });
      }
    });
  } catch {
    // 清理提醒失败不影响守望输出
  }
}

function takeSnapshot(dataDir, runIds, { includeTrace = false } = {}) {
  const activeMap = readActiveMap(dataDir);
  const results = [];
  const running = [];
  const missing = [];

  for (const id of runIds) {
    const diskRun = readDiskRun(dataDir, id);
    const active = activeMap.get(id) || null;
    if (!diskRun && !active) {
      missing.push(id);
      continue;
    }
    const diskStatus = String(diskRun?.status || "");
    const activeStatus = String(active?.status || "");
    if (isTerminal(diskStatus)) {
      results.push(projectCompleted(id, diskRun, { includeTrace }));
    } else if (isTerminal(activeStatus)) {
      results.push(projectCompleted(id, { ...(diskRun || {}), ...active }, { includeTrace }));
    } else {
      running.push(projectRunning(id, diskRun, active));
    }
  }

  return { results, running, missing };
}

function isSatisfied(snap, mode) {
  if (snap.running.length === 0) return true;
  if (mode === "any" && snap.results.length > 0) return true;
  return false;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.runIds.length === 0) {
    process.stderr.write("Usage: node scripts/watch-runs.mjs --run-ids <id1,id2> [--mode all|any] [--timeout 600]\n");
    process.exit(2);
  }

  const started = Date.now();
  const deadline = started + Math.round(opts.timeoutSec * 1000);

  let snap = takeSnapshot(opts.dataDir, opts.runIds, { includeTrace: opts.includeTrace });

  if (!isSatisfied(snap, opts.mode) && opts.timeoutSec > 0) {
    await new Promise((resolve) => {
      let settled = false;
      let watcher = null;
      let pollTimer = null;
      let deadlineTimer = null;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (watcher) {
          try { watcher.close(); } catch {}
          watcher = null;
        }
        if (pollTimer) clearInterval(pollTimer);
        if (deadlineTimer) clearTimeout(deadlineTimer);
        resolve();
      };

      const check = () => {
        snap = takeSnapshot(opts.dataDir, opts.runIds, { includeTrace: opts.includeTrace });
        if (isSatisfied(snap, opts.mode) || Date.now() >= deadline) {
          finish();
        }
      };

      const runsDir = path.join(opts.dataDir, "runs");
      try {
        if (fs.existsSync(runsDir)) {
          watcher = fs.watch(runsDir, () => check());
          watcher.on("error", () => {});
        }
      } catch {}

      pollTimer = setInterval(check, POLL_INTERVAL_MS);
      deadlineTimer = setTimeout(check, Math.max(10, deadline - Date.now()));
    });
  }

  if (opts.clearPending && snap.results.length > 0) {
    clearCollectedPending(opts.dataDir, snap.results.map((r) => r.runId));
  }

  const failedCount = snap.results.filter((r) => FAILED_STATUSES.has(String(r.status || "").toLowerCase())).length;
  const output = {
    done: snap.running.length === 0,
    timedOut: !isSatisfied(snap, opts.mode),
    mode: opts.mode,
    waitedMs: Math.max(0, Date.now() - started),
    completedCount: snap.results.length,
    runningCount: snap.running.length,
    failedCount,
    results: snap.results,
    running: snap.running,
    ...(snap.missing.length > 0 ? { missing: snap.missing } : {})
  };

  process.stdout.write(JSON.stringify(output, null, 2) + "\n");
}

main().catch((err) => {
  process.stderr.write(`watch-runs error: ${err?.message || String(err)}\n`);
  process.exit(1);
});
