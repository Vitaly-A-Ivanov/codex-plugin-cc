import fs from "node:fs";
import path from "node:path";

import { ensureGitRepository, git, gitChecked } from "./git.mjs";
import { formatCommandFailure } from "./process.mjs";
import { listJobs } from "./state.mjs";

const WORKTREE_DIR = ".worktrees";
const BRANCH_PREFIX = "refs/heads/";

function excludeWorktrees(repo) {
  const commonDir = gitChecked(repo, ["rev-parse", "--git-common-dir"]).stdout.trim();
  const exclude = path.resolve(repo, commonDir, "info", "exclude");
  fs.mkdirSync(path.dirname(exclude), { recursive: true });

  let content = "";
  try {
    content = fs.readFileSync(exclude, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const pattern = `${WORKTREE_DIR}/`;
  if (!content.split(/\r?\n/).includes(pattern)) {
    const newline = content && !content.endsWith("\n") ? "\n" : "";
    fs.appendFileSync(exclude, `${newline}${pattern}\n`, "utf8");
  }
}

export function createJobWorktree(cwd, jobId) {
  const repo = ensureGitRepository(cwd);
  const revision = git(repo, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (revision.error || revision.status !== 0) {
    throw new Error("--worktree requires HEAD to point to a commit. Make an initial commit and try again.");
  }
  const base = revision.stdout.trim();
  const branch = `codex/${jobId}`;
  const folder = path.join(repo, WORKTREE_DIR);
  const worktreePath = path.join(folder, `codex-${jobId}`);
  excludeWorktrees(repo);
  fs.mkdirSync(folder, { recursive: true });
  if (!fs.lstatSync(folder).isDirectory()) {
    throw new Error(`Expected a directory at ${folder}.`);
  }
  gitChecked(repo, ["check-ignore", "--quiet", "--", worktreePath]);
  gitChecked(repo, ["worktree", "add", "-b", branch, worktreePath, base]);
  return { path: worktreePath, branch, base };
}

function branchRef(worktree) {
  return `${BRANCH_PREFIX}${worktree.branch}`;
}

function isDirty(cwd) {
  return Boolean(gitChecked(cwd, ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"]).stdout.trim());
}

export function summarizeJobWorktree(worktree) {
  const range = `${worktree.base}..${branchRef(worktree)}`;
  const log = gitChecked(worktree.path, ["log", "--oneline", range]).stdout.trim();
  return {
    commits: log ? log.split("\n") : [],
    diffStat: gitChecked(worktree.path, ["diff", "--shortstat", range]).stdout.trim(),
    dirty: isDirty(worktree.path)
  };
}

function getCheckouts(cwd) {
  return gitChecked(cwd, ["worktree", "list", "--porcelain", "-z"]).stdout
    .split("\0\0")
    .filter(Boolean)
    .map((record) => {
      const [folder, ...fields] = record.split("\0");
      return {
        path: path.normalize(folder.slice("worktree ".length)),
        ref: fields.find((field) => field.startsWith("branch "))?.slice("branch ".length),
        bare: fields.includes("bare")
      };
    });
}

function getJobsInRepo(cwd, checkouts) {
  const folders = new Set([cwd, ...checkouts.map((checkout) => checkout.path)]);
  return [...folders].flatMap(listJobs).filter((job) =>
    job.worktree?.branch === `codex/${job.id}` &&
    git(cwd, ["show-ref", "--quiet", "--verify", branchRef(job.worktree)]).status === 0
  );
}

function listWorktreeJobs(cwd, jobs) {
  const entries = jobs.map((job) => {
    const { worktree } = job;
    const count = gitChecked(cwd, ["rev-list", "--count", `${worktree.base}..${branchRef(worktree)}`]).stdout.trim();
    return {
      jobId: job.id,
      worktree,
      commitsAhead: Number(count),
      dirty: fs.existsSync(worktree.path) ? isDirty(worktree.path) : null
    };
  });
  const lines = entries.map(({ jobId, worktree, commitsAhead, dirty }) => {
    const state = dirty === null ? "worktree missing" : dirty ? "dirty" : "clean";
    return `${jobId}  ${worktree.branch}  ${commitsAhead} commit${commitsAhead === 1 ? "" : "s"} ahead  ${state}  ${worktree.path}`;
  });
  return {
    payload: { jobs: entries },
    rendered: lines.length ? `${lines.join("\n")}\n` : "No Codex worktree jobs found in this repository.\n"
  };
}

function readMergeHead(cwd) {
  return git(cwd, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).stdout.trim();
}

function mergeWorktreeBranch(main, worktree) {
  if (main.bare) {
    throw new Error("This repository has no main checkout to merge into.");
  }
  const cwd = main.path;
  const currentBranch = git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (currentBranch.error || currentBranch.status !== 0) {
    throw new Error("Check out a branch in the main checkout before merging.");
  }
  if (isDirty(cwd)) {
    throw new Error("The main checkout has uncommitted changes. Commit or stash them before merging.");
  }
  if (readMergeHead(cwd)) {
    throw new Error("The main checkout already has a merge in progress.");
  }

  const ref = branchRef(worktree);
  const fastForward = git(cwd, ["merge", "--ff-only", ref]);
  if (fastForward.error || fastForward.status !== 0) {
    const ancestor = git(cwd, ["merge-base", "--is-ancestor", "HEAD", ref]);
    if (fastForward.error || ancestor.error || ancestor.status !== 1) {
      throw new Error(formatCommandFailure(fastForward));
    }

    const tip = gitChecked(cwd, ["rev-parse", "--verify", ref]).stdout.trim();
    const merged = git(cwd, ["merge", "--no-edit", ref]);
    if (merged.error || merged.status !== 0) {
      if (readMergeHead(cwd) === tip) {
        const conflicts = gitChecked(cwd, ["diff", "--name-only", "--diff-filter=U"]).stdout.trim();
        gitChecked(cwd, ["merge", "--abort"]);
        const detail = conflicts ? `Merge conflict with ${worktree.branch}.` : `Merge failed for ${worktree.branch}.`;
        throw new Error(`${detail} The merge was aborted.\n${formatCommandFailure(merged)}`);
      }
      throw new Error(formatCommandFailure(merged));
    }
  }
  return currentBranch.stdout.trim();
}

export function runWorktreeCommand(cwd, action, jobId, { force = false } = {}) {
  if (action === "list" ? jobId || force : !["merge", "discard"].includes(action) || !jobId) {
    throw new Error("Use worktree list, worktree merge <jobId>, or worktree discard <jobId> [--force].");
  }
  if (force && action !== "discard") {
    throw new Error("--force is only supported with worktree discard.");
  }

  const repo = ensureGitRepository(cwd);
  const checkouts = getCheckouts(repo);
  const jobs = getJobsInRepo(repo, checkouts);
  if (action === "list") return listWorktreeJobs(repo, jobs);

  const job = jobs.find(({ id }) => id === jobId);
  if (!job) throw new Error(`No Codex worktree job ${jobId} found in this repository.`);
  if (["queued", "running"].includes(job.status)) {
    throw new Error(`Job ${jobId} is still active. Wait for it to finish or cancel it before cleanup.`);
  }
  const { worktree } = job;
  const ref = branchRef(worktree);
  const checkout = checkouts.find((entry) => entry.path === path.normalize(worktree.path));
  if (checkout?.ref !== ref && (checkout || fs.existsSync(worktree.path) || checkouts.some((entry) => entry.ref === ref))) {
    throw new Error(`The checkout for ${worktree.branch} no longer matches the saved worktree at ${worktree.path}.`);
  }
  if (checkout && fs.existsSync(worktree.path) && isDirty(worktree.path)) {
    if (action === "merge") {
      throw new Error("The Codex worktree has uncommitted changes. Commit them before merging.");
    }
    if (!force) {
      throw new Error("The Codex worktree has uncommitted changes. Use --force to discard them.");
    }
  }

  const [main] = checkouts;
  const mergedInto = action === "merge" ? mergeWorktreeBranch(main, worktree) : null;
  try {
    if (mergedInto) gitChecked(main.path, ["merge-base", "--is-ancestor", ref, "HEAD"]);
    if (checkout) {
      gitChecked(main.path, ["worktree", "remove", ...(force ? ["--force"] : []), "--", worktree.path]);
    }
    gitChecked(main.path, ["branch", action === "merge" ? "-d" : "-D", "--", worktree.branch]);
  } catch (error) {
    if (!mergedInto) throw error;
    throw new Error(`Merged ${worktree.branch} into ${mergedInto}. Cleanup failed: ${error.message}`);
  }

  return {
    payload: { jobId, worktree, ...(mergedInto ? { mergedInto } : {}) },
    rendered: mergedInto
      ? `Merged ${worktree.branch} into ${mergedInto} and removed its worktree and branch.\n`
      : `Discarded the worktree and branch for ${jobId}.\n`
  };
}
