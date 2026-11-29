---
description: Ask Codex for an independent read-only review of a plan
argument-hint: '[--background|--wait] [--model <model>] [--effort <level>] [--no-browser] [--cwd <folder>] [path]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

Run the companion's fixed plan review with one Bash call. Pass only the user's path and flags. Do not read the plan yourself, add focus text, or steer the review.

Raw slash-command arguments:
`$ARGUMENTS`

Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" review-plan` with the supplied flags and optional path. Put flags first and pass the path as one shell-quoted argument after `--`. Omit the path and separator if the user left the path blank. The companion finds the newest plan in the target folder.

The companion handles `--background` itself. Return its stdout verbatim and report any error as printed. Do not act on the findings.
