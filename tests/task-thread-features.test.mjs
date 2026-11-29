import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex, shutdownTestBroker } from "./fake-codex-fixture.mjs";
import { clearClaudeSessionEnv, initGitRepo, makeTempDir, run } from "./helpers.mjs";

import { listJobs, upsertJob } from "../plugins/codex/scripts/lib/state.mjs";

const SCRIPT = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));

test.before(() => clearClaudeSessionEnv(process.env));

function setUp(t, behavior, { timeout, env: extraEnv } = {}) {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  initGitRepo(repo);
  installFakeCodex(binDir, behavior);
  const env = { ...buildEnv(binDir), ...extraEnv };
  const statePath = path.join(binDir, "fake-codex-state.json");
  t.after(async () => {
    await shutdownTestBroker(repo);
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });
  return {
    repo,
    command: (...args) => run(process.execPath, [SCRIPT, ...args], { cwd: repo, env, timeout }),
    fakeState: () => fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : null
  };
}

function makeReviewableChange(repo) {
  fs.writeFileSync(path.join(repo, "example.txt"), "before\n");
  run("git", ["add", "example.txt"], { cwd: repo });
  run("git", ["commit", "-m", "initial"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "example.txt"), "after\n");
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
  makeReviewableChange(repo);

  const focus = "check handling of --model x and --scope staged";
  const result = command("adversarial-review", "--scope", "working-tree", ...focus.split(" "));
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fakeState().turnStarts[0].prompt.includes(focus));
});

test("help before a raw prompt prints usage before starting a job", (t) => {
  const { command, fakeState } = setUp(t);
  for (const flag of ["--help", "-h"]) {
    const result = command("task", `--no-browser ${flag} explain the output`);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Usage:/);
    assert.equal(fakeState(), null);
  }
});

test("task resumes the exact thread in the background and forwards its options", (t) => {
  const { command, fakeState } = setUp(t);
  assert.equal(command("task", "first chat").status, 0);
  const threadId = fakeState().lastTurnStart.threadId;
  assert.equal(command("task", "second chat").status, 0);
  assert.notEqual(fakeState().lastTurnStart.threadId, threadId);

  const launch = command("task", "--background", "--json", "--resume-id", threadId,
    "--read-only", "--model", "gpt-6.2-sol", "--effort", "high", "follow up");
  assert.equal(launch.status, 0, launch.stderr);
  const { jobId } = JSON.parse(launch.stdout);
  const status = command("status", jobId, "--wait", "--json", "--poll-interval-ms", "50", "--timeout-ms", "10000");
  assert.equal(status.status, 0, status.stderr);
  const job = JSON.parse(status.stdout).job;
  assert.equal(job.status, "completed", job.errorMessage);
  const state = fakeState();
  assert.equal(state.lastThreadResumeParams.threadId, threadId);
  assert.equal(state.lastThreadResumeParams.sandbox, "read-only");
  assert.equal(state.lastTurnStart.threadId, threadId);
  assert.equal(state.lastTurnStart.model, "gpt-6.2-sol");
  assert.equal(state.lastTurnStart.effort, "high");
  assert.equal(state.lastTurnStart.prompt, "follow up");
});

test("task rejects conflicts with --resume-id before starting Codex", (t) => {
  const { command, fakeState } = setUp(t);
  for (const flag of ["--resume-last", "--resume", "--fresh", "--in-app"]) {
    const result = command("task", "--resume-id", "thr_1", flag, "follow up");
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes("--resume-id") && result.stderr.includes(flag), result.stderr);
    assert.equal(fakeState(), null);
  }
});

test("task reports Codex's error for an unknown --resume-id", (t) => {
  const { command } = setUp(t);
  const result = command("task", "--resume-id", "unknown-chat");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unknown thread unknown-chat/);
});

test("task refuses to resume a thread another job in the repo is using", (t) => {
  const { command, fakeState, repo } = setUp(t);
  assert.equal(command("task", "first chat").status, 0);
  const threadId = fakeState().lastTurnStart.threadId;
  upsertJob(repo, { id: "other-job", sessionId: "other-session", status: "running", pid: process.pid, threadId });

  for (const flags of [[], ["--background"]]) {
    const result = command("task", ...flags, "--resume-id", threadId, "follow up");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /other-job/);
    assert.equal(fakeState().lastThreadResumeParams, undefined);
  }
});

