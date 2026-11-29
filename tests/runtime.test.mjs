import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex, shutdownTestBroker } from "./fake-codex-fixture.mjs";
import { clearClaudeSessionEnv, initGitRepo, makeTempDir as makeScratchDir, run, testEnv, writeExecutable } from "./helpers.mjs";
import { CodexAppServerClient } from "../plugins/codex/scripts/lib/app-server.mjs";
import { createBrokerEndpoint, parseBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-endpoint.mjs";
import {
  ensureBrokerSession, loadBrokerSession, saveBrokerSession, sendBrokerShutdown, spawnBrokerProcess, waitForBrokerEndpoint
} from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { listJobs, readJobFile, resolveJobFile, resolveStateDir, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");
const BROKER_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "app-server-broker.mjs");
const STOP_HOOK = path.join(PLUGIN_ROOT, "scripts", "stop-review-gate-hook.mjs");
const SESSION_HOOK = path.join(PLUGIN_ROOT, "scripts", "session-lifecycle-hook.mjs");
const testDirs = new Set();

test.before(() => clearClaudeSessionEnv(process.env));
test.afterEach(async () => {
  const dirs = [...testDirs];
  testDirs.clear();
  await Promise.all(dirs.map(shutdownTestBroker));
});

function makeTempDir() {
  const dir = makeScratchDir();
  testDirs.add(dir);
  return dir;
}

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 50 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("Timed out waiting for condition.");
}

const BROWSER_TOKEN = "tok-SECRET-123";
const EXPECTED_BROWSER_INSTRUCTIONS = "A Playwright browser connected to the user's signed-in Chrome is available. Do not submit forms, send messages, buy, delete or change data in the browser unless the task explicitly asks for it.";

function browserFixture(binDir, { mode = 0o600, configured = true } = {}) {
  const env = { ...buildEnv(binDir), HOME: binDir };
  const settingsDir = path.join(binDir, ".codex-companion");
  const settingsFile = path.join(settingsDir, "settings.json");
  const command = path.join(binDir, "playwright mcp");
  const tokenFile = path.join(binDir, "browser-token");
  writeExecutable(command, "#!/bin/sh\nexit 1\n");
  fs.writeFileSync(tokenFile, `${BROWSER_TOKEN}\n`, { mode });
  fs.chmodSync(tokenFile, mode);
  if (configured) {
    fs.mkdirSync(settingsDir);
    fs.writeFileSync(settingsFile, JSON.stringify({ browser: { command, args: ["--extension"], tokenFile } }));
  }
  return { env, settingsFile, command, tokenFile };
}

function assertBrowserThreadParams(params, command) {
  const browser = params.config?.["mcp_servers.playwright"];
  assert.equal(browser?.command, command);
  assert.deepEqual(browser.args, ["--extension"]);
  assert.ok(browser.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN === BROWSER_TOKEN, "The MCP must receive the configured token.");
  assert.ok(params.developerInstructions.includes(EXPECTED_BROWSER_INSTRUCTIONS));
}

test("browser MCP reaches task, read-only task, review and resumed threads", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "initial\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "changed\n");
  const { env, command } = browserFixture(binDir);

  for (const args of [["task", "x"], ["task", "--resume-last", "follow up"],
    ["task", "--read-only", "x"], ["review"], ["adversarial-review"]]) {
    const result = run("node", [SCRIPT, ...args], { cwd: repo, env });
    assert.equal(result.status, 0, args.join(" "));
    const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
    const params = args.includes("--resume-last") ? state.lastThreadResumeParams : state.lastThreadStartParams;
    assertBrowserThreadParams(params, command);
  }
});

test("--no-browser omits Playwright setup for new and resumed jobs", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  run("git", ["commit", "--allow-empty", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "example.txt"), "new\n");
  const { env, command } = browserFixture(binDir);
  const cli = (...args) => run("node", [SCRIPT, ...args], { cwd: repo, env });
  const state = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));

  assert.equal(cli("task", "first task").status, 0);
  const threadId = state().lastTurnStart.threadId;
  for (const [subcommand, ...flags] of [
    ["task"], ["task", "--resume-last"], ["task", "--resume-id", threadId],
    ["review"], ["adversarial-review"]
  ]) {
    const args = subcommand === "task" ? ["check this"] : [];
    const result = cli(subcommand, "--no-browser", ...flags, ...args);
    assert.equal(result.status, 0, result.stderr);
    const params = flags.length ? state().lastThreadResumeParams : state().lastThreadStartParams;
    assert.equal(Object.hasOwn(params.config ?? {}, "mcp_servers.playwright"), false);
    assert.ok(!params.developerInstructions?.includes(EXPECTED_BROWSER_INSTRUCTIONS));
  }

  assert.equal(cli("task", "--resume-id", threadId, "follow up").status, 0);
  assertBrowserThreadParams(state().lastThreadResumeParams, command);

  const rejected = cli("task", "--in-app", "--no-browser", "check this");
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /--no-browser/);
});

for (const configured of [false, true]) {
  test(`browser MCP is omitted ${configured ? "with a 0644 token file" : "without settings"}`, () => {
    const repo = makeTempDir();
    const binDir = makeTempDir();
    installFakeCodex(binDir);
    initGitRepo(repo);
    const { env } = browserFixture(binDir, { mode: configured ? 0o644 : 0o600, configured });

    const result = run("node", [SCRIPT, "task", "x"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
    assert.equal(Object.hasOwn(state.lastThreadStartParams, "config"), false);
    assert.equal(Object.hasOwn(state.lastThreadStartParams, "developerInstructions"), false);
    if (configured) {
      const setup = run("node", [SCRIPT, "setup"], { cwd: repo, env });
      assert.equal(setup.status, 0, setup.stderr);
      assert.match(setup.stdout, /browser: token file problem.*0600/i);
    }
  });
}

test("setup reads and writes state under the Codex plugin data directory", () => {
  const workspace = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const pluginData = path.join(binDir, "codex-data");
  const siblingData = path.join(binDir, "sibling-data");
  const env = {
    ...buildEnv(binDir),
    CODEX_COMPANION_PLUGIN_DATA: pluginData,
    CLAUDE_PLUGIN_DATA: siblingData
  };
  const setup = (...args) => run("node", [SCRIPT, "setup", "--json", ...args], { cwd: workspace, env });

  const enabled = setup("--enable-review-gate");
  assert.equal(enabled.status, 0, enabled.stderr);
  const statePath = path.join(pluginData, "state", path.basename(resolveStateDir(workspace)), "state.json");
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).config.stopReviewGate, true);
  assert.equal(fs.existsSync(siblingData), false);

  const report = setup();
  assert.equal(report.status, 0, report.stderr);
  assert.equal(JSON.parse(report.stdout).reviewGateEnabled, true);
});

test("setup saves browser settings under HOME for tasks even with CLAUDE_PLUGIN_DATA set", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const { env, settingsFile, command, tokenFile } = browserFixture(binDir, { configured: false });
  const pluginData = path.join(binDir, "plugin-data");
  const setupEnv = { ...env, CLAUDE_PLUGIN_DATA: pluginData };
  const cli = (...args) => run("node", [SCRIPT, "setup", "--json", ...args], { cwd: binDir, env: setupEnv });
  const setup = cli("--browser-command", command, "--browser-token-file", tokenFile);
  assert.equal(setup.status, 0);
  assert.ok(fs.existsSync(settingsFile), "Setup must write settings under HOME.");
  assert.equal(fs.existsSync(path.join(pluginData, "settings.json")), false);
  assert.equal(JSON.parse(setup.stdout).browser.status, "configured");
  assert.equal(JSON.parse(setup.stdout).browser.settingsPath, settingsFile);
  assert.ok(!setup.stdout.includes(BROWSER_TOKEN), "Setup output must keep the token private.");
  const stored = fs.readFileSync(settingsFile, "utf8");
  assert.ok(!stored.includes(BROWSER_TOKEN), "Settings must keep only the token file path.");
  assert.deepEqual(JSON.parse(stored), { browser: { command, args: ["--extension"], tokenFile } });

  const setupText = run("node", [SCRIPT, "setup"], { cwd: binDir, env: setupEnv });
  assert.equal(setupText.status, 0, setupText.stderr);
  assert.ok(setupText.stdout.includes(settingsFile), "Setup must show the settings path.");

  const task = run("node", [SCRIPT, "task", "x"], { cwd: binDir, env });
  assert.equal(task.status, 0, task.stderr);
  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assertBrowserThreadParams(state.lastThreadStartParams, command);

  fs.unlinkSync(command);
  assert.equal(JSON.parse(cli().stdout).browser.status, "command missing");
  assert.equal(JSON.parse(cli("--disable-browser").stdout).browser.status, "disabled");
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")), { browser: null });
});

test("browser token stays out of background task output, status, result and job files", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "echo-browser-token");
  initGitRepo(repo);
  const { env, command } = browserFixture(binDir);
  const cli = (command, ...args) => run("node", [SCRIPT, command, "--json", ...args], { cwd: repo, env });

  const launched = cli("task", "--background", "x");
  assert.equal(launched.status, 0);
  const { jobId } = JSON.parse(launched.stdout);
  const status = cli("status", jobId, "--wait", "--timeout-ms", "15000");
  assert.equal(status.status, 0);
  assert.equal(JSON.parse(status.stdout).job.status, "completed");
  const result = await waitFor(() => {
    const output = cli("result", jobId);
    return output.status === 0 ? output : null;
  });
  const logFile = JSON.parse(result.stdout).job.logFile;
  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assertBrowserThreadParams(state.lastThreadStartParams, command);
  assert.ok(result.stdout.includes("Browser diagnostic:"), "The fake must exercise redaction of returned output.");

  for (const [name, value] of Object.entries({
    stdout: launched.stdout,
    status: status.stdout,
    result: result.stdout,
    jobLog: fs.readFileSync(logFile, "utf8"),
    jobJson: fs.readFileSync(resolveJobFile(repo, jobId), "utf8")
  })) {
    assert.ok(!value.includes(BROWSER_TOKEN), `The token must stay out of ${name}.`);
  }
});

test("setup reports ready when fake codex is installed and authenticated", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = buildEnv(binDir);

  const result = run("node", [SCRIPT, "setup", "--json"], {
    cwd: binDir,
    env
  });

  assert.equal(result.status, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.signIn.mode, "chatgpt");
  assert.equal(payload.codex.path, env.CODEX_COMPANION_CODEX_BIN);
  assert.equal(payload.codex.version, "0.170.0");
  assert.equal(payload.codex.source, "pin");
  assert.match(payload.codex.detail, /advanced runtime available/);
  assert.equal(payload.sessionRuntime.mode, "direct");
});

test("setup is ready without npm when Codex is already installed and authenticated", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  fs.symlinkSync(process.execPath, path.join(binDir, "node"));

  const result = run("node", [SCRIPT, "setup", "--json"], {
    cwd: binDir,
    env: {
      ...buildEnv(binDir),
      PATH: binDir
    }
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.npm.available, false);
  assert.equal(payload.codex.available, true);
  assert.equal(payload.auth.loggedIn, true);
});

