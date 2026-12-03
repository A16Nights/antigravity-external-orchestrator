import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { OrchestratorStore } from "../lib/store.mjs";
import { executeWorkerTask, generateOnce, ORCHESTRATOR_PAUSED_CODE } from "../lib/executor.mjs";
import {
  syncAgentsRuleFile,
  getAgentsRuleStatus,
  STANDBY_MARKER,
  STANDBY_AGENTS_MD,
  DEFAULT_ACTIVE_AGENTS_MD
} from "../lib/rules-sync.mjs";
import { mkTmp, rmTmp } from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function runHookProcess(dataDir, stdinObj) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(REPO_ROOT, "hooks", "pre-invocation.mjs")], {
      env: { ...process.env, EXTERNAL_ORCHESTRATOR_DATA_DIR: dataDir },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => { out += c.toString("utf8"); });
    child.stderr.on("data", (c) => { err += c.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out: out.trim(), err: err.trim() }));
    child.stdin.end(JSON.stringify(stdinObj));
  });
}

function callMcpRequests(dataDir, requests) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(REPO_ROOT, "mcp-server.mjs")], {
      env: { ...process.env, EXTERNAL_ORCHESTRATOR_DATA_DIR: dataDir },
      stdio: ["pipe", "pipe", "pipe"]
    });
    const responses = new Map();
    let buf = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`MCP server timeout; stderr=${stderr}`));
    }, 10000);

    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined) {
            responses.set(msg.id, msg);
            if (responses.size >= requests.length) {
              clearTimeout(timer);
              try { child.stdin.end(); } catch {}
              resolve(requests.map((r) => responses.get(r.id)));
            }
          }
        } catch {}
      }
    });
    child.stderr.on("data", (c) => { stderr += c.toString("utf8"); });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });

    for (const r of requests) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...r }) + "\n");
    }
  });
}

test("OrchestratorStore: 总开关默认开启、兼容旧配置并持久化保留", () => {
  const dir = mkTmp();
  try {
    const store = new OrchestratorStore(dir);
    assert.equal(store.isMasterEnabled(), true);

    // 模拟旧版本无 worker.enabled 字段的 config.json
    const legacy = store.readRawConfig();
    delete legacy.worker.enabled;
    store.saveRawConfig(legacy);
    assert.equal(store.isMasterEnabled(), true);

    // 关闭总开关后，修改其他 worker 配置不应意外覆盖 enabled=false
    store.setMasterEnabled(false);
    assert.equal(store.isMasterEnabled(), false);
    store.updateRoutingAndSettings({ worker: { defaultMaxSteps: 20, perTurnReinforce: true } });
    assert.equal(store.isMasterEnabled(), false);
    assert.equal(store.getPublicConfig().worker.defaultMaxSteps, 20);

    // 重新开启
    store.setMasterEnabled(true);
    assert.equal(store.isMasterEnabled(), true);
  } finally {
    rmTmp(dir);
  }
});

test("rules-sync: 休眠备份与无损恢复，幂等且缺省回退默认规则", () => {
  const dir = mkTmp();
  try {
    const rulesPath = path.join(dir, "rules", "AGENTS.md");
    const dataDir = path.join(dir, "data");
    fs.mkdirSync(path.dirname(rulesPath), { recursive: true });
    const customRule = "# 自定义规则\n\n保持原有内容不丢失。\n";
    fs.writeFileSync(rulesPath, customRule, "utf8");

    // 已是 active 状态时开启，不改写文件
    const r0 = syncAgentsRuleFile(true, { rulesPath, dataDir });
    assert.equal(r0.ok, true);
    assert.equal(r0.changed, false);
    assert.equal(r0.mode, "active");

    // 切入休眠：备份原文并写入占位注释
    const r1 = syncAgentsRuleFile(false, { rulesPath, dataDir });
    assert.equal(r1.ok, true);
    assert.equal(r1.changed, true);
    assert.equal(r1.mode, "standby");
    assert.equal(fs.readFileSync(rulesPath, "utf8"), STANDBY_AGENTS_MD);
    assert.equal(getAgentsRuleStatus({ rulesPath }).mode, "standby");
    assert.equal(fs.readFileSync(path.join(dataDir, "agents-rule-backup.md"), "utf8"), customRule);

    // 再次休眠：幂等不重写
    const r2 = syncAgentsRuleFile(false, { rulesPath, dataDir });
    assert.equal(r2.ok, true);
    assert.equal(r2.changed, false);

    // 唤醒恢复：从备份原样还原自定义规则
    const r3 = syncAgentsRuleFile(true, { rulesPath, dataDir });
    assert.equal(r3.ok, true);
    assert.equal(r3.changed, true);
    assert.equal(r3.mode, "active");
    assert.equal(fs.readFileSync(rulesPath, "utf8"), customRule);
    assert.equal(getAgentsRuleStatus({ rulesPath }).mode, "active");

    // 无备份且规则被置为休眠态时，唤醒应回退到内置默认规则
    fs.unlinkSync(path.join(dataDir, "agents-rule-backup.md"));
    fs.writeFileSync(rulesPath, `${STANDBY_MARKER}\n`, "utf8");
    const r4 = syncAgentsRuleFile(true, { rulesPath, dataDir });
    assert.equal(r4.ok, true);
    assert.equal(r4.changed, true);
    assert.equal(fs.readFileSync(rulesPath, "utf8"), DEFAULT_ACTIVE_AGENTS_MD);
  } finally {
    rmTmp(dir);
  }
});

