import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeTextAtomic } from "./fs-atomic.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_RULES_PATH = path.resolve(__dirname, "..", "rules", "AGENTS.md");

export function getDefaultRulesPath() {
  const custom = String(process.env.EXTERNAL_ORCHESTRATOR_RULES_PATH || "").trim();
  return custom ? path.resolve(custom) : BUILTIN_RULES_PATH;
}

export const DEFAULT_RULES_PATH = getDefaultRulesPath();

export const STANDBY_MARKER = "<!-- external-orchestrator:standby -->";
export const STANDBY_AGENTS_MD =
  `${STANDBY_MARKER}\n` +
  "<!-- 苍蓝协奏台当前处于「休眠模式（总开关已关闭）」，静态主动派单规则已暂停生效。如需重新启用外部执行手调度，请在苍蓝协奏台面板顶部开启总开关。 -->\n";

export const DEFAULT_ACTIVE_AGENTS_MD = `# 苍蓝协奏台（external-orchestrator）主动协作与省 Token 铁律

你拥有 \`external-orchestrator\` MCP 工具。**核心目标：多用外部模型协作，最大限度节省主规划手（你）的 Token 消耗与上下文窗口。**
你只负责**轻量思考规划 + 派单指令 + 最终抽查验收**，把消耗大量 Token 的文件阅读、代码编写、文本生成、命令排查全部优先交给苍蓝协奏台中的外部高性价比模型执行，**严禁等用户点名才使用**。

- **高频主动派单场景（凡预计消耗较多输入/输出 Token 的工作，一律优先派单）**：
  - **读文件 / 调研代码 / 搜目录**：需要翻阅多个文件、长文件或排错定位时，不要主脑自己大段读入上下文 → 直接用 \`worker_execute(mode: "readonly", profile: "coder")\` 让外部模型去读并只给主脑返回精简结论。
  - **写代码 / 改文件 / 重构 / 写脚本 / 改配置或 MOD**：凡涉及 >15 行代码编写、新建独立模块、多处修改、样板生成、批量补测试 → **必须真正优先**用 \`worker_execute(mode: "edit" 或 "full", profile: "coder")\` 派单执行（配合 \`allowedPaths\` + \`verifyCommand\` 自修跑绿）；**严禁因主脑图顺手，或因某次只读 \`reviewer\` 跑满步数/超时，就放弃派单退回主脑大包大揽写大段代码**。
  - **跑命令 / 测构建 / 查长日志**：需要执行测试或分析长输出时 → 用 \`worker_execute(mode: "full")\` 让外部模型消化长日志并返回摘要。
  - **长文本起草 / 总结 / 翻译 / 格式批量转换** → 直接用 \`worker_generate(profile: "fast" 或 "default")\`。
- **并发后台派单（全量异步，拒绝干等计时器）**：
  - \`worker_execute\` 与 \`worker_generate\` 现已全量采用后台异步派单：每次调用毫秒级返回 \`runId\`（无需传 \`background\` 参数，不再提供同步阻塞等待，不阻塞主脑且彻底规避 3 分钟 MCP 超时）；可同轮并发派发多个写域不重叠的子代理（写域重叠时沙箱会自动排队防冲突）。
  - 派发后按依赖自主判断：手头有不冲突的独立工作就同步并行推进，告一段落后调用 \`worker_wait(runIds: [...], mode: "any" | "all", timeoutSec: 30)\` 增量回收结果并验收（超时不报错，返回已完成结果与仍在跑任务的实时步数）；若后续步骤强依赖后台结果、主脑暂无独立任务，直接等待回收即可，不必强行抢活。
  - **本轮交付前收齐结果（含零延迟原生守望）**：凡属于本轮交付的后台派单，必须收齐结果并验收后再结束对话。若需等待长任务且不阻塞主脑，可优先用原生后台命令挂起 \`node scripts/watch-runs.mjs --run-ids <id>\` 实现跑完零延迟自动唤醒，或配合 \`worker_wait\` / 宿主 \`schedule\` 收尾。
  - **用户中途打断或改方向时立刻秒停**：当用户中途下达新指令、改变方案或要求停止旧任务时，**严禁调用 \`worker_wait\` 等待旧任务跑完**，必须立刻调用 \`worker_cancel(runIds: [...])\`（或 \`worker_cancel(cancelAll: true)\`）秒杀在途请求与终端子进程、立即释放写域锁与并发槽位，再马上执行新指令。
  - **处理未收割提醒**：\`PreInvocation\` 钩子和工具回传的 \`uncollectedCompletedRuns\` 会提示已完成但未收取的任务。收到提醒后及时用 \`worker_wait\` 收取，或用 \`worker_cancel\` 清理不再需要的结果。
- **主脑直做边界（反委派指引，严防过度外派）**：
  - 简短闲聊问答、单文件 15 行以内的局部微调、强依赖当前主脑对话隐式上下文的快速调整、一步就能查完的小问题，以及删库/改系统级关键配置/公开发布等不可逆高风险操作，由主脑直接处理，不走外派绕圈。
- **高效进阶参数（按需传入）**：
  - **防返工续聊（\`resumeRunId\`）**：复核发现外部模型改漏边界或需微调时，直接传上次返回的 \`runId\` 作为 \`resumeRunId\` 追一句指令，复用上下文与缓存（默认 15 分钟有效，自动检测文件漂移并防提权）。
  - **写域锁定（\`allowedPaths\`）**：只允许改动特定目录/文件时传入 Glob 白名单（如 \`["src/auth/**"]\`），仅拦写操作不拦读取。
  - **执行后自检门禁（\`verifyCommand\`）**：改代码时可附带校验命令（如 \`node --check ...\` 或 \`npm test\`），报错由沙箱自动喂回外部模型自修，修绿再交卷。
  - **思考档位（\`reasoningEffort\`）**：默认 \`default\` 不覆盖，按「单次指定 > 角色 > 单模型 > 渠道默认 > 原生默认」生效；必要时可显式指定 \`none / minimal / low / medium / high / xhigh\`。
  - **项目级配置（可选）**：仓库根存在 \`.external-orchestrator.json\` 时会自动应用其中的 \`defaultVerifyCommand\` / \`readonlyPaths\` / \`preferredProfiles\`，无需每次重复传参。
- **首次派单自检与静默降级**：
  - 会话首次派单前调用 \`worker_list_models\` 确认已启用渠道；若当前设备尚未配置任何可用渠道，静默降级由主脑自行完成，不报错、不打断（仅在用户主动询问外部模型配置或要打开面板时才输出 \`[苍蓝协奏台](sidecar://external-orchestrator/console/)\`，避免 Antigravity 2.35.1+ 自动弹开侧栏打扰）。
- **轻量验收**：\`worker_execute\` / \`worker_wait\` 返回后，主脑根据其 \`modifiedFiles\` / \`createdFiles\` 和 \`summary\` 做最小化抽查验证，确认无误即可汇报，避免重复全文读取浪费 Token。
`;