test("setup reports not ready when Codex is signed in with an API key", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir, "api-key-account-only");
  const env = buildEnv(binDir);
  fs.writeFileSync(path.join(env.CODEX_HOME, "auth.json"), '{"auth_mode":"apikey"}');

  const result = run("node", [SCRIPT, "setup", "--json"], {
    cwd: binDir,
    env
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, false);
  assert.equal(payload.signIn.mode, "apikey");
  assert.equal(payload.auth.loggedIn, true);
  assert.equal(payload.auth.authMethod, "apiKey");
  assert.equal(payload.auth.source, "app-server");
  assert.match(payload.auth.detail, /API key configured \(unverified\)/);
  assert.match(payload.nextSteps.join("\n"), /codex login.*ChatGPT sign-in/);
  assert.doesNotMatch(payload.nextSteps.join("\n"), /--with-api-key/);
});

test("setup is ready when the active provider does not require OpenAI login", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir, "provider-no-auth");

  const result = run("node", [SCRIPT, "setup", "--json"], {
    cwd: binDir,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.auth.loggedIn, true);
  assert.equal(payload.auth.authMethod, null);
  assert.equal(payload.auth.source, "app-server");
  assert.match(payload.auth.detail, /configured and does not require OpenAI authentication/i);
});

test("setup treats custom providers with app-server-ready config as ready", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir, "env-key-provider");

  const result = run("node", [SCRIPT, "setup", "--json"], {
    cwd: binDir,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.auth.loggedIn, true);
  assert.equal(payload.auth.authMethod, null);
  assert.equal(payload.auth.source, "app-server");
  assert.match(payload.auth.detail, /configured and does not require OpenAI authentication/i);
});

test("setup reports not ready when app-server config read fails", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir, "config-read-fails");

  const result = run("node", [SCRIPT, "setup", "--json"], {
    cwd: binDir,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, false);
  assert.equal(payload.auth.loggedIn, false);
  assert.equal(payload.auth.source, "app-server");
  assert.match(payload.auth.detail, /config\/read failed for cwd/);
});

test("review renders a no-findings result from app-server review/start", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /Reviewed uncommitted changes/);
  assert.match(result.stdout, /No material issues found/);
  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(state.lastThreadStartParams.sandbox, "read-only");
  assert.equal(state.lastThreadStartParams.approvalPolicy, "never");
});

for (const { args, sandbox, prompt } of [
  { args: ["do x"], sandbox: null, prompt: "do x" },
  { args: ["--read-only", "look"], sandbox: "read-only", prompt: "look" },
  { args: ["--write", "do x"], sandbox: null, prompt: "do x" }
]) {
  test(`task ${args.join(" ")} sends the expected permissions`, () => {
    const repo = makeTempDir();
    const binDir = makeTempDir();
    installFakeCodex(binDir);
    initGitRepo(repo);

    const result = run("node", [SCRIPT, "task", ...args], { cwd: repo, env: buildEnv(binDir) });

    assert.equal(result.status, 0, result.stderr);
    const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
    assert.equal(state.lastThreadStartParams.sandbox, sandbox);
    assert.equal(state.lastThreadStartParams.approvalPolicy, null);
    assert.equal(state.lastTurnStart.prompt, prompt);
  });
}

for (const args of [["task", "--help", "fix this"], ["task", "-h"], ["adversarial-review", "--help", "focus"], ["status", "task-id", "--help"]]) {
  test(`${args.join(" ")} prints usage without starting a thread`, () => {
    const repo = makeTempDir();
    const binDir = makeTempDir();
    const statePath = path.join(binDir, "fake-codex-state.json");
    installFakeCodex(binDir);
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
    run("git", ["add", "README.md"], { cwd: repo });
    run("git", ["commit", "-m", "init"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

    const result = run("node", [SCRIPT, ...args], { cwd: repo, env: buildEnv(binDir) });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Usage:/);
    const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : { threads: [] };
    assert.equal(state.threads.length, 0);
    assert.equal(state.appServerStarts ?? 0, 0);
  });
}

test("task keeps help flags and spacing inside the prompt", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const prompt = 'fix the --help  output for "two words"\nthen check -h';

  const result = run("node", [SCRIPT, "task", `--no-browser ${prompt}`], {
    cwd: repo, env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /^Usage:/);
  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(state.lastTurnStart.prompt, prompt);
});

test("task rejects an unknown flag before the prompt", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const result = run("node", [SCRIPT, "task", "--wirte", "x"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /Unknown option: --wirte/);
  assert.equal(fs.existsSync(path.join(binDir, "fake-codex-state.json")), false);
});

test("task runs when the active provider does not require OpenAI login", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "provider-no-auth");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "check auth preflight"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Handled the requested task/);
});

test("task runs without auth preflight so Codex can refresh an expired session", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "refreshable-auth");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "check refreshable auth"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Handled the requested task/);
});

test("task removes API key variables before starting Codex", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);

  const result = run("node", [SCRIPT, "task", "check clean env"], {
    cwd: repo,
    env: {
      ...buildEnv(binDir),
      OPENAI_API_KEY: "x",
      CODEX_API_KEY: "y",
      CODEX_ACCESS_TOKEN: "z"
    }
  });

  assert.equal(result.status, 0, result.stderr);
  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.deepEqual(state.envKeysSeen, []);
});

test("task and both review commands refuse API key sign-in before starting Codex", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  const env = buildEnv(binDir);
  fs.writeFileSync(path.join(env.CODEX_HOME, "auth.json"), '{"auth_mode":"apikey"}');

  for (const args of [
    ["task", "check sign-in"],
    ["task", "--background", "check sign-in"],
    ["review"],
    ["adversarial-review"]
  ]) {
    const result = run("node", [SCRIPT, ...args], { cwd: repo, env });

    assert.notEqual(result.status, 0, args.join(" "));
    assert.match(result.stderr, /must be signed in with ChatGPT.*codex login/);
  }
  assert.equal(fs.existsSync(path.join(binDir, "fake-codex-state.json")), false);
});

