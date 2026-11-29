#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { runAppHandoff } from "./lib/app-handoff.mjs";
import { parseArgs, splitRawArgumentString } from "./lib/args.mjs";
import { collectBrokerReport } from "./lib/broker-scan.mjs";
import { getBrowserStatus, updateBrowserSettings } from "./lib/browser-mcp.mjs";
import {
    buildPersistentTaskThreadName,
    DEFAULT_CONTINUE_PROMPT,
    findLatestTaskThread,
    getCodexAuthStatus,
    getCodexAvailability,
    getSessionRuntimeStatus,
    importExternalAgentSession,
    interruptAppServerTurn,
    parseStructuredOutput,
    readOutputSchema,
    runAppServerReview,
    runAppServerTurn
  } from "./lib/codex.mjs";
import { buildClaudeContextBrief, resolveSessionContextMode } from "./lib/claude-context-brief.mjs";
import { resolveClaudeSessionPath } from "./lib/claude-session-transfer.mjs";
import { listSupportedEfforts } from "./lib/efforts.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";
import { collectReviewContext, resolveReviewTarget } from "./lib/git.mjs";
import { resolvePlanReviewPath } from "./lib/plan-review.mjs";
import { binaryAvailable, getProcessLiveness, terminateProcessTree } from "./lib/process.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import { assertSubscriptionSignIn, readSignInMode } from "./lib/signin.mjs";
import {
  generateJobId,
  getConfig,
  listJobs,
  setConfig,
  updateState,
  upsertJob,
  writeJobFile
} from "./lib/state.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  readStoredJob,
  resolveCancelableJob,
  resolveResultJob,
  sortJobsNewestFirst
} from "./lib/job-control.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  nowIso,
  runTrackedJob,
  SESSION_ID_ENV
} from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import { createJobWorktree, runWorktreeCommand, summarizeJobWorktree } from "./lib/worktree.mjs";
import {
  renderNativeReviewResult,
  renderReviewResult,
  renderStoredJobResult,
  renderCancelReport,
  renderJobStatusReport,
  renderSetupReport,
  renderStatusReport,
  renderTaskResult,
  renderWithModelSelection,
  renderWorktreeResult
} from "./lib/render.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const MODEL_ALIASES = new Map([["spark", "gpt-5.3-codex-spark"]]);
const STOP_REVIEW_TASK_MARKER = "Run a stop-gate review of the previous Claude turn.";

