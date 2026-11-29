# Codex from Claude works like the Codex app

Date: 29 Nov 2026
Status: ready for approval
Repository: personal fork of `openai/codex-plugin-cc` (`Vitaly-A-Ivanov/codex-plugin-cc`), used on one Mac.

## 1. Intent

When I ask Claude to use Codex, Codex should behave the same as when I ask it myself in the Codex app:
same permissions, same model and effort, same tools (including my signed-in Chrome), and a chat I can find
and follow. Today the plugin gives Codex a narrower setup, so Claude ends up doing Codex's commits and
tests by hand and sends browser work back to me to paste.

The fork is for my own use. Rewriting large parts of the plugin is acceptable.

## 2. What is different today (evidence)

Checked on 29 Nov 2026 from 397 Codex sessions in `~/.codex/sessions`, the running processes, the Codex
config, the browser tool's code and this repo's code.

| | Codex app (me) | Plugin (Claude) today |
|---|---|---|
| Permissions | `config.toml`: full access, approvals `never` | Always `workspace-write` or `read-only` (`codex-companion.mjs:491`) |
| Model and effort | `config.toml` (`gpt-6.2-sol`, `high`); efforts up to `ultra`/`max` | Config default when unset, but `--effort` only accepts `none`…`xhigh` |
| Codex program | App's bundled Codex, newest | Whatever `codex` is first on PATH (was 0.164.0 when the app had 0.169.1) |
| Chrome (Codex's own browser tool) | Works (~3,300 calls, 0 failures) | Always fails: "The browser access host is unavailable" |
| Computer use for Mac apps | Works | Probably works: the app list came back in a test; no click tested |
| Plugins, MCP servers, skills, memories, `AGENTS.md` | From `~/.codex` | Same, shared `~/.codex` |
| Chat visible in the app | Yes | Task chats are saved but hard to find; review chats are throwaway |
| Background processes | App manages its own | Brokers live until a Claude session ends; 6 found running, oldest 12 days, holding 81 helper processes |

Other plugin bugs seen in real use:

- `/codex:rescue` does not pass the target folder, so Codex ran in the Claude session's folder and could
  not write to the intended worktree.
- `task --help` starts a real Codex job (help is only recognised before the subcommand,
  `codex-companion.mjs:1026`).
- After a Codex update, a still-running broker keeps the old Codex and fails with `model_not_found`.

### Why Chrome cannot work the app's way

The app gives each chat it starts or resumes a private executor ID, and its browser tool asks the app, over
a private socket, to approve each call for that chat and turn. The app only signs "allowed" for chats it
runs. A Codex started by anyone else has no ID and no socket. A test on 29 Nov showed the app's hidden
shared-server switch (`CODEX_APP_SERVER_USE_LOCAL_DAEMON=1`) is ignored by this app version, because the
app always passes extra settings to Codex. So Claude cannot run chats inside the app, and the app's Chrome
bridge is out of reach by design.

## 3. Goals

1. **Permissions follow `config.toml`.** By default the plugin leaves sandbox and approval unset. A test on
   29 Nov confirmed Codex then reports `dangerFullAccess` and approval `never` from my config.
   `--read-only` still forces read-only for research. Reviews stay read-only.
2. **Model and effort follow `config.toml`.** Unset means config default. `--effort` accepts every level
   the chosen model lists (for Sol today: `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, plus
   `persistent` if listed), not a hard-coded list.
3. **The newest Codex program runs.** The plugin picks the newest of the app's bundled Codex
   (`/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`) and
   `~/.local/bin/codex`, by version. An environment variable can pin one program.
4. **Codex gets a working browser in my signed-in Chrome.** The plugin adds a browser MCP server to each
   job through the per-chat `config` field of `thread/start` (see section 6). Codex's own browser tool stays
   as it is; it simply keeps failing for these chats.
5. **Computer use for Mac apps keeps working** through Codex's own tools. The plan includes one real
   click test to confirm it.
6. **I can find and follow the chat.** Task chats stay saved; the result shows the thread ID and a
   `codex://threads/<id>` link that opens it in the app. Review chats stay throwaway (Claude's call: they
   are short, read-only and their output is already returned in full). Nobody has yet seen the app open a
   plugin-started chat from that link, so the plan starts with that check; if it fails, the result shows
   `codex resume <id>` instead and the link is dropped.
7. **No leftover processes.** A broker stops by itself when it has had no job and no client for a while,
   and is replaced when the Codex program changes. `/codex:setup` lists every running
   `app-server-broker.mjs` on the Mac (from this fork or the official plugin, found by process scan), with
   age, folder and Codex version, and stops them only when run with an explicit `--stop-stale` flag. It
   never stops a broker that has a job running (Claude's call).
8. **Jobs run in the right folder.** `/codex:rescue` passes an explicit working folder: the one named in
   the request, otherwise Claude's current working folder.
9. **Help never starts a job.** `--help` or `-h` anywhere prints help.
10. **Hand a task to the app when it needs the app's own tools.** `task --in-app` (or `/codex:rescue
    --in-app`) opens a new app chat with the prompt typed in. After I press Send, the plugin finds that chat
    in `~/.codex/sessions`, waits for it to finish and returns its final message like a normal job.
    It runs only when my request asks for it; Claude may suggest it but asks me first. It runs as a
    background job, so Claude is not blocked while waiting for my click. The app picks the project folder,
    so the result states the folder the app chat used and warns when it differs from the requested one
    (Claude's calls).
11. **Subscription only.** Every Codex process the plugin starts has `OPENAI_API_KEY`, `CODEX_API_KEY` and
    `CODEX_ACCESS_TOKEN` removed from its environment. Before each job the plugin checks the sign-in mode
    (`codex login status`, or the `auth_mode` field of `~/.codex/auth.json` without reading any token) and
    refuses to start unless it is ChatGPT, telling me instead of signing in. This follows my global rule.
    Setup's advice no longer suggests `codex login --with-api-key`.
12. **Diagnosis and research stay read-only.** The rescue agent and its skill add `--read-only` for
    requests that only ask for diagnosis, research or review, as they leave out `--write` today.

## 4. Non-goals

- Changing the Codex app, its Chrome bridge, or copying its executor ID or socket settings.
- Running chats inside the app without my click (not possible with this app version).
- Windows or Linux support beyond not breaking the existing code paths.
- Sending changes upstream. Keeping later upstream merges possible is nice, not required.

## 5. Anti-goals (would be a failure even if it works)

- Any route that signs Codex in with an API key, or passes a project's `.env` values to Codex.
- Silently falling back to an older model or Codex program when the requested one fails.
- A browser setup that drives my Chrome without a one-time approval from me.
- Claude editing the plugin cache instead of installing the fork through the plugin manager.

## 6. Approaches considered

| Approach | Result |
|---|---|
| **A. Run plugin jobs on the app's own Codex server** (shared daemon) | Ruled out by the 29 Nov test: the app ignores the switch. Would have given exact parity. |
| **B. Plugin copies the app's setup** (permissions, model, program, browser MCP, cleanup) | **Chosen.** Reliable and fully under our control. Lacks Codex's own Chrome tool. |
| **C. Hand-off to the app** via `codex://threads/new?prompt=…` | **Chosen as an addition** for tasks that need the app's own tools. Costs one click; the app picks the project folder. |
| Copy the app's browser settings into plugin chats | Rejected: the app refuses unknown chats, and it would mean defeating a safety check. |

### Browser tool for goal 4 (decided: Playwright, installed)

| Option | How it reaches my Chrome | Trade-off |
|---|---|---|
| **Playwright MCP, extension mode** (`@playwright/mcp --extension`) | "Playwright Extension" in my Chrome; a token in `PLAYWRIGHT_MCP_EXTENSION_TOKEN` skips the per-connection prompt | Works in the background once set up; can be limited to a tab group. Needs the extension and a token. **My pick.** |
| **Chrome DevTools MCP** (`chrome-devtools-mcp --autoConnect`) | Chrome's own remote debugging (Chrome 144+, I have 158), enabled at `chrome://inspect/#remote-debugging` | No extension, but Chrome asks me to allow each connection, which blocks unattended jobs. |

## 7. Decided

- Approach B with C as an addition (my decision, 29 Nov).
- Permissions default to `config.toml`; reviews stay read-only (Claude's call, matches what reviews are for).
- Rescue jobs default to my config's permissions, not a separate "write" switch (Claude's call: it is what
  "same as the app" means). `--write` stays accepted for compatibility and changes nothing.
- **Browser tool: Playwright MCP in extension mode, a pinned version installed once** (my decision,
  29 Nov). No `npx …@latest` download per job; updates happen only when I choose. The Playwright Extension
  is installed in my Chrome, and its token is kept outside the repo and passed to the MCP server through
  `PLAYWRIGHT_MCP_EXTENSION_TOKEN` without being printed.
- **Browser on for every job** (my decision, 29 Nov), including reviews, the stop-time review gate and
  read-only research. I accept that a read-only job can still click and type in my Chrome. Briefs and
  review prompts still tell Codex not to change anything in the browser unless the task asks for it.
- The browser MCP is added only when it is configured (by `/codex:setup`), so the plugin still works on a
  machine without it.
- Implementation by Codex from Claude's brief, following my global delegation rules; Claude reviews.
- The fork is installed through the plugin manager under a different marketplace name, after the
  official `codex@openai-codex` is uninstalled, so the two never clash.

## 8. Left to the builder

- How the program choice compares versions and caches the result.
- The broker's idle time (suggested 30 minutes) and how a version change is detected.
- How `--in-app` matches the new app chat (suggested: a short marker line in the prompt, matched against
  the first user message of new `Codex Desktop` sessions) and the timeout.
- How the effort list is read (`codex debug models` or `models_cache.json`).
- Where the browser MCP settings live (plugin state file or environment).
- Splitting `codex-companion.mjs` (1,073 lines) so new logic goes into new modules under `scripts/lib/`,
  without refactoring unrelated code.
- Test layout, using the existing `node --test` suite and `tests/fake-codex-fixture.mjs`.

## 9. Open questions

None. Both earlier questions were answered on 29 Nov (see section 7).

## 10. Who runs the checks

- Claude runs the local checks itself: `npm test`, help, effort, program choice, broker cleanup and the
  sign-in refusal (using a fake Codex where needed).
- Checks that touch live things are run by Claude only with my go-ahead at that moment: installing the
  fork (which means uninstalling `codex@openai-codex`), a job in a FONT worktree, reading a page in my
  Chrome, a click in a Mac app, and `codex update`. Pressing Send in the app is mine.
- Implementation briefs for Codex still forbid pushing, live services and reading `.env`.

## 11. How we will know it works

- A `/codex:rescue` job in a FONT worktree commits locally and runs the database tests itself.
- `/codex:rescue --effort max …` is accepted and the job reports effort `max`.
- After `codex update`, the next job runs on the new version with no manual broker restart.
- A Claude-started job reads a page in my signed-in Chrome (for example the title of an open tab) through
  the browser MCP, with no paste from me.
- A Claude-started job clicks in a harmless Mac app through computer use.
- `task --in-app "…"` opens the app with the prompt typed in, and after Send the plugin returns the result.
- The result of every task shows a `codex://threads/<id>` link that opens the chat in the app.
- `task --help` prints help and starts nothing.
- A day of normal use leaves no plugin broker older than its idle time.
- `npm test` passes.
