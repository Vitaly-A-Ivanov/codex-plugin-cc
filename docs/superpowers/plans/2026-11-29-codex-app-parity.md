# Codex App Parity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When Claude starts Codex through this plugin, Codex runs with the same permissions, model, effort, Codex program and tools as the Codex app, plus a browser in the user's signed-in Chrome and an opt-in hand-off to the app.

**Architecture:** Keep the plugin's app-server client, broker and job tracking. Stop overriding Codex's config (sandbox, approval), choose the newest Codex program, strip API-key variables and refuse non-ChatGPT sign-in, add a Playwright MCP server to every chat through `thread/start`'s per-chat `config`, give brokers an idle shutdown, and add an `--in-app` job type that opens `codex://threads/new?prompt=…` and follows the app chat's session file.

**Tech Stack:** Node.js ES modules (no new runtime dependencies), `node --test`, Codex app-server JSON-RPC, Playwright MCP (installed separately, pinned).

**Spec:** `docs/superpowers/specs/2026-11-29-codex-app-parity-design.md`

**Who builds:** each task is a Codex brief. Claude starts Codex with
`env -u OPENAI_API_KEY -u CODEX_API_KEY -u CODEX_ACCESS_TOKEN codex exec -s danger-full-access -C /Users/vitalijs/code/codex-plugin-cc -m <newest Sol, looked up when delegating> -c model_reasoning_effort=high "<brief>" < /dev/null`.
Codex writes the code, runs `npm test` and commits locally on `vitaliy/codex-app-parity`. Claude reviews the diff and reruns `npm test`. Tasks 1 and 8 are Claude's, with the user's go-ahead where marked.

## Global Constraints

- Node `>=18.18.0` (package.json `engines`); no new entries in `dependencies`.
- `npm test` (`node --test tests/*.test.mjs`) passes after every task.
- New logic goes in new modules under `plugins/codex/scripts/lib/`; each new file under 300 lines, 500 at most. Do not refactor unrelated code in `codex-companion.mjs`.
- Every Codex process the plugin starts has `OPENAI_API_KEY`, `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN` removed from its environment.
- Tests must never start the real Codex: `buildEnv()` pins the fake Codex through `CODEX_COMPANION_CODEX_BIN`.
- Reviews and `--read-only` tasks run with sandbox `read-only`; all other tasks leave sandbox and approval unset (`null`).
- User-facing text in plain English. Never print the browser token or any `auth.json` token.
- Commit messages: plain, no AI attribution lines. Never push.
- Briefs forbid pushing, contacting live services, and reading any `.env` file.

## Review Focus

1. **A broker with a long turn in progress and no new socket traffic** must not idle-shut down; the user expects a 40-minute Codex job to finish. Test in Task 5.
2. **`auth.json` missing, unreadable, or with `auth_mode` `apikey`** must refuse the job with a clear message, not crash or run. Test in Task 2.
3. **Prerelease versions** (`0.171.0-alpha.13.2` vs `0.170.0`) must pick the higher one (0.171 alpha); a binary that fails `--version` is skipped, not fatal. Test in Task 2.
4. **The browser token** must not appear in stdout, job logs, job JSON or `status`/`result` output. Test in Task 6.
5. **`--in-app` with older or unrelated app chats** in `~/.codex/sessions` must only match a chat created after the link was opened whose first user message contains the job's marker. Test in Task 7.

---

### Task 1: Check that `codex://threads/<id>` opens a plugin chat (Claude, no code)

**Files:** none.

- [ ] **Step 1:** Run one tiny job through the installed plugin, which is read-only without `--write` (`node <installed plugin>/scripts/codex-companion.mjs task --json "Reply with exactly: OK"` from a scratch folder, key variables unset), and note its thread ID. This makes a chat tagged as a plugin chat, which is what the link must open.
- [ ] **Step 2:** `open "codex://threads/<id>"` and look at the Codex app (screenshot with computer use, or ask the user).
- [ ] **Step 3:** Record the result in this plan: `LINK_STYLE = app-link` if the chat opened, otherwise `LINK_STYLE = resume-command`. Task 3 uses it.

Result (29 Nov): `LINK_STYLE = app-link`. `codex://threads/<id>` opened the plugin chat in the Codex app. While the plugin's broker was still running, the app showed "This is open in another app" with Retry and Branch chat; Task 5's idle shutdown releases it. Task 3's result line should add: `(If the app says it is open in another app, wait for the job to finish or use Branch chat.)`

