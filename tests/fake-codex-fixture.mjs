import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { loadBrokerSession, sendBrokerShutdown } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { testEnv, writeExecutable } from "./helpers.mjs";

export function installFakeCodex(binDir, behavior = "review-ok", { version = "0.170.0" } = {}) {
  const statePath = path.join(binDir, "fake-codex-state.json");
  const scriptPath = path.join(binDir, "codex");
  const source = `#!/usr/bin/env node
const fs = require("node:fs");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const readline = require("node:readline");

	const STATE_PATH = ${JSON.stringify(statePath)};
	const BEHAVIOR = ${JSON.stringify(behavior)};
	const interruptibleTurns = new Map();

	function loadState() {
	  if (!fs.existsSync(STATE_PATH)) {
	    return { nextThreadId: 1, nextTurnId: 1, appServerStarts: 0, threads: [], capabilities: null, lastInterrupt: null };
	  }
	  return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
	}

function saveState(state) {
  // Cleanup can write after the companion has returned and tests are reading.
  const temporary = STATE_PATH + "." + process.pid + ".tmp";
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2));
  fs.renameSync(temporary, STATE_PATH);
}

function requiresExperimental(field, message, state) {
  if (!(field in (message.params || {}))) {
    return false;
  }
  return !state.capabilities || state.capabilities.experimentalApi !== true;
}

function now() {
  return Math.floor(Date.now() / 1000);
}

function buildThread(thread) {
  return {
    id: thread.id,
    preview: thread.preview || "",
    ephemeral: Boolean(thread.ephemeral),
    modelProvider: "openai",
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    status: { type: "idle" },
    path: null,
    cwd: thread.cwd,
    cliVersion: "fake-codex",
    source: "appServer",
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: thread.name || null,
    turns: []
  };
}

function buildTurn(id, status = "inProgress", error = null) {
  return { id, status, items: [], error };
}

function buildThreadSelection(params) {
  if (BEHAVIOR === "missing-selection") {
    return {};
  }
  if (BEHAVIOR === "reported-selection") {
    return { model: "gpt-6.2-sol", reasoningEffort: "high" };
  }
  return { model: params.model || "gpt-5.4", reasoningEffort: null };
}

function buildAccountReadResult() {
  switch (BEHAVIOR) {
    case "logged-out":
    case "refreshable-auth":
    case "auth-run-fails":
      return { account: null, requiresOpenaiAuth: true };
    case "provider-no-auth":
    case "env-key-provider":
      return { account: null, requiresOpenaiAuth: false };
    case "api-key-account-only":
      return { account: { type: "apiKey" }, requiresOpenaiAuth: true };
    default:
      return {
        account: { type: "chatgpt", email: "test@example.com", planType: "plus" },
        requiresOpenaiAuth: true
      };
  }
}

function buildConfigReadResult() {
  switch (BEHAVIOR) {
    case "provider-no-auth":
      return {
        config: { model_provider: "ollama" },
        origins: {}
      };
    case "env-key-provider":
      return {
        config: {
          model_provider: "openai-custom",
          model_providers: {
            "openai-custom": {
              name: "OpenAI custom",
              env_key: "OPENAI_API_KEY",
              requires_openai_auth: false
            }
          }
        },
        origins: {}
      };
    default:
      return {
        config: { model_provider: "openai" },
        origins: {}
      };
  }
}

let heldOutput = "";

function send(message) {
  // "with-subagent-same-chunk" writes the turn/start reply and the next message in one chunk.
  process.stdout.write(heldOutput + JSON.stringify(message) + "\\n");
  heldOutput = "";
}

function nextThread(state, cwd, ephemeral) {
  const thread = {
    id: "thr_" + state.nextThreadId++,
    cwd: cwd || process.cwd(),
    name: null,
    preview: "",
    ephemeral: Boolean(ephemeral),
    createdAt: now(),
    updatedAt: now()
  };
  state.threads.unshift(thread);
  saveState(state);
  return thread;
}

function ensureThread(state, threadId) {
  const thread = state.threads.find((candidate) => candidate.id === threadId);
  if (!thread) {
    throw new Error("unknown thread " + threadId);
  }
  return thread;
}

function nextTurnId(state) {
  const turnId = "turn_" + state.nextTurnId++;
  saveState(state);
  return turnId;
}

function importLedgerPath() {
  return path.join(process.env.CODEX_HOME || path.join(process.env.HOME, ".codex"), "external_agent_session_imports.json");
}

function loadImportLedger() {
  const ledgerPath = importLedgerPath();
  return fs.existsSync(ledgerPath) ? JSON.parse(fs.readFileSync(ledgerPath, "utf8")) : { records: [] };
}

function saveImportLedger(ledger) {
  const ledgerPath = importLedgerPath();
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
}

function emitTurnCompleted(threadId, turnId, item) {
  const items = Array.isArray(item) ? item : [item];
  send({ method: "turn/started", params: { threadId, turn: buildTurn(turnId) } });
  for (const entry of items) {
    if (entry && entry.started) {
      send({ method: "item/started", params: { threadId, turnId, item: entry.started } });
    }
    if (entry && entry.completed) {
      send({ method: "item/completed", params: { threadId, turnId, item: entry.completed } });
    }
  }
  send({ method: "turn/completed", params: { threadId, turn: buildTurn(turnId, "completed") } });
}

function emitTurnCompletedLater(threadId, turnId, item, delayMs) {
  setTimeout(() => {
    emitTurnCompleted(threadId, turnId, item);
  }, delayMs);
}

function nativeReviewText(target) {
  if (target.type === "baseBranch") {
    return "Reviewed changes against " + target.branch + ".\\nNo material issues found.";
  }
  if (target.type === "custom") {
    return "Reviewed custom target.\\nNo material issues found.";
  }
  return "Reviewed uncommitted changes.\\nNo material issues found.";
}

function structuredReviewPayload(prompt) {
  if (prompt.includes("adversarial software review")) {
    if (BEHAVIOR === "adversarial-clean") {
      return JSON.stringify({
        verdict: "approve",
        summary: "No material issues found.",
        findings: [],
        next_steps: []
      });
    }

    return JSON.stringify({
      verdict: "needs-attention",
      summary: "One adversarial concern surfaced.",
      findings: [
        {
          severity: "high",
          title: "Missing empty-state guard",
          body: "The change assumes data is always present.",
          file: "src/app.js",
          line_start: 4,
          line_end: 6,
          confidence: 0.87,
          recommendation: "Handle empty collections before indexing."
        }
      ],
      next_steps: ["Add an empty-state test."]
    });
  }

  if (BEHAVIOR === "invalid-json") {
    return "not valid json";
  }

  return JSON.stringify({
    verdict: "approve",
    summary: "No material issues found.",
    findings: [],
    next_steps: []
  });
}

function taskPayload(prompt, resume) {
  if (prompt.includes("<task>") && prompt.includes("Only review the work from the previous Claude turn.")) {
    if (BEHAVIOR === "adversarial-clean") {
      return "ALLOW: No blocking issues found in the previous turn.";
    }
    return "BLOCK: Missing empty-state guard in src/app.js:4-6.";
  }

  if (resume || prompt.includes("Continue from the current thread state") || prompt.includes("follow up")) {
    return "Resumed the prior run.\\nFollow-up prompt accepted.";
  }

  return "Handled the requested task.\\nTask prompt accepted.";
}

const args = process.argv.slice(2);
if (args[0] === "--version") {
  const version = ${JSON.stringify(version)};
  if (version === null) {
    process.exit(1);
  }
  console.log("codex-cli " + version);
  process.exit(0);
}
if (args[0] === "app-server" && args[1] === "--help") {
  console.log("fake app-server help");
  process.exit(0);
}
if (args[0] === "login" && args[1] === "status") {
  if (BEHAVIOR === "logged-out" || BEHAVIOR === "refreshable-auth" || BEHAVIOR === "auth-run-fails" || BEHAVIOR === "provider-no-auth" || BEHAVIOR === "env-key-provider" || BEHAVIOR === "api-key-account-only") {
    console.error("not authenticated");
    process.exit(1);
  }
  console.log("logged in");
  process.exit(0);
}
if (args[0] === "login") {
  process.exit(0);
}
if (args[0] !== "app-server") {
  process.exit(1);
}
const bootState = loadState();
bootState.appServerStarts = (bootState.appServerStarts || 0) + 1;
bootState.envKeysSeen = ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"]
  .filter((key) => Object.hasOwn(process.env, key));
saveState(bootState);

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) {
    return;
  }

  const message = JSON.parse(line);
  const state = loadState();

  try {
    switch (message.method) {
      case "initialize":
        state.capabilities = message.params.capabilities || null;
        saveState(state);
        send({ id: message.id, result: { userAgent: "fake-codex-app-server" } });
        break;

      case "initialized":
        break;

      case "account/read":
        send({ id: message.id, result: buildAccountReadResult() });
        break;

      case "config/read":
        if (BEHAVIOR === "config-read-fails") {
          throw new Error("config/read failed for cwd");
        }
        send({ id: message.id, result: buildConfigReadResult() });
        break;

      case "thread/start": {
        if (BEHAVIOR === "stalled-thread-start") break;
        if (BEHAVIOR === "auth-run-fails") {
          throw new Error("authentication expired; run codex login");
        }
        if (requiresExperimental("persistExtendedHistory", message, state) || requiresExperimental("persistFullHistory", message, state)) {
          throw new Error("thread/start.persistFullHistory requires experimentalApi capability");
        }
        state.lastThreadStartParams = message.params;
        const thread = nextThread(state, message.params.cwd, message.params.ephemeral);
        const sandbox = ["loaded-sandbox", "sticky-sandbox"].includes(BEHAVIOR)
          ? { type: "workspaceWrite" }
          : { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false };
        send({ id: message.id, result: { thread: buildThread(thread), ...buildThreadSelection(message.params), modelProvider: "openai", serviceTier: null, cwd: thread.cwd, approvalPolicy: "never", sandbox } });
        send({ method: "thread/started", params: { thread: { id: thread.id } } });
        break;
      }

      case "thread/name/set": {
        const thread = ensureThread(state, message.params.threadId);
        thread.name = message.params.name;
        thread.updatedAt = now();
        saveState(state);
        send({ id: message.id, result: {} });
        break;
      }

      case "thread/list": {
        let threads = state.threads.slice();
        if (message.params.cwd) {
          threads = threads.filter((thread) => thread.cwd === message.params.cwd);
        }
        if (message.params.searchTerm) {
          threads = threads.filter((thread) => (thread.name || "").includes(message.params.searchTerm));
        }
        threads.sort((left, right) => right.updatedAt - left.updatedAt);
        send({ id: message.id, result: { data: threads.map(buildThread), nextCursor: null } });
        break;
      }

      case "thread/resume": {
        if (requiresExperimental("persistExtendedHistory", message, state) || requiresExperimental("persistFullHistory", message, state)) {
          throw new Error("thread/resume.persistFullHistory requires experimentalApi capability");
        }
        const thread = ensureThread(state, message.params.threadId);
        thread.updatedAt = now();
        state.lastThreadResumeParams = message.params;
        state.threadResumes = (state.threadResumes || 0) + 1;
        const usesOldSandbox = BEHAVIOR === "sticky-sandbox" ||
          (BEHAVIOR === "loaded-sandbox" && state.reloadedSandboxThreadId !== thread.id);
        const sandbox = BEHAVIOR === "missing-sandbox" ? {} : {
          sandbox: usesOldSandbox
            ? { type: "workspaceWrite" }
            : { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false }
        };
        state.lastResumedSandbox = sandbox.sandbox?.type ?? null;
        if (BEHAVIOR === "subscription-race") {
          state.subscribedThreads = [...new Set([...(state.subscribedThreads || []), thread.id])];
          (state.subscriptionEvents ||= []).push("resume");
        }
        saveState(state);
        send({ id: message.id, result: { thread: buildThread(thread), ...buildThreadSelection(message.params), modelProvider: "openai", serviceTier: null, cwd: thread.cwd, approvalPolicy: "never", ...sandbox } });
        break;
      }

      case "thread/unsubscribe": {
        const threadId = message.params.threadId;
        (state.unsubscribeRequests ||= []).push(threadId);
        saveState(state);
        const finish = () => {
          const current = loadState();
          current.threadUnsubscribes = (current.threadUnsubscribes || 0) + 1;
          current.lastUnsubscribedThreadId = threadId;
          // Model a runtime that stays loaded between tasks and reloads when
          // the client explicitly unsubscribes after seeing a sandbox mismatch.
          if (BEHAVIOR === "loaded-sandbox" && current.lastThreadResumeParams?.threadId === threadId &&
              current.lastThreadResumeParams.sandbox && current.lastResumedSandbox === "workspaceWrite") {
            current.reloadedSandboxThreadId = threadId;
          }
          if (BEHAVIOR === "subscription-race") {
            current.subscribedThreads = (current.subscribedThreads || []).filter((id) => id !== threadId);
            (current.subscriptionEvents ||= []).push("unsubscribe");
          }
          saveState(current);
          send({ id: message.id, result: { status: "unsubscribed" } });
        };
        if (BEHAVIOR === "subscription-race" && !fs.existsSync(STATE_PATH + ".release")) {
          const timer = setInterval(() => {
            if (!fs.existsSync(STATE_PATH + ".release")) return;
            clearInterval(timer);
            finish();
          }, 20);
          timer.unref();
        } else {
          finish();
        }
        break;
      }

      case "externalAgentConfig/import": {
        if (BEHAVIOR === "external-import-unsupported") {
          send({ id: message.id, error: { code: -32601, message: "Unsupported method: externalAgentConfig/import" } });
          break;
        }
        if (BEHAVIOR === "external-import-fails") {
          send({ id: message.id, result: {} });
          send({ method: "externalAgentConfig/import/completed", params: {} });
          break;
        }
        const sessions = (message.params.migrationItems || [])
          .flatMap((item) => item.details && Array.isArray(item.details.sessions) ? item.details.sessions : []);
        const session = sessions[0];
        if (!session) {
          throw new Error("missing external session migration");
        }
        const sourcePath = fs.realpathSync(session.path);
        const contents = fs.readFileSync(sourcePath, "utf8");
        const contentSha256 = crypto.createHash("sha256").update(contents).digest("hex");
        const ledger = loadImportLedger();
        let record = ledger.records.find(
          (candidate) => candidate.source_path === sourcePath && candidate.content_sha256 === contentSha256
        );
        let thread;
        if (record) {
          thread = ensureThread(state, record.imported_thread_id);
        } else {
          const records = contents.split(/\\r?\\n/).filter(Boolean).map((line) => JSON.parse(line));
          const title = records.find((entry) => entry.type === "custom-title")?.customTitle || null;
          const messages = records
            .filter((entry) => entry.type === "user" || entry.type === "assistant")
            .map((entry) => ({ role: entry.type, text: entry.message?.content || "" }));
          thread = nextThread(state, session.cwd, false);
          thread.name = title;
          thread.preview = messages.find((entry) => entry.role === "user")?.text || "";
          thread.visibleMessages = messages;
          state.lastExternalAgentImport = { sourcePath, threadId: thread.id, messages };
          record = {
            source_path: sourcePath,
            content_sha256: contentSha256,
            imported_thread_id: thread.id,
            imported_at: now(),
            source_modified_at: null
          };
          ledger.records.push(record);
          saveState(state);
          saveImportLedger(ledger);
        }
        send({ id: message.id, result: {} });
        send({ method: "externalAgentConfig/import/completed", params: {} });
        break;
      }

      case "review/start": {
        const thread = ensureThread(state, message.params.threadId);
        let reviewThread = thread;
        if (message.params.delivery === "detached") {
          reviewThread = nextThread(state, thread.cwd, true);
          send({ method: "thread/started", params: { thread: { id: reviewThread.id } } });
        }
        const turnId = nextTurnId(state);
        send({ id: message.id, result: { turn: buildTurn(turnId), reviewThreadId: reviewThread.id } });
        emitTurnCompleted(reviewThread.id, turnId, [
          {
            started: { type: "enteredReviewMode", id: turnId, review: "current changes" }
          },
          ...(BEHAVIOR === "with-reasoning"
            ? [
                {
                  completed: {
                    type: "reasoning",
                    id: "reasoning_" + turnId,
                    summary: [{ text: "Reviewed the changed files and checked the likely regression paths." }],
                    content: []
                  }
                }
              ]
            : []),
          {
            completed: { type: "exitedReviewMode", id: turnId, review: nativeReviewText(message.params.target) }
          }
        ]);
        break;
      }

	      case "turn/start": {
	        const thread = ensureThread(state, message.params.threadId);
	        const prompt = (message.params.input || [])
          .filter((item) => item.type === "text")
          .map((item) => item.text)
          .join("\\n");
        if (["worktree-commit", "worktree-dirty"].includes(BEHAVIOR) && prompt.includes("isolated Git worktree")) {
          const cwd = thread.cwd;
          fs.writeFileSync(path.join(cwd, "tracked.txt"), "changed by fake Codex\\n");
          execFileSync("git", ["add", "tracked.txt"], { cwd });
          execFileSync("git", ["commit", "-m", "Commit from fake Codex"], { cwd });
          if (BEHAVIOR === "worktree-dirty") {
            fs.writeFileSync(path.join(cwd, "uncommitted.txt"), "uncommitted\\n");
          }
        }

        const turnId = nextTurnId(state);
        thread.updatedAt = now();
	        state.lastTurnStart = {
	          threadId: message.params.threadId,
	          turnId,
	          model: message.params.model ?? null,
	          effort: message.params.effort ?? null,
	          prompt
	        };
	        (state.turnStarts ??= []).push({ ...state.lastTurnStart, outputSchema: message.params.outputSchema ?? null });
	        saveState(state);
	        if (BEHAVIOR === "with-subagent-same-chunk") {
          heldOutput = JSON.stringify({ id: message.id, result: { turn: buildTurn(turnId) } }) + "\\n";
        } else if (!BEHAVIOR.startsWith("missing-turn-id")) {
          const turn = buildTurn(turnId);
          if (BEHAVIOR === "reported-turn-selection") {
            Object.assign(turn, { model: "gpt-6.2-sol", reasoningEffort: "high" });
          }
          send({ id: message.id, result: { turn } });
        }

        if (BEHAVIOR === "investigation-fails" && !message.params.outputSchema) {
          send({
            method: "turn/completed",
            params: { threadId: thread.id, turn: buildTurn(turnId, "failed", { message: "Investigation dependency failed." }) }
          });
          break;
        }

        if (BEHAVIOR.startsWith("missing-turn-id")) {
          const started = { method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } };
          if (BEHAVIOR.endsWith("buffered")) send(started);
          send({ id: message.id, result: { turn: { status: "inProgress" } } });
          setTimeout(() => {
            if (!BEHAVIOR.endsWith("buffered")) send(started);
            send({
              method: "turn/completed",
              params: { threadId: thread.id, turn: buildTurn("old-turn", "failed", { message: "Stale completion" }) }
            });
            emitTurnCompleted(thread.id, turnId, {
              completed: { type: "agentMessage", id: "result", text: taskPayload(prompt), phase: "final_answer" }
            });
          }, 100);
          break;
        }

        let payload = message.params.outputSchema && message.params.outputSchema.properties && message.params.outputSchema.properties.verdict
          ? structuredReviewPayload(prompt)
          : taskPayload(prompt, thread.name && thread.name.startsWith("Codex Companion Task") && prompt.includes("Continue from the current thread state"));
        if (message.params.outputSchema && BEHAVIOR.startsWith("verdict-")) {
          payload = JSON.stringify({ verdict: "approve", summary: "Looks good.", findings: [], next_steps: [] });
          if (BEHAVIOR.endsWith("fenced")) {
            const fence = String.fromCharCode(96).repeat(3);
            payload = [fence + "json", payload, fence].join(String.fromCharCode(10));
          }
          if (BEHAVIOR.startsWith("verdict-fails")) {
            send({
              method: "item/completed",
              params: { threadId: thread.id, turnId, item: { type: "agentMessage", id: "verdict", text: payload, phase: "final_answer" } }
            });
            send({
              method: "turn/completed",
              params: { threadId: thread.id, turn: buildTurn(turnId, "failed", { message: "Verdict dependency failed." }) }
            });
            break;
          }
        }
        if (BEHAVIOR === "echo-browser-token") {
          const browser = state.lastThreadStartParams.config?.["mcp_servers.playwright"];
          payload += "\\nBrowser diagnostic: " + (browser?.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN ?? "unconfigured");
        }

        if (BEHAVIOR === "exit-during-turn" || BEHAVIOR === "exit-after-final-answer") {
          if (BEHAVIOR === "exit-after-final-answer") {
            send({
              method: "item/completed",
              params: {
                threadId: thread.id,
                turnId,
                item: { type: "agentMessage", id: "msg_" + turnId, text: payload, phase: "final_answer" }
              }
            });
            process.stdout.write("", () => process.exit(0));
          } else {
            setTimeout(() => process.exit(1), 150);
          }
          break;
        }

        if (BEHAVIOR === "unicode-line-separators") {
          const notification = {
            method: "item/completed",
            params: {
              threadId: thread.id,
              turnId,
              item: {
                type: "agentMessage",
                id: "msg_" + turnId,
                text: "First\\u2028second\\u2029third",
                phase: "final_answer"
              }
            }
          };
          const bytes = Buffer.from(JSON.stringify(notification) + "\\r\\n");
          const split = bytes.indexOf(Buffer.from("\\u2028")) + 1;
          process.stdout.write(bytes.subarray(0, split));
          setTimeout(() => {
            process.stdout.write(bytes.subarray(split));
            send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "completed") } });
          }, 30);
          break;
        }

        if (
          BEHAVIOR === "async-after-subagent" ||
          BEHAVIOR === "with-subagent" ||
          BEHAVIOR === "with-subagent-same-chunk" ||
          BEHAVIOR === "with-late-subagent-message" ||
          BEHAVIOR === "with-subagent-no-main-turn-completed"
        ) {
          const subThread = nextThread(state, thread.cwd, true);
          const subThreadRecord = ensureThread(state, subThread.id);
          subThreadRecord.name = "design-challenger";
          saveState(state);
          const subTurnId = nextTurnId(state);

          send({ method: "thread/started", params: { thread: { ...buildThread(subThreadRecord), name: "design-challenger", agentNickname: "design-challenger" } } });
          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
          send({
            method: "item/started",
            params: {
              threadId: thread.id,
              turnId,
              item: {
                type: "collabAgentToolCall",
                id: "collab_" + turnId,
                tool: "wait",
                status: "inProgress",
                senderThreadId: thread.id,
                receiverThreadIds: [subThread.id],
                prompt: "Challenge the implementation approach",
                model: null,
                reasoningEffort: null,
                agentsStates: {
                  [subThread.id]: { status: "inProgress", message: "Investigating design tradeoffs" }
                }
              }
            }
          });
          if (BEHAVIOR === "with-late-subagent-message") {
            send({
              method: "item/completed",
              params: {
                threadId: thread.id,
                turnId,
                item: { type: "agentMessage", id: "msg_" + turnId, text: payload, phase: "final_answer" }
              }
            });
          }
          send({ method: "turn/started", params: { threadId: subThread.id, turn: buildTurn(subTurnId) } });
          send({
            method: "item/completed",
            params: {
              threadId: subThread.id,
              turnId: subTurnId,
              item: {
                type: "reasoning",
                id: "reasoning_" + subTurnId,
                summary: [{ text: "Questioned the retry strategy and the cache invalidation boundaries." }],
                content: []
              }
            }
          });
          send({
            method: "item/completed",
            params: {
              threadId: subThread.id,
              turnId: subTurnId,
              item: {
                type: "agentMessage",
                id: "msg_" + subTurnId,
                text: "The design assumes retries are harmless, but they can duplicate side effects without stronger idempotency guarantees.",
                phase: "analysis"
              }
            }
          });
          send({ method: "turn/completed", params: { threadId: subThread.id, turn: buildTurn(subTurnId, "completed") } });
          send({
            method: "item/completed",
            params: {
              threadId: thread.id,
              turnId,
              item: {
                type: "collabAgentToolCall",
                id: "collab_" + turnId,
                tool: "wait",
                status: "completed",
                senderThreadId: thread.id,
                receiverThreadIds: [subThread.id],
                prompt: "Challenge the implementation approach",
                model: null,
                reasoningEffort: null,
                agentsStates: {
                  [subThread.id]: { status: "completed", message: "Finished" }
                }
              }
            }
          });
          if (BEHAVIOR === "async-after-subagent") {
            send({
              method: "item/completed",
              params: {
                threadId: thread.id,
                turnId,
                item: { type: "agentMessage", id: "async", text: "Async notice", phase: "final_answer", delivery: "async" }
              }
            });
            emitTurnCompletedLater(thread.id, turnId, {
              completed: { type: "agentMessage", id: "result", text: payload, phase: "final_answer" }
            }, 650);
            break;
          }
          if (BEHAVIOR !== "with-late-subagent-message") {
            send({
              method: "item/completed",
              params: {
                threadId: thread.id,
                turnId,
                item: { type: "agentMessage", id: "msg_" + turnId, text: payload, phase: "final_answer" }
              }
            });
          }
          if (BEHAVIOR !== "with-subagent-no-main-turn-completed") {
            send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "completed") } });
          }
          break;
        }

        if (["terminal-turn-error", "failed-turn-with-output", "retryable-turn-error"].includes(BEHAVIOR) &&
            state.turnStarts.length === 1) {
          const error = { message: "Task dependency failed." };
          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
          send({
            method: "item/completed",
            params: { threadId: thread.id, turnId, item: { type: "agentMessage", id: "partial", text: "Partial task output." } }
          });
          if (BEHAVIOR === "failed-turn-with-output") {
            send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "failed", error) } });
          } else {
            const willRetry = BEHAVIOR === "retryable-turn-error";
            send({ method: "error", params: { threadId: thread.id, turnId, error, willRetry } });
            if (willRetry) {
              emitTurnCompletedLater(thread.id, turnId, {
                completed: { type: "agentMessage", id: "result", text: payload, phase: "final_answer" }
              }, 200);
            }
          }
          break;
        }

        if (BEHAVIOR === "delayed-turn-completion") {
          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
          send({
            method: "item/completed",
            params: { threadId: thread.id, turnId, item: { type: "agentMessage", id: "result", text: payload, phase: "final_answer" } }
          });
          setTimeout(() => {
            state.turnCompletedSent = true;
            saveState(state);
            send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "completed") } });
          }, 650);
          break;
        }

        const items = [
          ...(BEHAVIOR === "with-reasoning"
            ? [
                {
                  completed: {
                    type: "reasoning",
                    id: "reasoning_" + turnId,
                    summary: [{ text: "Inspected the prompt, gathered evidence, and checked the highest-risk paths first." }],
                    content: []
                  }
              }
            ]
            : []),
          {
            completed: { type: "agentMessage", id: "msg_" + turnId, text: payload, phase: "final_answer" }
          }
        ];

	        if (BEHAVIOR === "interruptible-slow-task") {
	          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
	          const timer = setTimeout(() => {
	            if (!interruptibleTurns.has(turnId)) {
	              return;
	            }
	            interruptibleTurns.delete(turnId);
	            for (const entry of items) {
	              if (entry && entry.completed) {
	                send({ method: "item/completed", params: { threadId: thread.id, turnId, item: entry.completed } });
	              }
	            }
	            send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "completed") } });
	          }, 5000);
	          interruptibleTurns.set(turnId, { threadId: thread.id, timer });
	        } else if (BEHAVIOR === "slow-task") {
	          emitTurnCompletedLater(thread.id, turnId, items, 400);
	        } else if (BEHAVIOR === "broker-idle-slow-task") {
	          emitTurnCompletedLater(thread.id, turnId, items, 1500);
	        } else {
	          emitTurnCompleted(thread.id, turnId, items);
	        }
	        break;
	      }

	      case "turn/interrupt": {
	        state.lastInterrupt = {
	          threadId: message.params.threadId,
	          turnId: message.params.turnId
	        };
	        saveState(state);
	        if (BEHAVIOR === "interrupt-fails") {
	          throw new Error("interrupt failed in fake Codex");
	        }
	        if (BEHAVIOR === "interrupt-stalls") break;
	        const pending = interruptibleTurns.get(message.params.turnId);
	        if (pending) {
	          clearTimeout(pending.timer);
	          interruptibleTurns.delete(message.params.turnId);
	          send({
	            method: "turn/completed",
	            params: {
	              threadId: pending.threadId,
	              turn: buildTurn(message.params.turnId, "interrupted")
	            }
	          });
	        }
	        send({ id: message.id, result: {} });
	        break;
	      }

	      default:
	        send({ id: message.id, error: { code: -32601, message: "Unsupported method: " + message.method } });
        break;
    }
  } catch (error) {
    send({ id: message.id, error: { code: -32000, message: error.message } });
  }
});
`;
  writeExecutable(scriptPath, source);

  // On Windows, npm global binaries are invoked via .cmd wrappers.
  // Create a codex.cmd so the fake binary is discoverable by spawn with shell: true.
  if (process.platform === "win32") {
    const cmdWrapper = `@echo off\r\nnode "%~dp0codex" %*\r\n`;
    fs.writeFileSync(path.join(binDir, "codex.cmd"), cmdWrapper, { encoding: "utf8" });
  }
}

export function buildEnv(binDir, codexHome = path.join(binDir, "codex-home")) {
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, "auth.json"), '{"auth_mode":"chatgpt"}');
  return {
    ...testEnv(),
    HOME: binDir,
    USERPROFILE: binDir,
    PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
    CODEX_HOME: codexHome,
    CODEX_COMPANION_BROKER_IDLE_MS: "30000",
    CODEX_COMPANION_CODEX_BIN: path.join(binDir, process.platform === "win32" ? "codex.cmd" : "codex")
  };
}

export async function shutdownTestBroker(cwd) {
  const broker = loadBrokerSession(cwd);
  if (broker?.pid && broker.endpoint) await sendBrokerShutdown(broker.endpoint);
}
