import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { writeJsonAtomic, readJsonSafe } from "./fs-atomic.mjs";

const SNAPSHOT_MAX_KEEP = 50;

export function normalizeRelPath(p) {
  return String(p || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

export function sha256Text(text) {
  return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

export function sha256File(absPath) {
  try {
    if (!fs.existsSync(absPath)) return null;
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return null;
    const buf = fs.readFileSync(absPath);
    return crypto.createHash("sha256").update(buf).digest("hex");
  } catch {
    return null;
  }
}

/**
 * 零依赖轻量 Glob 转正则：支持 **、*、? 与目录前缀简写（如 "src/auth" 匹配 "src/auth/**"）
 */
export function globPatternToRegex(pattern) {
  const norm = normalizeRelPath(pattern);
  if (!norm) return null;
  const flags = process.platform === "win32" ? "i" : "";

  let expr = "";
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          expr += "(?:.*/)?";
          i += 3;
        } else {
          expr += ".*";
          i += 2;
        }
      } else {
        expr += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      expr += "[^/]";
      i += 1;
    } else if (".+^${}()|[]\\".includes(ch)) {
      expr += "\\" + ch;
      i += 1;
    } else {
      expr += ch;
      i += 1;
    }
  }

  // 若模式不含通配符，既允许精确匹配文件，也允许作为目录前缀匹配其下文件
  const hasWildcard = /[*?]/.test(norm);
  if (!hasWildcard) {
    return new RegExp(`^(?:${expr}|${expr}/.*)$`, flags);
  }
  return new RegExp(`^${expr}$`, flags);
}