for (const { behavior, flags, resumes, unsubscribes, fails } of [
  { behavior: "loaded-sandbox", flags: ["--read-only"], resumes: 2, unsubscribes: 1 },
  { behavior: "loaded-sandbox", flags: [], resumes: 1, unsubscribes: 0 },
  { behavior: "sticky-sandbox", flags: ["--read-only"], resumes: 2, unsubscribes: 1, fails: true },
  { behavior: "missing-sandbox", flags: ["--read-only"], resumes: 1, unsubscribes: 0 }
]) {
  test(`resume handles ${behavior} with ${flags.join(" ") || "config defaults"}`, async (t) => {
    const { command, fakeState } = setUp(t, behavior);
    const start = command("task", "initial task");
    assert.equal(start.status, 0, start.stderr);
    const before = fakeState();
    const result = command("task", "--resume-last", ...flags, "follow-up task");
    if (fails) {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /workspaceWrite.*read-only.*--fresh/);
    } else {
      assert.equal(result.status, 0, result.stderr);
    }

    // Both task sockets release their subscription on close, in addition to
    // any unsubscribe the client sends while reloading the configured sandbox.
    const expectedUnsubscribes = unsubscribes + 2;
    const deadline = Date.now() + 3000;
    let state;
    do {
      state = fakeState();
      if (state?.threadUnsubscribes === expectedUnsubscribes) break;
      await delay(20);
    } while (Date.now() < deadline);

    assert.equal(state.appServerStarts, before.appServerStarts);
    assert.equal(state.threadResumes, resumes);
    assert.equal(state.threadUnsubscribes, expectedUnsubscribes);
    assert.equal(state.lastThreadResumeParams.sandbox, flags.length ? "read-only" : null);
    const expectedSandbox = behavior === "missing-sandbox" ? null : fails || !flags.length ? "workspaceWrite" : "readOnly";
    assert.equal(state.lastResumedSandbox, expectedSandbox);
    assert.equal(state.lastUnsubscribedThreadId, before.lastTurnStart.threadId);
    assert.equal(state.lastTurnStart.prompt, fails ? "initial task" : "follow-up task");
  });
}

test("task and exact resume show the selection used by each turn", (t) => {
  const { command, fakeState, repo } = setUp(t, "reported-selection");
  const first = command("task", "--model", "gpt-5.4", "--effort", "medium", "first chat");
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^Model: gpt-5\.4 \(effort medium\)$/m);
  const turn = fakeState().lastTurnStart;
  assert.equal(turn.effort, "medium");
  const [job] = listJobs(repo);
  assert.equal(job.resolvedModel, "gpt-5.4");
  assert.equal(job.resolvedEffort, "medium");
  for (const subcommand of ["status", "result"]) {
    const result = command(subcommand, job.id);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^ *Model: gpt-5\.4 \(effort medium\)$/m);
  }

  const resume = command("task", "--resume-id", turn.threadId, "follow up");
  assert.equal(resume.status, 0, resume.stderr);
  assert.match(resume.stdout, /^Model: gpt-6\.2-sol \(effort high\)$/m);
});

test("a turn's server-reported selection takes precedence over the requested selection", (t) => {
  const { command, repo } = setUp(t, "reported-turn-selection");
  const result = command("task", "--model", "gpt-5.4", "--effort", "medium", "first chat");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Model: gpt-6\.2-sol \(effort high\)$/m);
  assert.equal(listJobs(repo)[0].resolvedModel, "gpt-6.2-sol");
});

test("native and adversarial reviews show the server's model and effort", (t) => {
  const { repo, command } = setUp(t, "reported-selection");
  makeReviewableChange(repo);

  for (const subcommand of ["review", "adversarial-review"]) {
    const review = command(subcommand);
    assert.equal(review.status, 0, review.stderr);
    const [job] = listJobs(repo);
    for (const result of [review, command("status", job.id), command("result", job.id)]) {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.match(/^ *Model: gpt-6\.2-sol \(effort high\)$/gm)?.length, 1);
    }
  }
});

for (const behavior of ["verdict-fails", "verdict-fenced", "verdict-fails-fenced"]) {
  test(`adversarial review handles ${behavior}`, (t) => {
    const { repo, command, fakeState } = setUp(t, behavior);
    makeReviewableChange(repo);
    const result = command("adversarial-review");
    assert.equal(fakeState().turnStarts.length, 2);
    if (behavior === "verdict-fenced") {
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Verdict: approve/);
    } else {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stdout, /review failed/i);
      assert.match(result.stdout, /Verdict dependency failed/);
      assert.doesNotMatch(result.stdout, /approve/i);
    }
  });
}

test("task omits the model line when both fields are unavailable", (t) => {
  const { command, repo } = setUp(t, "missing-selection");
  const task = command("task", "first chat");
  assert.equal(task.status, 0, task.stderr);
  const [job] = listJobs(repo);
  for (const result of [task, command("status", job.id), command("result", job.id)]) {
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /^ *(?:Model|Effort):/m);
  }
});

