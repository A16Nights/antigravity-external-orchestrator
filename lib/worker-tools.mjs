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

function globToRegex(pattern) {
  let p = String(pattern || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!p) return null;
  const hasSlash = p.includes("/");
  let out = "";
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === "*") {
      if (p[i + 1] === "*") {
        if (p[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "{") {
      const close = p.indexOf("}", i + 1);
      if (close > i + 1) {
        const parts = p
          .slice(i + 1, close)
          .split(",")
          .map((s) => s.trim().replace(/[.+^$|()[\]\\]/g, "\\$&"))
          .filter(Boolean);
        if (parts.length > 0) {
          out += `(?:${parts.join("|")})`;
          i = close;
          continue;
        }
      }
      out += "\\{";
    } else if (/[.+^$|()[\]\\]/.test(ch)) {
      out += "\\" + ch;
    } else {
      out += ch;
    }
  }
  const re = new RegExp(`^${out}$`, "i");
  return { re, hasSlash };
}

function execListDir(cwd, args, allowOutside) {
  const rawPath = String(args.path || ".").trim();
  const safeInputPath = !rawPath || rawPath === "<no value>" ? "." : rawPath;
  const targetDir = resolveSafePath(cwd, safeInputPath, allowOutside);
  if (!fs.existsSync(targetDir)) throw new Error(`目录不存在：${safeInputPath}`);
  const stat = fs.statSync(targetDir);
  if (!stat.isDirectory()) throw new Error(`目标不是目录：${safeInputPath}`);

  const patternStr = typeof args.pattern === "string" ? args.pattern.trim() : "";
  const matcher = patternStr ? globToRegex(patternStr) : null;
  const maxDepth = matcher
    ? Math.max(1, Math.min(8, Number(args.max_depth) || 6))
    : Math.max(1, Math.min(4, Number(args.max_depth) || 2));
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
      const relFromTarget = path.relative(targetDir, full).replace(/\\/g, "/");
      if (item.isDirectory()) {
        if (!matcher) {
          entries.push({ path: rel + "/", type: "dir" });
        }
        if (depth < maxDepth) walk(full, depth + 1);
      } else {
        if (matcher) {
          const hit = matcher.hasSlash
            ? (matcher.re.test(relFromTarget) || matcher.re.test(rel.replace(/\\/g, "/")))
            : (matcher.re.test(item.name) || matcher.re.test(relFromTarget));
          if (!hit) continue;
        }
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
    ...(patternStr ? { pattern: patternStr } : {}),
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
      description: "列出工作区或子目录下的文件和文件夹（自动跳过 node_modules 和 .git）；传 pattern 时按通配符查找文件。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "相对 cwd 的目录路径，默认 '.'" },
          max_depth: { type: "number", description: "递归深度（常规 1-4 默认 2；传 pattern 时上限 8 默认 6）" },
          pattern: { type: "string", description: "可选文件名或路径通配符（如 '**/*.cs' 或 '*Learner*.cs'）" }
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

const CANONICAL_TOOLS = new Set(Object.keys(ALL_TOOL_DEFS));

const WRAPPER_TOOL_NAMES = new Set([
  "deferexecutetool",
  "run_mcp",
  "exec_tools",
  "call_mcp",
  "mcp_call"
]);

const TOOL_ALIAS_MAP = {
  // read_file
  read: "read_file",
  readfile: "read_file",
  read_file_content: "read_file",
  viewfile: "read_file",
  view_file: "read_file",
  viewfiles: "read_file",
  view_files: "read_file",
  cat: "read_file",
  // edit_file
  edit: "edit_file",
  editfile: "edit_file",
  searchreplace: "edit_file",
  search_replace: "edit_file",
  strreplace: "edit_file",
  str_replace: "edit_file",
  str_replace_editor: "edit_file",
  replace_file_content: "edit_file",
  // write_file
  write: "write_file",
  writefile: "write_file",
  createfile: "write_file",
  create_file: "write_file",
  write_to_file: "write_file",
  // list_dir
  ls: "list_dir",
  listdir: "list_dir",
  listfiles: "list_dir",
  list_files: "list_dir",
  find_by_name: "list_dir",
  glob: "list_dir",
  findfiles: "list_dir",
  find_files: "list_dir",
  // search_files
  grep: "search_files",
  ripgrep: "search_files",
  grep_search: "search_files",
  searchfiles: "search_files",
  search_code: "search_files",
  search: "search_files",
  // run_command
  shell: "run_command",
  bash: "run_command",
  runcommand: "run_command",
  exec: "run_command",
  exec_command: "run_command",
  terminal: "run_command"
};

function pickFirstDefined(obj, keys) {
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null && obj[k] !== "") {
      return obj[k];
    }
  }
  return undefined;
}

function cleanSyntheticPath(val, fallbackEmpty = "") {
  if (typeof val !== "string") return val;
  let s = val.trim();
  if (!s || s === "<no value>") return fallbackEmpty;
  s = s.replace(/^<no value>[\\/]+/i, "");
  return s || fallbackEmpty;
}

function parseExtensionsHint(raw) {
  if (Array.isArray(raw)) {
    const cleaned = raw
      .map((e) => String(e || "").trim().toLowerCase())
      .filter(Boolean)
      .map((e) => (e.startsWith(".") ? e : `.${e}`));
    return cleaned.length ? cleaned : undefined;
  }
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const s = raw.trim();
  // e.g. "*.cs", "**/*.{ts,js}", "cs", ".py"
  const braceMatch = s.match(/\*?\.\{([^}]+)\}$/);
  if (braceMatch) {
    const list = braceMatch[1]
      .split(",")
      .map((x) => x.trim().toLowerCase())
      .filter((x) => /^[a-z0-9]+$/.test(x))
      .map((x) => `.${x}`);
    return list.length ? list : undefined;
  }
  const singleMatch = s.match(/(?:^|[*/])\*?\.([a-z0-9]+)$/i);
  if (singleMatch) return [`.${singleMatch[1].toLowerCase()}`];
  if (/^[a-z0-9]{1,8}$/i.test(s)) return [`.${s.toLowerCase()}`];
  return undefined;
}

