import fs from "node:fs";
import path from "node:path";
import { normalizeAllowedPaths } from "./guard-snapshot.mjs";

export const PROJECT_CONFIG_FILE = ".external-orchestrator.json";

/**
 * 查找项目级轻量配置：从 cwd 向上找到最近的 Git 仓库根为止；不在 Git 仓库内则只看 cwd 本身。
 * 文件不存在时零开销返回 null；内容非法时返回 { error }，绝不改动用户的文件。
 */
export function findProjectConfigPath(cwd) {
  const start = path.resolve(String(cwd || "."));
  const chain = [];
  let dir = start;
  let gitRoot = "";
  for (let i = 0; i < 25; i++) {
    chain.push(dir);
    if (fs.existsSync(path.join(dir, ".git"))) {
      gitRoot = dir;
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const candidates = gitRoot ? chain : [start];
  for (const d of candidates) {
    const p = path.join(d, PROJECT_CONFIG_FILE);
    if (fs.existsSync(p)) return p;
  }
  return "";
}

export function loadProjectConfig(cwd) {
  const file = findProjectConfigPath(cwd);
  if (!file) return null;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    return { path: file, error: `项目配置解析失败，已忽略：${err?.message || err}` };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { path: file, error: "项目配置必须是 JSON 对象，已忽略" };
  }
  const preferredProfiles = {};
  if (raw.preferredProfiles && typeof raw.preferredProfiles === "object" && !Array.isArray(raw.preferredProfiles)) {
    for (const [k, v] of Object.entries(raw.preferredProfiles)) {
      const key = String(k || "").trim();
      const val = String(v || "").trim();
      if (key && val) preferredProfiles[key] = val;
    }
  }
  return {
    path: file,
    defaultVerifyCommand: typeof raw.defaultVerifyCommand === "string" ? raw.defaultVerifyCommand.trim() : "",
    readonlyPaths: normalizeAllowedPaths(Array.isArray(raw.readonlyPaths) ? raw.readonlyPaths : []),
    preferredProfiles
  };
}
