# Epic 1 Context: Coordinator lifecycle and the Telegram Review, Accept and Correction loop

<!-- Compiled from planning artifacts. Edit freely. Regenerate with compile-epic-context if planning docs change. -->

## Goal

Build the whole Antipode MVP loop end to end on the Owner's Mac. A single daemon registers a Project from a Telegram group and turns Owner requests and repo-inbox files into approved Task Contracts. A deterministic, persisted Coordinator runs each Stage as a `claude -p` subprocess. Stages produce Evidence linked to each criterion, and the Owner judges the Review on a phone, then either Accepts (Integration and Release follow) or asks for changes. This is cut-line step 1 and must ship even if Android, voice, Unity and OpenSCAD are cut. Later epics only add Project types and voice on top of it.

## Stories

- Story 1.1: Scaffold and operations envelope
- Story 1.2: Coordinator core
- Story 1.3: Scheduler gates
- Story 1.4: Telegram adapter
- Story 1.5: Git adapter, Recipe validation and registration
- Story 1.6: Step runners
- Story 1.7: Claude CLI AgentRunner and Role Configs
- Story 1.8: Intake drafts from text and the inbox
- Story 1.9: Implement, validate and triage loop
- Story 1.10: Evidence production, ingest and rendering
- Story 1.11: Review sequence, Accept and Correction
- Story 1.12: Integration and Release
- Story 1.13: Bootstrap gate and end-to-end smoke test
- Story 1.14: Owner Messages and controls
- Story 1.15: Read-only commands
- Story 1.16: Usage window and cost
- Story 1.17: Parking Lot promotion

## Requirements & Constraints

- **Telegram only.** Telegram is the only Owner surface. The bot uses long polling with no public URL and honours only the configured Owner user id. Every Owner action is acknowledged within 5 s, by a `👀` reaction or a toast.
- **Deterministic Coordinator.** The Coordinator has no LLM and is the only component that changes Task state. LLM judgment arrives only as typed Stage output. Free text that changes criteria, budget or cancellation takes effect only after `Confirm` on an Interpretation card. Button taps never pass through Intake.
- **Durability.** Task state, Stage history, Evidence and the Parking Lot survive a daemon kill or a reboot. A Stage interrupted by a restart is retried and never counted as a failure. Mac sleep pauses work without failing it.
- **Stage failure.** A Stage fails on timeout, crash, invalid output or `max_turns`. It is retried up to the Role's limit without using Iteration Budget, and then the Task goes Stuck. The failure reason is recorded and shown to the Owner on the Stuck card, not only logged. No agent session runs while a Task waits for the Owner.
- **Iteration Budget.** Each Task has one budget, default 5, that counts Implementer runs. These causes count one unit each: first start (`scheduler_start`), `blocking_findings`, Triage `rerun`, `test_failed`, `evidence_missing`, `evidence_rejected` and Integration rework (`rebase_or_revalidation_failed`). Corrections, retries, restarts, resumes and amendments never count. A confirmed amendment restarts the Task with a fresh budget. `Raise budget +2` adds 2 runs.
- **Starting Tasks.**
  - Concurrency is 1–3 Tasks, default 2.
  - Starts are held while 3 Reviews are open across all Projects.
  - A Task starts only after its dependencies are merged to `main`.
  - New Stages are held when the Usage Window reaches 85%. Running Stages are never killed for the window.
- **Contracts.**
  - A Contract cannot be approved while any criterion's Required Evidence is outside the Recipe's `evidence_kinds`.
  - A new inbox file on `main` yields exactly one Draft. A contract already imported or merged is never offered again.
  - A Draft asks at most two questions.
  - When Intake gives up in `draft`, a revision returns to `awaiting_approval` on its previous version and a first run is cancelled. Either way the Owner's latest message gets a `👎` reaction (replacing `👀`; `❌` is not a Telegram reaction) and a reply. A draft never goes to `stuck`.
- **Validation and Evidence.**
  - The Validator runs in its own session and checks the Branch and every Evidence artifact. Nothing passes on the Implementer's word.
  - Videos are at most 60 s and artifacts at most 50 MB. A larger artifact sends the Task back to the Implementer.
  - A Demo over 50 MB is reported as `file too large, not sent`.
