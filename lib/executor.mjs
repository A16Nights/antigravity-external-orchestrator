import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { callWithFallback } from "./llm-client.mjs";
import { getWorkerToolSchemas, resolveSafePath, runWorkerTool, execRunCommand } from "./worker-tools.mjs";
import { RunSnapshotManager, normalizeAllowedPaths } from "./guard-snapshot.mjs";
import {
  DEFAULT_RESUME_TTL_SEC,
  saveRunSession,
  loadRunSession,
  validateResumeSecurity,
  detectDriftedFiles
} from "./session-cache.mjs";

function parseCandidateSpec(spec) {
  const s = String(spec || "").trim();
  if (!s) return null;
  const idx = s.indexOf(":");
  if (idx <= 0) {
    return { providerId: s, model: "" };
  }
  return {
    providerId: s.slice(0, idx).trim(),
    model: s.slice(idx + 1).trim()
  };
}

export function resolveCandidates(store, { profile, provider, model } = {}) {
  const cfg = store.readRawConfig();
  const profileName = String(profile || cfg.routing?.defaultProfile || "default").trim();
  const route = cfg.routing?.profiles?.[profileName] || cfg.routing?.profiles?.[cfg.routing?.defaultProfile] || null;

  const list = [];
  const seen = new Set();
  const pushUnique = (cand) => {
    if (!cand || !cand.providerId) return;
    const key = `${cand.providerId}::${cand.model || ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      list.push(cand);
    }
  };

  if (provider) {
    pushUnique({ providerId: String(provider).trim(), model: String(model || "").trim() });
    if (route) {
      for (const fb of route.fallbacks || []) {
        pushUnique(parseCandidateSpec(fb));
      }
    }
    return list;
  }

  if (route) {
    if (route.primary) pushUnique(parseCandidateSpec(route.primary));
    for (const fb of route.fallbacks || []) {
      pushUnique(parseCandidateSpec(fb));
    }
  }

  // Fallback safety net: any enabled configured provider
  for (const p of cfg.providers) {
    if (p.enabled) {
      pushUnique({ providerId: p.id, model: p.defaultModel || p.models?.[0] || "" });
    }
  }
  return list;
}

function buildWorkerSystemPrompt({ cwd, mode, profileName, profileLabel, profileSystemPrompt, systemHint, allowedPaths = [] }) {
  const roleDesc = profileLabel && profileLabel !== profileName
    ? `${profileLabel} (${profileName})`
    : (profileName || "default");
  const lines = [
    "你是主规划手（Antigravity Orchestrator）委派的外部执行手（Worker Agent）。",
    `当前调度角色：${roleDesc}`,
    `当前工作目录：${cwd}`,
    `当前权限模式：${mode}`,
    "执行原则：",
    "1. 只完成本次委派的任务，不要擅自改动无关文件或偏离范围。",
    "2. 修改代码/文本前先用 read_file 或 search_files 确认真实上下文，改完后务必复核确认。",
    "3. 严格遵守工作区边界，禁止编造未观察到的文件内容或命令输出。",
    "4. 完成全部操作后，用简洁清晰的中文汇报：做了什么改动、涉及哪些文件、验证结果如何、是否存在未解决的阻塞项。"
  ];
  if (Array.isArray(allowedPaths) && allowedPaths.length > 0) {
    lines.push(
      "",
      `写域白名单限制（严格遵守）：本次任务仅允许修改/创建匹配 [${allowedPaths.join(", ")}] 的文件（读操作不受限）。禁止修改白名单之外的任何文件。`
    );
  }
  if (profileSystemPrompt && String(profileSystemPrompt).trim()) {
    lines.push("", `调度角色（${roleDesc}）专属指令：`, String(profileSystemPrompt).trim());
  }
  if (systemHint && String(systemHint).trim()) {
    lines.push("", "主规划手附加要求：", String(systemHint).trim());
  }
  return lines.join("\n");
}

function preloadContextFiles(cwd, contextFiles, allowOutside) {
  if (!Array.isArray(contextFiles) || contextFiles.length === 0) return "";
  const chunks = [];
  for (const rel of contextFiles.slice(0, 5)) {
    try {
      const abs = resolveSafePath(cwd, rel, allowOutside);
      if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) continue;
      let content = fs.readFileSync(abs, "utf8");
      if (content.length > 16000) {
        content = content.slice(0, 16000) + "\n... [预加载文件已截断]";
      }
      chunks.push(`### 参考文件：${rel}\n\`\`\`\n${content}\n\`\`\``);
    } catch (err) {
      chunks.push(`### 参考文件：${rel}\n（读取失败：${err.message}）`);
    }
  }
  return chunks.length > 0 ? "\n\n以下为主规划手预先指定的参考文件内容：\n" + chunks.join("\n\n") : "";
}

