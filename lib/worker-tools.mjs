import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync, execFile } from "node:child_process";
import {
  matchesAllowedPaths,
  normalizeAllowedPaths,
  sha256Text,
  getDirMtimeSnapshot,
  diffDirSnapshots
} from "./guard-snapshot.mjs";
import { isSensitiveFilePath, isEnvStyleFile, redactEnvContent } from "./redact.mjs";

export const MAX_CAPTURE_BYTES = 256 * 1024;

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", ".venv", "__pycache__", ".cache"]);
const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".svgz",
  ".exe", ".dll", ".so", ".dylib", ".bin", ".dat", ".pak", ".asar",
  ".zip", ".7z", ".rar", ".tar", ".gz", ".zst", ".pdf", ".woff", ".woff2", ".ttf",
  ".mp3", ".mp4", ".wav", ".ogg", ".webm", ".avi", ".upk", ".uasset"
]);

const DANGEROUS_PATTERNS = [
  /\brm\s+-rf\s+\/(\s|$)/i,
  /\bformat\s+[a-z]:/i,
  /\bdiskpart\b/i,
  /\bshutdown\b/i,
  /\bRemove-Item\b[^\n]*-Recurse[^\n]*\b[a-z]:\\(\s|"|'|$)/i,
  /\b(del|erase|rd|rmdir)\b[^\n]*\/[sq][^\n]*\b[a-z]:\\(\s|"|'|$)/i,
  /\breg\s+delete\s+HK(LM|CU|CR)\\/i
];

/** 高危命令黑名单校验（run_command 与 verifyCommand 共用） */
export function assertCommandSafe(command) {
  const cmd = String(command || "").trim();
  for (const pat of DANGEROUS_PATTERNS) {
    if (pat.test(cmd)) {
      throw new Error(`命令命中高危防护规则，已拦截执行：${cmd}`);
    }
  }
}

/**
 * 头尾截断：保留开头 headRatio 与结尾剩余部分，测试日志尾部的断言报错不会被切掉。
 */
export function truncateHeadTail(text, maxChars = 2000, headRatio = 0.3) {
  const s = String(text ?? "");
  if (s.length <= maxChars) return s;
  const head = Math.max(0, Math.floor(maxChars * headRatio));
  const tail = Math.max(0, maxChars - head);
  const omitted = s.length - head - tail;
  return `${s.slice(0, head)}\n... [省略 ${omitted} 字符] ...\n${s.slice(s.length - tail)}`;
}

/**
 * 跨平台强杀进程树：Windows 用 taskkill /T /F；POSIX 要求子进程以 detached 启动（独立进程组），整组 SIGKILL。
 */
export function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === "win32") {
    try {
      execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
    } catch {
      try { child.kill("SIGKILL"); } catch {}
    }
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch {}
  }
}

/**
 * 有界输出采集器：单流最多保留 maxBytes（头 1/4 + 滚动尾 3/4），无限打印也不会把内存撑爆。
 */
function createBoundedCapture(maxBytes = MAX_CAPTURE_BYTES) {
  const headLimit = Math.floor(maxBytes / 4);
  const tailLimit = maxBytes - headLimit;
  const headChunks = [];
  let headBytes = 0;
  let tail = Buffer.alloc(0);
  let totalBytes = 0;
  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      totalBytes += buf.length;
      let rest = buf;
      if (headBytes < headLimit) {
        const take = Math.min(headLimit - headBytes, rest.length);
        headChunks.push(rest.subarray(0, take));
        headBytes += take;
        rest = rest.subarray(take);
      }
      if (rest.length > 0) {
        tail = tail.length + rest.length > tailLimit
          ? Buffer.concat([tail, rest]).subarray(-tailLimit)
          : Buffer.concat([tail, rest]);
      }
    },
    get truncated() {
      return totalBytes > headBytes + tail.length;
    },
    get totalBytes() {
      return totalBytes;
    },
    text() {
      const head = Buffer.concat(headChunks).toString("utf8");
      const tailText = tail.toString("utf8");
      if (!this.truncated) return head + tailText;
      const dropped = totalBytes - headBytes - tail.length;
      return `${head}\n... [输出超过采集上限，已丢弃中间 ${dropped} 字节] ...\n${tailText}`;
    }
  };
}

