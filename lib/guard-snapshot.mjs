import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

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
function globPatternToRegex(pattern) {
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

function safeReadJson(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function atomicWriteJson(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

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
    if (!this.enabled || !this.hasEntries()) return false;
    try {
      atomicWriteJson(this.manifestPath, this.manifest);
      pruneOldSnapshots(this.dataDir, SNAPSHOT_MAX_KEEP);
      return true;
    } catch {
      return false;
    }
  }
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

export function rollbackRunSnapshot(dataDir, runId) {
  if (!dataDir || !runId || /[\\/]/.test(runId)) {
    throw new Error("无效的 runId");
  }
  const runDir = path.join(dataDir, "snapshots", runId);
  const manifestPath = path.join(runDir, "manifest.json");
  const manifest = safeReadJson(manifestPath, null);
  if (!manifest || !Array.isArray(manifest.entries) || manifest.entries.length === 0) {
    throw new Error(`未找到该次派单的文件快照（${runId}）`);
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