- **Isolation.**
  - A Stage writes only to its own worktree and receives no secret values.
  - `PROD_` secrets reach only the `release` step, and a Recipe containing a value-looking secret fails validation.
  - No production data is used anywhere.
- **Owner controls.** The Owner can pause or resume any Task or Project at any time, and edit a Task's contract through an Owner Message. Cancel works only until Integration starts: from `integrating`, `merged` and `release_failed` it is refused, because the code may already be on `main` and `Leave it` already ends a failed release. A cancelled Task's Branch is kept and never merged. `/cancel` on a draft acts as `Discard`, with the same 1-minute Undo.
- **Bootstrap.** Each Project gets one bootstrap Task with one criterion per Evidence kind, and it gates feature Tasks. The bootstrap is never merged or released. If it fails, onboarding stays blocked until a new `/register`.
- **Configuration.** All limits, timeouts and retries are configuration, never code. Defaults are in `docs/specs/spec-antipod/config-defaults.md`.

## Technical Decisions

- **Hexagonal core.**
  - `src/core/` (domain, coordinator, ports) imports only Node built-ins and `zod`.
  - The ports are `AgentRunner`, `StepRunner`, `Repo`, `Messenger`, `Store`, `EvidenceStore`, `WindowReader`, `Transcriber` and `Clock`.
  - Adapters never import each other. `src/app/` wires everything together.
- **SQLite is the system of record**, including `step_runs` and `capability_leases`. A file under `data/` exists to the system only when a row references it; Progress Peek is the one exception. Migrations are forward-only and run at boot. The daemon refuses a database newer than the code.
- **Commit first, act second.**
  - All events go through one serial queue.
  - A synchronous `applyEvent` writes the state, the `stage_events` row and the `effects` rows in one transaction.
  - Effects run after commit and are idempotent by `effect_id`.
  - A Stage or step event whose `stage_id` is not `tasks.current_stage_id` is recorded as `ignored(stale)`.
  - `cancel → cancelled` from every non-terminal state except `integrating`, `merged` and `release_failed`, where it is `ignored(invalid)`; the current Stage is cancelled and the Branch kept. `pause → paused` from `ACTIVE` minus `paused`, storing `tasks.resume_state`; `resume` returns there with cause `resume`.
  - Project pause: `/pause` with no Task sets `projects.paused_at`, applies `pause` to every active, unpaused Task of the Project, and the scheduler holds its queued Tasks. `/resume` with no Task clears `paused_at` and resumes only the Tasks the Project pause paused, not Tasks paused one by one before it.
  - The spine fixes the state diagram, the generic events and the causes that count against the budget, including the two `draft` exits of `stage_retries_exhausted`. `transitions.ts` keeps a table-driven test over every `(state, event)` pair.
- **Identity.**
  - Internal ids are ULIDs.
  - The per-Project Task number (`#12`) is assigned when Intake first writes the Task's draft, or at bootstrap creation. A first Intake run that fails (no Draft card) assigns none. Numbers are never reused: a discarded or cancelled draft keeps its number, so numbers can skip. Existing unnumbered drafts in non-terminal states get numbers through a forward-only migration.
  - `AC<n>` is fixed per criterion and never reused. A dropped criterion keeps its id and gets `status = dropped`.
  - `tasks.review_round` is the only round number. It increments once per Review delivered, on entry to `in_review` from `verifying`; a return to `in_review` through `undone` or `resume` keeps it. Evidence produced before that entry is stored under `review_round + 1`.
- **Scheduler gates**, checked in this order:
  1. Owner pause
  2. Usage window
  3. Concurrency
  4. Review backpressure
  5. Dependencies merged
  6. Bootstrap accepted (skipped for the bootstrap itself)
  7. Exclusive-capability hint (reason `capability`)

  Gates read only the database, and the failing gate is stored as `tasks.waiting_reason`. The usage gate is checked again before every Stage launch.
