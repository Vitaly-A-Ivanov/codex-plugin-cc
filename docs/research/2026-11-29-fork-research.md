# Fork research: what other forks of openai/codex-plugin-cc built

Date: 29 Nov 2026

## How this was made

- **Data:** collected with `gh` on 29 Nov 2026. 2,484 forks were listed. 568 had been pushed to after
  they were created. Each of those was compared with upstream `main` on its own default branch, and 266
  had commits that upstream does not have. 7 could not be compared, mostly deleted forks. Work on other
  branches is not included.
- **Analysis:** a read-only Codex job (GPT-6.2 Sol, medium effort, 3 subagents plus the main agent)
  read the commits, file lists and patches of all 266 forks and wrote the report below. Chat:
  `codex://threads/01a228f8-0f98-77e0-9841-d1508f54722f`.
- **Checks by Claude:** 10 of the report's citations were checked against the data (commit exists in the
  named fork and changes the named file). All 10 held. Statements about tests and maturity come from
  commit and file data, not from running the forks' code.
- **Already in this fork:** four of the listed bug fixes were confirmed to apply here (app-server
  disconnect, parallel state updates, Unicode line splitting, duplicate session settings). They were
  added on 29 Nov 2026 in commits `eab9311`, `692f275`, `bb4eee4` and `f64d097`.
- **Ideas adopted the same day:** prompt text no longer read as flags (olaservo), `task --resume-id`
  (dmlsrc), read-only applied on resume (bookingseo), model and effort shown (theaspirational),
  `--no-browser` (idea from Dudeplayz), cancel reported only once Codex stopped (axisrow),
  `/codex:review-plan` (jhsimms), two-step adversarial review (MikeTV) and `--worktree` jobs that commit
  on their own branch and merge back into the checkout they started from (idea from peterdrier).
- **Decided against:** capacity fallback to another model (the design rules out silent model fallback),
  review-gate changes (the gate is off), separate thread commands, terminal and pane viewers, the job
  scheduler, image generation, structured output, job digest, model catalogue and the socket path guard.

---

# What the Codex plugin forks built

## Summary

I skimmed the commit and file lists for all 266 diverged forks in the 29 November 2026 snapshot and found **237 with substantive work**. The four batches contributed 66, 65, 59, and 47 forks. I counted forks separately when they carried the same implementation and excluded documentation-only changes, branding, routine configuration, and unrelated CI. The most useful reliability work keeps parallel jobs from losing state and makes stalled or disconnected jobs finish with a clear error, as in `webhead2oo9/codex-plugin-cc` (`70db9cad6`). The biggest workflow additions are steerable Codex threads, isolated write jobs, and independent plan reviews (`ywh1357` `3484b8694`, `peterdrier` `7eaace58c`, `jhsimms` `21a226637`). Several Mac-friendly forks add a live terminal or Claude pane alongside the desktop hand-off the reader already has (`dragon84867` `4d772f148`, `HuabeiYou` `f35aa82b`). The snapshot covers default branches and caps the commits, files, and patch text it shows, so test and usage claims below come from the snapshot and live behavior remains unverified.

## Most interesting ideas

Paths under `scripts/`, `commands/`, `prompts/`, and `hooks/` are relative to `plugins/codex/` unless shown in full. Coverage is based on the personal fork described in the brief.

### Threads and delegation

1. **Create, list, and follow up on persistent Codex threads.** `MoizIbnYousaf/codex-plugin-cc` implements `thread new`, `send`, and `list`, with fake-server tests for all three (`commands/thread.md`, `6befc603f`). `dmlsrc/codex-plugin-cc` also gives reviews persistent names and guards explicit resume against active jobs (`scripts/codex-companion.mjs`, `8f90c07f4`). Existing links cover opening a thread. These commands add terminal control.
2. **Ask a side question or redirect a running turn.** `ebrevdo/codex-plugin-cc` can branch into a temporary read-only thread or a durable fork (`commands/{side,fork}.md`, `a31c6a019`, `b23fe0bb7`). `ywh1357/codex-plugin-cc` checks the expected turn ID before steering (`scripts/lib/codex.mjs`, `3484b8694`). Both have targeted tests. The desktop hand-off gives some interactive access. These add controls from Claude.
3. **Give write jobs their own Git worktree.** `peterdrier/codex-plugin-cc` shows a diff including untracked files, lets the user keep or discard the work, and retains the worktree on conflict (`scripts/lib/{worktree,git}.mjs`, `7eaace58c`, `6b6472f9c`). Worktree tests are present. New.
4. **Schedule dependent jobs in parallel.** `eureka-pd/codex-plugin-cc` runs ready tasks concurrently within a budget and supports writers with a clean-tree requirement (`scripts/orchestration/{plan-contract,scheduler,worker-pool}.mjs`, `3444f60f4`, `0d722fc96`). Several orchestration test files. New and a sizeable change.
5. **Wait for the exact background job.** `Phantas-bootstrap/codex-plugin-cc` detaches the worker and polls to completion under `--wait`, with runtime tests for tasks and both review types (`scripts/codex-companion.mjs`, `081ea0544`). The Mac fork collects desktop results. This adds the same convenience for headless jobs.

