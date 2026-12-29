import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeWorkerToolCall, runWorkerTool } from "../lib/worker-tools.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "eo-tool-norm-"));
}

test("normalizeWorkerToolCall: 解包 DeferExecuteTool / run_mcp / mcp_openai_tools_* 前缀", () => {
  const n1 = normalizeWorkerToolCall("DeferExecuteTool", {
    toolName: "mcp_openai_tools_search_files",
    params: { query: "UniversalActionLearner", extensions: [".cs"] }
  });
  assert.equal(n1.name, "search_files");
  assert.equal(n1.unwrapped, true);
  assert.equal(n1.args.query, "UniversalActionLearner");
  assert.deepEqual(n1.args.extensions, [".cs"]);

  const n2 = normalizeWorkerToolCall("run_mcp", {
    server_name: "openai_tools",
    tool_name: "read_file",
    args: JSON.stringify({ file_path: "<no value>/src/App.cs", offset: 10, limit: 20 })
  });
  assert.equal(n2.name, "read_file");
  assert.equal(n2.unwrapped, true);
  assert.equal(n2.args.path, "src/App.cs");
  assert.equal(n2.args.start_line, 10);
  assert.equal(n2.args.end_line, 29);

  const n3 = normalizeWorkerToolCall("mcp_openai_tools_edit_file", {
    file_path: "a.txt",
    old_string: "foo",
    new_string: ""
  });
  assert.equal(n3.name, "edit_file");
  assert.equal(n3.args.path, "a.txt");
  assert.equal(n3.args.target, "foo");
  assert.equal(n3.args.replacement, "");
});

test("runWorkerTool: Glob / Read / Edit / Grep 别名全链路在真实目录跑通", async () => {
  const dir = makeTempDir();
  try {
    const nestedDir = path.join(dir, "Modules", "Learning");
    fs.mkdirSync(nestedDir, { recursive: true });
    const filePath = path.join(nestedDir, "UniversalActionLearner.cs");
    fs.writeFileSync(filePath, "class UniversalActionLearner {\n  int Version = 1;\n}\n", "utf8");

    // 1. Glob 找深层文件
    const globRes = await runWorkerTool({
      name: "Glob",
      args: { pattern: "**/UniversalAction*.cs", path: "<no value>" },
      cwd: dir,
      mode: "edit"
    });
    assert.equal(globRes.entries.length, 1);
    assert.equal(globRes.entries[0].path.replace(/\\/g, "/"), "Modules/Learning/UniversalActionLearner.cs");

    // 2. Read 按 file_path 读取
    const readRes = await runWorkerTool({
      name: "Read",
      args: { file_path: "Modules/Learning/UniversalActionLearner.cs", offset: 1, limit: 2 },
      cwd: dir,
      mode: "edit"
    });
    assert.match(readRes.content, /1: class UniversalActionLearner/);
    assert.equal(readRes.endLine, 2);

    // 3. Edit 按 old_string / new_string 修改
    const tracker = { createdFiles: [], modifiedFiles: [], blockedWrites: [], fileFingerprints: {} };
    const editRes = await runWorkerTool({
      name: "Edit",
      args: {
        file_path: "Modules/Learning/UniversalActionLearner.cs",
        old_string: "int Version = 1;",
        new_string: "int Version = 2;"
      },
      cwd: dir,
      mode: "edit",
      tracker
    });
    assert.equal(editRes.ok, true);
    assert.match(fs.readFileSync(filePath, "utf8"), /int Version = 2;/);

    // 4. DeferExecuteTool + Grep 检索
    const grepRes = await runWorkerTool({
      name: "DeferExecuteTool",
      args: {
        toolName: "mcp_openai_tools_search_files",
        params: { query: "Version = 2", extensions: [".cs"] }
      },
      cwd: dir,
      mode: "edit"
    });
    assert.equal(grepRes.count, 1);
    assert.equal(grepRes.matches[0].line, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runWorkerTool: 权限边界不放松，且未知工具/未开放工具给出清晰纠偏提示", async () => {
  const dir = makeTempDir();
  try {
    // edit 模式下 Shell 仍被禁止，但明确提示文件工具可用
    await assert.rejects(
      () => runWorkerTool({ name: "Shell", args: { command: "echo hi" }, cwd: dir, mode: "edit" }),
      (err) => {
        assert.match(err.message, /未开放工具 "run_command"/);
        assert.match(err.message, /并非禁用全部工具/);
        assert.match(err.message, /read_file/);
        assert.match(err.message, /edit_file/);
        return true;
      }
    );

    // readonly 模式下 Edit 仍被禁止
    await assert.rejects(
      () => runWorkerTool({ name: "Edit", args: { file_path: "a.txt", old_string: "a", new_string: "b" }, cwd: dir, mode: "readonly" }),
      (err) => {
        assert.match(err.message, /未开放工具 "edit_file"/);
        assert.match(err.message, /list_dir, read_file, search_files/);
        return true;
      }
    );

    // 完全未知或畸形工具名明确告知“未知工具名称 + 可用工具列表”
    await assert.rejects(
      () => runWorkerTool({ name: "read_path</arg_key><arg_value>Foo.cs</arg_value>", args: {}, cwd: dir, mode: "edit" }),
      (err) => {
        assert.match(err.message, /未知工具名称/);
        assert.match(err.message, /并未禁用工具/);
        assert.match(err.message, /read_file/);
        assert.match(err.message, /edit_file/);
        return true;
      }
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
