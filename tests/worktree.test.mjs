import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex, shutdownTestBroker } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const SCRIPT = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
const SESSION_HOOK = fileURLToPath(new URL("../plugins/codex/scripts/session-lifecycle-hook.mjs", import.meta.url));

function git(cwd, ...args) {
  const result = run("git", args, { cwd, shell: false });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function setUp(t, { initialCommit = true, behavior = "worktree-commit", isRepo = true } = {}) {
  const repo = fs.realpathSync(makeTempDir());
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const env = buildEnv(binDir);
  const cleanupFolders = [repo];
  const statePath = path.join(binDir, "fake-codex-state.json");
  if (isRepo) initGitRepo(repo);
  if (isRepo && initialCommit) {
    fs.writeFileSync(path.join(repo, "tracked.txt"), "before\n");
    git(repo, "add", "tracked.txt");
    git(repo, "commit", "-m", "Initial commit");
  }
  t.after(async () => {
    for (const folder of cleanupFolders) await shutdownTestBroker(folder);
    for (const folder of [...cleanupFolders, binDir]) fs.rmSync(folder, { recursive: true, force: true });
  });
  return {
    repo, env, cleanupFolders,
    command: (...args) => run(process.execPath, [SCRIPT, ...args], { cwd: repo, env }),
    fakeState: () => fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : null
  };
}

function createJob(command, ...flags) {
  const result = command("task", "--worktree", "--json", ...flags, "Update tracked.txt");
  assert.equal(result.status, 0, result.stderr);
  const { worktree } = JSON.parse(result.stdout);
  assert.ok(worktree, "A worktree task must return its Git metadata.");
  const jobId = path.basename(worktree.path).slice("codex-".length);
  return { jobId, worktree };
}

test("worktree tasks commit from the starting HEAD and report their Git changes", (t) => {
  const { repo, command, fakeState } = setUp(t);
  const base = git(repo, "rev-parse", "HEAD");
  const { jobId, worktree } = createJob(command);
  assert.deepEqual(worktree, {
    branch: "codex/" + jobId,
    path: path.join(repo, ".worktrees", "codex-" + jobId),
    base,
    source: { path: repo, branch: "main" }
  });
  assert.equal(git(worktree.path, "branch", "--show-current"), worktree.branch);
  assert.equal(git(worktree.path, "rev-parse", "HEAD^"), base);
  assert.equal(git(repo, "rev-parse", "HEAD"), base);
  assert.match(git(repo, "check-ignore", "-v", worktree.path), /info[/\\]exclude:.*\.worktrees\//);
  assert.equal(git(repo, "status", "--porcelain"), "");

  const state = fakeState();
  assert.equal(state.lastThreadStartParams.cwd, worktree.path);
  assert.equal(state.lastThreadStartParams.sandbox, null);
  assert.equal(state.lastThreadStartParams.approvalPolicy, null);
  assert.ok(state.lastTurnStart.prompt.includes(worktree.branch));
  assert.match(state.lastTurnStart.prompt, /isolated.*worktree.*commit/is);
  const status = command("status", jobId, "--json");
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout).job.worktree, worktree);
  const result = command("result", jobId);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(worktree.path));
  assert.ok(result.stdout.includes(worktree.branch));
  assert.match(result.stdout, /Merge into: main/);
  assert.ok(result.stdout.includes(git(repo, "log", "--oneline", base + ".." + worktree.branch)));
  assert.match(result.stdout, /1 file changed/);
  assert.match(result.stdout, /codex:\/\/threads\//);
  const list = command("worktree", "list");
  assert.equal(list.status, 0, list.stderr);
  assert.ok(list.stdout.includes(worktree.branch));
  assert.match(list.stdout, /merge into main/i);
  assert.match(list.stdout, /1 commit ahead.*clean/);
});

test("worktree merge fast-forwards the main checkout and removes the worktree and branch", (t) => {
  const { repo, command } = setUp(t);
  const { jobId, worktree } = createJob(command);
  const tip = git(worktree.path, "rev-parse", "HEAD");

  const merged = command("worktree", "merge", jobId);
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(git(repo, "rev-parse", "HEAD"), tip);
  assert.equal(git(repo, "status", "--porcelain"), "");
  assert.equal(git(repo, "branch", "--list", worktree.branch), "");
  assert.equal(fs.existsSync(worktree.path), false);
  assert.ok(!command("worktree", "list").stdout.includes(worktree.branch));
});

function addLinkedCheckout({ repo, cleanupFolders }) {
  const linked = fs.realpathSync(makeTempDir());
  cleanupFolders.push(linked);
  git(repo, "worktree", "add", "-b", "linked", linked);
  return linked;
}

