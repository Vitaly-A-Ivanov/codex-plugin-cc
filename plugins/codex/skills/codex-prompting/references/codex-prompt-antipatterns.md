# Codex Prompt Anti-Patterns

Avoid these when prompting Codex.

## Vague task framing

Bad:

```text
Take a look at this and let me know what you think.
```

Better:

```xml
<task>
Review this change for material correctness and regression risks.
</task>
```

## Missing output contract

Bad:

```text
Investigate and report back.
```

Better:

```xml
<structured_output_contract>
Return:
1. root cause
2. evidence
3. smallest safe next step
</structured_output_contract>
```

## No follow-through default

Bad:

```text
Debug this failure.
```

Better:

```xml
<default_follow_through_policy>
Keep going until you have enough evidence to identify the root cause confidently.
</default_follow_through_policy>
```

## Asking for more reasoning instead of a better contract

Bad:

```text
Think harder and be very smart.
```

Better:

```xml
<verification_loop>
Before finalizing, verify that the answer matches the observed evidence and task requirements.
</verification_loop>
```

## Mixing unrelated jobs into one run

Bad:

```text
Review this diff, fix the bug you find, update the docs, and suggest a roadmap.
```

Better:
- Run review first.
- Run a separate fix prompt if needed.
- Use a third run for docs or roadmap work.

## Unsupported certainty

Bad:

```text
Tell me exactly why production failed.
```

Better:

```xml
<grounding_rules>
Ground every claim in the provided context or tool outputs.
If a point is an inference, label it clearly.
</grounding_rules>
```

## Shouting and repeating rules

Bad:

```text
NEVER change unrelated files. IMPORTANT: do NOT touch other files. Remember, ask before changing anything.
```

Better: state the rule once, in plain words, and keep capitals for true invariants.

```xml
<action_safety>
Keep changes tightly scoped to the stated task.
</action_safety>
```

## "Be concise" instead of an output shape

Bad:

```text
Be concise. Keep it short.
```

Better:

```xml
<structured_output_contract>
Return:
1. what changed
2. checks run and their results
3. anything left open
</structured_output_contract>
```

## Asking permission for in-scope work

Bad:

```text
Fix the bug, but ask me before editing any file.
```

Better: for a fix request, let Codex make in-scope edits and run checks; ask only before external writes, destructive actions, or a change of scope. For a diagnosis-only request, use `--read-only` instead.

## Ending on a plan

Bad:

```text
Figure out what is wrong and tell me what you would do.
```

when the user asked for the fix. Better:

```xml
<completeness_contract>
Resolve the task fully before stopping. Do not end on a plan when the next step is within the task: take it.
</completeness_contract>
```
