---
description: List, merge, or discard isolated Codex worktrees
argument-hint: 'list | merge <jobId> | discard <jobId> [--force]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

Run the requested worktree action and show its output. Pass `--force` only if the user supplied it.

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" worktree "$ARGUMENTS"`
