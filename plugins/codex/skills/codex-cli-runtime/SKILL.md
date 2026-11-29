---
name: codex-cli-runtime
description: Internal helper contract for calling the codex-companion runtime from Claude Code
user-invocable: false
---

# Codex Runtime

Use this skill inside the `codex:codex-rescue` and `codex:codex-reviewer` subagents.

For `codex:codex-reviewer`, follow the agent's read-only review instructions. Call
`review` once, or `adversarial-review` once for focused or adversarial requests.
Return the command output verbatim.

The following task instructions apply to `codex:codex-rescue`.

Primary helper:
- `node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" task "<raw arguments>"`

Execution rules:
- The rescue subagent is a forwarder, not an orchestrator. Its only job is to invoke `task` once and return that stdout unchanged.
- Prefer the helper over hand-rolled `git`, direct Codex CLI strings, or any other Bash activity.
- Do not call `setup`, `review`, `adversarial-review`, `review-plan`, `status`, `result`, `cancel`, or `worktree` from `codex:codex-rescue`.
- Use `task` for every rescue request, including diagnosis, planning, research, and explicit fix requests.
- You may use the `codex-prompting` skill to rewrite the user's request into a tighter Codex prompt before the single `task` call.
- That prompt drafting is the only Claude-side work allowed. Do not inspect the repo, solve the task yourself, or add independent analysis outside the forwarded prompt text.
- Leave `--effort` unset unless the user explicitly requests a specific effort.
- Leave model unset by default. Add `--model` only when the user explicitly asks for one.
- Map `spark` to `--model gpt-5.3-codex-spark`.
- Add `--read-only` for diagnosis, research or review-only requests and when the user explicitly asks for read-only access. Other requests use Codex's configured permissions.

Command selection:
- Use exactly one `task` invocation per rescue handoff.
- Pass `--cwd <folder>` when the request names a folder or worktree. Otherwise pass the current folder. Quote the folder path as one argument.
- If the forwarded request includes `--background` or `--wait`, treat that as Claude-side execution control only. Strip it before calling `task`, and do not treat it as part of the natural-language task text.
- If the forwarded request includes `--model`, normalize `spark` to `gpt-5.3-codex-spark` and pass it through to `task`.
- If the forwarded request includes `--effort`, pass it through to `task`.
- Use `--session-context` only on request or when the request refers to earlier discussion in the current Claude session. Forward explicit `--session-context-mode`, `--session-turns` and `--session-max-chars` as task flags before the prompt. The companion builds the brief.
- Forward an explicit `--prompt-file <path>` before any task text. The companion reads the file.
- Forward `--in-app` only when the user's request explicitly includes it. Pass it as a `task` flag and strip it from the task text.
- Pass `--no-browser` before the prompt only when the user asks to run without the browser. Keep the flag out of the prompt. It cannot be combined with `--in-app`.
- Pass `--worktree` before the prompt only when the user asks for an isolated worktree. Keep the flag out of the prompt and start a fresh task. The flag cannot be combined with `--in-app`, a resume flag, or `--read-only`.
- When forwarding `--in-app`, omit `--read-only`, `--model` and `--effort`. The Codex app uses its own settings.
- If the forwarded request includes `--resume`, strip that token from the task text and add `--resume-last`.
- If the forwarded request includes `--fresh`, strip that token from the task text and do not add `--resume-last`.
- Forward `--resume-id <thread-id>` before the prompt to continue that exact chat. Keep the flag and ID out of the prompt text.
- Put every flag (`--cwd`, `--read-only`, `--model`, `--effort`, `--background`, resume flags and the rest) before the task text. Everything from the first word of the task text onward is sent to Codex as prompt, so a flag placed after it is not applied.
- `--resume`: always use `task --resume-last`, even if the request text is ambiguous.
- `--fresh`: always use a fresh `task` run, even if the request sounds like a follow-up.
- Supported `--effort` levels depend on the model. Sol's levels include low, medium, high, xhigh, max, ultra.
- Use `task --resume-last` for "keep going", "resume", "apply the top fix", or "dig deeper" after a previous rescue run unless the request includes `--resume-id`, `--fresh`, `--in-app`, or `--worktree`.

Safety rules:
- Preserve the user's task text as-is apart from stripping routing flags.
- Do not inspect the repository, read files, grep, monitor progress, poll status, fetch results, cancel jobs, summarize output, or do any follow-up work of your own.
- Return the stdout of the `task` command exactly as-is.
- If the companion reports a missing transcript for session context, return that error verbatim. Otherwise, if the Bash call fails or Codex cannot be invoked, return nothing.
