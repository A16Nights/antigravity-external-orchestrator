---
name: external-orchestrator
description: >-
  Delegate multi-step coding, file editing, command execution, or fast text generation
  tasks to user-configured external LLM APIs (DeepSeek, OpenAI, Anthropic, OpenRouter,
  local gateways, Ollama) with automatic fallback chains and circuit breakers to save
  primary model tokens. Use proactively whenever coding, researching files, or generating
  text, or when configuring/testing/inspecting external worker models and runs.
---

# 苍蓝协奏台 · External Orchestrator

本插件让 Antigravity 作为**主规划手（Orchestrator）**只做轻量规划、任务拆解与最终抽查验收，并主动通过 MCP 工具把耗费大量 Token 的具体执行工作（代码编写、多文件读取调研、命令排查、长文本生成）派发给外部高性价比模型（如 DeepSeek、本地聚合网关或其他 OpenAI/Anthropic 兼容 API），最大限度节省主脑 Token 额度与上下文窗口。

## 控制台面板与配置路径
- 右侧可视化面板：`[苍蓝协奏台](sidecar://external-orchestrator/console/)`（Antigravity 2.35.1+ 回复含该链接会自动弹开侧栏，仅在用户需要查看或配置渠道时输出）
- 持久化配置文件：`~/.gemini/external-orchestrator/config.json`（不同设备自动解析各自用户目录）
- 所有 MCP 工具返回均已自动脱敏，不会暴露明文 API Key；如需修改密钥请引导至控制台 UI 或配置文件。

## 可用 MCP 工具（`external-orchestrator`）
1. `worker_list_models`：查看已配置的渠道、模型列表、角色路由（`default` / `coder` / `fast` / `reasoner`）及断路器状态。
2. `worker_execute(task, cwd, profile?, provider?, model?, reasoningEffort?, mode?, contextFiles?, maxSteps?, systemHint?, resumeRunId?, allowedPaths?, verifyCommand?, maxFixRounds?, background?)`：
   - 派发需要多步读/写/改文件或跑命令的执行任务。
   - `background`：设为 `true` 时在后台异步启动并立即返回 `runId`（毫秒返回，不阻塞主脑，可同轮并发派发多个写域不重叠的子代理，并彻底规避 3 分钟 MCP 超时）；派发后主脑可立即继续工作，稍后用 `worker_wait` 回收结果。
   - `reasoningEffort`：可选思考档位（默认 `default` 不覆盖，按「单次调用 > 角色 > 单模型 > 渠道默认 > 原生默认不传参」解析；可选 `none` / `minimal` / `low` / `medium` / `high` / `xhigh`）。
   - `mode`：`readonly`（只读探索）、`edit`（默认，可创建/编辑文件）、`full`（额外允许运行终端命令）。
   - `resumeRunId`：复核发现小问题时传上次 `runId` 续聊（默认 15 分钟有效，继承原权限与写域，禁止提权，自动检测文件漂移）。
   - `allowedPaths`：写域 Glob 白名单，仅限制写操作；越界写入回报在 `blockedWrites`。
   - `verifyCommand` / `maxFixRounds`：改完自动跑验证命令，失败喂回外部模型自修（默认 1 轮）。
   - 执行完成后会返回 `createdFiles`、`modifiedFiles`、`blockedWrites`、`snapshotAvailable`、`verifyResult`、`steps`、`usage`、`summary` 和执行轨迹；改砸了可在控制台一键回滚本次派单（文件之后又被改过时会先列出冲突让你确认）。
   - 状态 `loop_stopped` 表示触发了死循环 / 振荡早停，需主脑接手或调整指令。
   - 可选项目配置：仓库根 `.external-orchestrator.json` 可预设 `defaultVerifyCommand`、`readonlyPaths`、`preferredProfiles`；密钥类文件默认不可读，工具输出自动脱敏。
3. `worker_generate(prompt, system?, profile?, provider?, model?, reasoningEffort?, temperature?, maxTokens?, background?)`：单轮生成、翻译、总结或文本处理（不触碰文件系统；支持 `background: true` 后台并发）。
4. `worker_wait(runIds, mode?, timeoutSec?, includeTrace?)`：等待并回收一个或多个后台任务的结果。`mode: "any"` 任一完成即返回便于流式验收，`mode: "all"` 等全部完成；超时（默认 30s，上限 120s）不报错，返回已完成结果与仍在跑任务的实时步数和当前动作。
5. `worker_cancel(runIds)`：主动中断指定后台任务的外部 API 请求，释放写域锁与并发槽位。主动取消不计入渠道断路器的失败次数。
6. `worker_test_provider(provider, model?)`：测试指定渠道的连通性与延迟。
7. `worker_history(limit?, runId?)`：查看历史运行概要或单次任务的完整轨迹。

## 主规划手主动调度流程（重要）
1. **主动识别可外包任务**：遇到多文件改动、批量编辑、样板代码编写、大范围只读调研、长文本生成/翻译时，主动规划并派单，不必等用户点名；单文件 15 行内微调、强依赖当前对话隐式上下文的修改、简单问答和高危不可逆操作由主脑直接完成。
2. **先规划再派单**：明确目标、涉及文件和完成标准，再调用 `worker_execute` / `worker_generate`；若当前设备尚无就绪渠道则自动降级由主脑自行完成。
3. **明确范围与最小权限**：优先使用 `readonly` 或 `edit`，仅在确实需要跑测试/构建命令时传 `mode: "full"`。
4. **主脑必须复核验收**：拿到 `worker_execute` 返回后，按需抽查关键改动文件或复验结果，再向用户汇报最终结论。
