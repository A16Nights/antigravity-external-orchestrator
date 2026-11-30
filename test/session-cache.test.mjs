import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  saveRunSession,
  loadRunSession,
  validateResumeSecurity,
  detectDriftedFiles,
  sanitizeMessagesForProvider,
  compactOldToolResults,
  isReasoningModel
} from "../lib/session-cache.mjs";
import { sha256Text } from "../lib/guard-snapshot.mjs";
import { mkTmp, rmTmp } from "./helpers.mjs";

test("saveRunSession / loadRunSession: TTL 过期抛 RUN_EXPIRED", () => {
  const dataDir = mkTmp();
  try {
    assert.equal(saveRunSession(dataDir, { runId: "r1", cwd: dataDir, mode: "edit", messages: [{ role: "user", content: "hi" }] }), true);
    assert.equal(loadRunSession(dataDir, "r1").messages.length, 1);

    const file = path.join(dataDir, "sessions", "r1.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    data.lastActiveAt = Date.now() - 16 * 60 * 1000;
    fs.writeFileSync(file, JSON.stringify(data));
    assert.throws(() => loadRunSession(dataDir, "r1"), (e) => e.code === "RUN_EXPIRED");
    assert.throws(() => loadRunSession(dataDir, "../evil"), (e) => e.code === "RUN_EXPIRED");
    assert.throws(() => loadRunSession(dataDir, "nope"), (e) => e.code === "RUN_EXPIRED");
  } finally {
    rmTmp(dataDir);
  }
});

test("validateResumeSecurity: 禁止提权、切目录、扩大写域", () => {
  const base = { cwd: process.cwd(), mode: "readonly", allowedPaths: ["src/**"] };
  assert.throws(() => validateResumeSecurity(base, { mode: "edit" }), /RESUME_SECURITY_BLOCKED/);
  assert.throws(() => validateResumeSecurity(base, { cwd: path.resolve(process.cwd(), "..") }), /RESUME_SECURITY_BLOCKED/);
  assert.throws(() => validateResumeSecurity(base, { allowedPaths: ["src/**", "lib/**"] }), /RESUME_SECURITY_BLOCKED/);
  assert.doesNotThrow(() => validateResumeSecurity(base, { mode: "readonly", allowedPaths: ["src/**"], cwd: process.cwd() }));
  assert.doesNotThrow(() => validateResumeSecurity({ ...base, mode: "full" }, { mode: "edit" }));
});

test("detectDriftedFiles: 识别外部修改与删除", () => {
  const cwd = mkTmp();
  try {
    fs.writeFileSync(path.join(cwd, "a.txt"), "A");
    fs.writeFileSync(path.join(cwd, "b.txt"), "B");
    const fp = { "a.txt": sha256Text("A"), "b.txt": sha256Text("B"), "c.txt": sha256Text("C") };
    fs.writeFileSync(path.join(cwd, "b.txt"), "B2");
    const drifted = detectDriftedFiles(cwd, fp);
    assert.deepEqual(drifted, [{ path: "b.txt", reason: "modified" }, { path: "c.txt", reason: "deleted" }]);
  } finally {
    rmTmp(cwd);
  }
});

test("sanitizeMessagesForProvider: 推理模型泛化与跨模型剥离", () => {
  const msgs = [{ role: "user", content: "q" }, { role: "assistant", content: "a", reasoning_content: "think" }];
  for (const model of ["o3", "o3-mini", "qwq-32b", "deepseek-reasoner", "glm-z1-air", "deepseek-r1"]) {
    assert.equal(isReasoningModel(model), true, model);
    const kept = sanitizeMessagesForProvider(msgs, "p", model, "p", model);
    assert.equal(kept[1].reasoning_content, "think", model);
  }
  assert.equal(isReasoningModel("gpt-4o"), false);
  assert.equal(isReasoningModel("foo3"), false);
  // 跨模型 / 跨渠道剥离
  assert.equal("reasoning_content" in sanitizeMessagesForProvider(msgs, "p", "o3", "p", "qwq-32b")[1], false);
  assert.equal("reasoning_content" in sanitizeMessagesForProvider(msgs, "p2", "o3", "p", "o3")[1], false);
  // 显式标记优先
  assert.equal(sanitizeMessagesForProvider(msgs, "p", "my-model", "p", "my-model", { isReasoningModel: true })[1].reasoning_content, "think");
  assert.equal("reasoning_content" in sanitizeMessagesForProvider(msgs, "p", "o3", "p", "o3", { isReasoningModel: false })[1], false);
});

test("compactOldToolResults: 仅保留最近 6 条完整工具输出", () => {
  const msgs = [{ role: "system", content: "s" }, { role: "user", content: "u" }];
  for (let i = 0; i < 10; i++) {
    msgs.push({ role: "assistant", content: "", tool_calls: [{ id: `c${i}`, type: "function", function: { name: "read_file", arguments: "{}" } }] });
    msgs.push({ role: "tool", tool_call_id: `c${i}`, content: "x".repeat(i === 1 ? 100 : 5000) });
  }
  const out = compactOldToolResults(msgs);
  const tools = out.filter((m) => m.role === "tool");
  assert.match(tools[0].content, /^\[已折叠历史工具输出: read_file \(5000 chars\)/);
  assert.equal(tools[1].content.length, 100); // 小输出不折叠
  assert.match(tools[3].content, /已折叠/);
  for (const t of tools.slice(4)) assert.equal(t.content.length, 5000);
  assert.equal(msgs.filter((m) => m.role === "tool")[0].content.length, 5000); // 不修改入参
  assert.equal(out.length, msgs.length);
});