function parseToolArgs(rawArgs) {
  if (!rawArgs) return { ok: true, value: {} };
  if (typeof rawArgs === "object") return { ok: true, value: rawArgs };
  try {
    return { ok: true, value: JSON.parse(String(rawArgs)) };
  } catch (err) {
    return { ok: false, error: `工具参数 JSON 解析失败：${err.message}` };
  }
}

function summarizeToolResult(result) {
  const s = typeof result === "string" ? result : JSON.stringify(result);
  return s.length > 500 ? s.slice(0, 500) + "..." : s;
}

// ---------------------------------------------------------------------------
// 实时进度埋点（MCP App 进度卡片 / aux_pane 数据源）
// 全部写入均包裹在 try/catch 内：任何进度写入失败都绝不影响主执行流程。
// ---------------------------------------------------------------------------
function safeProgress(store, fn) {
  try {
    if (!store || typeof fn !== "function") return null;
    return fn();
  } catch {
    return null;
  }
}

function createProgressWriter(store, base) {
  const pushRun = (extra = {}) =>
    safeProgress(store, () => store.upsertActiveRun({ ...base, ...extra }));
  const pushStep = (entry) =>
    safeProgress(store, () => store.appendActiveRunStep(base.runId, entry));
  return { pushRun, pushStep };
}

function computeToolSignature(toolName, rawArgs) {
  const payload = `${toolName}::${typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs || {})}`;
  return crypto.createHash("sha1").update(payload).digest("hex").slice(0, 12);
}

function detectOverDelegatedHint({ mode, step, durationMs, createdFiles, modifiedFiles, resumedFrom }) {
  if (resumedFrom) return null;
  const touched = (createdFiles?.length || 0) + (modifiedFiles?.length || 0);
  if ((mode === "edit" || mode === "full") && touched <= 1 && step <= 3 && durationMs >= 8000) {
    return "本次派单仅涉及极少量改动且耗时较长，若属单文件局部小改，下次可由主规划手直接完成以降低延迟。";
  }
  return null;
}

