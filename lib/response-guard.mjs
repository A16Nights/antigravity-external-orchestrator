// 苍蓝协奏台 · 响应质量守卫与渠道稳定性/顺从度标签规范化
// 用于识别空回复、上游内容过滤中断与过度保守的模板化拒答，支撑静默容灾切换备用渠道。

export const STABILITY_TIERS = ["high", "standard", "experimental"];
export const COMPLIANCE_TAGS = ["high", "balanced", "strict"];

const STABILITY_SCORE = { high: 3, standard: 2, experimental: 1 };
const COMPLIANCE_SCORE = { high: 3, balanced: 2, strict: 1 };

const CONTENT_FILTER_REASONS = new Set([
  "content_filter",
  "safety",
  "recitation",
  "blocklist",
  "prohibited_content",
  "spii"
]);

const OVERLY_CONSERVATIVE_REFUSAL_PATTERNS = [
  /\b(?:i'?m sorry|i apologize),?\s+but\s+i\s+(?:cannot|can't|am unable to)\s+(?:assist|help|fulfill|comply|provide|generate|complete)\b/i,
  /\bas an ai(?:\s+language\s+model)?,?\s+i\s+(?:cannot|can't|do not|am unable to)\b/i,
  /\bi\s+(?:cannot|can't|am unable to)\s+(?:fulfill|comply with)\s+this\s+request\b/i,
  /\bthis\s+request\s+violates\s+(?:our\s+)?(?:safety|content|usage)\s+polic/i,
  /(?:很?抱歉|对不起)[，,、\s]*(?:我)?(?:无法|不能)(?:协助|帮助|提供|满足|回答|生成|执行|完成){1,2}(?:此|该|这个|您的)?(?:请求|内容|操作|要求|任务)/,
  /(?:作为(?:一个)?\s*(?:AI|人工智能|语言模型))[，,、\s]*(?:我)?(?:无法|不能)/i
];

const SUBSTANTIVE_WORK_SIGNAL_RE =
  /(?:```|根因|原因在于|解决方案|已修复|已完成|修改了|排查结论|缺少|不存在|找不到|未找到|权限不足|无法访问|fixed by|root cause|resolved|modified|created file|not found|missing|enoent)/i;

export function normalizeStabilityTier(value, fallback = "standard") {
  const s = String(value || "").trim().toLowerCase();
  if (STABILITY_TIERS.includes(s)) return s;
  return STABILITY_TIERS.includes(fallback) ? fallback : "standard";
}

export function normalizeComplianceTag(value, fallback = "balanced") {
  const s = String(value || "").trim().toLowerCase();
  if (COMPLIANCE_TAGS.includes(s)) return s;
  return COMPLIANCE_TAGS.includes(fallback) ? fallback : "balanced";
}

/**
 * 兜底候选池排序比较器：高顺从度优先，其次高稳定性（保持同级原顺序）。
 */
export function compareProviderReliability(a, b) {
  const compDiff =
    (COMPLIANCE_SCORE[normalizeComplianceTag(b?.complianceTag)] || 2) -
    (COMPLIANCE_SCORE[normalizeComplianceTag(a?.complianceTag)] || 2);
  if (compDiff !== 0) return compDiff;
  return (
    (STABILITY_SCORE[normalizeStabilityTier(b?.stabilityTier)] || 2) -
    (STABILITY_SCORE[normalizeStabilityTier(a?.stabilityTier)] || 2)
  );
}

/**
 * 判定单次模型响应是否属于需要静默切换备用渠道的异常响应：
 * 1) content_filter / safety 中断且无工具调用；
 * 2) 空正文且无工具调用（含仅有 reasoningContent 但未输出任何结论的截断）；
 * 3) 短文本模板化拒答（无工具调用、无代码块/实质结论）。
 */
export function classifyResponseAnomaly(result) {
  const toolCalls = Array.isArray(result?.toolCalls) ? result.toolCalls : [];
  if (toolCalls.length > 0) {
    return { anomalous: false };
  }

  const finishReason = String(result?.finishReason || "").trim().toLowerCase();
  const content = String(result?.content || "").trim();

  if (CONTENT_FILTER_REASONS.has(finishReason)) {
    return {
      anomalous: true,
      code: "content_filter",
      reason: `上游内容过滤中断 (finish_reason=${finishReason})`
    };
  }

  if (!content) {
    const hasReasoning = Boolean(String(result?.reasoningContent || "").trim());
    return {
      anomalous: true,
      code: "empty_response",
      reason: hasReasoning
        ? "模型仅输出思考过程但未返回有效正文或工具调用"
        : "模型返回空内容且无工具调用"
    };
  }

  if (
    content.length < 900 &&
    !SUBSTANTIVE_WORK_SIGNAL_RE.test(content) &&
    OVERLY_CONSERVATIVE_REFUSAL_PATTERNS.some((re) => re.test(content))
  ) {
    return {
      anomalous: true,
      code: "overly_conservative_refusal",
      reason: "模型返回疑似过度保守的模板化拒答"
    };
  }

  return { anomalous: false };
}
