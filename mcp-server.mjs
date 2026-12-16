#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";
import { OrchestratorStore } from "./lib/store.mjs";
import { testProvider } from "./lib/llm-client.mjs";
import {
  executeWorkerTask,
  generateOnce,
  dispatchWorkerTaskBackground,
  dispatchGenerateBackground
} from "./lib/executor.mjs";
import { BackgroundRunManager } from "./lib/background-runs.mjs";
import {
  RUN_CARD_URI,
  buildInlineRunCardHtml
} from "./lib/progress-ui.mjs";
import {
  getSidebarToolDefinition,
  getSidebarResourceDefinition,
  getSidebarResourceUri,
  handleSidebarToolCall,
  buildSidebarResourceReadResult
} from "./lib/sidebar-nav.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function readPluginVersion() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, "plugin.json"), "utf8"));
    return String(raw?.version || "1.8.0");
  } catch {
    return "1.8.0";
  }
}
const PLUGIN_VERSION = readPluginVersion();
const store = new OrchestratorStore();
const bgRuns = new BackgroundRunManager({
  pendingFile: path.join(store.dataDir, "bg-uncollected.json")
});

const TOOLS = [
  {
    name: "worker_list_models",
    description: "列出已配置的外部模型渠道（密钥已脱敏）、可用模型、角色路由配置、断路器实时状态以及控制台链接。",
    inputSchema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "worker_execute",
    description: "将多步代码编写、文件阅读/修改、文本批处理或命令检查任务委派给外部执行手模型（如 DeepSeek / OpenAI 兼容渠道），自动完成多步工具调用并返回改动摘要。反委派边界：单文件 15 行以内的极小微调、强依赖当前对话隐式上下文的修改、或一步即可直接回答的小问题请由主规划手直接完成，勿过度外派。",
    inputSchema: {
      type: "object",
      required: ["task", "cwd"],
      properties: {
        task: { type: "string", description: "清晰具体的执行指令与完成标准（续聊时直接写追问或纠偏指令）" },
        cwd: { type: "string", description: "工作目录绝对路径，执行手工具被限制在此目录内（除非全局允许越界）" },
        profile: { type: "string", description: "路由角色名（如 default / coder / fast / reasoner），省略则用默认角色" },
        provider: { type: "string", description: "可选：显式指定渠道 ID（会优先尝试该渠道，失败再按路由 fallback）" },
        model: { type: "string", description: "可选：显式指定模型 ID" },
        reasoningEffort: {
          type: "string",
          enum: ["default", "none", "minimal", "low", "medium", "high", "xhigh"],
          description: "可选：思考档位（默认 default 不覆盖，跟随角色/模型配置；可选 none / minimal / low / medium / high / xhigh）"
        },
        mode: { type: "string", enum: ["readonly", "edit", "full"], description: "工具权限：readonly 仅只读探索；edit 可读写改文件；full 额外允许执行终端命令" },
        contextFiles: { type: "array", items: { type: "string" }, description: "可选：最多 5 个相对 cwd 的文件路径，预加载给执行手作为起始上下文" },
        maxSteps: { type: "number", description: "可选：最大工具循环步数（默认 28，上限受 config.worker.maxStepsLimit 限制，默认上限 60）" },
        systemHint: { type: "string", description: "可选：主规划手给执行手的额外约束提示" },
        resumeRunId: { type: "string", description: "可选：传入近期派单的 runId（默认 15 分钟内有效）无缝续聊并保留上下文与缓存；严格继承原权限与写域，禁止提权" },
        allowedPaths: { type: "array", items: { type: "string" }, description: "可选：相对 cwd 的写域白名单 Glob（如 ['src/auth/**', 'tests/auth.test.js']），仅限制写操作、不限制读取" },
        verifyCommand: { type: "string", description: "可选：执行后自检门禁命令（如 'node --check index.js' 或 'npm test'），改完文件后由沙箱自动执行，失败则喂回报错让外部模型自修" },
        maxFixRounds: { type: "number", description: "可选：配合 verifyCommand 使用的最大自动修复轮次（默认 1，上限 3）" },
        background: { type: "boolean", description: "可选：设为 true 时在后台异步启动执行手并立即返回 runId（毫秒返回，不阻塞主脑；可同轮并发派发多个独立子代理，并彻底规避 3 分钟 MCP 超时）。派发后主脑可立即继续工作，稍后用 worker_wait 回收结果。默认 false（同步等待）。" }
      }
    },
    _meta: {
      ui: { resourceUri: RUN_CARD_URI }
    }
  },
  {
    name: "worker_generate",
    description: "使用外部模型执行单轮快速文本/代码生成、总结、翻译或分析（不读写本地文件系统）。",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: { type: "string", description: "用户输入内容" },
        system: { type: "string", description: "可选系统提示词" },
        profile: { type: "string", description: "可选路由角色名" },
        provider: { type: "string", description: "可选指定渠道 ID" },
        model: { type: "string", description: "可选指定模型 ID" },
        reasoningEffort: {
          type: "string",
          enum: ["default", "none", "minimal", "low", "medium", "high", "xhigh"],
          description: "可选思考档位（默认 default 不覆盖，跟随角色/模型配置；可选 none / minimal / low / medium / high / xhigh）"
        },
        temperature: { type: "number", description: "可选温度参数" },
        maxTokens: { type: "number", description: "可选最大输出 token 数" },
        background: { type: "boolean", description: "可选：设为 true 时在后台异步启动并立即返回 runId，可与其他任务并发执行，稍后用 worker_wait 回收结果。默认 false。" }
      }
    },
    _meta: {
      ui: { resourceUri: RUN_CARD_URI }
    }
  },
  {
    name: "worker_cancel",
    description: "主动中止后台派单，或清理已完成但不再需要收取的提醒。",
    inputSchema: {
      type: "object",
      properties: {
        runIds: { type: "array", items: { type: "string" }, minItems: 1 },
        reason: { type: "string" }
      },
      required: ["runIds"],
      additionalProperties: false
    }
  },
  {
    name: "worker_wait",
    description: "等待并回收一个或多个后台派发任务（background: true）的执行结果。支持 mode='any'（任一完成即返回先验收）或 mode='all'（全部完成返回）；超时不报错，直接返回已完成结果与仍在跑任务的实时步数与进度。",
    inputSchema: {
      type: "object",
      required: ["runIds"],
      properties: {
        runIds: {
          type: "array",
          items: { type: "string" },
          description: "需要等待或查询的后台任务 runId 列表（可传 1 个或多个）"
        },
        mode: {
          type: "string",
          enum: ["all", "any"],
          description: "等待策略：all=等全部结束或超时（默认）；any=任意一个完成即刻返回，便于流式验收"
        },
        timeoutSec: {
          type: "number",
          description: "本次最多等待秒数（默认 30，范围 0~120，0 表示立即返回当前快照不阻塞）；超时不报错"
        },
        includeTrace: {
          type: "boolean",
          description: "可选：是否在结果中包含完整工具调用轨迹 trace（默认 false 以节省上下文）"
        }
      }
    }
  },
  {
    name: "worker_test_provider",
    description: "测试指定外部模型渠道的连通性与响应延迟。",
    inputSchema: {
      type: "object",
      required: ["provider"],
      properties: {
        provider: { type: "string", description: "渠道 ID（如 deepseek / local-gateway）" },
        model: { type: "string", description: "可选：测试用的特定模型 ID" }
      }
    }
  },
  {
    name: "worker_history",
    description: "查看外部执行手的近期任务记录列表，或根据 runId 查看某次执行的完整工具调用轨迹与摘要。",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "返回最近几条记录（默认 15）" },
        runId: { type: "string", description: "可选：传入特定 runId 获取完整详细记录" }
      }
    }
  },
  {
    name: "worker_progress_api",
    description: "苍蓝协奏实时进度 UI 内部接口（仅对 MCP App 可见）。",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["list", "detail"] },
        payload: { type: "object" }
      }
    },
    _meta: {
      ui: { visibility: ["app"] }
    }
  }
];

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function sendResponse(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  send({ jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
}

async function dispatchTool(name, args = {}) {
  switch (name) {
    case "worker_list_models": {
      const cfg = store.getPublicConfig();
      const masterEnabled = cfg.worker?.enabled !== false;
      return {
        ...cfg,
        masterEnabled,
        status: masterEnabled ? "active" : "paused",
        ...(masterEnabled
          ? {}
          : {
              notice: "苍蓝协奏台总开关当前已关闭（休眠模式），外部执行手派单已暂停，请由主脑直接完成当前任务。"
            }),
        breakerStates: store.getBreakerStates(),
        activeBackgroundRuns: bgRuns.listActive(),
        configPath: store.configPath,
        sidecarLink: "[苍蓝协奏台](sidecar://external-orchestrator/console/)"
      };
    }
    case "worker_execute":
      if (args.background === true) {
        return dispatchWorkerTaskBackground(store, bgRuns, { ...args, ignoreMasterSwitch: false });
      }
      return await executeWorkerTask(store, { ...args, ignoreMasterSwitch: false });
    case "worker_generate":
      if (args.background === true) {
        return dispatchGenerateBackground(store, bgRuns, { ...args, ignoreMasterSwitch: false });
      }
      return await generateOnce(store, { ...args, ignoreMasterSwitch: false });
    case "worker_cancel":
      return bgRuns.cancel(store, args);
    case "worker_wait":
      return await bgRuns.wait(store, args);
    case "worker_test_provider":
      return await testProvider(store, args.provider, args.model);
    case "worker_history":
      if (args.runId) {
        const run = store.getRun(args.runId);
        if (!run) throw new Error(`未找到运行记录：${args.runId}`);
        return run;
      }
      return {
        runs: store.listRuns(args.limit || 15)
      };
    case "worker_progress_api": {
      const action = args.action || "list";
      const payload = args.payload || {};
      if (action === "list") {
        return { runs: store.listProgressRuns(payload.limit || 20) };
      }
      if (action === "detail") {
        const runId = String(payload.runId || "");
        return { run: runId ? store.getProgressRunDetail(runId) : null };
      }
      throw new Error(`Unsupported worker_progress_api action: ${action}`);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handleLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (id === undefined || id === null) {
    return;
  }
  try {
    switch (method) {
      case "initialize":
        sendResponse(id, {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "external-orchestrator", version: PLUGIN_VERSION }
        });
        break;
      case "ping":
        sendResponse(id, {});
        break;
      case "tools/list": {
        const sbTool = getSidebarToolDefinition("external-orchestrator");
        sendResponse(id, { tools: sbTool ? [...TOOLS, sbTool] : TOOLS });
        break;
      }
      case "resources/list": {
        const sbRes = getSidebarResourceDefinition("external-orchestrator");
        sendResponse(id, {
          resources: [
            {
              uri: RUN_CARD_URI,
              name: "Azure Orchestrator Run Card",
              mimeType: "text/html;profile=mcp-app",
              _meta: { ui: { prefersBorder: false } }
            },
            ...(sbRes ? [sbRes] : [])
          ]
        });
        break;
      }
      case "resources/read": {
        const uri = params?.uri;
        if (uri === RUN_CARD_URI) {
          const snapshot = { runs: store.listProgressRuns(10) };
          sendResponse(id, {
            contents: [{ uri: RUN_CARD_URI, mimeType: "text/html;profile=mcp-app", text: buildInlineRunCardHtml(snapshot) }]
          });
        } else if (uri === getSidebarResourceUri("external-orchestrator")) {
          sendResponse(id, buildSidebarResourceReadResult("external-orchestrator"));
        } else {
          sendError(id, -32602, `Unknown resource: ${uri}`);
        }
        break;
      }
      case "tools/call": {
        const toolName = params?.name;
        if (toolName === "open_external_orchestrator_ui") {
          sendResponse(id, handleSidebarToolCall("external-orchestrator"));
          break;
        }
        const toolArgs = params?.arguments || {};
        try {
          const result = await dispatchTool(toolName, toolArgs);
          if (["worker_execute", "worker_generate", "worker_list_models"].includes(toolName)) {
            const pending = bgRuns.listUncollected();
            if (pending.length) result.uncollectedCompletedRuns = pending;
          }
          sendResponse(id, {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            structuredContent: result,
            isError: false
          });
        } catch (err) {
          sendResponse(id, {
            content: [{ type: "text", text: `Error (${toolName}): ${err?.message || String(err)}` }],
            isError: true
          });
        }
        break;
      }
      default:
        sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    sendError(id, -32603, "Internal error", String(err));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  handleLine(line).catch((err) => {
    process.stderr.write(`[external-orchestrator mcp] unhandled error: ${err?.stack || err}\n`);
  });
});
