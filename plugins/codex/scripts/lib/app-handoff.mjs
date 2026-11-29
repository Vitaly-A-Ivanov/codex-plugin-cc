import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { codexChildEnv } from "./codex-binary.mjs";

const DEFAULT_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const DEFAULT_POLL_MS = 2000;
const MAX_LINK_LENGTH = 6000;

export function buildNewThreadLink(prompt, marker) {
  return "codex://threads/new?prompt=" + encodeURIComponent(prompt + "\n\n" + marker);
}

export function openLink(url, { env = process.env } = {}) {
  const command = env.CODEX_COMPANION_OPEN_COMMAND || "open";
  const result = spawnSync(command, [url], {
    env: codexChildEnv(env),
    shell: false,
    stdio: "ignore",
    windowsHide: true
  });
  if (result.status !== 0) {
    const reason = result.error?.code ?? result.signal ?? `exit code ${result.status}`;
    throw new Error(`Could not open the Codex app (${reason}).`);
  }
}

function listEntries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return [];
    }
    throw error;
  }
}

function* readRecords(file) {
  let contents;
  try {
    contents = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      return;
    }
    throw error;
  }

  for (const line of contents.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    try {
      yield JSON.parse(line);
    } catch {
      // The app can still be writing the last line.
    }
  }
}

function matchAppChat(file, marker) {
  const records = readRecords(file);
  const { value: meta } = records.next();
  const session = meta?.payload;
  if (meta?.type !== "session_meta" || session?.originator !== "Codex Desktop" ||
      typeof session.id !== "string" || typeof session.cwd !== "string") {
    return null;
  }

  for (const record of records) {
    const item = record?.payload;
    if (record?.type === "response_item" && item?.type === "message" && item.role === "user") {
      const texts = Array.isArray(item.content)
        ? item.content.filter((part) => part?.type === "input_text" && typeof part.text === "string").map((part) => part.text)
        : [];
      // The app injects AGENTS.md instructions and <...> context as user messages before the real prompt.
      if (texts.length > 0 && texts.every(isInjectedContext)) {
        continue;
      }
      const hasMarker = texts.some((text) => text.includes(marker));
      return hasMarker ? { path: file, threadId: session.id, cwd: session.cwd } : null;
    }
  }
  return null;
}

function isInjectedContext(text) {
  const start = text.trimStart();
  return start.startsWith("# AGENTS.md instructions") || start.startsWith("<");
}

export function findAppChat({ sessionsDir, marker, sinceMs }) {
  let dirs = [sessionsDir];
  for (const datePart of [/^\d{4}$/, /^\d{2}$/, /^\d{2}$/]) {
    dirs = dirs.flatMap((dir) => listEntries(dir)
      .filter((entry) => entry.isDirectory() && datePart.test(entry.name))
      .map((entry) => path.join(dir, entry.name)));
  }

  for (const dir of dirs) {
    for (const entry of listEntries(dir)) {
      if (!entry.isFile() || !/^rollout-.*\.jsonl$/.test(entry.name)) {
        continue;
      }
      const file = path.join(dir, entry.name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat || stat.mtimeMs <= sinceMs || (stat.birthtimeMs > 0 && stat.birthtimeMs <= sinceMs)) {
        continue;
      }
      const chat = matchAppChat(file, marker);
      if (chat) {
        return chat;
      }
    }
  }
  return null;
}

export async function waitForAppChat({
  sessionsDir,
  marker,
  sinceMs,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  pollMs = DEFAULT_POLL_MS
}) {
  const deadline = Date.now() + timeoutMs;
  let chat = null;
  while (true) {
    chat ??= findAppChat({ sessionsDir, marker, sinceMs });
    if (chat) {
      for (const record of readRecords(chat.path)) {
        if (record?.type === "event_msg" && record.payload?.type === "task_complete") {
          const { last_agent_message } = record.payload;
          return {
            threadId: chat.threadId,
            cwd: chat.cwd,
            finalMessage: typeof last_agent_message === "string" ? last_agent_message : "",
            status: "completed"
          };
        }
      }
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return { threadId: chat?.threadId ?? null, cwd: chat?.cwd ?? null, finalMessage: "", status: "timeout" };
    }
    await delay(Math.min(pollMs, remainingMs));
  }
}

export function runAppHandoff({ prompt, jobId }) {
  const sessionsDir = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
  const marker = `[codex-companion:${jobId}]`;
  let url = buildNewThreadLink(prompt, marker);
  if (url.length > MAX_LINK_LENGTH) {
    const handoffDir = path.resolve(process.env.HOME || os.homedir(), ".codex-companion", "handoff");
    fs.mkdirSync(handoffDir, { recursive: true, mode: 0o700 });
    const file = path.join(handoffDir, `${jobId}.md`);
    fs.writeFileSync(file, prompt, { mode: 0o600, flag: "wx" });
    url = buildNewThreadLink(`Read and follow ${file}`, marker);
  }
  const sinceMs = Date.now();
  openLink(url);
  return waitForAppChat({ sessionsDir, marker, sinceMs });
}
