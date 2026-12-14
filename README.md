<div align="center">

<p>🌐 &nbsp; <strong>简体中文</strong> &nbsp;·&nbsp; <a href="README.en.md">English</a></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-dark.svg">
  <img src="assets/readme/hero-light.svg" alt="苍蓝协奏台——外部模型调度与省流 · External Orchestrator — Multi-Model Worker Router" width="100%">
</picture>

<p>
  <a href="https://github.com/A16Nights/antigravity-external-orchestrator/releases"><img src="https://img.shields.io/github/v/release/A16Nights/antigravity-external-orchestrator?style=flat-square&label=Release&color=38bdf8&labelColor=1e293b" alt="Release"></a>
  <a href="https://github.com/A16Nights/antigravity-external-orchestrator/stargazers"><img src="https://img.shields.io/github/stars/A16Nights/antigravity-external-orchestrator?style=flat-square&label=Stars&color=f59e0b&labelColor=1e293b" alt="Stars"></a>
  <img src="https://img.shields.io/badge/Google_Antigravity-Native_Plugin-38bdf8?style=flat-square&labelColor=1e293b" alt="Antigravity">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D20.0.0-10b981?style=flat-square&labelColor=1e293b" alt="Node.js">
  <img src="https://img.shields.io/badge/Dependencies-Zero-06b6d4?style=flat-square&labelColor=1e293b" alt="Zero Deps">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-6366f1?style=flat-square&labelColor=1e293b" alt="License"></a>
</p>

<p>
  <strong>苍蓝协奏台——外部模型调度与省流 · 主脑负责轻量思考规划与最终验收，将重度读文件、写代码、跑命令与长文本生成委派给高性价比外部模型执行</strong>
</p>

<p>
  <a href="#preview">🖼️ 界面预览</a> &nbsp;·&nbsp; <a href="#features">✨ 功能全景</a> &nbsp;·&nbsp; <a href="#architecture">🧩 工作原理</a> &nbsp;·&nbsp; <a href="#installation">🚀 快速安装</a> &nbsp;·&nbsp; <a href="#mcp-tools">🧰 MCP 工具</a> &nbsp;·&nbsp; <a href="#storage">📂 数据存储</a> &nbsp;·&nbsp; <a href="#azure-suite">🌌 苍蓝全家桶</a>
</p>

</div>

面向 **Google Antigravity** 的零依赖多渠道外部模型协同调度插件。完全基于 Antigravity 官方标准的 **MCP Server + Sidecar Web UI + MCP App 内联进度卡片 + Skill + Rule + Lifecycle Hook** 架构构建，不动 `app.asar`，客户端版本升级无忧。

