---
description: Check whether Codex is ready, configure its browser, list brokers, or manage the stop-time review gate
argument-hint: '[--enable-review-gate|--disable-review-gate] [--stop-stale]'
allowed-tools: Bash(node:*), Bash(npm:*), AskUserQuestion
---

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" setup --json $ARGUMENTS
```

Setup lists brokers from this plugin and the official plugin, including their PID, age, folder, and Codex version when known. Pass `--stop-stale` only when the user explicitly requests it. It sends SIGTERM to brokers at least 30 minutes old whose workspace has no running job. `CODEX_COMPANION_BROKER_IDLE_MS` overrides the default.

To enable Playwright in the user's signed-in Chrome, the user installs a pinned Playwright MCP executable and the Chrome extension, then saves the extension token to a file with permissions `0600`. Pass the executable path with `--browser-command` and the token file path with `--browser-token-file` only when the user asks to configure the browser. Pass `--disable-browser` when the user asks to turn it off. Keep the token in its file.

If the result says Codex is unavailable and npm is available:
- Use `AskUserQuestion` exactly once to ask whether Claude should install Codex now.
- Put the install option first and suffix it with `(Recommended)`.
- Use these two options:
  - `Install Codex (Recommended)`
  - `Skip for now`
- If the user chooses install, run:

```bash
npm install -g @openai/codex
```

- Then rerun setup with the original arguments, omitting `--stop-stale` if it was present.

If Codex is already installed or npm is unavailable:
- Do not ask about installation.

Output rules:
- Present the final setup output to the user.
- Include the browser status and any reported problem with the executable or token file.
- If `--stop-stale` ran, report which PIDs were sent SIGTERM and which were skipped.
- If installation was skipped, present the original setup output.
- If Codex is installed and needs ChatGPT sign-in, tell the user to run `!codex login` themselves and choose ChatGPT sign-in.