### Task 2: Codex program choice, clean environment, sign-in check

**Files:**
- Create: `plugins/codex/scripts/lib/codex-binary.mjs`
- Create: `plugins/codex/scripts/lib/signin.mjs`
- Modify: `plugins/codex/scripts/lib/app-server.mjs:190` (spawn), `plugins/codex/scripts/lib/codex.mjs:886-904` (`getCodexAvailability`), `plugins/codex/scripts/lib/broker-lifecycle.mjs:59` (broker env), `plugins/codex/scripts/codex-companion.mjs` (`handleSetup`, `executeTaskRun`, review entry points), `plugins/codex/scripts/lib/render.mjs:177` (`renderSetupReport`)
- Modify: `tests/fake-codex-fixture.mjs` (`buildEnv`, record env), `tests/runtime.test.mjs` (setup API-key test now expects not ready)
- Test: `tests/codex-binary.test.mjs`, `tests/signin.test.mjs`, `tests/runtime.test.mjs`

**Interfaces:**
- Produces: `resolveCodexBinary(options?: { env?: object, candidates?: string[] }) -> { path: string, version: string, source: "pin" | "app" | "local" | "path" }`. Order when no pin: `/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex` (`app`), `~/.local/bin/codex` (`local`), `codex` on PATH (`path`); highest version wins; pin `CODEX_COMPANION_CODEX_BIN` always wins. Throws `Error("Codex was not found …")` when none run.
- Produces: `compareCodexVersions(a: string, b: string) -> -1 | 0 | 1` (semver, prerelease below its release).
- Produces: `codexChildEnv(env?: object) -> object` (copy without the three key variables).
- Produces: `readSignInMode(options?: { env?: object }) -> "chatgpt" | "apikey" | "missing" | "unreadable" | string` from `${CODEX_HOME || ~/.codex}/auth.json` field `auth_mode` only.
- Produces: `assertSubscriptionSignIn(options?) -> void`, throws `Error` whose message says Codex must be signed in with ChatGPT and to run `codex login` themselves.

- [ ] **Step 1: Write failing tests** in `tests/codex-binary.test.mjs`:
  - `compareCodexVersions("0.171.0-alpha.13.2", "0.170.0") === 1`; `("0.164.0", "0.170.0") === -1`; `("0.170.0", "0.170.0-beta.1") === 1`.
  - `resolveCodexBinary({ candidates: [fakeA_0_164, fakeB_0_170] }).path === fakeB_0_170`; a candidate that exits non-zero on `--version` is skipped.
  - Pin in a directory with a space (`"/tmp/x y/codex"`) is used even when a newer candidate exists; `source === "pin"`.
  - `codexChildEnv({ OPENAI_API_KEY: "x", CODEX_API_KEY: "y", CODEX_ACCESS_TOKEN: "z", PATH: "p" })` deep-equals `{ PATH: "p" }`.
- [ ] **Step 2: Write failing tests** in `tests/signin.test.mjs`: `auth_mode` `"chatgpt"` → `"chatgpt"`; `"apikey"` → `"apikey"` and `assertSubscriptionSignIn` throws; no file → `"missing"` and throws; invalid JSON → `"unreadable"` and throws. Test reads only `auth_mode`; fixture file also holds a fake `tokens` object and the test asserts the error message does not contain it.
- [ ] **Step 3: Run** `node --test tests/codex-binary.test.mjs tests/signin.test.mjs` — expect FAIL (modules missing).
- [ ] **Step 4: Implement** both modules. Version from `<bin> --version` stdout matching `/codex-cli\s+(\S+)/`; cache per process.
- [ ] **Step 5: Wire in:** spawn uses `resolveCodexBinary().path` with `codexChildEnv(...)`, `shell: false` on macOS; broker spawn env uses `codexChildEnv`; `getCodexAvailability` reports the chosen path, version and source; `executeTaskRun` and both review paths call `assertSubscriptionSignIn()` before starting (reads the file only, no request, so the existing "task runs without auth preflight" test still holds); setup JSON gains `signIn: { mode }` and `ready` is false unless mode is `chatgpt`; remove any `codex login --with-api-key` advice from setup output and `commands/setup.md`.
- [ ] **Step 6: Test fixtures:** `buildEnv(binDir)` creates a temp `CODEX_HOME` with `auth.json` `{"auth_mode":"chatgpt"}` and sets `CODEX_COMPANION_CODEX_BIN` to the fake; callers that set their own `CODEX_HOME` write the same file. Fake Codex records which of the three key variables it saw in its state (`envKeysSeen`). Add a runtime test: run `task` with all three keys set in the parent env → `envKeysSeen` is empty. Change the "setup trusts app-server API key auth" test to expect `ready: false` with `signIn.mode === "apikey"`.
- [ ] **Step 7: Run** `npm test` — expect PASS.
- [ ] **Step 8: Commit** `Choose the newest Codex, strip API keys and require ChatGPT sign-in`.

