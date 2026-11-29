import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex, shutdownTestBroker } from "./fake-codex-fixture.mjs";
import { clearClaudeSessionEnv, initGitRepo, makeTempDir, run } from "./helpers.mjs";

const SCRIPT = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
const SOL = "gpt-6.2-sol";

test.before(() => clearClaudeSessionEnv(process.env));

function runTaskWithEffort(t, effort, { model, cache = true } = {}) {
  const repo = makeTempDir();
  t.after(() => shutdownTestBroker(repo));
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  const env = buildEnv(binDir);
  if (cache) {
    fs.writeFileSync(path.join(env.CODEX_HOME, "models_cache.json"), JSON.stringify({
      models: [
        {
          slug: SOL,
          supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra"].map((effort) => ({ effort }))
        },
        { slug: "gpt-5.3-codex-spark", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] }
      ]
    }));
  }

  const args = ["task", "--effort", effort];
  if (model) {
    args.push("--model", model);
  }
  const result = run("node", [SCRIPT, ...args, "do x"], { cwd: repo, env });
  const statePath = path.join(binDir, "fake-codex-state.json");
  const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : null;
  return { result, state };
}

for (const { effort, model } of [{ effort: "max", model: SOL }, { effort: "ultra" }]) {
  test(`--effort ${effort} is forwarded when listed in the model cache`, (t) => {
    const { result, state } = runTaskWithEffort(t, effort, { model });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(state.lastTurnStart.effort, effort);
  });
}

test("--effort bogus is rejected with the six cached Sol levels", (t) => {
  const { result, state } = runTaskWithEffort(t, "bogus", { model: SOL });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unsupported reasoning effort "bogus".*low, medium, high, xhigh, max, ultra/);
  assert.equal(state, null);
});

test("effort validation uses the requested model's levels in the cache", (t) => {
  const { result } = runTaskWithEffort(t, "max", { model: "spark" });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unsupported reasoning effort "max".*low, high\./);
});

test("a lowercase effort is forwarded when the model cache is missing", (t) => {
  const { result, state } = runTaskWithEffort(t, "persistent", { cache: false });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(state.lastTurnStart.effort, "persistent");
});