const directAppServerEnv = { CODEX_COMPANION_APP_SERVER_ENDPOINT: "unix:/nonexistent/direct" };

test("an async message does not finish the main turn after subagent work drains", (t) => {
  const { command } = setUp(t, "async-after-subagent", { timeout: 5000, env: directAppServerEnv });
  const result = command("task", "test async delivery");
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.match(result.stdout, /Handled the requested task/);
  assert.doesNotMatch(result.stdout, /Async notice/);
});

test("a plain turn waits for turn/completed after its final answer", (t) => {
  const { command, fakeState } = setUp(t, "delayed-turn-completion", { timeout: 5000, env: directAppServerEnv });
  const result = command("task", "test delayed completion");
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.equal(fakeState().turnCompletedSent, true);
});

for (const behavior of ["missing-turn-id", "missing-turn-id-buffered"]) {
  test("task adopts the turn ID from turn/started with " + behavior, (t) => {
    const { command, fakeState, repo } = setUp(t, behavior, { timeout: 5000, env: directAppServerEnv });
    const result = command("task", "test missing turn ID");
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.match(result.stdout, /Handled the requested task/);
    assert.equal(listJobs(repo)[0].turnId, fakeState().lastTurnStart.turnId);
  });
}

test("an unanswered thread/start fails at the configured request deadline", (t) => {
  const { command } = setUp(t, "stalled-thread-start", {
    timeout: 5000,
    env: { ...directAppServerEnv, CODEX_COMPANION_REQUEST_TIMEOUT_MS: "400" }
  });
  const result = command("task", "test unanswered request");
  assert.equal(result.status, 1, result.error?.message ?? result.stderr);
  assert.ok(result.stderr.includes("thread/start request timed out after 400 ms"), result.stderr);
});

for (const behavior of ["terminal-turn-error", "failed-turn-with-output"]) {
  test("task keeps the error and partial output from " + behavior, (t) => {
    const { command, repo, fakeState } = setUp(t, behavior, { timeout: 5000 });
    const result = command("task", "test turn failure");
    assert.equal(result.status, 1, result.error?.message ?? result.stderr);
    assert.match(result.stdout, /Codex task failed: Task dependency failed/);
    assert.match(result.stdout, /Partial task output/);
    const [job] = listJobs(repo);
    assert.equal(job.status, "failed");
    const stored = command("result", job.id);
    assert.match(stored.stdout, /Task dependency failed/);
    assert.match(stored.stdout, /Partial task output/);

    const followUp = command("task", "follow up");
    assert.equal(followUp.status, 0, followUp.error?.message ?? followUp.stderr);
    assert.equal(fakeState().appServerStarts, 1);
  });
}

test("a retryable turn error can be followed by a successful result", (t) => {
  const { command } = setUp(t, "retryable-turn-error", { timeout: 5000 });
  const result = command("task", "test retryable error");
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.match(result.stdout, /Handled the requested task/);
  assert.doesNotMatch(result.stdout, /Task dependency failed/);
});

test("a turn can run longer than the request deadline", (t) => {
  const { command } = setUp(t, "broker-idle-slow-task", {
    timeout: 5000,
    env: { ...directAppServerEnv, CODEX_COMPANION_REQUEST_TIMEOUT_MS: "400" }
  });
  const result = command("task", "test a long turn");
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.match(result.stdout, /Handled the requested task/);
});

test("review-plan sends the fixed read-only prompt for a single plan", (t) => {
  const { repo, command, fakeState } = setUp(t);
  const folder = path.join(repo, "target");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "release plan.md"), "# Release plan\n");

  const result = command("review-plan", "--wait", "--cwd", folder, "--model", "gpt-6.2-sol",
    "--effort", "high", "--", "release plan.md");
  assert.equal(result.status, 0, result.stderr);
  const state = fakeState();
  assert.equal(state.lastThreadStartParams.cwd, folder);
  assert.equal(state.lastThreadStartParams.sandbox, "read-only");
  assert.equal(state.lastThreadStartParams.approvalPolicy, "never");
  assert.equal(state.lastTurnStart.model, "gpt-6.2-sol");
  assert.equal(state.lastTurnStart.effort, "high");
  const template = fs.readFileSync(new URL("../plugins/codex/prompts/review-plan.md", import.meta.url), "utf8");
  assert.equal(state.lastTurnStart.prompt, template.replace("{{PLAN_PATH}}", JSON.stringify(path.join(folder, "release plan.md"))).trim());
  assert.match(result.stdout, /codex:\/\/threads\/thr_1/);
  assert.equal(command("review-plan", "--cwd", folder, "release plan.md", "focus on auth").status, 1);
  assert.equal(fakeState().nextTurnId, 2);
});

