import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkTmp, rmTmp } from "./helpers.mjs";
import { writeJsonAtomic } from "../lib/fs-atomic.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WATCH_SCRIPT = path.resolve(__dirname, "..", "scripts", "watch-runs.mjs");

function runWatch(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WATCH_SCRIPT, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => {
      let json = null;
      try { json = stdout.trim() ? JSON.parse(stdout) : null; } catch {}
      resolve({ code, stdout, stderr, json });
    });
  });
}

test("watch-runs: exits immediately on completion and clears bg-uncollected.json", { timeout: 10000 }, async () => {
  const dir = mkTmp("eo-watch-all-");
  const runsDir = path.join(dir, "runs");
  fs.mkdirSync(runsDir, { recursive: true });

  const runId = "run_test_watch_1";
  writeJsonAtomic(path.join(runsDir, `${runId}.json`), {
    id: runId,
    kind: "execute",
    status: "running",
    startedAt: Date.now()
  });
  writeJsonAtomic(path.join(dir, "bg-uncollected.json"), {
    updatedAt: Date.now(),
    runs: [
      { runId, kind: "execute", status: "completed", profile: "coder", finishedAt: Date.now() },
      { runId: "run_other_keep", kind: "execute", status: "completed", profile: "coder", finishedAt: Date.now() }
    ]
  });

  const started = Date.now();
  const watchPromise = runWatch(["--run-ids", runId, "--mode", "all", "--timeout", "10", "--data-dir", dir]);

  setTimeout(() => {
    writeJsonAtomic(path.join(runsDir, `${runId}.json`), {
      id: runId,
      kind: "execute",
      status: "completed",
      providerId: "p1",
      model: "m1",
      steps: 3,
      modifiedFiles: ["a.js"],
      createdFiles: [],
      summary: "watch-ok",
      durationMs: 120
    });
  }, 150);

  try {
    const res = await watchPromise;
    const elapsed = Date.now() - started;
    assert.equal(res.code, 0, res.stderr);
    assert.ok(elapsed < 2500, `watch should exit quickly after completion, got ${elapsed}ms`);
    assert.equal(res.json.done, true);
    assert.equal(res.json.timedOut, false);
    assert.equal(res.json.completedCount, 1);
    assert.equal(res.json.results[0].summary, "watch-ok");
    assert.deepEqual(res.json.results[0].modifiedFiles, ["a.js"]);

    const pendingAfter = JSON.parse(fs.readFileSync(path.join(dir, "bg-uncollected.json"), "utf8"));
    assert.deepEqual(pendingAfter.runs.map((r) => r.runId), ["run_other_keep"]);
  } finally {
    rmTmp(dir);
  }
});

test("watch-runs: mode=any returns as soon as first run completes while other still runs", { timeout: 10000 }, async () => {
  const dir = mkTmp("eo-watch-any-");
  const runsDir = path.join(dir, "runs");
  fs.mkdirSync(runsDir, { recursive: true });

  writeJsonAtomic(path.join(runsDir, "run_fast.json"), { id: "run_fast", kind: "execute", status: "running", startedAt: Date.now() });
  writeJsonAtomic(path.join(runsDir, "run_slow.json"), { id: "run_slow", kind: "execute", status: "running", startedAt: Date.now() });

  const watchPromise = runWatch(["--run-ids", "run_fast,run_slow", "--mode", "any", "--timeout", "10", "--data-dir", dir]);

  setTimeout(() => {
    writeJsonAtomic(path.join(runsDir, "run_fast.json"), {
      id: "run_fast",
      kind: "execute",
      status: "completed",
      summary: "fast-done"
    });
  }, 150);

  try {
    const res = await watchPromise;
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.json.done, false);
    assert.equal(res.json.timedOut, false);
    assert.equal(res.json.completedCount, 1);
    assert.equal(res.json.runningCount, 1);
    assert.equal(res.json.results[0].runId, "run_fast");
    assert.equal(res.json.running[0].runId, "run_slow");
  } finally {
    rmTmp(dir);
  }
});

test("watch-runs: timeout=0 returns immediate snapshot and reports missing runIds", { timeout: 10000 }, async () => {
  const dir = mkTmp("eo-watch-snap-");
  fs.mkdirSync(path.join(dir, "runs"), { recursive: true });
  try {
    const res = await runWatch(["--run-ids", "run_not_found", "--timeout", "0", "--data-dir", dir]);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.json.done, true);
    assert.equal(res.json.completedCount, 0);
    assert.deepEqual(res.json.missing, ["run_not_found"]);
  } finally {
    rmTmp(dir);
  }
});