test("transfer delegates the current Claude session directly to native import", () => {
  const home = makeTempDir();
  const repo = path.join(home, "repo");
  const binDir = makeTempDir();
  const sessionId = "sess-native-transfer";
  fs.mkdirSync(repo, { recursive: true });
  const projectDir = path.join(home, ".claude", "projects", "-repo");
  const sourcePath = path.join(projectDir, `${sessionId}.jsonl`);
  fs.mkdirSync(projectDir, { recursive: true });
  installFakeCodex(binDir);
  initGitRepo(repo);

  fs.writeFileSync(
    sourcePath,
    [
      { type: "custom-title", customTitle: "Native transfer" },
      { type: "user", cwd: repo, message: { role: "user", content: "Initial request" } },
      { type: "assistant", cwd: repo, message: { role: "assistant", content: "Initial answer" } },
      { type: "user", cwd: repo, message: { role: "user", content: "/codex:transfer" } }
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    "utf8"
  );
  const result = run("node", [SCRIPT, "transfer", "--json"], {
    cwd: repo,
    env: {
      ...buildEnv(binDir, path.join(home, ".codex")),
      HOME: home,
      CODEX_COMPANION_TRANSCRIPT_PATH: sourcePath
    }
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  const canonicalSourcePath = fs.realpathSync(sourcePath);
  assert.equal(payload.threadId, "thr_1");
  assert.equal(payload.resumeCommand, "codex resume thr_1");
  assert.equal(payload.sourcePath, canonicalSourcePath);
  assert.equal(payload.sessionId, sessionId);

  const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(fakeState.threads.length, 1);
  assert.equal(fakeState.threads[0].ephemeral, false);
  assert.equal(fakeState.threads[0].name, "Native transfer");
  assert.equal(fakeState.lastExternalAgentImport.sourcePath, canonicalSourcePath);
  assert.deepEqual(
    fakeState.threads[0].visibleMessages.map((message) => message.text),
    ["Initial request", "Initial answer", "/codex:transfer"]
  );
});

test("transfer reports an actionable upgrade error when native import is unsupported", () => {
  const home = makeTempDir();
  const repo = path.join(home, "repo");
  const binDir = makeTempDir();
  const projectDir = path.join(home, ".claude", "projects", "-repo");
  const sourcePath = path.join(projectDir, "session.jsonl");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  installFakeCodex(binDir, "external-import-unsupported");
  initGitRepo(repo);
  fs.writeFileSync(
    sourcePath,
    `${JSON.stringify({ type: "user", cwd: repo, message: { role: "user", content: "Continue this work." } })}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "transfer", "--source", sourcePath, "--json"], {
    cwd: repo,
    env: {
      ...buildEnv(binDir, path.join(home, ".codex")),
      HOME: home
    }
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not support Claude session transfer/);
  assert.match(result.stderr, /@openai\/codex@latest/);
});

test("transfer fails visibly when native import completes without a ledger record", () => {
  const home = makeTempDir();
  const repo = path.join(home, "repo");
  const binDir = makeTempDir();
  const projectDir = path.join(home, ".claude", "projects", "-repo");
  const sourcePath = path.join(projectDir, "session.jsonl");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  installFakeCodex(binDir, "external-import-fails");
  initGitRepo(repo);
  fs.writeFileSync(
    sourcePath,
    `${JSON.stringify({ type: "user", cwd: repo, message: { role: "user", content: "Do not lose this request." } })}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "transfer", "--source", sourcePath], {
    cwd: repo,
    env: {
      ...buildEnv(binDir, path.join(home, ".codex")),
      HOME: home
    }
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /did not record an imported thread/);
});

test("transfer rejects sources outside the Claude projects directory", () => {
  const home = makeTempDir();
  const repo = path.join(home, "repo");
  const binDir = makeTempDir();
  const sourcePath = path.join(home, "session.jsonl");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.join(home, ".claude", "projects"), { recursive: true });
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(
    sourcePath,
    `${JSON.stringify({ type: "user", cwd: repo, message: { role: "user", content: "Outside source." } })}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "transfer", "--source", sourcePath], {
    cwd: repo,
    env: { ...buildEnv(binDir), HOME: home }
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /only from .*\.claude.*projects/);
});

test("task reports the actual Codex auth error when the run is rejected", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "auth-run-fails");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "check failed auth"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /authentication expired; run codex login/);
});

test("review commands reject missing bases before starting Codex", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  assert.equal(run("git", ["commit", "--allow-empty", "-m", "base"], { cwd: repo }).status, 0);
  const env = buildEnv(binDir);

  for (const command of ["review", "adversarial-review"]) {
    const result = run("node", [SCRIPT, command, "--base", "missing-base"], { cwd: repo, env });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /Review base "missing-base" does not resolve to a commit/);
    assert.equal(fs.existsSync(path.join(binDir, "fake-codex-state.json")), false);
    assert.deepEqual(listJobs(repo), []);
  }
});

test("review accepts the quoted raw argument style for built-in base-branch review", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review", "--base main"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /Reviewed changes against main/);
  assert.match(result.stdout, /No material issues found/);
});

test("adversarial review applies effort to both turns, investigates once and renders the structured verdict from the same thread", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0];\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0].id;\n");

  const result = run("node", [SCRIPT, "adversarial-review", "--effort", "medium"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(state.lastThreadStartParams.sandbox, "read-only");
  assert.equal(state.lastThreadStartParams.approvalPolicy, "never");
  assert.equal(state.turnStarts.length, 2);
  assert.equal(state.threads.length, 1);
  const [investigation, verdict] = state.turnStarts;
  assert.deepEqual([investigation.effort, verdict.effort], ["medium", "medium"]);
  assert.equal(investigation.threadId, verdict.threadId);
  assert.notEqual(investigation.turnId, verdict.turnId);
  assert.equal(investigation.outputSchema, null);
  const expectedSchema = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "schemas", "review-output.schema.json"), "utf8"));
  assert.deepEqual(verdict.outputSchema, expectedSchema);
  assert.equal(result.stdout, [
    "Model: gpt-5.4 (effort medium)",
    "# Codex Adversarial Review",
    "",
    "Target: working tree diff",
    "Verdict: needs-attention",
    "",
    "One adversarial concern surfaced.",
    "",
    "Findings:",
    "- [high] Missing empty-state guard (src/app.js:4-6)",
    "  The change assumes data is always present.",
    "  Recommendation: Handle empty collections before indexing.",
    "",
    "Next steps:",
    "- Add an empty-state test.",
    ""
  ].join("\n"));
});

test("adversarial review reports an investigation failure without requesting a verdict", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "investigation-fails");
  initGitRepo(repo);
  run("git", ["commit", "--allow-empty", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "example.txt"), "change\n");

  const result = run("node", [SCRIPT, "adversarial-review"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(result.status, 1);
  assert.match(result.stdout, /Investigation dependency failed/);
  assert.doesNotMatch(result.stdout, /Verdict:/);
  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(state.turnStarts.length, 1);
  assert.equal(state.turnStarts[0].outputSchema, null);
});

test("adversarial review accepts the same base-branch targeting as review", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0];\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0].id;\n");

  const result = run("node", [SCRIPT, "adversarial-review", "--base", "main"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Branch review against main|against main/i);
  assert.match(result.stdout, /Missing empty-state guard/);
});

test("adversarial review asks Codex to inspect larger diffs itself", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  for (const name of ["a.js", "b.js", "c.js"]) {
    fs.writeFileSync(path.join(repo, "src", name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "src/a.js", "src/b.js", "src/c.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "a.js"), 'export const value = "PROMPT_SELF_COLLECT_A";\n');
  fs.writeFileSync(path.join(repo, "src", "b.js"), 'export const value = "PROMPT_SELF_COLLECT_B";\n');
  fs.writeFileSync(path.join(repo, "src", "c.js"), 'export const value = "PROMPT_SELF_COLLECT_C";\n');

  const result = run("node", [SCRIPT, "adversarial-review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.match(state.turnStarts[0].prompt, /lightweight summary/i);
  assert.match(state.turnStarts[0].prompt, /read-only git commands/i);
  assert.doesNotMatch(state.turnStarts[0].prompt, /PROMPT_SELF_COLLECT_[ABC]/);
});

test("review includes reasoning output when the app server returns it", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-reasoning");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const result = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Reasoning:/);
  assert.match(result.stdout, /Reviewed the changed files and checked the likely regression paths first|Reviewed the changed files and checked the likely regression paths/i);
});

test("review logs reasoning summaries and review output to the job log", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-reasoning");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const result = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const stateDir = resolveStateDir(repo);
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  const log = fs.readFileSync(state.jobs[0].logFile, "utf8");
  assert.match(log, /Reasoning summary/);
  assert.match(log, /Reviewed the changed files and checked the likely regression paths/);
  assert.match(log, /Review output/);
  assert.match(log, /Reviewed uncommitted changes\./);
});

test("task --resume-last resumes the latest persisted task thread", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const firstRun = run("node", [SCRIPT, "task", "initial task"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(firstRun.status, 0, firstRun.stderr);

  const result = run("node", [SCRIPT, "task", "--resume-last", "follow up"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(state.lastThreadResumeParams.sandbox, null);
  assert.equal(state.lastThreadResumeParams.approvalPolicy, null);
  assert.equal(result.stdout.split("\nCodex session ID:")[0], "Model: gpt-5.4\nResumed the prior run.\nFollow-up prompt accepted.\n");
  assert.match(result.stdout, /^Codex chat: codex:\/\/threads\/thr_1$/m);
});

test("task-resume-candidate returns the latest rescue thread from the current session", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-current",
            status: "completed",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-current",
            threadId: "thr_current",
            summary: "Investigate the flaky test",
            updatedAt: "2026-03-24T20:00:00.000Z"
          },
          {
            id: "task-other-session",
            status: "completed",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-other",
            threadId: "thr_other",
            summary: "Old rescue run",
            updatedAt: "2026-03-24T20:05:00.000Z"
          },
          {
            id: "review-current",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            sessionId: "sess-current",
            threadId: "thr_review",
            summary: "Review main...HEAD",
            updatedAt: "2026-03-24T20:10:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "task-resume-candidate", "--json"], {
    cwd: workspace,
    env: {
      ...testEnv(),
      CODEX_COMPANION_SESSION_ID: "sess-current"
    }
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.available, true);
  assert.equal(payload.sessionId, "sess-current");
  assert.equal(payload.candidate.id, "task-current");
  assert.equal(payload.candidate.threadId, "thr_current");
});

test("task --resume-last does not resume a task from another Claude session", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const otherEnv = {
    ...buildEnv(binDir),
    CODEX_COMPANION_SESSION_ID: "sess-other"
  };
  const currentEnv = {
    ...buildEnv(binDir),
    CODEX_COMPANION_SESSION_ID: "sess-current"
  };

  const firstRun = run("node", [SCRIPT, "task", "initial task"], {
    cwd: repo,
    env: otherEnv
  });
  assert.equal(firstRun.status, 0, firstRun.stderr);

  const candidate = run("node", [SCRIPT, "task-resume-candidate", "--json"], {
    cwd: repo,
    env: currentEnv
  });
  assert.equal(candidate.status, 0, candidate.stderr);
  assert.equal(JSON.parse(candidate.stdout).available, false);

  const resume = run("node", [SCRIPT, "task", "--resume-last", "follow up"], {
    cwd: repo,
    env: currentEnv
  });
  assert.equal(resume.status, 1);
  assert.match(resume.stderr, /No previous Codex task thread was found for this repository\./);

  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastTurnStart.threadId, "thr_1");
  assert.equal(fakeState.lastTurnStart.prompt, "initial task");
});

test("task --resume-last ignores running tasks from other Claude sessions", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const stateDir = resolveStateDir(repo);
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-other-running",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-other",
            threadId: "thr_other",
            summary: "Other session active task",
            updatedAt: "2026-03-24T20:05:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const env = {
    ...buildEnv(binDir),
    CODEX_COMPANION_SESSION_ID: "sess-current"
  };
  const status = run("node", [SCRIPT, "status", "--json"], {
    cwd: repo,
    env
  });
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout).running, []);

  const resume = run("node", [SCRIPT, "task", "--resume-last", "follow up"], {
    cwd: repo,
    env
  });
  assert.equal(resume.status, 1);
  assert.match(resume.stderr, /No previous Codex task thread was found for this repository\./);
});

test("session start hook exports the Claude session id, transcript path, and plugin data dir", () => {
  const repo = makeTempDir();
  const envFile = path.join(makeTempDir(), "claude-env.sh");
  fs.writeFileSync(envFile, "", "utf8");
  const pluginDataDir = makeTempDir();
  const transcriptPath = path.join(repo, "session.jsonl");

  const result = run("node", [SESSION_HOOK, "SessionStart"], {
    cwd: repo,
    env: {
      ...testEnv(),
      CLAUDE_ENV_FILE: envFile,
      CLAUDE_PLUGIN_DATA: pluginDataDir
    },
    input: JSON.stringify({
      hook_event_name: "SessionStart",
      session_id: "sess-current",
      transcript_path: transcriptPath,
      cwd: repo
    })
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    fs.readFileSync(envFile, "utf8"),
    `export CODEX_COMPANION_SESSION_ID='sess-current'\nexport CODEX_COMPANION_TRANSCRIPT_PATH='${transcriptPath}'\nexport CODEX_COMPANION_PLUGIN_DATA='${pluginDataDir}'\n`
  );
});

test("repeated session starts replace managed exports and preserve unrelated lines", () => {
  const repo = makeTempDir();
  const envFile = path.join(repo, "claude-env.sh");
  const unrelated = "# Keep this comment and the blank line.\r\n\r\nexport OTHER='one'\r\nexport OTHER='two'\r\n";
  const first = { id: "first", transcript: path.join(repo, "first.jsonl"), data: makeTempDir() };
  const siblingExport = "export CLAUDE_PLUGIN_DATA='/sibling/data'\r\n";
  fs.writeFileSync(envFile,
    "export CODEX_COMPANION_SESSION_ID='old-one'\n" + unrelated + siblingExport +
    `export CLAUDE_PLUGIN_DATA='${first.data}'\n` +
    "export CODEX_COMPANION_PLUGIN_DATA='old-data'\n" +
    "export CODEX_COMPANION_SESSION_ID='old-two'\n");
  const latest = { id: "latest", transcript: path.join(repo, "latest.jsonl"), data: makeTempDir() };

  for (const { id, transcript, data } of [first, latest]) {
    const result = run("node", [SESSION_HOOK, "SessionStart"], {
      cwd: repo,
      env: { ...testEnv(), CLAUDE_ENV_FILE: envFile, CLAUDE_PLUGIN_DATA: data },
      input: JSON.stringify({ session_id: id, transcript_path: transcript })
    });
    assert.equal(result.status, 0, result.stderr);
  }

  const contents = fs.readFileSync(envFile, "utf8");
  assert.ok(contents.includes(unrelated + siblingExport));
  assert.deepEqual(contents.match(/^export CLAUDE_PLUGIN_DATA=.*$/gm), [siblingExport.trim()]);
  for (const [name, value] of [
    ["CODEX_COMPANION_SESSION_ID", latest.id],
    ["CODEX_COMPANION_TRANSCRIPT_PATH", latest.transcript],
    ["CODEX_COMPANION_PLUGIN_DATA", latest.data]
  ]) {
    const prefix = `export ${name}=`;
    assert.deepEqual(contents.split(/\r?\n/).filter((line) => line.startsWith(prefix)), [`${prefix}'${value}'`]);
  }
});

test("write task output focuses on the Codex result without generic follow-up hints", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "--write", "fix the failing test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split("\nCodex session ID:")[0], "Model: gpt-5.4\nHandled the requested task.\nTask prompt accepted.\n");
  assert.match(result.stdout, /^Codex chat: codex:\/\/threads\/thr_1$/m);
});

test("task --resume acts like --resume-last without leaking the flag into the prompt", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const firstRun = run("node", [SCRIPT, "task", "initial task"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(firstRun.status, 0, firstRun.stderr);

  const result = run("node", [SCRIPT, "task", "--resume", "follow up"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastTurnStart.threadId, "thr_1");
  assert.equal(fakeState.lastTurnStart.prompt, "follow up");
});

test("task --fresh is treated as routing control and does not leak into the prompt", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "--fresh", "diagnose the flaky test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastTurnStart.prompt, "diagnose the flaky test");
});

test("task forwards model selection and reasoning effort to app-server turn/start", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "--model", "spark", "--effort", "low", "diagnose the failing test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastTurnStart.model, "gpt-5.3-codex-spark");
  assert.equal(fakeState.lastTurnStart.effort, "low");
});

test("task logs reasoning summaries and assistant messages to the job log", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-reasoning");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "investigate the failing test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const stateDir = resolveStateDir(repo);
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  const log = fs.readFileSync(state.jobs[0].logFile, "utf8");
  assert.match(log, /Reasoning summary/);
  assert.match(log, /Inspected the prompt, gathered evidence, and checked the highest-risk paths first/);
  assert.match(log, /Assistant message/);
  assert.match(log, /Handled the requested task/);
});

test("task keeps the subagent name when its thread starts in the same chunk as the turn reply", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-subagent-same-chunk");
  initGitRepo(repo);

  const result = run("node", [SCRIPT, "task", "challenge the current design"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const state = JSON.parse(fs.readFileSync(path.join(resolveStateDir(repo), "state.json"), "utf8"));
  const log = fs.readFileSync(state.jobs[0].logFile, "utf8");
  assert.match(log, /Starting subagent design-challenger via collaboration tool: wait\./);
  assert.match(log, /Subagent design-challenger reasoning:/);
});

test("task logs subagent reasoning and messages with a subagent prefix", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-subagent");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "challenge the current design"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const stateDir = resolveStateDir(repo);
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  const log = fs.readFileSync(state.jobs[0].logFile, "utf8");
  assert.match(log, /Starting subagent design-challenger via collaboration tool: wait\./);
  assert.match(log, /Subagent design-challenger reasoning:/);
  assert.match(log, /Questioned the retry strategy and the cache invalidation boundaries\./);
  assert.match(log, /Subagent design-challenger:/);
  assert.match(
    log,
    /The design assumes retries are harmless, but they can duplicate side effects without stronger idempotency guarantees\./
  );
});

test("task waits for the main thread to complete before returning the final result", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-subagent");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "challenge the current design"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split("\nCodex session ID:")[0], "Model: gpt-5.4\nHandled the requested task.\nTask prompt accepted.\n");
});

test("task ignores later subagent messages when choosing the final returned output", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-late-subagent-message");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "challenge the current design"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split("\nCodex session ID:")[0], "Model: gpt-5.4\nHandled the requested task.\nTask prompt accepted.\n");
});

test("a broker can go idle after a task finishes without the parent turn/completed event", async (t) => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-subagent-no-main-turn-completed");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "challenge the current design"], {
    cwd: repo,
    env: { ...buildEnv(binDir), CODEX_COMPANION_BROKER_IDLE_MS: "300" }
  });

  const broker = loadBrokerSession(repo);
  if (broker) t.after(() => sendBrokerShutdown(broker.endpoint));
  assert.ok(broker);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split("\nCodex session ID:")[0], "Model: gpt-5.4\nHandled the requested task.\nTask prompt accepted.\n");
  await waitFor(() => !loadBrokerSession(repo), { timeoutMs: 2000 });
});

test("task using the shared broker still completes when Codex spawns subagents", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-subagent");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const env = buildEnv(binDir);
  const review = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env
  });
  assert.equal(review.status, 0, review.stderr);

  if (!loadBrokerSession(repo)) {
    return;
  }

  const result = run("node", [SCRIPT, "task", "challenge the current design"], {
    cwd: repo,
    env
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split("\nCodex session ID:")[0], "Model: gpt-5.4\nHandled the requested task.\nTask prompt accepted.\n");
});

test("task --background enqueues a detached worker and exposes per-job status", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "slow-task");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const launched = run("node", [SCRIPT, "task", "--background", "--json", "investigate the failing test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(launched.status, 0, launched.stderr);
  const launchPayload = JSON.parse(launched.stdout);
  assert.equal(launchPayload.status, "queued");
  assert.match(launchPayload.jobId, /^task-/);

  const waitedStatus = run(
    "node",
    [SCRIPT, "status", launchPayload.jobId, "--wait", "--timeout-ms", "15000", "--json"],
    {
      cwd: repo,
      env: buildEnv(binDir)
    }
  );

  assert.equal(waitedStatus.status, 0, waitedStatus.stderr);
  const waitedPayload = JSON.parse(waitedStatus.stdout);
  assert.equal(waitedPayload.job.id, launchPayload.jobId);
  assert.equal(waitedPayload.job.status, "completed");

  const resultPayload = await waitFor(() => {
    const result = run("node", [SCRIPT, "result", launchPayload.jobId, "--json"], {
      cwd: repo,
      env: buildEnv(binDir)
    });
    if (result.status !== 0) {
      return null;
    }
    return JSON.parse(result.stdout);
  });

  assert.equal(resultPayload.job.id, launchPayload.jobId);
  assert.equal(resultPayload.job.status, "completed");
  assert.match(resultPayload.storedJob.rendered, /Handled the requested task/);
});

for (const { behavior, expectedStatus } of [
  { behavior: "exit-during-turn", expectedStatus: "failed" },
  { behavior: "exit-after-final-answer", expectedStatus: "completed" }
]) {
  test(`a task is ${expectedStatus} when the app-server uses ${behavior}`, () => {
    const repo = makeTempDir();
    const binDir = makeTempDir();
    installFakeCodex(binDir, behavior);
    initGitRepo(repo);
    const env = buildEnv(binDir);
    const cli = (command, ...args) => run("node", [SCRIPT, command, "--json", ...args], { cwd: repo, env });

    const launched = cli("task", "--background", "inspect the failing test");
    assert.equal(launched.status, 0, launched.stderr);
    const { jobId } = JSON.parse(launched.stdout);
    const status = cli("status", jobId, "--wait", "--timeout-ms", "3000", "--poll-interval-ms", "50");
    assert.equal(status.status, 0, status.stderr);
    const { job } = JSON.parse(status.stdout);
    assert.equal(job.status, expectedStatus);
    const stored = readJobFile(resolveJobFile(repo, jobId));
    assert.equal(stored.status, expectedStatus);
    if (expectedStatus === "failed") {
      assert.match(stored.errorMessage, /app-server disconnected/i);
    } else {
      assert.equal(stored.result.rawOutput, "Handled the requested task.\nTask prompt accepted.");
    }
  });
}

test("a brokered task preserves Unicode line separators in the agent message", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "unicode-line-separators");
  initGitRepo(repo);
  const env = buildEnv(binDir);
  const result = run("node", [SCRIPT, "task", "--json", "return the message"],
    { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).rawOutput, "First\u2028second\u2029third");
  assert.ok(loadBrokerSession(repo)?.endpoint);
});

test("status marks a job with an exited worker as failed and keeps its ID and log", async () => {
  const repo = makeTempDir();
  const worker = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(worker, "exit");
  const id = "task-exited-worker";
  const logFile = path.join(repo, "worker.log");
  const record = { id, kind: "task", status: "running", pid: worker.pid, logFile };
  fs.writeFileSync(logFile, "[2026-03-18T15:30:00.000Z] Starting Codex Task.\n");
  writeJobFile(repo, id, record);
  upsertJob(repo, record);

  const status = run("node", [SCRIPT, "status", "--json"], { cwd: repo });
  assert.equal(status.status, 0, status.stderr);
  const { running, latestFinished } = JSON.parse(status.stdout);
  assert.deepEqual(running, []);
  assert.equal(latestFinished.id, id);
  assert.equal(latestFinished.status, "failed");
  assert.equal(latestFinished.logFile, logFile);
  assert.match(latestFinished.errorMessage, /worker process .* exited/i);
  assert.match(fs.readFileSync(logFile, "utf8"), /Starting Codex Task/);
  assert.equal(listJobs(repo)[0].status, "failed");
  assert.equal(readJobFile(resolveJobFile(repo, id)).status, "failed");
});

for (const { name, flags, prompt, context } of [
  { name: "opens and tracks a Desktop chat without --background", flags: [], prompt: "x" },
  { name: "opens and tracks a Desktop chat with --background", flags: ["--background"], prompt: "x" },
  { name: "opens a Desktop chat with a private handoff file for a 20 KB prompt", flags: [], prompt: "& ".repeat(10240) },
  { name: "uses a private handoff file for long Claude context", flags: ["--session-context"],
    prompt: "fix the login", context: "Earlier work ".repeat(600) + " API_TOKEN=fixture-token" }
]) {
  test(`task --in-app ${name}`, {
    skip: process.platform === "win32"
  }, async () => {
    const cwd = makeTempDir();
    const appCwd = makeTempDir();
    const binDir = makeTempDir();
    installFakeCodex(binDir);
    const env = buildEnv(binDir);
    const openCommand = path.join(binDir, "stub opener.mjs");
    const argsFile = path.join(binDir, "opener-args.json");
    const sessionFile = path.join(env.CODEX_HOME, "sessions", "2026", "11", "29", "rollout-desktop.jsonl");
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    writeExecutable(path.join(binDir, "open"), "#!/bin/sh\nexit 1\n");
    writeExecutable(openCommand, `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(args));
const records = [
  { type: "session_meta", payload: { originator: "Codex Desktop", cwd: ${JSON.stringify(appCwd)}, id: "desktop-thread" } },
  { type: "response_item", payload: { type: "message", role: "user", content: [
    { type: "input_text", text: new URL(args[0]).searchParams.get("prompt") }
  ] } },
  { type: "event_msg", payload: { type: "task_complete", last_agent_message: "Finished in the app." } }
];
fs.writeFileSync(${JSON.stringify(sessionFile)}, records.map((record) => JSON.stringify(record)).join("\\n") + "\\n");
`);
    env.CODEX_COMPANION_OPEN_COMMAND = openCommand;
    if (context) {
      const project = path.join(env.HOME, ".claude", "projects", "test");
      fs.mkdirSync(project, { recursive: true });
      env.CODEX_COMPANION_TRANSCRIPT_PATH = path.join(project, "transcript.jsonl");
      fs.writeFileSync(env.CODEX_COMPANION_TRANSCRIPT_PATH, JSON.stringify({
        type: "user", message: { content: context }
      }));
    }
    const cli = (command, ...args) => run("node", [SCRIPT, command, "--cwd", cwd, ...args], { cwd: binDir, env });

    const launched = cli("task", "--in-app", ...flags, "--json", prompt);
    assert.equal(launched.status, 0, launched.stderr);
    const { jobId, status } = JSON.parse(launched.stdout);
    assert.equal(status, "queued");

    const waited = cli("status", jobId, "--wait", "--timeout-ms", "5000", "--poll-interval-ms", "100", "--json");
    assert.equal(waited.status, 0, waited.stderr);
    assert.equal(JSON.parse(waited.stdout).job.status, "completed");
    assert.equal(listJobs(cwd).find((job) => job.id === jobId)?.kind, "in-app");

    const args = JSON.parse(fs.readFileSync(argsFile, "utf8"));
    assert.equal(args.length, 1);
    const marker = `[codex-companion:${jobId}]`;
    const linkPrompt = new URL(args[0]).searchParams.get("prompt");
    if (prompt === "x") {
      assert.equal(linkPrompt, `x\n\n${marker}`);
    } else {
      const handoffDir = path.join(env.HOME, ".codex-companion", "handoff");
      const promptFile = path.join(handoffDir, `${jobId}.md`);
      assert.ok(args[0].length < 6000, "The handoff link must fit in 6000 characters.");
      assert.equal(linkPrompt, `Read and follow ${promptFile}\n\n${marker}`);
      const handoff = fs.readFileSync(promptFile, "utf8");
      if (context) {
        assert.match(handoff, /background from another agent/);
        assert.ok(handoff.includes(context.replace("fixture-token", "[redacted]")));
        assert.doesNotMatch(handoff, /fixture-token/);
        assert.ok(handoff.endsWith(prompt));
      } else {
        assert.equal(handoff, prompt, "The handoff file must contain the whole prompt.");
      }
      assert.equal(fs.statSync(handoffDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(promptFile).mode & 0o777, 0o600);
    }
    assert.equal(fs.existsSync(path.join(binDir, "fake-codex-state.json")), false);

    const result = cli("result", jobId);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Finished in the app\./);
    assert.match(result.stdout, /Codex chat: codex:\/\/threads\/desktop-thread/);
    assert.ok(result.stdout.includes(`App chat folder: ${appCwd}`));
    assert.match(result.stdout, /Warning:.*differs.*requested/i);
    assert.ok(result.stdout.includes(cwd));
  });
}

test("task --in-app rejects both resume flags", () => {
  const cwd = makeTempDir();
  installFakeCodex(cwd);
  const env = { ...buildEnv(cwd), CODEX_COMPANION_OPEN_COMMAND: path.join(cwd, "unused-opener") };

  for (const flag of ["--resume-last", "--resume"]) {
    const result = run("node", [SCRIPT, "task", "--in-app", flag, "x"], { cwd, env });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--in-app.*--resume-last/);
  }
});

for (const flags of [["--read-only"], ["--model", "spark"], ["--effort", "high"]]) {
  test(`task --in-app rejects ${flags[0]} without queuing a job`, () => {
    const cwd = makeTempDir();
    installFakeCodex(cwd);
    const env = { ...buildEnv(cwd), CODEX_COMPANION_OPEN_COMMAND: path.join(cwd, "unused-opener") };

    const result = run("node", [SCRIPT, "task", "--in-app", ...flags, "x"], { cwd, env });

    assert.notEqual(result.status, 0);
    assert.equal(result.stderr.trim(), "--in-app runs in the Codex app with the app's own permissions, model and effort. Remove --read-only, --model and --effort, or run without --in-app.");
    assert.deepEqual(listJobs(cwd), []);
  });
}

test("review rejects focus text because it is native-review only", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const result = run("node", [SCRIPT, "review", "--scope working-tree focus on auth"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status > 0, true);
  assert.match(result.stderr, /does not support custom focus text/i);
  assert.match(result.stderr, /\/codex:adversarial-review focus on auth/i);
});

test("review rejects staged-only scope because it is native-review only", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  run("git", ["add", "README.md"], { cwd: repo });

  const result = run("node", [SCRIPT, "review", "--scope", "staged"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status > 0, true);
  assert.match(result.stderr, /Unsupported review scope "staged"/i);
  assert.match(result.stderr, /Use one of: auto, working-tree, branch, or pass --base <ref>/i);
});

test("adversarial review rejects staged-only scope to match review target selection", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  run("git", ["add", "README.md"], { cwd: repo });

  const result = run("node", [SCRIPT, "adversarial-review", "--scope", "staged"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status > 0, true);
  assert.match(result.stderr, /Unsupported review scope "staged"/i);
  assert.match(result.stderr, /Use one of: auto, working-tree, branch, or pass --base <ref>/i);
});

test("review accepts --background while still running as a tracked review job", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const launched = run("node", [SCRIPT, "review", "--background", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(launched.status, 0, launched.stderr);
  const launchPayload = JSON.parse(launched.stdout);
  assert.equal(launchPayload.review, "Review");
  assert.match(launchPayload.codex.stdout, /No material issues found/);

  const status = run("node", [SCRIPT, "status"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /# Codex Status/);
  assert.match(status.stdout, /Codex Review/);
  assert.match(status.stdout, /completed/);
});

test("status shows phases, hints, and the latest finished job", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "review-live.log");
  fs.writeFileSync(
    logFile,
    [
      "[2026-03-18T15:30:00.000Z] Starting Codex Review.",
      "[2026-03-18T15:30:01.000Z] Thread ready (thr_1).",
      "[2026-03-18T15:30:02.000Z] Turn started (turn_1).",
      "[2026-03-18T15:30:03.000Z] Reviewer started: current changes"
    ].join("\n"),
    "utf8"
  );

  const finishedJobFile = path.join(jobsDir, "review-done.json");
  fs.writeFileSync(
    finishedJobFile,
    JSON.stringify(
      {
        id: "review-done",
        status: "completed",
        title: "Codex Review",
        rendered: "# Codex Review\n\nReviewed uncommitted changes.\nNo material issues found.\n"
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-live",
            kind: "review",
            kindLabel: "review",
            status: "running",
            title: "Codex Review",
            jobClass: "review",
            phase: "reviewing",
            threadId: "thr_1",
            summary: "Review working tree diff",
            logFile,
            createdAt: "2026-03-18T15:30:00.000Z",
            updatedAt: "2026-03-18T15:30:03.000Z"
          },
          {
            id: "review-done",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            threadId: "thr_done",
            summary: "Review main...HEAD",
            createdAt: "2026-03-18T15:10:00.000Z",
            startedAt: "2026-03-18T15:10:05.000Z",
            completedAt: "2026-03-18T15:11:10.000Z",
            updatedAt: "2026-03-18T15:11:10.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "status"], {
    cwd: workspace
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Active jobs:/);
  assert.match(result.stdout, /\| Job \| Kind \| Status \| Phase \| Elapsed \| Codex Session ID \| Summary \| Actions \|/);
  assert.match(result.stdout, /\| review-live \| review \| running \| reviewing \| .* \| thr_1 \| Review working tree diff \|/);
  assert.match(result.stdout, /`\/codex:status review-live`<br>`\/codex:cancel review-live`/);
  assert.match(result.stdout, /Live details:/);
  assert.match(result.stdout, /Latest finished:/);
  assert.match(result.stdout, /Progress:/);
  assert.match(result.stdout, /Session runtime: direct startup/);
  assert.match(result.stdout, /Phase: reviewing/);
  assert.match(result.stdout, /Codex session ID: thr_1/);
  assert.match(result.stdout, /Resume in Codex: codex resume thr_1/);
  assert.match(result.stdout, /Thread ready \(thr_1\)\./);
  assert.match(result.stdout, /Reviewer started: current changes/);
  assert.match(result.stdout, /Duration: 1m 5s/);
  assert.match(result.stdout, /Codex session ID: thr_done/);
  assert.match(result.stdout, /Resume in Codex: codex resume thr_done/);
});

test("status without a job id only shows jobs from the current Claude session", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const currentLog = path.join(jobsDir, "review-current.log");
  const otherLog = path.join(jobsDir, "review-other.log");
  fs.writeFileSync(currentLog, "[2026-03-18T15:30:00.000Z] Reviewer started: current changes\n", "utf8");
  fs.writeFileSync(otherLog, "[2026-03-18T15:31:00.000Z] Reviewer started: old changes\n", "utf8");

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-current",
            kind: "review",
            kindLabel: "review",
            status: "running",
            title: "Codex Review",
            jobClass: "review",
            phase: "reviewing",
            sessionId: "sess-current",
            threadId: "thr_current",
            summary: "Current session review",
            logFile: currentLog,
            createdAt: "2026-03-18T15:30:00.000Z",
            updatedAt: "2026-03-18T15:30:00.000Z"
          },
          {
            id: "review-other",
            kind: "review",
            kindLabel: "review",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            sessionId: "sess-other",
            threadId: "thr_other",
            summary: "Previous session review",
            createdAt: "2026-03-18T15:20:00.000Z",
            startedAt: "2026-03-18T15:20:05.000Z",
            completedAt: "2026-03-18T15:21:00.000Z",
            updatedAt: "2026-03-18T15:21:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "status"], {
    cwd: workspace,
    env: {
      ...testEnv(),
      CODEX_COMPANION_SESSION_ID: "sess-current"
    }
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    [...new Set(result.stdout.match(/review-(?:current|other)/g) ?? [])],
    ["review-current"]
  );
});

test("status preserves adversarial review kind labels", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "review-adv.log");
  fs.writeFileSync(logFile, "[2026-03-18T15:30:00.000Z] Reviewer started: adversarial review\n", "utf8");

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-adv-live",
            kind: "adversarial-review",
            status: "running",
            title: "Codex Adversarial Review",
            jobClass: "review",
            phase: "reviewing",
            threadId: "thr_adv_live",
            summary: "Adversarial review current changes",
            logFile,
            createdAt: "2026-03-18T15:30:00.000Z",
            updatedAt: "2026-03-18T15:30:00.000Z"
          },
          {
            id: "review-adv",
            kind: "adversarial-review",
            status: "completed",
            title: "Codex Adversarial Review",
            jobClass: "review",
            threadId: "thr_adv_done",
            summary: "Adversarial review working tree diff",
            createdAt: "2026-03-18T15:10:00.000Z",
            startedAt: "2026-03-18T15:10:05.000Z",
            completedAt: "2026-03-18T15:11:10.000Z",
            updatedAt: "2026-03-18T15:11:10.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "status"], {
    cwd: workspace
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\| review-adv-live \| adversarial-review \| running \| reviewing \|/);
  assert.match(result.stdout, /- review-adv \| completed \| adversarial-review \| Codex Adversarial Review/);
  assert.match(result.stdout, /Codex session ID: thr_adv_live/);
  assert.match(result.stdout, /Codex session ID: thr_adv_done/);
});

test("status --wait times out cleanly when a job is still active", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "task-live.log");
  fs.writeFileSync(logFile, "[2026-03-18T15:30:00.000Z] Starting Codex Task.\n", "utf8");
  fs.writeFileSync(
    path.join(jobsDir, "task-live.json"),
    JSON.stringify(
      {
        id: "task-live",
        status: "running",
        title: "Codex Task",
        logFile
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-live",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            summary: "Investigate flaky test",
            logFile,
            createdAt: "2026-03-18T15:30:00.000Z",
            startedAt: "2026-03-18T15:30:01.000Z",
            updatedAt: "2026-03-18T15:30:02.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "status", "task-live", "--wait", "--timeout-ms", "25", "--json"], {
    cwd: workspace
  });

  assert.equal(result.status, 1, result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.job.id, "task-live");
  assert.equal(payload.job.status, "running");
  assert.equal(payload.waitTimedOut, true);
  assert.equal(payload.timeoutMs, 25);

  const text = run("node", [SCRIPT, "status", "task-live", "--wait", "--timeout-ms", "25"], {
    cwd: workspace
  });
  assert.equal(text.status, 1, text.stdout);
  assert.match(text.stdout, /wait timed out after 25 ms.*running/i);
});

test("result returns the stored output for the latest finished job by default", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  fs.writeFileSync(
    path.join(jobsDir, "review-finished.json"),
    JSON.stringify(
      {
        id: "review-finished",
        status: "completed",
        title: "Codex Review",
        rendered: "# Codex Review\n\nReviewed uncommitted changes.\nNo material issues found.\n",
        result: {
          codex: {
            stdout: "Reviewed uncommitted changes.\nNo material issues found."
          }
        },
        threadId: "thr_review_finished"
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-finished",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            threadId: "thr_review_finished",
            summary: "Review working tree diff",
            createdAt: "2026-03-18T15:00:00.000Z",
            updatedAt: "2026-03-18T15:01:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "result"], {
    cwd: workspace
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Reviewed uncommitted changes.\nNo material issues found.\n\nCodex session ID: thr_review_finished\nResume in Codex: codex resume thr_review_finished\n"
  );
});

test("result without a job id prefers the latest finished job from the current Claude session", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  fs.writeFileSync(
    path.join(jobsDir, "review-current.json"),
    JSON.stringify(
      {
        id: "review-current",
        status: "completed",
        title: "Codex Review",
        threadId: "thr_current",
        result: {
          codex: {
            stdout: "Current session output."
          }
        }
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(jobsDir, "review-other.json"),
    JSON.stringify(
      {
        id: "review-other",
        status: "completed",
        title: "Codex Review",
        threadId: "thr_other",
        result: {
          codex: {
            stdout: "Old session output."
          }
        }
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-current",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            sessionId: "sess-current",
            threadId: "thr_current",
            summary: "Current session review",
            createdAt: "2026-03-18T15:10:00.000Z",
            updatedAt: "2026-03-18T15:11:00.000Z"
          },
          {
            id: "review-other",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            sessionId: "sess-other",
            threadId: "thr_other",
            summary: "Old session review",
            createdAt: "2026-03-18T15:20:00.000Z",
            updatedAt: "2026-03-18T15:21:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "result"], {
    cwd: workspace,
    env: {
      ...testEnv(),
      CODEX_COMPANION_SESSION_ID: "sess-current"
    }
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Current session output.\n\nCodex session ID: thr_current\nResume in Codex: codex resume thr_current\n"
  );
});

test("result for a finished write-capable task returns the raw Codex final response", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const taskRun = run("node", [SCRIPT, "task", "--write", "fix the flaky integration test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(taskRun.status, 0, taskRun.stderr);

  const result = run("node", [SCRIPT, "result"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Model: gpt-5\.4\nHandled the requested task\.\nTask prompt accepted\.\n/);
  assert.match(result.stdout, /Codex session ID: thr_[a-z0-9]+/i);
  assert.match(result.stdout, /^Codex chat: codex:\/\/threads\/thr_[a-z0-9]+$/im);
});

test("cancel stops an active background job and marks it cancelled", async (t) => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: workspace,
    detached: true,
    stdio: "ignore"
  });
  sleeper.unref();

  t.after(() => {
    try {
      process.kill(-sleeper.pid, "SIGTERM");
    } catch {
      try {
        process.kill(sleeper.pid, "SIGTERM");
      } catch {
        // Ignore missing process.
      }
    }
  });

  const logFile = path.join(jobsDir, "task-live.log");
  const jobFile = path.join(jobsDir, "task-live.json");
  fs.writeFileSync(logFile, "[2026-03-18T15:30:00.000Z] Starting Codex Task.\n", "utf8");
  fs.writeFileSync(
    jobFile,
    JSON.stringify(
      {
        id: "task-live",
        status: "running",
        title: "Codex Task",
        logFile
      },
      null,
      2
    ),
    "utf8"
  );
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-live",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            summary: "Investigate flaky test",
            pid: sleeper.pid,
            logFile,
            createdAt: "2026-03-18T15:30:00.000Z",
            startedAt: "2026-03-18T15:30:01.000Z",
            updatedAt: "2026-03-18T15:30:02.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const cancel = spawn(process.execPath, [SCRIPT, "cancel", "task-live", "--json"], {
    cwd: workspace,
    env: testEnv(),
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  cancel.stdout.on("data", (chunk) => { stdout += chunk; });
  cancel.stderr.on("data", (chunk) => { stderr += chunk; });
  const [status] = await once(cancel, "close");

  assert.equal(status, 0, stderr);
  assert.equal(JSON.parse(stdout).status, "cancelled");

  await waitFor(() => {
    try {
      process.kill(sleeper.pid, 0);
      return false;
    } catch (error) {
      return error?.code === "ESRCH";
    }
  });

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  const cancelled = state.jobs.find((job) => job.id === "task-live");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.pid, null);

  const stored = JSON.parse(fs.readFileSync(jobFile, "utf8"));
  assert.equal(stored.status, "cancelled");
  assert.match(fs.readFileSync(logFile, "utf8"), /Cancelled by user/);
});

for (const behavior of ["interrupt-fails", "interrupt-stalls"]) {
  test(`cancel leaves a live worker's job unchanged when Codex uses ${behavior}`, {
    skip: process.platform === "win32"
  }, async (t) => {
    const repo = makeTempDir();
    const binDir = makeTempDir();
    installFakeCodex(binDir, behavior);
    const worker = spawn(process.execPath, ["-e",
      'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000)'], {
      cwd: repo, detached: true, stdio: ["ignore", "pipe", "ignore"]
    });
    t.after(() => worker.kill("SIGKILL"));
    await once(worker.stdout, "data");

    const job = { id: "task-live", status: "running", pid: worker.pid, threadId: "thr_live", turnId: "turn_live" };
    upsertJob(repo, job);
    writeJobFile(repo, job.id, job);
    const before = listJobs(repo)[0];
    const result = run("node", [SCRIPT, "cancel", job.id, "--json"], {
      cwd: repo, env: buildEnv(binDir), timeout: 15000
    });

    assert.equal(result.status, 1, result.error?.message ?? result.stderr);
    assert.match(result.stderr, /Codex may still be running/);
    assert.match(result.stderr, /codex:\/\/threads\/thr_live/);
    assert.deepEqual(listJobs(repo)[0], before);
    assert.deepEqual(readJobFile(resolveJobFile(repo, job.id)), job);
    assert.doesNotThrow(() => process.kill(worker.pid, 0));
  });
}

test("cancel without a job id ignores active jobs from other Claude sessions", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "task-other.log");
  fs.writeFileSync(logFile, "", "utf8");
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-other",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-other",
            summary: "Other session run",
            updatedAt: "2026-03-24T20:05:00.000Z",
            logFile
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const env = {
    ...testEnv(),
    CODEX_COMPANION_SESSION_ID: "sess-current"
  };
  const status = run("node", [SCRIPT, "status", "--json"], {
    cwd: workspace,
    env
  });
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout).running, []);

  const cancel = run("node", [SCRIPT, "cancel", "--json"], {
    cwd: workspace,
    env
  });
  assert.equal(cancel.status, 1);
  assert.match(cancel.stderr, /No active Codex jobs to cancel for this session\./);

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.equal(state.jobs[0].status, "running");
});

