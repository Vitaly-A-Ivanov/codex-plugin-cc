import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readJsonFile } from "./fs.mjs";

const DEFAULT_ARGS = ["--extension"];
const TOKEN_ENV = "PLAYWRIGHT_MCP_EXTENSION_TOKEN";

export const BROWSER_DEVELOPER_INSTRUCTIONS = "A Playwright browser connected to the user's signed-in Chrome is available. Do not submit forms, send messages, buy, delete or change data in the browser unless the task explicitly asks for it.";

function settingsPath(env) {
  const home = env.HOME || (process.platform === "win32" && env.USERPROFILE) || os.homedir();
  return path.resolve(home, ".codex-companion", "settings.json");
}

function readSettings(file) {
  try {
    const settings = readJsonFile(file);
    return settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
  } catch {
    return {};
  }
}

function normalizeBrowserSettings(browser) {
  if (!browser || typeof browser.command !== "string" || typeof browser.tokenFile !== "string") {
    return null;
  }
  const args = browser.args ?? [...DEFAULT_ARGS];
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) {
    return null;
  }
  return { command: browser.command, args, tokenFile: browser.tokenFile };
}

export function loadBrowserSettings({ env = process.env } = {}) {
  return normalizeBrowserSettings(readSettings(settingsPath(env)).browser);
}

function isExecutableFile(command) {
  try {
    fs.accessSync(command, fs.constants.X_OK);
    return fs.statSync(command).isFile();
  } catch {
    return false;
  }
}

function readBrowserToken(tokenFile) {
  let fd;
  try {
    // Check permissions on the same file descriptor used to read the token.
    fd = fs.openSync(tokenFile, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600) {
      return null;
    }
    return fs.readFileSync(fd, "utf8").trim() || null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function inspectBrowser(settings) {
  if (!settings) {
    return { status: "disabled", config: null };
  }
  const { command, args = [...DEFAULT_ARGS], tokenFile } = settings;
  if (!isExecutableFile(command)) {
    return { status: "command missing", detail: "Use --browser-command with the path to an executable Playwright MCP file.", config: null };
  }
  const token = readBrowserToken(tokenFile);
  if (!token) {
    return { status: "token file problem", detail: "Use a readable, nonempty token file with permissions 0600.", config: null };
  }
  return { status: "configured", config: { "mcp_servers.playwright": {
    command,
    args,
    env: { [TOKEN_ENV]: token },
    // Jobs run with approval "never", which refuses any MCP call that needs approval.
    default_tools_approval_mode: "approve"
  } } };
}

export function buildBrowserThreadConfig(settings) {
  return inspectBrowser(settings).config;
}

export function getBrowserStatus({ env = process.env } = {}) {
  const { status, detail } = inspectBrowser(loadBrowserSettings({ env }));
  return { status, settingsPath: settingsPath(env), ...(detail ? { detail } : {}) };
}

export function updateBrowserSettings({ command, tokenFile, disable }, { cwd = process.cwd(), env = process.env } = {}) {
  if (!disable && command === undefined && tokenFile === undefined) {
    return null;
  }
  if (disable && (command !== undefined || tokenFile !== undefined)) {
    throw new Error("Use --disable-browser on its own when changing browser settings.");
  }

  const file = settingsPath(env);
  const settings = readSettings(file);
  if (disable) {
    settings.browser = null;
  } else {
    const previous = normalizeBrowserSettings(settings.browser);
    const args = previous?.args ?? DEFAULT_ARGS;
    command ??= previous?.command;
    tokenFile ??= previous?.tokenFile;
    if (!command?.trim() || !tokenFile?.trim()) {
      throw new Error("Provide both --browser-command and --browser-token-file to set up the browser.");
    }
    settings.browser = { command: path.resolve(cwd, command), args, tokenFile: path.resolve(cwd, tokenFile) };
  }

  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const pending = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(pending, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    fs.renameSync(pending, file);
  } finally {
    fs.rmSync(pending, { force: true });
  }
  return disable ? "Disabled the Playwright browser." : "Saved the Playwright browser settings.";
}

export async function runWithBrowser(runChat, onProgress, { noBrowser } = {}) {
  const config = noBrowser ? null : buildBrowserThreadConfig(loadBrowserSettings());
  if (!config) {
    return runChat({}, onProgress);
  }

  const token = config["mcp_servers.playwright"].env[TOKEN_ENV];
  // Codex diagnostics can echo MCP configuration in results or progress updates.
  function redact(value) {
    if (typeof value === "string") return value.replaceAll(token, "[redacted]");
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [redact(key), redact(entry)]));
    }
    return value;
  }

  try {
    return redact(await runChat(
      { config, developerInstructions: BROWSER_DEVELOPER_INSTRUCTIONS },
      onProgress && ((update) => onProgress(redact(update)))
    ));
  } catch (error) {
    if (!(error instanceof Error)) throw redact(error);
    error.message = redact(error.message);
    throw error;
  }
}
