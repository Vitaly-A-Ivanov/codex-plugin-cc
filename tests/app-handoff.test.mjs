import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { makeTempDir } from "./helpers.mjs";
import { buildNewThreadLink, findAppChat, waitForAppChat } from "../plugins/codex/scripts/lib/app-handoff.mjs";

const marker = "[codex-companion:j1]";
const cwd = "/app-project";

function makeSessionsDir(t) {
  const sessionsDir = makeTempDir();
  t.after(() => fs.rmSync(sessionsDir, { recursive: true, force: true }));
  return sessionsDir;
}

function writeChat(sessionsDir, id, { originator = "Codex Desktop", prompts = [marker] } = {}) {
  const day = path.join(sessionsDir, "2026", "11", "29");
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, `rollout-${id}.jsonl`);
  const records = [
    { type: "session_meta", payload: { originator, cwd, id } },
    ...prompts.map((text) => ({
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text }] }
    }))
  ];
  fs.writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
  return file;
}

test("new app thread link preserves the prompt and marker", () => {
  const url = new URL(buildNewThreadLink("a b&c", "[codex-companion:j1]"));
  assert.equal(`${url.protocol}//${url.host}${url.pathname}`, "codex://threads/new");
  assert.equal(url.searchParams.get("prompt"), "a b&c\n\n[codex-companion:j1]");
});

test("findAppChat matches only a new Desktop chat with the marker in its first user message", (t) => {
  const sessionsDir = makeSessionsDir(t);
  const sinceMs = Date.now() - 1000;
  const old = writeChat(sessionsDir, "older");
  const oldTime = new Date(sinceMs - 1000);
  fs.utimesSync(old, oldTime, oldTime);
  writeChat(sessionsDir, "claude", { originator: "Claude Code" });
  writeChat(sessionsDir, "unrelated", { prompts: ["Another task"] });
  writeChat(sessionsDir, "later-marker", { prompts: ["Another task", marker] });

  const query = { sessionsDir, marker, sinceMs };
  assert.equal(findAppChat(query), null);
  const file = writeChat(sessionsDir, "right", { prompts: [`a b&c\n\n${marker}`] });
  assert.deepEqual(findAppChat(query), { path: file, threadId: "right", cwd });
});

test("findAppChat skips the app's injected instructions before the user's prompt", (t) => {
  const sessionsDir = makeSessionsDir(t);
  const sinceMs = Date.now() - 1000;
  const query = { sessionsDir, marker, sinceMs };
  writeChat(sessionsDir, "injected-then-other", {
    prompts: ["# AGENTS.md instructions for /app-project\n\n<INSTRUCTIONS>x</INSTRUCTIONS>", "Another task", marker]
  });
  assert.equal(findAppChat(query), null);

  const file = writeChat(sessionsDir, "real-app-chat", {
    prompts: [
      "# AGENTS.md instructions for /app-project\n\n<INSTRUCTIONS>x</INSTRUCTIONS>",
      "<environment_context>\n  <cwd>/app-project</cwd>\n</environment_context>",
      `do the thing\n\n${marker}`
    ]
  });
  assert.deepEqual(findAppChat(query), { path: file, threadId: "real-app-chat", cwd });
});

test("findAppChat ignores a chat created before the link even if it was modified later", (t) => {
  const sessionsDir = makeSessionsDir(t);
  const file = writeChat(sessionsDir, "older");
  const sinceMs = Date.now() + 1000;
  const later = new Date(sinceMs + 1000);
  fs.utimesSync(file, later, later);

  assert.equal(findAppChat({ sessionsDir, marker, sinceMs }), null);
});

test("waitForAppChat returns the final message appended to the matched session", async (t) => {
  const sessionsDir = makeSessionsDir(t);
  const sinceMs = Date.now() - 1000;
  const file = writeChat(sessionsDir, "right");
  const completion = {
    type: "event_msg",
    payload: { type: "task_complete", last_agent_message: "Finished in the app." }
  };
  const append = delay(300).then(() => fs.appendFileSync(file, `${JSON.stringify(completion)}\n`));
  const [result] = await Promise.all([
    waitForAppChat({ sessionsDir, marker, sinceMs, timeoutMs: 3000, pollMs: 25 }),
    append
  ]);
  assert.deepEqual(result, { threadId: "right", cwd, finalMessage: "Finished in the app.", status: "completed" });
});

test("waitForAppChat times out when the matched chat does not finish", async (t) => {
  const sessionsDir = makeSessionsDir(t);
  const sinceMs = Date.now() - 1000;
  writeChat(sessionsDir, "right");

  const result = await waitForAppChat({ sessionsDir, marker, sinceMs, timeoutMs: 500, pollMs: 25 });
  assert.deepEqual(result, { threadId: "right", cwd, finalMessage: "", status: "timeout" });
});
