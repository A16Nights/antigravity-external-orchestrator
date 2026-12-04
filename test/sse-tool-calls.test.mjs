import test from "node:test";
import assert from "node:assert/strict";
import { parseOpenAISseText } from "../lib/llm-client.mjs";

test("parseOpenAISseText aggregates split tool_calls, reasoning_content and usage", () => {
  const sse = [
    'data: {"choices":[{"index":0,"delta":{"reasoning_content":"先读文件"}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"package.json\\"}"}}]},"finish_reason":"tool_calls"}]}',
    'data: {"usage":{"prompt_tokens":120,"completion_tokens":35,"total_tokens":155}}',
    "data: [DONE]"
  ].join("\n");

  const parsed = parseOpenAISseText(sse);
  assert.equal(parsed.reasoningContent, "先读文件");
  assert.equal(parsed.finishReason, "tool_calls");
  assert.equal(parsed.toolCalls.length, 1);
  assert.equal(parsed.toolCalls[0].id, "call_1");
  assert.equal(parsed.toolCalls[0].function.name, "read_file");
  assert.equal(parsed.toolCalls[0].function.arguments, '{"path":"package.json"}');
  assert.equal(parsed.usage.totalTokens, 155);
});
