import { injectAzureUiKit } from "../lib/azure-ui-kit.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyPluginUpdate, compareVersions, readPluginVersion } from "../lib/update-checker.mjs";

function fixture(t, zipVersion = "2.0.0") {
  const pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), "release-test-"));
  t.after(() => fs.rmSync(pluginRoot, { recursive: true, force: true }));
  const file = (name) => path.join(pluginRoot, name);
  const manifest = (version) => JSON.stringify({ name: "demo", version });
  fs.writeFileSync(file("plugin.json"), manifest("1.0.0"));
  fs.writeFileSync(file("a.js"), "original");
  const requests = [];
  const opts = {
    pluginRoot, repo: "example/demo",
    async fetchFn(url, init) {
      if (init.method === "HEAD") return { ok: false, status: 404, url };
      if (url.includes("api.github.com")) {
        return Response.json({ tag_name: "2.0.0", name: "v2.0.0 — 更新说明" });
      }
      requests.push(url);
      return new Response(Uint8Array.of(80, 75, 3, 4));
    },
    async execFileFn(cmd, args, options) {
      const out = options.env?.AGY_OUT || args.at(-1);
      fs.mkdirSync(out);
      fs.writeFileSync(path.join(out, "plugin.json"), manifest(zipVersion));
      fs.writeFileSync(path.join(out, "a.js"), "new");
      fs.writeFileSync(path.join(out, "b.js"), "added");
    }
  };
  return { file, requests, opts };
}

test("API fallback downloads the exact tag, independent of display title", async t => {
  const { opts, requests } = fixture(t);
  const result = await applyPluginUpdate(opts);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(requests, ["https://codeload.github.com/example/demo/zip/refs/tags/2.0.0"]);
  assert.equal(readPluginVersion(opts.pluginRoot), "2.0.0");
});

test("archive version mismatch stops before modifying files", async t => {
  const { opts, file } = fixture(t, "1.9.9");
  const result = await applyPluginUpdate(opts);
  assert.equal(result.ok, false);
  assert.match(result.error, /版本/);
  assert.equal(fs.readFileSync(file("a.js"), "utf8"), "original");
  assert.equal(readPluginVersion(opts.pluginRoot), "1.0.0");
});

test("locked manifest rolls back replacements and additions", async t => {
  const { opts, file } = fixture(t);
  const original = fs.renameSync;
  t.mock.method(fs, "renameSync", (src, dst) => {
    if (src === file("plugin.json")) throw Object.assign(Error("locked"), { code: "EBUSY" });
    return original(src, dst);
  });
  const result = await applyPluginUpdate(opts);
  assert.equal(result.ok, false);
  assert.match(result.error, /plugin\.json/);
  assert.equal(fs.readFileSync(file("a.js"), "utf8"), "original");
  assert.equal(fs.existsSync(file("b.js")), false);
  assert.equal(readPluginVersion(opts.pluginRoot), "1.0.0");
});

test("a failed restore preserves the original files for manual recovery", async t => {
  const { opts, file } = fixture(t);
  const original = fs.renameSync;
  t.mock.method(fs, "renameSync", (src, dst) => {
    if (src === file("plugin.json") || (dst === file("a.js") && path.basename(path.dirname(src)) === "old")) {
      throw new Error("locked");
    }
    return original(src, dst);
  });
  const result = await applyPluginUpdate(opts);
  assert.equal(result.ok, false);
  const backup = fs.readdirSync(opts.pluginRoot).find(name => name.startsWith(".backup-update-"));
  assert.ok(backup && result.error.includes(backup));
  assert.equal(fs.readFileSync(path.join(file(backup), "old", "a.js"), "utf8"), "original");
  assert.equal(readPluginVersion(opts.pluginRoot), "1.0.0");
});

test("git pull without the advertised version cannot report success", async t => {
  const { opts, file } = fixture(t);
  fs.mkdirSync(file(".git"));
  const result = await applyPluginUpdate({ ...opts, execFileFn: async () => ({ stdout: "" }) });
  assert.equal(result.ok, false);
  assert.equal(result.newVersion, "1.0.0");
});

test("version precedence ignores build metadata and compares prerelease numbers", () => {
  assert.equal(compareVersions("1.2.3-rc.10", "1.2.3-rc.2"), 1);
  assert.equal(compareVersions("1.2.3-rc.2+x", "1.2.3-rc.2+y"), 0);
  assert.equal(compareVersions("1.2.3+build-2", "1.2.3"), 0);
});

test("sidecar embeds the same standalone version comparison", () => {
  const html = injectAzureUiKit("<body></body>", "demo");
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(m => m[1].includes("const cmpVer ="))[1];
  new Function(script);
  const compare = new Function("return " + compareVersions.toString())();
  assert.ok(script.includes(compareVersions.toString()));
  assert.equal(compare("1.0.0-rc.10", "1.0.0-rc.2"), 1);
});