### Reviews and safeguards

6. **Review a plan with a fixed prompt.** `jhsimms/codex-plugin-cc` sends the whole plan for an independent read and writes a report. Tests check prompt fidelity and model options (`commands/review-plan.md`, `prompts/review-plan.md`, `21a226637`). New.
7. **Gather evidence before formatting the verdict.** `MikeTV/codex-plugin-cc` separates a read-only investigation from a schema-constrained final review on the same thread (`prompts/adversarial-review-{investigate,finalize}.md`, `53f9e7512`, `cfa042350`). A fake multi-turn server exercises the flow. New.
8. **Skip repeat reviews of unchanged files.** `g3nx89/codex-plugin-cc` fingerprints the tree after an `ALLOW`, including file modes and symlink identity. It reviews again when the fingerprint cannot be calculated (`scripts/lib/runes-fingerprint.mjs`, `scripts/stop-review-gate-hook.mjs`, `ec566d8f4`, `90811b1f2`). Fingerprint and runtime tests. New.
9. **Check the sandbox before sending a resumed prompt.** `bookingseo/codex-plugin-cc` compares the loaded thread’s sandbox to the requested mode and handles a mismatch before submission (`scripts/lib/codex.mjs`, `4a1dcfeb8`). Tests cover switching in both directions. Older replies that omit sandbox data are accepted by the patch. The reader already passes `--read-only`. Checking the effective mode adds protection.

### Visibility and runtime controls

10. **Watch live progress in a Mac terminal.** `dragon84867/codex-plugin-cc` opens a live event observer in Ghostty, iTerm2, or tmux (`scripts/lib/{spawner,event-stream}.mjs`, `4d772f148`, `da677121f`). Versioned, with spawner and event tests. The desktop hand-off overlaps with viewing. A terminal observer adds visibility into headless jobs.
11. **Show Codex jobs in Claude’s own pane.** `HuabeiYou/codex-plugin-cc` integrates streamed output and retained history into the agents pane (`plugins/codex-native-prototype/hooks/{panel,protocol}.mjs`, `f35aa82b`, `34494d73`). Beta with pane tests and macOS acceptance scripts. New surface alongside the desktop hand-off.
12. **Ask the running Codex what it supports.** `ErneG/codex-plugin-cc` lists models and efforts, account limits, skills, and MCP servers through a separate client (`scripts/lib/{catalog,discovery}.mjs`, `30e06137f`). Catalog and command tests plus a runtime-version CI matrix. New. Picking the newest binary solves a different part of setup.
13. **Show what model and effort actually ran.** `theaspirational/codex-plugin-cc` saves and displays server-resolved settings with the job result (`scripts/lib/{codex,render,tracked-jobs}.mjs`, `4f76dfa41`, `b1eb256ca`). Fake-server tests. The reader’s config already sets the preference. This records the outcome.
14. **Choose MCP servers per job.** `Dudeplayz/codex-plugin-cc` enables or disables configured servers for a task or review (`scripts/lib/codex.mjs`, `ccd90def8`, `c28766993`). Config tests. The Mac fork already attaches Playwright. Per-job selection adds control for jobs that need a different tool set.
15. **Retry a capacity rejection on one selected fallback.** `amaledtuning/codex-plugin-cc` makes one opt-in retry on a specific capacity error, before any activity and only for read-only jobs (`scripts/lib/capacity-fallback.mjs`, `c1efb9ada`, `56757a21e`). Unit tests. New.
16. **Require a structured task result.** `dconchk/codex-plugin-cc` accepts an output schema and can send developer instructions separately from the task prompt (`scripts/codex-companion.mjs`, `f5316de11`, `47391e853`). Both paths have dedicated tests. New.
17. **Read a compact job digest.** `NguyenCong2k/codex-plugin-cc` extracts changed files, test results, and errors for polling, with credential redaction (`scripts/lib/digest.mjs`, `3f470bf4a`, `6e66ece76`). Digest tests. New.
18. **Generate an image job with references and a saved output.** `lifeodyssey/codex-plugin-cc` queues image jobs one at a time, accepts reference images, and saves an explicit output file (`commands/imagegen.md`, `scripts/lib/codex.mjs`, `9f1b9d148`, `4d64c02cd`). Route and runtime tests. New.

