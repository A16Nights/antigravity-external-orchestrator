import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function mkTmp(prefix = "eo-test-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function rmTmp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {}
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return err.code === "EPERM";
  }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const rp = stat.lastIndexOf(")");
      if (rp > 0) {
        const state = stat.slice(rp + 2, rp + 3);
        if (state === "Z" || state === "X") return false;
      }
    } catch {}
  }
  return true;
}
