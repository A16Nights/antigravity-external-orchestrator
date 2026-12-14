import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const script = fs.readFileSync(new URL("../sidecars/console/v15-panels.js", import.meta.url), "utf8");
for (const [decisions, expected] of [
  [[false], []],
  [[true, false], [false]],
  [[true, true], [false, true]]
]) {
  test("rollback asks again before overwriting conflicts: " + decisions.join(", "), async () => {
    const calls = [], prompts = [];
    const window = {
      async azureConfirm(opts) {
        prompts.push(opts);
        return decisions[prompts.length - 1];
      }
    };
    const fetch = async (_url, opts) => {
      const { force } = JSON.parse(opts.body);
      calls.push(force);
      return force
        ? { status: 200, ok: true, json: async () => ({}) }
        : { status: 409, ok: false, json: async () => ({ conflicts: [{ path: "a.js" }] }) };
    };
    vm.runInNewContext(script, { window, fetch });
    await window.rollbackOrchestratorRun("demo");
    assert.deepEqual(calls, expected);
    assert.equal(prompts.length, decisions.length);
    if (prompts.length > 1) assert.match(prompts[1].message, /a\.js/);
  });
}
