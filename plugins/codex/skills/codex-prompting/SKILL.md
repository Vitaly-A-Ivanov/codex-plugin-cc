---
name: codex-prompting
description: Internal guidance for composing Codex prompts (GPT-6.x Sol models) for coding, review, diagnosis, and research tasks inside the Codex Claude Code plugin
user-invocable: false
---

# Codex Prompting

Use this skill when `codex:codex-rescue` needs to turn a request into a Codex prompt. It targets the current
Sol models (GPT-6.2 Sol as of Nov 2026) and is model-neutral where OpenAI's guidance is.

Prompt Codex like an operator, not a collaborator. Keep prompts lean: say what the job is, what done looks
like, when to stop, the constraints that matter, how to check the work, and the shape of the answer. Leave
out anything Codex already does reliably.

Core rules:
- Prefer one clear task per Codex run. Split unrelated asks into separate runs.
- State the outcome and the success criteria. Do not assume Codex will infer the end state.
- State each rule once. Repeated rules, repeated "ask first" or "do not change" lines, and examples that do
  not change behaviour make results worse, not safer.
- Reserve ALWAYS, NEVER, MUST and capitals for true invariants (for example: never push). Use plain decision
  rules for judgment calls.
- Describe the output shape instead of saying "be concise" or "keep it short". Generic brevity instructions
  can make answers too thin.
- Name the project's conventions (or point to its AGENTS.md/CLAUDE.md) instead of writing coding-style rules.
- Add grounding and verification rules for any task where unsupported guesses would hurt quality.
- Use XML tags consistently when the prompt has several parts, so it has stable structure.

Autonomy, by request type:
- Diagnosis, research, review: no edits. Run the job with `--read-only` and say so in the prompt.
- Fix or implementation: make in-scope local edits, run non-destructive checks, and commit locally when the
  task says so, without asking. Ask only before external writes, destructive actions, or a material change
  of scope.
- Tell Codex to make reasonable, reversible assumptions, state them, and keep going, and not to end on a
  plan or a suggested next step when that step is already within the task.

Default prompt recipe:
- `<task>`: the concrete job, the folder, and the relevant failure or repository context.
- `<success_criteria>`: what must be true when Codex is done, including the checks that prove it.
- `<structured_output_contract>`: the exact shape and order of the answer.
- `<default_follow_through_policy>`: what Codex does by default instead of asking routine questions.
- `<verification_loop>` or `<completeness_contract>`: required for debugging, implementation, or risky fixes.
- `<grounding_rules>` or `<citation_rules>`: required for review, research, or anything that could drift into
  unsupported claims.

When to add blocks:
- Coding or debugging: add `completeness_contract`, `verification_loop`, `missing_context_gating`, and
  `project_conventions` when the repository has conventions Codex would not find on its own.
- Review or adversarial review: add `grounding_rules`, `structured_output_contract`, and `dig_deeper_nudge`.
- Research or recommendation tasks: add `research_mode` and `citation_rules`.
- Write-capable tasks: add `action_safety` so Codex stays narrow and avoids unrelated refactors.

How to choose prompt shape:
- Use built-in `review` or `adversarial-review` commands when the job is reviewing local git changes. Those
  prompts already carry the review contract. Use `review-plan` for a plan file.
- Use `task` when the task is diagnosis, planning, research, or implementation and you need to control the
  prompt more directly.
- Use `task --resume-last` (or `--resume-id <thread>`) for follow-up instructions on the same Codex thread.
  Send only the new instruction instead of restating the whole prompt unless the direction changed
  materially. Changing earlier instructions mid-thread costs Codex its earlier reasoning.

Working rules:
- Do not raise reasoning effort to fix a weak prompt. Add the missing success criterion or verification
  step first. Leave the effort the user chose; do not change it.
- Ask Codex for progress updates only when the task is long-running or tool-heavy, and then only at major
  phase changes.
- Ask for a final answer the user can read on its own: what changed, what was checked, what is left.
- Keep claims anchored to observed evidence. If something is a hypothesis, say so.

Prompt assembly checklist:
1. Define the exact task, folder, and scope in `<task>`.
2. Write the success criteria and the checks that prove them.
3. Choose the smallest output contract that still makes the answer easy to use.
4. Decide the autonomy level from the request type, and state it once.
5. Add verification, grounding, conventions, and safety blocks only where the task needs them.
6. Remove repeated or redundant instructions before sending the prompt.

Reusable blocks live in [references/prompt-blocks.md](references/prompt-blocks.md).
Concrete end-to-end templates live in [references/codex-prompt-recipes.md](references/codex-prompt-recipes.md).
Common failure modes to avoid live in [references/codex-prompt-antipatterns.md](references/codex-prompt-antipatterns.md).

Sources (checked 29 Nov 2026): OpenAI "Using GPT-6.2" prompt guidance
(developers.openai.com/api/docs/guides/prompt-guidance), "Prompting guidance for GPT-5.6 Sol"
(developers.openai.com/api/docs/guides/prompt-guidance-gpt-5p6), and the Codex Prompting Guide
(developers.openai.com/cookbook/examples/gpt-5/codex_prompting_guide). None is written specifically for
GPT-6.2 Sol as a Codex agent; recheck them when a new Sol model ships.
