---
title: 'Bootstrap gate and end-to-end smoke test'
type: 'feature'
created: '2026-12-04'
status: 'done'
baseline_commit: '19190dcacb770dbe664bc73fca1f827cc7a8a146'
route: 'dispatch'
review_loop_iteration: 0
context:
  - '{project-root}/docs/planning-artifacts/architecture/architecture-antipod-2026-11-05/ARCHITECTURE-SPINE.md'
  - '{project-root}/docs/planning-artifacts/ux-designs/ux-antipod-2026-11-05/EXPERIENCE.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Registration binds a Project but creates no bootstrap Task, so every feature Task waits on the `bootstrap` gate forever. A Recipe that cannot produce Evidence is never reported, and nothing proves the whole loop runs end to end (CAP-3; AD-13, AD-24).

**Approach:** `/register` creates the bootstrap Task with one criterion per declared Evidence kind. It runs the normal loop on its own Branch. Accept plus the Undo window activates the Project and deletes the Branch. The first test, Evidence or Stage failure cancels it with a loud Onboarding-blocked notice. A smoke test registers `recipes/examples/openscad.yaml` over the fake Telegram and drives its bootstrap to `released` with the fake `claude`.

## Boundaries & Constraints

**Always:**
- Bootstrap creation happens in `coordinator.createTask({kind: 'bootstrap'})`, in the same transaction as `bootstrap_created`.
  - It writes contract v1 titled `Bootstrap · Recipe check`, with criterion `AC<n>` per `evidence_kinds` entry in Recipe order. The text is `The Recipe produces ${kind} Evidence of the change` and the required Evidence is `[kind]`.
  - It emits `prepare_branch`. No contract file is committed: the bootstrap is never merged.
- The Implementer brief for a bootstrap asks for one small visible change that every declared Evidence kind will show, and nothing else.
- `/register` of a new Project creates the bootstrap. Re-`/register` creates a new one only when the Project has no bootstrap that is active or `released`. This covers a blocked bootstrap and Projects registered before this story. The number is the next Task number.
- When a bootstrap was created, the success reply is `${Name} registered · bootstrap running`. Otherwise it is `${Name} registered`, as now.
- `undo_expired [bootstrap] → released` sets `projects.bootstrap_accepted_at`. A `delete_branch` effect removes the worktree, the local Branch and the remote Branch. The scheduler gate reads `bootstrap_accepted_at`.
- A bootstrap's first `test_failed`, `evidence_missing` or `stage_retries_exhausted` goes to `cancelled`, with `tasks.cancel_reason = 'onboarding_blocked'`, no budget unit and the Branch kept. It queues the loud `onboarding_blocked` notice: `${Name} can't start: Recipe produces no visual Evidence (${step} failed).` The notice is followed by that step's log as a document (`sendDocument`).
  - For `test_failed`, `${step}` is `test`.
  - For `evidence_missing`, `${step}` is `evidence` (latest run).
- A migration adds `projects.bootstrap_accepted_at` and `tasks.cancel_reason`. It backfills `bootstrap_accepted_at` from released bootstraps.
- `recipes/examples/openscad.yaml` is a valid Recipe.
  - `evidence_kinds: [render, file]`, `demo: {kind: file, step: demo}`.
  - Host steps on capability `openscad`, which call `"$ANTIPOD_CAPABILITY"`: `test` exports `main.scad`, `evidence` renders PNG views and the STL, `demo` exports the STL.

**Never:**
- Never integrate, merge, push `main` or release a bootstrap.
- No change to non-bootstrap transitions, feature Task copy, or the Stuck path of a bootstrap reached through Triage.
- Tests never use a real bot token, the Owner's Claude login or `~/.antipod`.
- Never edit committed migrations or other stories' frozen blocks.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| New Project | `/register <repo>` | reply `Training registered · bootstrap running`; Task #1 `queued`, 2 criteria (render, file) | — |
| Feature waits | draft approved before bootstrap accepted | `queued`, `waiting_reason = bootstrap` | — |
| Bootstrap accepted | Accept, 10 s pass | `released`; `bootstrap_accepted_at` set; local, remote Branch and worktree gone; feature Task starts | — |
| Test fails | `test` exit 1 on first lap | `cancelled(onboarding_blocked)`; loud notice + log document; no Implementer rerun | — |
| Evidence missing | Producer reports a missing artifact | as Test fails, step `evidence` | no `evidence` run → Stage form below |
| Stage keeps failing | `stage_retries_exhausted` in a bootstrap Stage | `cancelled(onboarding_blocked)`; notice `(implementer Stage failed)` + reason line, no document | — |
| Re-register after block | latest bootstrap cancelled | new bootstrap #n, reply `· bootstrap running` | — |
| Re-register when active | bootstrap queued/running/released | no new Task; reply `Training registered` | — |

## Owner decisions (2026-12-04)

- **Notice without a failed step.** For `stage_retries_exhausted`, or `evidence_missing` with no `evidence` step run, the headline reads `(${role} Stage failed)`. It is followed by a second line with the Stage failure as in the Stuck reason: `last failure: ${reason}`, plus ` (${detail})` when there is one. No document is attached.
- **Bootstrap Accept copy.**
  - The toast is `Accepted.`
  - The card shows `✅ Accepted` with `[Undo]` for 10 s.
  - On `released` the card line becomes `✅ Project active`, with no reply.
  - Undo restores the Review keyboard as for features.
- **Scope.** One spec. The Owner kept it whole over the 1600-token target.

</frozen-after-approval>

## Code Map

- `src/core/coordinator/coordinator.ts:135` `createTask` -- bootstrap branch: write contract + criteria rows from passed `evidenceKinds`, emit `prepare_branch`. Reuse the contract/criteria writers used by `approved` (drafts.ts).
- `src/core/coordinator/transitions.ts` -- `testing.test_failed` (:372), `evidencing.evidence_missing` (:390), `stage_retries_exhausted` (:444-466): bootstrap → `cancelled` with `cancel_reason`, `notify onboarding_blocked`. `released` (:291) bootstrap → `delete_branch` + project patch. `accepted`/`settled` card modes pick bootstrap copy. Extend the table test (`test/core/coordinator/transitions.test.ts:545`).
- `src/core/domain/effects.ts:24` -- add `delete_branch {task_id}` next to `remove_worktree`. `src/core/domain/task.ts:91` -- `cancel_reason`.
- `src/adapters/sqlite/migrations/0013-bootstrap.ts` (new) + `index.ts`; `store.ts:301,496` `bootstrapReleased` → read `bootstrap_accepted_at`; add a setter used by the transition's derived write.
- `src/core/ports/repo.ts`, `src/adapters/git/repo.ts:287` -- `deleteTaskBranch(name, taskNo)`: remove worktree, `branch -D`, `push origin --delete` (ignore a missing remote ref).
- `src/app/integration.ts:163` -- `delete_branch` handler next to `remove_worktree`; register in `daemon.ts:166-181`.
- `src/app/registration.ts:58,109,145` -- `#readRecipe` (:183) also returns `evidence_kinds`; create the bootstrap in `#registerNew` and conditionally in `#reregister`; return `bootstrapCreated` for the reply. `src/adapters/telegram/cards/registration.ts:20-26` -- suffix. `src/app/cli.ts:202` same copy.
- `src/app/stages.ts:896` `renderBrief` -- bootstrap brief text.
- `src/adapters/telegram/cards/onboarding.ts` (new) -- notice + `sendDocument` of `<stepsDir>/<step_run_id>/log` (`src/app/steps.ts:153`); register in `messenger.ts:142`. Name capitalisation as in the registration card.
- `src/adapters/telegram/cards/review.ts:25,77,172` and `src/app/review.ts:7` -- title `Bootstrap · Recipe check` comes from the contract title; bootstrap accept/settled lines and toast.
- `recipes/examples/openscad.yaml` (new); a `main.scad` fixture lives only in the test remote.
- `test/app/loop.test.ts:176` `harness` -- extract to `test/helpers/daemon.ts` so the smoke test reuses it; `test/helpers/git.ts:31` temp remote.

