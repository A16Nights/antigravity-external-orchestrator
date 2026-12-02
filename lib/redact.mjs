import path from "node:path";

// 敏感文件：外部模型默认不可直接读取原文
const ENV_EXAMPLE_RE = /^\.env\.(example|sample|template|dist|defaults)$/i;
const SENSITIVE_NAME_RES = [
  /^\.env$/i,
  /^\.env\..+$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.(p12|pfx|jks|keystore)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)$/i,
  /^\.netrc$/i,
  /^\.pgpass$/i
];

export function isSensitiveFilePath(relPath) {
  const base = path.basename(String(relPath || "").replace(/\\/g, "/"));
  if (!base) return false;
  if (ENV_EXAMPLE_RE.test(base)) return false;
  return SENSITIVE_NAME_RES.some((re) => re.test(base));
}

export function isEnvStyleFile(relPath) {
  const base = path.basename(String(relPath || "").replace(/\\/g, "/"));
  return /^\.env(\..+)?$/i.test(base) && !ENV_EXAMPLE_RE.test(base);
}

/**
 * .env 类文件脱敏：保留变量名，抹掉取值，外部模型仍能知道有哪些配置项。
 */
export function redactEnvContent(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const out = [];
  let inMultilineQuote = null;
  for (const line of lines) {
    if (inMultilineQuote) {
      out.push("[REDACTED]");
      if (line.trimEnd().endsWith(inMultilineQuote) && !line.trimEnd().endsWith("\\" + inMultilineQuote)) {
        inMultilineQuote = null;
      }
      continue;
    }
    const m = line.match(/^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*=\s*)(.*)$/);
    if (!m || !m[2].trim()) {
      out.push(line);
      continue;
    }
    const val = m[2].trim();
    if ((val.startsWith("\"") || val.startsWith("'")) && (val.length === 1 || !val.endsWith(val[0]) || val.endsWith("\\" + val[0]))) {
      inMultilineQuote = val[0];
    }
    out.push(`${m[1]}[REDACTED]`);
  }
  return out.join("\n");
}

// 只收高置信度凭证格式，避免误伤普通源码（例如 `const token = getToken()`）
const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED PRIVATE KEY]"],
  [/\bsk-(?:proj-|ant-(?:api\d+-)?|or-v1-)?[A-Za-z0-9_-]{16,}/g, "sk-[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "github_pat_[REDACTED]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "gh_[REDACTED]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "AKIA[REDACTED]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "AIza[REDACTED]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "xox-[REDACTED]"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, "$1[REDACTED]"]
];

export function redactSecrets(text) {
  if (text === undefined || text === null) return text;
  let out = String(text);
  for (const [re, rep] of SECRET_PATTERNS) {
    out = out.replace(re, rep);
  }
  return out;
}