function parseMaybeObject(val) {
  if (!val) return null;
  if (typeof val === "object" && !Array.isArray(val)) return { ...val };
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

function adaptToolArgs(canonicalName, sourceAliasLower, rawArgs) {
  const src = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? { ...rawArgs } : {};
  const out = { ...src };

  if (canonicalName === "read_file") {
    let p = pickFirstDefined(src, ["path", "file_path", "filePath", "filepath", "file", "target_file", "TargetFile"]);
    if (!p && Array.isArray(src.files) && src.files.length > 0) {
      const first = src.files[0];
      p = typeof first === "string" ? first : first?.path || first?.file_path;
    }
    if (!p && Array.isArray(src.paths) && src.paths.length > 0 && typeof src.paths[0] === "string") {
      p = src.paths[0];
    }
    if (p !== undefined) out.path = cleanSyntheticPath(String(p), "");
    const start = pickFirstDefined(src, ["start_line", "startLine", "offset", "line_start", "StartLine"]);
    if (start !== undefined && out.start_line === undefined) {
      const n = Number(start);
      if (Number.isFinite(n) && n >= 1) out.start_line = n;
    }
    const end = pickFirstDefined(src, ["end_line", "endLine", "line_end", "EndLine"]);
    if (end !== undefined && out.end_line === undefined) {
      const n = Number(end);
      if (Number.isFinite(n) && n >= 1) out.end_line = n;
    } else if (out.end_line === undefined && src.limit !== undefined) {
      const lim = Number(src.limit);
      const base = Number(out.start_line) || 1;
      if (Number.isFinite(lim) && lim > 0) out.end_line = base + lim - 1;
    }
    return out;
  }

  if (canonicalName === "edit_file") {
    const p = pickFirstDefined(src, ["path", "file_path", "filePath", "filepath", "file", "target_file", "TargetFile"]);
    if (p !== undefined) out.path = cleanSyntheticPath(String(p), "");
    if (out.target === undefined) {
      const t = pickFirstDefined(src, ["old_string", "oldString", "old_str", "old_text", "search", "TargetContent"]);
      if (t !== undefined) out.target = String(t);
    }
    if (out.replacement === undefined) {
      // replacement 允许为空字符串（用于删除文本），需用 !== undefined 判定
      for (const k of ["new_string", "newString", "new_str", "new_text", "replace", "ReplacementContent"]) {
        if (src[k] !== undefined && src[k] !== null) {
          out.replacement = String(src[k]);
          break;
        }
      }
    }
    if (out.replace_all === undefined) {
      const ra = pickFirstDefined(src, ["replaceAll", "allow_multiple", "AllowMultiple"]);
      if (ra !== undefined) out.replace_all = Boolean(ra);
    }
    return out;
  }

  if (canonicalName === "write_file") {
    const p = pickFirstDefined(src, ["path", "file_path", "filePath", "filepath", "file", "target_file", "TargetFile"]);
    if (p !== undefined) out.path = cleanSyntheticPath(String(p), "");
    if (out.content === undefined) {
      for (const k of ["file_text", "text", "code", "CodeContent"]) {
        if (src[k] !== undefined && src[k] !== null) {
          out.content = String(src[k]);
          break;
        }
      }
    }
    return out;
  }

  if (canonicalName === "list_dir") {
    const p = pickFirstDefined(src, ["path", "dir", "directory", "root", "file_path", "search_directory", "SearchDirectory"]);
    out.path = p !== undefined ? cleanSyntheticPath(String(p), ".") : ".";
    const depth = pickFirstDefined(src, ["max_depth", "maxDepth", "depth", "MaxDepth"]);
    if (depth !== undefined && out.max_depth === undefined) {
      const n = Number(depth);
      if (Number.isFinite(n) && n >= 1) out.max_depth = n;
    }
    const pat = pickFirstDefined(src, ["pattern", "glob", "file_pattern", "Pattern"]);
    if (pat !== undefined && out.pattern === undefined) {
      out.pattern = String(pat);
    }
    if ((sourceAliasLower === "glob" || sourceAliasLower === "findfiles" || sourceAliasLower === "find_files") && out.pattern === undefined && typeof src.query === "string") {
      out.pattern = src.query;
    }
    return out;
  }

  if (canonicalName === "search_files") {
    const q = pickFirstDefined(src, ["query", "pattern", "regex", "search_term", "Query", "text"]);
    if (q !== undefined && out.query === undefined) out.query = String(q);
    const p = pickFirstDefined(src, ["path", "dir", "directory", "search_path", "SearchPath"]);
    out.path = p !== undefined ? cleanSyntheticPath(String(p), ".") : ".";
    if (out.extensions === undefined) {
      const extHint = parseExtensionsHint(src.extensions ?? src.glob ?? src.include ?? src.type);
      if (extHint) out.extensions = extHint;
    }
    return out;
  }

  if (canonicalName === "run_command") {
    const cmd = pickFirstDefined(src, ["command", "cmd", "script", "CommandLine"]);
    if (cmd !== undefined && out.command === undefined) out.command = String(cmd);
    const t = pickFirstDefined(src, ["timeout_ms", "timeoutMs", "timeout"]);
    if (t !== undefined && out.timeout_ms === undefined) {
      const n = Number(t);
      if (Number.isFinite(n) && n > 0) out.timeout_ms = n;
    }
    return out;
  }

  return out;
}

/**
 * 解包上游代理工具包装层（如 Trae 的 DeferExecuteTool / run_mcp / mcp_openai_tools_*）
 * 并将常见外部 IDE 工具别名（Read/Edit/Write/Glob/Grep/LS/Shell）安全映射至协奏台标准工具与参数。
 * 不放宽任何权限：映射后的工具名仍严格受 mode / allowedPaths / readonlyPaths / 黑名单约束。
 */
export function normalizeWorkerToolCall(rawName, rawArgs) {
  const originalName = String(rawName || "").trim();
  let name = originalName;
  let args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? { ...rawArgs } : {};
  let unwrapped = false;
  let aliased = false;

  for (let i = 0; i < 3; i++) {
    const lower = name.toLowerCase();
    if (WRAPPER_TOOL_NAMES.has(lower)) {
      const innerName = pickFirstDefined(args, ["toolName", "tool_name", "name", "function_name", "tool"]);
      if (typeof innerName === "string" && innerName.trim()) {
        const innerArgs = parseMaybeObject(args.params ?? args.args ?? args.arguments ?? args.input);
        if (innerArgs) {
          args = innerArgs;
        } else {
          const rest = { ...args };
          for (const metaKey of ["toolName", "tool_name", "name", "function_name", "tool", "server_name", "serverName", "server_label"]) {
            delete rest[metaKey];
          }
          args = rest;
        }
        name = innerName.trim();
        unwrapped = true;
        continue;
      }
    }

    const openaiPrefix = name.match(/^mcp_openai_tools_(.+)$/i);
    if (openaiPrefix) {
      name = openaiPrefix[1].trim();
      unwrapped = true;
      continue;
    }

    const mcpKnownPrefix = name.match(/^mcp_[a-z0-9._-]+_(list_dir|read_file|search_files|write_file|edit_file|run_command)$/i);
    if (mcpKnownPrefix) {
      name = mcpKnownPrefix[1].toLowerCase();
      unwrapped = true;
      continue;
    }

    const nsPrefix = name.match(/^(?:functions|default_api|tools|openai_tools)[.:/](.+)$/i);
    if (nsPrefix) {
      name = nsPrefix[1].trim();
      unwrapped = true;
      continue;
    }
    break;
  }

  const lower = name.toLowerCase();
  if (CANONICAL_TOOLS.has(lower)) {
    const adaptedArgs = adaptToolArgs(lower, lower, args);
    return {
      name: lower,
      args: adaptedArgs,
      originalName,
      unwrapped,
      aliased: false
    };
  }

  const mapped = TOOL_ALIAS_MAP[lower];
  if (mapped) {
    aliased = true;
    return {
      name: mapped,
      args: adaptToolArgs(mapped, lower, args),
      originalName,
      unwrapped,
      aliased
    };
  }

  return {
    name,
    args,
    originalName,
    unwrapped,
    aliased: false
  };
}

export async function runWorkerTool({ name, args, cwd, mode, workerConfig, tracker, allowedPaths = [], snapshotManager = null, readonlyPaths = [], signal = null }) {
  const allowOutside = Boolean(workerConfig?.allowOutsideWorkspace);
  const allowSensitive = Boolean(workerConfig?.allowSensitiveFiles);
  const normalized = normalizeWorkerToolCall(name, args);
  const resolvedName = normalized.name;
  const resolvedArgs = normalized.args;
  const allowedList = getWorkerToolSchemas(mode).map((t) => t.function.name);
  const allowed = new Set(allowedList);

  if (!allowed.has(resolvedName)) {
    if (CANONICAL_TOOLS.has(resolvedName)) {
      const aliasHint = normalized.originalName && normalized.originalName !== resolvedName
        ? `（由 ${normalized.originalName} 映射）`
        : "";
      throw new Error(
        `当前模式 (${mode}) 未开放工具 "${resolvedName}"${aliasHint}（并非禁用全部工具）。当前模式可正常调用的工具为：[${allowedList.join(", ")}]，请直接使用上述工具完成任务。`
      );
    }
    throw new Error(
      `未知工具名称 "${name}"（当前 ${mode} 模式并未禁用工具）。请严格仅使用以下可用工具：[${allowedList.join(", ")}]。常用对照：查目录/找文件用 list_dir，搜代码用 search_files，读文件用 read_file，改文件用 edit_file，写文件用 write_file。`
    );
  }
  switch (resolvedName) {
    case "list_dir":
      return execListDir(cwd, resolvedArgs || {}, allowOutside);
    case "read_file":
      return execReadFile(cwd, resolvedArgs || {}, allowOutside, tracker, allowSensitive);
    case "search_files":
      return execSearchFiles(cwd, resolvedArgs || {}, allowOutside, allowSensitive);
    case "write_file":
      return execWriteFile(cwd, resolvedArgs || {}, allowOutside, tracker, allowedPaths, snapshotManager, readonlyPaths);
    case "edit_file":
      return execEditFile(cwd, resolvedArgs || {}, allowOutside, tracker, allowedPaths, snapshotManager, readonlyPaths);
    case "run_command":
      return execRunCommand(cwd, resolvedArgs || {}, workerConfig?.commandTimeoutMs || 60000, { allowedPaths, readonlyPaths, tracker, signal });
    default:
      throw new Error(`未知工具名称 "${resolvedName}"。当前模式 (${mode}) 可用工具：[${allowedList.join(", ")}]`);
  }
}
