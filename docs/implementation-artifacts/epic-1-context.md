# Epic 1 Context: Coordinator lifecycle and the Telegram Review, Accept and Correction loop

<!-- Compiled from planning artifacts. Edit freely. Regenerate with compile-epic-context if planning docs change. -->

## Goal

Build the whole Antipode MVP loop end to end on the Owner's Mac. A single daemon registers a Project from a Telegram group and turns Owner requests and repo-inbox files into approved Task Contracts. A deterministic, persisted Coordinator runs each Stage as a `claude -p` subprocess, Stages produce Evidence linked to each criterion, and the Owner judges the Review on a phone, then Accepts (Integration and Release follow) or requests changes. This is cut-line step 1: it must ship even if Android, voice, Unity and OpenSCAD are cut, and later epics only add Project types and voice on top of it. Stories 1.1–1.16 are built, along with two follow-ups: Telegram channel health (desktop alert, `antipod status`) and Stage process-group kill with orphan cleanup at boot. What remains is Parking Lot promotion (1.17), the epic's last story.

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
- **Usage and cost.** New Stages are held at `usage.pause_at_percent`; running Stages are never killed; a hold is a silent notice, never a failure. Cost is recorded per Stage, shown on every Review card and by `/cost`, reported but never optimized.
- **Dead channel.** When Telegram can't be heard or reached, the Owner is told off Telegram (desktop alert) and, where sends still work, in the groups; outgoing messages wait rather than fail.
- **Parking Lot (1.17).** Nothing is drafted without an Owner tap. Promoting a finding yields a normal numbered Draft card linked to the source Task, approved like any other. A finding can be promoted at any time after it is parked, whatever its Task's state (implementing, Review, Stuck, accepted, cancelled). If Intake makes no draft, the finding is open again and listed in `/parked`. Dismiss (only from `/parked`) removes the finding from the list but not from the record. Unpromoted findings stay in `/parked` after Accept.
- **Parking hygiene (deferred from 1.9).** The same non-blocking finding must not be parked again on every lap, and `parking_lot.criterion_id` must be a real criterion id rather than the Validator's free-text label.
- **Configuration.** All limits, timeouts, retries and intervals are configuration (`config-defaults.md`), never code.
- A failure the Owner must see is an `outbox` notice, never only a log line.

## Technical Decisions

- **Hexagonal core.** `src/core/` imports only Node built-ins and `zod`; every effect goes through a port (`AgentRunner`, `StepRunner`, `Repo`, `Messenger`, `Store`, `EvidenceStore`, `WindowReader`, `Transcriber`, `Clock`, `Alerter`). Adapters never import each other; `src/app/` wires them (e.g. hands the Telegram poller the host `Alerter`).
- **SQLite is the system of record.** Files under `data/` exist only when a row references them (Progress Peek excepted). Schema changes are new forward-only migrations.
- **Commit first, act second.** One serial event queue feeds `applyEvent`, which writes state, the `stage_events` row and `effects` rows in one transaction. Effects run after commit and are idempotent. An event with a non-current `stage_id` is `ignored(stale)`.
- **Stage endings.** A Stage the Coordinator ends (pause, cancel, amendment, timeout) gets `cancelled(<reason>)`. A `cancel` carrying the current Stage's own `stage_id` is that Stage's result: an Intake Stage whose output makes no draft retires its `draft` Task that way, and its row is `succeeded`. `stage_retries_exhausted → stuck` from any running Stage except `draft`, and except a bootstrap Task outside `triage` (→ `cancelled(onboarding_blocked)`).
- **Scheduler gates**, in order, all from the database: Owner pause, usage window, concurrency, Review backpressure, dependencies merged, bootstrap accepted, exclusive-capability hint. The failing gate is stored in `tasks.waiting_reason`.
- **Usage and cost** go only through `core/coordinator/usage.ts`, the sole writer of `cost_samples` and `usage_samples`. `WindowReader` returns the five-hour and weekly windows or `null`, and `null` falls back to the core estimator. Read-only commands change no Task state.
- **Intake is the only interpreter.** `promote_finding` (carrying Task and finding ids) is one of the three events that start Intake. `parking_lot.status` changes only by `promote_finding` (→ `promoted`, the draft storing `source_finding_id`), `dismiss_finding` (→ `dismissed`), and retirement of a promoted finding's draft before it is numbered (→ `open`, in the same transaction that retires the draft; no new Stage path). Promote and dismiss start only from `open`, the revert only from `promoted`; any other status refuses them. Findings are numbered `P<n>` per Task; `#n` is assigned at first draft and never reused.
- **Telegram.** Every send or edit is an `outbox` row. Callbacks are `cb:<ulid>` resolving to a `callbacks` row bound to the expected state and `review_round`. HTML parse mode, one template module per card kind in `adapters/telegram/cards/`; captions ≤1024 and texts ≤4096 characters, truncated with `…`. `disable_notification` is set on everything except the Review card, Stuck, Release failed, Onboarding blocked, Registration failed, Telegram down, and Telegram back after a rejected token.
- **Channel health** is one `settings` row `telegram.channel` `{state, cause, since, error}`, no migration. A webhook 409 calls `deleteWebhook` (pending updates kept); one that returns in the same failure streak counts as another poller. A 401 (poller or sender) is `down(token_rejected)` at once and stops polling until restart; the sender then leaves rows pending without counting attempts. Another poller's 409 is `down(other_poller)` after `telegram.conflict_down_after_ms`. Going down logs, raises one `Alerter` call, and for `other_poller` queues `telegram_down` per bound chat; the first successful poll queues one `telegram_back` per bound chat. `antipod status` reads the database read-only (daemon pid lock, channel health and fix, outbox counts) and exits 0 only when running and up.
- **Tests** use in-memory port fakes in core; adapter tests use the fake `claude` on PATH, a grammY transformer, a temporary git remote, file-backed SQLite, a fake `WindowReader` and a scratch `ANTIPOD_HOME`. Never `~/.antipod`, the Owner's login or the real bot token.

