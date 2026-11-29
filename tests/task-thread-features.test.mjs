import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex, shutdownTestBroker } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const SCRIPT = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));

function setUp(t, behavior) {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  initGitRepo(repo);
  installFakeCodex(binDir, behavior);
  const env = buildEnv(binDir);
  const statePath = path.join(binDir, "fake-codex-state.json");
  t.after(async () => {
    await shutdownTestBroker(repo);
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });
  return {
    repo,
    command: (...args) => run(process.execPath, [SCRIPT, ...args], { cwd: repo, env }),
    fakeState: () => fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : null
  };
}

test("task preserves flag-shaped prompt text and leaves model and sandbox to Codex", (t) => {
  const { command, fakeState } = setUp(t);
  const prompt = "fix the --model x handling and mention --read-only";
  const result = command("task", prompt);
  assert.equal(result.status, 0, result.stderr);
  const state = fakeState();
  assert.equal(state.lastTurnStart.prompt, prompt);
  assert.equal(state.lastThreadStartParams.model, null);
  assert.equal(state.lastThreadStartParams.sandbox, null);
});

test("task still applies model and sandbox flags before the prompt", (t) => {
  const { command, fakeState } = setUp(t);
  const result = command("task", "--model", "gpt-6.2-sol", "--read-only", "explain", "--model", "x");
  assert.equal(result.status, 0, result.stderr);
  const state = fakeState();
  assert.equal(state.lastTurnStart.prompt, "explain --model x");
  assert.equal(state.lastThreadStartParams.model, "gpt-6.2-sol");
  assert.equal(state.lastThreadStartParams.sandbox, "read-only");
});

test("adversarial review preserves options mentioned in focus text", (t) => {
  const { repo, command, fakeState } = setUp(t);
  fs.writeFileSync(path.join(repo, "example.txt"), "before\n");
  run("git", ["add", "example.txt"], { cwd: repo });
  run("git", ["commit", "-m", "initial"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "example.txt"), "after\n");

  const focus = "check handling of --model x and --scope staged";
  const result = command("adversarial-review", "--scope", "working-tree", ...focus.split(" "));
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fakeState().lastTurnStart.prompt.includes(focus));
});

test("help inside a raw prompt prints usage before starting a job", (t) => {
  const { command, fakeState } = setUp(t);
  for (const flag of ["--help", "-h"]) {
    const result = command("task", `explain ${flag} output`);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Usage:/);
    assert.equal(fakeState(), null);
  }
});
