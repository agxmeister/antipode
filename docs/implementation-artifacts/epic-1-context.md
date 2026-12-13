# Epic 1 Context: Coordinator lifecycle and the Telegram Review, Accept and Correction loop

<!-- Compiled from planning artifacts. Edit freely. Regenerate with compile-epic-context if planning docs change. -->

## Goal

Build the whole Antipode MVP loop end to end on the Owner's Mac. A single daemon registers a Project from a Telegram group and turns Owner requests and repo-inbox files into approved Task Contracts. A deterministic, persisted Coordinator runs each Stage as a `claude -p` subprocess, Stages produce Evidence linked to each criterion, and the Owner judges the Review on a phone, then Accepts (Integration and Release follow) or requests changes. This is cut-line step 1. It must ship even if Android, voice, Unity and OpenSCAD are cut, and later epics only add Project types and voice on top of it. Stories 1.1–1.14 are done. What remains is the read-only commands, usage and cost, and Parking Lot promotion.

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

- **Owner surface.** Telegram is the only Owner surface: long polling, one Owner user id, every action acknowledged within 5 s (`👀` reaction or toast). The Owner never needs to type an id: replies and buttons cover every path.
- **Deterministic Coordinator.** It has no LLM and is the only thing that changes Task state. LLM judgment arrives only as typed Stage output. A free-text change to criteria, budget or cancellation needs `Confirm` on an Interpretation card. Button taps never pass through Intake.
- **Durability.** Task state, Stage history, Evidence and the Parking Lot survive a daemon kill or reboot. A Stage interrupted by a restart is retried, never counted as a failure, and Mac sleep pauses work without failing it.
- **Iteration Budget** (default 5) counts Implementer runs entered by first start, blocking findings, Triage rerun, failed test, missing or rejected Evidence and Integration rework. Corrections, retries, restarts, resumes and amendments never count.
- **Starting Tasks.** Concurrency is 1–3 (default 2). Starts are held while 3 Reviews are open across all Projects. A Task starts only after its dependencies merge. New Stages are held at 85% usage window, and running Stages are never killed for it.
- **Usage window (1.16).** A held Task gets one silent `⏸ #n waiting for usage window · resumes ~HH:MM` per `(task, resets_at)` and a silent `Resumed` afterwards, never a failure. An unreadable window falls back to a local estimator.
- **Cost (1.16).** Tokens, wall time and window share are recorded per Stage and aggregated per Task and Project. Every Review card carries a cost line. `/cost` answers by window, Task and Project, and `/cost <id>` answers per Stage. An unknown share is `—`. Cost is reported, never optimized.
- **Durable Evidence (1.15).** `/evidence <id>` works after the Branch is merged or deleted. Evidence rows and files are never updated or deleted.
- **Logs (1.15).** `/log <id>` returns one line per Stage with the logs attached as a file, never as a link.
- **Parking Lot (1.17).** Nothing is drafted automatically. Promoting a finding yields a Draft card linked to the source Task. Dismiss removes the finding from the list but not from the record, and unpromoted findings stay in `/parked` after Accept.
- **Configuration.** All limits, timeouts and retries are configuration (`config-defaults.md`), never code.

## Technical Decisions

- **Hexagonal core.** `src/core/` imports only Node built-ins and `zod`. The ports are `AgentRunner`, `StepRunner`, `Repo`, `Messenger`, `Store`, `EvidenceStore`, `WindowReader`, `Transcriber` and `Clock`. Adapters never import each other, and `src/app/` wires them.
- **SQLite is the system of record.** A file under `data/` exists only when a row references it, with Progress Peek as the one exception. Migrations are forward-only.
- **Commit first, act second.** One serial event queue feeds `applyEvent`, which writes the state, the `stage_events` row and the `effects` rows in one transaction. Effects run after commit and are idempotent. A Stage or step event with a non-current `stage_id` is `ignored(stale)`. Read-only commands change no Task state.
- **Generic events.**
  - `cancel` is refused (`ignored(invalid)`) from `integrating`, `merged` and `release_failed`.
  - `pause` stores `resume_state`, and `resume` returns to it.
  - `amended` restarts at `implementing` with `budget_used = 0`, with two exceptions. It is refused from `integrating` or paused from it. It keeps the state (writing only a new contract version) of a Task that has not started: `queued`, `waiting_on_dependencies`, `stuck` by `deps_unsatisfiable`, or paused from any of these.
  - Project `/pause` sets `paused_at` and pauses the Project's active Tasks. Project `/resume` resumes only the Tasks that Project pause paused. An individual `resume`, or a restarting `amended`, runs a Task while its Project stays paused.