export function safeRealpath(p) {
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(p)
      : fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function resolveNearestExistingRealpath(targetPath) {
  let cur = path.resolve(targetPath);
  const parts = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    parts.unshift(path.basename(cur));
    cur = parent;
  }
  const baseReal = safeRealpath(cur);
  return parts.length ? path.join(baseReal, ...parts) : baseReal;
}

export function resolveSafePath(cwd, targetPath = ".", allowOutside = false) {
  const root = path.resolve(cwd);
  const target = String(targetPath || ".").trim() || ".";
  const resolved = path.resolve(root, target);
  if (!allowOutside) {
    const isWin = process.platform === "win32";
    const realRoot = safeRealpath(root);
    const realResolved = resolveNearestExistingRealpath(resolved);
    const normRoot = isWin ? realRoot.toLowerCase() : realRoot;
    const normResolved = isWin ? realResolved.toLowerCase() : realResolved;
    const rootWithSep = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
    if (normResolved !== normRoot && !normResolved.startsWith(rootWithSep)) {
      throw new Error(`路径越界被拒绝：${targetPath} 不在工作区 ${root} 内`);
    }
  }
  return resolved;
}

function toRelOrAbs(cwd, absPath) {
  const rel = path.relative(cwd, absPath);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel.replace(/\\/g, "/");
  }
  return absPath;
}

function truncateText(text, maxChars = 12000) {
  const s = String(text || "");
  if (s.length <= maxChars) return s;
  return s.slice(0, maxChars) + `\n... [已截断，共 ${s.length} 字符]`;
}

function execListDir(cwd, args, allowOutside) {
  const targetDir = resolveSafePath(cwd, args.path || ".", allowOutside);
  if (!fs.existsSync(targetDir)) throw new Error(`目录不存在：${args.path || "."}`);
  const stat = fs.statSync(targetDir);
  if (!stat.isDirectory()) throw new Error(`目标不是目录：${args.path || "."}`);

  const maxDepth = Math.max(1, Math.min(4, Number(args.max_depth) || 2));
  const entries = [];
  const MAX_ENTRIES = 200;

  function walk(dir, depth) {
    if (entries.length >= MAX_ENTRIES) return;
    let items;
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const item of items) {
      if (entries.length >= MAX_ENTRIES) break;
      if (item.isDirectory() && SKIP_DIRS.has(item.name)) continue;
      const full = path.join(dir, item.name);
      if (item.isSymbolicLink() && !allowOutside) {
        try {
          resolveSafePath(cwd, full, false);
        } catch {
          continue;
        }
      }
      const rel = toRelOrAbs(cwd, full);
      if (item.isDirectory()) {
        entries.push({ path: rel + "/", type: "dir" });
        if (depth < maxDepth) walk(full, depth + 1);
      } else {
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch {}
        entries.push({ path: rel, type: "file", size });
      }
    }
  }

  walk(targetDir, 1);
  return {
    root: toRelOrAbs(cwd, targetDir) || ".",
    truncated: entries.length >= MAX_ENTRIES,
    entries
  };
}

