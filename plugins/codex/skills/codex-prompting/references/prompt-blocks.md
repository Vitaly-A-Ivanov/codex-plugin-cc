# Prompt Blocks

Use these blocks selectively when composing Codex prompts. Include a block only when it changes what Codex does.
Wrap each block in the XML tag shown in its heading.

## Core Wrapper

### `task`

Use in nearly every prompt.

```xml
<task>
Describe the concrete job, the relevant repository or failure context, and the expected end state.
</task>
```

### `success_criteria`

Use in every task that changes code or must reach a definite end state.

```xml
<success_criteria>
List what must be true when you finish and the checks that prove it (for example: the failing test passes, the full test suite passes, the change is committed on the current branch).
</success_criteria>
```

## Output and Format

### `structured_output_contract`

Use when the response shape matters.

```xml
<structured_output_contract>
Return exactly the requested output shape and nothing else.
Put the highest-value findings or decisions first.
</structured_output_contract>
```

### `compact_output_contract`

Use when you want short prose instead of a schema. Describe the shape; do not just say "be concise".

```xml
<compact_output_contract>
Lead with the result, then the evidence, then anything left open.
Skip scene-setting and do not repeat the task back.
</compact_output_contract>
```

## Follow-through and Completion

### `default_follow_through_policy`

Use when Codex should act without asking routine questions.

```xml
<default_follow_through_policy>
Default to the most reasonable low-risk interpretation and keep going.
Make reasonable, reversible assumptions, state them in the final answer, and continue.
Stop to ask only when a missing detail changes correctness or safety, or before a destructive or external action or a change of scope.
</default_follow_through_policy>
```

### `completeness_contract`

Use for debugging, implementation, or any multi-step task that should not stop early.

```xml
<completeness_contract>
Resolve the task fully before stopping.
Do not stop at the first plausible answer, and do not end on a plan or a suggested next step when that step is within the task: take it.
Check whether there are follow-on fixes, edge cases, or cleanup needed for a correct result.
</completeness_contract>
```

### `verification_loop`

Use when correctness matters.

```xml
<verification_loop>
Before finalizing, run the checks the task names (targeted tests, the full test suite, type check, lint, build) and verify the result against the success criteria.
If a check fails, fix the cause and rerun it instead of reporting the first draft.
If a check cannot run, say so and run the next best check.
</verification_loop>
```

## Grounding and Missing Context

### `missing_context_gating`

Use when Codex might otherwise guess.

```xml
<missing_context_gating>
Do not guess missing repository facts.
If required context is absent, retrieve it with tools or state exactly what remains unknown.
</missing_context_gating>
```

### `grounding_rules`

Use for review, research, or root-cause analysis.

```xml
<grounding_rules>
Ground every claim in the provided context or your tool outputs.
Do not present inferences as facts.
If a point is a hypothesis, label it clearly.
</grounding_rules>
```

### `citation_rules`

Use when external research or quotes matter.

```xml
<citation_rules>
Back important claims with citations or explicit references to the source material you inspected.
Prefer primary sources.
</citation_rules>
```

## Safety and Scope

### `action_safety`

Use for write-capable or potentially broad tasks.

```xml
<action_safety>
Keep changes tightly scoped to the stated task.
Avoid unrelated refactors, renames, or cleanup unless they are required for correctness.
Call out any risky or irreversible action before taking it.
</action_safety>
```

### `tool_persistence_rules`

Use for long-running tool-heavy tasks.

```xml
<tool_persistence_rules>
Keep using tools until you have enough evidence to finish the task confidently.
Do not abandon the workflow after a partial read when another targeted check would change the answer.
</tool_persistence_rules>
```

### `project_conventions`

Use when the repository has conventions Codex would not find on its own.

```xml
<project_conventions>
Follow the repository's AGENTS.md and existing patterns. Reuse existing helpers and APIs instead of adding new layers.
Keep code readable; avoid dense one-liners and new abstractions the task does not need.
Add or update tests in the project's existing style when behaviour changes.
</project_conventions>
```

## Task-Specific Blocks

### `research_mode`

Use for exploration, comparisons, or recommendations.

```xml
<research_mode>
Separate observed facts, reasoned inferences, and open questions.
Prefer breadth first, then go deeper only where the evidence changes the recommendation.
</research_mode>
```

### `dig_deeper_nudge`

Use for review and adversarial inspection.

```xml
<dig_deeper_nudge>
After you find the first plausible issue, check for second-order failures, empty-state behavior, retries, stale state, and rollback paths before you finalize.
</dig_deeper_nudge>
```

### `progress_updates`

Use when the run may take a while.

```xml
<progress_updates>
If you provide progress updates, keep them brief and outcome-based.
Mention only major phase changes or blockers.
</progress_updates>
```