- **Scheduler gates**, checked in this order, all from the database:
  1. Owner pause
  2. Usage window
  3. Concurrency (counts `implementing`, `testing`, `validating`, `triage`, `evidencing`, `verifying` and `integrating`)
  4. Review backpressure (counts `in_review` and `accept_pending`)
  5. Dependencies merged
  6. Bootstrap accepted
  7. Exclusive-capability hint

  The failing gate is stored in `tasks.waiting_reason`, which `/status` reads. The usage gate is checked again before every Stage launch.
- **Identity.** The `#n` Task number is assigned at the first draft and never reused, so numbers can skip. `AC<n>` is fixed per criterion, and Parking Lot findings are `P<n>` per Task. `tasks.review_round` is the only round number. `/evidence` replays the `evidence` rows of a round.
- **Usage and cost** go only through `core/coordinator/usage.ts`, the sole writer of `cost_samples` and `usage_samples`.
  - Stage tokens, cost and duration arrive in the Stage result event and are recorded as an effect of it.
  - `WindowReader.read()` returns `{five_hour, weekly: {utilization, resets_at}}` or `null`. The adapter calls the undocumented OAuth usage endpoint with the Keychain token (details in `config-defaults.md`). A 401 or a schema change maps to `null`, and the estimator over `cost_samples` takes over.
  - The window is polled every `usage.poll_interval_ms` and sampled after every Stage. A Stage's share is the utilization delta.
  - The resume estimate is `resets_at`.
- **Progress Peek** records nothing.
  - Its visual is the newest closed image or video (mtime over 2 s ago) under `ANTIPOD_OUT` of the newest step run of the current Stage, else the newest `evidence` row of the Task, else none.
  - Its status line comes from `AgentRunner.observe(stage_id)` (`last_text`, `elapsed_ms`).
  - A `/peek` older than `telegram.stale_after_ms` is dropped, and other stale updates get a reply instead of a toast.
- **Stage logs.** The transcript of each Stage is `data/stages/<stage_id>.jsonl`, and step logs are `data/steps/<step_run_id>/log`. Both are referenced from the `stages` and `step_runs` rows.
- **Intake is the only interpreter.** Instruction kinds are `new_draft` (title?, goal, criteria, ≤2 questions), `draft_reply`, `correction`, `amendment` (task, the whole revised criteria set, a one-line `changes`), `cancel` and `not_actionable`. `promote_finding` starts Intake with the Task and finding ids. `parking_lot.status` changes only by `promote_finding` (→ `promoted`, with the draft storing `source_finding_id`) and `dismiss_finding` (→ `dismissed`).
- **Telegram.**
  - Every send or edit is an `outbox` row.
  - Callbacks are `cb:<ulid>` resolving to a `callbacks` row bound to the expected state and `review_round`.
  - Messages use HTML parse mode, with one template module per card kind in `adapters/telegram/cards/`. Captions are at most 1024 characters and texts at most 4096, truncated with `…` by the template.
  - `disable_notification` is set on everything except the Review card, Stuck, Release failed, Onboarding blocked and Registration failed.
- **Tests** use in-memory port fakes in core. Adapter tests use the fake `claude` on PATH, a grammY transformer, a temporary git remote and file-backed SQLite, plus a fake `WindowReader` for usage. They never use `~/.antipod`, the Owner's login or the real bot token.

## UX & Interaction Patterns