## Bug fixes worth taking

These fix bugs visible in the upstream-side code in the snapshot. Current upstream and the personal fork need comparison before applying them.

- **Lost parallel updates.** `gabrielsecco22/codex-plugin-cc`, `scripts/lib/state.mjs`, `cbf0668f6`. Lock the whole read–modify–write operation and replace the file atomically so one worker cannot erase another’s completion.
- **Jobs stuck after server exit.** `xjoker/codex-plugin-cc`, `scripts/{app-server-broker.mjs,lib/codex.mjs}`, `b7836f896`. Resolve the pending turn on disconnect and preserve a final answer already received.
- **Jobs stuck after worker exit.** `webhead2oo9/codex-plugin-cc`, `scripts/lib/job-control.mjs`, `70db9cad6`. Mark dead workers failed while keeping the job ID and log.
- **Cancellation reported too soon.** `axisrow/codex-plugin-cc`, `scripts/{codex-companion.mjs,lib/job-control.mjs}`, `36f11f71b`, `f67a09fdb`. Mark a detached job cancelled only after the remote turn confirms interruption.
- **macOS broker socket paths too long.** `patriyang/codex-plugin-cc`, `scripts/lib/broker-lifecycle.mjs`, `17dd9217d`. Fit the socket path within macOS’s 103-byte budget even under a long `TMPDIR`.
- **Valid JSON split into bogus lines.** `skress/codex-plugin-cc`, `scripts/lib/app-server.mjs`, `8705fef0e`. Frame messages on newline so Unicode line separators inside JSON and split UTF-8 chunks survive.
- **Prompt text treated as flags.** `olaservo/codex-plugin-cc`, `scripts/lib/args.mjs`, `e5b6a620`. Stop option parsing when the free-text prompt starts.
- **Session environment grows on every resume.** `rionmint/codex-plugin-cc`, `scripts/session-lifecycle-hook.mjs`, `7f8ef6843`. Keep one export per variable across repeated starts and compactions.
- **Review failure hidden by a runtime warning.** `fabiogioachin/codex-plugin-cc`, `scripts/stop-review-gate-hook.mjs`, `1d327fcd6`. Prefer the task error carried by the companion’s JSON.

## Ports and spin-offs

