// 苍蓝协奏台 · 会话线程合并 + 上下文水位进度条 + 类侧边栏对话流视图
(function () {
  const STYLE_ID = "eo-thread-ui-style";
  if (!document.getElementById(STYLE_ID)) {
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      .eo-ctx-meter {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        min-width: 168px;
        max-width: 260px;
      }
      .eo-ctx-bar {
        position: relative;
        width: 68px;
        height: 6px;
        border-radius: 999px;
        background: rgba(148, 163, 184, 0.22);
        overflow: hidden;
        flex-shrink: 0;
      }
      .eo-ctx-fill {
        position: absolute;
        left: 0;
        top: 0;
        bottom: 0;
        border-radius: 999px;
        transition: width 0.25s ease;
      }
      .eo-ctx-fill.low { background: linear-gradient(90deg, #34d399, #38bdf8); }
      .eo-ctx-fill.mid { background: linear-gradient(90deg, #fbbf24, #f59e0b); }
      .eo-ctx-fill.high { background: linear-gradient(90deg, #fb7185, #ef4444); }
      .eo-ctx-text {
        font-size: 11.5px;
        color: var(--muted, #94a3b8);
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .eo-ctx-text strong { color: var(--ink, #e2e8f0); font-weight: 600; }

      .eo-thread-shell {
        display: flex;
        flex-direction: column;
        gap: 12px;
        margin-top: 8px;
      }
      .eo-thread-header {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 8px 10px;
        border-radius: 9px;
        background: var(--panel-2, rgba(15, 23, 42, 0.55));
        border: 1px solid var(--border, rgba(148, 163, 184, 0.16));
      }
      .eo-thread-header .eo-ctx-bar { width: 110px; height: 7px; }

      .eo-chat-stream {
        display: flex;
        flex-direction: column;
        gap: 14px;
        max-height: 560px;
        overflow-y: auto;
        padding: 4px 2px 6px 2px;
      }
      .eo-turn-block {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .eo-turn-divider {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 11px;
        color: var(--muted, #94a3b8);
        margin: 2px 0;
      }
      .eo-turn-divider::before,
      .eo-turn-divider::after {
        content: "";
        flex: 1;
        height: 1px;
        background: var(--border, rgba(148, 163, 184, 0.16));
      }
      .eo-msg-user {
        align-self: flex-end;
        max-width: 88%;
        padding: 9px 13px;
        border-radius: 13px 13px 4px 13px;
        background: rgba(56, 189, 248, 0.14);
        border: 1px solid rgba(56, 189, 248, 0.32);
        color: var(--ink, #e2e8f0);
        font-size: 12.5px;
        line-height: 1.55;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .eo-msg-user-meta {
        font-size: 10.5px;
        color: #38bdf8;
        margin-bottom: 4px;
        font-weight: 600;
      }
      .eo-msg-assistant {
        display: flex;
        flex-direction: column;
        gap: 7px;
        padding: 10px 12px;
        border-radius: 12px;
        background: var(--panel-2, rgba(15, 23, 42, 0.45));
        border: 1px solid var(--border, rgba(148, 163, 184, 0.16));
      }
      .eo-msg-assistant-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 11.5px;
        color: var(--muted, #94a3b8);
      }
      .eo-thought-box {
        border: 1px solid rgba(124, 156, 255, 0.24);
        background: rgba(124, 156, 255, 0.06);
        border-radius: 8px;
        padding: 6px 9px;
        font-size: 12px;
      }
      .eo-thought-box > summary {
        cursor: pointer;
        color: var(--accent, #7c9cff);
        font-weight: 500;
        user-select: none;
        list-style: none;
      }
      .eo-thought-box > summary::-webkit-details-marker { display: none; }
      .eo-thought-body {
        margin-top: 6px;
        padding-top: 6px;
        border-top: 1px dashed rgba(124, 156, 255, 0.22);
        color: var(--muted, #94a3b8);
        white-space: pre-wrap;
        word-break: break-word;
        font-size: 11.5px;
        line-height: 1.5;
        max-height: 220px;
        overflow-y: auto;
      }
      .eo-tool-list {
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .eo-tool-chip {
        border: 1px solid var(--border, rgba(148, 163, 184, 0.16));
        background: var(--panel, rgba(15, 23, 42, 0.35));
        border-radius: 7px;
        padding: 5px 9px;
        font-size: 12px;
      }
      .eo-tool-chip > summary {
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        user-select: none;
        list-style: none;
      }
      .eo-tool-chip > summary::-webkit-details-marker { display: none; }
      .eo-tool-title {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .eo-tool-target {
        color: var(--ink, #e2e8f0);
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 11.5px;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .eo-tool-status {
        font-size: 11px;
        flex-shrink: 0;
      }
      .eo-tool-status.ok { color: var(--ok, #3ddc97); }
      .eo-tool-status.err { color: var(--danger, #f87171); }
      .eo-tool-body {
        margin-top: 6px;
        padding-top: 6px;
        border-top: 1px dashed var(--border, rgba(148, 163, 184, 0.18));
        font-size: 11.5px;
        display: flex;
        flex-direction: column;
        gap: 5px;
      }
      .eo-tool-pre {
        margin: 0;
        padding: 6px 8px;
        border-radius: 6px;
        background: rgba(0, 0, 0, 0.24);
        color: var(--muted, #cbd5e1);
        font-size: 11px;
        overflow-x: auto;
        max-height: 160px;
        white-space: pre-wrap;
        word-break: break-all;
      }
      .eo-assistant-md {
        font-size: 12.5px;
        line-height: 1.6;
        color: var(--ink, #e2e8f0);
      }
      .eo-assistant-md p { margin: 4px 0; }
      .eo-assistant-md pre {
        margin: 6px 0;
        padding: 8px 10px;
        border-radius: 7px;
        background: rgba(0, 0, 0, 0.28);
        overflow-x: auto;
        font-size: 11.5px;
      }
      .eo-assistant-md code {
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 11.5px;
      }

      /* 宽屏会话阅读弹窗 */
      .eo-thread-modal-backdrop {
        position: fixed;
        inset: 0;
        z-index: 9990;
        background: rgba(2, 6, 23, 0.78);
        backdrop-filter: blur(6px);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 14px;
      }
      .eo-thread-modal-backdrop.hidden { display: none !important; }
      .eo-thread-modal {
        width: min(96vw, 1380px);
        height: 92vh;
        max-height: 92vh;
        display: flex;
        flex-direction: column;
        border-radius: 14px;
        background: var(--panel, #0f172a);
        border: 1px solid rgba(56, 189, 248, 0.32);
        box-shadow: 0 24px 64px rgba(0, 0, 0, 0.58);
        overflow: hidden;
      }
      .eo-thread-modal-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 12px 16px;
        border-bottom: 1px solid var(--border, rgba(148, 163, 184, 0.18));
        background: var(--panel-2, rgba(15, 23, 42, 0.85));
        flex-shrink: 0;
      }
      .eo-thread-modal-title-wrap {
        min-width: 0;
        flex: 1;
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .eo-thread-modal-title {
        font-size: 14px;
        font-weight: 600;
        color: var(--ink, #f1f5f9);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .eo-thread-modal-meta {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
        font-size: 12px;
      }
      .eo-thread-modal-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .eo-thread-modal-body {
        flex: 1;
        min-height: 0;
        overflow-y: auto;
        padding: 16px 20px 24px 20px;
      }
      .eo-thread-modal-body .eo-chat-stream {
        max-height: none;
        overflow: visible;
        gap: 18px;
      }
      .eo-thread-modal-body .eo-msg-user {
        max-width: 82%;
        font-size: 13.5px;
        padding: 11px 16px;
      }
      .eo-thread-modal-body .eo-msg-assistant {
        padding: 14px 16px;
        gap: 10px;
      }
      .eo-thread-modal-body .eo-assistant-md {
        font-size: 13.5px;
        line-height: 1.7;
      }
      .eo-thread-modal-body .eo-tool-pre,
      .eo-thread-modal-body .eo-thought-body {
        max-height: 420px;
        font-size: 12px;
      }
    `;
    document.head.appendChild(style);
  }

  function esc(str) {
    return typeof window.escapeHtml === "function"
      ? window.escapeHtml(str)
      : String(str ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
  }

  function fmtTokens(n) {
    const v = Math.max(0, Math.round(Number(n) || 0));
    if (v >= 1000000) return (v / 1000000).toFixed(2).replace(/\.00$/, "") + "M";
    if (v >= 1000) return (v / 1000).toFixed(v >= 100000 ? 0 : 1).replace(/\.0$/, "") + "K";
    return String(v);
  }

  function estimateWindow(model) {
    const s = String(model || "");
    if (/gemini[-_.\s]?[1234]|gemini[-_.\s]?pro|gemini[-_.\s]?flash/i.test(s)) return 1000000;
    if (/qwen[-_.\s]?4|qwen[-_.\s]?3\.?8|kimi[-_.\s]?k[23]/i.test(s)) return 256000;
    if (/gpt[-_.\s]?[56]|codex/i.test(s)) return 272000;
    if (/claude|sonnet|opus|haiku|minimax[-_.\s]?m[34]|glm[-_.\s]?5|o[134]/i.test(s)) return 200000;
    return 128000;
  }

  function resolveContextData(run) {
    const win = Number(run?.contextWindow) > 0 ? Number(run.contextWindow) : estimateWindow(run?.model);
    let used = Number(run?.contextTokens) || 0;
    if (!used && run?.usage) {
      const p = Number(run.usage.promptTokens) || 0;
      const c = Number(run.usage.completionTokens) || 0;
      const steps = Math.max(1, Number(run.steps) || 1);
      used = steps > 1 && p > 0 ? Math.round((p / steps) * 1.35) : (p + c);
    }
    const pct = win > 0 ? Math.min(100, Number(((used / win) * 100).toFixed(1))) : 0;
    const total = Number(run?.usage?.totalTokens) || 0;
    const cls = pct >= 85 ? "high" : pct >= 60 ? "mid" : "low";
    return { used, win, pct, total, cls };
  }

  window.eoRenderContextMeter = function (run, { detailed = false } = {}) {
    const ctx = resolveContextData(run);
    const tip = `当前会话上下文约 ${ctx.used.toLocaleString()} / ${ctx.win.toLocaleString()} tokens (${ctx.pct}%)${ctx.total ? ` · 累计消耗 ${ctx.total.toLocaleString()} tokens` : ""}`;
    const label = detailed
      ? `上下文 <strong>${fmtTokens(ctx.used)}</strong> / ${fmtTokens(ctx.win)} (<strong>${ctx.pct}%</strong>)`
      : `上下文 <strong>${fmtTokens(ctx.used)}</strong>/${fmtTokens(ctx.win)} (${ctx.pct}%)`;
    return `
      <span class="eo-ctx-meter" title="${esc(tip)}">
        <span class="eo-ctx-bar"><span class="eo-ctx-fill ${ctx.cls}" style="width:${Math.max(ctx.used > 0 ? 3 : 0, ctx.pct)}%"></span></span>
        <span class="eo-ctx-text">${label}</span>
      </span>
    `;
  };

  /**
   * 将同一续聊线程（threadId / resumedFrom 链）合并为单张会话卡片，
   * 卡片以最新一轮的状态、上下文水位与回复为主，同时保留全部 threadRunIds 以便统一归档/查看。
   */
  window.eoGroupRunsByThread = function (runs) {
    const list = Array.isArray(runs) ? runs : [];
    const byId = new Map();
    for (const r of list) {
      if (r?.id) byId.set(r.id, r);
    }
    const resolveRoot = (r) => {
      if (r?.threadId) return r.threadId;
      let cur = r?.id || "";
      const seen = new Set();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const item = byId.get(cur);
        if (item?.threadId && item.threadId !== cur) { cur = item.threadId; continue; }
        if (item?.resumedFrom && byId.has(item.resumedFrom)) { cur = item.resumedFrom; continue; }
        if (item?.resumedFrom) return item.resumedFrom;
        break;
      }
      return cur;
    };

    const groups = new Map();
    for (const r of list) {
      if (!r?.id) continue;
      const rootId = resolveRoot(r);
      if (!groups.has(rootId)) groups.set(rootId, []);
      groups.get(rootId).push(r);
    }

    const merged = [];
    for (const [rootId, items] of groups.entries()) {
      items.sort((a, b) => (Number(a.startedAt) || 0) - (Number(b.startedAt) || 0));
      const first = items[0];
      const latest = items[items.length - 1];
      const totalSteps = items.reduce((s, x) => s + (Number(x.steps) || 0), 0);
      const totalCreated = items.reduce((s, x) => s + (Number(x.createdCount) || 0), 0);
      const totalModified = items.reduce((s, x) => s + (Number(x.modifiedCount) || 0), 0);
      const totalDuration = items.reduce((s, x) => s + (Number(x.durationMs) || 0), 0);
      merged.push({
        ...latest,
        threadId: rootId,
        turnCount: items.length,
        threadRunIds: items.map((x) => x.id),
        firstTaskPreview: first.taskPreview || latest.taskPreview || "",
        steps: totalSteps,
        createdCount: totalCreated,
        modifiedCount: totalModified,
        durationMs: totalDuration || latest.durationMs || 0
      });
    }
    merged.sort((a, b) => (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0));
    return merged;
  };

  function describeToolAction(tl) {
    const name = String(tl?.tool || "tool");
    const args = tl?.args && typeof tl.args === "object" ? tl.args : {};
    if (name === "read_file") {
      const range = args.start_line || args.end_line ? `:${args.start_line || 1}-${args.end_line || ""}` : "";
      return { icon: "📖", verb: "读取", target: `${args.path || ""}${range}` };
    }
    if (name === "edit_file") return { icon: "✏️", verb: "编辑", target: String(args.path || "") };
    if (name === "write_file") return { icon: "📝", verb: "写入", target: String(args.path || "") };
    if (name === "search_files") return { icon: "🔍", verb: "搜索", target: args.query ? `"${args.query}"${args.path && args.path !== "." ? ` (${args.path})` : ""}` : String(args.path || ".") };
    if (name === "list_dir") return { icon: "📂", verb: "浏览目录", target: String(args.path || ".") };
    if (name === "run_command") return { icon: "💻", verb: "运行命令", target: String(args.command || "") };
    if (name === "verify_gate") return { icon: "🛡️", verb: "自检门禁", target: String(args.command || "") };
    return { icon: "🔧", verb: name, target: typeof tl?.args === "string" ? tl.args : JSON.stringify(args) };
  }

  function renderToolChipHtml(tl) {
    const info = describeToolAction(tl);
    const argsText = typeof tl?.args === "string" ? tl.args : JSON.stringify(tl?.args || {}, null, 2);
    const preview = String(tl?.preview || "").trim();
    const ok = tl?.ok !== false;
    return `
      <details class="eo-tool-chip">
        <summary>
          <span class="eo-tool-title">
            <span>${info.icon}</span>
            <span>${esc(info.verb)}</span>
            <span class="eo-tool-target">${esc(info.target)}</span>
          </span>
          <span class="eo-tool-status ${ok ? "ok" : "err"}">${ok ? "✓" : "✕"}</span>
        </summary>
        <div class="eo-tool-body">
          ${argsText && argsText !== "{}" ? `<pre class="eo-tool-pre">${esc(argsText)}</pre>` : ""}
          ${preview ? `<pre class="eo-tool-pre">${esc(preview)}</pre>` : ""}
        </div>
      </details>
    `;
  }

  function renderTurnHtml(turn, idx, totalTurns) {
    const md = typeof window.renderMarkdown === "function" ? window.renderMarkdown : (s) => `<p>${esc(s)}</p>`;
    const timeStr = typeof window.formatTime === "function" ? window.formatTime(turn.startedAt) : "";
    const turnTitle = totalTurns > 1 ? (idx === 0 ? "第 1 轮" : `续聊 · 第 ${idx + 1} 轮`) : "本次对话";
    const statusLabel = typeof window.formatRunStatusLabel === "function" ? window.formatRunStatusLabel(turn.status) : (turn.status || "");

    const stepsHtml = (Array.isArray(turn.trace) ? turn.trace : []).map((st) => {
      const parts = [];
      if (st.reasoning) {
        parts.push(`
          <details class="eo-thought-box">
            <summary>💭 思考过程（第 ${st.step} 步）</summary>
            <div class="eo-thought-body">${esc(st.reasoning)}</div>
          </details>
        `);
      }
      if (st.assistantText && String(st.assistantText).trim()) {
        parts.push(`<div class="eo-assistant-md">${md(st.assistantText)}</div>`);
      }
      if (Array.isArray(st.tools) && st.tools.length > 0) {
        parts.push(`<div class="eo-tool-list">${st.tools.map(renderToolChipHtml).join("")}</div>`);
      }
      return parts.join("");
    }).filter(Boolean).join("");

    const hasStepReasoning = (turn.trace || []).some((st) => Boolean(st.reasoning));
    const fallbackReasoningHtml = !hasStepReasoning && turn.reasoningContent
      ? `<details class="eo-thought-box"><summary>💭 思考过程</summary><div class="eo-thought-body">${esc(turn.reasoningContent)}</div></details>`
      : "";

    const extrasHtml = typeof window.renderV15RunExtras === "function" ? window.renderV15RunExtras(turn) : "";
    const files = [
      ...(turn.createdFiles || []).map((f) => `+ ${f}`),
      ...(turn.modifiedFiles || []).map((f) => `~ ${f}`)
    ];

    return `
      <div class="eo-turn-block">
        ${totalTurns > 1 ? `<div class="eo-turn-divider">${esc(turnTitle)} · ${esc(timeStr)} · ${esc(statusLabel)}</div>` : ""}
        <div class="eo-msg-user">
          <div class="eo-msg-user-meta">${idx === 0 ? "主脑派发指令" : `续聊追问（第 ${idx + 1} 轮）`}</div>
          <div>${esc(turn.task || "(无指令正文)")}</div>
        </div>
        <div class="eo-msg-assistant">
          <div class="eo-msg-assistant-head">
            <span>🤖 <strong>${esc(turn.model || turn.providerId || "外部执行手")}</strong>${turn.steps ? ` · ${turn.steps} 步` : ""}${turn.durationMs ? ` · ${(turn.durationMs / 1000).toFixed(1)}s` : ""}</span>
            <span>${esc(statusLabel)}</span>
          </div>
          ${extrasHtml}
          ${fallbackReasoningHtml}
          ${stepsHtml}
          ${turn.summary ? `<div class="eo-assistant-md">${md(turn.summary)}</div>` : ""}
          ${files.length ? `<div class="hint" style="font-size:11.5px;">📁 涉及文件：<code>${esc(files.join("  "))}</code></div>` : ""}
          ${turn.error ? `<pre class="codebox" style="color:var(--danger);margin:4px 0 0 0;">${esc(turn.error)}</pre>` : ""}
        </div>
      </div>
    `;
  }

  window.eoRenderThreadDetail = function (detail) {
    if (!detail) return '<div class="run-detail"><span class="hint">正在加载完整会话...</span></div>';
    const turns = Array.isArray(detail.thread?.turns) && detail.thread.turns.length > 0
      ? detail.thread.turns
      : [detail];
    const latest = turns[turns.length - 1] || detail;
    const profKey = String(latest.profile || "").trim();
    const profLabel = profKey && typeof window.resolveProfileLabel === "function"
      ? window.resolveProfileLabel(profKey, latest.profileLabel)
      : (latest.profileLabel || profKey);
    const profDisplay = profKey ? (profLabel && profLabel !== profKey ? `${profLabel} (${profKey})` : profKey) : "";

    return `
      <div class="run-detail">
        <div class="eo-thread-shell">
          <div class="eo-thread-header">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;">
              ${profDisplay ? `<span class="badge neutral">角色 · ${esc(profDisplay)}</span>` : ""}
              ${latest.mode ? `<span class="badge neutral">模式 · ${esc(latest.mode)}</span>` : ""}
              ${turns.length > 1 ? `<span class="badge" style="background:rgba(56,189,248,0.14);color:#38bdf8;">💬 ${turns.length} 轮连续对话</span>` : ""}
              ${latest.cwd ? `<span class="hint" style="font-size:11px;">📂 ${esc(latest.cwd)}</span>` : ""}
            </div>
            <div>${window.eoRenderContextMeter(latest, { detailed: true })}</div>
          </div>
          <div class="eo-chat-stream">
            ${turns.map((t, i) => renderTurnHtml(t, i, turns.length)).join("")}
          </div>
        </div>
      </div>
    `;
  };

  function ensureThreadModal() {
    let backdrop = document.getElementById("eo-thread-modal-backdrop");
    if (backdrop) return backdrop;
    backdrop = document.createElement("div");
    backdrop.id = "eo-thread-modal-backdrop";
    backdrop.className = "modal-backdrop eo-thread-modal-backdrop hidden";
    backdrop.innerHTML = `
      <div class="eo-thread-modal" role="dialog" aria-modal="true">
        <div class="eo-thread-modal-head">
          <div class="eo-thread-modal-title-wrap">
            <div class="eo-thread-modal-title" id="eo-tm-title">会话详情</div>
            <div class="eo-thread-modal-meta" id="eo-tm-meta"></div>
          </div>
          <div class="eo-thread-modal-actions">
            <button type="button" class="btn sm" id="eo-tm-toggle-all">展开全部步骤</button>
            <button type="button" class="btn sm" id="eo-tm-close">关闭 (Esc)</button>
          </div>
        </div>
        <div class="eo-thread-modal-body" id="eo-tm-body"></div>
      </div>
    `;
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) window.eoCloseThreadModal();
    });
    backdrop.querySelector("#eo-tm-close").onclick = () => window.eoCloseThreadModal();
    backdrop.querySelector("#eo-tm-toggle-all").onclick = () => {
      const body = document.getElementById("eo-tm-body");
      const btn = document.getElementById("eo-tm-toggle-all");
      if (!body || !btn) return;
      const details = Array.from(body.querySelectorAll("details"));
      const shouldOpen = details.some((d) => !d.open);
      details.forEach((d) => { d.open = shouldOpen; });
      btn.textContent = shouldOpen ? "折叠全部步骤" : "展开全部步骤";
    };
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !backdrop.classList.contains("hidden")) {
        window.eoCloseThreadModal();
      }
    });
    document.body.appendChild(backdrop);
    return backdrop;
  }

  window.eoCloseThreadModal = function () {
    const backdrop = document.getElementById("eo-thread-modal-backdrop");
    if (backdrop) backdrop.classList.add("hidden");
  };

  function renderModalContent(detail) {
    const titleEl = document.getElementById("eo-tm-title");
    const metaEl = document.getElementById("eo-tm-meta");
    const bodyEl = document.getElementById("eo-tm-body");
    const toggleBtn = document.getElementById("eo-tm-toggle-all");
    if (!bodyEl) return;
    if (toggleBtn) toggleBtn.textContent = "展开全部步骤";
    const turns = Array.isArray(detail?.thread?.turns) && detail.thread.turns.length > 0
      ? detail.thread.turns
      : (detail ? [detail] : []);
    const first = turns[0] || detail || {};
    const latest = turns[turns.length - 1] || detail || {};
    const statusLabel = typeof window.formatRunStatusLabel === "function" ? window.formatRunStatusLabel(latest.status) : (latest.status || "");
    const statusClass = latest.status === "completed" ? "ok" : latest.status === "failed" ? "danger" : latest.status === "running" ? "" : "warn";
    if (titleEl) {
      titleEl.textContent = first.task || first.taskPreview || "会话详情";
    }
    if (metaEl) {
      metaEl.innerHTML = `
        <span class="badge ${statusClass}">${esc(statusLabel)}</span>
        ${turns.length > 1 ? `<span class="badge" style="background:rgba(56,189,248,0.14);color:#38bdf8;">💬 ${turns.length} 轮连续对话</span>` : ""}
        ${latest.model ? `<span class="badge neutral">${esc(latest.providerId ? `${latest.providerId} : ${latest.model}` : latest.model)}</span>` : ""}
        ${window.eoRenderContextMeter(latest, { detailed: true })}
      `;
    }
    bodyEl.innerHTML = `
      <div class="eo-chat-stream">
        ${turns.map((t, i) => renderTurnHtml(t, i, turns.length)).join("")}
      </div>
    `;
    bodyEl.scrollTop = 0;
  }

  window.eoOpenThreadModal = async function (runId) {
    const backdrop = ensureThreadModal();
    const bodyEl = document.getElementById("eo-tm-body");
    const titleEl = document.getElementById("eo-tm-title");
    const metaEl = document.getElementById("eo-tm-meta");
    backdrop.classList.remove("hidden");
    const cached = typeof window.runDetailsCache === "object" && window.runDetailsCache ? window.runDetailsCache[runId] : null;
    if (cached) {
      renderModalContent(cached);
    } else {
      if (titleEl) titleEl.textContent = "正在加载会话...";
      if (metaEl) metaEl.innerHTML = "";
      if (bodyEl) bodyEl.innerHTML = '<div class="hint" style="padding:20px;">正在加载完整会话内容...</div>';
    }
    try {
      const apiFn = typeof window.api === "function" ? window.api : null;
      const res = apiFn
        ? await apiFn("/api/run?id=" + encodeURIComponent(runId))
        : await fetch("/api/run?id=" + encodeURIComponent(runId)).then((r) => r.json());
      if (res?.run) {
        if (typeof window.runDetailsCache === "object" && window.runDetailsCache) {
          window.runDetailsCache[runId] = res.run;
        }
        if (!backdrop.classList.contains("hidden")) {
          renderModalContent(res.run);
        }
      }
    } catch (e) {
      if (bodyEl && !cached) {
        bodyEl.innerHTML = `<div class="hint" style="color:var(--danger);padding:20px;">加载失败：${esc(e?.message || String(e))}</div>`;
      }
    }
  };
})();