test("cancel with a job id can still target an active job from another Claude session", async () => {
  const exited = spawn(process.execPath, ["-e", ""]);
  await once(exited, "exit");
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "task-other.log");
  fs.writeFileSync(logFile, "", "utf8");
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-other",
            pid: exited.pid,
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-other",
            summary: "Other session run",
            updatedAt: "2026-03-24T20:05:00.000Z",
            logFile
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const env = {
    ...testEnv(),
    CODEX_COMPANION_SESSION_ID: "sess-current"
  };
  const cancel = run("node", [SCRIPT, "cancel", "task-other", "--json"], {
    cwd: workspace,
    env
  });
  assert.equal(cancel.status, 0, cancel.stderr);
  assert.equal(JSON.parse(cancel.stdout).jobId, "task-other");

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.equal(state.jobs[0].status, "cancelled");
});

test("cancel sends turn interrupt to the shared app-server before killing a brokered task", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir, "interruptible-slow-task");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const env = buildEnv(binDir);
  const launched = run("node", [SCRIPT, "task", "--background", "--json", "investigate the flaky worker timeout"], {
    cwd: repo,
    env
  });

  assert.equal(launched.status, 0, launched.stderr);
  const launchPayload = JSON.parse(launched.stdout);
  const jobId = launchPayload.jobId;
  assert.ok(jobId);

  const stateDir = resolveStateDir(repo);
  const runningJob = await waitFor(() => {
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
    const job = state.jobs.find((candidate) => candidate.id === jobId);
    if (job?.status === "running" && job.threadId && job.turnId) {
      return job;
    }
    return null;
  }, { timeoutMs: 15000 });

  const cancelResult = run("node", [SCRIPT, "cancel", jobId, "--json"], {
    cwd: repo,
    env
  });

  assert.equal(cancelResult.status, 0, cancelResult.stderr);
  const cancelPayload = JSON.parse(cancelResult.stdout);
  assert.equal(cancelPayload.status, "cancelled");
  assert.equal(cancelPayload.turnInterruptAttempted, true);
  assert.equal(cancelPayload.turnInterrupted, true);

  await waitFor(() => {
    const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
    return fakeState.lastInterrupt ?? null;
  });

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.deepEqual(fakeState.lastInterrupt, {
    threadId: runningJob.threadId,
    turnId: runningJob.turnId
  });

  const cleanup = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({
      hook_event_name: "SessionEnd",
      cwd: repo
    })
  });
  assert.equal(cleanup.status, 0, cleanup.stderr);
});

