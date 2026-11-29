import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isRunningBrokerJob } from "./broker-activity.mjs";
import { getBrokerIdleMs, loadBrokerSession } from "./broker-lifecycle.mjs";
import { resolveStateDir } from "./state.mjs";

function elapsedSeconds(value) {
  const parts = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(value);
  if (!parts) return null;
  const [, days = 0, hours = 0, minutes, seconds] = parts;
  return Number(days) * 86400 + Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

function optionValue(args, name) {
  // ps shows argv separated by spaces, including any spaces inside a path.
  const value = new RegExp(`(?:^|\\s)--${name}(?:=|\\s+)(.+?)(?=\\s+--[\\w-]+(?:[=\\s]|$)|$)`).exec(args)?.[1];
  return value?.trim().replace(/^("|')(.*)\1$/, "$2") || null;
}

export function parseBrokerProcesses(psOutput) {
  const brokers = [];
  for (const line of psOutput.split(/\r?\n/)) {
    const fields = /^\s*(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!fields) continue;
    const [, pid, elapsed, command] = fields;
    const broker = /^(?:\S*[/\\])?node(?:js)?\s+["']?(?:(?!-).+[/\\])?app-server-broker\.mjs["']?\s+serve(?:\s+(--.*))?\s*$/.exec(command);
    const age = elapsedSeconds(elapsed);
    if (!broker || age === null || Number(pid) <= 0) continue;
    const args = broker[1] ?? "";
    brokers.push({
      pid: Number(pid),
      elapsedSeconds: age,
      cwd: optionValue(args, "cwd"),
      endpoint: optionValue(args, "endpoint")
    });
  }
  return brokers;
}

export function listRunningBrokers() {
  const result = spawnSync("ps", ["-eo", "pid,etime,command"], { encoding: "utf8" });
  return result.status === 0 ? parseBrokerProcesses(result.stdout) : [];
}

export function stopStaleBrokers({ idleMs, isBusy, brokers = listRunningBrokers(), killProcess = process.kill }) {
  const stopped = [];
  const skipped = [];
  for (const broker of brokers) {
    if (broker.elapsedSeconds * 1000 < idleMs || isBusy(broker)) {
      skipped.push(broker.pid);
      continue;
    }
    try {
      killProcess(broker.pid, "SIGTERM");
      stopped.push(broker.pid);
    } catch {
      skipped.push(broker.pid);
    }
  }
  return { stopped, skipped };
}

function hasRunningJobs(stateFile) {
  try {
    const { jobs } = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return !Array.isArray(jobs) || jobs.some(isRunningBrokerJob);
  } catch (error) {
    // Keep the broker if its state exists but cannot be read safely.
    return error.code !== "ENOENT";
  }
}

function isBrokerBusy({ cwd }, officialStateRoot) {
  if (!cwd || !path.isAbsolute(cwd)) return true;
  const stateDir = resolveStateDir(cwd);
  const officialStateDir = path.join(officialStateRoot, path.basename(stateDir));
  return [stateDir, officialStateDir].some((dir) => hasRunningJobs(path.join(dir, "state.json")));
}

export function collectBrokerReport({
  stopStale = false,
  brokers = listRunningBrokers(),
  killProcess = process.kill,
  officialStateRoot = path.join(os.homedir(), ".claude", "plugins", "data", "codex-openai-codex", "state")
} = {}) {
  const staleBrokers = stopStale
    ? stopStaleBrokers({ idleMs: getBrokerIdleMs(), isBusy: (broker) => isBrokerBusy(broker, officialStateRoot), brokers, killProcess })
    : null;
  const reportedBrokers = brokers.map((broker) => {
    const session = broker.cwd ? loadBrokerSession(broker.cwd) : null;
    const codexVersion = session?.pid === broker.pid && session.endpoint === broker.endpoint
      ? session.codexVersion ?? null
      : null;
    return { ...broker, codexVersion };
  });
  return { brokers: reportedBrokers, staleBrokers };
}