function execReadFile(cwd, args, allowOutside, tracker, allowSensitive = false) {
  if (!args.path) throw new Error("缺少 path 参数");
  const filePath = resolveSafePath(cwd, args.path, allowOutside);
  if (!fs.existsSync(filePath)) throw new Error(`文件不存在：${args.path}`);
  const stat = fs.statSync(filePath);
  if (stat.isDirectory()) throw new Error(`目标是目录而非文件：${args.path}`);
  if (stat.size > 2 * 1024 * 1024) {
    throw new Error(`文件过大 (${stat.size} bytes)，请使用 search_files 定位后再读取`);
  }
  const realFilePath = safeRealpath(filePath);
  const sensitive = !allowSensitive && (isSensitiveFilePath(filePath) || isSensitiveFilePath(realFilePath));
  const envStyle = isEnvStyleFile(filePath) || isEnvStyleFile(realFilePath);
  if (sensitive && !envStyle) {
    return {
      ok: false,
      blocked: true,
      code: "SENSITIVE_FILE_BLOCKED",
      path: toRelOrAbs(cwd, filePath),
      error: `SENSITIVE_FILE_BLOCKED: ${toRelOrAbs(cwd, filePath)} 属于密钥/证书类敏感文件，外部执行手不可读取原文。如确需处理请在汇报中说明，由主规划手决定。`
    };
  }

  const rawOriginal = fs.readFileSync(filePath, "utf8");
  const relLabel = toRelOrAbs(cwd, filePath);
  if (tracker && tracker.fileFingerprints) {
    tracker.fileFingerprints[relLabel] = sha256Text(rawOriginal);
  }
  const raw = sensitive ? redactEnvContent(rawOriginal) : rawOriginal;
  const lines = raw.split(/\r?\n/);
  const totalLines = lines.length;
  const startLine = Math.max(1, Number(args.start_line) || 1);
  const requestedEnd = Number(args.end_line) || (startLine + 249);
  const endLine = Math.min(totalLines, Math.min(startLine + 299, Math.max(startLine, requestedEnd)));

  const outLines = [];
  let charCount = 0;
  let actualEnd = startLine - 1;
  for (let ln = startLine; ln <= endLine; ln++) {
    const formatted = `${ln}: ${lines[ln - 1]}`;
    if (charCount + formatted.length > 24576 && outLines.length > 0) break;
    outLines.push(formatted);
    charCount += formatted.length + 1;
    actualEnd = ln;
  }

  return {
    path: toRelOrAbs(cwd, filePath),
    totalLines,
    startLine,
    endLine: actualEnd,
    truncated: actualEnd < totalLines,
    ...(sensitive ? { redacted: true, note: ".env 类敏感文件：仅展示变量名，取值已脱敏" } : {}),
    content: outLines.join("\n")
  };
}

function execSearchFiles(cwd, args, allowOutside, allowSensitive = false) {
  const query = String(args.query || "");
  if (!query) throw new Error("缺少 query 参数");
  const targetPath = resolveSafePath(cwd, args.path || ".", allowOutside);
  if (!fs.existsSync(targetPath)) throw new Error(`搜索路径不存在：${args.path || "."}`);

  const extFilter = Array.isArray(args.extensions) && args.extensions.length > 0
    ? new Set(args.extensions.map((e) => (e.startsWith(".") ? e.toLowerCase() : "." + e.toLowerCase())))
    : null;

  const matches = [];
  const MAX_MATCHES = 40;
  const qLower = query.toLowerCase();

  function scanFile(filePath) {
    if (matches.length >= MAX_MATCHES) return;
    if (!allowOutside) {
      try {
        resolveSafePath(cwd, filePath, false);
      } catch {
        return;
      }
    }
    const realPath = safeRealpath(filePath);
    const ext = path.extname(filePath).toLowerCase();
    if (BINARY_EXTS.has(ext)) return;
    if (extFilter && !extFilter.has(ext)) return;
    if (!allowSensitive && (isSensitiveFilePath(filePath) || isSensitiveFilePath(realPath))) return;
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return;
    }
    if (!stat.isFile() || stat.size > 512 * 1024) return;
    let content;
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch {
      return;
    }
    if (content.includes("\u0000")) return;
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(qLower)) {
        matches.push({
          file: toRelOrAbs(cwd, filePath),
          line: i + 1,
          text: lines[i].trim().slice(0, 220)
        });
        if (matches.length >= MAX_MATCHES) break;
      }
    }
  }

  function walk(p) {
    if (matches.length >= MAX_MATCHES) return;
    let stat;
    try {
      stat = fs.statSync(p);
    } catch {
      return;
    }
    if (stat.isFile()) {
      scanFile(p);
      return;
    }
    if (!stat.isDirectory()) return;
    let items;
    try {
      items = fs.readdirSync(p, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (matches.length >= MAX_MATCHES) break;
      const full = path.join(p, item.name);
      if (item.isSymbolicLink() && !allowOutside) {
        try {
          resolveSafePath(cwd, full, false);
        } catch {
          continue;
        }
      }
      if (item.isDirectory()) {
        if (SKIP_DIRS.has(item.name)) continue;
        walk(full);
      } else {
        scanFile(full);
      }
    }
  }

  walk(targetPath);
  return {
    query,
    count: matches.length,
    truncated: matches.length >= MAX_MATCHES,
    matches
  };
}