### Task 3: Permissions and effort follow config; help never starts a job; chat link

**Files:**
- Modify: `plugins/codex/scripts/lib/codex.mjs:63-84` (`buildThreadParams`, `buildResumeParams`), `plugins/codex/scripts/codex-companion.mjs:71-130` (efforts), `:461-535` (`executeTaskRun`), `:762-800` (`handleTask` options), `:1024-1030` (`main`), `plugins/codex/scripts/lib/render.mjs:315` (`renderTaskResult`)
- Modify: `tests/fake-codex-fixture.mjs` (record `thread/start` and `thread/resume` params in state as `lastThreadStartParams` / `lastThreadResumeParams`)
- Create: `plugins/codex/scripts/lib/efforts.mjs`
- Test: `tests/runtime.test.mjs`, `tests/efforts.test.mjs`, `tests/render.test.mjs`

**Interfaces:**
- Consumes: Task 2's `buildEnv` (temp `CODEX_HOME`).
- Produces: `listSupportedEfforts(options?: { env?: object, model?: string|null }) -> string[] | null` from `${CODEX_HOME}/models_cache.json` (`models[].supported_reasoning_levels[].effort`, for `model` or, if null, the union over listed models); `null` when the file is missing or unreadable.
- Produces: task option `--read-only` (boolean). `--write` still parses and changes nothing.

- [ ] **Step 1: Failing tests** in `tests/runtime.test.mjs`:
  - `task "do x"` → `lastThreadStartParams.sandbox === null` and `approvalPolicy === null`.
  - `task --read-only "look"` → `sandbox === "read-only"`.
  - `review` → `sandbox === "read-only"` and `approvalPolicy === "never"`.
  - `task --write "do x"` → same as without `--write`.
  - `task --help` and `task -h` and `review --help` → exit 0, stdout contains `Usage:`, fake state shows 0 threads.
- [ ] **Step 2: Failing tests** in `tests/efforts.test.mjs` with a `models_cache.json` fixture listing Sol levels `low, medium, high, xhigh, max, ultra`: `--effort max` and `--effort ultra` accepted and sent as `effort` in `turn/start`; `--effort bogus` rejected with a message listing the six levels; with no cache file any lowercase word is passed through.
- [ ] **Step 3: Failing test** in `tests/render.test.mjs`: `renderTaskResult(…, { threadId: "abc" })` contains the line from Task 1's `LINK_STYLE`: `Codex chat: codex://threads/abc` (app-link) or `Open this chat: codex resume abc` (resume-command).
- [ ] **Step 4: Run** the new tests — expect FAIL.
- [ ] **Step 5: Implement.** `buildThreadParams`/`buildResumeParams` pass `sandbox` and `approvalPolicy` through as given, `null` when not given; review call sites pass `"read-only"` and `"never"` explicitly. `executeTaskRun` uses `request.readOnly ? "read-only" : null`. `normalizeReasoningEffort` uses `listSupportedEfforts`. `main` prints usage when `--help` or `-h` is anywhere in argv. Update `printUsage` and README for `--read-only` and the effort list.
- [ ] **Step 6: Run** `npm test` — expect PASS.
- [ ] **Step 7: Commit** `Let Codex config decide permissions and effort; fix help`.

### Task 4: Rescue command, agent and skill text

**Files:**
- Modify: `plugins/codex/commands/rescue.md`, `plugins/codex/agents/codex-rescue.md`, `plugins/codex/skills/codex-cli-runtime/SKILL.md`
- Test: `tests/commands.test.mjs`

