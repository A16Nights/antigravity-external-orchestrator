import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { safeParseToolArgs, detectOscillationLoop, detectOverDelegatedHint } from "../lib/executor.mjs";
import { truncateHeadTail, execRunCommand, assertCommandSafe } from "../lib/worker-tools.mjs";
import { mkTmp, rmTmp, sleep, isAlive } from "./helpers.mjs";

test("safeParseToolArgs: 正常 / 围栏 / 尾逗号 / 双重编码 / 无法修复", () => {
  assert.deepEqual(safeParseToolArgs('{"a":1}'), { ok: true, value: { a: 1 }, repaired: false });
  assert.deepEqual(safeParseToolArgs(""), { ok: true, value: {}, repaired: false });
  assert.deepEqual(safeParseToolArgs({ a: 2 }).value, { a: 2 });
  const fenced = safeParseToolArgs('```json\n{"path":"a.txt","content":"x",}\n```');
  assert.equal(fenced.ok, true);
  assert.equal(fenced.repaired, true);
  assert.deepEqual(fenced.value, { path: "a.txt", content: "x" });
  assert.deepEqual(safeParseToolArgs(JSON.stringify(JSON.stringify({ b: 1 }))).value, { b: 1 });
  const bad = safeParseToolArgs('{"path": "a.txt", "content": "unterminated');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /^INVALID_TOOL_ARGS/);
  assert.equal(safeParseToolArgs("[1,2]").ok, false);
});

const call = (sig, ok, toolName = "edit_file", p = "") => ({ sig, ok, toolName, path: p });

test("detectOscillationLoop: A/B/A/B 失败振荡与同目标连续失败", () => {
  assert.equal(detectOscillationLoop([call("A", false), call("B", false), call("A", false), call("B", true)])?.type, "oscillation");
  assert.equal(detectOscillationLoop([call("A", true), call("B", true), call("A", true), call("B", true)]), null);
  assert.equal(detectOscillationLoop([call("A", false), call("B", false), call("C", false), call("A", false), call("B", false), call("C", false)])?.type, "oscillation");
  const microTweaks = [1, 2, 3, 4].map((i) => call(`s${i}`, false, "edit_file", "src/a.js"));
  assert.equal(detectOscillationLoop(microTweaks, 3)?.type, "same_target_failures");
  assert.equal(detectOscillationLoop(microTweaks.slice(0, 3), 3), null);
  // 中间成功一次会重置计数
  const reset = [call("s1", false, "edit_file", "a"), call("s2", false, "edit_file", "a"), call("s3", true, "edit_file", "a"), call("s4", false, "edit_file", "a"), call("s5", false, "edit_file", "a")];
  assert.equal(detectOscillationLoop(reset, 3), null);
});

test("truncateHeadTail: 保留尾部断言", () => {
  const log = "header\n" + "noise\n".repeat(1000) + "AssertionError: expected 1 to equal 2";
  const out = truncateHeadTail(log, 2000, 0.3);
  assert.ok(out.length < 2100);
  assert.ok(out.startsWith("header"));
  assert.ok(out.endsWith("AssertionError: expected 1 to equal 2"));
  assert.match(out, /\[省略 \d+ 字符\]/);
  assert.equal(truncateHeadTail("short", 2000), "short");
});

test("detectOverDelegatedHint: 按变更行数判定", () => {
  const base = { mode: "edit", step: 2, durationMs: 9000, createdFiles: [], modifiedFiles: ["a.js"], resumedFrom: "" };
  assert.ok(detectOverDelegatedHint({ ...base, changedLines: 3 }));
  assert.equal(detectOverDelegatedHint({ ...base, changedLines: 40 }), null);
  assert.equal(detectOverDelegatedHint({ ...base, createdFiles: ["b.js"], modifiedFiles: [], changedLines: 200 }), null);
  assert.equal(detectOverDelegatedHint({ ...base, changedLines: 3, durationMs: 3000 }), null);
  assert.equal(detectOverDelegatedHint({ ...base, changedLines: 3, resumedFrom: "r" }), null);
  assert.equal(detectOverDelegatedHint({ ...base, mode: "readonly", changedLines: 3 }), null);
  assert.ok(detectOverDelegatedHint({ ...base, changedLines: null }));
});

test("assertCommandSafe: verifyCommand 同样走高危黑名单", () => {
  assert.throws(() => assertCommandSafe("rm -rf / "), /高危/);
  assert.throws(() => assertCommandSafe("format c:"), /高危/);
  assert.doesNotThrow(() => assertCommandSafe("npm test"));
});

test("execRunCommand: 超时后强杀整棵进程树，无孤儿进程", async () => {
  const cwd = mkTmp();
  try {
    fs.writeFileSync(path.join(cwd, "hang.cjs"), `
      const { spawn } = require("child_process");
      const gc = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
      require("fs").writeFileSync("gc.pid", String(gc.pid));
      setInterval(() => {}, 1000);
    `);
    const started = Date.now();
    // CI 上 powershell 冷启动可能超过 3 秒，超时给足余量，确保孙进程已经拉起
    const res = await execRunCommand(cwd, { command: "node hang.cjs", timeout_ms: 12000 }, 12000);
    assert.equal(res.timedOut, true);
    assert.ok(Date.now() - started < 30000);
    const pidFile = path.join(cwd, "gc.pid");
    assert.ok(fs.existsSync(pidFile), "超时前 hang.cjs 应已写出孙进程 pid");
    const gcPid = Number(fs.readFileSync(pidFile, "utf8"));
    let alive = true;
    for (let i = 0; i < 30 && alive; i++) {
      alive = isAlive(gcPid);
      if (alive) await sleep(200);
    }
    if (alive) {
      try { process.kill(gcPid, "SIGKILL"); } catch {}
    }
    assert.equal(alive, false, "孙进程应已被一并清理");
  } finally {
    rmTmp(cwd);
  }
});

test("execRunCommand: 海量输出截断且保留尾部，内存受控", async () => {
  const cwd = mkTmp();
  try {
    fs.writeFileSync(path.join(cwd, "spam.cjs"), `
      const line = "x".repeat(200) + "\\n";
      let s = ""; for (let i = 0; i < 2000; i++) s += line;
      for (let i = 0; i < 20; i++) process.stdout.write(s);
      process.stdout.write("THE_END\\n");
    `);
    const res = await execRunCommand(cwd, { command: "node spam.cjs", timeout_ms: 60000 }, 60000);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(res.outputTruncated, true);
    assert.ok(res.outputBytes > 7 * 1000 * 1000);
    assert.ok(res.stdout.length <= 12200);
    assert.ok(res.stdout.trimEnd().endsWith("THE_END"));
  } finally {
    rmTmp(cwd);
  }
});