test("worktree merge targets the linked checkout that started the job", (t) => {
  const setup = setUp(t);
  const { repo, command } = setup;
  const linked = addLinkedCheckout(setup);
  const mainHead = git(repo, "rev-parse", "HEAD");
  git(linked, "commit", "--allow-empty", "-m", "Advance the linked branch");
  const initialHead = git(linked, "rev-parse", "HEAD");
  const subdir = path.join(linked, "subdir");
  fs.mkdirSync(subdir);
  const { jobId, worktree } = createJob(command, "--cwd", subdir);
  const tip = git(worktree.path, "rev-parse", "HEAD");
  assert.equal(path.dirname(worktree.path), path.join(linked, ".worktrees"));
  assert.equal(worktree.base, initialHead);
  assert.equal(git(linked, "status", "--porcelain"), "");
  assert.match(git(linked, "check-ignore", "-v", worktree.path), /info[/\\]exclude:.*\.worktrees\//);
  assert.match(fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8"), /^\.worktrees\/$/m);

  assert.ok(command("worktree", "list").stdout.includes(worktree.branch));
  const merged = command("worktree", "merge", jobId);
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(git(linked, "rev-parse", "HEAD"), tip);
  assert.equal(git(repo, "rev-parse", "HEAD"), mainHead);
  assert.deepEqual(worktree.source, { path: linked, branch: "linked" });
  assert.match(merged.stdout, /into linked/);
  assert.equal(fs.existsSync(worktree.path), false);
});

test("worktree merge refuses when the source checkout has switched branches", (t) => {
  const setup = setUp(t);
  const { repo, command } = setup;
  const linked = addLinkedCheckout(setup);
  const original = git(repo, "rev-parse", "HEAD");
  const { jobId, worktree } = createJob(command, "--cwd", linked);
  git(linked, "switch", "-c", "replacement");

  const merged = command("worktree", "merge", jobId);
  assert.equal(merged.status, 1);
  assert.match(merged.stderr, /expected branch linked.*found replacement/i);
  assert.equal(git(repo, "rev-parse", "HEAD"), original);
  assert.equal(git(linked, "rev-parse", "HEAD"), original);
  assert.equal(fs.existsSync(worktree.path), true);
});

test("worktree merge refuses when the source checkout has been removed", (t) => {
  const setup = setUp(t);
  const { repo, command } = setup;
  const linked = addLinkedCheckout(setup);
  const original = git(repo, "rev-parse", "HEAD");
  const { jobId, worktree } = createJob(command, "--cwd", linked);
  const tip = git(worktree.path, "rev-parse", "HEAD");
  git(repo, "worktree", "remove", "--force", linked);
  git(repo, "worktree", "prune", "--expire", "now");

  const merged = command("worktree", "merge", jobId);
  assert.equal(merged.status, 1);
  assert.match(merged.stderr, /source checkout.*no longer exists/i);
  assert.ok(merged.stderr.includes(linked));
  assert.equal(git(repo, "rev-parse", "HEAD"), original);
  assert.equal(git(repo, "rev-parse", worktree.branch), tip);
});

test("worktree merge refuses when the source path exists but is no longer registered", (t) => {
  const setup = setUp(t);
  const { repo, command, cleanupFolders } = setup;
  const linked = addLinkedCheckout(setup);
  const { jobId } = createJob(command, "--cwd", linked);
  const moved = path.join(makeTempDir(), "moved");
  cleanupFolders.push(path.dirname(moved), moved);
  git(repo, "worktree", "move", linked, moved);
  fs.mkdirSync(linked);

  const merged = command("worktree", "merge", jobId);
  assert.equal(merged.status, 1);
  assert.match(merged.stderr, /source checkout.*no longer listed/i);
  assert.ok(merged.stderr.includes(linked));
});

test("worktree merge uses the calling checkout for jobs saved without a source", (t) => {
  const setup = setUp(t);
  const { repo, command, env } = setup;
  const linked = addLinkedCheckout(setup);
  const original = git(repo, "rev-parse", "HEAD");
  const { jobId, worktree } = createJob(command);
  const tip = git(worktree.path, "rev-parse", "HEAD");
  const stateModule = new URL("../plugins/codex/scripts/lib/state.mjs", import.meta.url);
  const saveLegacyJob = run(process.execPath, ["--input-type=module", "-e", `
    import { loadState, upsertJob } from ${JSON.stringify(stateModule.href)};
    const cwd = process.cwd();
    const job = loadState(cwd).jobs.find(({ id }) => id === process.argv[1]);
    delete job.worktree.source;
    upsertJob(cwd, job);
  `, jobId], { cwd: repo, env });
  assert.equal(saveLegacyJob.status, 0, saveLegacyJob.stderr);

  const merged = command("worktree", "merge", jobId, "--cwd", linked);
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(git(linked, "rev-parse", "HEAD"), tip);
  assert.equal(git(repo, "rev-parse", "HEAD"), original);
});

test("worktree merge falls back to a merge commit when the branches diverged", (t) => {
  const { repo, command } = setUp(t);
  const { jobId, worktree } = createJob(command);
  const tip = git(worktree.path, "rev-parse", "HEAD");
  git(repo, "commit", "--allow-empty", "-m", "Advance the main branch");
  const mainTip = git(repo, "rev-parse", "HEAD");

  const merged = command("worktree", "merge", jobId);
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(git(repo, "rev-parse", "HEAD^1", "HEAD^2"), mainTip + "\n" + tip);
  assert.equal(git(repo, "branch", "--list", worktree.branch), "");
  assert.equal(fs.existsSync(worktree.path), false);
});

test("worktree merge aborts conflicts and keeps both branch tips and worktrees intact", (t) => {
  const { repo, command } = setUp(t);
  const { jobId, worktree } = createJob(command);
  const worktreeTip = git(worktree.path, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "conflicting change\n");
  git(repo, "add", "tracked.txt");
  git(repo, "commit", "-m", "Conflict with Codex");
  const mainTip = git(repo, "rev-parse", "HEAD");

  const merged = command("worktree", "merge", jobId);
  assert.equal(merged.status, 1);
  assert.match(merged.stderr, /conflict.*aborted/i);
  assert.equal(git(repo, "rev-parse", "HEAD"), mainTip);
  assert.equal(git(repo, "status", "--porcelain"), "");
  assert.equal(git(worktree.path, "rev-parse", "HEAD"), worktreeTip);
  assert.equal(git(repo, "rev-parse", worktree.branch), worktreeTip);
  assert.equal(git(worktree.path, "status", "--porcelain"), "");
});

test("worktree merge refuses a dirty source checkout", (t) => {
  const { repo, command } = setUp(t);
  const { jobId, worktree } = createJob(command);
  const original = git(repo, "rev-parse", "HEAD");
  const otherFile = path.join(repo, "untracked.txt");
  fs.writeFileSync(otherFile, "keep this\n");

  const merged = command("worktree", "merge", jobId);
  assert.equal(merged.status, 1);
  assert.match(merged.stderr, /source checkout.*uncommitted/i);
  assert.equal(git(repo, "rev-parse", "HEAD"), original);
  assert.equal(fs.readFileSync(otherFile, "utf8"), "keep this\n");
  assert.equal(fs.existsSync(worktree.path), true);
});

test("worktree discard keeps dirty jobs unless explicitly forced", (t) => {
  const { repo, command } = setUp(t, { behavior: "worktree-dirty" });
  const { jobId, worktree } = createJob(command);
  assert.match(command("result", jobId).stdout, /Warning:.*uncommitted/);
  assert.match(command("worktree", "list").stdout, /1 commit ahead.*dirty/);
  const discarded = command("worktree", "discard", jobId);
  assert.equal(discarded.status, 1);
  assert.match(discarded.stderr, /uncommitted/);
  assert.ok(fs.existsSync(path.join(worktree.path, "uncommitted.txt")));
  assert.ok(git(repo, "rev-parse", worktree.branch));

  const forced = command("worktree", "discard", jobId, "--force");
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(fs.existsSync(worktree.path), false);
  assert.equal(git(repo, "branch", "--list", worktree.branch), "");
});

test("background worktree jobs remain available after the launching session ends", (t) => {
  const { repo, env } = setUp(t);
  env.CODEX_COMPANION_SESSION_ID = "worktree-test-session";
  const cli = (...args) => run(process.execPath, [SCRIPT, ...args], { cwd: repo, env });
  const start = cli("task", "--background", "--worktree", "--json", "Update tracked.txt");
  assert.equal(start.status, 0, start.stderr);
  const { jobId } = JSON.parse(start.stdout);
  const status = cli("status", jobId, "--wait", "--json", "--poll-interval-ms", "100", "--timeout-ms", "10000");
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).job.status, "completed");
  const end = run(process.execPath, [SESSION_HOOK, "SessionEnd"], {
    cwd: repo, env, input: JSON.stringify({ cwd: repo, session_id: env.CODEX_COMPANION_SESSION_ID })
  });
  assert.equal(end.status, 0, end.stderr);
  delete env.CODEX_COMPANION_SESSION_ID;
  assert.match(cli("result", jobId).stdout, /Commit from fake Codex/);
  const discarded = cli("worktree", "discard", jobId);
  assert.equal(discarded.status, 0, discarded.stderr);
});

test("worktree tasks reject incompatible flags before starting Codex", (t) => {
  const { repo, command, fakeState } = setUp(t);
  for (const [flag, ...value] of [["--read-only"], ["--in-app"], ["--resume-id", "thr_1"], ["--resume-last"], ["--resume"]]) {
    const result = command("task", "--worktree", flag, ...value, "Update tracked.txt");
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes("--worktree") && result.stderr.includes(flag));
    assert.equal(fakeState(), null);
    assert.equal(fs.existsSync(path.join(repo, ".worktrees")), false);
  }
});

test("worktree tasks reject an unborn HEAD", (t) => {
  const { command, fakeState } = setUp(t, { initialCommit: false });
  const result = command("task", "--worktree", "Update tracked.txt");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /HEAD.*commit/i);
  assert.equal(fakeState(), null);
});

test("worktree tasks require a Git repository", (t) => {
  const { command, fakeState } = setUp(t, { isRepo: false });
  const result = command("task", "--worktree", "Update tracked.txt");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /inside a Git repository/);
  assert.equal(fakeState(), null);
});