test("review-plan uses the newest Markdown plan and can run in the background", (t) => {
  const { repo, command, fakeState } = setUp(t);
  const plans = path.join(repo, "docs", "superpowers", "plans");
  fs.mkdirSync(plans, { recursive: true });
  for (const [file, timestamp] of [["a-new.md", 200], ["z-old.md", 100], ["ignore.txt", 300]]) {
    const fullPath = path.join(plans, file);
    fs.writeFileSync(fullPath, "# Plan\n");
    fs.utimesSync(fullPath, timestamp, timestamp);
  }

  const launched = command("review-plan", "--background", "--no-browser", "--json");
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  const status = command("status", jobId, "--wait", "--json", "--poll-interval-ms", "100", "--timeout-ms", "10000");
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).job.status, "completed");
  assert.ok(fakeState().lastTurnStart.prompt.includes(path.join(plans, "a-new.md")));
  assert.match(command("result", jobId).stdout, /codex:\/\/threads\/thr_1/);
});

test("review-plan errors before starting Codex when there is no default plan", (t) => {
  const { command, fakeState } = setUp(t);
  const result = command("review-plan");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No Markdown plans found in .*docs[/\\]superpowers[/\\]plans/);
  assert.equal(fakeState(), null);
});

function setUpContext(t) {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const projects = path.join(home, ".claude", "projects");
  fs.mkdirSync(projects, { recursive: true });
  const source = path.join(projects, "session.jsonl");
  const entry = (content, isCompactSummary = false) => ({
    type: "user", isCompactSummary, message: { content }
  });
  fs.writeFileSync(source, [
    entry("Earlier discussion"), entry("Compact summary", true), entry("Recent discussion")
  ].map(JSON.stringify).join("\n"));
  return setUp(t, undefined, {
    env: { HOME: home, USERPROFILE: home, CODEX_COMPANION_TRANSCRIPT_PATH: source }
  });
}

test("task adds the framed brief and preserves the text after the boolean flag", (t) => {
  const { command, fakeState } = setUpContext(t);
  const result = command("task", "--session-context fix the login --help");
  assert.equal(result.status, 0, result.stderr);
  const { prompt } = fakeState().lastTurnStart;
  assert.match(prompt, /background from another agent/i);
  assert.match(prompt, /the repository wins/i);
  assert.match(prompt, /Compact summary[\s\S]+Recent discussion/);
  assert.match(prompt, /## Task\n\nfix the login --help$/);
});

test("task narrows auto when resuming, while explicit summary mode still applies", (t) => {
  const { command, fakeState } = setUpContext(t);
  assert.equal(command("task", "start task").status, 0);
  const { threadId } = fakeState().lastTurnStart;
  for (const flags of [["--resume-last"], ["--resume-id", threadId]]) {
    const result = command("task", ...flags, "--session-context", "follow up");
    assert.equal(result.status, 0, result.stderr);
    assert.match(fakeState().lastTurnStart.prompt, /Earlier discussion[\s\S]+Recent discussion/);
    assert.doesNotMatch(fakeState().lastTurnStart.prompt, /Compact summary/);
  }
  const result = command("task", "--resume-id", threadId, "--session-context-mode", "summary", "follow up");
  assert.equal(result.status, 0, result.stderr);
  assert.match(fakeState().lastTurnStart.prompt, /Compact summary/);
  assert.doesNotMatch(fakeState().lastTurnStart.prompt, /Recent discussion/);
});

test("background worktree task includes context and a prompt file", (t) => {
  const { command, fakeState, repo } = setUpContext(t);
  makeReviewableChange(repo);
  fs.writeFileSync(path.join(repo, "prompt.txt"), "Task from file\n  preserve indentation\n");
  const launch = command("task", "--background", "--json", "--worktree", "--session-context",
    "--prompt-file", "prompt.txt");
  assert.equal(launch.status, 0, launch.stderr);
  const { jobId } = JSON.parse(launch.stdout);
  const status = command("status", jobId, "--wait", "--json", "--poll-interval-ms", "50", "--timeout-ms", "10000");
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).job.status, "completed");
  const { prompt } = fakeState().lastTurnStart;
  assert.match(prompt, /isolated Git worktree[\s\S]+Compact summary[\s\S]+Branch: main/);
  assert.match(prompt, /## Task\n\nTask from file\n  preserve indentation$/);
});

test("session context requires a transcript unless explicitly disabled", (t) => {
  const { command, fakeState } = setUp(t);
  const missing = command("task", "--session-context", "fix the login");
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /CODEX_COMPANION_TRANSCRIPT_PATH/);
  assert.equal(fakeState(), null);
  const disabled = command("task", "--session-context", "--session-context-mode", "none", "fix the login");
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.equal(fakeState().lastTurnStart.prompt, "fix the login");
});
