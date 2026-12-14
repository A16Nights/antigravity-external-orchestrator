<div align="center">

<p>🌐 &nbsp; <a href="README.md">简体中文</a> &nbsp;·&nbsp; <strong>English</strong></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-en-dark.svg">
  <img src="assets/readme/hero-en-light.svg" alt="External Orchestrator — Multi-Model Worker Router" width="100%">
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
  <strong>External Orchestrator — Multi-Model Worker Router · Let Antigravity handle lightweight planning & final verification while delegating token-heavy reading, coding, shell commands, and generation to cost-effective external LLMs</strong>
</p>

<p>
  <a href="#preview">🖼️ Preview</a> &nbsp;·&nbsp; <a href="#features">✨ Features</a> &nbsp;·&nbsp; <a href="#architecture">🧩 Architecture</a> &nbsp;·&nbsp; <a href="#installation">🚀 Quick Start</a> &nbsp;·&nbsp; <a href="#mcp-tools">🧰 MCP Tools</a> &nbsp;·&nbsp; <a href="#storage">📂 Storage</a> &nbsp;·&nbsp; <a href="#azure-suite">🌌 Azure Suite</a>
</p>

</div>

A zero-dependency multi-provider external model orchestrator for **Google Antigravity**. Built strictly on official Antigravity extension primitives (**MCP Server + Sidecar Web UI + MCP App inline progress cards + Skill + Rule + Lifecycle Hook**) without touching `app.asar`.