function printUsage() {
  console.log(
    [
      "Usage:",
      "  node scripts/codex-companion.mjs setup [--enable-review-gate|--disable-review-gate] [--stop-stale] [--json]",
      "  node scripts/codex-companion.mjs setup [--browser-command <path> --browser-token-file <path> | --disable-browser]",
      "  node scripts/codex-companion.mjs review [--wait|--background] [--no-browser] [--base <ref>] [--scope <auto|working-tree|branch>]",
      "  node scripts/codex-companion.mjs adversarial-review [--wait|--background] [--no-browser] [--base <ref>] [--scope <auto|working-tree|branch>] [--effort <level>] [focus text]",
      "  node scripts/codex-companion.mjs review-plan [--background|--wait] [--model <model>] [--effort <level>] [--no-browser] [--cwd <folder>] [path]",
      "  node scripts/codex-companion.mjs task [--background] [--read-only] [--no-browser] [--worktree] [--in-app|--resume-last|--resume|--resume-id <thread-id>|--fresh] [--model <model|spark>] [--effort <level>] [--prompt-file <path>] [--session-context] [--session-context-mode <auto|summary|recent|full|none>] [--session-turns <count>] [--session-max-chars <count>] [prompt]",
      "  node scripts/codex-companion.mjs worktree <list|merge|discard> [job-id] [--force]",
      "  node scripts/codex-companion.mjs transfer [--source <claude-jsonl>] [--json]",
      "  node scripts/codex-companion.mjs status [job-id] [--all] [--json]",
      "  node scripts/codex-companion.mjs result [job-id] [--json]",
      "  node scripts/codex-companion.mjs cancel [job-id] [--json]",
      "",
      "Tasks follow Codex permissions by default. Use --read-only to prevent file changes in CLI jobs.",
      "Use --in-app to open a new Codex app chat. Press Send in the app to start the background job.",
      "Effort levels depend on the model. Sol levels include low, medium, high, xhigh, max, ultra."
    ].join("\n")
  );
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

function normalizeRequestedModel(model) {
  if (model == null) {
    return null;
  }
  const normalized = String(model).trim();
  if (!normalized) {
    return null;
  }
  return MODEL_ALIASES.get(normalized.toLowerCase()) ?? normalized;
}

function normalizeReasoningEffort(effort, model) {
  if (effort == null) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  const supportedEfforts = listSupportedEfforts({ model });
  if (supportedEfforts && !supportedEfforts.includes(normalized)) {
    throw new Error(`Unsupported reasoning effort "${effort}". Try ${supportedEfforts.join(", ")}.`);
  }
  if (!supportedEfforts && !/^[a-z]+$/.test(normalized)) {
    throw new Error(`Unsupported reasoning effort "${effort}". Use a word made of letters.`);
  }
  return normalized;
}

function normalizeArgv(argv, tokenEnds) {
  if (argv.length === 1) {
    const [raw] = argv;
    if (!raw || !raw.trim()) {
      return [];
    }
    return splitRawArgumentString(raw, tokenEnds);
  }
  return argv;
}

function parseCommandInput(argv, config = {}) {
  const tokenEnds = [];
  const tokens = normalizeArgv(argv, tokenEnds);
  return parseArgs(tokens, {
    ...config,
    rejectUnknownOptions: true,
    readPrompt: tokenEnds.length ? (token, index) => token + argv[0].slice(tokenEnds[index]) : undefined,
    aliasMap: {
      C: "cwd",
      ...(config.aliasMap ?? {})
    }
  });
}

function resolveCommandCwd(options = {}) {
  return options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
}

function resolveCommandWorkspace(options = {}) {
  return resolveWorkspaceRoot(resolveCommandCwd(options));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

async function buildSetupReport(cwd, actionsTaken = []) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const nodeStatus = binaryAvailable("node", ["--version"], { cwd });
  const npmStatus = binaryAvailable("npm", ["--version"], { cwd });
  const codexStatus = getCodexAvailability(cwd);
  const authStatus = await getCodexAuthStatus(cwd);
  const signIn = { mode: readSignInMode() };
  const config = getConfig(workspaceRoot);

  const nextSteps = [];
  if (!codexStatus.available) {
    nextSteps.push("Install Codex with `npm install -g @openai/codex`.");
  }
  if (codexStatus.available && (signIn.mode !== "chatgpt" || (!authStatus.loggedIn && authStatus.requiresOpenaiAuth))) {
    nextSteps.push("Run `!codex login` yourself and choose ChatGPT sign-in.");
    nextSteps.push("If browser login is blocked, retry with `!codex login --device-auth`.");
  }
  if (!config.stopReviewGate) {
    nextSteps.push("Optional: run `/codex:setup --enable-review-gate` to require a fresh review before stop.");
  }

  return {
    ready: nodeStatus.available && codexStatus.available && authStatus.loggedIn && signIn.mode === "chatgpt",
    node: nodeStatus,
    npm: npmStatus,
    codex: codexStatus,
    auth: authStatus,
    signIn,
    browser: getBrowserStatus(),
    sessionRuntime: getSessionRuntimeStatus(process.env, workspaceRoot),
    reviewGateEnabled: Boolean(config.stopReviewGate),
    actionsTaken,
    nextSteps
  };
}

async function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "browser-command", "browser-token-file"],
    booleanOptions: ["json", "enable-review-gate", "disable-review-gate", "stop-stale", "disable-browser"]
  });

  if (options["enable-review-gate"] && options["disable-review-gate"]) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const actionsTaken = [];
  const browserAction = updateBrowserSettings({
    command: options["browser-command"],
    tokenFile: options["browser-token-file"],
    disable: options["disable-browser"]
  }, { cwd });
  if (browserAction) actionsTaken.push(browserAction);

  if (options["enable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (options["disable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }

  const finalReport = await buildSetupReport(cwd, actionsTaken);
  Object.assign(finalReport, collectBrokerReport({ stopStale: options["stop-stale"] }));
  outputResult(options.json ? finalReport : renderSetupReport(finalReport), options.json);
}

function buildAdversarialInvestigationPrompt(context, focusText) {
  const template = loadPromptTemplate(ROOT_DIR, "adversarial-review-investigate");
  return interpolateTemplate(template, {
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content
  });
}

function ensureCodexAvailable(cwd) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }
}

function buildNativeReviewTarget(target) {
  if (target.mode === "working-tree") {
    return { type: "uncommittedChanges" };
  }

  if (target.mode === "branch") {
    return { type: "baseBranch", branch: target.nativeBaseRef };
  }

  return null;
}

function validateNativeReviewRequest(target, focusText) {
  if (focusText.trim()) {
    throw new Error(
      `\`/codex:review\` now maps directly to the built-in reviewer and does not support custom focus text. Retry with \`/codex:adversarial-review ${focusText.trim()}\` for focused review instructions.`
    );
  }

  const nativeTarget = buildNativeReviewTarget(target);
  if (!nativeTarget) {
    throw new Error("This `/codex:review` target is not supported by the built-in reviewer. Retry with `/codex:adversarial-review` for custom targeting.");
  }

  return nativeTarget;
}

function renderStatusPayload(report, asJson) {
  return asJson ? report : renderStatusReport(report);
}

function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