function recordBlockedWrite(tracker, tool, label, allowedPaths, reason, kind = "allowed") {
  const entry = {
    tool,
    path: label,
    allowedPaths,
    reason,
    at: Date.now()
  };
  if (tracker && Array.isArray(tracker.blockedWrites)) {
    tracker.blockedWrites.push(entry);
  }
  return {
    ok: false,
    blocked: true,
    code: "WRITE_BLOCKED",
    path: label,
    error: kind === "readonly"
      ? `WRITE_BLOCKED: ${label} 命中项目级 readonlyPaths 只读保护 [${allowedPaths.join(", ")}]，禁止修改。如确需改动，请在最终回复中说明原因由主规划手决定。`
      : `WRITE_BLOCKED: 当前任务仅允许修改 [${allowedPaths.join(", ")}]，禁止修改 ${label}。如确需改动该文件，请在最终回复中说明原因由主规划手决定。`
  };
}

/** 写域校验：项目级 readonlyPaths 优先级高于 allowedPaths */
function checkWriteScope(tracker, tool, label, allowedPaths, readonlyPaths) {
  const ro = normalizeAllowedPaths(readonlyPaths);
  if (ro.length > 0 && matchesAllowedPaths(label, ro)) {
    return recordBlockedWrite(tracker, tool, label, ro, "命中项目级 readonlyPaths 只读保护", "readonly");
  }
  const patterns = normalizeAllowedPaths(allowedPaths);
  if (patterns.length > 0 && !matchesAllowedPaths(label, patterns)) {
    return recordBlockedWrite(tracker, tool, label, patterns, "不在 allowedPaths 写域白名单内");
  }
  return null;
}

function execWriteFile(cwd, args, allowOutside, tracker, allowedPaths = [], snapshotManager = null, readonlyPaths = []) {
  if (!args.path) throw new Error("缺少 path 参数");
  if (args.content === undefined || args.content === null) throw new Error("缺少 content 参数");
  const filePath = resolveSafePath(cwd, args.path, allowOutside);
  const label = toRelOrAbs(cwd, filePath);
  const blocked = checkWriteScope(tracker, "write_file", label, allowedPaths, readonlyPaths);
  if (blocked) return blocked;
  const existed = fs.existsSync(filePath);
  snapshotManager?.captureBeforeWrite(filePath, label);
  const parent = path.dirname(filePath);
  if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
  const text = String(args.content);
  fs.writeFileSync(filePath, text, "utf8");
  if (tracker && tracker.fileFingerprints) {
    tracker.fileFingerprints[label] = sha256Text(text);
  }

  if (!existed) {
    if (!tracker.createdFiles.includes(label)) tracker.createdFiles.push(label);
  } else if (!tracker.createdFiles.includes(label) && !tracker.modifiedFiles.includes(label)) {
    tracker.modifiedFiles.push(label);
  }
  return { ok: true, action: existed ? "overwritten" : "created", path: label, bytes: Buffer.byteLength(text, "utf8") };
}