## Tasks & Acceptance

**Execution:**
- [x] migration 0013, `store.ts`, `task.ts`, `effects.ts` -- columns, backfill, gate read, `delete_branch` -- AD-23, AD-12
- [x] `coordinator.ts`, `transitions.ts` + table test -- bootstrap contract, cancel arrows, release effects, copy modes -- AD-3, AD-13
- [x] `ports/repo.ts`, `adapters/git/repo.ts` + git test -- `deleteTaskBranch` -- AD-5
- [x] `registration.ts`, `cli.ts`, `cards/registration.ts` + registration tests -- create/re-create bootstrap, reply copy -- FR-1, FR-3
- [x] `stages.ts`, `integration.ts`, `daemon.ts` -- brief, `delete_branch` handler
- [x] `cards/onboarding.ts`, `cards/review.ts`, `messenger.ts`, `app/review.ts` -- notice + log document, bootstrap card copy -- AD-10
- [x] `recipes/examples/openscad.yaml`, `test/helpers/daemon.ts`, `test/app/smoke.test.ts` -- smoke test plus one loop test per matrix row -- AD-24

**Acceptance Criteria:**
- Given a temp remote holding `openscad.yaml` as `antipod.yaml` and `main.scad`, a fake `openscad` capability script and the fake `claude`, when `/register` arrives as a Telegram update and the Owner taps Accept and 10 s pass, then the transformer has recorded the reply, two Evidence messages, the `#1 Bootstrap · Recipe check` card and `✅ Project active`; the Task is `released`; the remote has no `antipod/1-*` Branch; and remote `main` is unchanged.
- Given `pnpm build && pnpm typecheck && pnpm lint && pnpm test`, when run, then every command exits 0.

## Design Notes