export function normalizeAllowedPaths(allowedPaths) {
  if (!Array.isArray(allowedPaths)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of allowedPaths) {
    const norm = normalizeRelPath(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

export function matchesAllowedPaths(relPath, allowedPaths) {
  const patterns = normalizeAllowedPaths(allowedPaths);
  if (patterns.length === 0) return true;
  const target = normalizeRelPath(relPath);
  if (!target) return false;
  for (const pat of patterns) {
    if (pat === "*" || pat === "**" || pat === "**/*") return true;
    const re = globPatternToRegex(pat);
    if (re && re.test(target)) return true;
  }
  return false;
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

const safeReadJson = (filePath, fallback = null) => readJsonSafe(filePath, fallback);
const atomicWriteJson = (filePath, data) => writeJsonAtomic(filePath, data);

/**
 * 单次派单原子快照管理器：
 * 在外部模型首次修改/创建任意文件前自动备份原态，支持 Sidecar 一键回滚。
 */
export class RunSnapshotManager {
  constructor(dataDir, runId, cwd, enabled = true) {
    this.dataDir = dataDir;
    this.runId = String(runId || "").trim();
    this.cwd = path.resolve(cwd);
    this.enabled = Boolean(enabled && this.dataDir && this.runId);
    this.snapshotsRoot = path.join(this.dataDir, "snapshots");
    this.runDir = path.join(this.snapshotsRoot, this.runId);
    this.filesDir = path.join(this.runDir, "files");
    this.manifestPath = path.join(this.runDir, "manifest.json");
    this.capturedMap = new Map();
    this.manifest = {
      runId: this.runId,
      cwd: this.cwd,
      createdAt: Date.now(),
      rolledBackAt: null,
      entries: []
    };
  }

  hasEntries() {
    return this.manifest.entries.length > 0;
  }

  captureBeforeWrite(absPath, relPath) {
    if (!this.enabled) return;
    const resolved = path.resolve(absPath);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (this.capturedMap.has(key)) return;

    const existed = fs.existsSync(resolved);
    const idx = this.manifest.entries.length;
    const entry = {
      relPath: normalizeRelPath(relPath) || relPath,
      absPath: resolved,
      existed,
      bakFile: null,
      origSha256: null,
      capturedAt: Date.now()
    };

    try {
      ensureDir(this.filesDir);
      if (existed) {
        const stat = fs.statSync(resolved);
        if (stat.isFile()) {
          const buf = fs.readFileSync(resolved);
          const bakFile = `f_${idx}.bak`;
          fs.writeFileSync(path.join(this.filesDir, bakFile), buf);
          entry.bakFile = bakFile;
          entry.origSha256 = crypto.createHash("sha256").update(buf).digest("hex");
        }
      }
      this.capturedMap.set(key, entry);
      this.manifest.entries.push(entry);
      atomicWriteJson(this.manifestPath, this.manifest);
    } catch {
      // 快照写入异常不阻断主流程
    }
  }

  finalize() {
    if (!this.enabled) {
      this.stats = null;
      return false;
    }
    if (!this.hasEntries()) {
      this.stats = { linesAdded: 0, linesRemoved: 0, changedLines: 0 };
      return false;
    }
    try {
      // 封存时记录每个文件的运行后哈希（回滚冲突检测用）与增删行数（过度委派判定用）
      let linesAdded = 0;
      let linesRemoved = 0;
      for (const entry of this.manifest.entries) {
        entry.afterSha256 = sha256File(entry.absPath);
        const diff = this._countEntryLineChanges(entry);
        entry.linesAdded = diff.added;
        entry.linesRemoved = diff.removed;
        linesAdded += diff.added;
        linesRemoved += diff.removed;
      }
      this.manifest.finalizedAt = Date.now();
      this.stats = { linesAdded, linesRemoved, changedLines: Math.max(linesAdded, linesRemoved) };
      this.manifest.stats = this.stats;
      atomicWriteJson(this.manifestPath, this.manifest);
      pruneOldSnapshots(this.dataDir, SNAPSHOT_MAX_KEEP);
      return true;
    } catch {
      return false;
    }
  }

  _countEntryLineChanges(entry) {
    const LIMIT = 2 * 1024 * 1024;
    try {
      let oldText = "";
      if (entry.existed && entry.bakFile) {
        const bakPath = path.join(this.filesDir, entry.bakFile);
        if (fs.statSync(bakPath).size > LIMIT) return { added: 1000, removed: 1000 };
        oldText = fs.readFileSync(bakPath, "utf8");
      }
      let newText = "";
      if (fs.existsSync(entry.absPath)) {
        if (fs.statSync(entry.absPath).size > LIMIT) return { added: 1000, removed: 1000 };
        newText = fs.readFileSync(entry.absPath, "utf8");
      }
      return countLineChanges(oldText, newText);
    } catch {
      return { added: 0, removed: 0 };
    }
  }
}

/**
 * 多重集合行差：统计新增/删除行数（修改 1 行计为 +1/-1），零依赖、O(n)。
 */
export function countLineChanges(oldText, newText) {
  const a = oldText ? String(oldText).split(/\r?\n/) : [];
  const b = newText ? String(newText).split(/\r?\n/) : [];
  const counts = new Map();
  for (const line of a) counts.set(line, (counts.get(line) || 0) + 1);
  let added = 0;
  for (const line of b) {
    const c = counts.get(line) || 0;
    if (c > 0) counts.set(line, c - 1);
    else added++;
  }
  let removed = 0;
  for (const c of counts.values()) removed += c;
  return { added, removed };
}

export function getRunSnapshotInfo(dataDir, runId) {
  if (!dataDir || !runId || /[\\/]/.test(runId)) return null;
  const manifestPath = path.join(dataDir, "snapshots", runId, "manifest.json");
  const m = safeReadJson(manifestPath, null);
  if (!m || !Array.isArray(m.entries) || m.entries.length === 0) return null;
  return {
    runId: m.runId,
    cwd: m.cwd,
    fileCount: m.entries.length,
    files: m.entries.map((e) => ({ relPath: e.relPath, existed: Boolean(e.existed) })),
    createdAt: m.createdAt || null,
    rolledBackAt: m.rolledBackAt || null
  };
}

/**
 * 回滚前冲突检测：当前磁盘文件既不是该次 Run 结束时的状态（afterSha256），
 * 也不是修改前的原始状态，就说明之后被人工或其他派单改过，直接覆盖会丢失这些后发修改。
 * v1.5 及更早的快照没有 afterSha256，跳过检测（checked=false）。
 */
export function checkRollbackConflicts(dataDir, runId) {
  if (!dataDir || !runId || /[\\/]/.test(runId)) throw new Error("无效的 runId");
  const manifest = safeReadJson(path.join(dataDir, "snapshots", runId, "manifest.json"), null);
  if (!manifest || !Array.isArray(manifest.entries)) return { checked: false, conflicts: [] };
  const conflicts = [];
  let checked = false;
  for (const entry of manifest.entries) {
    if (!entry || !entry.absPath || !("afterSha256" in entry)) continue;
    checked = true;
    const cur = sha256File(entry.absPath);
    if (cur === entry.afterSha256) continue;
    const atOriginal = entry.existed ? cur !== null && cur === entry.origSha256 : cur === null;
    if (atOriginal) continue;
    let reason = "modified";
    if (cur === null) reason = "deleted";
    else if (entry.afterSha256 === null) reason = "recreated";
    conflicts.push({ path: entry.relPath, reason });
  }
  return { checked, conflicts };
}

export function rollbackRunSnapshot(dataDir, runId, { force = false } = {}) {
  if (!dataDir || !runId || /[\\/]/.test(runId)) {
    throw new Error("无效的 runId");
  }
  const runDir = path.join(dataDir, "snapshots", runId);
  const manifestPath = path.join(runDir, "manifest.json");
  const manifest = safeReadJson(manifestPath, null);
  if (!manifest || !Array.isArray(manifest.entries) || manifest.entries.length === 0) {
    throw new Error(`未找到该次派单的文件快照（${runId}）`);
  }

  if (!force) {
    const { conflicts } = checkRollbackConflicts(dataDir, runId);
    if (conflicts.length > 0) {
      return {
        ok: false,
        code: "ROLLBACK_CONFLICT",
        runId,
        conflicts,
        error: `回滚已阻断：${conflicts.length} 个文件在该次派单之后又被修改过，强制回滚会覆盖这些后发修改。`
      };
    }
  }

  const restored = [];
  const deleted = [];
  const skipped = [];

  // 逆序回滚
  for (let i = manifest.entries.length - 1; i >= 0; i--) {
    const entry = manifest.entries[i];
    if (!entry || !entry.absPath) continue;
    try {
      if (entry.existed) {
        if (!entry.bakFile) {
          skipped.push({ path: entry.relPath, reason: "缺少备份文件" });
          continue;
        }
        const bakPath = path.join(runDir, "files", entry.bakFile);
        if (!fs.existsSync(bakPath)) {
          skipped.push({ path: entry.relPath, reason: "备份文件已丢失" });
          continue;
        }
        ensureDir(path.dirname(entry.absPath));
        fs.copyFileSync(bakPath, entry.absPath);
        restored.push(entry.relPath);
      } else {
        if (fs.existsSync(entry.absPath)) {
          fs.unlinkSync(entry.absPath);
          deleted.push(entry.relPath);
        } else {
          skipped.push({ path: entry.relPath, reason: "新建文件已不存在" });
        }
      }
    } catch (err) {
      skipped.push({ path: entry.relPath, reason: err?.message || String(err) });
    }
  }

  manifest.rolledBackAt = Date.now();
  atomicWriteJson(manifestPath, manifest);

  return {
    ok: true,
    runId,
    forced: Boolean(force),
    rolledBackAt: manifest.rolledBackAt,
    restored,
    deleted,
    skipped
  };
}

export function pruneOldSnapshots(dataDir, maxKeep = SNAPSHOT_MAX_KEEP) {
  try {
    const root = path.join(dataDir, "snapshots");
    if (!fs.existsSync(root)) return;
    const dirs = fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const full = path.join(root, d.name);
        let mtime = 0;
        try {
          mtime = fs.statSync(full).mtimeMs;
        } catch {}
        return { name: d.name, full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);

    for (const old of dirs.slice(maxKeep)) {
      try {
        fs.rmSync(old.full, { recursive: true, force: true });
      } catch {}
    }
  } catch {}
}

// ---------------------------------------------------------------------------
// 非 Git 目录写域审计兜底：用 mtime + size 做前后差集
// ---------------------------------------------------------------------------
const MTIME_SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", ".venv", "__pycache__", ".cache"]);

export function getDirMtimeSnapshot(cwd, { maxFiles = 5000 } = {}) {
  const root = path.resolve(cwd);
  const files = new Map();
  let truncated = false;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let items;
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of items) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) {
        if (!MTIME_SKIP_DIRS.has(item.name)) stack.push(full);
        continue;
      }
      if (!item.isFile()) continue;
      if (files.size >= maxFiles) {
        truncated = true;
        break;
      }
      try {
        const st = fs.statSync(full);
        files.set(path.relative(root, full).replace(/\\/g, "/"), `${st.mtimeMs}:${st.size}`);
      } catch {}
    }
    if (truncated) break;
  }
  return { files, truncated };
}

