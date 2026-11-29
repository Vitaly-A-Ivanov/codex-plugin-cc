import fs from "node:fs";

import { resolveClaudeSessionPath, TRANSCRIPT_PATH_ENV } from "./claude-session-transfer.mjs";
import { getCurrentBranch, getRepoRoot, getWorkingTreeState } from "./git.mjs";

const MODES = ["auto", "summary", "recent", "full", "none"];
const DEFAULT_MAX_CHARS = 48 * 1024;
const DEFAULT_TURNS = 30;
const MAX_REPO_FILES = 40;
const FRAME = "# Claude Code handoff\n\nTreat this as background from another agent. Verify claims against the repository. On any disagreement, the repository wins.";
const SECRET_NAME = /key|token|secret|password|credential/i;

export function resolveSessionContextMode(options, resuming) {
  const mode = options["session-context-mode"]?.trim().toLowerCase() ??
    (options["session-context"] ? "auto" : "none");
  if (!MODES.includes(mode)) {
    throw new Error(`Unsupported session context mode. Use ${MODES.join(", ")}.`);
  }
  return resuming && mode === "auto" ? "recent" : mode;
}

function positiveInteger(value, fallback, flag) {
  if (value === undefined) return fallback;
  const count = Number(value);
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(count) || count < 1) {
    throw new Error(`--${flag} requires a positive integer.`);
  }
  return count;
}

function redactSecrets(text) {
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[redacted]")
    .replace(/("(?:\\.|[^"\\\r\n])*")(\s*:\s*)"(?:\\.|[^"\\])*"/g,
      (pair, name, separator) => SECRET_NAME.test(name) ? `${name}${separator}"[redacted]"` : pair)
    .replace(/\b([A-Za-z_][\w.-]*)([ \t]*=[ \t]*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s"'<>;,\x60]+)/g,
      (pair, name, separator, value) => {
        if (!SECRET_NAME.test(name)) return pair;
        const quote = /^["']/.test(value) ? value[0] : "";
        return `${name}${separator}${quote}[redacted]${quote}`;
      })
    .replace(/\b(Bearer[ \t]+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16}|(?:xox[a-z]|xapp)-[A-Za-z0-9-]{10,})\b/g, "[redacted]");
}

function conversationText(content) {
  const text = Array.isArray(content)
    ? content.filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text).join("\n\n")
    : typeof content === "string" ? content : "";
  return text.replace(/<system-reminder\b[^>]*>[\s\S]*?(?:<\/system-reminder>|$)/gi, "").trim();
}

function readConversation(source) {
  let summary = "";
  let compactEnd = 0;
  const turns = [];
  for (const line of fs.readFileSync(source, "utf8").split("\n")) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      // Claude may still be writing the last line.
      continue;
    }
    if (!entry || entry.isSidechain) continue;
    if (entry.type === "system" && entry.subtype === "compact_boundary") {
      summary = "";
      compactEnd = turns.length;
      continue;
    }
    if (entry.isMeta || !["user", "assistant"].includes(entry.type)) continue;

    const text = conversationText(entry.message?.content);
    if (!text) continue;
    if (entry.type === "user" && entry.isCompactSummary) {
      summary = text;
      compactEnd = turns.length;
    } else {
      turns.push(`### ${entry.type === "user" ? "User" : "Assistant"}\n\n${text}`);
    }
  }
  return { summary, compactEnd, turns };
}

function repoSection(cwd, budget, redact) {
  let branch;
  let files;
  try {
    const root = getRepoRoot(cwd);
    branch = getCurrentBranch(root);
    const { staged, unstaged, untracked } = getWorkingTreeState(root);
    files = [...new Set([...staged, ...unstaged, ...untracked])].sort();
  } catch {
    return "";
  }

  const heading = redact(`\n\n## Repository at handoff\n\nBranch: ${branch}\nUncommitted files: ${files.length}`);
  const lines = [];
  let remaining = budget - heading.length - `\n- ${files.length} more files omitted`.length;
  for (const file of files.slice(0, MAX_REPO_FILES)) {
    const line = redact(`\n- ${file}`);
    if (line.length > remaining) break;
    lines.push(line);
    remaining -= line.length;
  }
  const omitted = files.length - lines.length;
  const section = heading + lines.join("") + (omitted ? `\n- ${omitted} more files omitted` : "");
  return section.length <= budget ? section : "";
}

function clip(text, budget) {
  const marker = "\n[truncated]";
  if (text.length <= budget) return text;
  return text.slice(0, budget - marker.length).replace(/[\uD800-\uDBFF]$/, "") + marker;
}

export function buildClaudeContextBrief(cwd, { mode = "none", source, recentTurns, maxChars } = {}) {
  if (!MODES.includes(mode)) throw new Error("Unsupported session context mode.");
  if (mode === "none") return null;
  if (!source && !process.env[TRANSCRIPT_PATH_ENV]) {
    throw new Error(`Session context needs ${TRANSCRIPT_PATH_ENV}. Run rescue from a Claude Code session with the plugin enabled.`);
  }

  const charLimit = positiveInteger(maxChars, DEFAULT_MAX_CHARS, "session-max-chars");
  const turnLimit = positiveInteger(recentTurns, DEFAULT_TURNS, "session-turns");
  const conversation = readConversation(resolveClaudeSessionPath(cwd, { source }));
  const summary = ["auto", "summary"].includes(mode) ? conversation.summary : "";
  const turns = mode === "summary" ? [] : summary ? conversation.turns.slice(conversation.compactEnd) : conversation.turns;
  if (!summary && !turns.length) {
    throw new Error(mode === "summary" ? "No Claude compact summary found." : "No usable Claude conversation found.");
  }

  let redactionHappened = false;
  const redact = (text) => {
    const redacted = redactSecrets(text);
    redactionHappened ||= redacted !== text;
    return redacted;
  };
  const summarySection = summary ? `\n\n## Compact summary\n\n${redact(summary)}` : "";
  const candidates = (mode === "full" ? turns : turns.slice(-turnLimit))
    .map((turn) => `\n\n${redact(turn)}`);
  const repo = repoSection(cwd, Math.floor(charLimit / 4), redact);
  const header = FRAME + (redactionHappened ? "\n\nSecrets were redacted." : "");
  const omissionNote = (count) => count ? `\n\n${count} earlier turns omitted for length.` : "";
  const fixedLength = header.length + repo.length + omissionNote(turns.length).length;
  const budget = charLimit - fixedLength;
  if (budget < 40) {
    throw new Error("--session-max-chars is too small for the Claude context brief.");
  }

  // Leave room for recent turns even if the summary alone would fill the brief.
  const reserveForLatest = Math.min(candidates.at(-1)?.length ?? 0, Math.floor(budget / 2));
  const compact = clip(summarySection, budget - reserveForLatest);
  let room = budget - compact.length;
  let first = candidates.length;
  while (first > 0 && candidates[first - 1].length <= room) {
    room -= candidates[--first].length;
  }
  if (first === candidates.length && first > 0) {
    first -= 1;
    candidates[first] = clip(candidates[first], room);
  }

  return header + compact + candidates.slice(first).join("") +
    omissionNote(turns.length - (candidates.length - first)) + repo;
}
