import { checkGithubUpdate, applyPluginUpdate } from "../../lib/update-checker.mjs";
import { isLeftSidebarEnabled, setLeftSidebarEnabled, listOwnedPluginsNavState, registerSidecarRuntime, refreshAntigravityMcpServers, injectSidebarToggleWidget } from "../../lib/sidebar-nav.mjs";
import { handleAzureThemeHttp } from "../../lib/azure-theme.mjs";
import { injectAzureUiKit } from "../../lib/azure-ui-kit.mjs";
import { handleAzureOnboardingHttp, injectAzureOnboarding } from "../../lib/azure-onboarding.mjs";
import { ORCHESTRATOR_ONBOARDING_GUIDE } from "./onboarding-guide.mjs";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { OrchestratorStore, PROVIDER_PRESETS } from "../../lib/store.mjs";
import { syncAgentsRuleFile, getAgentsRuleStatus } from "../../lib/rules-sync.mjs";
import { testProvider } from "../../lib/llm-client.mjs";
import { fetchProviderModelsWithMeta } from "../../lib/reasoning-effort.mjs";
import { generateOnce } from "../../lib/executor.mjs";
import { getRunSnapshotInfo, rollbackRunSnapshot } from "../../lib/guard-snapshot.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.join(__dirname, "index.html");
const V15_JS_PATH = path.join(__dirname, "v15-panels.js");
const THREAD_UI_JS_PATH = path.join(__dirname, "thread-ui.js");
const store = new OrchestratorStore();
// 启动时按 config.worker.enabled 对齐静态 rules/AGENTS.md（开启且已激活时不改写磁盘）
syncAgentsRuleFile(store.isMasterEnabled(), { dataDir: store.dataDir });

const PORT = parseInt(
  process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || "18795",
  10
);
const TOKEN = (
  process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ||
  process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN ||
  process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN ||
  ""
).trim();

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function isAllowedLocalOrigin(req) {
  const origin = String(req.headers?.origin || "").trim();
  if (!origin) return true;
  if (origin === "null") return false;
  try {
    const u = new URL(origin);
    const h = u.hostname.toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
  } catch {
    return false;
  }
}

function safeTokenEqual(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function readBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on("data", (c) => {
      if (settled) return;
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c), "utf8");
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        chunks.length = 0;
        req.resume();
        const err = new Error("Body too large");
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        const err = new Error("Invalid JSON");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", (e) => {
      if (settled) return;
      settled = true;
      reject(e);
    });
  });
}

function checkAuth(req, url) {
  if (!isAllowedLocalOrigin(req)) return false;
  if (!TOKEN) {
    const method = String(req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      const ct = String(req.headers["content-type"] || "").toLowerCase();
      const xrw = String(req.headers["x-requested-with"] || "").trim();
      if (!ct.includes("application/json") && !xrw) return false;
    }
    return true;
  }
  const hdr = req.headers["x-codeium-sidecar-token"] || req.headers["x-sidecar-token"];
  const q = url.searchParams.get("token");
  return safeTokenEqual(hdr, TOKEN) || safeTokenEqual(q, TOKEN);
}

let actualPort = PORT;
const activeSseClosers = [];
const MAX_SSE_CLIENTS = 2;

function getWebUrl() {
  return TOKEN
    ? `http://127.0.0.1:${actualPort}/?token=${encodeURIComponent(TOKEN)}`
    : `http://127.0.0.1:${actualPort}/`;
}

function getActiveRunsPayload() {
  return store.listProgressRuns(20).filter((r) => r && r.status === "running");
}