/** 返回前后快照之间新增、修改或删除的相对路径 */
export function diffDirSnapshots(before, after) {
  const changed = [];
  if (!before || !after) return changed;
  for (const [p, sig] of after.files) {
    if (before.files.get(p) !== sig) changed.push(p);
  }
  for (const p of before.files.keys()) {
    if (!after.files.has(p)) changed.push(p);
  }
  return changed;
}

// ---------------------------------------------------------------------------
// 并发派单内存写域锁：同一工作区写域重叠的 edit/full 任务按到达顺序串行，不重叠则并行
// ---------------------------------------------------------------------------
function staticPrefix(pattern) {
  const segs = normalizeRelPath(pattern).split("/").filter(Boolean);
  const out = [];
  for (const s of segs) {
    if (/[*?]/.test(s)) break;
    out.push(s);
  }
  return out.join("/");
}

export function patternsOverlap(a, b) {
  const norm = (s) => (process.platform === "win32" ? s.toLowerCase() : s);
  const pa = norm(staticPrefix(a));
  const pb = norm(staticPrefix(b));
  if (!pa || !pb) return true;
  return pa === pb || pa.startsWith(pb + "/") || pb.startsWith(pa + "/");
}

export function writeScopesOverlap(pathsA, pathsB) {
  const a = normalizeAllowedPaths(pathsA);
  const b = normalizeAllowedPaths(pathsB);
  if (a.length === 0 || b.length === 0) return true;
  return a.some((x) => b.some((y) => patternsOverlap(x, y)));
}

