import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  BROWSER_DEVELOPER_INSTRUCTIONS,
  buildBrowserThreadConfig,
  loadBrowserSettings
} from "../plugins/codex/scripts/lib/browser-mcp.mjs";
import { makeTempDir, writeExecutable } from "./helpers.mjs";

const TOKEN = "tok-SECRET-123";

test("browser settings use the home folder and default to extension mode", (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const options = { env: { HOME: dir, USERPROFILE: dir, CLAUDE_PLUGIN_DATA: path.join(dir, "plugin-data") } };
  const command = path.join(dir, "playwright mcp");
  const tokenFile = path.join(dir, "browser-token");
  writeExecutable(command, "#!/bin/sh\nexit 1\n");
  fs.writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });

  assert.equal(loadBrowserSettings(options), null);
  assert.equal(buildBrowserThreadConfig(null), null);
  const settingsDir = path.join(dir, ".codex-companion");
  fs.mkdirSync(settingsDir);
  fs.writeFileSync(path.join(settingsDir, "settings.json"), JSON.stringify({ browser: { command, tokenFile } }));

  const settings = loadBrowserSettings(options);
  assert.deepEqual(settings, { command, args: ["--extension"], tokenFile });
  const config = buildBrowserThreadConfig(settings);
  assert.deepEqual(Object.keys(config), ["mcp_servers.playwright"]);
  const browser = config["mcp_servers.playwright"];
  assert.equal(browser.command, command);
  assert.deepEqual(browser.args, ["--extension"]);
  assert.equal(browser.default_tools_approval_mode, "approve", "Jobs run with approval never, so browser tools must be pre-approved.");
  assert.deepEqual(Object.keys(browser.env), ["PLAYWRIGHT_MCP_EXTENSION_TOKEN"]);
  assert.ok(browser.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN === TOKEN, "The MCP must receive the token from the file.");
  assert.equal(BROWSER_DEVELOPER_INSTRUCTIONS, "A Playwright browser connected to the user's signed-in Chrome is available. Do not submit forms, send messages, buy, delete or change data in the browser unless the task explicitly asks for it.");

  fs.chmodSync(tokenFile, 0o644);
  assert.ok(buildBrowserThreadConfig(settings) === null, "Reject a token file with mode 0644.");
  fs.unlinkSync(tokenFile);
  assert.ok(buildBrowserThreadConfig(settings) === null, "Reject a missing token file.");
});