**Interfaces:**
- Consumes: Task 3's `--read-only`; Task 7's `--in-app` (documented now, implemented in Task 7).

- [ ] **Step 1: Failing tests** in `tests/commands.test.mjs` reading the three files:
  - agent and skill mention `--cwd` with the rule "pass `--cwd <folder>` when the request names a folder or worktree; otherwise the current folder";
  - agent and skill say to add `--read-only` for diagnosis, research or review-only requests, and no longer say to add `--write` by default;
  - effort list text matches `low, medium, high, xhigh, max, ultra` and no longer says `none, minimal`;
  - `--in-app` is forwarded only when the user's request contains it.
- [ ] **Step 2: Run** `node --test tests/commands.test.mjs` — expect FAIL.
- [ ] **Step 3: Edit** the three files to match (keep the existing "thin forwarder" rules).
- [ ] **Step 4: Run** `npm test` — expect PASS.
- [ ] **Step 5: Commit** `Rescue passes the target folder and keeps research read-only`.

### Task 5: Broker idle shutdown, version change, stale broker report

**Files:**
- Modify: `plugins/codex/scripts/app-server-broker.mjs` (idle timer), `plugins/codex/scripts/lib/broker-lifecycle.mjs:113-172` (`ensureBrokerSession` records and compares Codex program)
- Create: `plugins/codex/scripts/lib/broker-scan.mjs`
- Modify: `plugins/codex/scripts/codex-companion.mjs` (`handleSetup`: `--stop-stale`), `plugins/codex/scripts/lib/render.mjs` (setup report section), `plugins/codex/commands/setup.md`
- Test: `tests/broker-scan.test.mjs`, `tests/runtime.test.mjs`

**Interfaces:**
- Consumes: Task 2's `resolveCodexBinary`.
- Produces: broker exits when it has had no connected client and no in-flight request or streaming turn for `CODEX_COMPANION_BROKER_IDLE_MS` (default `1800000`).
- Produces: saved broker session gains `codexPath` and `codexVersion`; `ensureBrokerSession` tears down and replaces a live broker whose values differ from `resolveCodexBinary()`.
- Produces: `parseBrokerProcesses(psOutput: string) -> Array<{ pid: number, elapsedSeconds: number, cwd: string|null, endpoint: string|null }>` (lines containing `app-server-broker.mjs serve`), `listRunningBrokers() -> same` (runs `ps -eo pid,etime,command`), `stopStaleBrokers({ idleMs, isBusy: (broker) => boolean }) -> { stopped: number[], skipped: number[] }` (SIGTERM).

- [ ] **Step 1: Failing tests:**
  - `parseBrokerProcesses` on a fixed `ps` sample with two broker lines (one official-plugin path, one fork path, `etime` forms `12-12:16:49` and `43:22`) returns both with correct seconds and `--cwd` values.
  - Runtime: with `CODEX_COMPANION_BROKER_IDLE_MS=300`, a broker with no client exits within 2 s and removes its socket and pid file.
  - Runtime (Review Focus 1): with the same idle time, a broker whose client is streaming a turn that the fake Codex keeps open for 1.5 s does not exit until the turn completes.
  - Runtime: change `CODEX_COMPANION_CODEX_BIN` to a second fake with a higher version between two tasks → second task's broker pid differs and the first broker is gone.
  - `setup --stop-stale` with `isBusy` true for one broker → only the other is in `stopped`.
- [ ] **Step 2: Run** the tests — expect FAIL.
- [ ] **Step 3: Implement.** `isBusy` for setup: the broker's `--cwd` workspace has a job with status `running` in this plugin's state dir or in the official plugin's state dir (`~/.claude/plugins/data/codex-openai-codex/state`), or the broker is younger than the idle time. Setup without `--stop-stale` only lists brokers (pid, age, folder, Codex version of its child when known).
- [ ] **Step 4: Run** `npm test` — expect PASS.
- [ ] **Step 5: Commit** `Stop idle brokers and report stale ones in setup`.

### Task 6: Browser MCP in every chat