## UX & Interaction Patterns

- **Tone.** Status-report copy: no apologies, greetings or exclamation marks; a glyph is always followed by a word; durations approximate, times local. Every state the Owner sees uses EXPERIENCE's State words, never internal names.
- **Parking Lot on the Review card.** One line per finding, `🅿️ P1 finding`. With 1–2 findings, one button each (`🅿️ P1 → Task`); with 3 or more, a single `🅿️ Parked (n) →` button sends the Parked list for that Task only. Glyphs appear on buttons only here. An empty block is omitted. No Dismiss on the card. A tapped finding's button goes away and its line gains `→ Drafting`, then `→ Drafted #id`; if Intake makes no draft, the suffix goes and, while the card is still in Review, its button returns (no `→ Not drafted` on the card). The Parking Lot row is removed together with row 1 on Accept or Request changes.
- **Parked list** (`/parked`). One message per open finding of every Task in the group's Project, cancelled Tasks included, ordered by Task then `Pn`: `🅿️ Pn finding (from #id)`, with `→ Task` · `Dismiss`. After `→ Task` the buttons are removed and the message gains `→ Drafting`, edited to `→ Drafted #id` once the draft is numbered, or to `→ Not drafted` when Intake makes no draft; the finding is then open again, so the message gets `→ Task` · `Dismiss` back and the next `/parked` lists it (the Review card shows the plain line with its button instead). After `Dismiss` it gains `Dismissed`, no buttons. When empty: `Parking Lot is empty.`
- **Draft card from a finding.** The line under the title reads `From #source-id · Pn`.
- **Lifecycle notices** (including Telegram down/back) are one line each, a reply to the Task's card where there is one, never repeated.
- **Stale taps.** On an outdated Review card: `This Review was replaced by a newer one.`; on a finding no longer open: `Pn is promoted now.` or `Pn is dismissed now.`; on any other card: `#id is ${state} now.` In the last two cases the message is redrawn to its current state.
- Exact copy (cost line, `/cost`, Telegram down/back, desktop alerts) is in EXPERIENCE.md; visual tokens and component bodies in DESIGN.md.

## Cross-Story Dependencies

- **Built.** Stories 1.1–1.16 and the 1.4 channel-health and 1.7 process-group follow-ups are built; new work builds on them and must not redo them.
- **Story 1.17** builds on Triage parking (1.9), the Review card's Parking Lot block (1.11), Intake drafting (1.8, 1.14), Task targeting (1.14) and the read-only command set (1.15, 1.16) for `/parked`; it also fixes the 1.9 re-parking and `criterion_id` defects. It closes epic 1.
- **Later epics.** Epic 2 (Android) reuses the Recipe, Runners and bootstrap. Epic 3 puts a `Transcriber` in front of Intake. Epic 4 adds Recipes and Role-Config MCPs.
