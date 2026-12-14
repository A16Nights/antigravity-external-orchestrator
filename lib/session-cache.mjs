import fs from "node:fs";
import path from "node:path";
import { sha256File, normalizeAllowedPaths } from "./guard-snapshot.mjs";
import { writeJsonAtomic, readJsonSafe } from "./fs-atomic.mjs";

export const DEFAULT_RESUME_TTL_SEC = 900; // 15 分钟
export const MAX_CACHED_SESSIONS = 10;

const MODE_RANK = { readonly: 1, edit: 2, full: 3 };

const safeReadJson = (filePath, fallback = null) => readJsonSafe(filePath, fallback);
const atomicWriteJson = (filePath, data) => writeJsonAtomic(filePath, data);

function sessionsDir(dataDir) {
  return path.join(dataDir, "sessions");
}

function sessionFilePath(dataDir, runId) {
  return path.join(sessionsDir(dataDir), `${runId}.json`);
}

export function pruneExpiredSessions(dataDir, maxKeep = MAX_CACHED_SESSIONS) {
  try {
    const dir = sessionsDir(dataDir);
    if (!fs.existsSync(dir)) return;
    const now = Date.now();
    const valid = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const full = path.join(dir, name);
      const data = safeReadJson(full, null);
      if (!data || !data.lastActiveAt || now - data.lastActiveAt > (data.ttlMs || DEFAULT_RESUME_TTL_SEC * 1000)) {
        try { fs.unlinkSync(full); } catch {}
        continue;
      }
      valid.push({ full, lastActiveAt: Number(data.lastActiveAt) || 0 });
    }
    valid.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    for (const extra of valid.slice(maxKeep)) {
      try { fs.unlinkSync(extra.full); } catch {}
    }
  } catch {}
}

export function saveRunSession(dataDir, session) {
  if (!dataDir || !session?.runId) return false;
  try {
    pruneExpiredSessions(dataDir, MAX_CACHED_SESSIONS - 1);
    const ttlSec = Math.max(60, Math.min(7200, Number(session.ttlSec) || DEFAULT_RESUME_TTL_SEC));
    const record = {
      runId: String(session.runId),
      profile: String(session.profile || "default"),
      profileLabel: String(session.profileLabel || ""),
      cwd: path.resolve(session.cwd),
      mode: String(session.mode || "edit"),
      reasoningEffort: String(session.reasoningEffort || ""),
      allowedPaths: normalizeAllowedPaths(session.allowedPaths),
      lastProviderId: String(session.lastProviderId || ""),
      lastModel: String(session.lastModel || ""),
      messages: Array.isArray(session.messages) ? session.messages : [],
      fileFingerprints: session.fileFingerprints && typeof session.fileFingerprints === "object"
        ? session.fileFingerprints
        : {},
      createdAt: Number(session.createdAt) || Date.now(),
      lastActiveAt: Date.now(),
      ttlMs: ttlSec * 1000
    };
    atomicWriteJson(sessionFilePath(dataDir, record.runId), record);
    return true;
  } catch {
    return false;
  }
}

export function loadRunSession(dataDir, runId) {
  if (!dataDir || !runId || /[\\/]/.test(String(runId))) {
    const err = new Error(`RUN_EXPIRED: 无效的续聊会话 ID (${runId})`);
    err.code = "RUN_EXPIRED";
    throw err;
  }
  pruneExpiredSessions(dataDir, MAX_CACHED_SESSIONS);
  const full = sessionFilePath(dataDir, String(runId).trim());
  const data = safeReadJson(full, null);
  if (!data) {
    const err = new Error(`RUN_EXPIRED: 会话 ${runId} 已过期或不存在（默认缓存 ${Math.round(DEFAULT_RESUME_TTL_SEC / 60)} 分钟），请按常规方式补充上下文重新派单。`);
    err.code = "RUN_EXPIRED";
    throw err;
  }
  const ttlMs = Number(data.ttlMs) || DEFAULT_RESUME_TTL_SEC * 1000;
  if (Date.now() - (Number(data.lastActiveAt) || 0) > ttlMs) {
    try { fs.unlinkSync(full); } catch {}
    const err = new Error(`RUN_EXPIRED: 会话 ${runId} 已超过续聊有效期，请按常规方式重新派单。`);
    err.code = "RUN_EXPIRED";
    throw err;
  }
  return data;
}

/**
 * 续聊安全校验：严格禁止在续聊中提权（如 readonly -> edit/full）、切换工作目录或扩大写域。
 */
