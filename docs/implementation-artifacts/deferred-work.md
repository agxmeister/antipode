# Deferred work

- source_spec: `docs/implementation-artifacts/spec-1-1-scaffold-and-operations-envelope.md`
  summary: Add CLI tests for usage, help, unknown-command and extra-argument exit codes.
  evidence: `src/app/cli.ts` argument handling has no test, so an inverted exit code or a dropped `rest.length` guard would ship green (review pass 1, #3).
  resolved: `test/app/cli.test.ts` "antipod argument handling" covers help/`-h`/no command, unknown command and option, and extra arguments.
- source_spec: `docs/implementation-artifacts/spec-1-1-scaffold-and-operations-envelope.md`
  summary: Add a verify script or CI step that chains typecheck, lint, build and test, and smoke-runs `node dist/app/cli.js help`.
  evidence: `pnpm test` runs `src/` only, while launchd and upgrade run `dist/` (review pass 1, #5).
  resolved: `pnpm verify` chains typecheck, lint, build and test, then runs `node dist/app/cli.js help`.
- source_spec: `docs/implementation-artifacts/spec-1-1-scaffold-and-operations-envelope.md`
  summary: Revisit `antipod upgrade` ordering (migrate before kickstart) before the first destructive migration; consider stopping the agent first, or a pre-upgrade backup.
  evidence: unverified, medium if true. The old daemon checks the schema only at boot, so a failed kickstart leaves it on a newer schema; AD-23 fixes the order. Settle by checking whether any migration drops or renames columns (review pass 1, #10).
  resolved: settled 2026-12-18 for the current schema: migrations 0001–0016 only add tables and nullable or defaulted columns (no drop, rename or table rebuild), so an old daemon runs on the newer schema. Reopen with the first destructive migration.
- source_spec: `docs/implementation-artifacts/spec-1-2-coordinator-core.md`
  summary: Make Integration and Release effects safe under pause, cancel or amendment: the `integrate`/`run_release` handler must re-check Task state before each step and `resume` must not queue a second one.
  evidence: medium. `pause` from `integrating` (allowed by AD-3) leaves the pending `integrate` effect running and `resume` re-enters `integrating`, pushing another `integrate`. Settle in story 1-12 with a state check in the handler and idempotency per Task, or a new cancel effect (review pass 1, #12).
  resolved: story 1-12 makes `integrating` a Stage; `pause`/`cancel` emit `cancel_stage`, which `Integration.cancel` honours mid-rebase or mid-test, and `resume` re-runs the integration (`test/app/loop.test.ts:1120`).
- source_spec: `docs/implementation-artifacts/spec-1-2-coordinator-core.md`
  summary: Decide whether `resume` should keep the Stage's attempt count instead of starting a fresh Stage at attempt 1.
  evidence: Seen in the story 1-2 walkthrough demo: `enter()` on `resume` starts attempt 1, so pausing and resuming gives a failing Stage a new set of AD-4 retries. Defensible, since AD-4 counts retries per Stage and the Owner chose to resume; undecided by the Owner.
- source_spec: `docs/implementation-artifacts/spec-1-2-coordinator-core.md`
  summary: The `start_stage`/`run_test_step` handlers must apply `stage_failed` themselves when a launch throws.
  evidence: `failed` effects are terminal (Owner decision on #6), so a throwing launch leaves its Stage `starting` and the Task idle until the next boot's recovery. Settle in the story that registers the launch handlers (1-6/1-7).
  resolved: implemented in story 1-7: `Stages.#fail` (`src/app/stages.ts`) and `src/app/test-step.ts` apply `stage_failed` when a launch throws.
- source_spec: `docs/implementation-artifacts/spec-1-3-scheduler-gates.md`
  summary: Reject dependency cycles and dependencies on a bootstrap Task when dependencies are recorded, or emit `deps_unsatisfiable` for them.
  evidence: medium. `isMergedToMain` never counts a bootstrap Task and the scheduler only treats `cancelled` as unsatisfiable, so such a Task waits in `waiting_on_dependencies` forever. Settle in story 1-8, which records dependencies on approval (review pass 1, #7).
  resolved: implemented in story 1-8: `src/core/coordinator/drafts.ts` refuses a bootstrap dependency and a cycle when dependencies are recorded.
- source_spec: `docs/implementation-artifacts/spec-1-4-telegram-adapter.md`
  summary: Route through `bmad-correct-course` adding `delivery_failed` to AD-10's list of kinds sent with sound.
  evidence: AD-10 says "a loud delivery-failure notice is queued" and EXPERIENCE.md calls it loud, but the `disable_notification` exception list in the same bullet leaves it out. Owner decision 2026-11-11: loud for now.
- source_spec: `docs/implementation-artifacts/spec-1-4-telegram-adapter.md`
  summary: Route through `bmad-correct-course` replacing AD-10's `❌` failure reaction with a reaction the Bot API accepts, or with the reply alone.
  evidence: high. `setMessageReaction` accepts only Telegram's standard reaction set, which lists `👀` and `👎` but not `❌` (grammY 1.46 `ReactionTypeEmoji`). `TelegramMessenger.failAck` sends `❌` as AD-10 says; Telegram will refuse it, the refusal is logged and the reply still goes out.
  resolved: Sprint Change Proposal 2026-12-01 (`👎`), built in spec-1-11-failure-feedback.
- source_spec: `docs/implementation-artifacts/spec-1-4-telegram-adapter.md`
  summary: Surface a `getUpdates` that keeps failing with 401 (revoked token) or 409 (second poller or webhook) somewhere the Owner sees it, and consider `deleteWebhook` at start.
  evidence: medium. `Poller.#run` retries every error with backoff and logs only `telegram_poll_failed` warnings, so Telegram silently goes deaf. Telegram is the broken channel, so the surface (daemon status, CLI, or plist exit) is an Owner decision (review pass 1, #9).
  resolved: Sprint Change Proposal 2026-12-19, built in spec-1-4-telegram-channel-health: `telegram.channel` health, a desktop alert through `Alerter`, `telegram_down`/`telegram_back` notices, the sender holding rows on 401, `deleteWebhook` only on a webhook 409 (one that returns in the same streak counts as another poller, SCP 2026-12-20), and `antipod status`.
- source_spec: `docs/implementation-artifacts/spec-1-4-telegram-adapter.md`
  summary: Test that a `notify` with an unregistered `notice_kind` marks its effect `failed` and queues nothing, and decide whether the Owner should see it.
  evidence: low today, since only the two usage-window kinds are emitted and both have templates. Settle in the first story that emits a new kind (1-11/1-14) (review pass 1, #8).
  resolved: tested in story 1-11 (`test/adapters/telegram/review.test.ts`, "notice templates"): the effect fails `no template for notice <kind>` and nothing is queued; every kind the Coordinator emits has a template. The Owner still sees nothing for it (effect row and log only), as spec 1-11 asks.
- source_spec: `docs/implementation-artifacts/spec-1-4-telegram-adapter.md`
  summary: A command or text handler that throws must still give the Owner a reply: catch in the handler and queue an `outbox` notice (and `failAck`), or add one central catch in `Poller.#onMessage` that does it for every handler.
  evidence: medium. `Poller.handleUpdate` (`src/adapters/telegram/poller.ts:228`) logs `telegram_update_failed` and advances `telegram.last_update_id`, so the Owner's message is consumed with only `👀` and no reply, against AGENTS.md's rule that a failure the Owner must see becomes an `outbox` notice. Settle in the first story that registers a handler (1-5 `/register`, then 1-8 Intake, 1-15 commands). Raised in the story 1-4 walkthrough detail pass; Owner chose to carry it forward.
  resolved: Owner decision 2026-11-12, implemented as one central catch in `src/adapters/telegram/poller.ts` that answers the failed message through `failAck` with the reason.
- source_spec: `docs/implementation-artifacts/spec-1-6-pid-reuse-guard.md`
  summary: Check that a host step's recorded start time survives a wall-clock step on the Linux VM host, or widen `START_TOLERANCE_S`.
  evidence: unverified, medium if true. Linux `ps` derives start from boot time plus ticks, so an NTP step between spawn and boot recovery could push a live step outside the 2 s tolerance and spare it while its lease is cleared. Settle by stepping the clock on the VM host with a live step (review pass 1, #5).
- source_spec: `docs/implementation-artifacts/spec-1-7-claude-cli-agentrunner-and-role-configs.md`
  summary: Make the Stage runner end the whole process group (SIGKILL after a second grace, resolve on leader exit) instead of trusting `claude` to exit on SIGTERM and close stdout.
  evidence: Unverified (would be medium): a group member ignoring SIGTERM or holding stdout keeps `run()` and daemon shutdown pending. Settle with real `claude` by leaving a SIGTERM-ignoring child in a Stage's group.
  resolved: implemented in `docs/implementation-artifacts/spec-1-7-stage-process-group-and-orphans.md`: `ClaudeCliRunner` SIGKILLs the group after a second grace, settles on the leader's exit, SIGKILLs surviving members and bounds the stdio wait.
- source_spec: `docs/implementation-artifacts/spec-1-7-claude-cli-agentrunner-and-role-configs.md`
  summary: Record Stage pids like host steps so boot recovery kills an orphaned `claude` before relaunching in the same worktree.
  evidence: Unverified (would be medium): after a daemon crash AD-18 fails the Stage `restart` and relaunches while the old process may still run; it probably dies on EPIPE at its next stream-json write. Settle by SIGKILLing the daemon mid-Stage with real `claude`.
  resolved: implemented in `docs/implementation-artifacts/spec-1-7-stage-process-group-and-orphans.md`: every Stage writes `data/stages/<stage_id>/pid`, and boot SIGKILLs the recorded group of each `starting`/`running` Stage (same reused-pid guard as host steps) before `recover()`.
- source_spec: `docs/implementation-artifacts/spec-1-7-claude-cli-agentrunner-and-role-configs.md`
  summary: Carry a Stage failure's detail (launch error message, exit code and stderr tail, the failing schema path) into `stage_failed` and the Stuck notice, so the Owner sees why without reading logs.
  evidence: Review pass 1 finding #21; Owner asked for it as a follow-up (2026-11-15). Today `stage_failed` carries only the fixed reason name, so the Stuck notice reads "last failure: launch" while the cause (for example "no Role reviewer", "ANTHROPIC_API_KEY is not set") is only in the log. Needs a spec change: the 1-7 frozen matrix says "with the reason logged".
  resolved: Sprint Change Proposal 2026-12-01 (one clipped `detail` line), built in spec-1-11-failure-feedback.
- source_spec: `docs/implementation-artifacts/spec-1-7-claude-cli-agentrunner-and-role-configs.md`
  summary: Run the spec's Owner-run manual check with real `claude` and a scratch `ANTIPOD_HOME`: a shipped Implementer Stage cannot write `.antipod/tasks/x.yaml` or read `$ANTIPOD_HOME/config.yaml`, ignores an `allow: ["Bash(*)"]` planted in the worktree's `.claude/settings.local.json`, lists no MCP server beyond the Role's `mcp.json`, and the materialized `permissions.json` holds `//`-prefixed realpath'd absolute rules with one deny per sibling worktree.
  evidence: Unverified, high if wrong. Fake-`claude` tests assert the argv and the rule text, not enforcement; Stage containment rests on Claude Code reading `--setting-sources ''` as no source and `//path` rules as absolute. Owner deferred it in the story 1-7 walkthrough (2026-11-16); run before Stages run unattended on a real Project, together with the SIGTERM-grace and orphan checks above.
- source_spec: `docs/implementation-artifacts/spec-1-8-intake-drafts-from-text-and-the-inbox.md`
  summary: Make a failed `commit_contract` or `prepare_branch` block the Implementer `start_stage` and reach the Owner as an outbox notice, not only a `failed` effect row.
  evidence: `EffectExecutor.#runOne` marks a throwing effect `failed` and drains the next row, so the Implementer can start without the Branch projection and the Owner sees `⏳ Queued` with nothing following (review pass 1, #8).
  resolved: implemented in `docs/implementation-artifacts/spec-1-8-branch-and-contract-before-launch.md`: the Stage launch gate commits the contract or rebuilds the worktree, and a failure is a `launch` failure that ends at the Stuck card with its detail.
- source_spec: `docs/implementation-artifacts/spec-1-9-implement-validate-and-triage-loop.md`
  summary: Decide what `Raise budget +2` does on a Stuck card from `deps_unsatisfiable`; today it starts `implementing` with dependencies still unsatisfiable.
  evidence: The 1-9 frozen intent sends the card with both buttons on every entry to `stuck`, and AD-3 draws `stuck --budget_raised--> implementing` with no cause check (review pass 1, #10). Needs a correct-course.
  resolved: Sprint Change Proposal 2026-11-22, implemented in `docs/implementation-artifacts/spec-1-9-stuck-by-cause.md`.
- source_spec: `docs/implementation-artifacts/spec-1-9-implement-validate-and-triage-loop.md`
  summary: Decide whether a Triage entered by `implementer_blocked` may `park`, which sends an unpushed, untested Branch to `evidencing`.
  evidence: The Owner decision of 2026-11-20 lets that Triage return rerun, park or stuck; `triage --parked--> evidencing` skips the push and test that only follow a `done` run (review pass 1, #11).
  resolved: Sprint Change Proposal 2026-11-22, implemented in `docs/implementation-artifacts/spec-1-9-stuck-by-cause.md`.
- source_spec: `docs/implementation-artifacts/spec-1-9-implement-validate-and-triage-loop.md`
  summary: Close the Stuck card with a state line when the Task leaves `stuck` by `amended`, once replies reach Intake (1-14).
  evidence: `enter()` closes the card only for `budget_raised` and `cancel`; an amend leaves live buttons that answer with the stale toast (review pass 1, #12).
  resolved: Sprint Change Proposal 2026-11-23, implemented in `docs/implementation-artifacts/spec-1-9-stale-taps.md`.
- source_spec: `docs/implementation-artifacts/spec-1-9-implement-validate-and-triage-loop.md`
  summary: Stop parking the same non-blocking finding again every lap, and tie `parking_lot.criterion_id` to a real criterion before promotion (1-17).
  evidence: `insertParkedFindings` does no dedupe, the Validator brief does not list open parked findings, and `criterion_id` is the Validator's free-text label (review pass 1, #13, #14).
  resolved: story 1-17 (`docs/implementation-artifacts/spec-1-17-parking-lot-promotion.md`): `insertParkedFindings` skips a repeat of any parked row (`src/adapters/sqlite/store.ts:721-730`), the Validator brief lists open findings as already parked, and Triage parking normalizes `criterion_id` to a live `AC<n>` (`src/app/stages.ts:335-339`).
- source_spec: `docs/implementation-artifacts/spec-1-9-stuck-by-cause.md`
  summary: Give refused or stale taps on the Stuck card their own toast instead of `STALE_TAP_TOAST` ("This Review was replaced by a newer one.").
  evidence: `src/app/stuck.ts` answers every non-applied Stuck card tap with the Review wording from `poller.ts:15`; EXPERIENCE.md has no Stuck card stale copy, so the text needs an Owner/UX decision.
  resolved: Sprint Change Proposal 2026-11-23, implemented in `docs/implementation-artifacts/spec-1-9-stale-taps.md`.
- source_spec: `docs/implementation-artifacts/spec-1-9-stale-taps.md`
  summary: Decide Owner-facing words for raw Task states in the stale-tap toast, e.g. `This draft is draft now.` for a tap while Intake revises a draft.
  evidence: `stateToast` (`poller.ts`) prints the state identifier with `_` as spaces, as EXPERIENCE.md's `${state}` pattern says; some states read badly and the UX docs have no state wording table, so the copy needs an Owner/UX decision.
  resolved: Sprint Change Proposal 2026-11-24, implemented in `docs/implementation-artifacts/spec-1-9-state-words.md`.
- source_spec: `docs/implementation-artifacts/spec-1-9-stale-taps.md`
  summary: Redraw an older card's text on a stale tap, not only remove its buttons, if the Owner wants it "edited to its current state" in full.
  evidence: `#staleAnswer` strips the keyboard of a card that is not the Task's newest; its text (e.g. a Stuck card whose close edit failed) keeps the reason and footer. Rare: it needs a failed close edit. EXPERIENCE.md says the tapped card is edited to its current state.
  resolved: implemented in `docs/implementation-artifacts/spec-1-9-older-card-redraw.md`.
- source_spec: `docs/implementation-artifacts/spec-1-10-evidence-production-ingest-and-rendering.md`
  summary: Route through `bmad-correct-course` adding `evidence_rejected` to spine AD-3's list of causes that count against the Iteration Budget.
  evidence: SPEC CAP-13 counts "missing or rejected Evidence" but AD-3 omits `evidence_rejected`; Owner decision 2026-11-27: the SPEC wins, implemented in 1-10.
  resolved: Sprint Change Proposal 2026-11-27.
- source_spec: `docs/implementation-artifacts/spec-1-10-evidence-production-ingest-and-rendering.md`
  summary: Send the last Evidence as media before the Stuck card (EXPERIENCE.md Stuck card), together with the Evidence messages.
  evidence: Deferred by 1-9 to 1-10; Owner decision 2026-11-27 moves it to 1-11, which builds media sending.
  resolved: 1-11 sends the newest round's Evidence as silent media before the Stuck card.
- source_spec: `docs/implementation-artifacts/spec-1-11-review-sequence-accept-and-correction.md`
  summary: Leaving `in_review` or `accept_pending` by `cancel` or `pause` emits no `review_card` edit, so the card keeps `Accept` · `Request changes` or `[Undo]` that only answer stale; add a closed state line like `STUCK_CLOSES` when Owner controls (1-14) can reach those transitions.
  evidence: `src/core/coordinator/transitions.ts` edits the Review card only for `accepted`, `undone`/`resume` and `undo_expired`; the Stuck card already handles `cancel`/`pause` through `STUCK_CLOSES`.
  resolved: story 1-14 edits the Review card to `Cancelled · branch kept` on `cancel` from `in_review`/`accept_pending` (or paused from them) and to `⏸ Paused by you` on `pause` from `in_review` (`enter()` in `transitions.ts`).
- source_spec: `docs/implementation-artifacts/spec-1-11-failure-feedback.md`
  summary: Confirm that a Stage failure detail (launch error or `claude`'s last stderr line) can never carry environment values, as AD-4 requires, or redact them. The same audit covers `/log` (spec 1-15), which uploads raw Stage transcripts and step logs to Telegram.
  evidence: Unverified (maybe-false, medium if true). The detail is copied verbatim; Stages get no secrets (AD-14). Settle by auditing what `claude -p` prints to stderr on failure and what launch errors include. `/log` (`src/app/read-commands.ts`, `#log`) attaches every existing `data/stages/<id>.jsonl` and `data/steps/<run>/log` unredacted, so file contents, tool output or environment values a Stage or step printed leave the machine (spec 1-15 walkthrough, 2026-12-14).
- source_spec: `docs/implementation-artifacts/spec-1-11-failure-feedback.md`
  summary: Move test-step failure text from `reason` into the one-line `detail` so `reason` stays in the fixed vocabulary and the cause is clipped to one line.
  evidence: `src/app/test-step.ts:103,129` emit `stage_failed` with raw error text as `reason`, predating this story; the Stuck card clips it at 300 characters.
  resolved: test-step failures now use reason `launch` (or `capability_busy`) with the error as the one-line `detail`.
- source_spec: `docs/implementation-artifacts/spec-1-12-integration-and-release.md`
  summary: Test the fast-forward push-error branches of `GitRepo.fastForwardMain` (`stage_failed(merge)`, and a push rejected because `main` moved after the ancestor check).
  evidence: No test reaches the `catch` in `fastForwardMain`; reproducing the race needs a pre-receive hook on the temp remote, and only the failure reason text differs.
  resolved: `test/adapters/git/repo.test.ts` covers a refused push (throws, `main` unchanged) and `main` moving between the ancestor check and the push (`moved`); `test/app/loop.test.ts` takes a refused push to `main` through `stage_failed(merge)`, retries and `stuck`.
- source_spec: `docs/implementation-artifacts/spec-1-12-integration-and-release.md`
  summary: A Task left in `integrating` by a build before 1-12 has no Stage row and no pending effect, so it never progresses (medium, unverified).
  evidence: Before 1-12 `integrate {task_id}` had no handler; settle by checking the Owner's instance for a Task in `integrating` and, if any, pausing and resuming it or adding a boot repair.
- source_spec: `docs/implementation-artifacts/spec-1-13-bootstrap-gate-and-end-to-end-smoke-test.md`
  summary: Test that the Onboarding-blocked log document is the newest `test` run's log when a bootstrap fails `test` on a later lap.
  evidence: `failedRun` relies on `stepRunsOfTask` ordering `id DESC`; every smoke test has one matching run and asserts only the caption, so a flipped order would go unnoticed.
  resolved: `test/adapters/sqlite/evidence-store.test.ts` asserts `stepRunsOfTask` returns one step's runs newest first, which `failedRun` takes as `[0]`.
- source_spec: `docs/implementation-artifacts/spec-1-14-owner-messages-and-controls.md`
  summary: Messages about existing Tasks: Intake `amendment` and `cancel` with the Interpretation card (Confirm · Edit), amendments as a new contract version with restart, Stuck and Review card replies through Intake, and one clarifying question with Task or criterion buttons (CAP-10, CAP-14 amend, CAP-28 Stuck replies).
  evidence: Split from story 1-14 by the Owner on 2026-12-05 (spec ~2x the size limit); build it as a follow-up spec under 1-14 after the controls spec.
  resolved: implemented in `docs/implementation-artifacts/spec-1-14c-intake-owner-messages.md` (Interpretation card, clarifying question, `confirmInterpretation`).

- source_spec: `docs/implementation-artifacts/spec-1-14-owner-messages-and-controls.md`
  summary: An `amended` event out of a Task paused from `in_review` leaves its Review card at `⏸ Paused by you`; close the card when the Intake amendment spec lands.
  evidence: `enter()` emits no Review card edit on `paused → implementing` by `amended`; `amended` is applied only by the Intake follow-up of story 1-14.
  resolved: `amended` leaving `in_review`, or paused from it, edits the Review card to `⏳ Amended · resuming` (spec 1-14c).

- source_spec: `docs/planning-artifacts/sprint-change-proposal-2026-12-06.md`
  summary: spec-1-14b — `cancel` refused from `integrating`, `merged`, `release_failed`; Task number assigned at the first draft (migration numbers existing drafts); `/cancel` on a draft acts as Discard; unknown-number copy `No Task #${id} in ${Name}.`
  evidence: Owner-approved correct-course 2026-12-06; build before the Intake messages follow-up of story 1-14, whose Intake `cancel` must refuse the same states.
  resolved: implemented in `docs/implementation-artifacts/spec-1-14b-cancel-states-and-draft-numbers.md` (`cancelRefused`, first-draft `task_no`).

- source_spec: `docs/implementation-artifacts/spec-1-14b-cancel-states-and-draft-numbers.md`
  summary: Add the `/cancel`-on-draft reply copy (`Discarded · undo within 1 min` with `Undo`, closing to `Restored` / `Discarded`) to EXPERIENCE.md / DESIGN.md through `bmad-correct-course`.
  evidence: The Owner chose this copy on 2026-12-08 during the 1-14b review; it lives only in the spec and code, while AGENTS.md says Owner-facing copy comes from the UX docs.
  resolved: added to EXPERIENCE.md State Patterns (Draft discarded) by `docs/planning-artifacts/sprint-change-proposal-2026-12-11.md`.

- source_spec: `docs/planning-artifacts/sprint-change-proposal-2026-12-09.md`
  summary: Add the spec 1-14c copy to EXPERIENCE.md / DESIGN.md through `bmad-correct-course`: the Interpretation card (`<b>#n</b> · understood as:`, `Cancel #n · branch kept`, `New draft: "${title}"`, `Restarts #n from implementing.`, closes `Confirmed` / `Edited`), the Review card's `⏳ Amended · resuming`, and the clarifying question (`Answered.` toast, `Answer: ${answer}`).
  evidence: The Owner accepted this copy on 2026-12-09; it lives only in the spec, the proposal and the code, while AGENTS.md says Owner-facing copy comes from the UX docs. EXPERIENCE's Interpretation card example (`Drop AC2 from #9 · Draft new Task: "…"`) still shows the older one-line shape.
  resolved: added to EXPERIENCE.md and DESIGN.md by `docs/planning-artifacts/sprint-change-proposal-2026-12-11.md`.

- source_spec: `docs/implementation-artifacts/spec-1-14c-intake-owner-messages.md`
  summary: A confirmed amendment of a Task stuck by `deps_unsatisfiable` (or paused from it) enters `implementing` directly, skipping the dependency gate that held it.
  evidence: `generic` `amended` in `transitions.ts` predates 1-14c (`amended → implementing` from `ACTIVE`); 1-14c makes it reachable. The Owner decision kept not-started Tasks in place for the same gate reason, but `stuck` by `deps_unsatisfiable` was not covered. Medium.
  resolved: Owner decision 2026-12-11, it keeps its state like a not-started Task (`docs/planning-artifacts/sprint-change-proposal-2026-12-11-b.md`; `amendRestarts` takes the stuck cause).

- source_spec: `docs/implementation-artifacts/spec-1-14c-intake-owner-messages.md`
  summary: A confirmed amendment of a Task paused by Project `/pause` restarts it in `implementing` while `projects.paused_at` is set, and Project `/resume` no longer tracks it.
  evidence: Pre-existing `amended` rule from `paused` (AD-3), now reachable through the Interpretation card. Medium.
  resolved: Owner decision 2026-12-12, kept as is: a confirmed amendment acts on one Task like an individual `/resume` and wins over the Project hold; recorded in AD-3 (`docs/planning-artifacts/sprint-change-proposal-2026-12-12.md`).

- source_spec: `docs/implementation-artifacts/spec-1-15-read-only-commands.md`
  summary: Spine AD-3 says `testing` and `verifying` both appear in `/status` as "validating"; EXPERIENCE State words (correct-course 2026-11-24) say `being tested` and `checking Evidence`, the status list included.
  evidence: Owner decision 2026-12-13 for story 1-15, EXPERIENCE words win everywhere; the stale spine sentence (ARCHITECTURE-SPINE.md, the paragraph under the AD-3 diagram) needs `bmad-correct-course`.
  resolved: spine sentence replaced by `docs/planning-artifacts/sprint-change-proposal-2026-12-14.md`.

- source_spec: `docs/implementation-artifacts/spec-1-16-usage-window-and-cost.md`
  summary: The `anthropic-usage` reader requires `resets_at` as a datetime; if the endpoint sends `resets_at: null` for an idle five-hour window, every reading then fails the schema and the meter falls back to the estimator.
  evidence: Unverified (maybe-false, medium if true): the 2026-11-06 spike in `config-defaults.md` does not record the idle-window shape. Settle by capturing a real response after a quiet stretch.

- source_spec: `docs/implementation-artifacts/spec-1-16-usage-window-and-cost.md`
  summary: Whether the endpoint's `resets_at` stays byte-stable between readings of one window; the share rule compares it exactly (frozen spec), so any sub-second drift would null every share and leave the estimator uncalibrated.
  evidence: Unverified (maybe-false, medium if true): nothing in the spike notes shows drift or stability. Settle by logging two readings minutes apart from the real endpoint.

- source_spec: `docs/implementation-artifacts/spec-1-16-usage-window-and-cost.md`
  summary: The fresh reading `record_cost_sample` takes after a Stage is stored but does not update the Scheduler's last reading, so the next `start_stage` can launch on a reading up to `poll_interval_ms` old.
  evidence: `UsageMeter.recordStage` calls `#sample()`; `Scheduler.#reading` changes only on its own `#poll`. Config-defaults says the reader is "also sampled after every Stage"; whether that sample should feed the gate is not settled. Medium.

- source_spec: `docs/implementation-artifacts/spec-1-16-usage-window-and-cost.md`
  summary: `usage_samples` gets a row on every Scheduler poll (about 1,440 a day) with no retention, and the estimator loads all of `cost_samples` on each unreadable poll and each Stage.
  evidence: `UsageMeter.#sample` inserts on every read; `estimate()` calls `costSamples()` without `since`. Harmless at MVP scale; needs a retention rule or a bounded query as history grows. Low.

- source_spec: `docs/implementation-artifacts/spec-1-12-integration-and-release.md`
  summary: A git failure's Stage detail should lead with the cause, not the command line: on a refused push to `main` the Stuck card reads `last failure: merge (git --git-dir /…/repos/training.git push --quiet origin refs/heads/antipod/2-rest-timer:refs/heads/main failed: error: failed to…)`, and the remote's reason (`remote: protected branch: main`, `! [remote rejected] … (pre-receive hook declined)`) never appears.
  evidence: medium. `GitError` puts `git <args>` with absolute paths first and `firstErrorLine` prefers git's generic `error: failed to push some refs` over `remote:` lines; `oneLineDetail` clips at 200 characters. Seen in `test/app/loop.test.ts` ("the remote refuses the push to main"). The same shape reaches any launch or step detail built from a `GitError` (e.g. spec 1-8 follow-up `Branch setup failed: git …`). The fix changes every git error's text, so the wording is an Owner/UX choice.
  resolved: Owner decision 2026-12-18 (cause first, no command line), implemented in `docs/implementation-artifacts/spec-1-12-git-error-detail.md`.
- source_spec: `docs/implementation-artifacts/spec-1-4-telegram-channel-health.md`
  summary: Check that the desktop alert really shows when raised from the installed launchd agent (`osascript display notification` may need notification permission; `notify-send` needs a session bus on Linux).
  evidence: unverified, medium if true. Both commands may exit 0 without showing anything, so `DesktopAlerter` would log `desktop_alert` while the Owner sees nothing. Settle by triggering an alert from the LaunchAgent on the Owner's Mac (review pass 2).
- source_spec: `docs/implementation-artifacts/spec-1-7-stage-process-group-and-orphans.md`
  summary: Decide what boot recovery does with a stale `.git/index.lock` (or other git lock) left in a Stage worktree by the orphaned group it SIGKILLs before the relaunch.
  evidence: unverified, medium if true. Boot now SIGKILLs an orphaned Stage group before `recover()` relaunches in the same worktree; a `git` in that group killed mid-write leaves `index.lock`, and the relaunched Stage's git commands would then fail. Settle by SIGKILLing a fake Stage mid-`git commit` and booting.
- source_spec: `docs/implementation-artifacts/spec-1-7-stage-process-group-and-orphans.md`
  summary: Check whether `StageService.stop()` can outlast SIGTERM grace + SIGKILL grace + close wait because `entry.done` also awaits post-run delivery and the transcript flush, and add a daemon-level shutdown test (needs `stageSigkillGraceMs` / `stageCloseWaitMs` boot options).
  evidence: unverified, medium if true. The runner now always settles (tested in `test/adapters/claude-cli/runner.test.ts`), but nothing drives `stages.stop()` against a SIGTERM-ignoring group, and the post-run work after `run()` is not bounded. Settle with that daemon test.
- source_spec: `docs/implementation-artifacts/spec-1-17-parking-lot-promotion.md`
  summary: Add a test for promotion when `origin/main` cannot be read (`Parked.#mainSha` logs `main_sha_unreadable` and drafts with `config_sha: null`).
  evidence: No test makes `repo.mainSha` throw for a promotion; removing the try/catch would fail no test.
- source_spec: `docs/implementation-artifacts/spec-1-17-not-drafted-buttons.md`
  summary: Find why `test/app/loop.test.ts` "round 2 prior: ANTIPOD_PRIOR holds the round-1 files and index …" failed once under the full `pnpm verify` run.
  evidence: unverified, medium if true (a flaky test hides real failures). On 2026-12-24 it failed 2 of 3 `pnpm verify` runs (`readdirSync(prior)` empty, `loop.test.ts:570`) but 0 of 4 plain `pnpm test` runs and 0 of 4 runs of the file alone, with and without spec 1-17-not-drafted-buttons, which touches no Evidence code. Likely a race on the prior-files copy under load; settle by looping `pnpm verify`.
  resolved: test-only race (read during the verifier launch's `ANTIPOD_PRIOR` rebuild), fixed in `docs/implementation-artifacts/spec-loop-test-prior-race.md`.
- source_spec: `docs/implementation-artifacts/spec-loop-test-prior-race.md`
  summary: Find why the leased-step kill tests flake under `pnpm verify`: `test/adapters/host/runner.test.ts` "killLeased SIGKILLs the process group named by each leased step's pid file" (`killLeased` returned 0, not 1) and `test/app/daemon.test.ts` "recovers steps at boot: kills a leased step left running …" (the child stayed alive), both in the same run.
  evidence: unverified, medium if true (boot recovery may leave a leased step running if the pid-file guard refuses a live group under load). Seen once on 2026-12-25, in 1 of 6 `pnpm verify` runs; the change in that spec is test-only and outside these paths. Settle by looping `pnpm verify` and logging why `killLeased` skips the lease (pid-file identity check vs `ps` start time).
  resolved: `ps` latency skewed the `now − etime` start times past the 2 s guard (`pid reused`); start times now come from `ps -o lstart`, fixed in `docs/implementation-artifacts/spec-kill-guard-ps-lstart.md`.
- source_spec: `docs/implementation-artifacts/spec-retro-a2-integration-merge-guard.md`
  summary: A pause that lands while the integration Validator's `main` push is in flight leaves the Task `paused` with its code on `main`. `/resume` then merges it, but a `/cancel` of the paused Task is accepted, which AD-3 forbids.
  evidence: the `validatorHook` stale check runs before the push, and the `merged` it returns is ignored as stale after the pause commits. Only the next `integrate` sees the Branch on `origin/main`. The Coordinator can't consult git (AD-1), so a fix needs either a refusal of `pause` while a merge push runs, or a cancel path that asks the Repo first. Narrow window (the push's duration).
- source_spec: `docs/implementation-artifacts/spec-retro-a7-silent-failures.md`
  summary: Tell the Owner when a Project's fetch (or its `_main` sync) keeps failing, after a new config key such as `git.fetch_down_after_ms`; route the key and the copy through `bmad-correct-course`.
  evidence: medium. `Intake.scanInbox` logs `inbox_fetch_failed` and `main_sync_failed` and retries every `git.fetch_interval_ms`, so a revoked deploy key or a moved remote stops inbox detection with nothing in the chat. One failed fetch is normal (offline, asleep), so the notice needs a threshold, which belongs in `config-defaults.md` (Owner decision 2026-12-27).
- source_spec: `docs/implementation-artifacts/spec-retro-a7-silent-failures.md`
  summary: Tell the Owner when a Project's `origin/main` can't be read during an inbox scan (`main_sha_unreadable`, or no log at all when the ref is missing).
  evidence: medium. `Intake.scanInbox` returns when `#mainSha` is null, so inbox detection stops with nothing in the chat. Handle it with the fetch-failure notice above; it needs the same threshold.
- source_spec: `docs/implementation-artifacts/spec-retro-a7-silent-failures.md`
  summary: Give the remaining log-only core failures a verdict: `effects_drain_failed`, `effect_guard_failed`, `deadline_callback_failed`, `inbox_scan_request_failed`, `stage_output_hook_failed`.
  evidence: medium. None is in the A7 Site Verdicts. `effects_drain_failed` matters most: if `markEffect(..., 'failed')` throws in `EffectExecutor.#runOne`, the drain aborts and `onFailed` never runs.
- source_spec: `docs/implementation-artifacts/spec-retro-a7-silent-failures.md`
  summary: Raise a desktop alert when a failure notice itself can't be queued (`failure_notice_failed`).
  evidence: medium. The database fault that blocks a Stage's result write can also block `notifyOnce`, and the Task then stalls until a restart with only log lines. `Alerter` needs no database; its title and body need an Owner decision.
- source_spec: `docs/implementation-artifacts/spec-retro-a7-silent-failures.md`
  summary: Test that a Stage stopped while its result write fails queues no stalled notice.
  evidence: low. Removing the `controller.signal.aborted` check before `reportStalled` in `src/app/stages.ts` fails no test (shown by mutation on 2026-12-27).

- source_spec: `docs/implementation-artifacts/spec-retro-a13-budget-restart-status.md`
  summary: SPEC CAP-13 and EXPERIENCE `Stuck card` say `Raise budget +2` gives exactly two runs, which holds only when the budget is spent; a Task Stuck with units left gets those as well.
  evidence: `budget_raised(n)` adds `n` to `budget_limit` (AD-3), so a Task Stuck at 2/5 by exhausted Stage retries continues at 3/7. The wording needs `bmad-correct-course`.

- source_spec: `docs/implementation-artifacts/spec-retro-a14-evidence-correction-round.md`
  summary: Ingest trusts an artifact's declared `kind`; check that the file fits it (a `screencast` is a video, a `screenshot`, `render` or `composite` is an image).
  evidence: medium. `{name: 'test.log', kind: 'screencast', degraded: null}` passes `satisfiesKind` in `evidence-ingest.ts`; today only the Validator, which opens every file, catches it. AD-8 lists the ingest checks and has none for this, so the rule needs `bmad-correct-course`.
- source_spec: `docs/implementation-artifacts/spec-retro-a5-usage-window.md`
  summary: When a usage hold between the post-rebase test and the integration Validator ends, check `origin/main` again before launching.
  evidence: `launchCurrentStage` can stay pending for hours; if another Task merges meanwhile, the Validator runs in full on a stale base, then `fastForwardMain` returns `moved` and `stage_failed(main_moved)` uses a Stage retry. Correct in the end, but it wastes a run. Medium.
- source_spec: `docs/implementation-artifacts/spec-retro-a5-usage-window.md`
  summary: `#12 resumed` is sent when the usage window reopens even if another gate (free slot, open Reviews, dependencies, bootstrap) still holds the Task.
  evidence: `Scheduler.#startQueued` calls `#notifyResumed` whenever there is no hold, whatever the gate; `scheduler.test.ts` pins it. Older than retro A5. Low.
- source_spec: `docs/implementation-artifacts/spec-retro-a6-taps-and-worktrees.md`
  summary: Kill or wait for a `git rebase`/`git push` of Integration that outlived a crashed daemon before recovery works in the same worktree.
  evidence: boot kills recorded Stage and step groups only; `GitRepo` records no pid, and a killed rebase can leave `rebase-merge` or `index.lock` behind. Belongs with the open `index.lock` entry of spec-1-7-stage-process-group-and-orphans. Medium, unverified: settle by SIGKILLing the daemon mid-rebase and booting.
- source_spec: `docs/implementation-artifacts/spec-retro-a8-structural-pass.md`
  summary: Start no release once shutdown has begun: check `runs.stopped` again after `Integration.release` has read the Recipe, or refuse in `StageRuns.start`.
  evidence: medium. `StageRuns.stop()` aborts the runs it finds; a release still awaiting `#recipe` then starts a step that is never aborted or awaited while the database closes. Older than retro A8.
  resolved: 2027-01-01: `StageRuns.start` starts nothing once `stop` was called; boot runs the release through `resumeReleases` (`test/app/integration.test.ts` "a release at shutdown").
- source_spec: `docs/implementation-artifacts/spec-retro-a8-structural-pass.md`
  summary: Log Bot API refusals in `adapters/telegram/messenger.ts` with `telegramErrorFields`, as the poller and sender do.
  evidence: low. `telegram_ack_failed` has two `error` formats depending on which file logs it. Older than retro A8.
- source_spec: `docs/implementation-artifacts/spec-retro-a8-structural-pass.md`
  summary: Test that a `role.yaml` with a multi-line YAML error gives a `RoleConfigInvalidError` with only its first line.
  evidence: low. Removing the first-line cut in `role-config.ts` fails no test; the effect is cosmetic because `oneLineDetail` clips the text. Older than retro A8.
