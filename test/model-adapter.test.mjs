import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveModelFamily,
  applyModelAdapterToSystem,
  applyModelAdapterToMessages,
  clearModelAdapterCache
} from "../lib/model-adapter.mjs";

function makeTempAdaptersDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ext-orch-adapters-"));
  fs.writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify({ enabled: true, disabledFamilies: [], extraRules: [{ match: "custom-foxtail", family: "deepseek" }] }),
    "utf8"
  );
  fs.writeFileSync(path.join(dir, "deepseek.md"), "严禁鱼八股。", "utf8");
  fs.writeFileSync(path.join(dir, "openai.md"), "严禁美式客服腔。", "utf8");
  return dir;
}

test("resolveModelFamily maps major families and ignores native gemini", () => {
  assert.equal(resolveModelFamily("trae/deepseek-v4.1-flash"), "deepseek");
  assert.equal(resolveModelFamily("codearts/glm-5.3"), "glm");
  assert.equal(resolveModelFamily("lobsterai/kimi-k3.1-pro"), "kimi");
  assert.equal(resolveModelFamily("minimax/MiniMax-M3.1-Flash"), "minimax");
  assert.equal(resolveModelFamily("qodercn/qmodel_38max"), "qwen");
  assert.equal(resolveModelFamily("workbuddy/hy4flash-free"), "hunyuan");
  assert.equal(resolveModelFamily("gpt-5.2"), "openai");
  assert.equal(resolveModelFamily("claude-sonnet-4"), "claude");
  assert.equal(resolveModelFamily("gemini-2.5-pro"), "");
});

test("applyModelAdapterToMessages injects idempotently without mutating original messages", () => {
  clearModelAdapterCache();
  const dir = makeTempAdaptersDir();
  try {
    const orig = [
      { role: "system", content: "Base system." },
      { role: "user", content: "Hello" }
    ];
    const adaptedDs = applyModelAdapterToMessages(orig, "trae/deepseek-v4.1-flash", { dir });
    assert.equal(orig[0].content, "Base system.");
    assert.ok(adaptedDs[0].content.includes("[model-adapter:deepseek]"));
    assert.ok(adaptedDs[0].content.includes("严禁鱼八股。"));

    // Idempotent on second pass
    const adaptedAgain = applyModelAdapterToMessages(adaptedDs, "trae/deepseek-v4.1-flash", { dir });
    assert.equal(adaptedAgain[0].content, adaptedDs[0].content);

    // Fallback candidate with different model gets its own family adapter cleanly
    const adaptedGpt = applyModelAdapterToMessages(orig, "gpt-5.2", { dir });
    assert.ok(adaptedGpt[0].content.includes("[model-adapter:openai]"));
    assert.ok(!adaptedGpt[0].content.includes("严禁鱼八股。"));

    // Extra rule mapping works
    const adaptedCustom = applyModelAdapterToSystem("Sys", "my-custom-foxtail-v1", { dir });
    assert.ok(adaptedCustom.includes("[model-adapter:deepseek]"));

    // Respects disabledFamilies
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ enabled: true, disabledFamilies: ["deepseek"], extraRules: [] }),
      "utf8"
    );
    clearModelAdapterCache();
    const skipped = applyModelAdapterToSystem("Sys", "deepseek-chat", { dir });
    assert.equal(skipped, "Sys");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