test("PreInvocation Hook: 总开关休眠时对外接模型也静默跳过", async () => {
  const dir = mkTmp();
  try {
    const store = new OrchestratorStore(dir);
    store.upsertProvider({
      id: "mock",
      name: "MockWorker",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:1/v1",
      enabled: true,
      models: ["mock-1"],
      defaultModel: "mock-1"
    });
    const hookInput = {
      conversationId: "conv-master-switch-test",
      initialNumSteps: 1,
      modelName: "models/openai/mock-1--medium"
    };

    // 休眠态：即使外接模型 + perTurnReinforce=true 也返回 {}
    store.setMasterEnabled(false);
    const pausedRes = await runHookProcess(dir, hookInput);
    assert.equal(pausedRes.code, 0);
    assert.deepEqual(JSON.parse(pausedRes.out), {});

    // 唤醒态：正常注入派单提醒
    store.setMasterEnabled(true);
    const activeRes = await runHookProcess(dir, { ...hookInput, initialNumSteps: 2 });
    assert.equal(activeRes.code, 0);
    const parsed = JSON.parse(activeRes.out);
    assert.ok(Array.isArray(parsed.injectSteps) && parsed.injectSteps.length === 1);
    assert.match(parsed.injectSteps[0].systemMessage.systemMessage, /苍蓝协奏台/);
  } finally {
    rmTmp(dir);
  }
});

test("Executor: 总开关休眠时 executeWorkerTask / generateOnce 零外部调用拦截，ignoreMasterSwitch 可放行", async () => {
  const dir = mkTmp();
  const work = mkTmp();
  let hitCount = 0;
  const mockServer = http.createServer((req, res) => {
    hitCount += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      id: "chatcmpl-test",
      choices: [{ index: 0, message: { role: "assistant", content: "playground-ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
    }));
  });
  await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
  const port = mockServer.address().port;

  try {
    const store = new OrchestratorStore(dir);
    store.upsertProvider({
      id: "mock",
      name: "Mock",
      protocol: "openai",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "sk-test",
      enabled: true,
      models: ["m1"],
      defaultModel: "m1"
    });
    store.updateRoutingAndSettings({
      routing: { defaultProfile: "default", profiles: { default: { primary: "mock:m1", fallbacks: [] } } },
      worker: { enabled: false }
    });

    const execRes = await executeWorkerTask(store, { task: "修改文件", cwd: work, mode: "edit" });
    assert.equal(execRes.paused, true);
    assert.equal(execRes.skipped, true);
    assert.equal(execRes.code, ORCHESTRATOR_PAUSED_CODE);
    assert.equal(hitCount, 0);
    assert.equal(store.listRuns().length, 0);

    const genRes = await generateOnce(store, { prompt: "写一段总结" });
    assert.equal(genRes.paused, true);
    assert.equal(genRes.skipped, true);
    assert.equal(genRes.code, ORCHESTRATOR_PAUSED_CODE);
    assert.equal(hitCount, 0);
    assert.equal(store.listRuns().length, 0);

    // 控制台在线试跑传 ignoreMasterSwitch: true 时仍可测试连通性
    const playRes = await generateOnce(store, { prompt: "hello", ignoreMasterSwitch: true });
    assert.equal(playRes.text, "playground-ok");
    assert.equal(hitCount, 1);
  } finally {
    mockServer.close();
    rmTmp(dir);
    rmTmp(work);
  }
});