- **Stages.**
  - Each Stage is one `claude -p` process. Its `cwd` is the Task worktree, or the read-only `_main` checkout for Intake, which has no Branch.
  - `stream-json` output goes to `data/stages/<stage_id>.jsonl`, and `--json-schema` comes from the Role's zod schema.
  - Permissions come only from the Role's `permissions.json`, passed with `--settings`; `--setting-sources` blocks every other settings file. MCP servers come only from the Role's `mcp.json`, through `--strict-mcp-config`.
  - On timeout the process gets SIGINT, then SIGTERM 30 s later. Deadlines use monotonic time.
  - Output discriminators:
    - Implementer: `done|blocked`
    - Validator: `pass|blocking|nonblocking`, with `evidence_verdicts` in Evidence mode
    - Triage: `rerun|park|stuck`
    - Evidence Producer: `artifacts[]`
    - Intake: `OwnerInstruction`
  - `stage_failed` carries its fixed `reason` and an optional `detail`: one line, at most 200 characters (the launch error message, `exit <code>: <last non-empty stderr line>`, or the first failing output path with its validation message). It is stored on the Stage row, never includes environment values, and the full detail is logged. `stage_retries_exhausted` sets `stuck_reason` to `${role} Stage failed ${n} times; last failure: ${reason}`, plus ` (${detail})` when the last failure has one.
- **Recipe steps** run only through `antipod step <name>`, which reaches the daemon over a Unix socket. The Container and Host Runners share one step contract (`ANTIPOD_OUT`, `ANTIPOD_DATA`, `ANTIPOD_PRIOR`, `ANTIPOD_TASK`, only the secrets the step names). Each run is a `step_runs` row. A busy exclusive capability fails fast with `capability_busy`, which leads to a retry, never to a budget unit.
- **Intake is the only interpreter.**
  - Intake starts only on `owner_message`, `promote_finding`, or `inbox_detected` for a file without Evidence per criterion.
  - It returns 1–2 instructions plus an optional question. The instruction kinds are `new_draft`, `draft_reply`, `correction`, `amendment`, `cancel` and `not_actionable`.
  - `draft_reply`, `correction` and `not_actionable` apply directly. `amendment` and `cancel`, with any `new_draft` that accompanies them, apply after one Confirm.
  - A quick-answer tap updates the draft row without running a Stage.
- **Git.**
  - Each Project has a bare clone, a read-only `_main` checkout, and one worktree per Task on `antipod/<task_no>-<slug>`. The Branch and worktree are created at approval (the number already exists from the first draft); nothing is committed then.
  - Each Project is fetched at boot and every `git.fetch_interval_ms`. The inbox is scanned after each fetch, keyed by `(path, blob_sha)`.
  - The Recipe, Role Config, inbox and secret names are read only from `main` at `tasks.config_sha`.
  - The Branch is pushed after every Implementer Stage that reports `done`, and then the Recipe `test` step runs. A blocked Implementer goes to Triage.
  - Antipode writes `main` only by fast-forward during Integration.
- **The contract rows are the record.** Stage briefs are rendered from the `contracts` and `criteria` rows. On first entering `implementing`, the Coordinator writes `.antipod/tasks/<task_no>.yaml` and commits it as `antipod: contract v<version>`; the first such commit also removes the inbox file with `git rm`. The budget is stored on `tasks`, not in the file.
- **Evidence** is immutable and linked to a criterion. Only the Evidence Producer writes it, and a repeated attempt marks the earlier rows `superseded`. `ANTIPOD_PRIOR` holds the previous round's files for before/after pairs. Composites and callouts come only from the `antipod-evidence` renderer (sharp, bundled Inter, DESIGN.md tokens).
- **Telegram.**
  - The last `update_id` is persisted.
  - Owner messages get a `👀` reaction before any processing; after `intake.retries` failures it is replaced by `👎` (glyph `glyph-fail-ack`) and a reply. `❌` stays a text glyph only (`❌ Can't register`, delivery and release failures).
  - Every send or edit is an `outbox` row, drained per chat in order, with one Review sequence at a time.
  - `callback_data` is `cb:<ulid>` resolving to a `callbacks` row `{command, task_id, round, expires_at?}`, valid only while the Task is in the expected state and `round = tasks.review_round`; `expires_at` is for undo commands only. A new round strips the previous card's keyboard (`retire_card` effect); a return through `undone` or `resume` edits the current card back to its Review keyboard.
  - `disable_notification` is set on every outbox kind except `review_card`, `stuck_card`, `release_failed`, `onboarding_blocked` and `registration_failed`.
  - Messages use HTML parse mode, with one template module per card kind; truncation happens in the template.
