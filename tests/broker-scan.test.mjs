import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { collectBrokerReport, parseBrokerProcesses, stopStaleBrokers } from "../plugins/codex/scripts/lib/broker-scan.mjs";
import { resolveStateDir } from "../plugins/codex/scripts/lib/state.mjs";
import { clearClaudeSessionEnv, makeTempDir } from "./helpers.mjs";

test.before(() => clearClaudeSessionEnv(process.env));

test("parseBrokerProcesses reads official and fork broker ages and folders", () => {
  const sample = `
    PID     ELAPSED COMMAND
    412 12-12:16:49 /opt/node /Users/test/.claude/plugins/cache/openai-codex/codex/1.0.6/scripts/app-server-broker.mjs serve --endpoint unix:/tmp/a.sock --cwd /Users/test/official work --pid-file /tmp/a.pid
    746       43:22 node /Users/test/Local Fork/plugins/codex/scripts/app-server-broker.mjs serve --cwd /Users/test/fork --endpoint unix:/tmp/b.sock
    747       43:21 /opt/codex app-server
    749       43:20 sh -c node /Users/test/fork/app-server-broker.mjs serve --cwd /tmp --endpoint unix:/tmp/not-a-broker.sock
  `;

  assert.deepEqual(parseBrokerProcesses(sample), [
    { pid: 412, elapsedSeconds: 1081009, cwd: "/Users/test/official work", endpoint: "unix:/tmp/a.sock" },
    { pid: 746, elapsedSeconds: 2602, cwd: "/Users/test/fork", endpoint: "unix:/tmp/b.sock" }
  ]);
});

test("setup --stop-stale skips a busy broker and sends SIGTERM only to the stale broker", () => {
  const brokers = [
    { pid: 412, elapsedSeconds: 1081009, cwd: "/Users/test/official work", endpoint: "unix:/tmp/a.sock" },
    { pid: 746, elapsedSeconds: 2602, cwd: "/Users/test/fork", endpoint: "unix:/tmp/b.sock" },
    { pid: 748, elapsedSeconds: 1799, cwd: "/Users/test/young", endpoint: "unix:/tmp/c.sock" }
  ];
  const signals = [];
  const result = stopStaleBrokers({
    idleMs: 1800000,
    isBusy: (broker) => broker.pid === 412,
    brokers,
    killProcess: (pid, signal) => signals.push([pid, signal])
  });

  assert.deepEqual(result, { stopped: [746], skipped: [412, 748] });
  assert.deepEqual(signals, [[746, "SIGTERM"]]);
});

test("setup checks both plugin state folders for live workers before stopping stale brokers", async (t) => {
  const root = makeTempDir();
  const liveWorker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const liveWorkerExit = once(liveWorker, "exit");
  t.after(async () => { liveWorker.kill(); await liveWorkerExit; });
  const deadWorker = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(deadWorker, "exit");
  const officialStateRoot = path.join(root, "official-state");
  const localCwd = path.join(root, "local-job");
  const officialCwd = path.join(root, "official-job");
  const orphanedCwd = path.join(root, "orphaned-job");
  for (const cwd of [localCwd, officialCwd, orphanedCwd]) fs.mkdirSync(cwd);
  const scopedData = path.join(root, "codex-data");
  const localStateDir = path.join(scopedData, "state", path.basename(resolveStateDir(localCwd)));
  const orphanedStateDir = path.join(scopedData, "state", path.basename(resolveStateDir(orphanedCwd)));
  process.env.CODEX_COMPANION_PLUGIN_DATA = scopedData;
  process.env.CLAUDE_PLUGIN_DATA = path.join(root, "sibling-data");
  t.after(() => clearClaudeSessionEnv(process.env));
  t.after(() => {
    fs.rmSync(localStateDir, { recursive: true, force: true });
    fs.rmSync(orphanedStateDir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const officialStateDir = path.join(officialStateRoot, path.basename(resolveStateDir(officialCwd)));
  for (const [dir, pid] of [[localStateDir, liveWorker.pid], [officialStateDir, liveWorker.pid], [orphanedStateDir, deadWorker.pid]]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ jobs: [{ status: "running", pid }] }));
  }
  const brokers = [localCwd, officialCwd, orphanedCwd].map((cwd, i) => ({
    pid: 401 + i,
    elapsedSeconds: 10000000,
    cwd,
    endpoint: `unix:${path.join(cwd, "broker.sock")}`
  }));
  const signals = [];
  const options = { brokers, officialStateRoot, killProcess: (pid, signal) => signals.push([pid, signal]) };

  assert.equal(collectBrokerReport(options).staleBrokers, null);
  assert.deepEqual(signals, []);
  assert.deepEqual(collectBrokerReport({ ...options, stopStale: true }).staleBrokers, {
    stopped: [403],
    skipped: [401, 402]
  });
  assert.deepEqual(signals, [[403, "SIGTERM"]]);

  // An older in-app job may carry only the marker in its saved request.
  fs.writeFileSync(path.join(localStateDir, "state.json"), JSON.stringify({
    jobs: [{ status: "running", pid: liveWorker.pid, request: { inApp: true } }]
  }));
  assert.deepEqual(collectBrokerReport({ ...options, stopStale: true }).staleBrokers, {
    stopped: [401, 403],
    skipped: [402]
  });
});