- The bootstrap runs the ordinary Stage loop (Implementer, test, Validator, Evidence, verify), so retries, pause and restart behave as for features. Only the three failure arrows and `released` differ.
- `cancel_reason` keeps `cancelled(onboarding_blocked)` queryable for re-registration and `/status` without overloading `stuck_reason`.

## Verification

**Commands:**
- `pnpm build && pnpm typecheck && pnpm lint && pnpm test` -- expected: all exit 0

## Implementation Notes

- `createTask({kind: 'bootstrap'})` writes contract v1 and emits `prepare_branch` only when `evidence_kinds` is passed. Registration always passes it; core and daemon tests still use a bare bootstrap as a cheap queued fixture.
- The `settled` Review-card edit doubles as the `released` line for a bootstrap: the card template picks `✅ Accepted` / `✅ Project active` by `tasks.kind`, and the toast is `Accepted.`.
- Registration creates the bootstrap after its last git call. Feature-Task daemon tests (`loop`, `intake`) pause that bootstrap right after `register` (`holdBootstrap` in `test/helpers/daemon.ts`), so it never runs a Stage and features stay gated; the helper asserts no `scheduler_start` slipped in.
- Tests that rode on a bootstrap reaching `stuck` (`stages`, `daemon`, `recovery`) now use a queued feature or expect `cancelled(onboarding_blocked)`; `registration.test`'s daemon boots with the fake `claude` on `PATH`, since `/register` now starts a Stage.
- The Review card title follows DESIGN `review-card.titlePattern`: `#1 · Bootstrap · Recipe check`.

## Spec Change Log

## Review Triage Log

| # | Source | Finding | Verdict | Evidence | Route |
|---|--------|---------|---------|----------|-------|
| 1 | edge, gap-other | Bootstrap in `triage` whose Triage Stage exhausts retries goes to `cancelled(onboarding_blocked)` | medium | `generic()` bootstrap branch has no state guard; frozen Never list keeps the Triage Stuck path | patch |
| 2 | edge | Infra `stage_retries_exhausted` (capability_busy, push) cancels the bootstrap | false | Frozen Boundaries name every bootstrap `stage_retries_exhausted` as `cancelled`; Owner re-registers | reject |
| 3 | blind | Repeated `last failure:` when the Stage is not `failed` | false | The only emitter is the derived event of a final `stage_failed`, which settles the Stage `failed` with a non-empty reason first | reject |
| 4 | blind, edge | `test` notice falls back to `(implementer Stage failed)` when no test run exists | false | `test_failed` is only emitted after `steps.run` returned a run (`test-step.ts:170`) | reject |
| 5 | blind, edge | Log document silently missing when `dataDir` unset or log file absent | low | The daemon always passes `dataDir` and step runs always write `log`; fix adds a branch | reject |
| 6 | blind, edge | Failed `delete_branch` never reaches the Owner | low | A leftover remote Branch after acceptance is harmless and the effect row records the failure; same as `remove_worktree` | reject |
| 7 | edge | Blocked bootstraps' Branches stay on origin | false | Frozen Boundaries: "the Branch kept" | reject |
| 8 | blind, edge | `createTask` throwing after the Project is bound leaves it gated | low | `evidence_kinds` come from a validated Recipe; no reachable throw shown | reject |
| 9 | blind, edge | Card title `#1 · Bootstrap · Recipe check` vs AC/EXPERIENCE `#1 Bootstrap · Recipe check` | low | Follows DESIGN `review-card.titlePattern` like every feature card; doc wording difference raised with the Owner | reject |
| 10 | blind | `#hasBootstrap` scans all live Tasks; not atomic with `createTask` | low | Single-Owner daemon, handful of Tasks; concurrent CLI+Telegram register not a shown path | reject |
| 11 | blind | CLI `· bootstrap running` while the daemon may be down | false | Spec Code Map asks the CLI for the same copy | reject |
| 12 | blind | `ONBOARDING_BLOCKED` value shared by cancel reason and notice kind | low | Cosmetic coupling; no caller diverges | reject |
| 13 | blind | `bootstrapReleased` name / `projectPatch` generality | low | Naming only | reject |
| 14 | blind | Backfill uses `MIN(updated_at)` | low | Approximate time for pre-existing rows only; gate reads non-null | reject |
| 15 | blind | `deleteTaskBranch` stderr regex redundant / locale-dependent | low | Matches existing stderr parsing in the adapter; English git on the host | reject |
| 16 | blind | Example Recipe: triple export, headless display note, `hinge` name | low | Example quality only; no defect in the gate | reject |
| 17 | blind | Smoke test leaves its fake `openscad` temp dir | low | Test-only clutter in tmp | reject |
| 18 | blind | No Undo test on a bootstrap Review card | medium | Owner decision on Undo has no covering test | patch |
| 19 | gap | CLI re-register reply without suffix untested | low | One-line branch, trivial to cover | patch |
| 20 | gap, blind | Notice log document not checked to be the newest run's | medium (unverified) | Needs a multi-lap bootstrap fixture | defer |