function getCurrentClaudeSessionId() {
  return process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForCurrentClaudeSession(jobs) {
  const sessionId = getCurrentClaudeSessionId();
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function findLatestResumableTaskJob(jobs) {
  return (
    jobs.find(
      (job) =>
        job.jobClass === "task" &&
        !job.worktree &&
        job.threadId &&
        job.status !== "queued" &&
        job.status !== "running"
    ) ?? null
  );
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || DEFAULT_STATUS_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(100, Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  let snapshot = buildSingleJobSnapshot(cwd, reference);

  while (isActiveJobStatus(snapshot.job.status) && Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = buildSingleJobSnapshot(cwd, reference);
  }

  return {
    ...snapshot,
    waitTimedOut: isActiveJobStatus(snapshot.job.status),
    timeoutMs
  };
}

function assertResumeThreadIdle(jobs, threadId, excludeJobId) {
  const activeJob = jobs.find((job) =>
    job.id !== excludeJobId &&
    isActiveJobStatus(job.status) &&
    (job.threadId === threadId || job.resumeThreadId === threadId)
  );
  if (activeJob) {
    throw new Error(`Thread ${threadId} has an active job ${activeJob.id}. Use /codex:status before resuming it.`);
  }
}

async function resolveLatestTrackedTaskThread(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const sessionId = getCurrentClaudeSessionId();
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot)).filter((job) => job.id !== options.excludeJobId);
  const visibleJobs = filterJobsForCurrentClaudeSession(jobs);
  const activeTask = visibleJobs.find((job) => job.jobClass === "task" && (job.status === "queued" || job.status === "running"));
  if (activeTask) {
    throw new Error(`Task ${activeTask.id} is still running. Use /codex:status before continuing it.`);
  }

  const trackedTask = findLatestResumableTaskJob(visibleJobs);
  if (trackedTask) {
    return { id: trackedTask.threadId };
  }

  if (sessionId) {
    return null;
  }

  return findLatestTaskThread(workspaceRoot, { jobId: options.excludeJobId });
}

async function executeReviewRun(request) {
  assertSubscriptionSignIn();
  ensureCodexAvailable(request.cwd);
  const { target } = request;
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";
  if (reviewName === "Review") {
    const reviewTarget = validateNativeReviewRequest(target, focusText);
    const result = await runAppServerReview(request.cwd, {
      target: reviewTarget,
      model: request.model,
      noBrowser: request.noBrowser,
      jobId: request.jobId,
      onProgress: request.onProgress
    });
    const payload = {
      review: reviewName,
      ...result.selection,
      target,
      threadId: result.threadId,
      sourceThreadId: result.sourceThreadId,
      codex: {
        status: result.status,
        stderr: result.stderr,
        stdout: result.reviewText,
        ...(result.error ? { error: result.error } : {}),
        reasoning: result.reasoningSummary
      }
    };
    const rendered = renderNativeReviewResult(
      {
        status: result.status,
        stdout: result.reviewText,
        stderr: result.stderr,
        error: result.error
      },
      { reviewLabel: reviewName, targetLabel: target.label, reasoningSummary: result.reasoningSummary }
    );

    return {
      exitStatus: result.status,
      selection: result.selection,
      threadId: result.threadId,
      turnId: result.turnId,
      payload,
      rendered: renderWithModelSelection(rendered, result.selection),
      summary: firstMeaningfulLine(result.error?.message || result.reviewText, `${reviewName} completed.`),
      jobTitle: `Codex ${reviewName}`,
      jobClass: "review",
      targetLabel: target.label
    };
  }

  const context = collectReviewContext(request.cwd, target);
  const result = await runAppServerTurn(context.repoRoot, {
    investigationPrompt: buildAdversarialInvestigationPrompt(context, focusText),
    prompt: loadPromptTemplate(ROOT_DIR, "adversarial-review-finalize"),
    model: request.model,
    effort: request.effort,
    noBrowser: request.noBrowser,
    sandbox: "read-only",
    approvalPolicy: "never",
    outputSchema: readOutputSchema(REVIEW_SCHEMA),
    jobId: request.jobId,
    onProgress: request.onProgress
  });
  const failureMessage = result.status === 0 ? undefined : (
    result.error?.message?.trim() || result.stderr?.trim() ||
    `${result.investigationFailed ? "Investigation" : "Verdict"} turn ended with status ${result.turn?.status ?? "failed"}.`
  );
  const parsed = parseStructuredOutput(result.investigationFailed ? "" : result.finalMessage, {
    status: result.status,
    failureMessage
  });
  const payload = {
    review: reviewName,
    ...result.selection,
    target,
    threadId: result.threadId,
    context: {
      repoRoot: context.repoRoot,
      branch: context.branch,
      summary: context.summary
    },
    codex: {
      status: result.status,
      stderr: result.stderr,
      stdout: result.finalMessage,
      reasoning: result.reasoningSummary
    },
    result: parsed.parsed,
    rawOutput: parsed.rawOutput,
    parseError: parsed.parseError,
    reasoningSummary: result.reasoningSummary
  };

  const rendered = result.investigationFailed
    ? `# Codex ${reviewName}\n\nInvestigation failed: ${failureMessage}\n`
    : renderReviewResult(parsed, {
        reviewLabel: reviewName,
        targetLabel: context.target.label,
        reasoningSummary: result.reasoningSummary
      });
  return {
    exitStatus: result.status,
    selection: result.selection,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered: renderWithModelSelection(rendered, result.selection),
    summary: parsed.parsed?.summary ?? parsed.parseError ?? firstMeaningfulLine(result.finalMessage, `${reviewName} finished.`),
    jobTitle: `Codex ${reviewName}`,
    jobClass: "review",
    targetLabel: context.target.label
  };
}


async function executeTaskRun(request) {
  assertSubscriptionSignIn();
  const workspaceRoot = resolveWorkspaceRoot(request.cwd);
  ensureCodexAvailable(request.cwd);

  const taskPrompt = request.taskPrompt ?? request.prompt;
  const taskMetadata = buildTaskRunMetadata({
    prompt: taskPrompt,
    resuming: request.resumeLast || Boolean(request.resumeThreadId)
  });

  let resumeThreadId = request.resumeThreadId ?? null;
  if (request.resumeLast) {
    const latestThread = await resolveLatestTrackedTaskThread(workspaceRoot, {
      excludeJobId: request.jobId
    });
    if (!latestThread) {
      throw new Error("No previous Codex task thread was found for this repository.");
    }
    resumeThreadId = latestThread.id;
  }

  if (resumeThreadId) {
    updateState(workspaceRoot, ({ jobs }) => {
      assertResumeThreadIdle(jobs, resumeThreadId, request.jobId);
      const job = jobs.find(({ id }) => id === request.jobId);
      if (job) {
        job.resumeThreadId = resumeThreadId;
      }
    });
  }

  if (!request.prompt && !resumeThreadId) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last or --resume-id.");
  }

  const worktree = request.worktree;
  if (worktree) {
    return executePromptRun(worktree.path, {
      ...request,
      brokerCwd: workspaceRoot,
      title: taskMetadata.title,
      threadName: `Codex Worktree Task: ${worktree.branch}`,
      prompt: `You are in an isolated Git worktree on branch ${worktree.branch}. Commit your changes on this branch before finishing.\n\n${request.prompt}`
    });
  }
  return executePromptRun(workspaceRoot, {
    ...request,
    resumeThreadId,
    title: taskMetadata.title,
    threadName: resumeThreadId ? null : buildPersistentTaskThreadName(taskPrompt || DEFAULT_CONTINUE_PROMPT)
  });
}