export function isStandbyRuleContent(text) {
  const s = String(text || "").trim();
  return !s || s.startsWith(STANDBY_MARKER);
}

export function getAgentsRuleStatus({ rulesPath = getDefaultRulesPath() } = {}) {
  try {
    if (!fs.existsSync(rulesPath)) {
      return { exists: false, mode: "missing", path: rulesPath };
    }
    const content = fs.readFileSync(rulesPath, "utf8");
    return {
      exists: true,
      mode: isStandbyRuleContent(content) ? "standby" : "active",
      path: rulesPath
    };
  } catch (err) {
    return { exists: false, mode: "error", path: rulesPath, error: err?.message || String(err) };
  }
}

/**
 * 同步插件静态 rules/AGENTS.md 与总开关状态：
 * - 关闭（休眠）：先无损备份当前非休眠规则到 dataDir/agents-rule-backup.md，再写入极简休眠占位注释；
 * - 开启（恢复）：若当前处于休眠态或缺失，优先从备份恢复，否则写入内置默认规则；若已是 active 态则不动磁盘。
 */
export function syncAgentsRuleFile(enabled, { rulesPath = getDefaultRulesPath(), dataDir = "" } = {}) {
  const targetEnabled = Boolean(enabled);
  const backupPath = dataDir ? path.join(dataDir, "agents-rule-backup.md") : "";

  try {
    const exists = fs.existsSync(rulesPath);
    const current = exists ? fs.readFileSync(rulesPath, "utf8") : "";
    const currentlyStandby = !exists || isStandbyRuleContent(current);

    if (!targetEnabled) {
      if (exists && !isStandbyRuleContent(current) && backupPath) {
        try {
          writeTextAtomic(backupPath, current);
        } catch {}
      }
      if (exists && current === STANDBY_AGENTS_MD) {
        return { ok: true, changed: false, mode: "standby", path: rulesPath };
      }
      writeTextAtomic(rulesPath, STANDBY_AGENTS_MD);
      return { ok: true, changed: true, mode: "standby", path: rulesPath };
    }

    // targetEnabled === true
    if (exists && !currentlyStandby) {
      return { ok: true, changed: false, mode: "active", path: rulesPath };
    }

    let restoreContent = DEFAULT_ACTIVE_AGENTS_MD;
    if (backupPath && fs.existsSync(backupPath)) {
      try {
        const bak = fs.readFileSync(backupPath, "utf8");
        if (bak && !isStandbyRuleContent(bak)) {
          restoreContent = bak;
        }
      } catch {}
    }

    writeTextAtomic(rulesPath, restoreContent);
    return { ok: true, changed: true, mode: "active", path: rulesPath };
  } catch (err) {
    return {
      ok: false,
      changed: false,
      mode: targetEnabled ? "active" : "standby",
      path: rulesPath,
      error: err?.message || String(err)
    };
  }
}
