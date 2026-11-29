#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";

import { terminateProcessTree } from "./lib/process.mjs";
import { BROKER_ENDPOINT_ENV } from "./lib/app-server.mjs";
import {
  clearBrokerSession,
  LOG_FILE_ENV,
  loadBrokerSession,
  PID_FILE_ENV,
  sendBrokerShutdown,
  teardownBrokerSession
} from "./lib/broker-lifecycle.mjs";
import { isRunningBrokerJob } from "./lib/broker-activity.mjs";
import { HOST_PLUGIN_DATA_ENV, listJobs, PLUGIN_DATA_ENV, resolveStateFile, updateState } from "./lib/state.mjs";
import { TRANSCRIPT_PATH_ENV } from "./lib/claude-session-transfer.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

import { isBackgroundJob, SESSION_ID_ENV } from "./lib/tracked-jobs.mjs";

function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'\"'\"'`)}'`;
}

function updateEnvFile(values, legacyExport) {
  const envFile = process.env.CLAUDE_ENV_FILE;
  if (!envFile) {
    return;
  }
  let current = "";
  try {
    current = fs.readFileSync(envFile, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const exports = new Map(values.map(([name, value]) => [
    name,
    value == null || value === "" ? null : `export ${name}=${shellEscape(value)}\n`
  ]));
  // The session file is shared. Only remove the old export matching this plugin's data path.
  const lines = current.split(/(?<=\n)/).filter((line) => line.replace(/\r?\n$/, "") !== legacyExport);
  const seen = new Set();
  // Keep the last assignment when the hook has no new value for a setting.
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const name = /^[ \t]*export[ \t]+([A-Za-z_][A-Za-z0-9_]*)=/.exec(lines[index])?.[1];
    if (!exports.has(name)) continue;
    lines[index] = seen.has(name) ? "" : exports.get(name) ?? lines[index];
    seen.add(name);
  }

  let next = lines.join("");
  for (const [name, line] of exports) {
    if (!line || seen.has(name)) continue;
    if (next && !next.endsWith("\n")) next += "\n";
    next += line;
  }
  if (next !== current) {
    fs.writeFileSync(envFile, next, "utf8");
  }
}

function cleanupSessionJobs(cwd, sessionId) {
  if (!cwd || !sessionId) {
    return;
  }

  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const stateFile = resolveStateFile(workspaceRoot);
  if (!fs.existsSync(stateFile)) {
    return;
  }

  updateState(workspaceRoot, (state) => {
    for (const job of state.jobs) {
      if (job.sessionId !== sessionId || isBackgroundJob(job) || (job.status !== "queued" && job.status !== "running")) {
        continue;
      }
      try {
        terminateProcessTree(job.pid ?? Number.NaN);
      } catch {
        // Ignore teardown failures during session shutdown.
      }
    }
    // Keep the records needed to merge or discard worktrees in later sessions.
    state.jobs = state.jobs.filter((job) => job.sessionId !== sessionId || isBackgroundJob(job) || job.worktree);
  });
}

function handleSessionStart(input) {
  const pluginDataDir = process.env[HOST_PLUGIN_DATA_ENV];
  updateEnvFile([
    [SESSION_ID_ENV, input.session_id],
    [TRANSCRIPT_PATH_ENV, input.transcript_path],
    [PLUGIN_DATA_ENV, pluginDataDir]
  ], pluginDataDir ? `export ${HOST_PLUGIN_DATA_ENV}=${shellEscape(pluginDataDir)}` : null);
}

async function handleSessionEnd(input) {
  const cwd = input.cwd || process.cwd();
  const brokerSession =
    loadBrokerSession(cwd) ??
    (process.env[BROKER_ENDPOINT_ENV]
      ? {
          endpoint: process.env[BROKER_ENDPOINT_ENV],
          pidFile: process.env[PID_FILE_ENV] ?? null,
          logFile: process.env[LOG_FILE_ENV] ?? null
        }
      : null);
  cleanupSessionJobs(cwd, input.session_id || process.env[SESSION_ID_ENV]);
  // A surviving worker may still be preparing to connect to the broker.
  if (!brokerSession?.endpoint || listJobs(cwd).some((job) =>
    isRunningBrokerJob(job) || (job.status === "queued" && isBackgroundJob(job) && !job.request.inApp)
  )) return;

  if (await sendBrokerShutdown(brokerSession.endpoint)) {
    if (loadBrokerSession(cwd)?.endpoint === brokerSession.endpoint) clearBrokerSession(cwd);
    teardownBrokerSession(brokerSession);
  }
}

async function main() {
  const input = readHookInput();
  const eventName = process.argv[2] ?? input.hook_event_name ?? "";

  if (eventName === "SessionStart") {
    handleSessionStart(input);
    return;
  }

  if (eventName === "SessionEnd") {
    await handleSessionEnd(input);
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
