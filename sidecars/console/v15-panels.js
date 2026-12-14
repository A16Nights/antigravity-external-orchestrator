/* 苍蓝协奏台 v1.6 扩展面板：省流账本（含缓存命中计价）& 渠道实战画像 + 单次派单原子回滚（冲突二次确认）+ 续聊/写域/自检/过度外派渲染 */
(function () {
  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtNum(n) {
    const v = Number(n || 0);
    if (v >= 1e6) return (v / 1e6).toFixed(2) + "M";
    if (v >= 1e3) return (v / 1e3).toFixed(1) + "k";
    return String(Math.round(v));
  }

  function fmtMs(ms) {
    const v = Number(ms || 0);
    if (!v) return "-";
    if (v < 1000) return `${v}ms`;
    return `${(v / 1000).toFixed(1)}s`;
  }

  async function apiCall(url, opts) {
    if (typeof window.api === "function") return window.api(url, opts);
    const r = await fetch(url, opts);
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || "Request failed");
    return data;
  }

  // index.html 中 state / runDetailsCache 为顶层 let（共享全局词法作用域，不挂在 window 上）
  function getState() {
    try { return typeof state !== "undefined" ? state : null; } catch { return null; }
  }
  function setState(next) {
    try { if (next && typeof state !== "undefined") state = next; } catch {}
  }
  function getDetailsCache() {
    try { return typeof runDetailsCache !== "undefined" ? runDetailsCache : null; } catch { return null; }
  }

  function showToast(msg, isErr) {
    if (typeof window.toast === "function") window.toast(msg, isErr);
  }

  // 1. 扩展任务详情渲染：在原有详情上方追加 v1.5 徽章栏、写域拦截列表、自检结果、过度外派提示与一键回滚按钮
  window.renderV15RunExtras = function renderV15RunExtras(detail) {
    if (!detail) return "";
    const badges = [];
    if (detail.resumedFrom) {
      badges.push(`<span class="badge neutral">续聊自 ${esc(detail.resumedFrom)}</span>`);
    }
    if (Array.isArray(detail.allowedPaths) && detail.allowedPaths.length > 0) {
      badges.push(`<span class="badge neutral">写域锁定: ${esc(detail.allowedPaths.join(", "))}</span>`);
    }
    if (detail.verifyResult) {
      badges.push(
        detail.verifyResult.ok
          ? `<span class="badge ok">自检通过 (${detail.verifyResult.rounds || 1} 轮)</span>`
          : `<span class="badge err">自检未通过 (exit=${detail.verifyResult.exitCode})</span>`
      );
    }
    if (detail.status === "loop_stopped") {
      badges.push(`<span class="badge err">死循环早停</span>`);
    } else if (detail.status === "budget_stopped") {
      badges.push(`<span class="badge err">预算/耗时早停</span>`);
    }
    if (detail.overDelegatedHint) {
      badges.push(`<span class="badge neutral" title="${esc(detail.overDelegatedHint)}">可直出（可能过度外派）</span>`);
    }
    if (detail.rolledBackAt || detail.snapshot?.rolledBackAt) {
      badges.push(`<span class="badge ok">已回滚</span>`);
    }

    const snap = detail.snapshot;
    const canRollback = Boolean(
      (snap && snap.fileCount > 0) ||
      (detail.snapshotAvailable && ((detail.modifiedFiles?.length || 0) + (detail.createdFiles?.length || 0) > 0))
    );
    const alreadyRolledBack = Boolean(detail.rolledBackAt || snap?.rolledBackAt);

    let rollbackBar = "";
    if (canRollback) {
      const fileCount = snap?.fileCount || ((detail.modifiedFiles?.length || 0) + (detail.createdFiles?.length || 0));
      rollbackBar = `
        <div style="margin-top:8px;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:7px 10px;border-radius:8px;background:var(--panel-2);border:1px solid var(--border);">
          <span class="hint" style="margin:0;">原子快照已备份 <strong>${fileCount}</strong> 个文件${alreadyRolledBack ? "（已执行过回滚，仍可再次还原）" : ""}</span>
          <button type="button" class="btn sm danger" onclick="window.rollbackOrchestratorRun('${esc(detail.id || detail.runId)}')">↩ 一键回滚本次派单</button>
        </div>
      `;
    }

    let blockedHtml = "";
    if (Array.isArray(detail.blockedWrites) && detail.blockedWrites.length > 0) {
      blockedHtml = `
        <div style="margin-top:8px;padding:7px 10px;border-radius:8px;border:1px solid rgba(248,113,113,.45);background:rgba(248,113,113,.08);">
          <div class="hint" style="margin:0 0 4px;color:var(--danger);"><strong>写域越界拦截 (${detail.blockedWrites.length} 次)：</strong></div>
          ${detail.blockedWrites.map((b) => `<div style="font-size:11.5px;color:var(--muted);">• [${esc(b.tool)}] <code>${esc(b.path)}</code> — ${esc(b.reason || "WRITE_BLOCKED")}</div>`).join("")}
        </div>
      `;
    }

    let verifyHtml = "";
    if (detail.verifyResult) {
      const vr = detail.verifyResult;
      verifyHtml = `
        <div style="margin-top:8px;padding:7px 10px;border-radius:8px;background:var(--panel-2);border:1px solid var(--border);">
          <div class="hint" style="margin:0;"><strong>执行后自检门禁：</strong><code>${esc(vr.command)}</code> · ${vr.ok ? "通过" : `失败 (exit=${vr.exitCode})`} · 共 ${vr.rounds || 1} 轮</div>
          ${!vr.ok && (vr.stderr || vr.stdout) ? `<pre class="codebox" style="margin-top:6px;max-height:140px;">${esc((vr.stderr || vr.stdout).slice(0, 1200))}</pre>` : ""}
        </div>
      `;
    }

    let hintHtml = "";
    if (detail.overDelegatedHint) {
      hintHtml = `<div class="hint" style="margin-top:6px;color:var(--warn, #f59e0b);">💡 ${esc(detail.overDelegatedHint)}</div>`;
    }

    return `
      ${badges.length ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:6px;">${badges.join("")}</div>` : ""}
      ${rollbackBar}
      ${blockedHtml}
      ${verifyHtml}
      ${hintHtml}
    `;
  };

  // 回滚接口需要拿到 409 冲突明细，不走会吞掉响应体的 api()
  async function postRollback(runId, force) {
    const headers = { "Content-Type": "application/json" };
    try { if (typeof TOKEN !== "undefined" && TOKEN) headers["X-Codeium-Sidecar-Token"] = TOKEN; } catch {}
    const r = await fetch("/api/run/rollback", { method: "POST", headers, body: JSON.stringify({ runId, force: Boolean(force) }) });
    const data = await r.json().catch(() => ({}));
    return { status: r.status, ok: r.ok, data };
  }

  window.rollbackOrchestratorRun = async function rollbackOrchestratorRun(runId) {
    if (!runId) return;
    if (!await window.azureConfirm({ title: "回滚派单", okText: "确认回滚", message: `确定要一键回滚派单 ${runId} 的全部文件改动吗？\n\n• 原有文件将恢复为修改前内容\n• 本次新建的文件将被删除` })) {
      return;
    }
    try {
      let resp = await postRollback(runId, false);
      if (resp.status === 409 && Array.isArray(resp.data.conflicts)) {
        const list = resp.data.conflicts
          .slice(0, 20)
          .map((c) => `• ${c.path}（${c.reason === "deleted" ? "已被删除" : c.reason === "recreated" ? "已被重新创建" : "已被后续修改"}）`)
          .join("\n");
        const more = resp.data.conflicts.length > 20 ? `\n…等共 ${resp.data.conflicts.length} 个文件` : "";
        if (!await window.azureConfirm({ title: "文件冲突", okText: "强制覆盖回滚", message: `⚠ 以下文件在该次派单之后又被修改过：\n\n${list}${more}\n\n强制回滚会覆盖这些后发修改。\n点「取消」保留当前文件。` })) {
          showToast("已取消回滚，当前文件保持不变");
          return;
        }
        resp = await postRollback(runId, true);
      }
      if (!resp.ok) throw new Error(resp.data.error || `HTTP ${resp.status}`);
      const res = resp.data;
      if (res.state) setState(res.state);
      const cache = getDetailsCache();
      if (cache) {
        const fresh = await apiCall("/api/run?id=" + encodeURIComponent(runId));
        cache[runId] = fresh.run;
      }
      if (typeof window.renderAll === "function") window.renderAll();
      if (res.analytics) renderAnalyticsData(res.analytics);
      const r = res.result || {};
      showToast(`${r.forced ? "强制" : ""}回滚完成：恢复 ${(r.restored || []).length} 个文件，删除 ${(r.deleted || []).length} 个新建文件`);
    } catch (e) {
      showToast("回滚失败：" + e.message, true);
    }
  };

  // 2. 省流账本与渠道实战画像面板
  function renderAnalyticsData(analytics) {
    const container = document.getElementById("v15-analytics-root");
    if (!container) return;
    if (!analytics || !analytics.totals) {
      container.innerHTML = '<div class="hint">暂无统计数据</div>';
      return;
    }
    const t = analytics.totals;
    const channels = analytics.channels || [];
    const st = getState();
    const providers = (st && st.config && st.config.providers) || [];

    const costParts = [];
    if (t.estimatedCostCNY > 0) costParts.push(`¥${t.estimatedCostCNY.toFixed(4)}`);
    if (t.estimatedCostUSD > 0) costParts.push(`$${t.estimatedCostUSD.toFixed(4)}`);
    const costLabel = costParts.length ? costParts.join(" + ") : "未填单价";

    const kpiHtml = `
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:10px;margin-bottom:14px;">
        <div class="card" style="padding:10px 12px;margin:0;">
          <div class="hint" style="margin:0;">外部总消耗 Token</div>
          <div style="font-size:18px;font-weight:700;margin-top:4px;">${fmtNum(t.totalTokens)}</div>
          <div class="hint" style="margin:2px 0 0;font-size:11px;">入 ${fmtNum(t.promptTokens)} / 出 ${fmtNum(t.completionTokens)}${t.cachedTokensTotal ? ` · 缓存命中 ${t.cacheHitRate}%` : ""}</div>
        </div>
        <div class="card" style="padding:10px 12px;margin:0;">
          <div class="hint" style="margin:0;">估算主脑节省上下文</div>
          <div style="font-size:18px;font-weight:700;margin-top:4px;color:var(--accent);">~${fmtNum(t.estimatedSavedMainTokens)}</div>
          <div class="hint" style="margin:2px 0 0;font-size:11px;">共 ${t.totalRuns} 次派单（续聊 ${t.resumedRuns} 次）</div>
        </div>
        <div class="card" style="padding:10px 12px;margin:0;">
          <div class="hint" style="margin:0;">估算外部花费</div>
          <div style="font-size:18px;font-weight:700;margin-top:4px;">${esc(costLabel)}</div>
          <div class="hint" style="margin:2px 0 0;font-size:11px;">可在下方填各渠道单价</div>
        </div>
        <div class="card" style="padding:10px 12px;margin:0;">
          <div class="hint" style="margin:0;">质量与防护统计</div>
          <div style="font-size:18px;font-weight:700;margin-top:4px;">${t.completedRuns}/${t.totalRuns}</div>
          <div class="hint" style="margin:2px 0 0;font-size:11px;">早停 ${(t.loopStoppedRuns || 0) + (t.budgetStoppedRuns || 0)} · 回滚 ${t.rolledBackRuns} · 拦写 ${t.blockedWritesTotal}</div>
        </div>
      </div>
    `;

    const channelRows = channels.length
      ? channels.map((c) => `
          <tr style="border-top:1px solid var(--border);">
            <td style="padding:7px 8px;"><strong>${esc(c.providerName)}</strong><div class="hint" style="margin:0;font-size:11px;">${esc(c.model)}</div></td>
            <td style="padding:7px 8px;text-align:right;">${c.runs}</td>
            <td style="padding:7px 8px;text-align:right;">${c.successRate}%</td>
            <td style="padding:7px 8px;text-align:right;">${c.avgSteps}</td>
            <td style="padding:7px 8px;text-align:right;">${fmtMs(c.avgDurationMs)}</td>
            <td style="padding:7px 8px;text-align:right;">${fmtNum(c.totalTokens)}${c.cachedTokens ? `<div class="hint" style="margin:0;font-size:10.5px;">缓存 ${c.cacheHitRate}%</div>` : ""}</td>
            <td style="padding:7px 8px;text-align:right;">${c.fallbackUsed}/${c.rolledBack}/${c.overDelegated}</td>
            <td style="padding:7px 8px;text-align:right;">${c.estimatedCost > 0 ? (c.currency === "USD" ? "$" : "¥") + c.estimatedCost.toFixed(4) : "-"}</td>
          </tr>
        `).join("")
      : `<tr><td colspan="8" style="padding:14px;text-align:center;" class="hint">还没有足够的历史派单记录，跑几次任务后这里会自动生成渠道实战画像~</td></tr>`;

    const pricingRows = providers.map((p) => {
      const pr = p.pricing || { inputPer1M: 0, outputPer1M: 0, currency: "CNY" };
      return `
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 0;border-top:1px solid var(--border);">
          <span style="min-width:120px;font-size:12.5px;font-weight:600;">${esc(p.name)}</span>
          <select id="pr-cur-${esc(p.id)}" style="width:74px;padding:4px 6px;">
            <option value="CNY" ${pr.currency !== "USD" ? "selected" : ""}>CNY ¥</option>
            <option value="USD" ${pr.currency === "USD" ? "selected" : ""}>USD $</option>
          </select>
          <input id="pr-in-${esc(p.id)}" type="number" step="0.01" min="0" value="${pr.inputPer1M || 0}" placeholder="输入/1M" style="width:96px;padding:4px 8px;" title="输入单价（每百万 Token）" />
          <input id="pr-out-${esc(p.id)}" type="number" step="0.01" min="0" value="${pr.outputPer1M || 0}" placeholder="输出/1M" style="width:96px;padding:4px 8px;" title="输出单价（每百万 Token）" />
          <input id="pr-cached-${esc(p.id)}" type="number" step="0.01" min="0" value="${pr.cachedInputPer1M ?? ""}" placeholder="缓存命中/1M" style="width:110px;padding:4px 8px;" title="缓存命中输入单价（可选，留空则按输入单价计）" />
          <button type="button" class="btn sm" onclick="window.saveProviderPricing('${esc(p.id)}')">保存单价</button>
        </div>
      `;
    }).join("");

    container.innerHTML = `
      ${kpiHtml}
      <div class="card" style="margin-bottom:12px;">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
          <h3 style="margin:0;font-size:14px;">渠道与模型实战画像</h3>
          <button type="button" class="btn sm" onclick="window.loadV15Analytics()">刷新统计</button>
        </div>
        <div style="overflow-x:auto;">
          <table style="width:100%;border-collapse:collapse;font-size:12px;">
            <thead>
              <tr class="hint" style="text-align:right;">
                <th style="text-align:left;padding:6px 8px;">渠道 / 模型</th>
                <th style="padding:6px 8px;">次数</th>
                <th style="padding:6px 8px;">成功率</th>
                <th style="padding:6px 8px;">均步数</th>
                <th style="padding:6px 8px;">均耗时</th>
                <th style="padding:6px 8px;">总 Token</th>
                <th style="padding:6px 8px;" title="Fallback次数 / 回滚次数 / 过度外派提示次数">容灾/回滚/直出</th>
                <th style="padding:6px 8px;">估算花费</th>
              </tr>
            </thead>
            <tbody>${channelRows}</tbody>
          </table>
        </div>
      </div>
      <div class="card">
        <h3 style="margin:0 0 4px;font-size:14px;">渠道参考单价配置（每 1M Token）</h3>
        <div class="hint" style="margin:0 0 8px;">填好各渠道的输入 / 输出单价后，上方会自动算出外部实际花费（可选，不填不影响调度）。缓存命中单价可留空，留空时按输入单价计算。</div>
        ${pricingRows || '<div class="hint">尚未配置模型渠道</div>'}
      </div>
    `;
  }

  window.loadV15Analytics = async function loadV15Analytics() {
    try {
      const res = await apiCall("/api/analytics");
      renderAnalyticsData(res.analytics);
    } catch (e) {
      const container = document.getElementById("v15-analytics-root");
      if (container) container.innerHTML = `<div class="hint" style="color:var(--danger);">加载统计失败：${esc(e.message)}</div>`;
    }
  };

  window.saveProviderPricing = async function saveProviderPricing(id) {
    try {
      const currency = document.getElementById("pr-cur-" + id)?.value || "CNY";
      const inputPer1M = Number(document.getElementById("pr-in-" + id)?.value || 0);
      const outputPer1M = Number(document.getElementById("pr-out-" + id)?.value || 0);
      const cachedRaw = document.getElementById("pr-cached-" + id)?.value;
      const cachedInputPer1M = cachedRaw === undefined || cachedRaw === "" ? null : Number(cachedRaw);
      const res = await apiCall("/api/provider/pricing", {
        method: "POST",
        body: JSON.stringify({ id, pricing: { currency, inputPer1M, outputPer1M, cachedInputPer1M } })
      });
      if (res.state) setState(res.state);
      if (res.analytics) renderAnalyticsData(res.analytics);
      showToast("渠道单价已保存，账本已刷新");
    } catch (e) {
      showToast("保存单价失败：" + e.message, true);
    }
  };
})();
