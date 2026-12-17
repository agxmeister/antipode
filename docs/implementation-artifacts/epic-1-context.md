# Epic 1 Context: Coordinator lifecycle and the Telegram Review, Accept and Correction loop

<!-- Compiled from planning artifacts. Edit freely. Regenerate with compile-epic-context if planning docs change. -->

## Goal

Build the whole Antipode MVP loop end to end on the Owner's Mac. A single daemon registers a Project from a Telegram group and turns Owner requests and repo-inbox files into approved Task Contracts. A deterministic, persisted Coordinator runs each Stage as a `claude -p` subprocess, Stages produce Evidence linked to each criterion, and the Owner judges the Review on a phone, then Accepts (Integration and Release follow) or requests changes. This is cut-line step 1. It must ship even if Android, voice, Unity and OpenSCAD are cut, and later epics only add Project types and voice on top of it. Stories 1.1–1.15 are done and usage window and cost (1.16) is implemented and in review. What remains is Parking Lot promotion (1.17), the epic's last story.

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

- **Owner surface.** Telegram only: long polling, one Owner user id, every action acknowledged within 5 s (`👀` reaction or toast). Replies and buttons cover every path; the Owner never types an id.
- **Deterministic Coordinator.** No LLM; the only thing that changes Task state. LLM judgment arrives only as typed Stage output. Button taps never pass through Intake.
- **Durability.** Task state, Stage history, Evidence, cost samples and the Parking Lot survive a daemon kill or reboot. Mac sleep pauses work without failing it.
- **Usage window (1.16).** New Stages are held when either window's utilization reaches `usage.pause_at_percent` (85); running Stages are never killed. A held Task gets one silent `⏸ #n waiting for usage window · resumes ~HH:MM` per `(task, resets_at)` and a silent `Resumed` afterwards, never a failure. An unreadable window falls back to a local estimator.
- **Cost (1.16).** Tokens, wall time and window share are recorded per Stage and aggregated per Task and Project. Every Review card carries a cost line. `/cost` answers by window, Task and Project; `/cost <id>` per Stage. An unknown share is `—`. Cost is reported, never optimized.
- **Parking Lot (1.17).** Nothing is drafted automatically. Promoting a finding yields a normal numbered Draft card linked to the source Task, approved like any other. Dismiss removes the finding from the list but not from the record. Unpromoted findings stay in `/parked` after Accept.
- **Configuration.** All limits, timeouts, retries and intervals are configuration (`config-defaults.md`), never code.
- A failure the Owner must see is an `outbox` notice, never only a log line.

## Technical Decisions

- **Hexagonal core.** `src/core/` imports only Node built-ins and `zod`; every effect goes through a port (`AgentRunner`, `StepRunner`, `Repo`, `Messenger`, `Store`, `EvidenceStore`, `WindowReader`, `Transcriber`, `Clock`). Adapters never import each other; `src/app/` wires them.
- **SQLite is the system of record.** Files under `data/` exist only when a row references them (Progress Peek excepted). Schema changes are new forward-only migrations.
- **Commit first, act second.** One serial event queue feeds `applyEvent`, which writes state, the `stage_events` row and `effects` rows in one transaction. Effects run after commit and are idempotent. An event with a non-current `stage_id` is `ignored(stale)`.
- **Stage endings.** A Stage the Coordinator ends (pause, cancel, amendment, timeout) gets `cancelled(<reason>)`. A `cancel` carrying the current Stage's own `stage_id` is that Stage's result: an Intake Stage whose output makes no draft retires its `draft` Task that way, and its row is `succeeded`.
- **Retries exhausted.** `stage_retries_exhausted → stuck` from any running Stage, except `draft`, and except a bootstrap Task outside `triage`, which goes to `cancelled(onboarding_blocked)`.
- **Scheduler gates**, in order, all from the database: Owner pause, usage window, concurrency, Review backpressure, dependencies merged, bootstrap accepted, exclusive-capability hint. The failing gate is stored in `tasks.waiting_reason`. The usage gate is checked again before every Stage launch.
- **Usage and cost** go only through `core/coordinator/usage.ts`, the sole writer of `cost_samples` and `usage_samples`.
  - Stage tokens, estimated cost and duration arrive in the Stage result event and are recorded as an effect of it.
  - `WindowReader.read()` returns `{five_hour, weekly: {utilization, resets_at}}` or `null`. The adapter calls the undocumented OAuth usage endpoint with the Keychain token read on every call, mapping `five_hour` and `seven_day` (endpoint, headers and fields in `config-defaults.md`). A 401 or any schema change maps to `null`, and the core estimator over `cost_samples` takes over.
  - The window is polled every `usage.poll_interval_ms` and sampled after every Stage; a Stage's share is the five-hour utilization delta. The resume estimate is `resets_at`.
  - `/cost` reads `cost_samples` grouped by Task or Project, and the latest `usage_samples` row for its window block. Read-only commands change no Task state.
