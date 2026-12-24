import { readJsonSafe, writeJsonAtomic, withFileLock } from "./fs-atomic.mjs";

const MAX_PENDING = 32;
const MAX_PENDING_AGE = 30 * 60 * 1000;

function recentRuns(runs, maxAgeMs = MAX_PENDING_AGE) {
  const cutoff = Date.now() - maxAgeMs;
  return runs.filter(r => r?.runId && Number.isFinite(r.finishedAt) && r.finishedAt >= cutoff)
    .sort((a, b) => b.finishedAt - a.finishedAt).slice(0, MAX_PENDING);
}

export function readUncollectedRuns(pendingFile, { maxAgeMs = MAX_PENDING_AGE } = {}) {
  if (!pendingFile) return [];
  const runs = readJsonSafe(pendingFile)?.runs;
  return Array.isArray(runs) ? recentRuns(runs, maxAgeMs) : [];
}

function pendingRecord({ runId, kind, status, meta, finishedAt }) {
  return { runId, kind, status, profile: meta.profile || "", finishedAt };
}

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

export const DEFAULT_MAX_CONCURRENT_BACKGROUND = 8;
export const DEFAULT_WAIT_TIMEOUT_SEC = 30;
export const MAX_WAIT_TIMEOUT_SEC = 120;
const MAX_RETAINED_COMPLETED = 64;
const DISK_POLL_INTERVAL_MS = 400;

function isTerminalStatus(status) {
  return TERMINAL_STATUSES.has(String(status || "").trim().toLowerCase());
}

function clampTimeoutMs(timeoutSec) {
  if (timeoutSec === undefined || timeoutSec === null || timeoutSec === "") {
    return DEFAULT_WAIT_TIMEOUT_SEC * 1000;
  }
  const n = Number(timeoutSec);
  if (!Number.isFinite(n)) return DEFAULT_WAIT_TIMEOUT_SEC * 1000;
  const clampedSec = Math.max(0, Math.min(MAX_WAIT_TIMEOUT_SEC, n));
  return Math.round(clampedSec * 1000);
}

function normalizeRunIds(input) {
  const arr = Array.isArray(input) ? input : (typeof input === "string" ? [input] : []);
  const out = [];
  const seen = new Set();
  for (const raw of arr) {
    const id = String(raw || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function projectCompletedResult(runId, kind, payload, { includeTrace = false } = {}) {
  const src = payload && typeof payload === "object" ? payload : {};
  const status = String(src.status || (src.error ? "failed" : "completed"));
  const resolvedKind = kind || src.kind || (src.text !== undefined ? "generate" : "execute");

  if (resolvedKind === "generate") {
    return {
      runId,
      kind: "generate",
      status,
      providerId: src.providerId || "",
      providerName: src.providerName || "",
      model: src.model || "",
      ...(src.reasoningEffort ? { reasoningEffort: src.reasoningEffort } : {}),
      fallbackUsed: Boolean(src.fallbackUsed),
      ...(src.usage ? { usage: src.usage } : {}),
      ...(src.latencyMs !== undefined ? { latencyMs: src.latencyMs } : {}),
      ...(src.durationMs !== undefined ? { durationMs: src.durationMs } : {}),
      ...(src.text !== undefined ? { text: src.text } : (src.summary !== undefined ? { text: src.summary } : {})),
      ...(src.reasoningContent ? { reasoningContent: src.reasoningContent } : {}),
      ...(src.error ? { error: src.error } : {})
    };
  }

  return {
    runId,
    kind: "execute",
    status,
    providerId: src.providerId || "",
    providerName: src.providerName || "",
    model: src.model || "",
    ...(src.reasoningEffort ? { reasoningEffort: src.reasoningEffort } : {}),
    fallbackUsed: Boolean(src.fallbackUsed),
    steps: Number(src.steps || 0),
    ...(src.usage ? { usage: src.usage } : {}),
    ...(src.durationMs !== undefined ? { durationMs: src.durationMs } : {}),
    createdFiles: Array.isArray(src.createdFiles) ? src.createdFiles : [],
    modifiedFiles: Array.isArray(src.modifiedFiles) ? src.modifiedFiles : [],
    blockedWrites: Array.isArray(src.blockedWrites) ? src.blockedWrites : [],
    snapshotAvailable: Boolean(src.snapshotAvailable),
    ...(src.resumableTtlSec ? { resumableTtlSec: src.resumableTtlSec } : {}),
    ...(src.resumedFrom ? { resumedFrom: src.resumedFrom } : {}),
    ...(src.verifyResult ? { verifyResult: src.verifyResult } : {}),
    ...(src.overDelegatedHint ? { overDelegatedHint: src.overDelegatedHint } : {}),
    ...(Array.isArray(src.driftedFiles) && src.driftedFiles.length > 0 ? { driftedFiles: src.driftedFiles } : {}),
    ...(src.stopReason ? { stopReason: src.stopReason } : {}),
    ...(src.summary !== undefined ? { summary: src.summary } : {}),
    ...(src.error ? { error: src.error } : {}),
    ...(includeTrace && Array.isArray(src.trace) ? { trace: src.trace } : {})
  };
}

function projectRunningProgress(runId, store, job) {
  const progress = store?.getProgressRunDetail?.(runId) || null;
  const diskRun = progress ? null : store?.getRun?.(runId);
  const startedAt = Number(progress?.startedAt || job?.startedAt || diskRun?.startedAt || Date.now());
  return {
    runId,
    kind: job?.kind || progress?.kind || diskRun?.kind || "execute",
    status: "running",
    profile: progress?.profile || job?.meta?.profile || diskRun?.profile || "",
    profileLabel: progress?.profileLabel || job?.meta?.profileLabel || diskRun?.profileLabel || "",
    mode: progress?.mode || job?.meta?.mode || diskRun?.mode || "",
    step: Number(progress?.step || diskRun?.steps || 0),
    maxSteps: Number(progress?.maxSteps || job?.meta?.maxSteps || 0),
    currentAction: String(progress?.currentAction || "后台执行中"),
    elapsedMs: Math.max(0, Date.now() - startedAt)
  };
}

function sleepAbortable(ms) {
  let timer = null;
  const promise = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
    if (typeof timer.unref === "function") timer.unref();
  });
  return {
    promise,
    cancel: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }
  };
}