function buildStatePayload() {
  const config = store.getPublicConfig();
  return {
    config,
    masterEnabled: config.worker?.enabled !== false,
    agentsRule: getAgentsRuleStatus(),
    presets: PROVIDER_PRESETS,
    breakerStates: store.getBreakerStates(),
    activeRuns: getActiveRunsPayload(),
    runs: store.listRuns(100, { archived: false }),
    archivedRuns: store.listRuns(100, { archived: true }),
    configPath: store.configPath,
    webUrl: getWebUrl()
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${actualPort}`);
  const pathname = url.pathname;

  if (pathname === "/healthz") {
    sendJson(res, 200, { ok: true, service: "external-orchestrator-console" });
    return;
  }

  if (req.method === "GET" && pathname === "/v15-panels.js") {
    if (fs.existsSync(V15_JS_PATH)) {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(fs.readFileSync(V15_JS_PATH, "utf8"));
      return;
    }
    res.writeHead(404);
    res.end("Not Found");
    return;
  }

  if (req.method === "GET" && pathname === "/thread-ui.js") {
    if (fs.existsSync(THREAD_UI_JS_PATH)) {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(fs.readFileSync(THREAD_UI_JS_PATH, "utf8"));
      return;
    }
    res.writeHead(404);
    res.end("Not Found");
    return;
  }

  if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
    const html = fs.readFileSync(HTML_PATH, "utf8");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(injectAzureOnboarding(injectAzureUiKit(injectSidebarToggleWidget(html, "external-orchestrator"), "external-orchestrator"), "external-orchestrator", ORCHESTRATOR_ONBOARDING_GUIDE));
    return;
  }

  if (pathname.startsWith("/api/")) {
    if (!checkAuth(req, url)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }
    try {
      if (req.method === "GET" && pathname === "/api/check-update") {
        const force = url.searchParams.get("force") === "1";
        const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
        const info = await checkGithubUpdate({ pluginRoot, repo: "A16Nights/antigravity-external-orchestrator", force, selfUpdateSupported: true });
        sendJson(res, 200, info);
        return;
      }
      if (req.method === "POST" && pathname === "/api/apply-update") {
        const body = await readBody(req).catch(() => ({}));
        const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
        const result = await applyPluginUpdate({
          pluginRoot,
          repo: "A16Nights/antigravity-external-orchestrator",
          force: Boolean(body?.force),
          allowDirtyGit: false,
          backupFiles: [store.configPath],
          backupBaseDir: path.join(path.dirname(store.configPath), "backups"),
        });
        const conflict = ["DIRTY_WORKTREE", "UPDATE_IN_PROGRESS"].includes(result.code);
        sendJson(res, result.ok ? 200 : conflict ? 409 : 500, result);
        return;
      }
      if (await handleAzureThemeHttp(req, res)) return;
    if (await handleAzureOnboardingHttp(req, res, "external-orchestrator", ORCHESTRATOR_ONBOARDING_GUIDE.version)) return;
    if (req.method === "GET" && pathname === "/api/sidebar-nav") {
        sendJson(res, 200, {
          ok: true,
          pluginId: "external-orchestrator",
          showInLeftSidebar: isLeftSidebarEnabled("external-orchestrator"),
          plugins: listOwnedPluginsNavState()
        });
        return;
      }
      if (req.method === "POST" && pathname === "/api/sidebar-nav") {
        const body = await readBody(req);
        const targetId = String(body.pluginId || "external-orchestrator").trim();
        const nextVal = Boolean(body.showInLeftSidebar);
        setLeftSidebarEnabled(targetId, nextVal);
        const rf = await refreshAntigravityMcpServers();
        sendJson(res, 200, {
          ok: true,
          pluginId: targetId,
          showInLeftSidebar: nextVal,
          refreshed: Boolean(rf?.ok),
          plugins: listOwnedPluginsNavState()
        });
        return;
      }
      if (req.method === "GET" && pathname === "/api/state") {
        sendJson(res, 200, buildStatePayload());
        return;
      }
      if (req.method === "POST" && pathname === "/api/provider") {
        const body = await readBody(req);
        const saved = store.upsertProvider(body);
        sendJson(res, 200, { provider: saved, state: buildStatePayload() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/provider/delete") {
        const body = await readBody(req);
        store.deleteProvider(body.id);
        sendJson(res, 200, { ok: true, state: buildStatePayload() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/provider/toggle") {
        const body = await readBody(req);
        const updated = store.toggleProvider(body.id, body.enabled);
        sendJson(res, 200, { provider: updated, state: buildStatePayload() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/provider/test") {
        const body = await readBody(req);
        const result = await testProvider(store, body.id, body.model);
        sendJson(res, 200, { result, state: buildStatePayload() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/provider/models") {
        const body = await readBody(req);
        const existing = body.id ? store.getProviderWithSecret(body.id) : null;
        let apiKey = existing?.apiKey || "";
        if (body.clearApiKey === true) {
          apiKey = "";
        } else if (typeof body.apiKey === "string" && body.apiKey.trim() && !body.apiKey.includes("****")) {
          apiKey = body.apiKey.trim();
        }
        let headers = existing?.headers || {};
        if (body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)) {
          headers = body.headers;
        } else if (typeof body.headers === "string" && body.headers.trim()) {
          const parsedHeaders = JSON.parse(body.headers.trim());
          if (!parsedHeaders || typeof parsedHeaders !== "object" || Array.isArray(parsedHeaders)) {
            throw new Error("headers 必须是 JSON 对象");
          }
          headers = parsedHeaders;
        }
        const probeTarget = {
          id: body.id || "probe",
          name: body.name || existing?.name || "Probe",
          protocol: body.protocol || existing?.protocol || "openai",
          baseUrl: String(body.baseUrl || existing?.baseUrl || "").trim(),
          apiKey,
          timeoutMs: Number(body.timeoutMs || existing?.timeoutMs || 20000),
          headers
        };
        const { models, upstreamModelReasoning } = await fetchProviderModelsWithMeta(probeTarget);
        if (body.save && existing && models.length > 0) {
          const merged = Array.from(new Set([...(existing.models || []), ...models]));
          const mergedUpstream = { ...(existing.upstreamModelReasoning || {}), ...(upstreamModelReasoning || {}) };
          store.upsertProvider({
            id: existing.id,
            name: existing.name,
            protocol: existing.protocol,
            baseUrl: existing.baseUrl,
            models: merged,
            upstreamModelReasoning: mergedUpstream
          });
        }
        sendJson(res, 200, { models, upstreamModelReasoning, state: buildStatePayload() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/routing") {
        const body = await readBody(req);
        store.updateRoutingAndSettings(body);
        if (body?.worker && body.worker.enabled !== undefined) {
          syncAgentsRuleFile(Boolean(body.worker.enabled), { dataDir: store.dataDir });
        }
        sendJson(res, 200, { ok: true, state: buildStatePayload() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/provider/model-effort") {
        const body = await readBody(req);
        const providerId = String(body.providerId || "").trim();
        const model = String(body.model || "").trim();
        if (!providerId || !model) {
          sendJson(res, 400, { error: "缺少 providerId 或 model" });
          return;
        }
        const existing = store.getProvider(providerId);
        if (!existing) {
          sendJson(res, 404, { error: `未找到渠道：${providerId}` });
          return;
        }
        const nextMap = { ...(existing.modelReasoningEffort || {}) };
        const eff = String(body.reasoningEffort || "").trim();
        if (!eff || eff === "default") {
          delete nextMap[model];
        } else {
          nextMap[model] = eff;
        }
        const nextModels = Array.isArray(existing.models) && existing.models.includes(model)
          ? existing.models
          : [...(existing.models || []), model];
        store.upsertProvider({
          id: existing.id,
          name: existing.name,
          protocol: existing.protocol,
          baseUrl: existing.baseUrl,
          models: nextModels,
          modelReasoningEffort: nextMap
        });
        sendJson(res, 200, { ok: true, state: buildStatePayload() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/master-switch") {
        const body = await readBody(req);
        const nextEnabled = body.enabled !== undefined ? Boolean(body.enabled) : !store.isMasterEnabled();
        store.setMasterEnabled(nextEnabled);
        const ruleSync = syncAgentsRuleFile(nextEnabled, { dataDir: store.dataDir });
        sendJson(res, 200, { ok: true, enabled: nextEnabled, ruleSync, state: buildStatePayload() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/routing/profile") {
        const body = await readBody(req);
        store.upsertRoutingProfile(body);
        sendJson(res, 200, { ok: true, state: buildStatePayload() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/routing/profile/delete") {
        const body = await readBody(req);
        store.deleteRoutingProfile(body.key);
        sendJson(res, 200, { ok: true, state: buildStatePayload() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/reinforce") {
        const body = await readBody(req);
        store.updateRoutingAndSettings({ worker: { perTurnReinforce: Boolean(body.enabled) } });
        sendJson(res, 200, { ok: true, state: buildStatePayload() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/breaker/reset") {
        const body = await readBody(req);
        store.resetCircuit(body.providerId || undefined);
        sendJson(res, 200, { ok: true, state: buildStatePayload() });
        return;
      }
      if (req.method === "GET" && pathname === "/api/active-runs") {
        sendJson(res, 200, { activeRuns: getActiveRunsPayload(), serverTime: Date.now() });
        return;
      }
      if (req.method === "GET" && pathname === "/api/active-runs/stream") {
        while (activeSseClosers.length >= MAX_SSE_CLIENTS) {
          const oldest = activeSseClosers.shift();
          try { oldest?.(); } catch {}
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          "Connection": "keep-alive",
          "X-Accel-Buffering": "no"
        });
        let closed = false;
        let lastJson = "";
        let lastIds = new Set();
        const pushSnapshot = (force = false) => {
          if (closed) return;
          try {
            const list = getActiveRunsPayload();
            const nextIds = new Set(list.map((r) => r.runId));
            let finishedAny = false;
            for (const oldId of lastIds) {
              if (!nextIds.has(oldId)) { finishedAny = true; break; }
            }
            lastIds = nextIds;
            const dedupKey = JSON.stringify({ activeRuns: list, finishedAny });
            if (force || dedupKey !== lastJson || finishedAny) {
              lastJson = dedupKey;
              const payload = JSON.stringify({ activeRuns: list, finishedAny, serverTime: Date.now() });
              res.write(`event: active_runs\ndata: ${payload}\n\n`);
            }
          } catch {}
        };
        pushSnapshot(true);
        const timer = setInterval(() => pushSnapshot(false), 1000);
        const pingTimer = setInterval(() => {
          if (!closed) { try { res.write(": keepalive\n\n"); } catch {} }
        }, 15000);
        const cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(timer);
          clearInterval(pingTimer);
          const idx = activeSseClosers.indexOf(cleanup);
          if (idx >= 0) activeSseClosers.splice(idx, 1);
          try { res.end(); } catch {}
        };
        activeSseClosers.push(cleanup);
        req.on("close", cleanup);
        res.on("close", cleanup);
        return;
      }
      if (req.method === "GET" && pathname === "/api/runs") {
        const limit = Number(url.searchParams.get("limit")) || 40;
        sendJson(res, 200, { runs: store.listRuns(limit) });
        return;
      }
      if (req.method === "GET" && pathname === "/api/run") {
        const id = url.searchParams.get("id") || "";
        const run = store.getRun(id) || store.getProgressRunDetail(id);
        if (!run) {
          sendJson(res, 404, { error: "Run not found" });
          return;
        }
        const snapshot = getRunSnapshotInfo(store.dataDir, id);
        const thread = store.getRunThread(id);
        if (thread && Array.isArray(thread.turns)) {
          thread.turns = thread.turns.map((t) => ({
            ...t,
            snapshot: getRunSnapshotInfo(store.dataDir, t.id || id)
          }));
        }
        sendJson(res, 200, { run: { ...run, snapshot, thread } });
        return;
      }
      if (req.method === "POST" && pathname === "/api/run/abort") {
        const body = await readBody(req);
        const runId = String(body.runId || body.id || "").trim();
        const result = store.abortRun(runId, { reason: body.reason });
        sendJson(res, 200, { ok: true, ...result, state: buildStatePayload() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/run/rollback") {
        const body = await readBody(req);
        const runId = String(body.runId || body.id || "").trim();
        const result = rollbackRunSnapshot(store.dataDir, runId, { force: body.force === true });
        if (result && result.ok === false && result.code === "ROLLBACK_CONFLICT") {
          sendJson(res, 409, { ok: false, code: result.code, error: result.error, conflicts: result.conflicts, runId });
          return;
        }
        store.updateRun(runId, { rolledBackAt: result.rolledBackAt });
        sendJson(res, 200, { ok: true, result, state: buildStatePayload(), analytics: store.getAnalytics() });
        return;
      }
      if (req.method === "GET" && pathname === "/api/analytics") {
        sendJson(res, 200, { ok: true, analytics: store.getAnalytics() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/provider/pricing") {
        const body = await readBody(req);
        const provider = store.updateProviderPricing(body.id, body.pricing || body);
        sendJson(res, 200, { ok: true, provider, state: buildStatePayload(), analytics: store.getAnalytics() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/runs/clear") {
        store.clearRuns();
        sendJson(res, 200, { ok: true, state: buildStatePayload() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/runs/archive") {
        const body = await readBody(req);
        const result = body.all ? store.archiveAllRuns() : store.archiveRuns(body.ids || (body.id ? [body.id] : []));
        sendJson(res, 200, { ok: true, ...result, state: buildStatePayload() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/runs/unarchive") {
        const body = await readBody(req);
        const result = store.unarchiveRuns(body.ids || (body.id ? [body.id] : []));
        sendJson(res, 200, { ok: true, ...result, state: buildStatePayload() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/runs/delete") {
        const body = await readBody(req);
        const result = body.allArchived ? store.clearArchivedRuns() : store.deleteRuns(body.ids || (body.id ? [body.id] : []));
        sendJson(res, 200, { ok: true, ...result, state: buildStatePayload() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/playground") {
        const body = await readBody(req);
        const result = await generateOnce(store, {
          prompt: body.prompt,
          system: body.system,
          profile: body.profile,
          provider: body.provider,
          model: body.model,
          reasoningEffort: body.reasoningEffort || undefined,
          temperature: body.temperature !== undefined && body.temperature !== "" ? Number(body.temperature) : undefined,
          maxTokens: body.maxTokens !== undefined && body.maxTokens !== "" ? Number(body.maxTokens) : undefined,
          ignoreMasterSwitch: true
        });
        sendJson(res, 200, { result, state: buildStatePayload() });
        return;
      }
      if (req.method === "POST" && pathname === "/api/open-config") {
        store.ensureInitialized();
        if (process.platform === "win32") {
          const child = spawn("explorer.exe", [`/select,${store.configPath}`], {
            detached: true,
            stdio: "ignore"
          });
          child.unref();
        }
        sendJson(res, 200, { ok: true, path: store.configPath });
        return;
      }
      sendJson(res, 404, { error: "API route not found" });
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 400;
      if (status === 413) {
        res.setHeader("Connection", "close");
      }
      sendJson(res, status, { error: err?.message || String(err) });
    }
    return;
  }

  res.writeHead(404);
  res.end("Not Found");
});

server.listen(PORT, "127.0.0.1", () => {
  const addr = server.address();
  if (addr && typeof addr === "object") actualPort = addr.port;
  console.log(`[external-orchestrator console] listening on http://127.0.0.1:${actualPort}`);
  try {
    const __a = server.address();
    const __p = (__a && typeof __a === "object" && __a.port) ? __a.port : Number(PORT) || 0;
    const __t = (process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN || process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN || "").trim();
    const __u = __t ? `http://127.0.0.1:${__p}/?token=${encodeURIComponent(__t)}` : `http://127.0.0.1:${__p}/`;
    registerSidecarRuntime("external-orchestrator", { port: __p, url: __u });
  } catch {}
});

function shutdown() {
  for (const closeSse of activeSseClosers.slice()) {
    try { closeSse(); } catch {}
  }
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
