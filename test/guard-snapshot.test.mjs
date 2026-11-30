import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  globPatternToRegex,
  matchesAllowedPaths,
  RunSnapshotManager,
  rollbackRunSnapshot,
  checkRollbackConflicts,
  getDirMtimeSnapshot,
  diffDirSnapshots,
  countLineChanges,
  ActiveWriteLocks,
  patternsOverlap
} from "../lib/guard-snapshot.mjs";
import { resolveSafePath, runWorkerTool, execRunCommand } from "../lib/worker-tools.mjs";
import { mkTmp, rmTmp, sleep } from "./helpers.mjs";

test("globPatternToRegex / matchesAllowedPaths", () => {
  assert.equal(matchesAllowedPaths("src/a/b.js", ["src/**"]), true);
  assert.equal(matchesAllowedPaths("lib/a.js", ["src/**"]), false);
  assert.equal(matchesAllowedPaths("a.js", ["*.js"]), true);
  assert.equal(matchesAllowedPaths("src/a.js", ["*.js"]), false);
  assert.equal(matchesAllowedPaths("src/a.js", ["**/*.js"]), true);
  assert.equal(matchesAllowedPaths("src/auth/login.js", ["src/auth"]), true);
  assert.equal(matchesAllowedPaths("src/authx/login.js", ["src/auth"]), false);
  assert.equal(matchesAllowedPaths("a1.txt", ["a?.txt"]), true);
  assert.equal(matchesAllowedPaths("a12.txt", ["a?.txt"]), false);
  assert.equal(matchesAllowedPaths("./src\\x.js", ["src/**"]), true);
  assert.equal(matchesAllowedPaths("anything", []), true);
  assert.equal(globPatternToRegex(""), null);
  if (process.platform === "win32") {
    assert.equal(matchesAllowedPaths("SRC/A.js", ["src/**"]), true);
  }
});

test("resolveSafePath: 拦截 ../ 与软链接/联接点逃逸", () => {
  const root = mkTmp();
  const outside = mkTmp();
  try {
    fs.mkdirSync(path.join(root, "sub"));
    assert.throws(() => resolveSafePath(root, "../evil.txt"), /路径越界/);
    assert.throws(() => resolveSafePath(root, "sub/../../evil.txt"), /路径越界/);
    assert.doesNotThrow(() => resolveSafePath(root, "sub/ok.txt"));
    let linked = false;
    try {
      fs.symlinkSync(outside, path.join(root, "link"), process.platform === "win32" ? "junction" : "dir");
      linked = true;
    } catch {}
    if (linked) {
      assert.throws(() => resolveSafePath(root, "link/secret.txt"), /路径越界/);
    }
  } finally {
    rmTmp(root);
    rmTmp(outside);
  }
});

function makeTracker() {
  return { createdFiles: [], modifiedFiles: [], blockedWrites: [], fileFingerprints: {} };
}

async function simulateRun(dataDir, cwd, runId, ops) {
  const snap = new RunSnapshotManager(dataDir, runId, cwd, true);
  const tracker = makeTracker();
  for (const [name, args] of ops) {
    await runWorkerTool({ name, args, cwd, mode: "edit", workerConfig: {}, tracker, snapshotManager: snap });
  }
  snap.finalize();
  return { snap, tracker };
}

test("RunSnapshotManager: 修改 / 新建后回滚还原，并统计变更行数", async () => {
  const dataDir = mkTmp();
  const cwd = mkTmp();
  try {
    fs.writeFileSync(path.join(cwd, "a.js"), "line1\nline2\nline3\n");
    const { snap, tracker } = await simulateRun(dataDir, cwd, "run_a", [
      ["edit_file", { path: "a.js", target: "line2", replacement: "LINE2" }],
      ["write_file", { path: "new/b.js", content: "x\ny\n" }]
    ]);
    assert.deepEqual(tracker.modifiedFiles, ["a.js"]);
    assert.deepEqual(tracker.createdFiles, ["new/b.js"]);
    assert.equal(snap.stats.linesAdded, 1 + 3);
    assert.equal(snap.stats.linesRemoved, 1);
    assert.equal(snap.stats.changedLines, 4);

    const res = rollbackRunSnapshot(dataDir, "run_a");
    assert.equal(res.ok, true);
    assert.equal(fs.readFileSync(path.join(cwd, "a.js"), "utf8"), "line1\nline2\nline3\n");
    assert.equal(fs.existsSync(path.join(cwd, "new/b.js")), false);

    // 已回滚且之后无改动：再次回滚不应报冲突
    assert.equal(checkRollbackConflicts(dataDir, "run_a").conflicts.length, 0);
  } finally {
    rmTmp(dataDir);
    rmTmp(cwd);
  }
});

test("rollbackRunSnapshot: 后发人工修改触发冲突阻断，force 才覆盖", async () => {
  const dataDir = mkTmp();
  const cwd = mkTmp();
  try {
    fs.writeFileSync(path.join(cwd, "a.js"), "orig\n");
    await simulateRun(dataDir, cwd, "run_b", [["write_file", { path: "a.js", content: "by-run\n" }]]);
    fs.writeFileSync(path.join(cwd, "a.js"), "human-edit\n");

    const blocked = rollbackRunSnapshot(dataDir, "run_b");
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "ROLLBACK_CONFLICT");
    assert.deepEqual(blocked.conflicts, [{ path: "a.js", reason: "modified" }]);
    assert.equal(fs.readFileSync(path.join(cwd, "a.js"), "utf8"), "human-edit\n");

    const forced = rollbackRunSnapshot(dataDir, "run_b", { force: true });
    assert.equal(forced.ok, true);
    assert.equal(forced.forced, true);
    assert.equal(fs.readFileSync(path.join(cwd, "a.js"), "utf8"), "orig\n");
  } finally {
    rmTmp(dataDir);
    rmTmp(cwd);
  }
});

