import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { writeJsonAtomic, readJsonSafe } from "../lib/fs-atomic.mjs";
import { redactSecrets, isSensitiveFilePath, redactEnvContent } from "../lib/redact.mjs";
import { OrchestratorStore } from "../lib/store.mjs";
import { mkTmp, rmTmp } from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fsAtomicUrl = pathToFileURL(path.resolve(__dirname, "../lib/fs-atomic.mjs")).href;

function runWriter(file, workerId, times) {
  const code = `
    import { writeJsonAtomic } from ${JSON.stringify(fsAtomicUrl)};
    for (let i = 0; i < ${times}; i++) {
      writeJsonAtomic(${JSON.stringify(file)}, { workerId: ${workerId}, i, pad: "x".repeat(20000) });
    }
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (c) => { err += c; });
    child.on("close", (exitCode) => (exitCode === 0 ? resolve() : reject(new Error(`writer ${workerId} exit ${exitCode}: ${err}`))));
  });
}

test("writeJsonAtomic: 多进程并发写入同一文件后 JSON 完整且无残留 .tmp", async () => {
  const dir = mkTmp();
  try {
    const file = path.join(dir, "state.json");
    await Promise.all([1, 2, 3, 4].map((id) => runWriter(file, id, 20)));
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(data.i, 19);
    assert.equal(data.pad.length, 20000);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);
  } finally {
    rmTmp(dir);
  }
});

test("readJsonSafe: 损坏 / 空文件自动备份为 .corrupt.*.bak 并返回 fallback", () => {
  const dir = mkTmp();
  try {
    const file = path.join(dir, "broken.json");
    fs.writeFileSync(file, '{"a": 1, "b": ');
    assert.deepEqual(readJsonSafe(file, { fallback: true }), { fallback: true });
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.readdirSync(dir).filter((n) => /^broken\.json\.corrupt\.\d+\.bak$/.test(n)).length, 1);

    const empty = path.join(dir, "empty.json");
    fs.writeFileSync(empty, "");
    assert.equal(readJsonSafe(empty, null), null);
    assert.equal(fs.readdirSync(dir).some((n) => n.startsWith("empty.json.corrupt.")), true);

    // 不存在的文件：直接返回 fallback，不产生备份
    assert.equal(readJsonSafe(path.join(dir, "missing.json"), 42), 42);

    writeJsonAtomic(file, { ok: 1 });
    assert.deepEqual(readJsonSafe(file, null), { ok: 1 });
  } finally {
    rmTmp(dir);
  }
});

test("OrchestratorStore: config.json 损坏时备份后降级启动，不崩溃", () => {
  const dir = mkTmp();
  try {
    fs.writeFileSync(path.join(dir, "config.json"), "{ not json");
    const store = new OrchestratorStore(dir);
    const cfg = store.readRawConfig();
    assert.ok(Array.isArray(cfg.providers));
    assert.equal(fs.readdirSync(dir).some((n) => n.startsWith("config.json.corrupt.")), true);
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")));
  } finally {
    rmTmp(dir);
  }
});

test("redactSecrets: 常见凭证格式脱敏，普通源码不误伤", () => {
  const fakeOpenAI = "sk-proj-" + "a1B2c3D4e5F6g7H8i9J0kLmN";
  const fakeGh = "ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789";
  const fakeAws = "AKIA" + "ABCDEFGHIJKLMNOP";
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY-----";
  const input = [
    `OPENAI=${fakeOpenAI}`,
    `token: ${fakeGh}`,
    `aws ${fakeAws}`,
    "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456",
    pem,
    "const token = getToken();"
  ].join("\n");
  const out = redactSecrets(input);
  assert.ok(!out.includes(fakeOpenAI));
  assert.ok(!out.includes(fakeGh));
  assert.ok(!out.includes(fakeAws));
  assert.ok(!out.includes("abcdefghijklmnopqrstuvwxyz123456"));
  assert.ok(!out.includes("MIIEow"));
  assert.ok(out.includes("const token = getToken();"));
  assert.ok(out.includes("[REDACTED"));
});

test("isSensitiveFilePath / redactEnvContent", () => {
  for (const p of [".env", "config/.env.local", "certs/server.pem", "a/b/private.key", "id_rsa", "id_ed25519", "store.p12"]) {
    assert.equal(isSensitiveFilePath(p), true, p);
  }
  for (const p of [".env.example", ".env.sample", "id_rsa.pub", "src/env.js", "README.md", "keys.json"]) {
    assert.equal(isSensitiveFilePath(p), false, p);
  }
  const env = "# comment\nAPI_KEY=abc123\nexport DB_URL = postgres://x\nEMPTY=\n";
  const red = redactEnvContent(env);
  assert.ok(red.includes("API_KEY=[REDACTED]"));
  assert.ok(red.includes("export DB_URL = [REDACTED]"));
  assert.ok(red.includes("# comment"));
  assert.ok(red.includes("EMPTY="));
  assert.ok(!red.includes("abc123"));
});