function execEditFile(cwd, args, allowOutside, tracker, allowedPaths = [], snapshotManager = null, readonlyPaths = []) {
  if (!args.path) throw new Error("缺少 path 参数");
  if (args.target === undefined || args.target === null || args.target === "") {
    throw new Error("缺少 target 参数（需要匹配的非空原文本）");
  }
  if (args.replacement === undefined || args.replacement === null) {
    throw new Error("缺少 replacement 参数");
  }
  const filePath = resolveSafePath(cwd, args.path, allowOutside);
  if (!fs.existsSync(filePath)) throw new Error(`文件不存在：${args.path}`);
  const label = toRelOrAbs(cwd, filePath);
  const blocked = checkWriteScope(tracker, "edit_file", label, allowedPaths, readonlyPaths);
  if (blocked) return blocked;

  const raw = fs.readFileSync(filePath, "utf8");
  const target = String(args.target);
  const replacement = String(args.replacement);
  const replaceAll = Boolean(args.replace_all);

  // Normalize line endings if exact match misses purely due to CRLF vs LF
  let actualTarget = target;
  let actualReplacement = replacement;
  if (!raw.includes(actualTarget) && raw.includes("\r\n") && !target.includes("\r\n")) {
    const crlfTarget = target.replace(/\n/g, "\r\n");
    if (raw.includes(crlfTarget)) {
      actualTarget = crlfTarget;
      actualReplacement = replacement.replace(/\r?\n/g, "\r\n");
    }
  }

  let count = 0;
  let idx = raw.indexOf(actualTarget);
  while (idx !== -1) {
    count++;
    idx = raw.indexOf(actualTarget, idx + actualTarget.length);
  }

  if (count === 0) {
    throw new Error(`未在 ${args.path} 中找到精确匹配的 target 文本，请先 read_file 确认上下文`);
  }
  if (count > 1 && !replaceAll) {
    throw new Error(`在 ${args.path} 中找到 ${count} 处匹配，请补充更多上下文使匹配唯一，或设置 replace_all=true`);
  }

  const nextContent = replaceAll
    ? raw.split(actualTarget).join(actualReplacement)
    : raw.replace(actualTarget, () => actualReplacement);

  snapshotManager?.captureBeforeWrite(filePath, label);
  fs.writeFileSync(filePath, nextContent, "utf8");
  if (tracker && tracker.fileFingerprints) {
    tracker.fileFingerprints[label] = sha256Text(nextContent);
  }
  if (!tracker.createdFiles.includes(label) && !tracker.modifiedFiles.includes(label)) {
    tracker.modifiedFiles.push(label);
  }
  return { ok: true, path: label, replacements: replaceAll ? count : 1 };
}

function getGitStatusSnapshot(cwd) {
  try {
    const topRes = spawnSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true
    });
    if (topRes.status !== 0) return null;
    const repoRoot = path.resolve(String(topRes.stdout || "").trim() || cwd);
    const res = spawnSync("git", ["status", "--porcelain", "-uall"], {
      cwd,
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true
    });
    if (res.status !== 0) return null;
    const map = new Map();
    const resolvedCwd = safeRealpath(path.resolve(cwd));
    const resolvedRepoRoot = safeRealpath(repoRoot);
    for (const line of String(res.stdout || "").split(/\r?\n/)) {
      if (line.length < 4) continue;
      const body = line.slice(3).trim();
      const parts = body.includes(" -> ") ? body.split(" -> ") : [body];
      for (const rawPart of parts) {
        const repoRel = rawPart.trim().replace(/^"|"$/g, "").replace(/\\/g, "/");
        if (!repoRel) continue;
        const absPath = path.resolve(resolvedRepoRoot, repoRel);
        let sig = "missing";
        try {
          const st = fs.statSync(absPath);
          sig = `${st.size}:${Math.trunc(st.mtimeMs)}`;
        } catch {}
        const relToCwd = path.relative(resolvedCwd, absPath).replace(/\\/g, "/");
        const key = relToCwd && !relToCwd.startsWith("..") && !path.isAbsolute(relToCwd) ? relToCwd : repoRel;
        map.set(key, sig);
      }
    }
    return map;
  } catch {
    return null;
  }
}

