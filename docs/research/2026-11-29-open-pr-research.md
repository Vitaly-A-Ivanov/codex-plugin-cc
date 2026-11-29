# Open pull requests in openai/codex-plugin-cc: what is worth adopting

Date: 29 Nov 2026

## How this was made

- **Data:** all 252 open pull requests, collected with `gh` on 29 Nov 2026: description, up to 15
  conversation comments, changed files and patches (cut at 6,000 characters each).
- **Analysis:** a read-only Codex job through this plugin (GPT-6.2 Sol, medium effort, `--no-browser`,
  3 subagents plus the main agent) compared every pull request with this fork's `main` at `5a282d1`. Chat:
  `codex://threads/01a2296a-1f83-7191-b75f-15fdc7adfe92`.
- **Checks by Claude:** the sizes and tests of the top-ranked pull requests (#491, #843, #853, #809, #302,
  #465, #707) match the data, and three of the reported bugs were confirmed in the fork's code: the
  session-end hook shuts down the shared broker, app-server requests have no time limit, and turn completion
  is inferred after a final answer without subagent activity. Other claims were not run or tested.
- **Found while running it:** the result line showed `effort high` although the turn ran at `medium` (a bug
  in the fork's model-and-effort display, commit `df59c0e`).
- **Adopted the same day:** the effort display fix (`2e3d420`), #465 (`e90749e`), #843/#853/#809
  (`f93a471`), #302 requests and #710 terminal errors (`75d72b7`), #491/#355/#749 (`cc518cc`) and #707
  (`f3b8235`), each adapted to this fork and written test-first by Codex, reviewed by Claude.
- **Second batch, same day:** #547 (`6558687`), #677 (`81f2263`), #429 (`5beabc0`), #774 (`a7feda6`),
  #683 (`b83b999`), #840 (`03e126f`), #658 (`1bb7f9a`), the #462 `codex-reviewer` agent (`c4d54b1`) and #560
  `--session-context` with secret redaction (`b63d9e9`).

---

# Open PRs worth bringing into the personal Codex fork

## 1. Summary

I skimmed all **252 open PRs** in the 29 November 2026 snapshot against the fork’s `main` at `5a282d1`. **232 were substantive**, counting duplicate PRs individually. Of those, **44** have their main behavior covered, **69** address remaining bugs or hardening gaps, **16** propose features worth considering, and **103** are lower priority. I skipped **20** documentation, test-only, CI, or incidental changes.

The strongest candidates protect running jobs from session cleanup, prevent premature or indefinite turn completion, release broker-held resources, and stop failed reviews from displaying approvals. The fork already has the main state-locking, disconnect, exact-resume, and worktree improvements.

**Evidence.** I checked the cited fork paths by reading code. Test references mean tests visible in PR patches. Comment counts come from the index and can include bots. Live behavior, test execution, and compatibility beyond the captured patches are **not verified**. Sizes are whole-PR `+added/−deleted` counts. Paths below are relative to `plugins/codex/`.

## 2. Bug fixes the fork still needs

| Bug and fork evidence | Best PR and related work |
|---|---|
| **Closing Claude can stop another session’s job or kill its own detached job.** `scripts/session-lifecycle-hook.mjs` → `handleSessionEnd` shuts down the shared broker and trusts its saved PID. `cleanupSessionJobs` kills same-session workers and removes ordinary task history. `scripts/app-server-broker.mjs` → `main` accepts shutdown while busy. | **#491** `+755/−66`, tested, is the smaller basis for broker-owned shutdown. **#623** has broader tests and an independent macOS test report in comments. Use **#355** `+168/−5` for detached-job survival and **#749** `+72/−7` for stale PID protection. **#567** `+102/−17` preserves resume history. Related bundles #381, #439, #518. |
| **A connected server can leave a job waiting indefinitely.** `scripts/lib/app-server.mjs` → `AppServerClientBase.request` has no reply deadline. `scripts/lib/codex.mjs` → `captureTurn` waits for completion or disconnect, and `applyTurnNotification` records terminal errors without settling the turn. The broker’s `routeNotification` releases streams on `turn/completed`. | **#302** `+153/−1` has focused fake-server tests for silent requests and turns. Adapt the abandoned-turn cleanup from #361 and terminal-error handling from **#710** `+261/−7`. Related #376, #390, #184. Return a failure with partial output if available. |
| **A task can finish before its actual answer, or keep buffering events after it has started.** In `scripts/lib/codex.mjs`, `recordItem` accepts async final messages, `scheduleInferredCompletion` starts a 250 ms fallback without requiring subagent activity, and `captureTurn` keeps buffering if the start response omits its turn ID. | Take **#843** `+46/−2`, **#853** `+40/−1`, and **#809** `+62/−3` together. Each has focused fake-server tests. The first two cover distinct early-completion cases. |
| **Finished threads remain subscribed in the shared broker.** `scripts/app-server-broker.mjs` → `main`/`removeSocket` drops routing without unsubscribing. `scripts/lib/codex.mjs` → `runAppServerTurn` and `runAppServerReview` have no normal unsubscribe path. Thread-scoped MCP process accumulation was reported on macOS. | **#707** `+1364/−89`, four files, has ownership and race tests, 31 comments, and an independent process comparison reported in discussion. **#850** `+395/−63` is smaller and has unresolved bot findings in the snapshot. |
| **A failed adversarial verdict can render as an approval.** `scripts/codex-companion.mjs` → `executeReviewRun` suppresses output on investigation failure but can still send a failed final turn’s text to `scripts/lib/codex.mjs` → `parseStructuredOutput`. That function accepts valid JSON regardless of exit status. | **#465** `+88/−4`, with an interim-approval regression test. Apply #583 `+78/−1` for fenced JSON only on successful turns. |
| **Long foreground work can die with the caller, and a detached worker can start before its job exists.** `scripts/codex-companion.mjs` → `handleTask` runs foreground work inline, and `enqueueBackgroundTask` spawns before writing the request. | **#667** `+357/−28` for record-before-spawn, with runtime tests and review discussion. **#372** `+315/−21` for tested detached execution, #550 for a smaller recovery hint. See #590 below for returning the exact job ID. |
| **A successful transfer can appear to fail or use stale Claude context.** `scripts/lib/codex.mjs` → `requestExternalAgentSessionImport` discards completion details and `importedThreadIdForSource` recomputes the transcript hash after import. `scripts/lib/claude-session-transfer.mjs` → `resolveClaudeSessionPath` can use the parent transcript after a fork and conflate missing project root with missing source. | **#838** `+174/−27`, tested, four comments, uses the matching native result first. Related #701, #469, #835. **#624** `+157/−6` handles forked sessions, and #534 `+25/−2` improves the missing-root diagnostic. |

Smaller fixes worth taking when touching the same code:

- **Broker startup and setup.** `scripts/lib/broker-lifecycle.mjs` → `waitForBrokerEndpoint` and `scripts/lib/app-server.mjs` → `BrokerCodexAppServerClient.initialize` lack a connect deadline (**#773** `+83/−8`). `ensureBrokerSession` can unlink a live endpoint after a failed probe (**#768** `+169/−1`, #404) or leave a newly spawned child alive after startup fails (**#566** `+119/−3`, #762, #343). `scripts/lib/codex.mjs` → `getCodexAuthStatus` can interpret a busy broker as logged out (**#715** `+289/−23`). `hooks/hooks.json` gives SessionEnd five seconds. **#755** `+55/−2` aligns the manifest and shutdown deadline (#829, #780). Host enforcement of the three-second limit is **not verified**.
- **Review inputs.** `scripts/lib/git.mjs` → `resolveReviewTarget` accepts an unresolved base and collects working-tree state even for an explicit branch (**#658** `+231/−19`, #294, #290, #415). `buildBranchComparison` reads moving refs across calls (**#840** `+131/−11`). `collectWorkingTreeContext` inlines untracked files without an aggregate cap (**#461** `+71/−3`), and `getWorkingTreeState`/`formatSection` can misrender status and non-ASCII paths (**#817** `+37/−9`). `scripts/codex-companion.mjs` → `handleReviewCommand` skips the task model-alias normalization (**#688** `+48/−1`).
- **Arguments and hook input.** In `scripts/codex-companion.mjs`, `normalizeArgv`/`readTaskPrompt` can reshape quoted or multiline text (**#555** `+68/−9`, #816), and `main` can treat prompt text as help (**#547** `+130`). `scripts/lib/args.mjs` → `parseArgs` drops text after a second equals sign (**#808** `+98/−1`, #816). Both hook scripts’ `readHookInput` can throw on transient nonblocking reads (**#165** `+68/−8`, #189, #132, #150). `handleSessionStart` and `scripts/lib/state.mjs` → `resolveStateDir` share the generic `CLAUDE_PLUGIN_DATA` variable across plugins (**#683** `+132/−13`, #339).
- **Progress, output, and process status.** `scripts/lib/codex.mjs` → `collectTouchedFiles` includes failed edits and misses rename destinations (**#847** `+205`), `describeStartedItem` assumes `changes` exists (**#775** `+30/−1`), and `shorten` can split an emoji (**#800** `+28/−2`). `scripts/lib/job-control.mjs` → `readJobProgressPreview` drops bracketed text (**#845** `+156/−12`) and `resolveResultJob` can reject an active ID before explaining its status (**#504** `+46/−4`). `scripts/lib/render.mjs` → `escapeMarkdownCell` and `appendActiveJobsTable` mishandle escaped pipes and emit raw HTML (**#831** `+23/−2`, **#599** `+2/−2`). `handleStatus` leaves text waits looking successful after a timeout (**#774** `+75/−3`). `scripts/lib/process.mjs` → `runCommand` maps signal exits to success (**#429** `+46/−2`), and `terminateProcessTree` skips the PID fallback on group `ESRCH` (**#787** `+42/−12`). #574 `+262/−8` also addresses misleading availability and result status in `getCodexAvailability`/`buildResultStatus`.

## 3. Features worth adopting

| Feature | Maturity and fit |
|---|---|
| **Durable foreground wait with a recoverable job ID** | **#590** `+174/−22`, runtime test, one indexed comment. Adapt `scripts/codex-companion.mjs` → `handleTask`/`runForegroundCommand` after #667. Keep the existing `--in-app` path and preserve `--worktree` ownership and `--resume-id` links. |
| **Turn a specific review into a rescue task** | **#299** `+1590/−6`, command/runtime tests, zero comments. Take explicit `--from-review` in `scripts/codex-companion.mjs` → `handleTask`. #129 uses a global last-review file. The explicit job ID fits parallel reviews and lets `config.toml` govern rescue permissions. |
| **Per-run effort for adversarial review** | **#677** `+100/−6`, tests and seven comments, with #746 as a smaller alternative. Pass the validated effort through `handleReviewCommand`/`executeReviewRun` for both turns, as `/codex:review-plan` already does for its own run. |
| **Optional session history controls** | **#779** `+151/−10`, runtime tests, one comment, adds disposable CLI tasks via `executePromptRun` and `scripts/lib/codex.mjs` → `runAppServerTurn`. **#557** `+7/−2`, tests and four comments, supplies the inverse idea for `runAppServerReview`: retain a review on request. Keep disposable jobs incompatible with resume and desktop handoff. #569, a tested draft `+21/−7` with zero comments, adds desktop thread metadata in `buildThreadParams`. Actual Desktop visibility is **not verified**. |
| **Find or recover an exact result** | **#556** `+345/−21`, tests, four comments and unresolved bot findings. Add exact-ID lookup across workspace registries to `scripts/lib/job-control.mjs` → `buildSingleJobSnapshot`/`resolveResultJob`. **#578** `+447/−9`, tests and four comments, adds local transcript recovery via `scripts/lib/rollout.mjs`. Require the exact thread and turn and label partial text. |
| **Opt-in context and review tools** | **#560** `+810/−9`, tests, one indexed comment, adds a bounded Claude brief via `scripts/lib/claude-context-brief.mjs`. **#462** `+89/−1`, command tests, four indexed comments, adds a read-only `agents/codex-reviewer.md`. **#606** `+2186/−118`, tests and 19 indexed comments, adds a second pass over native findings. Take the independent check before considering its hook machinery. **#317** `+635/−19`, tests and one indexed comment, adds direct CLI and goal commands. Goal RPC compatibility is **not verified**. Preserve explicit resume selection and ChatGPT sign-in. |
| **Cleaner titles and progress** | **#792** `+57/−1`, runtime test, zero comments, derives titles from `<task>` in `scripts/lib/codex.mjs` → `buildTaskThreadName`. **#625** `+49/−5`, runtime tests, one comment, reduces dynamic-tool chatter in `scripts/lib/tracked-jobs.mjs` → `createProgressReporter`. Keep event logs and Playwright progress available. |

## 4. Already covered by the fork

- Session export deduplication in `scripts/session-lifecycle-hook.mjs` → `updateEnvFile` #854, #748, #668, #657, #558, #386.
- Idle shutdown, broker scans, child exit, and shutdown timeout in `scripts/app-server-broker.mjs` and `scripts/lib/broker-{scan,lifecycle}.mjs` #836, #680, #660, #580, #490, #457, #453, #300, #293.
- Atomic state updates, disconnect handling, and dead-worker status in `scripts/lib/{state,codex,job-control}.mjs` #797, #685, #689, #425, #497, #460, #243, #297.
- Prompt flag cutoff, config-led task permissions, exact resume, model efforts, and broker refresh in `scripts/codex-companion.mjs` and `scripts/lib/{args,codex,efforts,broker-lifecycle}.mjs` #702, #806, #761, #719, #616, #637, #613, #475, #471. Effective network-policy inheritance for #613 was **not verified** at runtime.
- Two-turn adversarial review, plan review, and isolated worktree jobs in `scripts/codex-companion.mjs` and `scripts/lib/{codex,plan-review,worktree}.mjs` #407, #328, #327, #136, #137.
- JSON results, buffered thread metadata, test isolation, and rescue/prompting guidance in `scripts/lib/codex.mjs`, `tests/helpers.mjs`, `agents/codex-rescue.md`, and `skills/codex-prompting/` #593, #581, #456, #307, #366, #319, #249.

## 5. Not worth it for this fork

- Broad lifecycle rewrites, alternate waits, and account switching in `scripts/{codex-companion,app-server-broker,session-lifecycle-hook}.mjs`, `scripts/lib/{app-server,broker-lifecycle,state}.mjs`, and `hooks/hooks.json` #851, #541, #814, #802, #652, #696, #346, #691, #666, #650, #672, #619, #694, #642, #579, #713, #311, #747, #332, #325, #246, #214, #347, #303, #369, #435, #449.
- Stop review gate changes in `scripts/stop-review-gate-hook.mjs` and `hooks/hooks.json`. The personal workflow leaves it off. #385, #662, #772, #709, #682, #442, #573, #568, #544, #353, #422, #396, #352, #20.
- Permission and provider overrides, blanket MCP consent, and niche launch flags or prompt restrictions in `scripts/{codex-companion,lib/codex,lib/app-server,lib/process}.mjs` #742, #724, #419, #641, #575, #494, #426, #501, #408, #360, #226, #147, #256, #209, #190, #289, #712.
- Windows-specific launch, teardown, and build changes in `scripts/lib/{process,app-server,broker-lifecycle}.mjs`, `hooks/hooks.json`, and `package.json` #849, #577, #735, #776, #770, #451, #484, #438.
- Other agents and hosts, extra VCS support, panes, image generation, fanout, and direct usage endpoints in `commands/`, `agents/`, and `scripts/codex-companion.mjs` #638, #586, #488, #492, #359, #357, #351, #340, #292, #291, #271, #206, #146, #1, #149, #152, #103, #72.
- Wrapper and prompt alternatives in `commands/`, `agents/`, and `scripts/{codex-companion,lib/codex,lib/args,lib/app-server}.mjs`. Prefer the narrower fixes above. #805, #716, #714, #681, #692, #674, #608, #690, #617, #584, #532, #523, #296, #314, #313, #255, #156, #139, #157.

## 6. Top five to adopt

1. **#491 with #355 and #749** to keep SessionEnd from interrupting live work or acting on a stale PID.
2. **#843, #853, and #809** to fix three distinct turn-event errors with small, tested patches.
3. **#302 with the cleanup from #361 and terminal errors from #710** to bound live hangs and release the broker afterward.
4. **#465** to prevent a failed review from displaying a valid-looking approval.
5. **#707** to release thread-scoped resources in a long-lived broker while preserving shared subscriptions.

