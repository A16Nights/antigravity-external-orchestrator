import fs from "node:fs";
import path from "node:path";

// Windows 上目标文件被其他进程短暂占用（杀软 / 并发读取）时 rename 会抛 EPERM/EBUSY，做有限次退避重试
const RETRYABLE_CODES = new Set(["EPERM", "EBUSY", "EACCES", "EEXIST", "ENOTEMPTY"]);
let tmpSeq = 0;

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {}
}

function withRetry(fn, attempts = 8) {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (err) {
      if (i >= attempts || !RETRYABLE_CODES.has(err?.code)) throw err;
      sleepSync(10 * (i + 1));
    }
  }
}

/**
 * 原子写入 UTF-8 文本：同目录临时文件 → fsync → rename 覆盖（带 Windows 占用退避重试）。
 */
export function writeTextAtomic(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${(tmpSeq++).toString(36)}${Math.random().toString(16).slice(2, 6)}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, "w");
    fs.writeFileSync(fd, String(text ?? ""), "utf8");
    try {
      fs.fsyncSync(fd);
    } catch {
      // 部分文件系统（网络盘 / 某些虚拟 FS）不支持 fsync，忽略
    }
    fs.closeSync(fd);
    fd = undefined;
    withRetry(() => fs.renameSync(tmp, filePath));
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

/**
 * 原子写入 JSON：同目录临时文件 → fsync → rename 覆盖。
 * 中途被强杀最多残留一个 .tmp，目标文件永远是完整的旧版本或新版本。
 */
export function writeJsonAtomic(filePath, data, { space = 2 } = {}) {
  writeTextAtomic(filePath, JSON.stringify(data, null, space));
}

/**
 * 安全读取 JSON：
 * - 文件不存在 / 暂时读不到 → 返回 fallback（不动原文件）
 * - 内容损坏（空文件 / 半截 JSON）→ 备份为 `${filePath}.corrupt.<ts>.bak` 后返回 fallback
 */
export function readJsonSafe(filePath, fallback = null, { onCorrupt } = {}) {
  let raw;
  try {
    raw = withRetry(() => fs.readFileSync(filePath, "utf8"), 4);
  } catch {
    return fallback;
  }
  try {
    const text = raw.replace(/^\uFEFF/, "");
    if (!text.trim()) throw new Error("empty file");
    return JSON.parse(text);
  } catch (err) {
    const bak = backupCorruptFile(filePath);
    try {
      process.stderr.write(`[external-orchestrator] 检测到损坏的 JSON 文件：${filePath}${bak ? `，已备份至 ${bak}` : ""}，已降级为默认值\n`);
    } catch {}
    try { onCorrupt?.(bak, err); } catch {}
    return fallback;
  }
}

function backupCorruptFile(filePath) {
  const bak = `${filePath}.corrupt.${Date.now()}.bak`;
  try {
    withRetry(() => fs.renameSync(filePath, bak), 4);
    return bak;
  } catch {
    try {
      fs.copyFileSync(filePath, bak);
      return bak;
    } catch {
      return "";
    }
  }
}

/**
 * 基于 O_EXCL 锁文件的跨进程同步互斥锁（支持陈旧锁自动回收与超时降级）。
 */
export function withFileLock(lockPath, fn, { timeoutMs = 2000, staleMs = 15000 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + Math.max(100, Number(timeoutMs) || 2000);
  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") break;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) break;
      sleepSync(10);
    }
  }
  try {
    return fn();
  } finally {
    if (acquired) {
      try { fs.unlinkSync(lockPath); } catch {}
    }
  }
}