> [!IMPORTANT]
> **Note on Antigravity's Built-in 3-Minute (`180s`) MCP Tool Timeout**:
> Google Antigravity's host `language_server` (on Windows: `resources/bin/language_server.exe`) enforces a hardcoded **3-minute (`3m0s` / `180s`) timeout** per MCP tool call (failing with `MCP tool call to server ... timed out after 3m0s`).
>
> - **Impact**: Multi-file refactors, large code generations, or `worker_execute` runs paired with `verifyCommand` auto-fix rounds can easily exceed 3 minutes. Once the official timer expires, Antigravity aborts the MCP call with a timeout error—even while the external worker is still running in the background (which can also collide with immediate retries).
> - **Three ways to handle it**:
>   1. **Without modifying Antigravity**: Break large tasks into smaller chunks that finish within 2–3 minutes, keep `maxSteps` moderate, and chain follow-ups with `resumeRunId`.
>   2. **Rule / memory fallback (not recommended as primary)**: Instruct the agent in `AGENTS.md` or long-term memory to inspect `worker_history` after a 3-minute timeout before retrying. **Drawbacks**: the host still hard-cuts at 3 minutes (costing extra turns to poll status, wait for finish, and re-read edits), the standing rule consumes context every turn and can trigger false-positive checks on unrelated stalls, and it does not let long multi-step runs complete in one shot.
>   3. **Recommended — use our bundled optional 10-minute patch (zero-intrusion by default)**: This repo includes a cross-version adaptive patcher and one-click scripts under [`patches/`](./patches/) (Windows x64 `language_server.exe`, patches only 16 bytes in place with automatic `.bak-mcp-timeout` backup, and aborts safely if the unique signature does not match):
>      - **Apply (10 min / `600s`)**: Completely quit Antigravity, then double-click [`patches/apply-mcp-timeout-10m.bat`](./patches/apply-mcp-timeout-10m.bat) (or run `node patches/patch-mcp-timeout.cjs --apply --timeout 600`; supports `60`–`3600` seconds).
>      - **Restore official 3 min**: Quit Antigravity and double-click [`patches/restore-mcp-timeout-3m.bat`](./patches/restore-mcp-timeout-3m.bat) to restore the official 3-minute timeout.
>      - **💡 Shared patch**: **External Orchestrator** and **[Azure Lens](https://github.com/A16Nights/antigravity-azure-lens)** share the exact same host patch—**if you use both plugins, you only need to apply it once from either repo** (it takes effect for both plugins and all other MCP servers). Re-run once after Antigravity updates overwrite `language_server.exe`.

<table>
<tr>
<td width="50%" valign="top">
<h4>🧠 Proactive Token-Saving Delegation</h4>
Ships with built-in <code>rules/AGENTS.md</code> delegation guidelines and an <code>external-model-guard</code> hook that routes multi-file reads, >15-line edits, log diagnostics, and bulk drafting to external workers.
</td>
<td width="50%" valign="top">
<h4>🎭 Unlimited Custom Routing Profiles</h4>
4 built-in profiles plus unlimited custom profiles (create, edit, delete), each with its own display label, default permission mode, primary model, fallback chain, and System Prompt.
</td>
</tr>
<tr>
<td width="50%" valign="top">
<h4>⚡ Circuit Breaker & Dual-Protocol</h4>
Native OpenAI-compatible (including DeepSeek <code>reasoning_content</code> pass-through) and Anthropic <code>/v1/messages</code> support with automatic cooldown circuit breaking and failover.
</td>
<td width="50%" valign="top">
<h4>📊 Live Telemetry & Safe Archive</h4>
Real-time inline MCP App progress cards, execution monitor, full tool-call trace playback, persistent profile badges, and a dedicated Archive Box.
</td>
</tr>
</table>

<h2 id="preview">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-preview-en-dark.svg">
  <img src="assets/readme/sec-preview-en-light.svg" alt="Interface Preview" width="100%">
</picture>
</h2>

<table>
<tr>
<td width="50%" align="center" valign="top">
  <a href="assets/readme/preview-monitor.png"><img src="assets/readme/preview-monitor.png" alt="Live Execution Monitor &amp; Profile Badges" width="100%"></a>
  <br><strong>Live Execution Monitor &amp; Profile Badges</strong>
  <br><sub>Real-time status bar, external-model reminder switch, profile badges, step/token stats &amp; archiving</sub>
</td>
<td width="50%" align="center" valign="top">
  <a href="assets/readme/preview-providers.png"><img src="assets/readme/preview-providers.png" alt="Multi-Provider Management &amp; Quick Presets" width="100%"></a>
  <br><strong>Multi-Provider Management</strong>
  <br><sub>7 quick-add provider presets with per-provider toggle, connectivity tests &amp; model editing</sub>
</td>
</tr>
<tr>
<td width="50%" align="center" valign="top">
  <a href="assets/readme/preview-routing.png"><img src="assets/readme/preview-routing.png" alt="Custom Routing Profiles &amp; Fallback Chains" width="100%"></a>
  <br><strong>Routing Profiles &amp; Fallback Chains</strong>
  <br><sub>4 built-in profiles + unlimited custom profiles with independent primary models &amp; ordered fallbacks</sub>
</td>
<td width="50%" align="center" valign="top">
  <a href="assets/readme/preview-breaker-sandbox.png"><img src="assets/readme/preview-breaker-sandbox.png" alt="Circuit Breaker &amp; Sandbox Policies" width="100%"></a>
  <br><strong>Circuit Breaker &amp; Sandbox Policies</strong>
  <br><sub>Live provider health, failure threshold &amp; cooldown, plus default permission mode, step caps &amp; cwd guard</sub>
</td>
</tr>
</table>

<h2 id="features">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-features-en-dark.svg">
  <img src="assets/readme/sec-features-en-light.svg" alt="Feature Overview" width="100%">
</picture>
</h2>

### 1. Proactive Delegation & Smart External-Model Guard
- **Out-of-the-box Token-Saving Rules (`rules/AGENTS.md`)**:
  - Multi-file reads / codebase research / directory search → delegate to `worker_execute(mode: "readonly")` for concise summaries;
  - >15-line coding / multi-edit refactoring / scripts / tests → delegate to `worker_execute(mode: "edit" | "full")`;
  - Shell builds / test runs / verbose log analysis → delegate to `worker_execute(mode: "full")`;
  - Long-form drafting / summarization / translation / batch formatting → delegate to `worker_generate`.
- **Smart PreInvocation Reminder (`hooks/pre-invocation.mjs`)**:
  - Automatically detects whether the active primary model is an external custom model: injects per-turn delegation reminders only for external models (with per-turn deduplication) and stays silent on native Antigravity models. Toggleable in the header bar.
- **Core Delegation Tools Eager by Default (`mcp_config.json`)**: `worker_execute` / `worker_generate` / `worker_list_models` are enabled as eager top-level tools in `mcp_config.json` by default (low-frequency diagnostic tools remain lazy), significantly reducing missed delegations during long primary-agent coding sessions; the same zero-error silent fallback applies when no external provider is configured.
- **Silent Fallback**: If no external provider is configured or enabled, the primary agent seamlessly executes tasks itself with zero errors or workflow disruption.

### 2. Multi-Step Autonomous Worker (`worker_execute`) & Single-Turn Generation (`worker_generate`)
- **Three-Tier Sandbox Permissions**:
  - `readonly`: Read-only file inspection and search (`read_file`, `list_dir`, `search_files`);
  - `edit`: Create, modify, and patch files inside the workspace (blocks out-of-workspace writes unless explicitly enabled);
  - `full`: Additionally permits controlled terminal commands inside the workspace with timeout limits and dangerous-command guards.
- **Deep Dual-Protocol Compatibility**: Supports both OpenAI-compatible APIs (including multi-turn `reasoning_content` pass-through for DeepSeek R1 / Reasoner) and Anthropic `/v1/messages`.
- **Optional Reasoning Effort (Defaults to Model Native)**: Supports `default` (no parameter injected, preserving native model behavior), `none`, `minimal`, `low`, `medium`, `high`, and `xhigh` across four layers (`per-call override > profile > per-model > provider default > native default`). Automatically maps to OpenAI `reasoning_effort`, OpenRouter `reasoning`, and Anthropic `thinking` budgets, with automatic strip-and-retry on HTTP 400/422 unsupported-parameter errors.

### 2.5 v1.5 Anti-Rework & Safety Upgrades (no new MCP tools, optional `worker_execute` params)
- **Lightweight Session Resume (`resumeRunId`)**: Pass a recent `runId` with a follow-up instruction to continue from the previous context and reuse prompt cache; sessions are cached for 15 minutes (max 10) and pruned automatically.
  - **File drift detection**: `sha256` fingerprints of read/written files are re-checked; externally changed files trigger a re-read hint;
  - **No privilege escalation**: resumes inherit the original `cwd` / `mode` / write scope; escalation or widening returns `RESUME_SECURITY_BLOCKED`, expired sessions return `RUN_EXPIRED`;
  - **Cross-provider sanitizing**: vendor-specific fields such as `reasoning_content` are stripped when failover switches provider or to a non-reasoning model.
- **Write Scope Lock (`allowedPaths`)**: Glob allow-list (e.g. `["src/auth/**"]`) restricts writes only, never reads; out-of-scope writes are soft-blocked with `WRITE_BLOCKED` and reported in `blockedWrites`; in `full` mode, terminal commands are audited via `git status`.
- **Per-Run Atomic Snapshot + One-Click Rollback**: In `edit` / `full` mode, originals are backed up before the first write (new files are marked); restore an entire run from the console run detail (last 50 runs kept).
- **Post-Edit Verify Gate (`verifyCommand` + `maxFixRounds`)**: Runs a check command (e.g. `node --check` / `npm test`) before handing back; failures are fed back for self-repair (default 1 round, max 3), see `verifyResult`.
- **Loop Early-Stop**: Repeated identical failing calls or consecutive all-error steps trigger one corrective nudge, then an early stop (`loop_stopped`); optional per-run token budget / wall-time limit. **No automatic model escalation by default** to avoid silent spending on premium models.
- **Anti-Delegation Guidance**: Tool description, rules, and profile `avoidWhen` statically list tasks not worth delegating; likely over-delegation returns `overDelegatedHint`. The primary prompt is never rewritten dynamically, keeping cache intact.

### 2.6 v1.6 Safety & Crash-Proofing (no new MCP tools, zero third-party dependencies)
- **Atomic JSON Writes + Corruption Recovery**: Config, history, session cache, and snapshot manifests are written via temp file → fsync → rename; truncated or empty JSON is backed up as `.corrupt.<timestamp>.bak` and the plugin starts with defaults, never overwriting your providers and keys.
- **Rollback Conflict Protection**: Snapshots record each file's post-run `sha256`; if a file was edited again afterwards, rollback returns HTTP `409` with the conflicting files, and the console asks for confirmation before forcing.
- **Non-Git Scope Audit Fallback**: In `full` mode outside a Git repo, command side effects are audited with an mtime / size directory snapshot.
- **Process-Tree Kill + Output Memory Cap**: On timeout the whole tree is killed (`taskkill /T /F` on Windows, process-group `SIGKILL` on POSIX); each stream keeps at most 256KB (head + rolling tail), so endless logs cannot exhaust memory.
- **Secret Redaction**: Key files (`.pem` / `.key` / `id_rsa` ...) are refused, `.env` files show variable names only; tool output and verify logs are scrubbed of `sk-` / `ghp_` / `AKIA` / `Bearer` / private-key blocks before reaching the external model or the trace. `verifyCommand` is checked against the dangerous-command blocklist too.
- **Resume Context Compaction**: On resume only the 6 most recent tool results stay intact; older large outputs collapse to a one-line placeholder. Within a run, compaction only kicks in above `worker.compactThresholdChars` (default 160k chars) to preserve provider prefix caching.
- **Malformed Tool-Args Tolerance**: Markdown fences, trailing commas, and double-encoded JSON are repaired automatically; unrecoverable args return `INVALID_TOOL_ARGS` for self-correction instead of aborting the run.
- **Oscillation Loop Detection**: Besides exact repeats, `A→B→A→B` ping-pong and repeated failing tweaks on the same file are stopped; verify logs use head + tail truncation so trailing assertions survive; reasoning-model detection now covers `o1/o3/o4`, `qwq`, `glm-z1`, plus explicit per-provider `isReasoningModel` / `reasoningModels`.
- **Line-Based Over-Delegation Hint + Cache-Aware Pricing**: `overDelegatedHint` only fires for single-file edits of ≤ 15 changed lines; the ledger reads cached-token usage from OpenAI / DeepSeek / Anthropic, supports an optional cached-input price, and shows cache hit rate.
- **Optional Project Config**: Drop a `.external-orchestrator.json` at the repo root to set `defaultVerifyCommand`, `readonlyPaths` (takes precedence over `allowedPaths`), and `preferredProfiles` (e.g. `{"coder": "deepseek:deepseek-chat"}`). Without it, behavior is identical to v1.5.
- **Concurrent Write-Scope Locks**: Overlapping `edit` / `full` runs in the same workspace queue in arrival order; disjoint ones run in parallel; locks are always released, even on errors.
- **Zero-Dependency Regression Tests**: `node --test` runs without `npm install`, including end-to-end cases against a local mock OpenAI server; GitHub Actions runs on Ubuntu + Windows.

### 3. Custom Routing Profiles + Fallback Chains + Circuit Breaker
- **4 Built-in Profiles + Unlimited Custom Profiles**:
  - Built-in `default`, `coder`, `fast`, and `reasoner` profiles;
  - **Create, edit, and delete custom profiles** (e.g., `reviewer`, `translator`, `architect`): configure Profile ID, Display Name, Description, Default Mode (`readonly` / `edit` / `full`), Primary Model, Ordered Fallback Chain, and Profile-Specific System Prompt;
  - Built-in profiles can also be customized (label, default mode, system prompt) while remaining protected against accidental deletion.
- **Automatic Circuit Breaker & Failover**:
  - Consecutive failures (default threshold: 3) or 429/5xx errors trip the circuit breaker into cooldown and seamlessly fail over down the profile's fallback chain; one-click reset available in the console.

### 4. Live Execution Monitor, Profile Badges & Archive Box
- **Live Status & MCP App Inline Progress Cards**:
  - Synchronizes live step progress bars, active tool actions, elapsed duration, and created/modified file counters across both the chat inline card and the console Monitor tab.
- **End-to-End Profile Badges**:
  - Displays clear **`Profile · Display Name (id)`** badges across active run cards, run history, archive cards, expanded details, and inline progress cards, snapshotting the profile name at run creation time.
- **Full Trace Playback & Dedicated Archive Box**:
  - Expand any run to inspect the full prompt, created/modified files, step-by-step tool calls, reasoning trace, and Markdown summary; supports single/batch archive, restore, and permanent cleanup.

### 5. Visual Multi-Provider Console & Playground
- **7 Quick-Add Provider Presets**: DeepSeek, Local Aggregator Gateway, OpenAI-Compatible, Kimi / Moonshot, OpenRouter, Anthropic-Compatible, and Local Ollama; one-click `/v1/models` fetch, multi-keyword filtering, and latency testing.
- **Interactive Playground**: Test either a routing profile (with live fallback) or a specific `provider:model` pair, inspecting reasoning output, response text, token usage, and failover attempts.
- **Savings Ledger & Channel Profiles (v1.5)**: A dedicated tab summarizes external tokens, estimated primary-context savings, resume / early-stop / rollback / blocked-write counts, and per `provider / model` success rate, average steps, average duration, and failovers; optional per-1M-token pricing estimates cost (CNY / USD).

### 6. Unified Azure Suite UI
- **Neko Glass UI & Azure Theme Center**: Light/dark themes, glass dropdowns & modals, 6 official color presets + dual custom pickers + 4 cross-plugin custom slots, sidebar visibility toggle, standalone fullscreen `Web UI`, and GitHub Release update checks.


### First-Run Interactive Onboarding (`? Guide`)
- **4-Step Walkthrough & Live UI Spotlighting**: Opens automatically on first launch to walk through key features, with one-click spotlight buttons that pulse-highlight the real controls on screen plus a floating return bar.
- **Persisted Across Restarts**: Completion state is stored in `~/.gemini/azure-onboarding.json` (survives sidecar port changes), and can be reopened anytime from the topbar **`? Guide`** button.

<h2 id="architecture">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-arch-en-dark.svg">
  <img src="assets/readme/sec-arch-en-light.svg" alt="How It Works" width="100%">
</picture>
</h2>

```mermaid
flowchart LR
  A["Antigravity Primary Agent<br/>Planning & Verification"] -->|"worker_execute / worker_generate"| B["Routing Profile<br/>4 Built-in + Custom Profiles"]
  B --> C{"Circuit Breaker & Failover<br/>Primary → Fallbacks"}
  C -->|"OpenAI / Anthropic"| D["External LLM Providers<br/>DeepSeek / Kimi / Ollama etc."]
  D -->|"Sandbox: readonly / edit / full"| E["Workspace I/O & Shell"]
  E -->|"Live Progress & Diff Summary"| F["MCP App Inline Card<br/>+ Console Monitor & Archive"]
```

<h2 id="installation">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-install-en-dark.svg">
  <img src="assets/readme/sec-install-en-light.svg" alt="Installation & Setup" width="100%">
</picture>
</h2>

> **Prerequisite**: **Node.js >= 20.0.0** (zero third-party npm dependencies, pure native ESM).

### Option 1 · Let Antigravity Install It for You (Recommended)

Copy and send the following prompt directly to Antigravity:

> Please clone `https://github.com/A16Nights/antigravity-external-orchestrator.git` into my Antigravity global plugins directory as `external-orchestrator`, verify the directory structure, and tell me once it is ready so I can press `Ctrl+R` to reload.

### Option 2 · Manual Git Clone

```powershell
# Windows (PowerShell)
git clone https://github.com/A16Nights/antigravity-external-orchestrator.git "$env:USERPROFILE\.gemini\config\plugins\external-orchestrator"

# macOS / Linux
git clone https://github.com/A16Nights/antigravity-external-orchestrator.git ~/.gemini/config/plugins/external-orchestrator
```

Restart or reload Antigravity (`Ctrl+R`). The MCP tools, right-hand **External Orchestrator** sidecar panel, and delegation rules will activate automatically.

> 💡 You can also launch the standalone Web Console outside Antigravity: `node sidecars/console/server.mjs`.

<h2 id="mcp-tools">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-tools-en-dark.svg">
  <img src="assets/readme/sec-tools-en-light.svg" alt="MCP Tools Reference" width="100%">
</picture>
</h2>

| Tool | Description |
| --- | --- |
| `worker_list_models` | List configured external providers (keys masked), available models, all built-in/custom routing profiles, and live circuit-breaker states |
| `worker_execute` | Delegate multi-step file read/edit/search or shell command tasks to a routing `profile` with live inline progress cards and change summaries |
| `worker_generate` | Run fast single-turn text/code generation, summarization, translation, or analysis via a profile or model without touching local files |
| `worker_test_provider` | Test connectivity, protocol compatibility, and response latency for a configured provider |
| `worker_history` | List recent worker executions (including profile labels, duration, tokens) or inspect full step-by-step tool traces by `runId` |

<h2 id="storage">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-storage-en-dark.svg">
  <img src="assets/readme/sec-storage-en-light.svg" alt="Data & Configuration" width="100%">
</picture>
</h2>

<details open>
<summary><strong>Click to inspect local data paths & shared Azure Suite configs</strong></summary>

<br>

- **Providers, API Keys & Routing Profiles**: `~/.gemini/external-orchestrator/config.json`
- **Circuit Breaker & Active Progress**: `~/.gemini/external-orchestrator/breaker-state.json`, `active-runs.json`
- **Run History & Full Traces**: `~/.gemini/external-orchestrator/runs/`
- **Shared Azure Suite Theme & Sidebar Config**: `~/.gemini/azure-theme.json`, `~/.gemini/azure-sidebar-nav.json`

</details>

<h2 id="azure-suite">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-suite-en-dark.svg">
  <img src="assets/readme/sec-suite-en-light.svg" alt="Azure Suite Ecosystem" width="100%">
</picture>
</h2>

All **10 Azure Suite plugins** share a unified **Neko Glass UI**, synchronized **Azure Theme Center** (`~/.gemini/azure-theme.json`), and customizable **Sidebar Navigation Hub** (`~/.gemini/azure-sidebar-nav.json`):

| Plugin | Repository | Core Capability |
| --- | --- | --- |
| ✦ **External Orchestrator — Multi-Model Worker Router** &nbsp;`✦ This Repo` | [antigravity-external-orchestrator](https://github.com/A16Nights/antigravity-external-orchestrator) | Multi-provider external worker routing, custom profiles, circuit breaker, live monitor & onboarding guide |
| 🪐 **Azure Orbit — Native Custom Model Mount** | [antigravity-azure-orbit](https://github.com/A16Nights/antigravity-azure-orbit) | Mount external LLM APIs directly into Antigravity's native bottom-left model selector |
| 🧭 **Azure Compass — Agent Presets & Context Monitor** | [antigravity-azure-compass](https://github.com/A16Nights/antigravity-azure-compass) | Agent mode presets, live context telemetry with auto /compact & Azure Suite sidebar hub |
| 🏛️ **Azure Corridor — Conversation & Workspace Manager** | [antigravity-azure-corridor](https://github.com/A16Nights/antigravity-azure-corridor) | Pure-native conversation & workspace sync, FTS5 search, custom quick tags, cross-workspace transfer & onboarding |
| 🌌 **Lanxi Memory — Cognitive Graph Memory** | [antigravity-lanxi-memory](https://github.com/A16Nights/antigravity-lanxi-memory) | 5-layer Markdown cognitive graph, CJK FTS5, tidal forgetting curves & starfield UI |
| 💎 **Soul.md Studio — Persona Cards & Memory** | [antigravity-soul-md](https://github.com/A16Nights/antigravity-soul-md) | Hot-swappable persona cards, workspace binding, external-model anchor & layered memory |
| 💭 **ThinkLang (思语) — Multi-Language Reasoning Switcher** | [antigravity-think-zh](https://github.com/A16Nights/antigravity-think-zh) | Simplified Chinese / Japanese / English reasoning switcher with optional native-model toggle & anti-drift hooks |
| 🪄 **Azure Wand — Windows Desktop & Web Automation** | [antigravity-azure-wand](https://github.com/A16Nights/antigravity-azure-wand) | Low-intrusion Windows desktop & web automation with 15-state independent AI cursor, pack gallery & importer |
| 🍃 **Azure Drop — Drag-Drop Files & Screenshot Helper** | [antigravity-azure-drop](https://github.com/A16Nights/antigravity-azure-drop) | Zero-`app.asar` drag/paste native mention pills, lossless PNG capture, image thumbnails/lightbox & breadcrumb context menu |
| 🔭 **Azure Lens — Multi-Account Gemini Sidekick** &nbsp;`Beta` | [antigravity-azure-lens](https://github.com/A16Nights/antigravity-azure-lens) | 1:1 native dual-state Gemini sidebar, dual-tab isolation, multi-account auto-detect, in-app modals & MCP research/review |

---

<div align="center">

📄 Released under the <a href="./LICENSE"><strong>MIT License</strong></a> · Crafted for <strong>Google Antigravity</strong>

</div>