export async function executeWorkerTask(store, opts = {}) {
  const task = String(opts.task || "").trim();
  if (!task) throw new Error("缺少 task 参数");

  const cfg = store.readRawConfig();
  const workerCfg = cfg.worker || {};
  const validModes = new Set(["readonly", "edit", "full"]);

  // 1. 轻量续聊（resumeRunId）：继承原会话上下文、权限、写域，并执行防提权与文件漂移检测
  const resumeRunId = String(opts.resumeRunId || "").trim();
  let resumedSession = null;
  let driftedFiles = [];
  if (resumeRunId) {
    resumedSession = loadRunSession(store.dataDir, resumeRunId);
    validateResumeSecurity(resumedSession, {
      cwd: opts.cwd,
      mode: opts.mode,
      allowedPaths: opts.allowedPaths
    });
    driftedFiles = detectDriftedFiles(resumedSession.cwd, resumedSession.fileFingerprints);
  }

  const cwdRaw = String(opts.cwd || resumedSession?.cwd || "").trim();
  if (!cwdRaw) throw new Error("缺少 cwd（工作目录）参数");
  const cwd = path.resolve(cwdRaw);
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error(`工作目录不存在或不是目录：${cwd}`);
  }

  const profileName = String(opts.profile || resumedSession?.profile || cfg.routing?.defaultProfile || "default").trim();
  const route = cfg.routing?.profiles?.[profileName] || cfg.routing?.profiles?.[cfg.routing?.defaultProfile] || null;
  const profileLabel = store.getProfileLabel ? store.getProfileLabel(profileName, cfg) : (route?.label || profileName);
  const mode = resumedSession
    ? (validModes.has(opts.mode) ? opts.mode : resumedSession.mode)
    : (validModes.has(opts.mode)
      ? opts.mode
      : (validModes.has(route?.defaultMode) ? route.defaultMode : (workerCfg.defaultMode || "edit")));
  const allowedPaths = resumedSession
    ? (Array.isArray(opts.allowedPaths) && opts.allowedPaths.length > 0
      ? normalizeAllowedPaths(opts.allowedPaths)
      : normalizeAllowedPaths(resumedSession.allowedPaths))
    : normalizeAllowedPaths(opts.allowedPaths);

  const verifyCommand = String(opts.verifyCommand || "").trim();
  const maxFixRounds = verifyCommand
    ? Math.max(0, Math.min(3, opts.maxFixRounds !== undefined ? Math.round(Number(opts.maxFixRounds)) : 1))
    : 0;
  const resumeTtlSec = Math.max(60, Math.min(7200, Number(workerCfg.resumeTtlSec || DEFAULT_RESUME_TTL_SEC)));
  const loopThreshold = Math.max(2, Math.min(8, Number(workerCfg.loopDetectThreshold || 3)));
  const maxTokensPerRun = Math.max(0, Number(workerCfg.maxTokensPerRun || 0));
  const maxWallSec = Math.max(0, Number(workerCfg.maxWallSec || 0));

  const maxLimit = Number(workerCfg.maxStepsLimit || 60);
  const maxSteps = Math.max(1, Math.min(maxLimit, Number(opts.maxSteps) || Number(workerCfg.defaultMaxSteps || 28)));

  const candidates = resolveCandidates(store, {
    profile: profileName,
    provider: opts.provider,
    model: opts.model
  });

  const run = store.createRun({
    kind: "execute",
    task,
    cwd,
    mode,
    profile: profileName,
    profileLabel,
    resumedFrom: resumeRunId || "",
    allowedPaths,
    verifyCommand
  });

  const progress = createProgressWriter(store, {
    runId: run.id,
    kind: "execute",
    status: "running",
    profile: profileName,
    profileLabel,
    cwd,
    mode,
    taskPreview: resumeRunId ? `[续聊] ${task}` : task,
    step: 0,
    maxSteps,
    currentAction: resumeRunId ? `正在恢复会话 ${resumeRunId} 上下文` : "正在准备任务上下文",
    startedAt: run.startedAt
  });
  progress.pushRun();
  progress.pushStep({
    step: 0,
    action: resumeRunId ? `续聊任务已派发（继承自 ${resumeRunId}）` : "任务已派发，正在准备上下文",
    tool: "dispatch",
    phase: "start",
    ok: true
  });

  const tracker = {
    createdFiles: [],
    modifiedFiles: [],
    blockedWrites: [],
    fileFingerprints: resumedSession?.fileFingerprints ? { ...resumedSession.fileFingerprints } : {}
  };
  const snapshotEnabled = workerCfg.enableSnapshots !== false && (mode === "edit" || mode === "full");
  const snapshotManager = new RunSnapshotManager(store.dataDir, run.id, cwd, snapshotEnabled);

  const trace = [];
  const totalUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const allAttempts = [];
  const toolSchemas = getWorkerToolSchemas(mode);

  const preloadText = preloadContextFiles(cwd, opts.contextFiles, Boolean(workerCfg.allowOutsideWorkspace));
  let messages;
  if (resumedSession && Array.isArray(resumedSession.messages) && resumedSession.messages.length > 0) {
    messages = resumedSession.messages.map((m) => ({ ...m }));
    let followUp = task + preloadText;
    if (driftedFiles.length > 0) {
      const driftList = driftedFiles.map((d) => `${d.path} (${d.reason === "deleted" ? "已删除" : "已被外部修改"})`).join(", ");
      followUp = `[State Sync] 以下文件在上一轮后已被外部修改或删除，编辑前请先重新 read_file：${driftList}\n\n${followUp}`;
    }
    messages.push({ role: "user", content: followUp });
  } else {
    messages = [
      {
        role: "system",
        content: buildWorkerSystemPrompt({
          cwd,
          mode,
          profileName,
          profileLabel,
          profileSystemPrompt: route?.systemPrompt || "",
          systemHint: opts.systemHint,
          allowedPaths
        })
      },
      { role: "user", content: task + preloadText }
    ];
  }

  let lastMeta = {
    providerId: resumedSession?.lastProviderId || "",
    providerName: "",
    model: resumedSession?.lastModel || "",
    fallbackUsed: false
  };
  let lastReasoning = "";
  let verifyRoundsUsed = 0;
  let verifyResult = null;

  // 死循环与预算状态追踪
  const sigRepeatCounts = new Map();
  let consecutiveAllErrorSteps = 0;
  let loopNudged = false;
  let stopReason = "";

  const finalizeAndPersistSession = () => {
    const snapshotAvailable = snapshotManager.finalize();
    saveRunSession(store.dataDir, {
      runId: run.id,
      profile: profileName,
      profileLabel,
      cwd,
      mode,
      allowedPaths,
      lastProviderId: lastMeta.providerId,
      lastModel: lastMeta.model,
      messages,
      fileFingerprints: tracker.fileFingerprints,
      ttlSec: resumeTtlSec
    });
    return snapshotAvailable;
  };

  try {
    for (let step = 1; step <= maxSteps; step++) {
      // 预算熔断检查（仅在用户配置了上限时生效）
      if (maxTokensPerRun > 0 && totalUsage.totalTokens >= maxTokensPerRun) {
        stopReason = `已达到单次任务 Token 预算上限 (${totalUsage.totalTokens}/${maxTokensPerRun})，自动提前收尾`;
        break;
      }
      if (maxWallSec > 0 && (Date.now() - run.startedAt) / 1000 >= maxWallSec) {
        stopReason = `已达到单次任务耗时上限 (${maxWallSec}s)，自动提前收尾`;
        break;
      }

      const res = await callWithFallback({
        store,
        candidates,
        messages,
        tools: toolSchemas,
        lastProviderId: lastMeta.providerId,
        lastModel: lastMeta.model
      });

      lastMeta = {
        providerId: res.providerId,
        providerName: res.providerName,
        model: res.model,
        fallbackUsed: lastMeta.fallbackUsed || Boolean(res.fallbackUsed)
      };
      allAttempts.push(...res.attempts);
      totalUsage.promptTokens += res.usage?.promptTokens || 0;
      totalUsage.completionTokens += res.usage?.completionTokens || 0;
      totalUsage.totalTokens += res.usage?.totalTokens || 0;
      if (res.reasoningContent) {
        lastReasoning = res.reasoningContent;
      }

      progress.pushRun({
        status: "running",
        providerId: lastMeta.providerId,
        providerName: lastMeta.providerName,
        model: lastMeta.model,
        step,
        maxSteps,
        currentAction: `第 ${step}/${maxSteps} 步：模型推理中`
      });

      const assistantMsg = {
        role: "assistant",
        content: res.content || ""
      };
      if (res.reasoningContent) {
        assistantMsg.reasoning_content = res.reasoningContent;
      }
      if (res.toolCalls && res.toolCalls.length > 0) {
        assistantMsg.tool_calls = res.toolCalls;
      }
      messages.push(assistantMsg);

      if (!res.toolCalls || res.toolCalls.length === 0) {
        // 执行后自检门禁（Post-Edit Verify）
        const hasEdits = tracker.createdFiles.length > 0 || tracker.modifiedFiles.length > 0;
        if (verifyCommand && hasEdits && verifyRoundsUsed <= maxFixRounds) {
          progress.pushRun({
            status: "running",
            step,
            maxSteps,
            currentAction: `执行后自检：${verifyCommand.slice(0, 60)}`
          });
          let vRes;
          try {
            vRes = await execRunCommand(cwd, { command: verifyCommand }, workerCfg.commandTimeoutMs || 60000);
          } catch (vErr) {
            vRes = { exitCode: -1, timedOut: false, stdout: "", stderr: vErr?.message || String(vErr) };
          }
          const vOk = vRes.exitCode === 0 && !vRes.timedOut;
          verifyResult = {
            ok: vOk,
            command: verifyCommand,
            rounds: verifyRoundsUsed + 1,
            exitCode: vRes.exitCode,
            timedOut: Boolean(vRes.timedOut),
            stdout: String(vRes.stdout || "").slice(0, 2000),
            stderr: String(vRes.stderr || "").slice(0, 2000)
          };
          progress.pushStep({
            step,
            action: vOk ? "执行后自检通过" : `执行后自检失败 (exit=${vRes.exitCode})`,
            tool: "verify_gate",
            phase: "tool",
            ok: vOk,
            detail: (vRes.stderr || vRes.stdout || "").slice(0, 400)
          });
          trace.push({
            step,
            model: `${lastMeta.providerId}:${lastMeta.model}`,
            thoughtPreview: `[Verify Gate] ${verifyCommand}`,
            tools: [{
              tool: "verify_gate",
              args: { command: verifyCommand, round: verifyRoundsUsed + 1 },
              ok: vOk,
              preview: summarizeToolResult(vRes.stderr || vRes.stdout || `exitCode=${vRes.exitCode}`)
            }]
          });

          if (!vOk && verifyRoundsUsed < maxFixRounds && step < maxSteps) {
            verifyRoundsUsed++;
            const errBody = [
              vRes.stderr ? `stderr:\n${vRes.stderr}` : "",
              vRes.stdout ? `stdout:\n${vRes.stdout}` : ""
            ].filter(Boolean).join("\n\n").slice(0, 6000);
            messages.push({
              role: "user",
              content: `[自动验证失败 - 第 ${verifyRoundsUsed}/${maxFixRounds} 轮修复机会]\n验证命令：${verifyCommand}\n退出码：${vRes.exitCode}${vRes.timedOut ? " (超时)" : ""}\n${errBody || "（无输出）"}\n\n请根据以上报错直接修复代码，修完后再给出最终汇报。`
            });
            continue;
          }
        }

        const finishedAt = Date.now();
        const durationMs = finishedAt - run.startedAt;
        const finalSummary = String(res.content || "").trim() || "（执行完成，模型未返回文本摘要）";
        const snapshotAvailable = finalizeAndPersistSession();
        const overDelegatedHint = detectOverDelegatedHint({
          mode,
          step,
          durationMs,
          createdFiles: tracker.createdFiles,
          modifiedFiles: tracker.modifiedFiles,
          resumedFrom: resumeRunId
        });

        store.updateRun(run.id, {
          status: "completed",
          providerId: lastMeta.providerId,
          providerName: lastMeta.providerName,
          model: lastMeta.model,
          fallbackUsed: lastMeta.fallbackUsed,
          attempts: allAttempts.slice(-20),
          steps: step,
          usage: totalUsage,
          createdFiles: tracker.createdFiles,
          modifiedFiles: tracker.modifiedFiles,
          blockedWrites: tracker.blockedWrites,
          snapshotAvailable,
          verifyResult,
          overDelegatedHint,
          driftedFiles,
          trace,
          summary: finalSummary,
          reasoningContent: lastReasoning,
          finishedAt
        });

        progress.pushRun({
          status: "completed",
          providerId: lastMeta.providerId,
          providerName: lastMeta.providerName,
          model: lastMeta.model,
          step,
          maxSteps,
          currentAction: "任务完成",
          summary: finalSummary,
          modifiedFiles: tracker.modifiedFiles,
          createdFiles: tracker.createdFiles,
          finishedAt
        });
        progress.pushStep({
          step,
          action: "任务完成",
          tool: "finish",
          phase: "done",
          ok: true,
          detail: finalSummary.slice(0, 400)
        });

        return {
          runId: run.id,
          resumableTtlSec: resumeTtlSec,
          ...(resumeRunId ? { resumedFrom: resumeRunId } : {}),
          ...(driftedFiles.length > 0 ? { driftedFiles } : {}),
          status: "completed",
          providerId: lastMeta.providerId,
          providerName: lastMeta.providerName,
          model: lastMeta.model,
          fallbackUsed: lastMeta.fallbackUsed,
          steps: step,
          usage: totalUsage,
          durationMs,
          createdFiles: tracker.createdFiles,
          modifiedFiles: tracker.modifiedFiles,
          blockedWrites: tracker.blockedWrites,
          snapshotAvailable,
          ...(verifyResult ? { verifyResult } : {}),
          ...(overDelegatedHint ? { overDelegatedHint } : {}),
          summary: finalSummary,
          trace
        };
      }

      const stepToolLogs = [];
      let repeatedLoopTriggered = false;
      for (const tc of res.toolCalls) {
        const fnName = tc.function?.name || "";
        const parsed = parseToolArgs(tc.function?.arguments);
        let output;
        let ok = true;
        if (!parsed.ok) {
          ok = false;
          output = { error: parsed.error };
        } else {
          try {
            output = await runWorkerTool({
              name: fnName,
              args: parsed.value,
              cwd,
              mode,
              workerConfig: workerCfg,
              tracker,
              allowedPaths,
              snapshotManager
            });
            if (output && typeof output === "object" && output.blocked === true) {
              ok = false;
            }
          } catch (toolErr) {
            ok = false;
            output = { error: toolErr?.message || String(toolErr) };
          }
        }

        const sig = computeToolSignature(fnName, parsed.ok ? parsed.value : tc.function?.arguments);
        const prevCount = sigRepeatCounts.get(sig) || 0;
        const nextCount = ok ? (fnName === "read_file" ? prevCount + 1 : 0) : prevCount + 1;
        sigRepeatCounts.set(sig, nextCount);
        if ((!ok && nextCount >= loopThreshold) || (ok && nextCount >= loopThreshold + 2)) {
          repeatedLoopTriggered = true;
        }

        const serialized = typeof output === "string" ? output : JSON.stringify(output);
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: serialized.length > 24000 ? serialized.slice(0, 24000) + "\n... [工具输出已截断]" : serialized
        });
        stepToolLogs.push({
          tool: fnName,
          args: parsed.ok ? parsed.value : String(tc.function?.arguments || "").slice(0, 200),
          ok,
          blocked: Boolean(output && typeof output === "object" && output.blocked === true),
          preview: summarizeToolResult(serialized)
        });

        progress.pushStep({
          step,
          action: `${fnName || "工具"}${parsed.ok ? (output?.blocked ? "（写域拦截）" : "") : "（参数解析失败）"}`,
          tool: fnName,
          phase: "tool",
          ok,
          detail: summarizeToolResult(serialized)
        });
      }

      const allFailedThisStep = stepToolLogs.length > 0 && stepToolLogs.every((t) => !t.ok);
      consecutiveAllErrorSteps = allFailedThisStep ? consecutiveAllErrorSteps + 1 : 0;

      // 死循环软故障保护：先给 1 次纠偏机会，再次撞墙则早停不烧钱
      if (repeatedLoopTriggered || consecutiveAllErrorSteps >= loopThreshold) {
        if (!loopNudged && step < maxSteps) {
          loopNudged = true;
          messages.push({
            role: "user",
            content: "[系统防死循环提醒] 检测到连续重复或失败的工具调用。请立即停止重复相同调用，换用不同策略（例如先 read_file 核对精确上下文），或直接停止操作并如实向主规划手汇报阻塞原因。"
          });
        } else {
          stopReason = repeatedLoopTriggered
            ? `检测到连续重复调用相同工具/参数（达到阈值 ${loopThreshold}），触发死循环早停保护`
            : `连续 ${consecutiveAllErrorSteps} 步工具调用全部失败，触发软故障早停保护`;
          progress.pushRun({
            status: "running",
            step,
            maxSteps,
            currentAction: "触发防死循环早停，正在整理摘要"
          });
          trace.push({
            step,
            model: `${lastMeta.providerId}:${lastMeta.model}`,
            thoughtPreview: String(res.content || "").slice(0, 200),
            tools: stepToolLogs
          });
          break;
        }
      }

      if (maxSteps >= 6 && step === maxSteps - 2) {
        messages.push({
          role: "user",
          content:
            "[系统提示] 剩余可用步数仅剩 2 步，请停止继续大范围读取或探索，立即完成必要的文件修改落盘，并在最后一步直接输出精简结果摘要。"
        });
      }

      progress.pushRun({
        status: "running",
        providerId: lastMeta.providerId,
        providerName: lastMeta.providerName,
        model: lastMeta.model,
        step,
        maxSteps,
        currentAction:
          stepToolLogs.map((t) => t.tool).filter(Boolean).join(" → ") || `第 ${step} 步完成`,
        modifiedFiles: tracker.modifiedFiles,
        createdFiles: tracker.createdFiles
      });

      trace.push({
        step,
        model: `${lastMeta.providerId}:${lastMeta.model}`,
        thoughtPreview: String(res.content || "").slice(0, 200),
        tools: stepToolLogs
      });

      store.updateRun(run.id, {
        providerId: lastMeta.providerId,
        providerName: lastMeta.providerName,
        model: lastMeta.model,
        fallbackUsed: lastMeta.fallbackUsed,
        steps: step,
        usage: totalUsage,
        createdFiles: tracker.createdFiles,
        modifiedFiles: tracker.modifiedFiles,
        blockedWrites: tracker.blockedWrites,
        trace
      });
    }

    // Reached maxSteps or triggered early stop (loop / budget): request a concise wrap-up without tools
    let wrapSummary = "";
    try {
      messages.push({
        role: "user",
        content: stopReason
          ? `${stopReason}。请立即停止进一步工具调用，简要汇总目前已完成的工作、改动文件和阻塞原因。`
          : "已达到最大执行步数上限，请立即停止进一步操作并简要汇总目前已完成的工作、修改的文件以及剩余待办。"
      });
      const wrapRes = await callWithFallback({
        store,
        candidates,
        messages,
        tools: [],
        lastProviderId: lastMeta.providerId,
        lastModel: lastMeta.model
      });
      totalUsage.promptTokens += wrapRes.usage?.promptTokens || 0;
      totalUsage.completionTokens += wrapRes.usage?.completionTokens || 0;
      totalUsage.totalTokens += wrapRes.usage?.totalTokens || 0;
      wrapSummary = String(wrapRes.content || "").trim();
    } catch {}

    const finishedAt = Date.now();
    const endStatus = stopReason ? "loop_stopped" : "max_steps_reached";
    const summary = wrapSummary || (stopReason
      ? `${stopReason}，请主规划手核查当前改动。`
      : `已达到最大步数上限 (${maxSteps})，请主规划手核查当前改动。`);
    const snapshotAvailable = finalizeAndPersistSession();
    const stepsExecuted = trace.length || maxSteps;

    store.updateRun(run.id, {
      status: endStatus,
      providerId: lastMeta.providerId,
      providerName: lastMeta.providerName,
      model: lastMeta.model,
      fallbackUsed: lastMeta.fallbackUsed,
      attempts: allAttempts.slice(-20),
      steps: stepsExecuted,
      usage: totalUsage,
      createdFiles: tracker.createdFiles,
      modifiedFiles: tracker.modifiedFiles,
      blockedWrites: tracker.blockedWrites,
      snapshotAvailable,
      verifyResult,
      stopReason,
      trace,
      summary,
      reasoningContent: lastReasoning,
      finishedAt
    });

    progress.pushRun({
      status: "max_steps_reached",
      providerId: lastMeta.providerId,
      providerName: lastMeta.providerName,
      model: lastMeta.model,
      step: stepsExecuted,
      maxSteps,
      currentAction: stopReason ? "已触发软故障早停" : "已达最大步数上限",
      summary,
      modifiedFiles: tracker.modifiedFiles,
      createdFiles: tracker.createdFiles,
      finishedAt
    });
    progress.pushStep({
      step: stepsExecuted,
      action: stopReason ? "触发早停保护，输出收尾摘要" : "已达最大步数上限，输出收尾摘要",
      tool: "wrap-up",
      phase: "done",
      ok: true,
      detail: summary.slice(0, 400)
    });

    return {
      runId: run.id,
      resumableTtlSec: resumeTtlSec,
      ...(resumeRunId ? { resumedFrom: resumeRunId } : {}),
      status: endStatus,
      ...(stopReason ? { stopReason } : {}),
      providerId: lastMeta.providerId,
      providerName: lastMeta.providerName,
      model: lastMeta.model,
      fallbackUsed: lastMeta.fallbackUsed,
      steps: stepsExecuted,
      usage: totalUsage,
      durationMs: finishedAt - run.startedAt,
      createdFiles: tracker.createdFiles,
      modifiedFiles: tracker.modifiedFiles,
      blockedWrites: tracker.blockedWrites,
      snapshotAvailable,
      ...(verifyResult ? { verifyResult } : {}),
      summary,
      trace
    };
  } catch (err) {
    const finishedAt = Date.now();
    const errMsg = err?.message || String(err);
    const snapshotAvailable = snapshotManager.finalize();
    store.updateRun(run.id, {
      status: "failed",
      providerId: lastMeta.providerId,
      providerName: lastMeta.providerName,
      model: lastMeta.model,
      fallbackUsed: lastMeta.fallbackUsed,
      attempts: allAttempts.slice(-20),
      usage: totalUsage,
      createdFiles: tracker.createdFiles,
      modifiedFiles: tracker.modifiedFiles,
      blockedWrites: tracker.blockedWrites,
      snapshotAvailable,
      trace,
      error: errMsg,
      finishedAt
    });

    progress.pushRun({
      status: "error",
      providerId: lastMeta.providerId,
      providerName: lastMeta.providerName,
      model: lastMeta.model,
      currentAction: "执行中断",
      summary: "",
      error: errMsg,
      modifiedFiles: tracker.modifiedFiles,
      createdFiles: tracker.createdFiles,
      finishedAt
    });
    progress.pushStep({
      action: `执行失败：${errMsg}`,
      tool: "error",
      phase: "error",
      ok: false,
      detail: errMsg.slice(0, 400)
    });
    throw err;
  }
}