export function execRunCommand(cwd, args, defaultTimeoutMs, auditOpts = null) {
  const command = String(args.command || "").trim();
  if (!command) throw new Error("缺少 command 参数");
  assertCommandSafe(command);
  const timeoutMs = Math.max(2000, Math.min(120000, Number(args.timeout_ms) || defaultTimeoutMs || 60000));
  const auditPatterns = normalizeAllowedPaths(auditOpts?.allowedPaths);
  const readonlyPatterns = normalizeAllowedPaths(auditOpts?.readonlyPaths);
  const needAudit = auditPatterns.length > 0 || readonlyPatterns.length > 0;
  const beforeGit = needAudit ? getGitStatusSnapshot(cwd) : null;
  // 非 Git 仓库：降级为 mtime/size 目录快照审计
  const beforeDir = needAudit && !beforeGit ? getDirMtimeSnapshot(cwd) : null;
  const captureLimit = Math.max(16 * 1024, Number(auditOpts?.maxCaptureBytes) || MAX_CAPTURE_BYTES);

  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const shellCmd = isWin ? "powershell.exe" : "sh";
    const shellArgs = isWin
      ? ["-NoProfile", "-NonInteractive", "-Command", command]
      : ["-c", command];

    const child = spawn(shellCmd, shellArgs, {
      cwd,
      windowsHide: true,
      detached: !isWin, // POSIX：独立进程组，超时时整组强杀
      stdio: ["ignore", "pipe", "pipe"]
    });

    const outCap = createBoundedCapture(captureLimit);
    const errCap = createBoundedCapture(captureLimit);
    const signal = auditOpts?.signal || null;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let forceTimer = null;

    const onAbort = () => {
      if (settled) return;
      aborted = true;
      killProcessTree(child);
      forceTimer = setTimeout(() => {
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        finish(-1);
      }, 1500);
    };

    const finish = (code, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      if (signal) {
        try { signal.removeEventListener("abort", onAbort); } catch {}
      }
      const outputTruncated = outCap.truncated || errCap.truncated;
      const result = spawnError
        ? { exitCode: -1, timedOut: false, aborted, stdout: "", stderr: spawnError }
        : {
          exitCode: (timedOut || aborted) ? -1 : (code ?? 0),
          timedOut,
          ...(aborted ? { aborted: true } : {}),
          stdout: truncateHeadTail(outCap.text(), 12000, 0.3),
          stderr: truncateHeadTail(errCap.text(), 12000, 0.3),
          ...(outputTruncated ? { outputTruncated: true, outputBytes: outCap.totalBytes + errCap.totalBytes } : {})
        };
      if (needAudit) {
        let changed = null;
        if (beforeGit) {
          const afterGit = getGitStatusSnapshot(cwd);
          if (afterGit) {
            changed = [];
            for (const [p, sig] of afterGit.entries()) {
              if (!beforeGit.has(p) || beforeGit.get(p) !== sig) {
                changed.push(p);
              }
            }
          }
        } else if (beforeDir) {
          changed = diffDirSnapshots(beforeDir, getDirMtimeSnapshot(cwd));
          result.scopeAuditMode = "mtime";
        }
        const outOfScope = [];
        for (const p of changed || []) {
          const hitReadonly = readonlyPatterns.length > 0 && matchesAllowedPaths(p, readonlyPatterns);
          const outside = auditPatterns.length > 0 && !matchesAllowedPaths(p, auditPatterns);
          if (!hitReadonly && !outside) continue;
          outOfScope.push(p);
          if (auditOpts?.tracker && Array.isArray(auditOpts.tracker.blockedWrites)) {
            auditOpts.tracker.blockedWrites.push({
              tool: "run_command",
              path: p,
              allowedPaths: hitReadonly ? readonlyPatterns : auditPatterns,
              reason: hitReadonly ? "终端命令修改了项目级 readonlyPaths 只读文件" : "终端命令修改了写域白名单之外的文件",
              at: Date.now()
            });
          }
        }
        if (outOfScope.length > 0) {
          result.scopeAuditWarning = `检测到终端命令改动了写域白名单外或只读保护的文件：${outOfScope.join(", ")}。请勿修改这些文件，并在回复中向主规划手说明。`;
        }
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      // 兜底：孙进程若脱离进程树仍占着管道，close 事件可能迟迟不来，5 秒后强制收尾
      forceTimer = setTimeout(() => {
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        finish(-1);
      }, 5000);
    }, timeoutMs);

    child.stdout.on("data", (chunk) => outCap.push(chunk));
    child.stderr.on("data", (chunk) => errCap.push(chunk));
    child.on("close", (code) => finish(code));
    child.on("error", (err) => finish(-1, err?.message || String(err)));

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }
  });
}