- `DuncanSchouten/gemini-plugin-cc` — Gemini CLI with streamed NDJSON (`1367df70a`).
- `kozaksv/gemini-plugin-cc` — Gemini CLI over ACP (`a5e3e0838`).
- `pleaseai/gemini-plugin-cc` — headless Gemini CLI (`4db1df3d2`).
- `zeero/codex-plugin-cc` — Gemini alongside Codex (`c2e9257d3`).
- `gaduviera/qwen-plugin-cc` — Qwen Code (`274e8254f`).
- `Kagandi/pi-plugin-cc` — Pi over RPC (`5f740fd5a`).
- `axAilotl/pi-plugin-cc` — Pi agent harness (`20487614b`).
- `cuongducle/pi-plugin` — Pi with GLM-5.2 (`c245e7511`).
- `plutospp/codex-plugin-cc` — Oh My Pi, with distinct review, rescue, and commit profiles (`aa88a4628`, `769686804`).
- `thematrixdev/grok-plugin-cc` — xAI Grok CLI (`de3bd8e9d`).
- `1llum1n4t1s/KG.grok-plugin-cc` — Grok Build over ACP (`946781261`).
- `Reederey87/claude-code-cli-companions` — Grok Build alongside Codex (`30df7201d`).
- `spiceai/grok-plugin-cc` — streamed Grok Build jobs with resume (`4bf868cbe`).
- `spiceai/antigravity-plugin-cc` — identical Grok patches to the previous fork. Antigravity support is not verified (`4bf868cbe`).
- `mmm1h/codex-plugin-grok` — runs Codex inside Grok Build (`2158ad49c`).
- `raganu-beka/copilot-plugin-cc` — GitHub Copilot CLI jobs (`c10346e16`).
- `Marcin-Duszynski/gpt-plugin-cc` — Codex and Copilot backends (`ad63c8299`).
- `NguyenNhan1610/codex-copilot-plugin-cc` — Codex, Copilot, and Claude selector (`382193113`).
- `LaChimere/codex-plugin` — Codex inside Copilot, with transcript import (`09261f04c`).
- `shivchander/codex-plugin-cc-cursor` — Cursor agent behind the existing commands (`54843eae7`).
- `tekierz/dalts-bazar` — separate Cursor plugin alongside Codex (`a194729e1`).
- `rmmaf/agy-plugin-cc` — headless Antigravity plus research and knowledge commands (`d892533b0`, `cc63fb22b`).
- `adambenhassen/agy-plugin-cc` — Antigravity print-mode runner (`9cc398782`).
- `BergaBruh/antigravity-plugin-cc` — Antigravity subprocess runtime (`4d92ab500`).
- `jhuQwQ/agy-plugin-cc` — Antigravity with plugin-owned profiles (`1f77ae60`).
- `AndreCosta101/gemini-plugin-andre` — Gemini-branded port that defaults to Antigravity (`b438b1d6`).
- `Riso-extension-factory/worker-plugin-cc` — Codex account routing and Antigravity backend (`a8ae3256d`, `41515f17a`).
- `kronflux/agent-plugin-cc` — Codex and Antigravity behind provider-specific commands (`e8e934d3a`).
- `y-cruce/codex-plugin-cc` — adds Antigravity as an ACP executor (`d1d814997`).
- `Weihong-Liu/codex-plugin-agy` — native Antigravity host for Codex (`3cd5fa81c`).
- `zhi1ong/codex-plugin-cc` — Antigravity host with its own manifest and hooks (`567190455`, `33a8a3937`).
- `axiomates/codex-plugin-cc` — Codex inside Axiomate (`cd2ebc2e7`).
- `TheEdoRan/codex-plugin-oc` — Codex inside OpenCode (`654c9a9e6`).
- `vitry/codex-plugin-zcode` — Codex via MCP inside ZCode (`69c484858`).
- `moabualruz/claude-plugin-codex` — Claude inside Codex (`85bdac7b1`).
- `JamesHuang1018/codex-plugin-cc` — Codex delegates to Claude Code over MCP (`86f0d0327`).
- `tensakulabs/multi-llm-plugin-cc` — unified commands for Codex, Gemini, Grok, and Z.ai GLM (`d95eb35f`, `d3db0a8d`).
- `Ivan-Malinovski/relay-cc-plugin` — generic LLM endpoint connector (`af9286f29`, `2c38495f4`).
- `LeoLin990405/cn-cc` — launches Claude Code against several Chinese model providers (`b19a9023a`).
- `aobatact/codex-fugu-plugin-cc` — Codex transport configured for Sakana Fugu (`f0fb613e4`).
- `Jose062797/ollama-plugin-cc` — Codex with local Ollama and separate state (`fc8dfa737`).
- `DCSdevelop/localcodex-plugin-cc` — local models via LM Studio (`e8afd8601`).
- `hopecommon/codex-companion` — standalone companion with a host-neutral skill (`766cd8218`).
- `afq984/codex-jj-review-cc` — Rust reviewer for Jujutsu using a temporary `jj` workspace (`1b8e1697`, `f65077ca`).
- `s10/codex-plugin-cc` — Bun replaces Node.js across commands and hooks (`3a671cdeb`).

## Top 5 to adopt

1. **Check read-only on resume.** `bookingseo` (`4a1dcfeb8`) addresses a gap that matters for research on an existing thread. **Small**, one runtime path and focused tests. Define how to handle older replies that omit the sandbox.
2. **Bound hangs and close out dead jobs.** Combine the timeout and worker checks from `webhead2oo9` (`70db9cad6`) with the disconnect handling from `xjoker` (`b7836f896`). These cover jobs whose broker already exists and whose turn or worker stops responding. **Medium**, across the app-server, turn, and job-status paths.
3. **Protect parallel updates.** Start with the lock and atomic write from `gabrielsecco22` (`cbf0668f6`). This keeps status reliable when several jobs finish together. **Medium**, shared state, its writers, and a multiprocess test.
4. **Record the effective model and effort.** Take the reporting change from `theaspirational` (`4f76dfa41`, `b1eb256ca`). It fits next to the existing thread link and makes unexpected settings visible. **Small**, a few fields across runtime, storage, and rendering.
5. **Resume by exact thread ID.** Start with `dmlsrc` (`8f90c07f4`) and its guard against concurrent use of the same thread. It gives the reader a direct follow-up path from an existing thread link. **Small to medium**, argument parsing, thread selection, and tests.

