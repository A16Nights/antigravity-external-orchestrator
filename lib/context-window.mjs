/**
 * 估算外部模型的上下文窗口上限（tokens）并计算当前上下文占用百分比。
 */
export const DEFAULT_CONTEXT_WINDOW = 128000;

const WINDOW_RULES = [
  { re: /gemini[-_.\s]?[1234]|gemini[-_.\s]?pro|gemini[-_.\s]?flash/i, tokens: 1000000 },
  { re: /qwen[-_.\s]?4|qwen[-_.\s]?3\.?8|qwen[-_.\s]?long/i, tokens: 256000 },
  { re: /gpt[-_.\s]?[56]|codex/i, tokens: 272000 },
  { re: /claude|sonnet|opus|haiku/i, tokens: 200000 },
  { re: /kimi[-_.\s]?k[23]|moonshot/i, tokens: 256000 },
  { re: /minimax[-_.\s]?m[34]/i, tokens: 200000 },
  { re: /glm[-_.\s]?5|glm[-_.\s]?4\.?5/i, tokens: 200000 },
  { re: /o[134][-_.\s]?mini|o[134](?:$|[-_.\s])/i, tokens: 200000 },
  { re: /deepseek/i, tokens: 128000 },
  { re: /gpt[-_.\s]?4o|gpt[-_.\s]?4\.?1/i, tokens: 128000 },
  { re: /step[-_.\s]?[345]|mimo|hy4|openpangu|sensenova|spark|nemotron/i, tokens: 128000 }
];

export function estimateModelContextWindow(model) {
  const name = String(model || "").trim();
  if (!name) return DEFAULT_CONTEXT_WINDOW;
  for (const rule of WINDOW_RULES) {
    if (rule.re.test(name)) return rule.tokens;
  }
  return DEFAULT_CONTEXT_WINDOW;
}

export function computeContextMetrics({ promptTokens = 0, completionTokens = 0, model = "", contextWindow = 0 } = {}) {
  const used = Math.max(0, Math.round(Number(promptTokens || 0) + Number(completionTokens || 0)));
  const win = Number(contextWindow) > 0 ? Math.round(Number(contextWindow)) : estimateModelContextWindow(model);
  const percent = win > 0 ? Math.min(100, Number(((used / win) * 100).toFixed(1))) : 0;
  return {
    contextTokens: used,
    contextWindow: win,
    contextPercent: percent
  };
}