function endSession(cwd, env, sessionId) {
  const result = run(process.execPath, [SESSION_HOOK, "SessionEnd"], {
    cwd, env, input: JSON.stringify({ cwd, session_id: sessionId }), timeout: 3000
  });
  assert.equal(result.status, 0, result.stderr);
}

for (const endingSession of ["worker-session", "other-session"]) {
  test(`ending ${endingSession} preserves a running background job and its result`, async () => {
    const repo = makeTempDir();
    const binDir = makeTempDir();
    installFakeCodex(binDir, "interruptible-slow-task");
    const viewerEnv = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "viewer-session" };
    const workerEnv = { ...viewerEnv, CODEX_COMPANION_SESSION_ID: "worker-session" };
    const cli = (env, ...args) => {
      const result = run(process.execPath, [SCRIPT, args[0], "--json", ...args.slice(1)], { cwd: repo, env });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };

    const { jobId } = cli(workerEnv, "task", "--background", "finish after SessionEnd");
    try {
      await waitFor(() => listJobs(repo).find((job) => job.id === jobId && job.turnId));
      const broker = loadBrokerSession(repo);
      assert.ok(broker);
      endSession(repo, viewerEnv, endingSession);
      assert.deepEqual(loadBrokerSession(repo), broker);
      assert.ok(cli(viewerEnv, "status").running.some((job) => job.id === jobId));
      await waitFor(() => listJobs(repo).find((job) => job.id === jobId && job.status === "completed"), {
        timeoutMs: 7000
      });
      const result = run(process.execPath, [SCRIPT, "result"], { cwd: repo, env: viewerEnv });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Handled the requested task/);
    } finally {
      await waitFor(() => !listJobs(repo).some((job) => job.id === jobId && job.status === "running"), {
        timeoutMs: 7000
      });
    }
  });
}