async function executePromptRun(cwd, request) {
  const { resumeThreadId } = request;
  const result = await runAppServerTurn(cwd, {
    resumeThreadId,
    prompt: request.prompt,
    defaultPrompt: resumeThreadId ? DEFAULT_CONTINUE_PROMPT : "",
    model: request.model,
    noBrowser: request.noBrowser,
    effort: request.effort,
    sandbox: request.readOnly ? "read-only" : null,
    approvalPolicy: request.approvalPolicy,
    jobId: request.jobId,
    brokerCwd: request.brokerCwd,
    onProgress: request.onProgress,
    persistThread: true,
    threadName: request.threadName
  });

  const rawOutput = typeof result.finalMessage === "string" ? result.finalMessage : "";
  const failureMessage = result.status === 0 ? "" : (
    `Codex task failed: ${result.error?.message || result.stderr || `Turn ended with status ${result.turn?.status ?? "failed"}.`}`
  );
  const rendered = renderTaskResult(
    {
      rawOutput: [failureMessage, rawOutput].filter(Boolean).join("\n\n"),
      failureMessage: result.stderr,
      reasoningSummary: result.reasoningSummary
    },
    { threadId: result.threadId }
  );
  const worktree = request.worktree;
  const worktreeChanges = worktree ? summarizeJobWorktree(worktree) : null;
  const payload = {
    status: result.status,
    ...result.selection,
    threadId: result.threadId,
    rawOutput,
    ...(failureMessage ? { failureMessage } : {}),
    ...(result.error ? { error: result.error } : {}),
    touchedFiles: result.touchedFiles,
    reasoningSummary: result.reasoningSummary,
    ...(worktree ? { jobId: request.jobId, worktree, worktreeChanges } : {})
  };

  return {
    exitStatus: result.status,
    selection: result.selection,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered: renderWithModelSelection(
      rendered + (worktree ? renderWorktreeResult(worktree, worktreeChanges, request.jobId) : ""),
      result.selection
    ),
    summary: firstMeaningfulLine(failureMessage || rawOutput || result.stderr, `${request.title} finished.`)
  };
}

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: reviewName === "Review" ? "Codex Review" : `Codex ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

function buildTaskRunMetadata({ prompt, resuming = false }) {
  if (!resuming && String(prompt ?? "").includes(STOP_REVIEW_TASK_MARKER)) {
    return {
      title: "Codex Stop Gate Review",
      summary: "Stop-gate review of previous Claude turn"
    };
  }

  const title = resuming ? "Codex Resume" : "Codex Task";
  const fallbackSummary = resuming ? DEFAULT_CONTINUE_PROMPT : "Task";
  return {
    title,
    summary: shorten(prompt || fallbackSummary)
  };
}

function renderQueuedTaskLaunch(payload, inApp) {
  const appInstruction = inApp ? " Check the folder and settings, then press Send in the Codex app." : "";
  return `${payload.title} started in the background as ${payload.jobId}.${appInstruction} Check /codex:status ${payload.jobId} for progress.\n`;
}

function getJobKindLabel(kind, jobClass) {
  if (kind === "adversarial-review" || kind === "review-plan") {
    return kind;
  }
  return jobClass === "review" ? "review" : "rescue";
}

function createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false }) {
  return createJobRecord({
    id: generateJobId(prefix),
    kind,
    kindLabel: getJobKindLabel(kind, jobClass),
    title,
    workspaceRoot,
    jobClass,
    summary,
    write
  });
}

function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  return {
    logFile,
    progress: createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: createJobProgressUpdater(job.workspaceRoot, job.id)
    })
  };
}

function buildTaskJob(workspaceRoot, taskMetadata, readOnly, inApp = false) {
  return createCompanionJob({
    prefix: "task",
    kind: inApp ? "in-app" : "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: "task",
    summary: taskMetadata.summary,
    write: !readOnly
  });
}

function renderTransferResult(payload) {
  const lines = [
    "Transferred the Claude session into a Codex thread with visible turn history.",
    `Codex session ID: ${payload.threadId}`,
    `Resume in Codex: ${payload.resumeCommand}`
  ];
  return `${lines.join("\n")}\n`;
}

async function executeTransfer(cwd, options = {}) {
  const sourcePath = resolveClaudeSessionPath(cwd, {
    source: options.source
  });
  const result = await importExternalAgentSession(cwd, { sourcePath });
  const payload = {
    threadId: result.threadId,
    resumeCommand: `codex resume ${result.threadId}`,
    sourcePath,
    sessionId: path.basename(sourcePath, ".jsonl")
  };

  return {
    payload,
    rendered: renderTransferResult(payload)
  };
}

function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"]) {
    return fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  }

  const positionalPrompt = positionals.join(" ");
  return positionalPrompt || readStdinIfPiped();
}

function requireTaskRequest(prompt, resuming) {
  if (!prompt && !resuming) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last or --resume-id.");
  }
}

async function runForegroundCommand(job, runner, options = {}) {
  const { logFile, progress } = createTrackedProgress(job, {
    logFile: options.logFile,
    stderr: !options.json
  });
  const execution = await runTrackedJob(job, () => runner(progress), { logFile });
  outputResult(options.json ? execution.payload : execution.rendered, options.json);
  if (execution.exitStatus !== 0) {
    process.exitCode = execution.exitStatus;
  }
  return execution;
}

function spawnDetachedTaskWorker(cwd, jobId) {
  const scriptPath = path.join(ROOT_DIR, "scripts", "codex-companion.mjs");
  const child = spawn(process.execPath, [scriptPath, "task-worker", "--cwd", cwd, "--job-id", jobId], {
    cwd,
    env: process.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.unref();
  return child;
}

function enqueueBackgroundTask(cwd, job, request) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");

  const child = spawnDetachedTaskWorker(cwd, job.id);
  const queuedRecord = {
    ...job,
    status: "queued",
    phase: "queued",
    pid: child.pid ?? null,
    logFile,
    request
  };
  writeJobFile(job.workspaceRoot, job.id, queuedRecord);
  upsertJob(job.workspaceRoot, queuedRecord);

  return {
    payload: {
      jobId: job.id,
      status: "queued",
      title: job.title,
      summary: job.summary,
      logFile,
      ...(job.worktree ? { worktree: job.worktree } : {})
    },
    logFile
  };
}

async function handleReviewCommand(argv, config) {
  const adversarial = config.reviewName === "Adversarial Review";
  const { options, positionals, wantsHelp } = parseCommandInput(argv, {
    valueOptions: ["base", "scope", "model", "cwd", ...(adversarial ? ["effort"] : [])],
    booleanOptions: ["json", "background", "wait", "no-browser"],
    stopAtFirstPositional: adversarial,
    aliasMap: {
      m: "model"
    }
  });
  if (wantsHelp) return printUsage();

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const focusText = positionals.join(" ").trim();
  const target = resolveReviewTarget(cwd, {
    base: options.base,
    scope: options.scope
  });

  config.validateRequest?.(target, focusText);
  const model = adversarial ? normalizeRequestedModel(options.model) : options.model;
  const effort = normalizeReasoningEffort(options.effort, model);
  const metadata = buildReviewJobMetadata(config.reviewName, target);
  const job = createCompanionJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    summary: metadata.summary
  });
  await runForegroundCommand(
    job,
    (progress) =>
      executeReviewRun({
        cwd,
        target,
        model,
        effort,
        focusText,
        noBrowser: options["no-browser"],
        reviewName: config.reviewName,
        jobId: job.id,
        onProgress: progress
      }),
    { json: options.json }
  );
}

async function handleReview(argv) {
  return handleReviewCommand(argv, {
    reviewName: "Review",
    validateRequest: validateNativeReviewRequest
  });
}

async function handlePlanReview(argv) {
  const [raw] = argv;
  const literalPath = argv.length === 1 && !raw.startsWith("-") &&
    fs.statSync(path.resolve(raw), { throwIfNoEntry: false })?.isFile();
  const { options, positionals } = parseCommandInput(literalPath ? ["--", raw] : argv, {
    valueOptions: ["model", "effort", "cwd"],
    booleanOptions: ["json", "background", "wait", "no-browser"]
  });
  if (positionals.length > 1) {
    throw new Error("Pass only one plan file path and flags to review-plan.");
  }
  if (options.background && options.wait) {
    throw new Error("Choose either --background or --wait.");
  }

  const cwd = resolveCommandCwd(options);
  const plan = resolvePlanReviewPath(cwd, positionals[0]);
  const title = "Codex Plan Review";
  const job = createCompanionJob({
    prefix: "review",
    kind: "review-plan",
    title,
    workspaceRoot: resolveCommandWorkspace(options),
    jobClass: "review",
    summary: `Review ${path.basename(plan)}`
  });
  const model = normalizeRequestedModel(options.model);
  const request = {
    cwd,
    title,
    planReview: true,
    model,
    effort: normalizeReasoningEffort(options.effort, model),
    noBrowser: options["no-browser"],
    readOnly: true,
    approvalPolicy: "never",
    jobId: job.id,
    threadName: `${title}: ${path.basename(plan)}`,
    prompt: interpolateTemplate(loadPromptTemplate(ROOT_DIR, "review-plan"), { PLAN_PATH: JSON.stringify(plan) })
  };

  assertSubscriptionSignIn();
  if (options.background) {
    ensureCodexAvailable(cwd);
    const { payload } = enqueueBackgroundTask(cwd, job, request);
    outputCommandResult(payload, renderQueuedTaskLaunch(payload, false), options.json);
    return;
  }
  await runForegroundCommand(
    job,
    (onProgress) => executePromptRun(cwd, { ...request, onProgress }),
    { json: options.json }
  );
}

async function handleTask(argv) {
  const { options, positionals, wantsHelp } = parseCommandInput(argv, {
    valueOptions: [
      "model", "effort", "cwd", "prompt-file", "resume-id",
      "session-context-mode", "session-turns", "session-max-chars"
    ],
    stopAtFirstPositional: true,
    booleanOptions: ["json", "read-only", "write", "resume-last", "resume", "fresh", "background", "in-app", "no-browser", "worktree", "session-context"],
    aliasMap: {
      m: "model"
    }
  });
  if (wantsHelp) return printUsage();

  if (options.worktree) {
    const conflict = ["in-app", "resume-id", "resume-last", "resume", "read-only"].find((flag) => options[flag]);
    if (conflict) throw new Error(`--worktree cannot be combined with --${conflict}.`);
  }

  const resumeThreadId = options["resume-id"]?.trim() ?? null;
  if (options["resume-id"] !== undefined && (!resumeThreadId || resumeThreadId.startsWith("-"))) {
    throw new Error("--resume-id requires a thread ID.");
  }
  if (resumeThreadId) {
    const conflict = ["resume-last", "resume", "fresh", "in-app"].find((flag) => options[flag]);
    if (conflict) {
      throw new Error(`--resume-id cannot be combined with --${conflict}.`);
    }
  }

  const inApp = Boolean(options["in-app"]);
  const noBrowser = Boolean(options["no-browser"]);
  if (inApp && noBrowser) {
    throw new Error("--no-browser cannot be combined with --in-app. The Codex app uses its own browser settings.");
  }
  if (inApp && ["read-only", "model", "effort"].some((flag) => Object.hasOwn(options, flag))) {
    throw new Error("--in-app runs in the Codex app with the app's own permissions, model and effort. Remove --read-only, --model and --effort, or run without --in-app.");
  }
  const resumeLast = Boolean(options["resume-last"] || options.resume);
  if (inApp && resumeLast) {
    throw new Error("--in-app opens a new chat and cannot be combined with --resume-last or --resume.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const model = normalizeRequestedModel(options.model);
  const effort = normalizeReasoningEffort(options.effort, model);
  const requestedPrompt = readTaskPrompt(cwd, options, positionals);

  const fresh = Boolean(options.fresh);
  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }
  if (resumeThreadId) {
    assertResumeThreadIdle(listJobs(workspaceRoot), resumeThreadId);
  }

  const readOnly = Boolean(options["read-only"]);
  const resuming = resumeLast || Boolean(resumeThreadId);
  const brief = buildClaudeContextBrief(cwd, {
    mode: resolveSessionContextMode(options, resuming),
    recentTurns: options["session-turns"],
    maxChars: options["session-max-chars"]
  });
  const taskPrompt = brief && !requestedPrompt.trim()
    ? (resuming ? DEFAULT_CONTINUE_PROMPT : "Continue the most recent work described in the Claude Code handoff.")
    : requestedPrompt;
  const prompt = brief ? `${brief}\n\n---\n\n## Task\n\n${taskPrompt}` : taskPrompt;
  const taskMetadata = buildTaskRunMetadata({ prompt: taskPrompt, resuming });

  if (options.background || inApp || options.worktree) {
    assertSubscriptionSignIn();
    if (!inApp) ensureCodexAvailable(cwd);
    requireTaskRequest(prompt, resuming);
  }
  const job = buildTaskJob(workspaceRoot, taskMetadata, readOnly, inApp);
  if (options.worktree) job.worktree = createJobWorktree(cwd, job.id);

  const request = {
    cwd,
    model,
    effort,
    prompt,
    ...(brief ? { taskPrompt } : {}),
    readOnly,
    noBrowser,
    resumeLast,
    resumeThreadId,
    jobId: job.id,
    ...(inApp ? { inApp } : {}),
    ...(job.worktree ? { worktree: job.worktree } : {})
  };
  if (options.background || inApp) {
    const { payload } = enqueueBackgroundTask(cwd, job, request);
    outputCommandResult(payload, renderQueuedTaskLaunch(payload, inApp), options.json);
    return;
  }

  await runForegroundCommand(
    job,
    (onProgress) => executeTaskRun({ ...request, onProgress }),
    { json: options.json }
  );
}