export class ActiveWriteLocks {
  constructor() {
    this.byCwd = new Map();
  }

  static keyOf(cwd) {
    const resolved = path.resolve(String(cwd || "."));
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }

  /** 当前会阻塞新任务的活跃持锁者 */
  getBlockers(cwd, allowedPaths) {
    const list = this.byCwd.get(ActiveWriteLocks.keyOf(cwd)) || [];
    return list.filter((e) => writeScopesOverlap(e.allowedPaths, allowedPaths));
  }

  /**
   * 申请写域锁：立即登记（保证后来者排在自己后面），再等待登记时已存在的重叠任务释放。
   * 只等待更早登记的任务，因此不会形成环形死锁。返回 release()，可重复调用。
   */
  async acquire(cwd, runId, allowedPaths, { onWait } = {}) {
    const key = ActiveWriteLocks.keyOf(cwd);
    if (!this.byCwd.has(key)) this.byCwd.set(key, []);
    const list = this.byCwd.get(key);
    const blockers = list.filter((e) => writeScopesOverlap(e.allowedPaths, allowedPaths));
    let resolveDone;
    const entry = {
      runId: String(runId || ""),
      allowedPaths: normalizeAllowedPaths(allowedPaths),
      done: new Promise((r) => { resolveDone = r; })
    };
    list.push(entry);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const cur = this.byCwd.get(key) || [];
      const idx = cur.indexOf(entry);
      if (idx >= 0) cur.splice(idx, 1);
      if (cur.length === 0) this.byCwd.delete(key);
      resolveDone();
    };
    if (blockers.length > 0) {
      try { onWait?.(blockers.map((b) => b.runId)); } catch {}
      await Promise.all(blockers.map((b) => b.done));
    }
    return release;
  }
}

export const globalWriteLocks = new ActiveWriteLocks();