test("session end never signals an unrelated process whose PID is in broker.json", async (t) => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = buildEnv(binDir);
  const broker = await ensureBrokerSession(repo, { env });
  assert.ok(broker);
  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true });
  const exited = once(sleeper, "exit");
  t.after(async () => { sleeper.kill(); await exited; });
  saveBrokerSession(repo, { ...broker, pid: sleeper.pid });
  endSession(repo, env, "ending");
  await delay(100);
  assert.equal(sleeper.signalCode, null);
  assert.doesNotThrow(() => process.kill(sleeper.pid, 0));
  assert.equal(loadBrokerSession(repo), null);
  assert.equal(fs.existsSync(broker.pidFile), false);
});

test("session end fully cleans up jobs for the ending session", async (t) => {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const stateDir = resolveStateDir(repo);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const completedLog = path.join(jobsDir, "completed.log");
  const runningLog = path.join(jobsDir, "running.log");
  const otherSessionLog = path.join(jobsDir, "other.log");
  const completedJobFile = path.join(jobsDir, "review-completed.json");
  const runningJobFile = path.join(jobsDir, "review-running.json");
  const otherJobFile = path.join(jobsDir, "review-other.json");
  fs.writeFileSync(completedLog, "completed\n", "utf8");
  fs.writeFileSync(runningLog, "running\n", "utf8");
  fs.writeFileSync(otherSessionLog, "other\n", "utf8");
  fs.writeFileSync(completedJobFile, JSON.stringify({ id: "review-completed" }, null, 2), "utf8");
  fs.writeFileSync(otherJobFile, JSON.stringify({ id: "review-other" }, null, 2), "utf8");

  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: repo,
    detached: true,
    stdio: "ignore"
  });
  sleeper.unref();
  fs.writeFileSync(runningJobFile, JSON.stringify({ id: "review-running" }, null, 2), "utf8");

  t.after(() => {
    try {
      process.kill(-sleeper.pid, "SIGTERM");
    } catch {
      try {
        process.kill(sleeper.pid, "SIGTERM");
      } catch {
        // Ignore missing process.
      }
    }
  });

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-completed",
            status: "completed",
            title: "Codex Review",
            sessionId: "sess-current",
            logFile: completedLog,
            createdAt: "2026-03-18T15:30:00.000Z",
            updatedAt: "2026-03-18T15:31:00.000Z"
          },
          {
            id: "review-running",
            status: "running",
            title: "Codex Review",
            sessionId: "sess-current",
            pid: sleeper.pid,
            logFile: runningLog,
            createdAt: "2026-03-18T15:32:00.000Z",
            updatedAt: "2026-03-18T15:33:00.000Z"
          },
          {
            id: "review-other",
            status: "completed",
            title: "Codex Review",
            sessionId: "sess-other",
            logFile: otherSessionLog,
            createdAt: "2026-03-18T15:34:00.000Z",
            updatedAt: "2026-03-18T15:35:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env: {
      ...testEnv(),
      CODEX_COMPANION_SESSION_ID: "sess-current"
    },
    input: JSON.stringify({
      hook_event_name: "SessionEnd",
      session_id: "sess-current",
      cwd: repo
    })
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(otherSessionLog), true);
  assert.equal(fs.existsSync(otherJobFile), true);
  assert.deepEqual(
    fs.readdirSync(path.dirname(otherJobFile)).sort(),
    [path.basename(otherJobFile), path.basename(otherSessionLog)].sort()
  );

  await waitFor(() => {
    try {
      process.kill(sleeper.pid, 0);
      return false;
    } catch (error) {
      return error?.code === "ESRCH";
    }
  });

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.deepEqual(state.jobs.map((job) => job.id), ["review-other"]);
  const otherJob = state.jobs[0];
  assert.equal(otherJob.logFile, otherSessionLog);
});