function handleWorktreeCommand(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["force", "json"]
  });
  if (positionals.length > 2) {
    throw new Error("Pass only the worktree action and its job ID.");
  }
  const [action, jobId] = positionals;
  const { payload, rendered } = runWorktreeCommand(resolveCommandCwd(options), action, jobId, options);
  outputCommandResult(payload, rendered, options.json);
}

async function handleTransfer(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "source"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const { payload, rendered } = await executeTransfer(cwd, {
    source: options.source
  });
  outputCommandResult(payload, rendered, options.json);
}

async function executeAppTaskRun(request, progress) {
  assertSubscriptionSignIn();
  progress?.({ phase: "waiting for app", message: "Waiting for you to press Send and for the Codex app to finish." });
  const result = await runAppHandoff(request);
  const exitStatus = result.status === "completed" ? 0 : 1;
  const failureMessage = exitStatus === 0 ? "" : "Timed out waiting for the Codex app after 2 hours.";
  const appChat = { cwd: result.cwd, requestedCwd: request.cwd };
  const payload = {
    status: exitStatus,
    threadId: result.threadId,
    rawOutput: result.finalMessage,
    failureMessage,
    appChat
  };
  return {
    exitStatus,
    threadId: result.threadId,
    payload,
    rendered: renderTaskResult(payload, { threadId: result.threadId, appChat }),
    summary: firstMeaningfulLine(result.finalMessage, failureMessage || "Codex Task finished.")
  };
}