test("MCP Server: 休眠态下 worker_list_models 标明 paused，派单工具温和返回 ORCHESTRATOR_PAUSED", async () => {
  const dir = mkTmp();
  const work = mkTmp();
  try {
    const store = new OrchestratorStore(dir);
    store.setMasterEnabled(false);

    const [listResp, execResp, genResp] = await callMcpRequests(dir, [
      { id: 1, method: "tools/call", params: { name: "worker_list_models", arguments: {} } },
      { id: 2, method: "tools/call", params: { name: "worker_execute", arguments: { task: "测试", cwd: work } } },
      { id: 3, method: "tools/call", params: { name: "worker_generate", arguments: { prompt: "测试" } } }
    ]);

    assert.equal(listResp.result.isError, false);
    assert.equal(listResp.result.structuredContent.masterEnabled, false);
    assert.equal(listResp.result.structuredContent.status, "paused");

    assert.equal(execResp.result.isError, false);
    assert.equal(execResp.result.structuredContent.paused, true);
    assert.equal(execResp.result.structuredContent.code, ORCHESTRATOR_PAUSED_CODE);

    assert.equal(genResp.result.isError, false);
    assert.equal(genResp.result.structuredContent.paused, true);
    assert.equal(genResp.result.structuredContent.code, ORCHESTRATOR_PAUSED_CODE);
  } finally {
    rmTmp(dir);
    rmTmp(work);
  }
});

test("MCP Server: 休眠态下传入 ignoreMasterSwitch: true 依然被强制拦截（零外部请求）", async () => {
  const dir = mkTmp();
  const work = mkTmp();
  let hitCount = 0;
  const mockServer = http.createServer((req, res) => {
    hitCount += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      id: "chatcmpl-bypass",
      choices: [{ index: 0, message: { role: "assistant", content: "should-not-run" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    }));
  });
  await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
  const port = mockServer.address().port;

  try {
    const store = new OrchestratorStore(dir);
    store.upsertProvider({
      id: "mock",
      name: "Mock",
      protocol: "openai",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "sk-test",
      enabled: true,
      models: ["m1"],
      defaultModel: "m1"
    });
    store.updateRoutingAndSettings({
      routing: { defaultProfile: "default", profiles: { default: { primary: "mock:m1", fallbacks: [] } } },
      worker: { enabled: false }
    });

    const [execResp, genResp] = await callMcpRequests(dir, [
      { id: 10, method: "tools/call", params: { name: "worker_execute", arguments: { task: "尝试绕过", cwd: work, ignoreMasterSwitch: true } } },
      { id: 11, method: "tools/call", params: { name: "worker_generate", arguments: { prompt: "尝试绕过", ignoreMasterSwitch: true } } }
    ]);

    assert.equal(execResp.result.isError, false);
    assert.equal(execResp.result.structuredContent.paused, true);
    assert.equal(execResp.result.structuredContent.code, ORCHESTRATOR_PAUSED_CODE);

    assert.equal(genResp.result.isError, false);
    assert.equal(genResp.result.structuredContent.paused, true);
    assert.equal(genResp.result.structuredContent.code, ORCHESTRATOR_PAUSED_CODE);
    assert.equal(hitCount, 0);
  } finally {
    mockServer.close();
    rmTmp(dir);
    rmTmp(work);
  }
});

test("rules-sync: 仓库 rules/AGENTS.md 与 DEFAULT_ACTIVE_AGENTS_MD 保持一致且支持环境变量覆盖路径", () => {
  const repoRulesPath = path.join(REPO_ROOT, "rules", "AGENTS.md");
  const raw = fs.readFileSync(repoRulesPath, "utf8").replace(/\r\n/g, "\n");
  if (!raw.trim().startsWith(STANDBY_MARKER)) {
    assert.equal(raw, DEFAULT_ACTIVE_AGENTS_MD.replace(/\r\n/g, "\n"));
  }

  const dir = mkTmp();
  const prevEnv = process.env.EXTERNAL_ORCHESTRATOR_RULES_PATH;
  try {
    const customRules = path.join(dir, "custom-rules", "AGENTS.md");
    fs.mkdirSync(path.dirname(customRules), { recursive: true });
    fs.writeFileSync(customRules, "# custom\n", "utf8");
    process.env.EXTERNAL_ORCHESTRATOR_RULES_PATH = customRules;

    const st = getAgentsRuleStatus();
    assert.equal(st.path, customRules);
    assert.equal(st.mode, "active");

    const r = syncAgentsRuleFile(false, { dataDir: dir });
    assert.equal(r.ok, true);
    assert.equal(r.path, customRules);
    assert.equal(getAgentsRuleStatus().mode, "standby");
  } finally {
    if (prevEnv === undefined) {
      delete process.env.EXTERNAL_ORCHESTRATOR_RULES_PATH;
    } else {
      process.env.EXTERNAL_ORCHESTRATOR_RULES_PATH = prevEnv;
    }
    rmTmp(dir);
  }
});