export async function generateOnce(store, opts = {}) {
  const prompt = String(opts.prompt || "").trim();
  if (!prompt) throw new Error("缺少 prompt 参数");

  const cfg = store.readRawConfig();
  const profileName = String(opts.profile || cfg.routing?.defaultProfile || "default").trim();
  const route = cfg.routing?.profiles?.[profileName] || cfg.routing?.profiles?.[cfg.routing?.defaultProfile] || null;
  const profileLabel = store.getProfileLabel ? store.getProfileLabel(profileName, cfg) : (route?.label || profileName);
  const candidates = resolveCandidates(store, {
    profile: profileName,
    provider: opts.provider,
    model: opts.model
  });

  const run = store.createRun({
    kind: "generate",
    task: prompt.slice(0, 500),
    profile: profileName,
    profileLabel
  });

  const progress = createProgressWriter(store, {
    runId: run.id,
    kind: "generate",
    status: "running",
    profile: profileName,
    profileLabel,
    taskPreview: prompt.slice(0, 500),
    step: 0,
    maxSteps: 1,
    currentAction: "正在调用外部模型生成",
    startedAt: run.startedAt
  });
  progress.pushRun();
  progress.pushStep({ step: 0, action: "单轮生成任务已派发", tool: "dispatch", phase: "start", ok: true });

  const messages = [];
  const sysParts = [];
  if (route?.systemPrompt && String(route.systemPrompt).trim()) {
    sysParts.push(String(route.systemPrompt).trim());
  }
  if (opts.system && String(opts.system).trim()) {
    sysParts.push(String(opts.system).trim());
  }
  if (sysParts.length > 0) {
    messages.push({ role: "system", content: sysParts.join("\n\n") });
  }
  messages.push({ role: "user", content: prompt });

  const started = Date.now();
  try {
    const res = await callWithFallback({
      store,
      candidates,
      messages,
      tools: [],
      temperature: opts.temperature,
      maxTokens: opts.maxTokens
    });
    const finishedAt = Date.now();
    const latencyMs = finishedAt - started;

    store.updateRun(run.id, {
      status: "completed",
      providerId: res.providerId,
      providerName: res.providerName,
      model: res.model,
      fallbackUsed: res.fallbackUsed,
      attempts: res.attempts,
      steps: 1,
      usage: res.usage,
      summary: res.content,
      reasoningContent: res.reasoningContent || "",
      finishedAt,
      durationMs: latencyMs
    });

    const finalText = String(res.content || "");
    progress.pushRun({
      status: "completed",
      providerId: res.providerId,
      providerName: res.providerName,
      model: res.model,
      step: 1,
      maxSteps: 1,
      currentAction: "生成完成",
      summary: finalText.slice(0, 4000),
      finishedAt
    });
    progress.pushStep({
      step: 1,
      action: "生成完成",
      tool: "generate",
      phase: "done",
      ok: true,
      detail: summarizeToolResult(finalText).slice(0, 400)
    });

    return {
      runId: run.id,
      text: res.content,
      reasoningContent: res.reasoningContent || "",
      providerId: res.providerId,
      providerName: res.providerName,
      model: res.model,
      fallbackUsed: res.fallbackUsed,
      attempts: res.attempts,
      usage: res.usage,
      latencyMs
    };
  } catch (err) {
    const finishedAt = Date.now();
    const errMsg = err?.message || String(err);
    store.updateRun(run.id, {
      status: "failed",
      error: errMsg,
      finishedAt,
      durationMs: finishedAt - started
    });
    progress.pushRun({
      status: "error",
      currentAction: "生成中断",
      summary: "",
      error: errMsg,
      finishedAt
    });
    progress.pushStep({
      step: 0,
      action: `生成失败：${errMsg}`,
      tool: "error",
      phase: "error",
      ok: false,
      detail: errMsg.slice(0, 400)
    });
    throw err;
  }
}