> [!IMPORTANT]
> **关于 Antigravity 官方 3 分钟（`180s`）MCP 超时计时器的注意事项**：
> Google Antigravity 宿主 `language_server`（Windows 下位于 `resources/bin/language_server.exe`）对单次 MCP 工具调用内置了硬编码的 **3 分钟（`3m0s` / `180s`）超时限制**（超时会直接报错 `MCP tool call to server ... timed out after 3m0s`）。
>
> - **可能遇到的问题**：当通过 `worker_execute` 委派多文件重构、大段代码编写、或附带 `verifyCommand` 自动跑测试与自修等较长链路的任务时，单次执行总耗时很容易超过 3 分钟；一旦撞上官方计时器，Antigravity 会单方面中断本次 MCP 调用并报错（即使外部执行手其实仍在后台正常推进，还可能与后续重试重叠）。
> - **三条应对路径对比**：
>   1. **保守做法（不改宿主）**：把大任务拆成多个可在 2~3 分钟内完成的子步骤分批派单，适当控制 `maxSteps`，需要接着改时使用 `resumeRunId` 分段续聊即可。
>   2. **写进规则 / 长期记忆兜底（不推荐作为主力方案）**：在 `AGENTS.md` 或记忆里写明“遇到 3 分钟超时先别立刻重跑，先调用 `worker_history` 确认外部执行手是否仍在后台运行或已写完文件”。**缺点**：满 3 分钟宿主依然会硬掐断，主脑必须额外多花几轮查状态、等收尾、重读改动；常驻规则还会每轮占用上下文，并在其他无关任务卡顿时容易诱发多余联想，对长链路编码与自修治标不治本。
>   3. **推荐：使用本仓库内置的可选 10 分钟补丁（默认零侵入，按需手动启用）**：我们已在 [`patches/`](./patches/) 目录提供了跨版本自适应补丁与一键双击脚本（支持 Windows x64 `language_server.exe`，仅原地改写 16 字节并自动备份 `.bak-mcp-timeout`，找不到唯一签名直接中止绝不盲改）：
>      - **启用 10 分钟超时**：先彻底退出 Antigravity，再双击运行 [`patches/apply-mcp-timeout-10m.bat`](./patches/apply-mcp-timeout-10m.bat)（或命令行 `node patches/patch-mcp-timeout.cjs --apply --timeout 600`，支持 60～3600 秒自定义）；
>      - **随时一键还原**：退出 Antigravity 后双击 [`patches/restore-mcp-timeout-3m.bat`](./patches/restore-mcp-timeout-3m.bat) 即可还原回官方 3 分钟超时；
>      - **💡 共用提示**：**苍蓝协奏台**与**[苍蓝星瞳](https://github.com/A16Nights/antigravity-azure-lens)**共用同一个 Antigravity 宿主补丁——**同时安装了两款插件只需在任意一个仓库里打一次补丁即可，两边（及所有其他 MCP 插件）都会同时生效，无需重复打**；每次 Antigravity 官方版本更新覆盖 `language_server.exe` 后重新双击运行一次即可。

<table>
<tr>
<td width="50%" valign="top">
<h4>🧠 主脑主动省流派单</h4>
内置 <code>rules/AGENTS.md</code> 协作铁律与 <code>external-model-guard</code> 外接模型智能提醒，自动把多文件阅读、>15 行编码、命令排查与长文本起草委派给外部模型。
</td>
<td width="50%" valign="top">
<h4>🎭 无限自定义调度角色</h4>
内置 4 大角色 + 自由新建/编辑/删除自定义角色，独立绑定中文名、默认权限模式、首选模型、容灾链与专属 System Prompt。
</td>
</tr>
<tr>
<td width="50%" valign="top">
<h4>⚡ 自动断路器与容灾链</h4>
支持 OpenAI / Anthropic 双协议及 DeepSeek <code>reasoning_content</code> 透传；连续失败或 429/5xx 自动熔断并按序切换备用模型。
</td>
<td width="50%" valign="top">
<h4>📊 全链路监控与归档箱</h4>
聊天内联进度卡片 + 控制台实时步数、工具调用轨迹与蓝色 <code>角色 · 中文名 (ID)</code> 徽章，支持批量归档与独立归档箱恢复。
</td>
</tr>
</table>

<h2 id="preview">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-preview-dark.svg">
  <img src="assets/readme/sec-preview-light.svg" alt="界面预览" width="100%">
</picture>
</h2>

<table>
<tr>
<td width="50%" align="center" valign="top">
  <a href="assets/readme/preview-monitor.png"><img src="assets/readme/preview-monitor.png" alt="执行监控与调度角色徽章" width="100%"></a>
  <br><strong>执行监控与调度角色徽章</strong>
  <br><sub>实时运行状态、外接模型前置提醒开关、调度角色徽章、步数/Token 统计与一键归档</sub>
</td>
<td width="50%" align="center" valign="top">
  <a href="assets/readme/preview-providers.png"><img src="assets/readme/preview-providers.png" alt="多渠道模型管理与快速添加" width="100%"></a>
  <br><strong>多渠道模型管理</strong>
  <br><sub>7 大主流渠道一键预设添加，支持单渠道启停、连通性测试与模型列表编辑</sub>
</td>
</tr>
<tr>
<td width="50%" align="center" valign="top">
  <a href="assets/readme/preview-routing.png"><img src="assets/readme/preview-routing.png" alt="自定义调度角色与容灾备用链" width="100%"></a>
  <br><strong>调度角色与容灾备用链</strong>
  <br><sub>内置 4 角色 + 自由新建自定义调度角色，独立配置首选模型与有序 Fallback 容灾链</sub>
</td>
<td width="50%" align="center" valign="top">
  <a href="assets/readme/preview-breaker-sandbox.png"><img src="assets/readme/preview-breaker-sandbox.png" alt="断路器与执行手沙箱策略" width="100%"></a>
  <br><strong>断路器与沙箱默认策略</strong>
  <br><sub>实时健康监控、失败熔断阈值与冷却期，以及默认权限模式、步数上限与越界读写防护</sub>
</td>
</tr>
</table>

<h2 id="features">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-features-dark.svg">
  <img src="assets/readme/sec-features-light.svg" alt="功能全景" width="100%">
</picture>
</h2>

### 1. 主脑主动派单与外接模型智能强化
- **开箱即用的省 Token 协作规范（`rules/AGENTS.md`）**：
  - 读多文件 / 调研代码 / 搜目录 → 委派 `worker_execute(mode: "readonly")` 返回精简结论；
  - 写 >15 行代码 / 多处修改 / 重构 / 写脚本 / 补测试 → 委派 `worker_execute(mode: "edit" | "full")` 执行；
  - 跑命令 / 测构建 / 查长日志 → 委派 `worker_execute(mode: "full")` 消化长输出并返回摘要；
  - 长文本起草 / 总结 / 翻译 / 格式批量转换 → 委派 `worker_generate`。
- **外接主模型智能前置提醒（`hooks/pre-invocation.mjs`）**：
  - 自动识别当前主模型是否为外接自定义模型：仅在外接模型下注入每轮派单提醒（内置每回合去重），使用 Antigravity 原生模型时自动跳过，零多余开销；支持在面板顶栏一键开关。
- **核心派单工具默认 eager 顶层常驻（`mcp_config.json`）**：`worker_execute` / `worker_generate` / `worker_list_models` 已在 `mcp_config.json` 中默认启用 eager 顶层常驻（低频诊断工具仍保持 lazy），显著减少主脑连续编码时遗忘派单的情况；未配置外部渠道时依然零报错静默降级。
- **未配置静默降级**：若当前设备尚未启用任何可用外部渠道，主脑自动静默降级自行完成任务，不报错、不打断工作流。

### 2. 自主多步执行引擎（`worker_execute`）与单轮生成（`worker_generate`）
- **三级沙箱权限控制**：
  - `readonly`：仅允许只读搜索与读取文件（`read_file`、`list_dir`、`search_files`）；
  - `edit`：允许创建、编辑、局部替换工作区内文件（自动拦截越界路径，除非显式开启允许工作区外访问）；
  - `full`：额外允许在工作区内执行受控终端命令（带超时控制与高危命令拦截）。
- **双协议深度兼容**：原生支持 OpenAI 兼容协议（含 DeepSeek R1 / Reasoner 的 `reasoning_content` 多轮工具调用透传）与 Anthropic `/v1/messages` 协议。
- **可选思考档位（Reasoning Effort，默认不覆盖）**：支持 `default`（默认，不注入参数由模型原生决定）/ `none` / `minimal` / `low` / `medium` / `high` / `xhigh`；可在单次派单参数（`worker_execute` / `worker_generate` / Playground）、调度角色、渠道单模型与渠道默认四个层级灵活配置（优先级由细到粗），自动适配 OpenAI `reasoning_effort`、OpenRouter `reasoning` 对象与 Anthropic `thinking` 预算，遇上游不支持该参数返回 400/422 时自动剥离重试不中断任务。

### 2.5 v1.5 防返工与安全进阶（零新增 MCP 工具，`worker_execute` 可选参数）
- **轻量会话续聊（`resumeRunId`）**：传入近期派单返回的 `runId` 追一句纠偏指令即可接着上次上下文继续，复用 Prompt Cache；默认缓存 15 分钟、最多 10 条，自动过期清理。
  - **文件漂移检测**：续聊前比对读写过文件的 `sha256`，若期间被外部改动会自动提示外部模型先重新读取；
  - **防提权**：续聊严格继承原 `cwd` / `mode` / 写域，禁止 `readonly → edit/full` 提权或扩大写域（返回 `RESUME_SECURITY_BLOCKED`）；过期返回 `RUN_EXPIRED`；
  - **跨渠道清洗**：熔断切换到其它渠道/非推理模型时自动剥离 `reasoning_content` 等厂商专有字段，无缝接力。
- **写域锁定（`allowedPaths`）**：传入 Glob 白名单（如 `["src/auth/**"]`），仅拦截写操作不拦读取；越界写入软拦截返回 `WRITE_BLOCKED` 并汇总到 `blockedWrites`；`full` 模式下终端命令结束后还会用 `git status` 审计白名单外改动。
- **单次派单原子快照 + 一键回滚**：`edit` / `full` 模式下首次改动任意文件前自动备份原态（新建文件做标记），控制台任务详情一键还原整次派单（保留最近 50 次）。
- **执行后自检门禁（`verifyCommand` + `maxFixRounds`）**：外部模型改完交卷前沙箱自动跑一次验证命令（如 `node --check` / `npm test`），失败则把报错喂回让其自修（默认 1 轮，上限 3 轮），结果见 `verifyResult`。
- **死循环早停**：连续重复相同失败调用或连续多步全错时先注入一次纠偏提醒，再撞墙即早停（状态 `loop_stopped`）；另可选配单次任务 Token 预算 / 耗时上限。**默认不做自动升档**，避免悄悄切到高价模型烧钱。
- **反委派指引**：工具描述、规则与调度角色 `avoidWhen` 静态写明不适合外派的场景（单文件 15 行内微调、强依赖当前对话隐式上下文等），并在疑似过度外派时回传 `overDelegatedHint`，全程不动态改写主脑提示词、不破坏缓存。

### 2.6 v1.6 安全与防崩底座（零新增 MCP 工具、零第三方依赖）
- **本地 JSON 原子写入 + 损坏自恢复**：配置、历史、会话缓存与快照清单统一走「临时文件 → fsync → rename」；读到半截 / 空 JSON 时自动备份为 `.corrupt.<时间戳>.bak` 后降级启动，不会再用默认配置覆盖你的渠道与密钥。
- **回滚冲突保护**：快照封存时记录每个文件的运行后 `sha256`；回滚前发现文件已被人工或其他派单再次修改时返回 HTTP `409` 并列出冲突文件，控制台弹窗二次确认后才强制覆盖。
- **非 Git 目录写域审计兜底**：`full` 模式在非 Git 目录下自动降级为 mtime / size 目录快照对比，终端命令的越界修改同样能被记录。
- **进程树强杀 + 输出内存上限**：超时后 Windows 用 `taskkill /T /F`、POSIX 用进程组 `SIGKILL` 清理整棵进程树；单流最多采集 256KB（保留头部 + 滚动尾部），无限打印也不会撑爆内存。
- **敏感信息脱敏**：`.pem` / `.key` / `id_rsa` 等密钥文件拒绝读取，`.env` 只展示变量名；工具输出与自检日志在发往外部模型和写入轨迹前自动抹掉 `sk-` / `ghp_` / `AKIA` / `Bearer` / 私钥区块等凭证。`verifyCommand` 同样走高危命令黑名单。
- **续聊上下文折叠**：续聊时只保留最近 6 条完整工具输出，更早的大块结果折叠成一行占位；单次任务上下文超过阈值（`worker.compactThresholdChars`，默认 16 万字符）才在循环内折叠，尽量保住外部渠道的前缀缓存。
- **畸形工具参数容错**：自动去掉 Markdown 围栏、尾逗号与双重编码；修不好时回传 `INVALID_TOOL_ARGS` 让模型自纠，不中断整次任务。
- **振荡型死循环检测**：除精确重复外，还能拦住 `A→B→A→B` 来回振荡与「微调参数反复改同一文件」的软死循环；自检日志改为头尾截断，保留末尾断言报错；推理模型识别扩展到 `o1/o3/o4`、`qwq`、`glm-z1` 等，并支持渠道显式 `isReasoningModel` / `reasoningModels` 标记。
- **过度委派按变更行数判定 + 缓存命中计价**：只有改动 ≤ 15 行的单文件小改才提示 `overDelegatedHint`；账本识别 OpenAI / DeepSeek / Anthropic 的缓存命中 Token，可另填「缓存命中输入单价」并展示缓存命中率。
- **项目级轻量配置（可选）**：仓库根放一个 `.external-orchestrator.json` 即可预设 `defaultVerifyCommand`、`readonlyPaths`（优先级高于 `allowedPaths`）与 `preferredProfiles`（如 `{"coder": "deepseek:deepseek-chat"}`）；没有这个文件时行为与 v1.5 完全一致。
- **并发派单写域锁**：同一工作区写域重叠的 `edit` / `full` 任务按到达顺序自动排队，不重叠则并行放行，异常时也保证释放。
- **零依赖回归测试**：`node --test` 直接运行（无需 `npm install`），含本地 Mock OpenAI 服务的端到端用例，GitHub Actions 在 Ubuntu + Windows 双平台跑。

### 3. 自定义调度角色（Profile）管理 + Fallback 容灾链 + 断路器
- **内置 4 大基础角色 + 无限自定义调度角色**：
  - 内置 `default`（默认执行手）、`coder`（代码与文件修改）、`fast`（轻量快速处理）、`reasoner`（深度分析辅助）四大角色；
  - **支持自由新建、编辑、删除自定义调度角色**（如 `reviewer` 代码审查员、`translator` 文档翻译官、`architect` 架构师）：
    - 每个角色可独立配置：**角色 ID**、**中文显示名称**、**角色说明**、**默认权限模式（`readonly` / `edit` / `full`）**、**首选模型（Primary）**、**有序备用容灾链（Fallbacks）** 以及 **角色专属 System Prompt**（执行任务或单轮生成时自动拼入系统指令）；
    - 内置角色同样支持自定义改名、绑定默认权限模式与专属 System Prompt，并受防误删保护。
- **自动断路器（Circuit Breaker）与无缝容灾**：
  - 当首选渠道连续失败达到阈值（默认 3 次）或遇 429/5xx 错误时，断路器自动熔断该渠道进入冷却期，并按当前角色的 Fallback 顺序无缝切换下一顺位模型；支持面板一键重置熔断状态。

### 4. 全链路实时执行监控、调度角色徽章与独立归档箱
- **实时工作状态监控 + MCP App 对话内联进度卡片**：
  - 任务执行期间，聊天窗口内联卡片与控制台「执行监控」页同步实时展示当前步数进度条、正在调用的工具动作、已耗时与文件增改计数。
- **全链路展示「调度角色名称」**：
  - 在 **实时运行卡片**、**执行监控历史列表**、**归档箱列表**、**展开详情** 与 **内联进度卡片** 中，统一展示醒目的 **`角色 · 中文名 (角色ID)`** 徽章（如 `角色 · 代码与文件修改 (coder)`），并在创建记录时持久化当时的角色名称。
- **完整轨迹回放与任务归档箱**：
  - 点击任意任务卡片即可展开查看完整任务描述、新建/修改文件清单、每一步工具调用参数与状态、推理过程及 Markdown 渲染的最终汇报摘要；
  - 支持单条归档、批量多选归档/删除、全部归档，以及在独立 **「归档箱」** 标签页中随时恢复或永久清理。

### 5. 多渠道可视化管理与在线试跑（Playground）
- **7 大主流预设快速添加**：DeepSeek、本地聚合网关、OpenAI 兼容、Kimi / Moonshot、OpenRouter、Anthropic 兼容、Ollama 本地；支持一键从 `/v1/models` 拉取模型、多关键词实时过滤、连通性与延迟测试。
- **在线试跑台（Playground）**：支持按「路由角色（带自动 Fallback）」或「指定具体渠道:模型」发送测试 Prompt，实时查看推理过程（Reasoning）、输出正文、Token 消耗与容灾尝试明细。
- **省流账本与渠道实战画像（v1.5）**：独立「省流账本」标签页汇总外部总 Token、估算主脑节省上下文、续聊/早停/回滚/拦写次数，按「渠道 / 模型」展示成功率、平均步数、平均耗时与容灾次数；可选填各渠道每百万 Token 单价自动估算花费（CNY / USD）。

### 6. 苍蓝统一视觉与交互体系
- **Neko Glass 毛玻璃界面 & 苍蓝主题色调中心**：深色/浅色切换、自定义毛玻璃下拉框与确认弹窗、6 套官方主题预设 + 自定义双色 + 4 个自定义栏位跨插件同步、左侧栏快捷入口开关、独立浏览器全屏 `Web UI` 与 GitHub Release 在线更新检查。


### 首次使用交互式新手引导（`? 指南`）
- **4 步上手教程 + 真实控件定位高亮**：首次打开面板自动弹出分步功能指南，点击「🎯 定位」按钮可在当前界面脉冲高亮对应控件并附带浮动返回条。
- **本机持久化不复弹**：已读状态保存至 `~/.gemini/azure-onboarding.json`（Sidecar 重启换端口不复弹），日后随时可点击顶栏 **`? 指南`** 重看。

<h2 id="architecture">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-arch-dark.svg">
  <img src="assets/readme/sec-arch-light.svg" alt="工作原理与架构" width="100%">
</picture>
</h2>

```mermaid
flowchart LR
  A["Antigravity 主脑<br/>轻量规划与最终验收"] -->|"worker_execute / worker_generate"| B["调度角色路由 Profile<br/>内置 4 角色 + 自定义角色"]
  B --> C{"断路器 & 容灾链<br/>Primary → Fallbacks"}
  C -->|"OpenAI / Anthropic 协议"| D["外部模型渠道<br/>DeepSeek / Kimi / Ollama 等"]
  D -->|"受控沙箱: readonly / edit / full"| E["工作区读写 & 命令执行"]
  E -->|"实时进度与改动摘要"| F["MCP App 内联卡片<br/>+ 控制台监控与归档箱"]
```

<h2 id="installation">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-install-dark.svg">
  <img src="assets/readme/sec-install-light.svg" alt="快速安装与上手" width="100%">
</picture>
</h2>

> **前置要求**：**Node.js >= 20.0.0**（零第三方 npm 运行时依赖，纯 Node.js 原生 ESM 实现）。

### 方式一 · 一句话让 Antigravity 帮你自动安装（推荐）

直接把下面这句话发给 Antigravity 即可自动完成克隆与核验：

> 帮我把 `https://github.com/A16Nights/antigravity-external-orchestrator.git` 克隆到本机 Antigravity 全局插件目录，目录名设为 `external-orchestrator`，检查目录无误后告诉我，我再按 `Ctrl+R` 重载生效。

### 方式二 · 命令行手动克隆

```powershell
# Windows (PowerShell)
git clone https://github.com/A16Nights/antigravity-external-orchestrator.git "$env:USERPROFILE\.gemini\config\plugins\external-orchestrator"

# macOS / Linux
git clone https://github.com/A16Nights/antigravity-external-orchestrator.git ~/.gemini/config/plugins/external-orchestrator
```

重启或重载 Antigravity（`Ctrl+R`），插件的 MCP 工具、右侧「苍蓝协奏台」面板以及主动调度规则即自动挂载生效。

> 💡 也可脱离 Antigravity 单独启动 Web 控制台：`node sidecars/console/server.mjs`，在浏览器访问终端输出的本地地址。

<h2 id="mcp-tools">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-tools-dark.svg">
  <img src="assets/readme/sec-tools-light.svg" alt="MCP 工具一览" width="100%">
</picture>
</h2>

| 工具名 | 作用 |
| --- | --- |
| `worker_list_models` | 查看已配置的外部渠道（密钥自动脱敏）、可用模型、所有内置/自定义调度角色路由与断路器实时状态 |
| `worker_execute` | 委派多步文件读写/编辑/搜索或终端命令任务给指定调度角色（`profile`），支持实时内联进度卡片并返回改动清单与摘要 |
| `worker_generate` | 使用指定调度角色或模型执行单轮快速文本/代码生成、总结、翻译或分析（不触碰本地文件系统） |
| `worker_test_provider` | 测试指定外部模型渠道的连通性、协议兼容性与响应延迟 |
| `worker_history` | 查看近期外部执行手任务记录列表（含调度角色名称、耗时、Token），或按 `runId` 查看完整工具调用轨迹 |

<h2 id="storage">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-storage-dark.svg">
  <img src="assets/readme/sec-storage-light.svg" alt="数据与配置存储" width="100%">
</picture>
</h2>

<details open>
<summary><strong>点击展开查看本机数据目录与苍蓝套件共享配置路径</strong></summary>

<br>

- **渠道、密钥与调度角色路由配置**：`~/.gemini/external-orchestrator/config.json`
- **断路器状态与实时运行进度**：`~/.gemini/external-orchestrator/breaker-state.json`、`active-runs.json`
- **历史运行记录与完整轨迹**：`~/.gemini/external-orchestrator/runs/`
- **苍蓝套件共享主题 / 左侧栏配置**：`~/.gemini/azure-theme.json`、`~/.gemini/azure-sidebar-nav.json`

</details>

<h2 id="azure-suite">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-suite-dark.svg">
  <img src="assets/readme/sec-suite-light.svg" alt="苍蓝套件全家桶" width="100%">
</picture>
</h2>

**苍蓝套件（Azure Suite）** 10 款插件共享统一的 **Neko Glass 毛玻璃界面**、跨插件同步的 **苍蓝主题色调中心**（`~/.gemini/azure-theme.json`）以及可自由开关的 **左侧栏快捷入口**（`~/.gemini/azure-sidebar-nav.json`）：

| 插件 | 仓库 | 核心能力 |
| --- | --- | --- |
| ✦ **苍蓝协奏台——外部模型调度与省流** &nbsp;`✦ 当前仓库` | [antigravity-external-orchestrator](https://github.com/A16Nights/antigravity-external-orchestrator) | 多渠道外部模型协同调度、自定义调度角色、容灾断路器、全链路监控与首次新手引导 |
| 🪐 **苍蓝星轨——原生菜单外接模型挂载** | [antigravity-azure-orbit](https://github.com/A16Nights/antigravity-azure-orbit) | 将外部大模型直接挂载进 Antigravity 左下角原生模型下拉菜单担任主脑 |
| 🧭 **苍蓝罗盘——Agent 预设与上下文监控** | [antigravity-azure-compass](https://github.com/A16Nights/antigravity-azure-compass) | Agent 工作模式预设中心、上下文水位监测与自动 /compact、苍蓝套件左侧栏总控 |
| 🏛️ **苍蓝回廊——会话与工作区管理** | [antigravity-azure-corridor](https://github.com/A16Nights/antigravity-azure-corridor) | 纯官方原生会话与工作区同步、FTS5 全文检索、自选快捷标签栏、跨工作区转移续聊与新手引导 |
| 🌌 **蓝汐——认知图谱长期记忆** | [antigravity-lanxi-memory](https://github.com/A16Nights/antigravity-lanxi-memory) | 五层纯 Markdown 真源记忆、CJK FTS5、潮汐遗忘曲线与交互式潮汐星海图谱 |
| 💎 **苍蓝魂匣——人设卡与分层记忆** | [antigravity-soul-md](https://github.com/A16Nights/antigravity-soul-md) | 多人设卡热切换、工作区专属绑定、外接模型智能防掉线锚点与分层文件记忆 |
| 💭 **思语 · ThinkLang——多语思考语言切换** | [antigravity-think-zh](https://github.com/A16Nights/antigravity-think-zh) | 简体中文 / 日语 / 默认英文三档思考热切换、独立内部模型开关、双通道防漂移与实时注入预览 |
| 🪄 **苍蓝魔杖——Windows 桌面与网页操控** | [antigravity-azure-wand](https://github.com/A16Nights/antigravity-azure-wand) | Windows 桌面与网页低打扰操控台、独立输入 15 状态 AI 光标、套装画廊混搭与外部光标导入 |
| 🍃 **苍蓝流笺——拖拽发图与原生文件标签** | [antigravity-azure-drop](https://github.com/A16Nights/antigravity-azure-drop) | 零 `app.asar` 侵入、拖拽与粘贴插入原生文件标签、无损 PNG 截图落盘、图片缩略图灯箱与面包屑右键菜单 |
| 🔭 **苍蓝星瞳——多账号 Gemini 网页副脑** &nbsp;`Beta` | [antigravity-azure-lens](https://github.com/A16Nights/antigravity-azure-lens) | 1:1 原生双态 Gemini 侧栏、双标签物理隔离、多账号独立 Profile 自动检测、免跳转内部弹窗与 MCP 静默调研审阅 |

---

<div align="center">

📄 Released under the <a href="./LICENSE"><strong>MIT License</strong></a> · Crafted for <strong>Google Antigravity</strong>

</div>