- **Intake is the only interpreter.** `promote_finding` (carrying Task and finding ids) is one of the three events that start Intake. `parking_lot.status` changes only by `promote_finding` (→ `promoted`, the draft storing `source_finding_id`) and `dismiss_finding` (→ `dismissed`). Findings are numbered `P<n>` per Task; `#n` is assigned at first draft and never reused.
- **Telegram.** Every send or edit is an `outbox` row. Callbacks are `cb:<ulid>` resolving to a `callbacks` row bound to the expected state and `review_round`. HTML parse mode, one template module per card kind in `adapters/telegram/cards/`; captions ≤1024 and texts ≤4096 characters, truncated with `…`. `disable_notification` is set on everything except the Review card, Stuck, Release failed, Onboarding blocked and Registration failed.
- **Tests** use in-memory port fakes in core; adapter tests use the fake `claude` on PATH, a grammY transformer, a temporary git remote, file-backed SQLite and a fake `WindowReader`. Never `~/.antipod`, the Owner's login or the real bot token.

## UX & Interaction Patterns

- **Tone.** Status-report copy: no apologies, greetings or exclamation marks; a glyph is always followed by a word; durations approximate, times local. Every state the Owner sees uses EXPERIENCE's State words (`being tested`, `checking Evidence`), never internal names.
- **Cost line** on the Review card: `~${tokens} tok · ${minutes} min · ${share}% window`.
- **Cost reply** has three blocks: **This window** (`${share}% used · resets ~time`), **By Task** (top 5, each a cost line), **This Project** (a total cost line). `/cost id` narrows to one Task, one line per Stage. With no data: `No usage recorded yet.`
- **Parking Lot on the Review card.** One line per finding, `🅿️ P1 finding`. With 1–2 findings, one button each (`🅿️ P1 → Task`); with 3 or more, a single `🅿️ Parked (n) →` button sends the list. Glyphs appear on buttons only here. An empty Parking Lot block is omitted.
- **Parked list** (`/parked`). One message per finding, `🅿️ Pn finding (from #id)`, with `→ Task` · `Dismiss`. When empty: `Parking Lot is empty.`
- **Lifecycle notices** are one line each, a reply to the Task's card where there is one, never repeated.
- **Stale taps.** On an outdated Review card: `This Review was replaced by a newer one.`; on any other card: `#id is ${state} now.` and the card is redrawn.
- Exact copy is in EXPERIENCE.md; visual tokens and component bodies in DESIGN.md.

## Cross-Story Dependencies

- **Done.** Stories 1.1–1.15 are done and 1.16 is in review; new work builds on them and must not redo them.
- **Story 1.16** filled the usage gate (1.3) with a real `WindowReader`, records cost from Stage results (1.7), and added the Review card cost line (1.11) and `/cost` next to the read-only commands (1.15).
- **Story 1.17** builds on Triage parking (1.9), the Review card's Parking Lot block (1.11), Intake drafting (1.8, 1.14), Task targeting (1.14) and the read-only command set (1.15) for `/parked`. It closes epic 1.
- **Later epics.** Epic 2 (Android) reuses the Recipe, Runners and bootstrap. Epic 3 puts a `Transcriber` in front of Intake. Epic 4 adds Recipes and Role-Config MCPs.