- **Tone.** Copy reads like a status report: no apologies, greetings or exclamation marks. A glyph is always followed by a word. Durations are approximate and times local. Stages and Roles are named only in `/log` and in a Peek.
- **State words.** Every `${state}` the Owner sees uses the State words table in EXPERIENCE.md, never the internal name (`#12 is being tested now.`).
- **Targeting.** A Task resolves from the reply target, then an explicit id, then a single matching Task, then candidate buttons. An unknown id gets `No Task #99 in Training.`
- **Peek reply** is always silent, read-only and never interrupts a Stage.
  - It sends the latest visual with the caption `${Role} · ${status line} · lap ${n}/${budget} · ${elapsed}`, or the same line as text when there is no visual.
  - When nothing is running: `Nothing running. Next up: #id` or `Nothing running.`
  - On a non-running Task: `#id is ${state} — nothing to peek.`
- **Status list.**
  - Bold blocks **Needs you**, **Running**, **Queued** and **Done** (last 5), one line per Task: `${glyph} #id title · ${state}`.
  - Each Needs you line is a supergroup message link to its card.
  - Waiting reasons read like `Queued · after #11` and `Queued · waiting on 3 open Reviews`. Backpressure shows only here, never as a push.
  - The list ends with `Elsewhere: Unity 1 running · OpenSCAD idle`. When empty: `No Tasks yet. Send a request to start one.`
- **Evidence archive.** `/evidence id` resends the Evidence silently, then a read-only copy of the last Review card with the buttons stripped.
- **Log reply.** One line per Stage, `${Role} · ${outcome} · ${duration}`, with the logs attached as one file.
- **Cost line** on the Review card reads `~${tokens} tok · ${minutes} min · ${share}% window`.
- **Cost reply** has three blocks:
  - **This window** (`${share}% used · resets ~time`)
  - **By Task** (top 5, each as a cost line)
  - **This Project** (a total cost line)

  `/cost id` narrows it to one Task with one line per Stage. With no data: `No usage recorded yet.`
- **Parking Lot on the Review card.**
  - Each finding gets a line, `🅿️ P1 finding`.
  - With 1–2 findings there is one button per finding (`🅿️ P1 → Task`). With 3 or more, a single `🅿️ Parked (n) →` button sends the list.
  - Glyphs appear on buttons only here.
- **Parked list.** One message per finding, `🅿️ Pn finding (from #id)`, with `→ Task` · `Dismiss`. When empty: `Parking Lot is empty.` Promotion runs through Intake and produces a normal numbered Draft card, approved like any other.
- **Lifecycle notices** are one line each, sent as a reply to the Task's card where there is one, and never repeated.
- **Stale taps.**
  - On an outdated Review card the toast is `This Review was replaced by a newer one.`
  - On any other card it is `#id is ${state} now.` and the card is redrawn.
- **Interpretation card** (done in 1.14):
  - Title `#n · understood as:`, then one line per instruction.
  - `Restarts #n from implementing.` appears only when confirming restarts the Task.
  - Closes read `Confirmed` or `Edited`.
- Exact copy is in EXPERIENCE.md; visual tokens and component bodies are in DESIGN.md.

## Cross-Story Dependencies

- **Done.** Stories 1.1–1.14 are done, including Owner controls, draft numbering, Intake Owner Messages and the amendment rules above. New work builds on them and must not redo them.
- **Story 1.15** reads the Evidence rows (1.10), Review cards (1.11), Stage and step-run rows (1.7, 1.6), `waiting_reason` (1.3), `AgentRunner.observe` and the targeting rules (1.14).
- **Story 1.16** fills the usage gate (1.3) with a real `WindowReader` and records cost from Stage results (1.7). Its cost line goes onto the Review card template (1.11).
- **Story 1.17** builds on Triage parking (1.9), the Review card's Parking Lot block (1.11) and Intake drafting (1.8, 1.14).
- **Later epics.** Epic 2 (Android) reuses the Recipe, the Runners and the bootstrap. Epic 3 puts a `Transcriber` in front of Intake. Epic 4 adds Recipes and Role-Config MCPs.