**Files:**
- Create: `plugins/codex/scripts/lib/browser-mcp.mjs`
- Modify: `plugins/codex/scripts/lib/codex.mjs` (`buildThreadParams`, `buildResumeParams` accept `config` and `developerInstructions`), `plugins/codex/scripts/codex-companion.mjs` (task and review paths; `handleSetup` options `--browser-command <path>` `--browser-token-file <path>` `--disable-browser`), `plugins/codex/scripts/lib/render.mjs` (setup report), `plugins/codex/commands/setup.md`, `README.md`
- Test: `tests/browser-mcp.test.mjs`, `tests/runtime.test.mjs`

**Interfaces:**
- Produces: settings file `~/.codex-companion/settings.json` with `{ "browser": { "command": string, "args": string[], "tokenFile": string } | null }`. Default `args` are `["--extension"]`. Setup shows the file path.
- Produces: `loadBrowserSettings(options?) -> settings.browser | null`, `buildBrowserThreadConfig(settings) -> { "mcp_servers.playwright": { command, args, env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: string } } } | null` (reads the token file; `null` and a setup warning if the file is missing or not mode `0600`).
- Produces: `BROWSER_DEVELOPER_INSTRUCTIONS` (exact text): `A Playwright browser connected to the user's signed-in Chrome is available. Do not submit forms, send messages, buy, delete or change data in the browser unless the task explicitly asks for it.`

- [ ] **Step 1: Failing tests:**
  - With settings and a `0600` token file containing `tok-SECRET-123`: `task "x"` sends `thread/start` with `config["mcp_servers.playwright"].command` equal to the configured command, `args` `["--extension"]`, and `developerInstructions` containing `BROWSER_DEVELOPER_INSTRUCTIONS`; `review` and `task --read-only` send the same config (browser on for every job).
  - `thread/resume` (`task --resume-last`) sends the same config.
  - Review Focus 4: after a background task, `tok-SECRET-123` does not appear in stdout, the job log, the job JSON, or `status` / `result --json` output.
  - No settings file → no `config` key and no browser instructions sent.
  - Token file mode `0644` → no browser config, setup reports the problem.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement.** Setup writes settings (no token value in settings, only the file path) and reports browser status: configured / command missing / token file problem.
- [ ] **Step 4: Run** `npm test` — expect PASS.
- [ ] **Step 5: Commit** `Add a Playwright browser to every Codex chat`.

### Task 7: `--in-app` hand-off to the Codex app

**Files:**
- Create: `plugins/codex/scripts/lib/app-handoff.mjs`
- Modify: `plugins/codex/scripts/codex-companion.mjs` (`handleTask` option `--in-app`, task worker runs the hand-off), `plugins/codex/scripts/lib/render.mjs` (result shows app chat folder and a warning when it differs), `README.md`
- Test: `tests/app-handoff.test.mjs`, `tests/runtime.test.mjs`