export function validateResumeSecurity(session, requestedOpts = {}) {
  if (requestedOpts.cwd) {
    const reqCwd = path.resolve(String(requestedOpts.cwd));
    const origCwd = path.resolve(String(session.cwd));
    const same = process.platform === "win32"
      ? reqCwd.toLowerCase() === origCwd.toLowerCase()
      : reqCwd === origCwd;
    if (!same) {
      throw new Error(`RESUME_SECURITY_BLOCKED: 续聊禁止切换工作目录（原目录 ${origCwd}，请求 ${reqCwd}），请新开一次派单。`);
    }
  }

  if (requestedOpts.mode && MODE_RANK[requestedOpts.mode] && MODE_RANK[session.mode]) {
    if (MODE_RANK[requestedOpts.mode] > MODE_RANK[session.mode]) {
      throw new Error(`RESUME_SECURITY_BLOCKED: 续聊禁止提权（原权限 ${session.mode}，请求 ${requestedOpts.mode}），需要更高权限请新开一次派单。`);
    }
  }

  const origAllowed = normalizeAllowedPaths(session.allowedPaths);
  if (Array.isArray(requestedOpts.allowedPaths) && requestedOpts.allowedPaths.length > 0) {
    const reqAllowed = normalizeAllowedPaths(requestedOpts.allowedPaths);
    if (origAllowed.length > 0) {
      const origSet = new Set(origAllowed.map((p) => (process.platform === "win32" ? p.toLowerCase() : p)));
      for (const p of reqAllowed) {
        const key = process.platform === "win32" ? p.toLowerCase() : p;
        if (!origSet.has(key)) {
          throw new Error(`RESUME_SECURITY_BLOCKED: 续聊禁止扩大 allowedPaths 写域（新增了 ${p}），需要扩大写域请新开一次派单。`);
        }
      }
    }
  }
}

/**
 * 文件漂移检测：比对上次会话记录的 sha256 与当前磁盘状态，找出外部已修改或删除的文件。
 */
export function detectDriftedFiles(cwd, fileFingerprints) {
  if (!fileFingerprints || typeof fileFingerprints !== "object") return [];
  const drifted = [];
  for (const [relPath, oldHash] of Object.entries(fileFingerprints)) {
    if (!relPath || !oldHash) continue;
    const abs = path.isAbsolute(relPath) ? relPath : path.resolve(cwd, relPath);
    const curHash = sha256File(abs);
    if (curHash === null) {
      drifted.push({ path: relPath, reason: "deleted" });
    } else if (curHash !== oldHash) {
      drifted.push({ path: relPath, reason: "modified" });
    }
  }
  return drifted;
}

/**
 * 推理模型判定：优先读取显式 isReasoningModel 标记，否则按模型名正则识别。
 */
export const REASONING_MODEL_RE = /reasoner|r1|thinking|\bo[134](?:-|$)|qwq|glm-z1|deepseek-r/i;

export function isReasoningModel(model, explicitFlag) {
  if (typeof explicitFlag === "boolean") return explicitFlag;
  return REASONING_MODEL_RE.test(String(model || ""));
}

/**
 * 跨渠道容灾消息清洗：
 * 当切到不同渠道或非推理模型时，剥离历史 assistant 消息中的厂商专有字段（如 reasoning_content）。
 */
export function sanitizeMessagesForProvider(messages, targetProviderId, targetModel, lastProviderId, lastModel, { isReasoningModel: explicitReasoning } = {}) {
  if (!Array.isArray(messages)) return [];
  const sameProvider = Boolean(targetProviderId && lastProviderId && targetProviderId === lastProviderId);
  const sameModel = Boolean(targetModel && lastModel && targetModel === lastModel);
  const targetIsReasoner = isReasoningModel(targetModel, explicitReasoning);
  const keepReasoning = sameProvider && sameModel && targetIsReasoner;

  return messages.map((m) => {
    if (!m || typeof m !== "object") return m;
    if (m.role !== "assistant") return m;
    if (keepReasoning) return m;
    if (!("reasoning_content" in m) && !("thinking" in m) && !("reasoning" in m)) return m;
    const clean = { ...m };
    delete clean.reasoning_content;
    delete clean.thinking;
    delete clean.reasoning;
    return clean;
  });
}

/**
 * 续聊上下文折叠：只保留最近 keepRecentToolMsgs 条完整工具输出，
 * 更早的大块工具返回压缩成一行占位，避免多轮 resumeRunId 线性叠加历史大文件全文。
 * 不修改入参，返回新数组。
 */
export function compactOldToolResults(messages, { keepRecentToolMsgs = 6, maxOldChars = 400 } = {}) {
  if (!Array.isArray(messages)) return [];
  const toolNameById = new Map();
  for (const m of messages) {
    if (m && m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc?.id) toolNameById.set(tc.id, tc.function?.name || "tool");
      }
    }
  }
  const toolIdx = [];
  messages.forEach((m, i) => {
    if (m && m.role === "tool") toolIdx.push(i);
  });
  const foldSet = new Set(toolIdx.slice(0, Math.max(0, toolIdx.length - keepRecentToolMsgs)));
  let folded = 0;
  const out = messages.map((m, i) => {
    if (!foldSet.has(i)) return m;
    const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
    if (content.length <= maxOldChars || content.startsWith("[已折叠历史工具输出")) return m;
    folded++;
    const name = toolNameById.get(m.tool_call_id) || "tool";
    return { ...m, content: `[已折叠历史工具输出: ${name} (${content.length} chars)，如需最新内容请重新读取]` };
  });
  return folded > 0 ? out : messages.slice();
}

export function countMessageChars(messages) {
  let n = 0;
  for (const m of messages || []) {
    if (!m) continue;
    n += typeof m.content === "string" ? m.content.length : JSON.stringify(m.content ?? "").length;
    if (Array.isArray(m.tool_calls)) n += JSON.stringify(m.tool_calls).length;
  }
  return n;
}