const ALL_TOOL_DEFS = {
  list_dir: {
    type: "function",
    function: {
      name: "list_dir",
      description: "列出工作区或子目录下的文件和文件夹（自动跳过 node_modules 和 .git）。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "相对 cwd 的目录路径，默认 '.'" },
          max_depth: { type: "number", description: "递归深度 1-4，默认 2" }
        }
      }
    }
  },
  read_file: {
    type: "function",
    function: {
      name: "read_file",
      description: "按行号范围读取文本文件内容（单次最多 300 行）。",
      parameters: {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string", description: "文件路径" },
          start_line: { type: "number", description: "起始行号（从 1 开始）" },
          end_line: { type: "number", description: "结束行号（包含）" }
        }
      }
    }
  },
  search_files: {
    type: "function",
    function: {
      name: "search_files",
      description: "在目录中递归检索包含指定关键词的文本文件及行号。",
      parameters: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string", description: "要搜索的文本（不区分大小写）" },
          path: { type: "string", description: "搜索根路径，默认 '.'" },
          extensions: { type: "array", items: { type: "string" }, description: "可选扩展名过滤，如 ['.js', '.ts']" }
        }
      }
    }
  },
  write_file: {
    type: "function",
    function: {
      name: "write_file",
      description: "创建新文件或完整覆盖写入文件内容（自动创建父目录）。",
      parameters: {
        type: "object",
        required: ["path", "content"],
        properties: {
          path: { type: "string", description: "文件路径" },
          content: { type: "string", description: "完整文件内容" }
        }
      }
    }
  },
  edit_file: {
    type: "function",
    function: {
      name: "edit_file",
      description: "对已有文件进行精确字符串替换修改。",
      parameters: {
        type: "object",
        required: ["path", "target", "replacement"],
        properties: {
          path: { type: "string", description: "文件路径" },
          target: { type: "string", description: "要替换的精确原文本" },
          replacement: { type: "string", description: "替换后的新文本" },
          replace_all: { type: "boolean", description: "是否替换全部匹配项，默认 false" }
        }
      }
    }
  },
  run_command: {
    type: "function",
    function: {
      name: "run_command",
      description: "在工作区目录下执行 PowerShell/Shell 命令（用于运行测试、检查或构建）。",
      parameters: {
        type: "object",
        required: ["command"],
        properties: {
          command: { type: "string", description: "要执行的命令" },
          timeout_ms: { type: "number", description: "超时毫秒数（上限 120000）" }
        }
      }
    }
  }
};

export function getWorkerToolSchemas(mode = "edit") {
  const names = ["list_dir", "read_file", "search_files"];
  if (mode === "edit" || mode === "full") {
    names.push("write_file", "edit_file");
  }
  if (mode === "full") {
    names.push("run_command");
  }
  return names.map((n) => ALL_TOOL_DEFS[n]);
}

export async function runWorkerTool({ name, args, cwd, mode, workerConfig, tracker, allowedPaths = [], snapshotManager = null, readonlyPaths = [], signal = null }) {
  const allowOutside = Boolean(workerConfig?.allowOutsideWorkspace);
  const allowSensitive = Boolean(workerConfig?.allowSensitiveFiles);
  const allowed = new Set(getWorkerToolSchemas(mode).map((t) => t.function.name));
  if (!allowed.has(name)) {
    throw new Error(`当前模式 (${mode}) 不允许调用工具：${name}`);
  }
  switch (name) {
    case "list_dir":
      return execListDir(cwd, args || {}, allowOutside);
    case "read_file":
      return execReadFile(cwd, args || {}, allowOutside, tracker, allowSensitive);
    case "search_files":
      return execSearchFiles(cwd, args || {}, allowOutside, allowSensitive);
    case "write_file":
      return execWriteFile(cwd, args || {}, allowOutside, tracker, allowedPaths, snapshotManager, readonlyPaths);
    case "edit_file":
      return execEditFile(cwd, args || {}, allowOutside, tracker, allowedPaths, snapshotManager, readonlyPaths);
    case "run_command":
      return execRunCommand(cwd, args || {}, workerConfig?.commandTimeoutMs || 60000, { allowedPaths, readonlyPaths, tracker, signal });
    default:
      throw new Error(`未知工具：${name}`);
  }
}