**Interfaces:**
- Produces: `buildNewThreadLink(prompt: string, marker: string) -> string` = `codex://threads/new?prompt=` + `encodeURIComponent(prompt + "\n\n" + marker)`; marker format `[codex-companion:<jobId>]`.
- Produces: `openLink(url: string, options?: { env?: object }) -> void` runs `CODEX_COMPANION_OPEN_COMMAND` or `open` with the URL as one argument (no shell).
- Produces: `findAppChat({ sessionsDir: string, marker: string, sinceMs: number }) -> { path: string, threadId: string, cwd: string } | null` — files under `sessionsDir/YYYY/MM/DD/` modified after `sinceMs`, whose `session_meta.payload.originator` is `"Codex Desktop"` and whose first real `response_item` message with role `user` contains `marker` (skipping the app's injected user messages that start with `# AGENTS.md instructions` or `<`; found in review, every real app chat starts with one).
- Produces: `waitForAppChat({ sessionsDir, marker, sinceMs, timeoutMs, pollMs }) -> { threadId, cwd, finalMessage: string, status: "completed" | "timeout" }` — after a match, waits for an `event_msg` with `payload.type === "task_complete"` and returns `payload.last_agent_message`. Default `timeoutMs` 2 hours, `pollMs` 2000.

- [ ] **Step 1: Failing tests** with temp session fixtures:
  - `buildNewThreadLink("a b&c", "[codex-companion:j1]")` round-trips through `new URL(...).searchParams.get("prompt")` to `"a b&c\n\n[codex-companion:j1]"`.
  - Review Focus 5: fixtures with (a) an older Desktop chat containing the marker (mtime before `sinceMs`), (b) a newer "Claude Code" chat containing the marker, (c) a newer Desktop chat without it, (d) the right one → only (d) matches.
  - A matched chat that gains a `task_complete` line after 300 ms returns `finalMessage` from `last_agent_message`; with `timeoutMs: 500` and no completion → `status: "timeout"`.
  - Runtime: `task --in-app --background "x"` with `CODEX_COMPANION_OPEN_COMMAND` set to a script that records its argument and writes fixture (d) → job completes, result shows the final message, the app chat's folder, and a warning when that folder differs from the task's `--cwd`.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement.** `--in-app` always runs as a background job; `--in-app` with `--resume-last` is rejected with a clear message.
- [ ] **Step 4: Run** `npm test` — expect PASS.
- [ ] **Step 5: Commit** `Add --in-app hand-off to the Codex app`.

### Task 8: Install and live checks (Claude, user's go-ahead per item)

**Files:** none in the repo, except recording results at the end of this plan.

- [ ] **Step 1 (go-ahead):** install a pinned `@playwright/mcp` version globally (`npm install -g @playwright/mcp@<version checked that day>`); user installs the Playwright Extension in Chrome and saves its token to a `0600` file; run `setup --browser-command … --browser-token-file …`.
- [ ] **Step 2 (go-ahead):** uninstall `codex@openai-codex`; add this fork as a marketplace through the plugin manager and install it; `/codex:setup` shows ready, ChatGPT sign-in, chosen Codex program, browser configured, and lists the old brokers; run `--stop-stale` only after the user agrees.
- [ ] **Step 3:** run spec section 11 checks: local ones by Claude; FONT worktree job, Chrome page read, Mac app click and `codex update` each after the user's go-ahead; Send in the app by the user. Record pass/fail below.

Results (29 Nov 2026):

- Step 1 done: `@playwright/mcp@0.0.86` installed globally under Node 25.2.1, run through a private wrapper
  script outside the repo; the user installed the Playwright Extension and the token is in a `0600` file;
  setup reports `browser: configured`.
- Step 2 done: `codex@openai-codex` uninstalled, the fork installed as `codex@vitaliy-codex`; setup reports
  ready, ChatGPT sign-in, the app's bundled Codex, no running brokers.
- Chrome read (go-ahead given): **pass** after two fixes. A `task --read-only` job called
  `playwright/browser_evaluate` and it completed in the user's Chrome. Fixes found on the way:
  1. Codex refused the call: "MCP tool call requires approval, but approval policy is never". MCP tools
     default to approval mode `auto`, which needs approval for tools not marked read-only. The browser
     thread config now sets `default_tools_approval_mode = "approve"` (matches the decision that the
     browser is on for every job).
  2. Playwright said the extension was "not found": macOS blocks reading Chrome's profile folder for
     processes started from Claude, and Playwright treats the failed read as "not installed". The wrapper
     script passes `--executable-path` to Chrome, which skips that folder scan; Chrome then opens the
     extension's connect page in the running window (last-used profile).
  With a token, the extension gives Codex a new blank tab rather than an existing one, so the title read
  was empty (`about:blank`). Which Chrome profile it used is not yet confirmed.
- Token leak check: **pass**. The token is in none of `~/.codex/sessions`, `~/.codex/log`, Codex's
  databases, `~/.claude/plugins/data`, `~/.codex-companion` (apart from its own file) or the scratchpad.
- Mac app click (go-ahead given): **pass**. A plugin job (default permissions from `config.toml`) used
  Codex's own computer-use tool (`cua_repl` `js`, 4 calls, no shell commands) to open Calculator's
  About window and read "Version 12.0 (225)", which matches Calculator's `Info.plist`. No changes needed.
- FONT job (go-ahead given): **pass**. Run in a throwaway local clone of FONT (no remote, build folders
  copied as APFS clones). The chat ran with `danger-full-access` and approval `never` from `config.toml`.
  Codex created one doc file, ran `test/hrgo_font/db/candidate_holiday_requests_test.exs` against the
  embedded test database ("1 passed") and committed it locally itself (`2d5926444`, only that file).
  Claude reran the same test in the clone: "1 passed". The real FONT checkout was untouched. Codex
  reported sandbox denials, but they came from its own wrapper: the brief said "do not read .env files",
  so it shut out the tracked `.env.test`. Future briefs should name `.env` only, not every `.env*` file.
- `--in-app` hand-off (go-ahead given; the user pressed Send): **pass**. `task --in-app` opened a new app
  chat with the prompt and marker typed in (Full access, GPT-6.2 Sol High). The app chose the FONT folder,
  and the user sent it there. The plugin matched the `Codex Desktop` chat by its marker, returned its final
  message "IN-APP HANDOFF OK" with the `codex://threads/<id>` link, reported the app chat folder and warned
  that it differed from `--cwd`. The app chat record agrees: `danger-full-access`, approval `never`,
  `gpt-6.2-sol` `high`, no tool calls.
- `codex update` (go-ahead given): **pass for the program choice**. `codex update` moved
  `~/.local/bin/codex` from 0.170.0 to 0.172.0 (newer than the app's 0.171.0-alpha.13.2). With no setting
  changed, setup then reported `codex-cli 0.172.0 at ~/.local/bin/codex (local)`, and the next read-only
  job's chat record shows `cli_version` 0.172.0. No broker was running at the time, so replacing a live
  broker after an update was not exercised live; that path is covered by the unit tests only.

All spec section 11 live checks have now run. Still open: the "no broker older than its idle time after a
day of normal use" check.

Flaky test, found and fixed: `task logs subagent reasoning and messages with a subagent prefix` failed in
1 of 20 runs. When the `turn/start` reply and a subagent's `thread/started` arrived in one chunk, the
plugin replayed the held-back `thread/started` through the turn check, which drops it because the
subagent thread is not known yet, so logs showed `thr_2` instead of `design-challenger` (bug from the
original plugin). The replay now handles `thread/started` and `thread/name/updated` like the live path.
A new fake-Codex mode sends both in one chunk; its test failed 3 of 3 before the fix and passes after.

## Live checks of the later features (29 Nov 2026, after `b20b1e9`)

Run against the real Codex (0.172.0, GPT-6.2 Sol, effort medium, `--no-browser` unless noted) in a
throwaway git repo, with isolated plugin state, made-up Claude session IDs and a 3-minute broker idle time.

- `--worktree` job: **pass**. Codex fixed a seeded bug, added a test and committed `Fix mean()` on
  `codex/<job>` in `.worktrees/codex-<job>`; the main checkout stayed clean. `worktree list` showed the job,
  its merge target `main` and 1 commit ahead. `worktree merge` fast-forwarded `main`, removed the worktree
  and branch, and the tests passed. A second job was removed with `worktree discard`; its commit was gone.
- Result line: **pass**. Shows `Model: gpt-6.2-sol (effort medium)` when medium was requested (the bug fixed
  in `2e3d420`).
- `--resume-id` with `--read-only`: **pass**. The resumed chat remembered a code word from the first job;
  its write attempt was blocked and no file appeared. The chat record shows turn 1 `danger-full-access` and
  turn 2 `read-only`.
- `/codex:review-plan`: **pass**. Picked the newest plan without a path, ran read-only, and found real
  problems (numbers sorted as text, no rule for even-length input, in-place sort).
- Two-step adversarial review: **pass**. The progress log shows an investigation turn, then a verdict turn
  returning structured JSON (`needs-attention`, the sort bug). Review chats are not saved to disk by design,
  so the chat record could not be read; reviews print no session ID line.
- `/codex:cancel`: **pass**. Reported cancelled only after Codex confirmed the interrupt (`turn_aborted:
  interrupted`, no answer). Codex itself left the shell command it had started running for about 70 s
  before cleaning it up; that is Codex app-server behaviour, not the plugin.
- SessionEnd with a background job: **pass**. The hook left the busy broker running; the background job of
  the ended session finished (`SURVIVED`) and its result was readable from another session.
- Broker frees finished chats (#707): the broker change is harmless, but its premise does not hold for
  Codex 0.172.0. A direct app-server test showed `thread/unsubscribe` keeps the chat's Playwright process,
  and three chats in a row share one Playwright process, so nothing piles up per chat. The one process per
  broker ended when the idle test broker shut itself down, which also removed its files.
- Not run live: the 120 s request timeout and settling on a terminal error (they need an unresponsive or
  failing Codex); covered by fake-Codex tests only.