- **Review lifecycle (FSM).**
  - `verifying --evidence_verified--> in_review`, `in_review --correction--> implementing` (cause `correction`, no budget unit), `in_review --accepted--> accept_pending`, `accept_pending --undone--> in_review`, `accept_pending --undo_expired--> integrating` (a bootstrap goes straight to `released`).
  - `accepted` stores `tasks.undo_expires_at = now + limits.undo_accept_ms`; the scheduler tick emits `undo_expired`, and `undone` is accepted only before it. No Integration effect hangs off `accepted` itself.
  - Review backpressure counts `in_review` and `accept_pending` across all Projects.
  - A Correction brief carries the Correction note and the previous round's Evidence (`ANTIPOD_PRIOR`, `prior/index.json`), on the same Branch with no new contract.
- **Integration.** After the 10 s Undo, Integration rebases on `origin/main`, runs the test step again, revalidates, fast-forwards, pushes, and then runs `release` if the Recipe declares it. A rebase or revalidation failure costs one budget unit. `main` is never rolled back.
- **Usage and cost** go only through `core/coordinator/usage.ts`. When `WindowReader` returns `null`, the estimator takes over.
- **Crash-only recovery.** At boot the Coordinator:
  - fails `starting` and `running` Stages with `restart` and applies the retry policy;
  - replays only `pending` effects;
  - resends unsent outbox rows;
  - fails running step runs, kills leased processes and clears leases;
  - deletes orphan Evidence files.

  A clock jump over 60 s extends deadlines and queues one silent `back_online` notice per Project.
- **Tests.** Core tests use in-memory fakes of the ports. Adapter tests use a fake `claude` on PATH, a grammY transformer, a temporary git remote, Podman with busybox, and file-backed SQLite. Tests never use `~/.antipod`, the Owner's Claude login or the real bot token.

## UX & Interaction Patterns

- **Tone.**
  - Each Project has one private supergroup.
  - Copy reads like a status report, with no apologies, greetings or exclamation marks.
  - A glyph is always followed by a word.
  - Durations are approximate and times are local.
  - Stages and Roles are named only in `/log` and in a Peek.
- **Draft card.**
  - The title is `<b>#n · ${title}</b> · draft`, carrying the Task number from the first draft; after approval it is `<b>#n · title</b>`.
  - Up to 2 questions, with quick-answer buttons when the answer is closed. `Approve` stays hidden until everything is answered and feasible.
  - An infeasible criterion shows `⚠️` with `Use proposal` / `Drop ACn`.
  - A reply revises the draft, and the card is edited in place.
  - After Discard (or `/cancel` on the draft) the card reads `Discarded · undo within 1 min` with an `Undo` button; when the minute is up it reads `Discarded`.
- **Review.** The Review is sent in this order, and only the card makes a sound:
  1. One silent Evidence message per criterion, never an album. Caption `<b>#id · ACn</b> glyph label`; Degraded adds ` · degraded: reason` and `⚠️`, never hidden. After a Correction the Review opens with before/after composites against the previous Review; if compositing fails, two separately labelled photos.
  2. The silent Demo file, captioned `Demo · what to try` (over 50 MB: `Demo · what to try · file too large, not sent`).
  3. The Review card: title `<b>#id · title</b>` (re-review adds `Changed: …`; after Integration rework the line `Re-review: rebase needed changes after your Accept.`), one-line summary, criteria strip `AC1 ✅ AC2 ⚠️`, Parking Lot lines `🅿️ Pn …`, cost line `~tok · min · share% window`, then row 1 `Accept` · `Request changes`, row 2 Parking Lot buttons. At most 5 prose lines; blocks that don't apply are omitted.
