import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { CodexAppServerClient } from "../plugins/codex/scripts/lib/app-server.mjs";
import { createBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-endpoint.mjs";
import { spawnBrokerProcess, waitForBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";

const brokerScript = fileURLToPath(new URL("../plugins/codex/scripts/app-server-broker.mjs", import.meta.url));
const companion = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));

async function startBroker(t, behavior) {
  const cwd = makeTempDir("cxc-sub-");
  installFakeCodex(cwd, behavior);
  const stateFile = path.join(cwd, "fake-codex-state.json");
  const endpoint = createBrokerEndpoint(cwd);
  const env = { ...buildEnv(cwd), CODEX_COMPANION_APP_SERVER_ENDPOINT: endpoint };
  const child = spawnBrokerProcess({
    scriptPath: brokerScript, cwd, endpoint, env,
    pidFile: path.join(cwd, "broker.pid"), logFile: path.join(cwd, "broker.log")
  });
  child.ref();
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  assert.ok(await waitForBrokerEndpoint(endpoint));
  return {
    cwd, env,
    connect: () => CodexAppServerClient.connect(cwd, { brokerEndpoint: endpoint }),
    state: () => JSON.parse(fs.readFileSync(stateFile, "utf8")),
    releaseUnsubscribe: () => fs.writeFileSync(stateFile + ".release", "")
  };
}

async function waitForUnsubscribes(state, threadIds) {
  const expected = [...threadIds].sort();
  const deadline = Date.now() + 3000;
  let actual;
  do {
    actual = [...(state().unsubscribeRequests ?? [])].sort();
    if (JSON.stringify(actual) === JSON.stringify(expected)) return;
    await delay(20);
  } while (Date.now() < deadline);
  assert.deepEqual(actual, expected);
}

test("closing a finished task releases the task thread and its subagents", async (t) => {
  const { cwd, env, state } = await startBroker(t, "with-subagent");
  const task = run(process.execPath, [companion, "task", "--no-browser", "check the design"], { cwd, env });
  assert.equal(task.status, 0, task.stderr);
  const ids = state().threads.map((thread) => thread.id);
  assert.equal(ids.length, 2);
  await waitForUnsubscribes(state, ids);
});

test("a shared thread and its subagents stay subscribed until the last socket closes", async (t) => {
  const { connect, cwd, state } = await startBroker(t, "with-subagent");
  const first = await connect();
  const second = await connect();
  try {
    const { thread } = await first.request("thread/start", { cwd });
    const completed = new Promise((resolve) => {
      first.setNotificationHandler(({ method, params }) => {
        if (method === "turn/completed" && params.threadId === thread.id) resolve();
      });
    });
    await first.request("turn/start", { threadId: thread.id, input: [{ type: "text", text: "check the design" }] });
    await completed;
    await second.request("thread/resume", { threadId: thread.id });
    const ids = state().threads.map((entry) => entry.id);
    assert.equal(ids.length, 2);
    await first.close();

    // This upstream reply also gives any premature unsubscribe a chance to arrive.
    await second.request("thread/list", {});
    assert.deepEqual(state().unsubscribeRequests ?? [], []);
    await second.close();
    await waitForUnsubscribes(state, ids);
  } finally {
    await first.close();
    await second.close();
  }
});

test("a resume waits for an in-flight unsubscribe and ends subscribed", async (t) => {
  const { connect, cwd, state, releaseUnsubscribe } = await startBroker(t, "subscription-race");
  const first = await connect();
  const second = await connect();
  try {
    const { thread } = await first.request("thread/start", { cwd });
    await first.close();
    await waitForUnsubscribes(state, [thread.id]);

    const resume = second.request("thread/resume", { threadId: thread.id });
    // Unsubscribe stays in flight until the test releases the fake server's reply.
    await delay(100);
    releaseUnsubscribe();
    await resume;
    assert.deepEqual(state().subscriptionEvents, ["unsubscribe", "resume"]);
    assert.deepEqual(state().subscribedThreads, [thread.id]);

    await second.close();
    await waitForUnsubscribes(state, [thread.id, thread.id]);
  } finally {
    releaseUnsubscribe();
    await first.close();
    await second.close();
  }
});

test("closing a review socket releases its detached review and parent threads", async (t) => {
  const { connect, cwd, state } = await startBroker(t);
  const client = await connect();
  try {
    const { thread } = await client.request("thread/start", { cwd });
    const { reviewThreadId } = await client.request("review/start", {
      threadId: thread.id, target: { type: "uncommittedChanges" }, delivery: "detached"
    });
    assert.notEqual(reviewThreadId, thread.id);
    await client.close();
    await waitForUnsubscribes(state, [thread.id, reviewThreadId]);
  } finally {
    await client.close();
  }
});