test("rollbackRunSnapshot: v1.5 旧快照（无 afterSha256）保持原行为", () => {
  const dataDir = mkTmp();
  const cwd = mkTmp();
  try {
    const target = path.join(cwd, "c.txt");
    fs.writeFileSync(target, "now\n");
    const runDir = path.join(dataDir, "snapshots", "old_run");
    fs.mkdirSync(path.join(runDir, "files"), { recursive: true });
    fs.writeFileSync(path.join(runDir, "files", "f_0.bak"), "before\n");
    fs.writeFileSync(path.join(runDir, "manifest.json"), JSON.stringify({
      runId: "old_run", cwd, entries: [{ relPath: "c.txt", absPath: target, existed: true, bakFile: "f_0.bak" }]
    }));
    assert.equal(checkRollbackConflicts(dataDir, "old_run").checked, false);
    assert.equal(rollbackRunSnapshot(dataDir, "old_run").ok, true);
    assert.equal(fs.readFileSync(target, "utf8"), "before\n");
  } finally {
    rmTmp(dataDir);
    rmTmp(cwd);
  }
});

test("getDirMtimeSnapshot / diffDirSnapshots", async () => {
  const cwd = mkTmp();
  try {
    fs.writeFileSync(path.join(cwd, "keep.txt"), "1");
    fs.writeFileSync(path.join(cwd, "del.txt"), "1");
    fs.mkdirSync(path.join(cwd, "node_modules"));
    fs.writeFileSync(path.join(cwd, "node_modules", "skip.js"), "1");
    const before = getDirMtimeSnapshot(cwd);
    assert.equal(before.files.has("node_modules/skip.js"), false);
    await sleep(20);
    fs.writeFileSync(path.join(cwd, "new.txt"), "1");
    fs.unlinkSync(path.join(cwd, "del.txt"));
    fs.writeFileSync(path.join(cwd, "node_modules", "skip.js"), "22");
    const changed = diffDirSnapshots(before, getDirMtimeSnapshot(cwd)).sort();
    assert.deepEqual(changed, ["del.txt", "new.txt"]);
  } finally {
    rmTmp(cwd);
  }
});

test("execRunCommand: 非 Git 目录下 full 模式审计出越界修改", async () => {
  const cwd = mkTmp();
  try {
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(path.join(cwd, "writer.cjs"), "require('fs').writeFileSync('outside.txt','x');require('fs').writeFileSync('src/in.txt','y');");
    const tracker = makeTracker();
    const res = await execRunCommand(cwd, { command: "node writer.cjs" }, 30000, { allowedPaths: ["src/**"], tracker });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(res.scopeAuditMode, "mtime");
    assert.match(res.scopeAuditWarning || "", /outside\.txt/);
    assert.doesNotMatch(res.scopeAuditWarning || "", /src\/in\.txt/);
    assert.deepEqual(tracker.blockedWrites.map((b) => b.path), ["outside.txt"]);
  } finally {
    rmTmp(cwd);
  }
});

test("countLineChanges", () => {
  assert.deepEqual(countLineChanges("a\nb\nc", "a\nB\nc"), { added: 1, removed: 1 });
  assert.deepEqual(countLineChanges("", "x\ny"), { added: 2, removed: 0 });
  assert.deepEqual(countLineChanges("x\ny", ""), { added: 0, removed: 2 });
});

test("patternsOverlap", () => {
  assert.equal(patternsOverlap("src/a/**", "src/b/**"), false);
  assert.equal(patternsOverlap("src/a/**", "src/**"), true);
  assert.equal(patternsOverlap("*.js", "src/a/**"), true);
  assert.equal(patternsOverlap("src/a.js", "src/b.js"), false);
});

test("ActiveWriteLocks: 不重叠并行、重叠串行、异常也能释放", async () => {
  const locks = new ActiveWriteLocks();
  const log = [];
  const task = async (name, paths, ms, fail = false) => {
    const release = await locks.acquire("/ws", name, paths);
    try {
      log.push(`${name}:start`);
      await sleep(ms);
      if (fail) throw new Error("boom");
      log.push(`${name}:end`);
    } finally {
      release();
    }
  };

  await Promise.all([task("a", ["src/a/**"], 60), task("b", ["src/b/**"], 60)]);
  assert.deepEqual(log.slice(0, 2).sort(), ["a:start", "b:start"]);

  log.length = 0;
  const p1 = task("c", ["src/a/**"], 60, true).catch(() => log.push("c:failed"));
  const p2 = task("d", ["src/**"], 10);
  await Promise.all([p1, p2]);
  assert.deepEqual(log, ["c:start", "c:failed", "d:start", "d:end"]);
  assert.equal(locks.byCwd.size, 0);

  // 未传 allowedPaths 视为全工作区，与任何写域重叠
  log.length = 0;
  await Promise.all([task("e", [], 40), task("f", ["docs/**"], 5)]);
  assert.deepEqual(log, ["e:start", "e:end", "f:start", "f:end"]);
});
