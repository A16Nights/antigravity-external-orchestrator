import os from "node:os";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";

const CACHE_TTL_MS = 10 * 60 * 1000;
const ERR_CACHE_TTL_MS = 60 * 1000;
let cached = null;

export function compareVersions(a, b) {
  function parseSemver(v) {
    const raw = String(v || "").trim().replace(/^v/i, "").split("+", 1)[0];
    const dashIdx = raw.indexOf("-");
    const core = dashIdx >= 0 ? raw.slice(0, dashIdx) : raw;
    const pre = dashIdx >= 0 ? raw.slice(dashIdx + 1).trim() : "";
    const parts = core.split(".").map((n) => {
      const num = Number.parseInt(n, 10);
      return Number.isFinite(num) && num >= 0 ? num : 0;
    });
    return {
      nums: [parts[0] || 0, parts[1] || 0, parts[2] || 0],
      pre
    };
  }

  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  const aIds = pa.pre.split(".");
  const bIds = pb.pre.split(".");
  const len = Math.max(aIds.length, bIds.length);
  for (let i = 0; i < len; i++) {
    if (i >= aIds.length) return -1;
    if (i >= bIds.length) return 1;
    const x = aIds[i];
    const y = bIds[i];
    if (x === y) continue;
    const xn = /^\d+$/.test(x) ? Number(x) : null;
    const yn = /^\d+$/.test(y) ? Number(y) : null;
    if (xn !== null && yn !== null) return xn > yn ? 1 : -1;
    if (xn !== null) return -1;
    if (yn !== null) return 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

export function readPluginVersion(pluginRoot) {
  try {
    const pj = JSON.parse(fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8"));
    return String(pj.version || "0.0.0").trim();
  } catch {
    return "0.0.0";
  }
}

export function detectInstallMethod(pluginRoot) {
  return fs.existsSync(path.join(pluginRoot, ".git")) ? "git" : "archive";
}

function clearUpdateCache() {
  cached = null;
}

function fetchWithTimeout(url, options, fetchFn) {
  // 超时也要覆盖读取 JSON 正文的阶段。
  return (fetchFn ?? fetch)(url, { ...options, signal: AbortSignal.timeout(5500) });
}

async function fetchLatestViaRedirect(repo, fetchFn) {
  const res = await fetchWithTimeout(
    `https://github.com/${repo}/releases/latest`,
    {
      method: "HEAD",
      redirect: "follow",
      headers: { "User-Agent": "antigravity-plugin-updater" }
    },
    fetchFn
  );
  if (!res.ok) return null;
  const finalUrl = res.url || "";
  const m = finalUrl.match(/\/releases\/tag\/([^/?#]+)/i);
  if (!m) return null;
  const tag = decodeURIComponent(m[1]).trim();
  const latestVersion = tag.replace(/^v/i, "");
  return {
    latestVersion,
    releaseUrl: finalUrl,
    releaseTag: tag,
    releaseName: tag,
    publishedAt: ""
  };
}

export async function checkGithubUpdate({ pluginRoot, repo, force = false, selfUpdateSupported = false, fetchFn = null }) {
  const capabilities = { installMethod: detectInstallMethod(pluginRoot), canSelfUpdate: Boolean(selfUpdateSupported) };
  const currentVersion = readPluginVersion(pluginRoot);
  const now = Date.now();
  if (!force && cached && cached.repo === repo) {
    const ttl = cached.data.ok ? CACHE_TTL_MS : ERR_CACHE_TTL_MS;
    if (now - cached.checkedAt < ttl) {
      return {
        ...cached.data,
        ...capabilities,
        currentVersion,
        hasUpdate: cached.data.ok ? compareVersions(cached.data.latestVersion, currentVersion) > 0 : false,
        fromCache: true
      };
    }
  }

  try {
    // 优先走网页 releases/latest 重定向（无 GitHub API 匿名限流），失败再以独立超时回退 API
    let info = null;
    try {
      info = await fetchLatestViaRedirect(repo, fetchFn);
    } catch {}

    if (!info) {
      const res = await fetchWithTimeout(
        `https://api.github.com/repos/${repo}/releases/latest`,
        {
          headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": `antigravity-plugin-updater/${currentVersion}`
          }
        },
        fetchFn
      );
      if (!res.ok) {
        const failData = {
          ok: false,
          currentVersion,
          latestVersion: currentVersion,
          hasUpdate: false,
          releaseUrl: `https://github.com/${repo}/releases`,
          httpStatus: res.status,
          error: `HTTP ${res.status}`,
          checkedAt: now
        };
        cached = { repo, checkedAt: now, data: failData };
        return { ...failData, ...capabilities };
      }
      const json = await res.json();
      const tag = String(json.tag_name || "").trim();
      if (!tag) throw new Error("GitHub Release 缺少 tag_name");
      info = {
        latestVersion: tag.replace(/^v/i, ""),
        releaseUrl: json.html_url || `https://github.com/${repo}/releases`,
        releaseTag: tag,
        releaseName: json.name || tag,
        publishedAt: json.published_at || ""
      };
    }

    const data = {
      ok: true,
      currentVersion,
      latestVersion: info.latestVersion,
      hasUpdate: compareVersions(info.latestVersion, currentVersion) > 0,
      releaseUrl: info.releaseUrl,
      releaseTag: info.releaseTag,
      releaseName: info.releaseName,
      publishedAt: info.publishedAt,
      checkedAt: now
    };
    cached = { repo, checkedAt: now, data };
    return { ...data, ...capabilities };
  } catch (err) {
    const failData = {
      ok: false,
      currentVersion,
      latestVersion: currentVersion,
      hasUpdate: false,
      releaseUrl: `https://github.com/${repo}/releases`,
      error: ["AbortError", "TimeoutError"].includes(err?.name) ? "请求超时" : String(err?.message || err),
      checkedAt: now
    };
    cached = { repo, checkedAt: now, data: failData };
    return { ...failData, ...capabilities };
  }
}

export async function backupFilesBeforeUpdate({ files = [], backupBaseDir = "", label = "pre-update", beforeBackup = null }) {
  if (typeof beforeBackup === "function") await beforeBackup();
  const result = { ok: true, backupDir: "", copiedFiles: [] };
  if (!backupBaseDir) return result;
  const sources = new Set();
  for (const file of files) {
    if (!file || !fs.statSync(file, { throwIfNoEntry: false })) continue;
    sources.add(file);
    if (/\.(sqlite|db)$/i.test(file)) {
      for (const suffix of ["-wal", "-shm"]) {
        if (fs.statSync(file + suffix, { throwIfNoEntry: false })) sources.add(file + suffix);
      }
    }
  }
  if (!sources.size) return result;
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  const prefix = label.replace(/[^a-z0-9._-]/gi, "_") + "-" + stamp;
  fs.mkdirSync(backupBaseDir, { recursive: true });
  for (;;) {
    result.backupDir = path.join(backupBaseDir, `${prefix}-${randomBytes(2).toString("hex")}`);
    try {
      fs.mkdirSync(result.backupDir, { mode: 0o700 });
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
  }
  for (const source of sources) {
    const name = path.basename(source);
    try {
      fs.copyFileSync(source, path.join(result.backupDir, name), fs.constants.COPYFILE_EXCL);
      result.copiedFiles.push(name);
    } catch (err) {
      throw new Error(`备份 ${name} 失败：${err.message}`, { cause: err });
    }
  }
  return result;
}

const MAX_ZIP = 80 * 1024 * 1024;
async function downloadArchive(repo, info, fetchFn) {
  const ref = encodeURIComponent(info.releaseTag);
  const opts = { redirect: "follow", signal: AbortSignal.timeout(45000) };
  let res = await fetchFn(`https://codeload.github.com/${repo}/zip/refs/tags/${ref}`, opts);
  if (res.status === 404) {
    await res.body?.cancel?.();
    res = await fetchFn(`https://github.com/${repo}/archive/refs/tags/${ref}.zip`, opts);
  }
  if (!res.ok || Number(res.headers?.get?.("content-length")) > MAX_ZIP) {
    await res.body?.cancel?.();
    throw new Error(res.ok ? "更新包超过 80MB" : `下载更新包失败：HTTP ${res.status}`);
  }
  const chunks = [];
  let size = 0;
  const stream = res.body?.[Symbol.asyncIterator] ? res.body : [Buffer.from(await res.arrayBuffer())];
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_ZIP) throw new Error("更新包超过 80MB");
    chunks.push(chunk);
  }
  const zip = Buffer.concat(chunks, size);
  if (size < 4 || zip.readUInt32BE(0) !== 0x504b0304) throw new Error("更新包不是有效的 ZIP 文件");
  return zip;
}

const protectedNames = new Set([".git", "node_modules", ".env", "data"]);
function planCopies(source, target, relative = "", plan = []) {
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const key = entry.name.toLowerCase();
    if (protectedNames.has(key) || key.startsWith(".backup")) continue;
    const src = path.join(source, entry.name);
    const dest = path.join(target, entry.name);
    const rel = path.join(relative, entry.name);
    const existing = fs.lstatSync(dest, { throwIfNoEntry: false });
    if ((!entry.isDirectory() && !entry.isFile()) || existing?.isSymbolicLink() ||
        (existing && (entry.isDirectory() ? !existing.isDirectory() : !existing.isFile() || existing.nlink > 1))) {
      throw new Error(`更新包路径不安全或类型冲突：${rel}`);
    }
    if (entry.isDirectory()) planCopies(src, dest, rel, plan);
    else plan.push({ src, dest, rel });
  }
  return plan;
}

// 在插件所在卷暂存新文件，逐项替换。失败时逆序恢复，清单始终最后写入。
function replaceFiles(pluginRoot, plan) {
  const staging = fs.mkdtempSync(path.join(pluginRoot, ".backup-update-"));
  const applied = [];
  let keepBackup = false;
  let current;
  try {
    for (const item of plan) {
      current = item;
      const existing = fs.statSync(item.dest, { throwIfNoEntry: false });
      // 未变化的文件无需替换，避免对正在运行的相同二进制文件申请写权限。
      if (existing && existing.size === fs.statSync(item.src).size &&
          fs.readFileSync(item.src).equals(fs.readFileSync(item.dest))) continue;
      const staged = path.join(staging, "new", item.rel);
      const previous = path.join(staging, "old", item.rel);
      fs.mkdirSync(path.dirname(staged), { recursive: true });
      fs.copyFileSync(item.src, staged);
      fs.mkdirSync(path.dirname(item.dest), { recursive: true });
      if (existing) {
        fs.mkdirSync(path.dirname(previous), { recursive: true });
        fs.renameSync(item.dest, previous);
      }
      applied.push({ dest: item.dest, previous: existing ? previous : null });
      fs.renameSync(staged, item.dest);
    }
  } catch (err) {
    for (const { dest, previous } of applied.reverse()) {
      try {
        if (previous) fs.renameSync(previous, dest);
        else fs.rmSync(dest, { force: true });
      } catch {
        keepBackup = true;
      }
    }
    const hint = keepBackup ? "部分文件未能恢复，请检查备份目录 " + staging : "已回滚本次文件改动";
    throw new Error(`更新 ${current.rel} 失败：${err.message}。${hint}`, { cause: err });
  } finally {
    if (!keepBackup) fs.rmSync(staging, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function installArchive(pluginRoot, zip, run, latestVersion) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-update-"));
  try {
    const zipPath = path.join(temp, "update.zip");
    const extractDir = path.join(temp, "out");
    fs.writeFileSync(zipPath, zip);
    if (process.platform === "win32") {
      await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "Expand-Archive -LiteralPath $env:AGY_ZIP -DestinationPath $env:AGY_OUT -Force"], {
        env: { ...process.env, AGY_ZIP: zipPath, AGY_OUT: extractDir }, timeout: 45000
      });
    } else {
      await run("unzip", ["-oq", zipPath, "-d", extractDir], { timeout: 45000 });
    }
    const top = fs.readdirSync(extractDir, { withFileTypes: true });
    const root = top.length === 1 && top[0].isDirectory() ? path.join(extractDir, top[0].name) : extractDir;
    const plan = planCopies(root, pluginRoot);
    const manifest = plan.find(item => item.rel === "plugin.json");
    if (!manifest) throw new Error("更新包缺少 plugin.json");
    const next = JSON.parse(fs.readFileSync(manifest.src, "utf8"));
    if (typeof next?.version !== "string" || !next.version.trim()) throw new Error("更新包 plugin.json 版本无效");
    if (next.version.trim().replace(/^v/i, "") !== latestVersion) {
      throw new Error(`更新包版本 ${next.version} 与目标版本 ${latestVersion} 不匹配`);
    }
    if (fs.existsSync(manifest.dest)) {
      const current = JSON.parse(fs.readFileSync(manifest.dest, "utf8"));
      if (current.name != null && next.name !== current.name) throw new Error("更新包 plugin.json 的 name 与当前插件名称不匹配");
    }
    replaceFiles(pluginRoot, [...plan.filter(item => item !== manifest), manifest]);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

const inFlightUpdates = new Map();
const execAsync = promisify(execFile);
export async function applyPluginUpdate({ pluginRoot, repo, backupFiles = [], backupBaseDir = "",
  beforeBackup = null, allowDirtyGit = false, force = false, execFileFn = null, fetchFn = null }) {
  const root = path.resolve(pluginRoot);
  if (inFlightUpdates.has(root)) return { ok: false, code: "UPDATE_IN_PROGRESS", error: "当前已有更新任务正在执行，请稍候" };
  if (typeof repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.split("/").some(s => s === "." || s === "..")) {
    return { ok: false, code: "INVALID_REPO", error: "无效的仓库标识" };
  }
  inFlightUpdates.set(root, true);
  try {
    const info = await checkGithubUpdate({ pluginRoot, repo, force: true, selfUpdateSupported: true, fetchFn });
    if (!info.ok) return { ok: false, code: "CHECK_FAILED", error: info.error || "无法连接 GitHub 检查最新版本" };
    const { installMethod: method, currentVersion, latestVersion } = info;
    if (!force && !info.hasUpdate) {
      return { ok: true, updated: false, alreadyLatest: true, currentVersion, latestVersion, method, message: "当前已是最新版本 v" + currentVersion };
    }
    let backup;
    try {
      backup = await backupFilesBeforeUpdate({ files: backupFiles, backupBaseDir, label: "pre-update-v" + currentVersion, beforeBackup });
    } catch (err) {
      return { ok: false, code: "BACKUP_FAILED", error: "更新前备份失败：" + (err.message || err) };
    }
    const { backupDir, copiedFiles: copiedBackups } = backup;
    const run = !execFileFn ? execAsync : execFileFn.length >= 4 ? promisify(execFileFn) : execFileFn;
    try {
      if (method === "git") {
        const git = (...args) => run("git", ["-C", root, ...args], { timeout: 45000 });
        const status = await git("status", "--porcelain");
        const output = String(status.stdout ?? status);
        if (output.trim() && !allowDirtyGit) {
          return { ok: false, code: "DIRTY_WORKTREE", method, dirtyFiles: output.split(/\r?\n/).filter(Boolean).slice(0, 10), backupDir,
            error: "检测到插件目录存在未提交的本地修改，为防止覆盖已中止自动更新。请先提交/暂存本地修改，或手动执行 git pull。" };
        }
        await git("pull", "--ff-only");
      } else {
        const zip = await downloadArchive(repo, info, fetchFn ?? fetch);
        await installArchive(root, zip, run, latestVersion);
      }
    } catch (err) {
      return { ok: false, code: method === "git" ? "GIT_PULL_FAILED" : "ARCHIVE_UPDATE_FAILED", method, backupDir, error: String(err.stderr || err.message || err) };
    }
    clearUpdateCache();
    const newVersion = readPluginVersion(root);
    if (method === "git" && compareVersions(newVersion, latestVersion) < 0) {
      return { ok: false, code: "VERSION_NOT_REACHED", method, backupDir, newVersion, latestVersion,
        error: `git pull 后仍为 v${newVersion}，未达到 v${latestVersion}，请检查当前分支与上游设置` };
    }
    const message = `已更新至 v${newVersion}，请重启或重载侧栏生效`;
    return { ok: true, updated: true, method, previousVersion: currentVersion, newVersion, latestVersion,
      backupDir, copiedBackups, skippedLockedFiles: [], needsRestart: true, message };
  } finally {
    inFlightUpdates.delete(root);
  }
}