- **Accept and Correction.** `Accept` toasts `Accepted. Integrating.` within 5 s; the card shows `✅ Accepted · integrating` with `[Undo]` for 10 s, then the keyboard goes. Undo restores `Accept` · `Request changes` in the same round. `Request changes` removes the keyboard at once and sends a force-reply `What should change on #12?`; an unanswered prompt leaves the Task in review.
- **After a tap.**
  - Cards are edited in place.
  - `Accept` shows `Undo` for 10 s.
  - A tap on an outdated Review card gets `This Review was replaced by a newer one.` On any other card, drafts included, a tap that can no longer act gets `#${id} is ${state} now.` and the card is redrawn; there is no separate draft toast. `${state}` uses EXPERIENCE.md → State words (`#12 is being tested now.`).
  - `Request changes` opens a force-reply. A Correction that only adds a note goes straight back to the Implementer, and a change to criteria needs an Interpretation card.
  - The Stuck card's reason line is Triage's one-line reason, or for a Stage that kept failing `${role} Stage failed ${n} times; last failure: ${reason} (${detail})` (e.g. `last failure: launch (no Role reviewer)`); a failure with no detail omits the parenthesis.
  - The Stuck card offers `Raise budget +2` / `Cancel Task` (only `Cancel Task` when stuck on dependencies), and `Cancel Task` asks for confirmation in place. After a blocked Implementer, Triage's `park` ends at the Stuck card. Every exit from `stuck` closes the card (`⏸ Paused by you` on pause); only the newest Stuck card has buttons.
- **Controls copy.**
  - `⏸ Paused by you` on pause; resume only by `/resume`, also sent as a reply to the Task's card. There is no reply-word `resume`.
  - `/cancel` from Integration on answers `#${id} is ${state} now.`; a cancelled Task's card reads `Cancelled · branch kept` with buttons removed.
  - An unknown number answers `No Task #99 in Training.` (the Project name).
- **Bootstrap Review** has the same shape as any Review, titled `#1 · Bootstrap · Recipe check` (the Review card pattern, with the dot); Accept shows `✅ Project active`.
- **Sound** comes only from the Review card, Stuck, Release failed, Onboarding blocked and Registration failed.
- **Targeting.** A Task is resolved from the replied-to message, then an explicit id, then a single matching Task, then candidate buttons.
- **Commands:** `/register`, `/status`, `/peek`, `/parked`, `/cost`, `/pause`, `/resume`, `/cancel`, `/evidence`, `/log`. The exact copy is in EXPERIENCE.md, and the visual tokens are in DESIGN.md.

## Cross-Story Dependencies

- **Done.** Stories 1.1–1.13 are done: the scaffold, Coordinator, gates, Telegram, git and claude-cli adapters, step runners, Intake drafting, the implement/validate/triage loop with the Stuck card and state-word stale taps, Evidence production and rendering, the Review sequence with Accept/Undo and Correction (plus the `👎` give-up reaction and Stage failure detail), Integration and Release, and the bootstrap gate with the end-to-end smoke test. The remaining work builds on these and does not redo them.
- **Story 1.14** is in progress in three parts, in this order:
  1. Owner controls (`/pause`, `/resume`, `/cancel`, Project pause, Task targeting): done.
  2. Cancel states and draft numbers (`spec-1-14b`): number at first draft plus the migration, `cancel` refused from `integrating`/`merged`/`release_failed`, `/cancel` on a draft discards, the numbered Draft card title, no draft branch in the stale-tap toast, `No Task #${id} in ${Name}.`, and the `Cancelled · branch kept` Review card edit no longer covering `integrating`/`release_failed`. Every `task_no === null` check that meant "draft" must be revisited.
  3. Intake Owner Messages: corrections, amendments, cancels and Interpretation cards extending Intake (1.8). Intake's `cancel` must use the same refused states as `/cancel`.
- **Stories 1.9, 1.10 and 1.12** read step outcomes from `step_runs`.
- **Story 1.15** builds on the Evidence and Stage records.
- **Story 1.16** builds on the usage gate (1.3) and the Stage results (1.7).
- **Story 1.17** builds on Triage parking (1.9) and drafts (1.8).
- **Stories 1.15 and 1.17** show drafts with their numbers (`/status`, Parking Lot promotion to a linked Draft) and inherit the Intake give-up behaviour.
- **Later epics.**
  - Epic 2 (Android) reuses the Recipe, the Runners and the bootstrap.
  - Epic 3 puts a `Transcriber` in front of Intake.
  - Epic 4 adds Recipes and MCPs in Role Config.