export class BackgroundRunManager {
  constructor({ maxConcurrent = DEFAULT_MAX_CONCURRENT_BACKGROUND, pendingFile } = {}) {
    this.maxConcurrent = Math.max(1, Math.min(20, Math.round(Number(maxConcurrent) || DEFAULT_MAX_CONCURRENT_BACKGROUND)));
    this.pendingFile = pendingFile;
    this.jobs = new Map();
  }

  getActiveCount() {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.status === "running") count++;
    }
    return count;
  }

  listActive() {
    const out = [];
    for (const job of this.jobs.values()) {
      if (job.status !== "running") continue;
      out.push({
        runId: job.runId,
        kind: job.kind,
        status: job.status,
        profile: job.meta?.profile || "",
        mode: job.meta?.mode || "",
        cwd: job.meta?.cwd || "",
        startedAt: job.startedAt,
        elapsedMs: Math.max(0, Date.now() - job.startedAt)
      });
    }
    return out;
  }

  _pruneCompleted() {
    const finished = [];
    for (const job of this.jobs.values()) {
      if (job.status !== "running") finished.push(job);
    }
    if (finished.length <= MAX_RETAINED_COMPLETED) return;
    finished.sort((a, b) => (a.finishedAt || 0) - (b.finishedAt || 0));
    const toDrop = finished.length - MAX_RETAINED_COMPLETED;
    for (let i = 0; i < toDrop; i++) {
      this.jobs.delete(finished[i].runId);
    }
  }

  /**
   * 注册并启动一个后台异步任务：
   * - 调用方应先完成同步前置校验与 run 创建，再将 runId 与异步执行函数交给 register()；
   * - register() 永不抛未捕获异常，并立即返回给 MCP 调用方。
   */
  register({ runId, kind = "execute", meta = {}, runner }) {
    const id = String(runId || "").trim();
    if (!id) throw new Error("BackgroundRunManager.register 缺少 runId");
    if (typeof runner !== "function") throw new Error("BackgroundRunManager.register 缺少 runner 函数");

    const activeCount = this.getActiveCount();
    if (activeCount >= this.maxConcurrent) {
      throw new Error(
        `后台并发任务已达上限 (${this.maxConcurrent})，请先调用 worker_wait 回收已完成任务后再继续派发。`
      );
    }

    const startedAt = Number(meta.startedAt) || Date.now();
    const job = {
      runId: id,
      kind,
      meta,
      status: "running",
      startedAt,
      finishedAt: null,
      result: null,
      error: "",
      controller: new AbortController(),
      collected: false,
      cancelled: false,
      donePromise: null
    };

    const donePromise = Promise.resolve()
      .then(() => runner({ signal: job.controller.signal }))
      .then((res) => {
        job.result = res;
        job.status = String(res?.status || "completed");
        if (job.status === "running") job.status = "completed";
      })
      .catch((err) => {
        job.error = err?.message || String(err);
        job.status = job.cancelled ? "aborted" : "failed";
      })
      .then(() => {
        job.finishedAt = Date.now();
        if (!job.collected && !job.cancelled) this._updatePending([id], pendingRecord(job));
        this._pruneCompleted();
        return job;
      });

    job.donePromise = donePromise;
    this.jobs.set(id, job);
    return job;
  }

  _updatePending(ids, add) {
    if (!this.pendingFile || !ids.length) return;
    try {
      withFileLock(`${this.pendingFile}.lock`, () => {
        const runs = readUncollectedRuns(this.pendingFile).filter(r => !ids.includes(r.runId));
        if (add) runs.unshift(add);
        writeJsonAtomic(this.pendingFile, { updatedAt: Date.now(), runs: runs.slice(0, MAX_PENDING) });
      });
    } catch { /* 提醒文件不可写时不影响任务结果 */ }
  }

  listUncollected({ excludeRunIds = [] } = {}) {
    const runs = this.pendingFile ? readUncollectedRuns(this.pendingFile)
      : recentRuns([...this.jobs.values()].reverse().filter(j => j.finishedAt && !j.collected && !j.cancelled).map(pendingRecord));
    return runs.filter(r => !excludeRunIds.includes(r.runId));
  }

  _collect(ids) {
    for (const id of ids) {
      const job = this.jobs.get(id);
      if (job) job.collected = true;
    }
    this._updatePending(ids);
  }

  async cancel(store, { runIds, runId, cancelAll = false, reason, waitMs = 1500 } = {}) {
    let ids = normalizeRunIds(runIds ?? runId);
    if (cancelAll) {
      const runningIds = this.listActive().map((j) => j.runId);
      const uncollectedIds = this.listUncollected().map((r) => r.runId);
      ids = normalizeRunIds([...ids, ...runningIds, ...uncollectedIds]);
      if (!ids.length) {
        return { cancelledCount: 0, alreadyFinishedCount: 0, missingCount: 0, items: [] };
      }
    }
    if (!ids.length) throw new Error("worker_cancel 至少需要提供一个有效的 runId，或传 cancelAll: true");
    const waitPromises = [];
    const items = ids.map(id => {
      const job = this.jobs.get(id);
      const disk = job ? null : store?.getRun?.(id);
      const progress = job || isTerminalStatus(disk?.status) ? null : store?.getProgressRunDetail?.(id);
      if (!job && !disk && !progress) return { runId: id, state: "missing", cancelled: false };
      const status = job?.status || (isTerminalStatus(progress?.status) ? progress.status : disk?.status || progress?.status);
      if (job ? status !== "running" : isTerminalStatus(status)) {
        return { runId: id, state: "already_finished", status, cancelled: false };
      }
      store?.abortRun?.(id, { reason: reason || "主脑通过 worker_cancel 主动取消" });
      if (job) {
        job.cancelled = true;
        job.controller.abort(new Error("Cancelled by worker_cancel"));
        if (job.donePromise) waitPromises.push(job.donePromise);
      }
      return { runId: id, state: job ? "cancelling" : "abort_requested_disk", cancelled: true };
    });
    this._collect(ids);
    const settleWaitMs = Math.max(0, Math.min(5000, Number(waitMs) || 0));
    if (waitPromises.length > 0 && settleWaitMs > 0) {
      const timer = sleepAbortable(settleWaitMs);
      try {
        await Promise.race([Promise.allSettled(waitPromises), timer.promise]);
      } finally {
        timer.cancel();
      }
      for (const item of items) {
        if (item.state === "cancelling") {
          const job = this.jobs.get(item.runId);
          if (job && job.status !== "running") {
            item.state = "aborted";
            item.status = job.status;
          }
        }
      }
    }
    return {
      cancelledCount: items.filter(i => i.cancelled).length,
      alreadyFinishedCount: items.filter(i => i.state === "already_finished").length,
      missingCount: items.filter(i => i.state === "missing").length,
      items
    };
  }

  _inspectOne(store, runId, { includeTrace = false } = {}) {
    const job = this.jobs.get(runId);
    if (job) {
      if (job.status !== "running") {
        const payload = job.result
          ? { ...job.result, status: job.status }
          : {
              runId,
              kind: job.kind,
              status: job.status,
              error: job.error,
              durationMs: job.finishedAt ? Math.max(0, job.finishedAt - job.startedAt) : 0
            };
        return { state: "done", result: projectCompletedResult(runId, job.kind, payload, { includeTrace }) };
      }
      return { state: "running", job, progress: projectRunningProgress(runId, store, job) };
    }

    // 内存未托管（如跨进程或已被裁剪），从磁盘 store 兜底读取
    const diskRun = store?.getRun?.(runId) || null;
    const progress = store?.getProgressRunDetail?.(runId) || null;
    if (!diskRun && !progress) {
      return { state: "missing" };
    }
    const status = String(diskRun?.status || progress?.status || "running");
    if (isTerminalStatus(status)) {
      return {
        state: "done",
        result: projectCompletedResult(runId, diskRun?.kind || progress?.kind, diskRun || progress, { includeTrace })
      };
    }
    return { state: "running_disk", progress: projectRunningProgress(runId, store, null) };
  }

  async wait(store, { runIds, runId, mode = "all", timeoutSec = DEFAULT_WAIT_TIMEOUT_SEC, includeTrace = false } = {}) {
    const ids = normalizeRunIds(runIds !== undefined ? runIds : runId);
    if (ids.length === 0) {
      throw new Error("worker_wait 至少需要提供一个有效的 runId（传入 runIds 数组）");
    }
    const waitMode = mode === "any" ? "any" : "all";
    const timeoutMs = clampTimeoutMs(timeoutSec);
    const started = Date.now();
    const deadline = started + timeoutMs;

    const collectSnapshot = () => {
      const results = [];
      const running = [];
      const missing = [];
      const pendingMemPromises = [];
      let hasDiskRunning = false;

      for (const id of ids) {
        const info = this._inspectOne(store, id, { includeTrace });
        if (info.state === "done") {
          results.push(info.result);
        } else if (info.state === "running") {
          running.push(info.progress);
          if (info.job?.donePromise) pendingMemPromises.push(info.job.donePromise);
        } else if (info.state === "running_disk") {
          running.push(info.progress);
          hasDiskRunning = true;
        } else {
          missing.push(id);
        }
      }
      return { results, running, missing, pendingMemPromises, hasDiskRunning };
    };

    let snap = collectSnapshot();
    const isSatisfied = (s) => {
      if (s.running.length === 0) return true;
      if (waitMode === "any" && s.results.length > 0) return true;
      return false;
    };

    while (!isSatisfied(snap)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;

      const waitSliceMs = snap.hasDiskRunning ? Math.min(remaining, DISK_POLL_INTERVAL_MS) : remaining;
      const timer = sleepAbortable(waitSliceMs);
      try {
        if (snap.pendingMemPromises.length > 0) {
          await Promise.race([...snap.pendingMemPromises, timer.promise]);
        } else {
          await timer.promise;
        }
      } finally {
        timer.cancel();
      }
      snap = collectSnapshot();
    }

    const failedStatuses = new Set(["failed", "error", "aborted", "cancelled"]);
    const failedCount = snap.results.filter((r) => failedStatuses.has(String(r.status || "").toLowerCase())).length;
    const allDone = snap.running.length === 0;
    const timedOut = !isSatisfied(snap);
    const excludeRunIds = snap.results.map(r => r.runId);
    this._collect(excludeRunIds);
    const uncollectedCompletedRuns = this.listUncollected({ excludeRunIds });

    return {
      done: allDone,
      timedOut,
      mode: waitMode,
      waitedMs: Math.max(0, Date.now() - started),
      completedCount: snap.results.length,
      runningCount: snap.running.length,
      failedCount,
      results: snap.results,
      ...(uncollectedCompletedRuns.length ? { uncollectedCompletedRuns } : {}),
      running: snap.running,
      ...(snap.missing.length > 0 ? { missing: snap.missing } : {})
    };
  }
}