test("stop hook runs a stop-time review task and blocks on findings when the review gate is enabled", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const setup = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(setup.status, 0, setup.stderr);
  const setupPayload = JSON.parse(setup.stdout);
  assert.equal(setupPayload.reviewGateEnabled, true);

  const taskResult = run("node", [SCRIPT, "task", "--write", "fix the issue"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(taskResult.status, 0, taskResult.stderr);

  const blocked = run("node", [STOP_HOOK], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({
      cwd: repo,
      session_id: "sess-stop-review",
      last_assistant_message: "I completed the refactor and updated the retry logic."
    })
  });
  assert.equal(blocked.status, 0, blocked.stderr);
  const blockedPayload = JSON.parse(blocked.stdout);
  assert.equal(blockedPayload.decision, "block");
  assert.match(blockedPayload.reason, /Codex stop-time review found issues that still need fixes/i);
  assert.match(blockedPayload.reason, /Missing empty-state guard/i);

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.equal(fakeState.lastThreadStartParams.sandbox, "read-only");
  assert.equal(fakeState.lastThreadStartParams.approvalPolicy, null);
  assert.match(fakeState.lastTurnStart.prompt, /<task>/i);
  assert.match(fakeState.lastTurnStart.prompt, /<compact_output_contract>/i);
  assert.match(fakeState.lastTurnStart.prompt, /Only review the work from the previous Claude turn/i);
  assert.match(fakeState.lastTurnStart.prompt, /I completed the refactor and updated the retry logic\./);

  const status = run("node", [SCRIPT, "status"], {
    cwd: repo,
    env: {
      ...buildEnv(binDir),
      CODEX_COMPANION_SESSION_ID: "sess-stop-review"
    }
  });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Codex Stop Gate Review/);
});

test("stop hook logs running tasks to stderr without blocking when the review gate is disabled", () => {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const stateDir = resolveStateDir(repo);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const runningLog = path.join(jobsDir, "task-running.log");
  fs.writeFileSync(runningLog, "running\n", "utf8");

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: {
          stopReviewGate: false
        },
        jobs: [
          {
            id: "task-live",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-current",
            logFile: runningLog,
            createdAt: "2026-03-18T15:32:00.000Z",
            updatedAt: "2026-03-18T15:33:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const blocked = run("node", [STOP_HOOK], {
    cwd: repo,
    env: {
      ...testEnv(),
      CODEX_COMPANION_SESSION_ID: "sess-current"
    },
    input: JSON.stringify({ cwd: repo })
  });

  assert.equal(blocked.status, 0, blocked.stderr);
  assert.equal(blocked.stdout.trim(), "");
  assert.match(blocked.stderr, /Codex task task-live is still running/i);
  assert.match(blocked.stderr, /\/codex:status/i);
  assert.match(blocked.stderr, /\/codex:cancel task-live/i);
});

test("stop hook allows the stop when the review gate is enabled and the stop-time review task is clean", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "adversarial-clean");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const setup = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(setup.status, 0, setup.stderr);

  const allowed = run("node", [STOP_HOOK], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({ cwd: repo, session_id: "sess-stop-clean" })
  });

  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout.trim(), "");
});

test("stop hook does not block when Codex is unavailable even if the review gate is enabled", () => {
  const repo = makeTempDir();
  const env = buildEnv(makeTempDir());
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const setup = run(process.execPath, [SCRIPT, "setup", "--enable-review-gate", "--json"], {
    cwd: repo,
    env
  });
  assert.equal(setup.status, 0, setup.stderr);

  const allowed = run(process.execPath, [STOP_HOOK], {
    cwd: repo,
    env: {
      ...env,
      PATH: ""
    },
    input: JSON.stringify({ cwd: repo })
  });

  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout.trim(), "");
  assert.match(allowed.stderr, /Codex is not set up for the review gate/i);
  assert.match(allowed.stderr, /Run \/codex:setup/i);
});

test("stop hook runs the actual task when auth status looks stale", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "refreshable-auth");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const setup = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(setup.status, 0, setup.stderr);

  const allowed = run("node", [STOP_HOOK], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({ cwd: repo })
  });

  assert.equal(allowed.status, 0, allowed.stderr);
  assert.doesNotMatch(allowed.stderr, /Codex is not set up for the review gate/i);
  const payload = JSON.parse(allowed.stdout);
  assert.equal(payload.decision, "block");
  assert.match(payload.reason, /Missing empty-state guard/i);
});

async function startIdleTestBroker(t, behavior, idleMs = "300") {
  const cwd = makeScratchDir("cxc-idle-");
  const endpoint = createBrokerEndpoint(cwd);
  const pidFile = path.join(cwd, "broker.pid");
  installFakeCodex(cwd, behavior);
  const child = spawnBrokerProcess({
    scriptPath: BROKER_SCRIPT,
    cwd,
    endpoint,
    pidFile,
    logFile: path.join(cwd, "broker.log"),
    env: { ...buildEnv(cwd), CODEX_COMPANION_BROKER_IDLE_MS: idleMs }
  });
  child.ref();
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  assert.equal(await waitForBrokerEndpoint(endpoint), true);
  assert.equal(Number(fs.readFileSync(pidFile, "utf8")), child.pid);
  return { child, cwd, endpoint, pidFile };
}

test("an idle broker exits within two seconds and removes its socket and pid file", async (t) => {
  const { child, endpoint, pidFile } = await startIdleTestBroker(t);
  const socketPath = parseBrokerEndpoint(endpoint).path;
  if (process.platform !== "win32") assert.ok(fs.existsSync(socketPath));

  await waitFor(() => child.exitCode !== null, { timeoutMs: 2000 });
  assert.equal(child.exitCode, 0);
  assert.equal(fs.existsSync(socketPath), false);
  assert.equal(fs.existsSync(pidFile), false);
});