async function handleTaskWorker(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"]
  });

  if (!options["job-id"]) {
    throw new Error("Missing required --job-id for task-worker.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const storedJob = readStoredJob(workspaceRoot, options["job-id"]);
  if (!storedJob) {
    throw new Error(`No stored job found for ${options["job-id"]}.`);
  }

  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${options["job-id"]} is missing its task request payload.`);
  }

  const { logFile, progress } = createTrackedProgress(
    {
      ...storedJob,
      workspaceRoot
    },
    {
      logFile: storedJob.logFile ?? null
    }
  );
  await runTrackedJob(
    {
      ...storedJob,
      workspaceRoot,
      logFile
    },
    () => {
      if (request.inApp) return executeAppTaskRun(request, progress);
      if (request.planReview) {
        assertSubscriptionSignIn();
        return executePromptRun(request.cwd, { ...request, onProgress: progress });
      }
      return executeTaskRun({ ...request, onProgress: progress });
    },
    { logFile }
  );
}

async function handleStatus(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "timeout-ms", "poll-interval-ms"],
    booleanOptions: ["json", "all", "wait"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  if (reference) {
    const snapshot = options.wait
      ? await waitForSingleJobSnapshot(cwd, reference, {
          timeoutMs: options["timeout-ms"],
          pollIntervalMs: options["poll-interval-ms"]
        })
      : buildSingleJobSnapshot(cwd, reference);
    if (snapshot.waitTimedOut) process.exitCode = 1;
    outputCommandResult(snapshot, renderJobStatusReport(snapshot.job, snapshot), options.json);
    return;
  }

  if (options.wait) {
    throw new Error("`status --wait` requires a job id.");
  }

  const report = buildStatusSnapshot(cwd, { all: options.all });
  outputResult(renderStatusPayload(report, options.json), options.json);
}

function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveResultJob(cwd, reference);
  const storedJob = readStoredJob(workspaceRoot, job.id);
  const payload = {
    job,
    storedJob
  };

  outputCommandResult(payload, renderStoredJobResult(job, storedJob), options.json);
}

function handleTaskResumeCandidate(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const sessionId = getCurrentClaudeSessionId();
  const jobs = filterJobsForCurrentClaudeSession(sortJobsNewestFirst(listJobs(workspaceRoot)));
  const candidate = findLatestResumableTaskJob(jobs);

  const payload = {
    available: Boolean(candidate),
    sessionId,
    candidate:
      candidate == null
        ? null
        : {
            id: candidate.id,
            status: candidate.status,
            title: candidate.title ?? null,
            summary: candidate.summary ?? null,
            threadId: candidate.threadId,
            completedAt: candidate.completedAt ?? null,
            updatedAt: candidate.updatedAt ?? null
          }
  };

  const rendered = candidate
    ? `Resumable task found: ${candidate.id} (${candidate.status}).\n`
    : "No resumable task found for this session.\n";
  outputCommandResult(payload, rendered, options.json);
}

async function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveCancelableJob(cwd, reference, { env: process.env });
  const existing = readStoredJob(workspaceRoot, job.id) ?? {};
  const threadId = existing.threadId ?? job.threadId ?? null;
  const turnId = existing.turnId ?? job.turnId ?? null;

  const interrupt = await interruptAppServerTurn(cwd, { threadId, turnId });
  if (interrupt.attempted) {
    appendLogLine(
      job.logFile,
      interrupt.interrupted
        ? `Requested Codex turn interrupt for ${turnId} on ${threadId}.`
        : `Codex turn interrupt failed${interrupt.detail ? `: ${interrupt.detail}` : "."}`
    );
  }

  const workerPid = existing.pid ?? job.pid;
  let workerGone = getProcessLiveness(workerPid) === false;
  if (!workerGone && Number.isInteger(workerPid) && workerPid > 0 && workerPid !== process.pid) {
    try {
      const termination = terminateProcessTree(workerPid);
      if (termination.delivered && !interrupt.interrupted) {
        const deadline = Date.now() + 1000;
        while (getProcessLiveness(workerPid) === true && Date.now() < deadline) {
          await sleep(50);
        }
      }
    } catch (error) {
      appendLogLine(job.logFile, `Could not stop the worker: ${error.message}`);
    }
    workerGone = getProcessLiveness(workerPid) === false;
  }

  if (!interrupt.interrupted && !workerGone) {
    const link = threadId ? ` Open codex://threads/${threadId} to check the turn.` : "";
    throw new Error(`Could not confirm cancellation of ${job.id}. Codex may still be running.${link}`);
  }

  const completedAt = nowIso();
  let nextJob;
  updateState(workspaceRoot, ({ jobs }) => {
    const current = jobs.find(({ id }) => id === job.id) ?? job;
    if (current.status === "completed") {
      throw new Error(`Job ${job.id} already completed.`);
    }
    nextJob = {
      ...current,
      status: "cancelled",
      phase: "cancelled",
      pid: null,
      completedAt,
      updatedAt: completedAt,
      errorMessage: "Cancelled by user."
    };
    writeJobFile(workspaceRoot, job.id, {
      ...readStoredJob(workspaceRoot, job.id),
      ...nextJob,
      cancelledAt: completedAt
    });
    Object.assign(current, nextJob);
  });
  appendLogLine(job.logFile, "Cancelled by user.");

  const payload = {
    jobId: job.id,
    status: "cancelled",
    title: job.title,
    turnInterruptAttempted: interrupt.attempted,
    turnInterrupted: interrupt.interrupted
  };

  outputCommandResult(payload, renderCancelReport(nextJob), options.json);
}

async function main() {
  const args = process.argv.slice(2);
  const [subcommand, ...argv] = args;
  const acceptsPrompt = subcommand === "task" || subcommand === "adversarial-review";
  const wantsHelp = !acceptsPrompt && normalizeArgv(argv).some((arg) => arg === "--help" || arg === "-h");
  if (!subcommand || ["help", "--help", "-h"].includes(subcommand) || wantsHelp) {
    printUsage();
    return;
  }

  switch (subcommand) {
    case "setup":
      await handleSetup(argv);
      break;
    case "review":
      await handleReview(argv);
      break;
    case "adversarial-review":
      await handleReviewCommand(argv, {
        reviewName: "Adversarial Review"
      });
      break;
    case "review-plan":
      await handlePlanReview(argv);
      break;
    case "task":
      await handleTask(argv);
      break;
    case "worktree":
      handleWorktreeCommand(argv);
      break;
    case "transfer":
      await handleTransfer(argv);
      break;
    case "task-worker":
      await handleTaskWorker(argv);
      break;
    case "status":
      await handleStatus(argv);
      break;
    case "result":
      handleResult(argv);
      break;
    case "task-resume-candidate":
      handleTaskResumeCandidate(argv);
      break;
    case "cancel":
      await handleCancel(argv);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