test("a broker stays up through a 1.5-second turn with no client traffic", async (t) => {
  const { child, cwd, endpoint } = await startIdleTestBroker(t, "broker-idle-slow-task");
  const client = await CodexAppServerClient.connect(cwd, { brokerEndpoint: endpoint });
  let completed = false;
  client.setNotificationHandler((message) => {
    if (message.method === "turn/completed") completed = true;
  });

  try {
    const { thread } = await client.request("thread/start", { cwd });
    await client.request("turn/start", { threadId: thread.id, input: [{ type: "text", text: "look" }] });
    await delay(600);
    assert.equal(completed, false);
    assert.equal(child.exitCode, null);
    await waitFor(() => completed);
    assert.equal(child.exitCode, null);
  } finally {
    await client.close();
  }
  await waitFor(() => child.exitCode !== null, { timeoutMs: 2000 });
  assert.equal(child.exitCode, 0);
});

test("a broker keeps a streaming turn alive after its client disconnects", async (t) => {
  const { child, cwd, endpoint } = await startIdleTestBroker(t, "broker-idle-slow-task");
  const client = await CodexAppServerClient.connect(cwd, { brokerEndpoint: endpoint });
  try {
    const { thread } = await client.request("thread/start", { cwd });
    await client.request("turn/start", { threadId: thread.id, input: [{ type: "text", text: "look" }] });
  } finally {
    await client.close();
  }

  await delay(600);
  assert.equal(child.exitCode, null);
  await waitFor(() => child.exitCode !== null, { timeoutMs: 2000 });
  assert.equal(child.exitCode, 0);
});

test("broker shutdown refuses another client or an active stream and accepts when idle", async (t) => {
  const { child, cwd, endpoint } = await startIdleTestBroker(t, "broker-idle-slow-task", "30000");
  const client = await CodexAppServerClient.connect(cwd, { brokerEndpoint: endpoint });
  try {
    assert.equal(await sendBrokerShutdown(endpoint), false);
    const { thread } = await client.request("thread/start", { cwd });
    await client.request("turn/start", { threadId: thread.id, input: [{ type: "text", text: "look" }] });
  } finally {
    await client.close();
  }
  assert.equal(await sendBrokerShutdown(endpoint), false);
  await waitFor(() => sendBrokerShutdown(endpoint));
  await waitFor(() => child.exitCode !== null);
  assert.equal(child.exitCode, 0);
});

test("a broker exits and removes its socket and pid file when Codex dies during a turn", async (t) => {
  const { child, cwd, endpoint, pidFile } = await startIdleTestBroker(t, "exit-during-turn");
  const client = await CodexAppServerClient.connect(cwd, { brokerEndpoint: endpoint });
  try {
    const { thread } = await client.request("thread/start", { cwd });
    const { turn } = await client.request("turn/start", { threadId: thread.id, input: [{ type: "text", text: "look" }] });
    assert.equal(turn.status, "inProgress");
  } finally {
    await client.close();
  }

  await waitFor(() => child.exitCode !== null, { timeoutMs: 3000 });
  assert.equal(child.exitCode, 0);
  assert.equal(fs.existsSync(parseBrokerEndpoint(endpoint).path), false);
  assert.equal(fs.existsSync(pidFile), false);
});

function prepareBrokerVersionChange(t) {
  const cwd = makeScratchDir();
  const firstBin = path.join(cwd, "first bin");
  const secondBin = path.join(cwd, "second bin");
  for (const bin of [firstBin, secondBin]) fs.mkdirSync(bin);
  installFakeCodex(firstBin);
  installFakeCodex(secondBin, "review-ok", { version: "0.171.0" });
  const firstEnv = buildEnv(firstBin);
  const secondEnv = { ...firstEnv, CODEX_COMPANION_CODEX_BIN: buildEnv(secondBin).CODEX_COMPANION_CODEX_BIN };

  t.after(async () => {
    await shutdownTestBroker(cwd);
    await waitFor(() => !loadBrokerSession(cwd), { timeoutMs: 2000 });
    fs.rmSync(resolveStateDir(cwd), { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  return { cwd, firstEnv, secondEnv };
}

test("a running job keeps its broker when the pinned Codex changes", { skip: process.platform === "win32" }, async (t) => {
  const { cwd, firstEnv, secondEnv } = prepareBrokerVersionChange(t);
  const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = once(worker, "exit");
  t.after(async () => { worker.kill(); await exited; });
  const firstBroker = await ensureBrokerSession(cwd, { env: firstEnv });
  assert.ok(firstBroker?.pid);
  upsertJob(cwd, { id: "task-running", status: "running", pid: worker.pid });

  const broker = await ensureBrokerSession(cwd, { env: secondEnv });

  assert.equal(broker?.endpoint, firstBroker.endpoint);
  assert.equal(broker.pid, firstBroker.pid);
  assert.deepEqual(loadBrokerSession(cwd), firstBroker);
  assert.equal(await waitForBrokerEndpoint(firstBroker.endpoint), true);
  assert.equal(run("/bin/ps", ["-p", String(firstBroker.pid), "-o", "pid="]).stdout.trim(), String(firstBroker.pid));
});

test("an exited worker and a missing worker PID do not block broker replacement", async (t) => {
  const { cwd, firstEnv, secondEnv } = prepareBrokerVersionChange(t);
  const worker = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(worker, "exit");
  const firstBroker = await ensureBrokerSession(cwd, { env: firstEnv });
  assert.ok(firstBroker?.pid);
  upsertJob(cwd, { id: "task-orphaned", status: "running", pid: worker.pid });
  upsertJob(cwd, { id: "task-missing-pid", status: "running" });
  const jobs = listJobs(cwd);

  const broker = await ensureBrokerSession(cwd, { env: secondEnv });

  assert.equal(broker?.codexVersion, "0.171.0");
  assert.notEqual(broker.pid, firstBroker.pid);
  assert.equal(fs.existsSync(firstBroker.pidFile), false);
  assert.deepEqual(listJobs(cwd), jobs);
});

test("a running in-app job does not block broker replacement", async (t) => {
  const { cwd, firstEnv, secondEnv } = prepareBrokerVersionChange(t);
  const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = once(worker, "exit");
  t.after(async () => { worker.kill(); await exited; });
  const firstBroker = await ensureBrokerSession(cwd, { env: firstEnv });
  assert.ok(firstBroker?.pid);
  upsertJob(cwd, { id: "task-in-app", status: "running", pid: worker.pid, kind: "in-app" });

  const broker = await ensureBrokerSession(cwd, { env: secondEnv });

  assert.equal(broker?.codexVersion, "0.171.0");
  assert.notEqual(broker.pid, firstBroker.pid);
});

test("tasks replace the broker when the pinned Codex changes", { skip: process.platform === "win32" }, async (t) => {
  const { cwd, firstEnv, secondEnv } = prepareBrokerVersionChange(t);

  const first = run("node", [SCRIPT, "task", "do x"], { cwd, env: firstEnv });
  assert.equal(first.status, 0, first.stderr);
  const firstBroker = loadBrokerSession(cwd);
  assert.ok(firstBroker?.pid);

  const second = run("node", [SCRIPT, "task", "do x"], { cwd, env: secondEnv });
  assert.equal(second.status, 0, second.stderr);
  const secondBroker = loadBrokerSession(cwd);
  assert.ok(secondBroker?.pid);

  assert.notEqual(secondBroker.pid, firstBroker.pid);
  await waitFor(() => run("/bin/ps", ["-p", String(firstBroker.pid), "-o", "pid="]).stdout.trim() === "");
  assert.equal(fs.existsSync(firstBroker.pidFile), false);
  assert.equal(firstBroker.codexPath, firstEnv.CODEX_COMPANION_CODEX_BIN);
  assert.equal(firstBroker.codexVersion, "0.170.0");
  assert.equal(secondBroker.codexPath, secondEnv.CODEX_COMPANION_CODEX_BIN);
  assert.equal(secondBroker.codexVersion, "0.171.0");

  const setup = run("node", [SCRIPT, "setup", "--json"], { cwd, env: secondEnv });
  assert.equal(setup.status, 0, setup.stderr);
  const broker = JSON.parse(setup.stdout).brokers.find((entry) => entry.pid === secondBroker.pid);
  assert.equal(broker?.cwd, fs.realpathSync(cwd));
  assert.equal(broker?.codexVersion, "0.171.0");
  assert.ok(broker.elapsedSeconds >= 0);
  assert.ok(fs.existsSync(secondBroker.pidFile));
});

test("commands lazily start and reuse one shared app-server after first use", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");

  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const env = buildEnv(binDir);

  const review = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env
  });
  assert.equal(review.status, 0, review.stderr);

  const brokerSession = loadBrokerSession(repo);
  if (!brokerSession) {
    return;
  }

  const adversarial = run("node", [SCRIPT, "adversarial-review"], {
    cwd: repo,
    env
  });
  assert.equal(adversarial.status, 0, adversarial.stderr);

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.equal(fakeState.appServerStarts, 1);

  const cleanup = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({
      hook_event_name: "SessionEnd",
      cwd: repo
    })
  });
  assert.equal(cleanup.status, 0, cleanup.stderr);
});

test("setup reuses an existing shared app-server without starting another one", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");

  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const env = buildEnv(binDir);

  const review = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env
  });
  assert.equal(review.status, 0, review.stderr);

  const brokerSession = loadBrokerSession(repo);
  if (!brokerSession) {
    return;
  }

  const setup = run("node", [SCRIPT, "setup", "--json"], {
    cwd: repo,
    env
  });
  assert.equal(setup.status, 0, setup.stderr);

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.equal(fakeState.appServerStarts, 1);

  const cleanup = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({
      hook_event_name: "SessionEnd",
      cwd: repo
    })
  });
  assert.equal(cleanup.status, 0, cleanup.stderr);
});

test("status reports shared session runtime when a lazy broker is active", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const review = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(review.status, 0, review.stderr);

  if (!loadBrokerSession(repo)) {
    return;
  }

  const result = run("node", [SCRIPT, "status"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Session runtime: shared session/);
});

test("setup and status honor --cwd when reading shared session runtime", () => {
  const targetWorkspace = makeTempDir();
  const invocationWorkspace = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const endpoint = `unix:${path.join(targetWorkspace, "fake-broker.sock")}`;

  saveBrokerSession(targetWorkspace, {
    endpoint
  });

  const status = run("node", [SCRIPT, "status", "--cwd", targetWorkspace], {
    cwd: invocationWorkspace
  });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Session runtime: shared session/);

  const setup = run("node", [SCRIPT, "setup", "--cwd", targetWorkspace, "--json"], {
    cwd: invocationWorkspace,
    env: buildEnv(binDir)
  });
  assert.equal(setup.status, 0, setup.stderr);
  const payload = JSON.parse(setup.stdout);
  assert.equal(payload.sessionRuntime.mode, "shared");
  assert.equal(payload.sessionRuntime.endpoint, endpoint);
});
